#!/usr/bin/env node
/**
 * Command-line entry for dsh.
 * @module @deepseek-ai/dsh/bin
 */

/* v8 ignore file -- built-bin acceptance exercises this self-executing dispatch. */

import { productWorkers } from './product-workers.ts'
import { getDshRuntimeVersion, loadLayeredEnv, StartupError } from '@deepseek-ai/dsh-app-boot'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { randomUUID } from 'node:crypto'
import { basename, resolve } from 'node:path'
import { parseDshArgs } from './args.ts'
import { initializeProductHome, initializeProductState } from './product-home.ts'
import { reportStartupFailure } from './startup-diagnostics.ts'
import type { RunProfileOptions } from './profile-boot.ts'

/** Installation-owned dependencies supplied by a packaged CLI launcher. */
export type RunCliOptions = Pick<RunProfileOptions, 'packageManager'> & {
  /** Permit plugin commands for Desktop's existing profile; reserved for its installed carrier. */
  accountMainConversation?: boolean
  manageDesktopProfile?: boolean
}

/**
 * Run the public dsh command-line interface.
 * @param options - Package runtime and Desktop profile access supplied by the installation.
 * @returns a promise that settles when the selected command mode finishes.
 */
export async function runCli(options: RunCliOptions = {}): Promise<void> {
  const version = getDshRuntimeVersion()
  const { manageDesktopProfile, accountMainConversation, ...profileOptions } = options
  if (accountMainConversation && ['inbox','timers','outbox'].includes(process.argv[2] ?? '')) {
    try {
      initializeProductHome()
      const owner = await initializeProductState(resolveDshHome())
      const { inboxCli,timersCli,outboxCli } = await import('./inbox-cli.ts')
      if (process.argv[2]==='timers') await timersCli(owner,process.argv.slice(3))
      else if (process.argv[2]==='outbox') await outboxCli(owner,process.argv.slice(3))
      else await inboxCli(owner, process.argv.slice(3))
    } catch (error) {
      console.error(error instanceof Error ? error.message : 'Inbox unavailable')
      process.exitCode = 1
    }
    return
  }
  const invocation = parseDshArgs(process.argv.slice(2), version, manageDesktopProfile)
  if (invocation.mode === 'gateway') {
    const { issueLocalGrant, reportGatewayCliFailure, startGateway } = await import('../../gateway/lib/gateway.js')
    try {
      initializeProductHome()
      const root = resolveDshHome()
      if (invocation.login) console.log(issueLocalGrant(root))
      else {
        loadLayeredEnv('ds-dot', root)
        await startGateway(productWorkers, root, invocation.port, initializeProductState,
          async (home, account, bot) => (await import('./conversation-history.ts')).readConversationHistory(home, account, bot),
          (await import('./gateway-attachments.js')).attachmentService, invocation.proxyPort,(await import('./task-trace.ts')).readTaskTrace, invocation.proxyHost, (await import('./auxiliary-model.ts')).completeAuxiliaryModel)
      }
    } catch (error) {
      reportGatewayCliFailure(error, invocation.login ? 'login' : 'startup', invocation.port)
      process.exitCode = 1
    }
    return
  }

  initializeProductHome()
  switch (invocation.mode) {
    case 'account': {
      const { runAccountCli } = await import('./account-cli.ts')
      try {
        await runAccountCli(resolveDshHome(), invocation.command)
      } catch (error) {
        console.error('Account command failed:', error instanceof Error ? error.message : 'unknown error')
        process.exitCode = 1
      }
      break
    }
    case 'status': {
      const { runStatusCli } = await import('./ops-cli.ts')
      try {
        await runStatusCli(resolveDshHome(), { json: invocation.json })
      } catch (error) {
        console.error('Status failed:', error instanceof Error ? error.message : 'unknown error')
        process.exitCode = 1
      }
      break
    }
    case 'doctor': {
      const { runDoctorCli } = await import('./ops-cli.ts')
      try {
        await runDoctorCli(resolveDshHome(), { json: invocation.json })
      } catch (error) {
        console.error('Doctor failed:', error instanceof Error ? error.message : 'unknown error')
        process.exitCode = 1
      }
      break
    }
    case 'init': {
      const { runInitCli } = await import('./init-cli.ts')
      try {
        await runInitCli(resolveDshHome())
      } catch (error) {
        console.error('Init failed:', error instanceof Error ? error.message : 'unknown error')
        process.exitCode = 1
      }
      break
    }
    case 'profile': {
      const { runProfile } = await import('./profile-boot.ts')
      try {
        if (accountMainConversation && invocation.profile==='headless') loadLayeredEnv('ds-dot',resolveDshHome())
        const options = {
          environment: loadLayeredEnv('dsh'),
          profile: invocation.profile,
          fromDefaultProfile: invocation.fromDefaultProfile,
          patchFiles: invocation.patches,
          args: invocation.args,
          ...profileOptions,
        }
        if (accountMainConversation && invocation.profile === 'headless') {
          if (options.args.includes('--help') || options.args.includes('-h')) {
            await runProfile(options)
            break
          }
          const { BotQueue } = await import('../../gateway/lib/queue.js')
          const { positionalTask } = await import('@deepseek-ai/dsh-headless/startup')
          const root = resolveDshHome()
          const directories = await initializeProductState(root)
          const bot = basename(directories.botDirectory)
          const args:string[]=[],ids:string[]=[]
          for(let i=0;i<options.args.length;i++){
            const arg=options.args[i]!
            if(arg==='--'){args.push(...options.args.slice(i));break}
            if(arg!=='--attachment-id'){args.push(arg);continue}
            const key=options.args[++i]
            if(!key) throw Error('Expected an uploaded attachment ID')
            ids.push(key)
          }
          let attachments:import('../../gateway/lib/attachments.js').Attachment[]=[]
          if(ids.length){
            const {messageInput,admittedAttachments}=await import('../../gateway/lib/attachments.js')
            if(!messageInput({attachment_ids:ids})) throw Error('Invalid attachment IDs')
            const {attachmentService}=await import('./gateway-attachments.js')
            attachments=await admittedAttachments(attachmentService,root,basename(directories.accountDirectory),ids)
          }
          const positional=positionalTask(args)
          let input = positional ?? ''
          if (positional===undefined && (!ids.length || args.includes('-') || !process.stdin.isTTY)) {
            if (process.stdin.isTTY && !options.args.includes('-')) {
              await runProfile(options)
              break
            }
            process.stdin.setEncoding('utf8')
            for await (const chunk of process.stdin) input += chunk
          }
          const queue = new BotQueue(root,productWorkers)
          const id = randomUUID()
          using reservation=queue.reserveForeground(directories.botDirectory,id)
          queue.accept(bot,id,{text:input,ids,...(attachments.length ? {attachments} : {}),tagged:true,cli:{
            args, patches:options.patchFiles.map(f => resolve(f)),
            ...(options.fromDefaultProfile ? {fromDefaultProfile:options.fromDefaultProfile} : {}),
          }})
          const outcome = await queue.wait(bot,id,(text,run_id)=>{
            if(options.args.includes('--json')) console.error(JSON.stringify({type:'progress',run_id,text}))
            else console.log(text)
          })
          if (outcome.error) process.exitCode = 1
          else if (outcome.outputGroup) {
            const result=outcome.result
            console.log(options.args.includes('--json') ? JSON.stringify({type:'final',sessionId:result.session_id,
              reason:{kind:'completed'},text:result.text,output_group:outcome.outputGroup}) : result.text)
          }
        } else await runProfile(options)
      } catch (error) {
        if (!(error instanceof StartupError)) throw error
        await reportStartupFailure(error, { home: resolveDshHome(), version, profile: invocation.profile })
        process.exit(1)
      }
      break
    }
    case 'plugin': {
      const { runPlugin } = await import('./plugin.ts')
      process.exit(await runPlugin(invocation.profile, invocation.args, options.packageManager))
      break
    }
    case 'dump-config': {
      const { runDumpConfig } = await import('./dump-config.ts')
      runDumpConfig(
        invocation.profile,
        invocation.defaultOnly,
        invocation.patches,
        invocation.fromDefaultProfile,
      )
      break
    }
    case 'dump-config-schema': {
      const { runDumpConfigSchema } = await import('./dump-config-schema.ts')
      await runDumpConfigSchema(invocation.profile, invocation.patches, invocation.fromDefaultProfile)
      break
    }
    default:
      invocation satisfies never
      throw new Error(`dsh: unhandled invocation mode ${JSON.stringify(invocation)}`)
  }
}

if (import.meta.main) {
  await runCli()
}
