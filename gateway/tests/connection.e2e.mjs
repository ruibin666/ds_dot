import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { once } from 'node:events'
import { mkdtemp, rm, access, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { GatewayConnection } from '../client/connection.mjs'

const bin = fileURLToPath(new URL('../../dsh-cli/bin/ds-dot', import.meta.url))
const exec = promisify(execFile)
async function owner(env, args, reportPrefix) {
  const child = spawn(process.execPath,args,{env,stdio:['ignore','pipe','inherit']})
  const exited = once(child,'exit')
  const lines = createInterface({input:child.stdout})
  const first = await once(lines,'line')
  assert.ok(first[0].startsWith(reportPrefix))
  return { line:first[0], stop:async () => {child.kill(); await exited; lines.close()} }
}

test('owned and attached CLI, offline recovery and instance replacement', {timeout:25000}, async t => {
  const root = await mkdtemp(join(tmpdir(),'ds-dot-connect-'))
  t.after(() => rm(root,{recursive:true,force:true}))
  const env = { ...process.env, DSH_HOME:join(root,'A') }
  const cli = bin+'-connect'
  const managed = await owner(env,[cli,'owned','--watch'],'{')
  t.after(managed.stop)
  const {origin,instance_id,account_id} = JSON.parse(managed.line)
  const result = await exec(process.execPath,[cli,'attach',origin,'--instance',instance_id,'--account',account_id],{env})
  assert.equal(JSON.parse(result.stdout).state,'connected')
  assert.equal((await fetch(origin+'/health/ready')).status,200)
  const c = new GatewayConnection()
  c.select('local',origin)
  async function login() {
    const grant = (await exec(process.execPath,[bin,'gateway','login'],{env})).stdout.trim()
    return c.login({grant})
  }
  assert.equal((await login()).state,'connected')
  await managed.stop()
  assert.equal((await c.probe()).state,'offline')
  const start = () => owner(env,[bin,'gateway','--port',new URL(origin).port],'ds-dot gateway:')
  const cancel = new AbortController()
  const offline = Promise.withResolvers()
  const timeline = []
  const watching = c.watch(cancel.signal, snapshot => {
    timeline.push({ state: snapshot.state, at: Date.now(), id: snapshot.instance_id })
    if (timeline.length === 2) offline.resolve()
    if (snapshot.state === 'connected') cancel.abort()
  })
  t.after(() => cancel.abort())
  await offline.promise
  const restored = await start()
  t.after(restored.stop)
  await watching
  assert.deepEqual(timeline.map(s => s.state), ['offline', 'offline', 'connected'])
  assert.ok(timeline[1].at - timeline[0].at >= 950)
  assert.ok(timeline[2].at - timeline[1].at >= 1950)
  assert.equal(timeline[2].id,instance_id)
  await restored.stop()
  env.DSH_HOME = join(root,'B')
  const replacement = await start()
  t.after(replacement.stop)
  const invalid = await c.probe()
  assert.equal(invalid.status,401)
  assert.equal(invalid.state,'login_required')
  const changed = await login()
  assert.equal(changed.state,'identity_changed')
  assert.notEqual(changed.instance_id,instance_id)
  assert.equal((await c.probe()).state,'identity_changed')
  for (const dir of ['A','B']) {
    const bots = join(root, dir, 'accounts/default/bots')
    const ids = await readdir(bots)
    assert.equal(ids.length, 1)
    await assert.rejects(access(join(bots, ids[0], 'main-conversation.json')), { code: 'ENOENT' })
  }
  console.log('same address:',instance_id,'→',changed.instance_id,'identity_changed')
})

test('late probe cannot overwrite a newly selected target; no credentials forwarded on redirect',async t=>{
  const waiting = Promise.withResolvers()
  const release = Promise.withResolvers()
  let hits = 0
  const b = createServer((req,res)=>{ hits++; res.end('{}') })
  b.listen(0,'127.0.0.1'); await once(b,'listening')
  const target = 'http://127.0.0.1:'+b.address().port
  const a = createServer(async(req,res)=>{
    if (req.url.includes('login')) {res.writeHead(307,{location:target});res.end();return}
    waiting.resolve(); await release.promise; res.end('{}')
  })
  a.listen(0,'127.0.0.1'); await once(a,'listening')
  t.after(()=>{release.resolve();for(const s of [a,b]){s.close();s.closeAllConnections()}})
  const c = new GatewayConnection()
  const origin = 'http://127.0.0.1:'+a.address().port
  c.select('local',origin)
  const old = c.probe()
  await waiting.promise
  c.select('remote',target)
  release.resolve()
  await old
  assert.equal(c.state.origin,target)
  assert.equal(c.state.state,'connecting')
  c.select('remote',origin)
  assert.notEqual((await c.login({username:'admin',password:'fixture'})).state,'connected')
  assert.equal(hits,0)
})
