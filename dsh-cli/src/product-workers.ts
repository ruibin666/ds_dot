import { RunWorkers } from '../../runtime/lib/worker.js'

export const productWorkers = new RunWorkers(new URL('./run-worker.js', import.meta.url))
