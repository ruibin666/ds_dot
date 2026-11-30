import { loadLayeredEnv } from '@deepseek-ai/dsh-app-boot'
import { runProfile } from '../../lib/profile-boot.js'
import { productDirectories } from '../../lib/product-home.js'
import { buildForegroundSystemPrompt } from '../../packages/personal-agent/lib/prompts/foreground.js'
const [root, account, bot] = process.argv.slice(2)
try {
  const running = await runProfile({
    environment: loadLayeredEnv('dsh', root), profile: 'headless', patchFiles: [], args: ['Plugin probe'],
    auxiliary: true, storageDirectories: productDirectories(root, account, bot),
  })
  const ctx = running.ctx
  const visibility = ctx.productTools
  const names = ctx.tools.definitions().map(tool => tool.name)
  const prompt = buildForegroundSystemPrompt({ hasProgressNotice: false, hasMemory: true, isScheduled: false, nativeTools: new Set(names) })
  const product = !!ctx.personalAgent
  const foreground = [...visibility.foreground]
  await ctx.fiber.dispose()
  await new Promise(resolve => process.send({ names, foreground, product, prompt, remaining: visibility.foreground.size }, resolve))
  await running.shutdown.shutdown(0)
  process.exit(0)
} catch (error) {
  console.error(error)
  process.exit(1)
}
