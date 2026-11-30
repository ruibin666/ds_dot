import { fork } from 'node:child_process'
import type { ModelCompletion } from '@personal-agent/dsh-personal-agent/models/complete'

/** No credentials in IPC: the child resolves the same native profile and authorization. */
export const completeAuxiliaryModel: ModelCompletion = (scope, request) => new Promise((resolve, reject) => {
  const child = fork(new URL('./auxiliary-model-worker.js', import.meta.url), [], {
    env: { ...process.env, DSH_HOME: scope.root },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  const timer = setTimeout(() => {
    child.kill('SIGKILL')
    reject(new Error('model_timeout'))
  }, (request.timeoutMs ?? 30_000) + 30_000)
  let result: { text?: string; error?: string } | undefined
  child.once('error', error => { clearTimeout(timer); reject(error) })
  child.once('message', message => { result = message as typeof result })
  child.once('exit', code => {
    clearTimeout(timer)
    if (code === 0 && result?.text !== undefined) resolve(result.text)
    else reject(new Error(result?.error ?? 'model_worker_failed'))
  })
  child.send({ scope, request })
})
