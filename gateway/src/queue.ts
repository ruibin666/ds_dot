import { rmSync } from 'node:fs'
import { readMultiTenantPolicy, selectTasksWithinConcurrencyLimit } from '../../core/lib/index.js'
import { RunWorkers, inboxOwner, executionLock, tryLock } from '../../runtime/lib/worker.js'
export { inboxOwner, executionLock }
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { openIdentity } from './identity.ts'
import { EventInbox } from './event-inbox.ts'

export type CliInvocation = { args: string[]; patches: string[]; fromDefaultProfile?: string }
export type Job = { onboarding?: boolean; text: string; ids: string[]; attachments?: import('./attachments.ts').Attachment[]; quote?: import('./attachments.ts').MessageQuote; tagged: boolean; cli?: CliInvocation }

export class BotQueue {
  private foregroundId?:string
  private readonly busy=new Set<string>()

  // Keep stdout attached to the originating CLI while it waits. The kernel
  // releases this reservation on exit, including after PID reuse or reboot.
  reserveForeground(botDirectory:string,id:string) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid CLI submission ID')
    const file=join(botDirectory,'cli-'+id+'.sqlite3')
    const lock=tryLock(file)
    if (!lock) throw new Error('CLI reservation unavailable')
    this.foregroundId=id
    return {[Symbol.dispose]:()=>{
      delete this.foregroundId
      lock.close()
      rmSync(file,{force:true})
    }}
  }
  constructor(private readonly root:string, private readonly workers:RunWorkers) {}

  get workerMode() {
    return this.workers.mode
  }

  accept(bot:string,id:string,job:Job, ingress:'gateway'|'internal'='internal') {
    using db=openIdentity(this.root)
    const account=db.prepare('SELECT account_id FROM bots WHERE id=?').get(bot)
    using inbox=new EventInbox(inboxOwner(this.root,String(account!.account_id),bot))
    return inbox.acceptChat(id,job,0,ingress)
  }

  private readonly deadlines=new Map<string,{at:number,timer:NodeJS.Timeout}>()

  private arm(bot:string,at:number|undefined) {
    const old=this.deadlines.get(bot)
    if (old && old.at===at) return
    if (old) clearTimeout(old.timer)
    this.deadlines.delete(bot)
    if (at===undefined) return
    const timer=setTimeout(()=>{
      this.deadlines.delete(bot)
      this.wake(bot)
    },Math.min(2147483647,Math.max(1,at-Date.now())))
    timer.unref()
    this.deadlines.set(bot,{at,timer})
  }

  private wakeTasks(inbox:EventInbox,owner:ReturnType<typeof inboxOwner>,account:string,bot:string,isAdmin:boolean) {
    const visited=new Set<string>()
    let runningCount=0
    const pending: Array<{ task: string; runId: string }> = []
    for (const row of inbox.activeTasks()) {
      const task=String(row.task_id)
      if (visited.has(task)) continue
      visited.add(task)
      using probe=executionLock(join(owner.botDirectory,'tasks',task))
      if (!probe) {
        runningCount++
        continue
      }
      pending.push({ task, runId: String(row.id) })
    }
    const configured = Number(process.env.DS_DOT_MAX_BACKGROUND_RUNS)
    const hostLimit = Number.isSafeInteger(configured) && configured > 0 ? configured : this.workerMode === 'worker_threads' ? 2 : 4
    const maxConcurrent = isAdmin ? hostLimit : Math.min(hostLimit, readMultiTenantPolicy(this.root).memberMaxConcurrentTasks)
    for (const item of selectTasksWithinConcurrencyLimit(pending, runningCount, maxConcurrent)) {
      this.workers.startBackground(this.root,account,bot,item.runId)
    }
  }

  private reviewDue(inbox:EventInbox,botDirectory:string) {
    return inbox.reviews.consumeDue(task=>{
      using probe=executionLock(join(botDirectory,'tasks',task))
      return !probe
    })
  }

  async drain(bot:string) {
    if (this.busy.has(bot)) return
    this.busy.add(bot)
    try {
      using db=openIdentity(this.root)
      const account=db.prepare('SELECT b.account_id, (b.account_id = i.admin_id) AS is_admin FROM bots b JOIN instance i ON i.singleton = 1 WHERE b.id=?').get(bot)
      if (!account) return
      const isAdmin = account.is_admin === 1
      const owner=inboxOwner(this.root,String(account.account_id),bot)
      using inbox=new EventInbox(owner)
      for (;;) {
        this.wakeTasks(inbox,owner,String(account.account_id),bot,isAdmin)
        const id=inbox.claim()
        if (!id) {
          this.reviewDue(inbox,owner.botDirectory)
          this.arm(bot,inbox.nextEligible())
          return
        }
        const {run,events}=inbox.run(id)
        const first=events[0]!
        const cli=first.type==='chat.message' && !!first.payload.cli && first.payload.response_lane!=='immediate'
        const foreground=cli && first.source_event_id===this.foregroundId
        if (run.status==='claimed' && cli && !foreground) {
          const file=join(owner.botDirectory,'cli-'+first.source_event_id+'.sqlite3')
          const reservation=tryLock(file)
          if (!reservation) { this.reviewDue(inbox,owner.botDirectory); return }
          reservation.close()
          rmSync(file,{force:true})
        }
        {
          using probe=executionLock(owner.botDirectory)
          if (!probe) { this.reviewDue(inbox,owner.botDirectory); return }
        }
        const code=await this.workers.waitForRun(this.root,String(account.account_id),bot,id,foreground)
        if (code!==0 || inbox.run(id).run.status==='claimed') return
      }
    } finally { this.busy.delete(bot) }
  }

  wake(bot:string) {
    void this.drain(bot).catch(()=>console.error(JSON.stringify({event:'gateway.queue_unavailable'})))
  }

  tick() {
    using db=openIdentity(this.root)
    for (const row of db.prepare("SELECT b.id,b.account_id FROM bots b JOIN accounts a ON a.id=b.account_id WHERE a.status='active'").all()) {
      const bot=String(row.id)
      try {
        const owner=inboxOwner(this.root,String(row.account_id),bot)
        using inbox=new EventInbox(owner)
        inbox.timers.fireDue()
        inbox.scanProactive(new Date())
        // An outstanding foreground invocation can span several review deadlines.
        if (this.busy.has(bot)) this.reviewDue(inbox,owner.botDirectory)
      } catch {
        console.error(JSON.stringify({event:'gateway.timer_scan_failed',bot_id:bot}))
      }
      this.wake(bot)
    }
  }

  async wait(bot:string,id:string,onProgress?:(text:string,run:string)=>void) {
    using db=openIdentity(this.root)
    const row=db.prepare('SELECT account_id FROM bots WHERE id=?').get(bot)!
    using inbox=new EventInbox(inboxOwner(this.root,String(row.account_id),bot))
    const event=inbox.chatEvent(id)!
    let draining:Promise<void>|undefined
    let progressShown=false
    for (;;) {
      const run=inbox.progress(event.id)
      if(run && onProgress && !progressShown){
        const notice=inbox.progressReceipt(run.id)
        if(notice){progressShown=true;onProgress(String(notice.text),run.id)}
      }
      if (run?.result) return {result:JSON.parse(run.result),...(event.payload.response_lane==='immediate' ? {outputGroup:inbox.group(run.id)} : {})}
      if (run?.finished_at) return {result:undefined,outputGroup:undefined,error:run.error_code ?? 'result_unconfirmed'}
      draining ??= this.drain(bot).finally(()=>{draining=undefined})
      if(onProgress) await Promise.race([draining,sleep(100)])
      else await draining
      await sleep(50)
    }
  }
}
