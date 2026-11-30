import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { openIdentity, revokeAccountSessions } from '../../gateway/lib/identity.js'
import { MODEL_PROVIDER_CATALOG, readModelProviders, saveModelProvider, testModelProvider } from '../../gateway/lib/model-providers.js'
import { hashPassword } from '../../gateway/lib/password.js'
import { readNewPassword } from './password-input.ts'
import { initializeProductState } from './product-home.ts'

async function readSecretLine(promptText: string): Promise<string> {
  const silent = new Writable({ write(_chunk, _encoding, done) { done() } })
  const rl = createInterface({ input: process.stdin, output: silent, terminal: true })
  const abort = new AbortController()
  rl.once('SIGINT', () => abort.abort())
  rl.once('close', () => abort.abort())
  try {
    process.stderr.write(promptText)
    return (await rl.question('', { signal: abort.signal })).trim()
  } finally {
    rl.close()
    process.stderr.write('\n')
  }
}

export async function runInitCli(root: string): Promise<void> {
  if (!process.stdin.isTTY) {
    throw new Error('`ds-dot init` requires an interactive terminal. For scripts, use `ds-dot account passwd` and edit `.credentials.yaml`.')
  }

  console.log('\n=== Personal Agent 初始化向导 ===\n')

  // Step 1: Initialize product home
  await initializeProductState(root)
  console.log(`[1/4] 数据目录已就绪：${root}\n`)

  const ask = async (question: string): Promise<string> => {
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try {
      return (await rl.question(question)).trim()
    } finally {
      rl.close()
    }
  }

  // Step 2: Configure model provider
  console.log('[2/4] 配置默认模型供应商（回车跳过或保留现状）')
  const providersSnapshot = readModelProviders(root)
  MODEL_PROVIDER_CATALOG.forEach((spec, idx) => {
    const view = providersSnapshot.items.find(i => i.id === spec.id)
    const tag = view?.active ? ' (当前激活)' : view?.configured ? ' (已配置)' : ''
    console.log(`  ${idx + 1}. ${spec.displayName} [${spec.id}]${tag}`)
  })
  const choice = await ask('选择供应商编号 [1-6，回车跳过]: ')
  const chosenIdx = Number(choice)
  if (choice && Number.isInteger(chosenIdx) && chosenIdx >= 1 && chosenIdx <= MODEL_PROVIDER_CATALOG.length) {
    const spec = MODEL_PROVIDER_CATALOG[chosenIdx - 1]!
    const currentView = providersSnapshot.items.find(i => i.id === spec.id)
    const defaultModel = currentView?.model || spec.models[0]!
    const modelInput = await ask(`选择模型 (默认 ${defaultModel}，可选: ${spec.models.join(', ')}): `)
    const model = modelInput || defaultModel
    const apiKey = await readSecretLine(`输入 ${spec.apiKeyEnv}${currentView?.configured ? ' (回车保留现有 Key)' : ''}: `)
    saveModelProvider(root, spec.id, { model, ...(apiKey ? { apiKey } : {}) })
    console.log(`已保存模型配置：${spec.displayName} / ${model}`)
    const testNow = await ask('是否立即测试模型连通性？[y/N]: ')
    if (/^y(es)?$/i.test(testNow)) {
      const result = await testModelProvider(root, spec.id, { model, ...(apiKey ? { apiKey } : {}) })
      console.log(result.ok ? `连通性测试通过：${result.message}` : `连通性测试失败：${result.message}`)
    }
  } else {
    console.log('已跳过模型供应商配置。')
  }
  console.log('')

  // Step 3: Admin password
  console.log('[3/4] 配置管理员（admin）登录密码（启用远端 --proxy 必需）')
  let hasPassword = false
  {
    using db = openIdentity(root)
    const row = db.prepare(`
      SELECT (a.password_hash IS NOT NULL) AS has_pwd
      FROM instance i JOIN accounts a ON a.id = i.admin_id
      WHERE i.singleton = 1
    `).get() as { has_pwd?: number } | undefined
    hasPassword = Boolean(row?.has_pwd)
  }
  const shouldSetPassword = !hasPassword
    ? !/^n(o)?$/i.test(await ask('尚未设置管理员密码，是否现在设置？[Y/n]: '))
    : /^y(es)?$/i.test(await ask('管理员密码已设置，是否重新设置？[y/N]: '))

  if (shouldSetPassword) {
    const password = await readNewPassword()
    const hash = await hashPassword(password)
    using db = openIdentity(root)
    const admin = db.prepare('SELECT admin_id FROM instance WHERE singleton = 1').get() as { admin_id: string }
    db.prepare('UPDATE accounts SET password_hash = ? WHERE id = ?').run(hash, admin.admin_id)
    revokeAccountSessions(db, admin.admin_id)
    console.log('管理员密码已更新。')
  } else {
    console.log('已跳过密码设置。')
  }
  console.log('')

  // Step 4: Deployment guide
  console.log('[4/4] 启动与远端连接指引')
  const enableRemote = !/^n(o)?$/i.test(await ask('是否需要开启远端直连监听（--proxy）？[Y/n]: '))
  if (enableRemote) {
    const portInput = await ask('远端监听端口 [默认 3091]: ')
    const port = /^\d{1,5}$/.test(portInput) && Number(portInput) <= 65535 ? portInput : '3091'
    console.log('\n初始化完成！你可以使用以下方式启动服务：')
    console.log(`  1. 反代 HTTPS 模式（推荐，监听本机 127.0.0.1:${port}）：`)
    console.log(`     ds-dot gateway --proxy ${port}`)
    console.log('     Caddy 反代示例：')
    console.log(`       dot.example.com { reverse_proxy 127.0.0.1:${port} }`)
    console.log(`  2. 局域网 / Tailscale 直连模式：`)
    console.log(`     ds-dot gateway --proxy ${port} --proxy-host 0.0.0.0`)
    console.log('\n常用运维命令：')
    console.log('  ds-dot status                 查看服务状态')
    console.log('  ds-dot doctor                 环境与配置自检')
    console.log('  ds-dot account create <user>  创建团队成员账号\n')
  } else {
    console.log('\n初始化完成！本机启动命令：')
    console.log('  ds-dot gateway\n')
  }
}
