import { readTaskTrace } from './task-trace.ts'
import { EventInbox, type InboxOwner } from './event-inbox.ts'

async function readBody() {
  process.stdin.setEncoding('utf8')
  let input = ''
  for await (const chunk of process.stdin) input += chunk
  return JSON.parse(input)
}

export async function inboxCli(owner: InboxOwner, args: string[]) {
  const [command,...rest] = args
  if (!command || command === '--help') {
    console.log('ds-dot inbox add-source | sources | put | get ID | list [AFTER_SEQUENCE [LIMIT]] [--receipt] | tasks [STATUS [LIMIT [CURSOR]]] | task ID [EXECUTION_ID [STEP]] | runs | run ID | stop RUN_ID | progress EVENT_ID\nadd-source and put read one JSON object from stdin.')
    return
  }
  using inbox = new EventInbox(owner)
  let result
  if (command==='stop' && rest.length===1) result=inbox.stopResponse(rest[0]!)
  else if (command === 'put' && !rest.length) result = inbox.append(await readBody())
  else if (command === 'add-source' && !rest.length) result = inbox.registerSource(await readBody())
  else if (command === 'sources' && !rest.length) result = inbox.sources()
  else if (command==='tasks' && !rest.length) result=inbox.taskSnapshots()
  else if (command==='tasks' && rest.length<=3) result=inbox.listTasks(rest[0],Number(rest[1] ?? 10),rest[2])
  else if (command==='task' && rest.length>=1 && rest.length<=3) result=await inbox.taskDetail(rest[0]!, (session,id,step)=>readTaskTrace(owner.botDirectory,session,id,step),rest[1],rest[2]===undefined ? undefined : Number(rest[2]))
  else if (command==='runs' && !rest.length) result=inbox.runs()
  else if (command==='run' && rest.length===1) result=inbox.describeRun(rest[0]!)
  else if (command==='progress' && rest.length===1) result=inbox.receipt(rest[0]!)
  else if (command === 'get' && rest.length === 1) result = inbox.get(rest[0]!)
  else if (command === 'list') {
    const withReceipt=rest.at(-1)==='--receipt'
    const page=withReceipt ? rest.slice(0,-1) : rest
    if (page.length>2) throw new Error('Unexpected pagination arguments')
    result=inbox.list(Number(page[0] ?? 0),Number(page[1] ?? 50),withReceipt)
  }
  else throw new Error('Unknown inbox command or unexpected arguments')
  console.log(JSON.stringify(result))
}

export async function timersCli(owner: InboxOwner, args:string[]) {
  const [command,...rest]=args
  if (!command || command==='--help') {
    console.log('ds-dot timers create | list [AFTER_SEQUENCE [LIMIT]] | get ID | cancel ID\ncreate reads JSON with instruction, creation_key and either after (seconds) or at (timestamp with UTC offset).')
    return
  }
  using inbox=new EventInbox(owner)
  const timers=inbox.timers
  let result
  if (command==='create' && !rest.length) result=timers.create(await readBody())
  else if (command==='list' && rest.length<=2) result=timers.list(Number(rest[0] ?? 0),Number(rest[1] ?? 50))
  else if (command==='get' && rest.length===1) result=timers.get(rest[0]!)
  else if (command==='cancel' && rest.length===1) result=timers.cancel(rest[0]!)
  else throw new Error('Unknown timers command or unexpected arguments')
  console.log(JSON.stringify(result))
}

export async function outboxCli(owner:InboxOwner,args:string[]) {
  if (!args.length || args[0]==='--help') {
    console.log('ds-dot outbox list [AFTER_SEQUENCE [LIMIT]] | run RUN_ID')
    return
  }
  using inbox=new EventInbox(owner)
  const [command,...rest]=args
  if (command==='list' && rest.length<=2) console.log(JSON.stringify(inbox.outputs(Number(rest[0] ?? 0),Number(rest[1] ?? 50))))
  else if (command==='run' && rest.length===1) {
    const {run,output_group}=inbox.describeRun(rest[0]!)
    console.log(JSON.stringify({run_id:run.id,status:run.status,progress:inbox.progressReceipt(run.id),output_group}))
  } else throw new Error('Unknown outbox command or unexpected arguments')
}
