import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { toolNames } from '../packages/xfce-control/lib/index.js'
import { buildForegroundSystemPrompt } from '../packages/personal-agent/src/prompts/foreground.ts'
import { registerXfceDesktop } from '../packages/xfce-control/src/tools.ts'

test('foreground allowlist and prompt expose offline XFCE desktop tools on android runtime', () => {
  for (const name of [
    'xfce_desktop_status',
    'xfce_desktop_screenshot',
    'xfce_desktop_open_url',
    'xfce_desktop_launch_app',
    'xfce_desktop_click',
    'xfce_desktop_type',
    'xfce_desktop_key',
  ]) {
    assert.ok(toolNames.includes(name), `missing ${name} in plugin foreground tools`)
  }

  const prev = process.env.DS_DOT_RUNTIME
  process.env.DS_DOT_RUNTIME = 'android-proot'
  try {
    const prompt = buildForegroundSystemPrompt({
      hasProgressNotice: false,
      hasMemory: false,
      nativeTools: new Set(toolNames),
      isScheduled: false,
    })
    assert.match(prompt, /xfce_desktop_status/)
    assert.match(prompt, /xfce_desktop_screenshot/)
    assert.match(prompt, /screenshots/)
  } finally {
    if (prev === undefined) delete process.env.DS_DOT_RUNTIME
    else process.env.DS_DOT_RUNTIME = prev
  }
})

test('xfce_desktop tools report status, capture screenshot, open URL, and support ASCII + Unicode input', async () => {
  const prev = process.env.DS_DOT_DESKTOP_ENABLED
  process.env.DS_DOT_DESKTOP_ENABLED = '1'
  const workDir = mkdtempSync(join(tmpdir(), 'xfce-plugin-test-'))
  const execCalls = []
  const spawned = []
  let socketPresent = false

  const driver = {
    display: ':1',
    vncPort: 6080,
    isX11SocketPresent: () => socketPresent,
    async exec(cmd, args, opts) {
      execCalls.push({ cmd, args, input: opts?.input })
      if (cmd === 'xrandr') return { stdout: 'Screen 0: minimum 32 x 32, current 1280 x 720, maximum 32768 x 32768\n', stderr: '' }
      if (cmd === 'wmctrl') return { stdout: '0x01c00003  0 localhost Terminal\n0x00a00001 -1 localhost xfce4-panel\n', stderr: '' }
      if (cmd === 'scrot') {
        const outPath = args[args.length - 1]
        writeFileSync(outPath, Buffer.from('fake-png-bytes'))
        return { stdout: '', stderr: '' }
      }
      return { stdout: '', stderr: '' }
    },
    spawnDetached(cmd, args) {
      spawned.push({ cmd, args })
    },
  }

  const tools = new Map()
  const fakeCtx = {
    get: name => name === 'llm' ? { resolveModelInfo: async () => ({ inputModalities: ['image'] }) } : name === 'attachments' ? { saveImage: async () => ({ type: 'image', width: 1280, height: 720 }) } : undefined,
    workingDirectory: { get: () => workDir },
    tools: {
      register(tool) {
        tools.set(tool.name, tool)
        return () => {}
      },
    },
  }

  try {
    registerXfceDesktop(fakeCtx, driver)
    assert.equal(tools.size, 10)

    // Stopped state returns structured inactive status & throws clear hint on screenshot
    const stoppedStatus = JSON.parse(await tools.get('xfce_desktop_status').execute({}, {}))
    assert.equal(stoppedStatus.active, false)
    assert.equal(stoppedStatus.reason, 'xfce_desktop_not_running')
    await assert.rejects(
      () => tools.get('xfce_desktop_screenshot').execute({}, {}),
      /Linux 副桌面（XFCE）未运行/,
    )

    // Active state
    socketPresent = true
    const activeStatus = JSON.parse(await tools.get('xfce_desktop_status').execute({}, {}))
    assert.equal(activeStatus.active, true)
    assert.equal(activeStatus.resolution, '1280x720')
    assert.deepEqual(activeStatus.windows, [{ id: '0x01c00003', title: 'Terminal' }])

    // Screenshot saves PNG and returns path for read_image
    const shot = JSON.parse(await tools.get('xfce_desktop_screenshot').execute({}, { agent: { session: { requestHeader: () => ({ config: { provider: 'test', model: 'vision' } }) } } }))
    assert.match(shot.path, /\.xfce-desktop-screenshots\/xfce-\d+\.png$/)
    assert.deepEqual(shot.coordinateSpace, { width: 1280, height: 720 })

    // Open URL & launch app
    await tools.get('xfce_desktop_open_url').execute({ url: 'https://example.com' }, {})
    await tools.get('xfce_desktop_launch_app').execute({ app: 'terminal' }, {})
    assert.equal(spawned.length, 2)
    assert.equal(spawned[0].args[0], 'https://example.com')
    assert.equal(spawned[1].cmd, 'xfce4-terminal')

    // Click, ASCII type, Chinese clipboard type, and shortcut key
    await tools.get('xfce_desktop_click').execute({ x: 320, y: 180, button: 'double' }, {})
    const asciiRes = JSON.parse(await tools.get('xfce_desktop_type').execute({ text: 'hello world', press_enter: true }, {}))
    assert.equal(asciiRes.mode, 'xdotool')
    const cnRes = JSON.parse(await tools.get('xfce_desktop_type').execute({ text: '你好世界' }, {}))
    assert.equal(cnRes.mode, 'clipboard')
    await tools.get('xfce_desktop_key').execute({ key: 'ctrl+l' }, {})

    assert.ok(execCalls.some(c => c.cmd === 'xclip' && c.input === '你好世界'))
    assert.ok(execCalls.some(c => c.cmd === 'xdotool' && c.args.includes('ctrl+v')))
    assert.ok(execCalls.some(c => c.cmd === 'xdotool' && c.args.includes('ctrl+l')))
  } finally {
    if (prev === undefined) delete process.env.DS_DOT_DESKTOP_ENABLED
    else process.env.DS_DOT_DESKTOP_ENABLED = prev
  }
})

