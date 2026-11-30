import { resolveTenantExecutionPolicy } from '../../core/lib/index.js'
import { openIdentity } from '../../gateway/lib/identity.js'
import { loadLayeredEnv } from '@deepseek-ai/dsh-app-boot'
import type { ModelScope, CompletionRequest } from '@personal-agent/dsh-personal-agent/models/complete'
import { runProfile } from './profile-boot.ts'
import { productDirectories } from './product-home.ts'

process.once('disconnect', () => process.exit(1))
process.once('message', async (message: { scope: ModelScope; request: CompletionRequest }) => {
  let running: Awaited<ReturnType<typeof runProfile>> | undefined
  try {
    const { scope, request } = message
    using identity = openIdentity(scope.root)
    const admin = identity.prepare('SELECT admin_id FROM instance WHERE singleton=1').get()!.admin_id === scope.account
    running = await runProfile({
      tenantPolicy: resolveTenantExecutionPolicy(scope.root, scope.account, admin ? 'admin' : 'member'),
      environment: loadLayeredEnv('dsh', scope.root),
      profile: 'headless', patchFiles: [], args: ['Auxiliary memory generation'],
      auxiliary: true,
      storageDirectories: productDirectories(scope.root, scope.account, scope.bot),
    })
    const text = await running.ctx.personalAgent.completeModelText(request)
    await new Promise<void>((resolve, reject) => process.send!({ text }, error => error ? reject(error) : resolve()))
    await running.shutdown.shutdown(0)
    process.exit(0)
  } catch (error) {
    const failure = { error: error instanceof Error ? error.message : 'model_service_error' }
    if (process.connected) await new Promise<void>(resolve => process.send!(failure, () => resolve()))
    if (running) await running.shutdown.shutdown(1)
    process.exit(1)
  }
})
