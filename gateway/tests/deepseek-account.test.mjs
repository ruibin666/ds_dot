import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { getDeepSeekAccountManager } from '../lib/deepseek-account.js'

test('DeepSeek OAuth PKCE flow writes DSH-compatible grant record, reads profile/balance, and signs out', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ds-account-test-'))
  let lastChallenge = ''
  let lastState = ''
  let lastRedirect = ''
  let logoutCalled = false

  const mockPlatform = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const bodyText = Buffer.concat(chunks).toString('utf8')
    const json = bodyText ? JSON.parse(bodyText) : {}
    const origin = `http://127.0.0.1:${mockPlatform.address().port}`

    if (req.url === '/auth-api/v0/dsh/auth_init' && req.method === 'POST') {
      lastChallenge = json.code_challenge
      lastState = json.state
      lastRedirect = json.redirect_uri
      assert.equal(json.code_challenge_method, 'S256')
      assert.equal(json.login_source, 'web')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          code: 0,
          data: {
            biz_code: 0,
            biz_data: {
              authorize_url: `${origin}/dsh/authorize?auth_id=auth-123`,
              authorize_id: 'auth-123',
              expires_in: 600,
            },
          },
        }),
      )
      return
    }

    if (req.url === '/auth-api/v0/dsh/auth_exchange' && req.method === 'POST') {
      const computed = createHash('sha256').update(json.code_verifier).digest('base64url')
      assert.equal(computed, lastChallenge)
      assert.equal(json.redirect_uri, lastRedirect)
      assert.equal(json.code, 'code-xyz')
      assert.ok(json.device_id)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          code: 0,
          data: {
            biz_code: 0,
            biz_data: {
              token: 'dsh_live_token_abc123',
              authorized_url: `${origin}/dsh/authorized?ok=1`,
              user: {
                id: 'usr_001',
                email: 'boss@example.com',
                mobile: '138****5678',
                id_profile: { name: 'Boss', picture: 'https://example.com/a.png' },
              },
            },
          },
        }),
      )
      return
    }

    if (req.url === '/auth-api/v0/users/current') {
      assert.equal(req.headers['x-dsh-auth-token'], 'dsh_live_token_abc123')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          code: 0,
          data: {
            biz_code: 0,
            biz_data: {
              id: 'usr_001',
              email: 'boss@example.com',
              mobile: '138****5678',
              id_profile: { name: 'Boss', picture: 'https://example.com/a.png' },
            },
          },
        }),
      )
      return
    }

    if (req.url === '/api/v0/users/get_user_summary') {
      assert.equal(req.headers['x-dsh-auth-token'], 'dsh_live_token_abc123')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          code: 0,
          data: {
            biz_code: 0,
            biz_data: {
              normal_wallets: [{ currency: 'CNY', balance: '12.50' }],
              bonus_wallets: [{ currency: 'CNY', balance: '2.00' }],
            },
          },
        }),
      )
      return
    }

    if (req.url === '/auth-api/v0/users/logout') {
      logoutCalled = true
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ code: 0, data: { biz_code: 0, biz_data: {} } }))
      return
    }

    res.writeHead(404).end()
  })

  const callbackServer = createServer(async (req, res) => {
    await getDeepSeekAccountManager(root).handleOAuthCallback(req, res)
  })

  await new Promise(resolve => mockPlatform.listen(0, '127.0.0.1', resolve))
  await new Promise(resolve => callbackServer.listen(0, '127.0.0.1', resolve))
  const prevOrigin = process.env.DSH_PLATFORM_ORIGIN
  process.env.DSH_PLATFORM_ORIGIN = `http://127.0.0.1:${mockPlatform.address().port}`

  try {
    const manager = getDeepSeekAccountManager(root)
    assert.equal(manager.getState().status, 'signed-out')

    const cbOrigin = `http://127.0.0.1:${callbackServer.address().port}`
    const started = await manager.startSignIn({ callbackOrigin: cbOrigin, client: { version: '1.0.0', locale: 'zh-CN' } })
    assert.equal(started.attempt?.phase, 'waiting-browser')
    assert.ok(started.attempt?.authorizeUrl?.includes('/dsh/authorize'))

    // Reject wrong state
    const badRes = await fetch(`${cbOrigin}/oauth/callback?code=code-xyz&state=wrong-state`, { redirect: 'manual' })
    assert.equal(badRes.status, 400)

    // Complete callback with valid state
    const okRes = await fetch(`${cbOrigin}/oauth/callback?code=code-xyz&state=${encodeURIComponent(lastState)}`, {
      redirect: 'manual',
    })
    assert.equal(okRes.status, 302)
    assert.ok(okRes.headers.get('location')?.includes('/dsh/authorized'))
    assert.ok(okRes.headers.get('location')?.includes('login_source=web'))

    const signedIn = manager.getState()
    assert.equal(signedIn.status, 'credential-stored')
    assert.equal(signedIn.active, false, 'sign-in stores credentials without changing the selected provider')
    assert.equal(signedIn.activeModel, 'deepseek-flash')
    const activated = await manager.activateModel()
    assert.equal(activated.active, true)
    assert.equal(activated.activeModel, 'deepseek-flash')

    // Verify .credentials.yaml structure matches @deepseek-ai/dsh-credentials-local
    const credsYaml = readFileSync(join(root, '.credentials.yaml'), 'utf8')
    assert.ok(credsYaml.includes('deepseek-account-platform/default'))
    assert.ok(credsYaml.includes('dsh_live_token_abc123'))

    const profile = await manager.getProfile()
    assert.equal(profile?.status, 'ready')
    assert.equal(profile?.value?.name, 'Boss')
    assert.equal(profile?.value?.contact, '138****5678')

    const balance = await manager.getBalance()
    assert.equal(balance?.status, 'ready')
    assert.equal(balance?.value?.recharge?.[0]?.balance, '12.50')

    const afterOut = await manager.signOut()
    assert.equal(afterOut.status, 'signed-out')
    await new Promise(r => setTimeout(r, 50))
    assert.equal(logoutCalled, true)
  } finally {
    if (prevOrigin === undefined) delete process.env.DSH_PLATFORM_ORIGIN
    else process.env.DSH_PLATFORM_ORIGIN = prevOrigin
    callbackServer.close()
    mockPlatform.close()
    rmSync(root, { recursive: true, force: true })
  }
})