test('Android lifecycle delegates to its authenticated native host and preserves failures', async t => {
  const { createServer } = await import('node:http')
  const { once } = await import('node:events')
  const { existsSync, mkdirSync, rmSync } = await import('node:fs')
  const { controlXfceDesktop, xfceLifecycleStatus } = await import('../packages/xfce-control/lib/lifecycle.js')
  const root = mkdtempSync(join(tmpdir(), 'xfce-host-test-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = root
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(root, { recursive: true, force: true })
  })
  const calls = []
  const host = createServer((req, res) => {
    calls.push({ path: req.url, method: req.method, authorization: req.headers.authorization })
    res.setHeader('Content-Type', 'application/json')
    if (req.url === '/restart') {
      res.writeHead(503); res.end(JSON.stringify({ error: 'Desktop startup failed' })); return
    }
    res.end(JSON.stringify({ state: req.url === '/pause' ? 'paused' : 'running', vncPort: 6080 }))
  }).listen(0, '127.0.0.1')
  await once(host, 'listening')
  t.after(() => { host.closeAllConnections(); host.close() })
  mkdirSync(join(root, 'runtime'))
  writeFileSync(join(root, 'runtime/xfce-host.json'), JSON.stringify({ port: host.address().port, token: 'test-only', pid: null, vncPort: 6080 }))
  assert.equal(xfceLifecycleStatus().state, existsSync('/usr/local/bin/pa-xfce-start') ? 'stopped' : 'unavailable')
  assert.equal((await controlXfceDesktop('start')).state, 'running')
  assert.equal((await controlXfceDesktop('pause')).state, 'paused')
  await assert.rejects(controlXfceDesktop('restart'), /Desktop startup failed/)
  assert.deepEqual(calls, ['start', 'pause', 'restart'].map(action => ({ path: '/' + action, method: 'POST', authorization: 'Bearer test-only' })))
})
