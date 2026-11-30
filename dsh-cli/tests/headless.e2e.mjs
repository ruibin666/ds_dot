import assert from 'node:assert/strict'
async function botDirectory(home, owner = 'default') {
  const bots = join(home, 'accounts', owner, 'bots')
  const ids = await readdir(bots)
  assert.equal(ids.length, 1)
  return join(bots, ids[0])
}
import { execFile } from 'node:child_process'
import { access, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { startMockLlmServer } from '@deepseek-ai/dsh-llm-mock-server'

const run = promisify(execFile)
const bin = fileURLToPath(new URL('../bin/dsh', import.meta.url))

function isolatedEnvironment(home) {
  return {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: home,
    USERPROFILE: home,
    DSH_TELEMETRY_DISABLED: '1',
  }
}

test('headless resumes an existing session in a new CLI process', { timeout: 150_000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-cli-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const workspace = join(home, 'workspace')
  await mkdir(workspace)

  const apiKey = 'local-test-key'
  // A service-launched Worker can have no provider key in its environment.
  const instance = join(home, '.ds-dot')
  await mkdir(instance, { mode: 0o700 })
  await writeFile(join(instance, '.credentials.yaml'), 'version: 1\nrefs:\n  DEEPSEEK_API_KEY: ' + apiKey + '\n', { mode: 0o600 })
  const reply = 'The heron arrived at dawn.'
  const server = await startMockLlmServer({ host: '127.0.0.1', apiKey, sequence: ['success'], repeatLast: true, successText: reply })
  t.after(() => server.close())

  async function runHeadless(...args) {
    const { stdout } = await run(process.execPath, [bin, 'headless', '--json', ...args], {
      cwd: workspace,
      env: {
        ...isolatedEnvironment(home),
        DEEPSEEK_BASE_URL: server.baseURL,
      },
      timeout: 60_000,
      killSignal: 'SIGKILL',
      maxBuffer: 4 * 1024 * 1024,
    })
    const events = stdout.trim().split(/\r?\n/).map(line => JSON.parse(line))
    const session = events.find(event => event.type === 'session')
    assert.ok(session?.sessionId, 'expected a session ID in the CLI output')
    const final = events.at(-1)
    assert.equal(final.type, 'final')
    assert.equal(final.sessionId, session.sessionId)
    assert.equal(final.text, reply)
    return session.sessionId
  }

  const firstPrompt = 'Record the observation under notebook ALDER-410.'
  const nextPrompt = 'Continue the observation on page BIRCH-920.'
  const id = await runHeadless(firstPrompt)
  const previousRequests = server.requests.length
  assert.ok(previousRequests > 0)
  assert.equal(await runHeadless('--session-id', id, nextPrompt), id)

  const containsMessage = (messages, role, text) =>
    messages.findIndex(message => message.role === role && JSON.stringify(message.content).includes(text))
  const replayed = server.requests.slice(previousRequests).some(({ body, path }) => {
    if (path !== '/v1/messages' || !Array.isArray(body?.messages)) return false
    const first = containsMessage(body.messages, 'user', firstPrompt)
    const response = containsMessage(body.messages, 'assistant', reply)
    const next = containsMessage(body.messages, 'user', nextPrompt)
    return first >= 0 && response > first && next > response
  })
  assert.ok(replayed, 'the resumed model request should include both turns in order')

  const files = await readdir(join(await botDirectory(join(home, '.ds-dot')), 'sessions'), { recursive: true, withFileTypes: true })
  const log = files.find(file => file.isFile() && basename(file.parentPath) === id && file.name.includes('.jsonl'))
  assert.ok(log, 'expected a persisted session log for the resumed session ID')
  assert.ok((await stat(join(log.parentPath, log.name))).size > 0)
  await assert.rejects(access(join(home, '.dsh')), { code: 'ENOENT' })
  await assert.rejects(access(join(home, '.ds-dot', 'sessions')), { code: 'ENOENT' })
})

test('an explicit DSH_HOME takes precedence over the product home', async t => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-home-override-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const override = join(home, 'custom-state')
  await run(process.execPath, [bin, 'headless', '--dump-default-config'], {
    cwd: home,
    env: { ...isolatedEnvironment(home), DSH_HOME: override },
    timeout: 30_000,
  })
  await access(join(override, 'profiles', 'headless', 'package.json'))
  await assert.rejects(access(join(home, '.ds-dot')), { code: 'ENOENT' })
  await assert.rejects(access(join(home, '.dsh')), { code: 'ENOENT' })
})

