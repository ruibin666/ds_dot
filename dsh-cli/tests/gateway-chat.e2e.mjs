import assert from 'node:assert/strict'
async function botDirectory(home, owner = 'default') {
  const bots = join(home, 'accounts', owner, 'bots')
  const ids = await readdir(bots)
  assert.equal(ids.length, 1)
  return join(bots, ids[0])
}
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { access, mkdtemp, readdir, readFile, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { startMockLlmServer } from '@deepseek-ai/dsh-llm-mock-server'

const bin = fileURLToPath(new URL('../bin/ds-dot', import.meta.url))
const exec = promisify(execFile)
const chat = '/api/v1/chat/messages'

test('Gateway and CLI share the authenticated account main conversation', { timeout: 120_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ds-dot-chat-'))
  if (!process.env.DS_DOT_KEEP_ACCEPTANCE) t.after(() => rm(root, { recursive: true, force: true }))
  const model = await startMockLlmServer({ sequence: ['slow_success', 'success'], repeatLast: true, successText: '已收到。', chunkDelayMs: 450, chunkSize: 1 })
  t.after(() => model.close())
  const env = { PATH: process.env.PATH, HOME: root, DSH_HOME: join(root, 'instance'), DSH_TELEMETRY_DISABLED: '1',
    DEEPSEEK_API_KEY: 'local-test-key', DEEPSEEK_BASE_URL: model.baseURL }
  let child, local, proxy
  const password = randomBytes(20).toString('hex')
  const opts = { env, cwd: root }
  async function setPassword() {
    const setter = spawn(process.execPath, [bin, 'account', 'set-password'], opts)
    setter.stdin.end(password + '\n')
    assert.equal((await once(setter, 'exit'))[0], 0)
  }
  async function start() {
    child = spawn(process.execPath, [bin, 'gateway', '--port', process.env.DS_DOT_TEST_LOCAL_PORT ?? '0',
      '--proxy', process.env.DS_DOT_TEST_PROXY_PORT ?? '0'], opts)
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('ds-dot gateway: ')) local = line.split(' ').at(-1)
      if (line.startsWith('ds-dot gateway proxy: ')) { proxy = line.split(' ').at(-1); return }
    }
    throw new Error('Gateway startup failed')
  }
  async function stop() {
    if (child && child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, 'exit')
      child.kill()
      await stopped
    }
  }
  t.after(stop)
  async function post(base, path, expected, token, body) {
    const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json',
      ...(token ? { Authorization: 'Bearer '+token } : {}) }, body: JSON.stringify(body) })
    const json = await r.json()
    assert.equal(r.status, expected, JSON.stringify(json.error))
    return json
  }
  async function history(base, token, query = {}, status = 200) {
    const url = new URL(chat, base)
    url.search = new URLSearchParams(query).toString()
    const response = await fetch(url, { headers: { Authorization: 'Bearer ' + token } })
    const page = await response.json()
    assert.equal(response.status, status, JSON.stringify(page.error))
    return page
  }
  async function localToken() {
    const grant = (await exec(process.execPath, [bin, 'gateway', 'login'], opts)).stdout.trim()
    return (await post(local,'/api/v1/login/local',200,grant)).access_token
  }
  async function cli(text) {
    const { stdout } = await exec(process.execPath, [bin, 'headless','--json',text], opts)
    const final = JSON.parse(stdout.trim().split('\n').at(-1))
    assert.equal(final.reason.kind, 'completed')
    return final
  }
  function prompts() {
    return model.requests.at(-1).body.messages.filter(m => m.role === 'user').map(m => JSON.stringify(m.content)).join('\n')
  }
  async function evidence(id) {
    const bot = await botDirectory(env.DSH_HOME)
    const binding = join(bot, 'main-conversation.json')
    assert.deepEqual(JSON.parse(await readFile(binding)), { sessionId: id, state: 'ready' })
    const logs = (await readdir(join(bot,'sessions'), { recursive: true, withFileTypes: true }))
      .filter(f => f.isFile() && f.name.includes('.jsonl'))
    assert.equal(logs.length, 1)
    assert.ok(logs[0].parentPath.endsWith(id))
    return { binding, log: join(logs[0].parentPath,logs[0].name) }
  }
  await setPassword()
  await start()
  const token = await localToken()
  const remote = (await post(proxy,'/api/v1/login/password',200,undefined,{ username:'admin', password })).access_token
  await post(proxy, chat, 401, token, { text:'A' })
  await post(local, chat, 400, token, { text:'A', account_id:'other' })
  const empty = await history(local, token)
  assert.equal(empty.session_id, null)
  assert.deepEqual(empty.messages, [])
  assert.equal(model.requests.length, 0)
  await assert.rejects(access(join(await botDirectory(env.DSH_HOME),'main-conversation.json')), { code: 'ENOENT' })
  await history(proxy, token, {}, 401)
  for (const query of [{limit:'0'}, {limit:'101'}, {after:'bad',before:'bad'}, {account_id:'second'}, {after:'invalid'}]) {
    await history(local, token, query, 400)
  }
  const writing = post(local,chat,200,token,{text:'记录蓝色标记 BLUE-73'})
  const deadline = Date.now() + 15000
  let live
  do {
    if (Date.now() >= deadline) assert.fail('in-flight user message was not observed')
    await new Promise(done => setTimeout(done, 75))
    live = await history(proxy, remote, { after: empty.resume_cursor })
  } while (!live.messages.length)
  assert.deepEqual(live.messages.map(m => m.role), ['user'])
  const first = await writing
  const completed = await history(proxy, remote, { after: live.resume_cursor })
  assert.deepEqual(completed.messages.map(m => [m.role,m.text]), [['assistant',first.text]])

  const second = await post(proxy,chat,200,remote,{text:'添加绿色标记 GREEN-42'})
  assert.equal(second.session_id,first.session_id)
  assert.match(prompts(), /BLUE-73[\s\S]*GREEN-42/)
  await stop()
  await start()
  const third = await cli('继续，添加第三条 WHITE-15')
  assert.equal(third.sessionId,first.session_id)
  assert.match(prompts(), /BLUE-73[\s\S]*GREEN-42[\s\S]*WHITE-15/)
  const renewed = await localToken()
  const countBeforeRead = model.requests.length
  const full = await history(local, renewed)
  assert.deepEqual(full, await history(proxy, remote))
  assert.equal(full.session_id, third.sessionId)
  assert.deepEqual(full.messages.map(m => m.text), ['记录蓝色标记 BLUE-73',first.text,'添加绿色标记 GREEN-42',second.text,'继续，添加第三条 WHITE-15',third.text])
  const recent = await history(local, renewed, {limit:'2'})
  const middle = await history(local, renewed, {before:recent.older_cursor,limit:'2'})
  const oldest = await history(local, renewed, {before:middle.older_cursor,limit:'2'})
  assert.equal(oldest.older_cursor,null)
  assert.equal(middle.resume_cursor,null)
  assert.deepEqual([...oldest.messages,...middle.messages,...recent.messages], full.messages)
  const delta = await history(local, renewed, {after:completed.resume_cursor,limit:'2'})
  assert.equal(delta.has_more_after,true)
  const tail = await history(proxy, remote, {after:delta.resume_cursor,limit:'2'})
  assert.equal(tail.has_more_after,false)
  assert.deepEqual([...delta.messages,...tail.messages],full.messages.slice(2))
  const idle = await history(local, renewed, {after:tail.resume_cursor})
  assert.deepEqual(idle.messages,[])
  assert.equal(idle.resume_cursor,tail.resume_cursor)
  assert.deepEqual(await history(local, renewed, {after:completed.resume_cursor,limit:'2'}), delta)
  assert.equal(new Set(full.messages.map(m => m.message_id)).size,6)
  assert.equal(model.requests.length,countBeforeRead)
  if (process.env.DS_DOT_SHOW_ACCEPTANCE) console.log(JSON.stringify({ recent, replay_pages: [delta.messages.length,tail.messages.length], inflight: live.messages, caught_up: idle.messages }))
  const files = await evidence(first.session_id)
  if (process.env.DS_DOT_KEEP_ACCEPTANCE) console.log(JSON.stringify({ local, proxy, first, second, third, ...files }))
  // Confirm the token, including a valid non-default account's token, determines the storage owner.
  const db = new DatabaseSync(join(env.DSH_HOME,'identity/identity.sqlite3'))
  try {
    db.exec("INSERT INTO accounts (id,username,display_name,status) VALUES ('second','second','second','active'); UPDATE instance SET admin_id='second'")
    const other = await localToken()
    db.exec("UPDATE instance SET admin_id='default'")
    const independent = await post(local,chat,200,other,{text:'独立账户 SECOND-99'})
    assert.notEqual(independent.session_id,first.session_id)
    assert.equal((await history(local, other, {after:recent.resume_cursor}, 400)).error.code,'invalid_cursor')
    assert.deepEqual((await history(local, other)).messages.map(m => m.text),['独立账户 SECOND-99',independent.text])
    assert.doesNotMatch(prompts(), /BLUE-73/)
    assert.equal(JSON.parse(await readFile(join(await botDirectory(env.DSH_HOME,'second'),'main-conversation.json'))).sessionId, independent.session_id)
  } finally { db.close() }
  const dir = dirname(files.log)
  const saved = dir + '.saved'
  await rename(dir,saved)
  try {
    assert.equal((await history(proxy, remote, {}, 409)).error.code,'conversation_unavailable')
    const error = await post(proxy,chat,409,remote,{text:'恢复检查',client_message_id:'bad-binding'})
    assert.equal(error.error.code, 'conversation_unavailable')
    const receipt = await (await fetch(proxy+'/api/v1/chat/submissions/bad-binding', { headers: { authorization:'Bearer '+remote } })).json()
    assert.equal(receipt.state,'failed')
    assert.equal(receipt.error_code,'conversation_unavailable')
    assert.equal(JSON.parse(await readFile(files.binding)).sessionId,first.session_id)
  } finally { await rename(saved,dir) }
  await stop()
  env.DSH_HOME = join(root,'concurrent')
  await setPassword()
  await start()
  const raceToken = await localToken()
  const [gateway, command] = await Promise.all([
    post(local,chat,200,raceToken,{text:'并发首次 GW-11'}), cli('并发首次 CLI-22'),
  ])
  assert.equal(gateway.session_id,command.sessionId)
  assert.match(prompts(), /GW-11/)
  assert.match(prompts(), /CLI-22/)
  const raced = await evidence(command.sessionId)
  if (process.env.DS_DOT_KEEP_ACCEPTANCE) console.log(JSON.stringify({ gateway, command, ...raced }))
})

test('history cursor detects insertion ahead of a published background reply',async()=>{
  const {historyPage}=await import('../../gateway/lib/history.js')
  const background={seq:'-100',role:'assistant',text:'report'}
  const user={seq:'user.107',role:'user',text:'introduce yourself'}
  const answer={seq:'-101',role:'assistant',text:'hello'}
  const page=(messages,after=null)=>historyPage({sessionId:'s',messages},'instance','account','bot',{limit:50,before:null,after},true)
  const cursor=page([background]).resume_cursor
  assert.deepEqual(page([background,answer],cursor).messages.map(m=>m.text),['hello'])
  assert.equal(page([user,background,answer],cursor),undefined)
  assert.deepEqual(page([user,background,answer]).messages.map(m=>m.text),['introduce yourself','report','hello'])
})
