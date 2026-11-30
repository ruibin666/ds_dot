import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { BotQueue } from '../../gateway/lib/queue.js'
import { productWorkers } from './product-workers.ts'
import { executeRun } from './execute-run.ts'

if (process.channel) {
  process.once('disconnect', () => process.kill(process.pid, 'SIGTERM'))
  process.channel.unref()
}
try {
  await executeRun(process.argv[2]!,process.argv[3]!,process.argv[4]!)
} finally {
  if (process.argv[5]==='background') await new BotQueue(resolveDshHome(),productWorkers).drain(process.argv[3]!)
}
