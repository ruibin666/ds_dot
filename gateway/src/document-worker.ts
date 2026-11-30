import { parentPort, workerData } from 'node:worker_threads'
import { createRequire } from 'node:module'

const require = createRequire(new URL('../../dsh-cli/package.json', import.meta.url))
const WordExtractor = require('word-extractor') as new () => { extract(data: Buffer): Promise<{ getBody(): string }> }
const document = await new WordExtractor().extract(Buffer.from(workerData))
const text = document.getBody()
if (Buffer.byteLength(text) > 1024 * 1024) throw Error('document_text_too_large')
parentPort!.postMessage(text)