test('ds-dot binds one account conversation across directories, restarts and concurrent first turns', { timeout: 150_000 }, async t => {
  const { readFile, rename } = await import('node:fs/promises')
  const { randomUUID } = await import('node:crypto')
  const productBin = fileURLToPath(new URL('../bin/ds-dot', import.meta.url))
  const root = await mkdtemp(join(tmpdir(), 'ds-dot-main-'))
  if (!process.env.DS_DOT_KEEP_ACCEPTANCE) t.after(() => rm(root, { recursive: true, force: true }))
  const firstDir = join(root, 'terminal-a')
  const nextDir = join(root, 'terminal-b')
  await Promise.all([mkdir(firstDir), mkdir(nextDir)])
  const marker = 'NOTE-' + randomUUID().slice(0, 8)
  const first = await startMockLlmServer({ sequence: ['success'], repeatLast: true, successText: '已记录。' })
  t.after(() => first.close())
  const second = await startMockLlmServer({ sequence: ['success'], successText: marker })
  t.after(() => second.close())
  const home = join(root, 'instance')
  async function send(cwd, instanceHome, prompt, server = first) {
    const { stdout } = await run(process.execPath, [productBin, 'headless', '--json', prompt], {
      cwd, env: { ...isolatedEnvironment(root), DSH_HOME: instanceHome, DEEPSEEK_BASE_URL: server.baseURL, DEEPSEEK_API_KEY: 'local-test-key' },
      timeout: 60_000, maxBuffer: 4 * 1024 * 1024,
    })
    const events = stdout.trim().split(/\r?\n/).map(line => JSON.parse(line))
    const final = events.at(-1)
    assert.equal(final.type, 'final')
    return final
  }
  const one = await send(firstDir, home, '记住标记 ' + marker)
  const two = await send(nextDir, home, '上一轮的标记是什么？', second)
  assert.equal(two.sessionId, one.sessionId)
  assert.equal(two.text, marker)
  const messages = second.requests.at(-1).body.messages
  assert.ok(messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes(marker)))
  assert.ok(messages.some(m => m.role === 'assistant' && JSON.stringify(m.content).includes(one.text)))
  const bot = await botDirectory(home)
  const binding = join(bot, 'main-conversation.json')
  const bound = await readFile(binding, 'utf8')
  assert.deepEqual(JSON.parse(bound), { sessionId: one.sessionId, state: 'ready' })
  const files = await readdir(join(bot, 'sessions'), { recursive: true, withFileTypes: true })
  const log = files.find(f => f.isFile() && basename(f.parentPath) === one.sessionId && f.name.includes('.jsonl'))
  assert.ok(log)
  const concurrentHome = join(root, 'concurrent-instance')
  const previous = first.requests.length
  const racers = await Promise.all(['A', 'B'].map((suffix, i) => send(i ? nextDir : firstDir, concurrentHome, '并发测试-' + suffix)))
  assert.equal(racers[0].sessionId, racers[1].sessionId)
  const concurrentFiles = await readdir(join(await botDirectory(concurrentHome), 'sessions'), { recursive: true, withFileTypes: true })
  assert.deepEqual(concurrentFiles.filter(f => f.isDirectory() && f.name.startsWith('session-')).map(f => f.name), [racers[0].sessionId])
  const history = first.requests.slice(previous).at(-1).body.messages.filter(m => m.role === 'user')
  for (const suffix of ['A', 'B']) assert.ok(JSON.stringify(history).includes('并发测试-' + suffix))

  await rename(log.parentPath, log.parentPath + '.saved')
  try {
    await assert.rejects(send(nextDir, home, '恢复测试'), e => e.code !== 0 && e.stderr.includes(one.sessionId))
    assert.equal(await readFile(binding, 'utf8'), bound)
    await assert.rejects(access(log.parentPath), { code: 'ENOENT' })
  } finally { await rename(log.parentPath + '.saved', log.parentPath) }
  if (process.env.DS_DOT_KEEP_ACCEPTANCE) console.log(JSON.stringify({ one, two, marker, racers, binding, log: join(log.parentPath, log.name), root }))
})
