import { readAccountUserProfile } from '../../core/lib/index.js'
import { alwaysOnBuiltinPlugins, nativeConfigPath, nativePluginEnabled, setNativePluginEnabled } from '../../dsh-cli/packages/native-capabilities/lib/settings.js'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { readPluginIconSvg, svgToDataUrl } from './plugin-icons.ts'

export type PluginAuthMode = 'none' | 'key' | 'oauth' | 'oauth_or_token'

export type PluginConfigField = {
  key: string
  label: string
  placeholder: string
  secret?: boolean
  section?: 'primary' | 'oauth'
}

export type PluginItem = {
  id: string
  name: string
  summary: string
  group: '常用工具' | '内置能力' | '运行时扩展'
  iconKey: string
  iconDataUrl?: string
  authMode: PluginAuthMode
  oauthLabel?: string
  callbackPath?: string
  helpUrl?: string
  capabilities: string[]
  configFields: PluginConfigField[]
  source: 'catalog' | 'runtime'
  version?: string
  installed: boolean
  enabled: boolean
  configured: boolean
  authorizedAccount?: string
  configuredSecrets?: string[]
  config: Record<string, string>
  updated_at?: string
}

type PersistedPluginState = {
  installed: boolean
  enabled: boolean
  config: Record<string, string>
  authorizedAccount?: string
  accessToken?: string
  refreshToken?: string
  updated_at: string
}

type PersistedPluginsFile = {
  version: 1
  plugins: Record<string, PersistedPluginState>
}

type CatalogEntry = {
  id: string
  name: string
  summary: string
  group: '常用工具' | '内置能力'
  iconKey: string
  authMode: PluginAuthMode
  oauthLabel?: string
  callbackPath?: string
  helpUrl?: string
  capabilities: string[]
  configFields: PluginConfigField[]
}

const CATALOG: CatalogEntry[] = [
  {
    id: 'qq-mail',
    name: 'QQ 邮箱',
    summary: '查阅收件箱、检索邮件内容与整理待办事项。',
    group: '常用工具',
    iconKey: 'qq-mail',
    authMode: 'key',
    helpUrl: 'https://service.mail.qq.com/detail/0/75',
    capabilities: ['搜索与阅读收件箱邮件', '汇总重要邮件与待办', '辅助起草回复草稿'],
    configFields: [
      { key: 'email', label: 'QQ 邮箱地址', placeholder: 'example@qq.com', section: 'primary' },
      { key: 'authCode', label: '16 位 IMAP/SMTP 授权码', placeholder: '输入 16 位授权码', secret: true, section: 'primary' },
    ],
  },
  {
    id: 'feishu',
    name: '飞书',
    summary: '网页 OAuth 授权接入飞书消息、文档与日程协作。',
    group: '常用工具',
    iconKey: 'feishu',
    authMode: 'oauth',
    oauthLabel: '前往飞书网页授权',
    callbackPath: '/api/v1/plugins/feishu/oauth/callback',
    helpUrl: 'https://open.feishu.cn/app',
    capabilities: ['网页 OAuth 授权登录飞书账号', '阅读群聊消息与云文档', '同步协作待办与日程'],
    configFields: [
      { key: 'appId', label: 'App ID', placeholder: 'cli_xxxxxxxxxx', section: 'oauth' },
      { key: 'appSecret', label: 'App Secret', placeholder: '输入飞书应用 App Secret', secret: true, section: 'oauth' },
    ],
  },
  {
    id: 'github',
    name: 'GitHub',
    summary: '支持网页 OAuth 授权或 Token，查阅仓库、Issue 与 PR。',
    group: '常用工具',
    iconKey: 'github',
    authMode: 'oauth_or_token',
    oauthLabel: '前往 GitHub 网页授权',
    callbackPath: '/api/v1/plugins/github/oauth/callback',
    helpUrl: 'https://github.com/settings/tokens',
    capabilities: ['查阅代码仓库与提交记录', '跟进 Issue 与 Pull Request', '汇总研发进展与变更'],
    configFields: [
      { key: 'token', label: 'Personal Access Token', placeholder: 'ghp_... 或 github_pat_...', secret: true, section: 'primary' },
      { key: 'clientId', label: 'OAuth Client ID', placeholder: 'Ov23li...', section: 'oauth' },
      { key: 'clientSecret', label: 'OAuth Client Secret', placeholder: '输入 OAuth App Secret', secret: true, section: 'oauth' },
    ],
  },
  {
    id: 'device-bridge',
    name: '设备能力桥接',
    summary: '安全访问本机剪贴板、系统分享、日历、相册、通讯录、定位、通知与短信等原生能力。',
    group: '内置能力',
    iconKey: 'device-bridge',
    authMode: 'none',
    capabilities: [
      '读写剪贴板与读取系统分享收件箱',
      '查询/创建系统日历与设置闹钟提醒',
      '读取最近截图/相册、通讯录与定位信息',
      '发送本地通知、语音播报与查询通知栏/短信/应用使用统计',
    ],
    configFields: [],
  },
  {
    id: 'phone-desktop',
    name: '手机屏幕操作',
    summary: '通过安卓无障碍服务感知当前屏幕界面并执行点击、滑动与输入等自动化操作。',
    group: '内置能力',
    iconKey: 'phone-desktop',
    authMode: 'none',
    capabilities: [
      '截取当前屏幕并解析界面控件树',
      '执行点击、长按、滑动与文本输入',
      '启动已安装应用与返回主屏幕',
    ],
    configFields: [],
  },
  {
    id: 'xfce-desktop',
    name: '虚拟 Linux 桌面',
    summary: '在隔离的本地 Ubuntu XFCE 桌面中运行浏览器与桌面应用，支持 noVNC 实时查看。',
    group: '内置能力',
    iconKey: 'xfce-desktop',
    authMode: 'none',
    capabilities: [
      '启动与管理离线 macOS 风格 XFCE 桌面',
      '打开隔离浏览器并执行页面交互',
      '桌面截图、鼠标点击与中英文键盘输入',
    ],
    configFields: [],
  },
  {
    id: 'calendar',
    name: '日历',
    summary: '内置日程管理与提醒同步。',
    group: '内置能力',
    iconKey: 'calendar',
    authMode: 'none',
    capabilities: ['查看近期日程与空档', '创建与修改本地日程', '定时提醒通知'],
    configFields: [],
  },
  {
    id: 'web',
    name: '网页研究',
    summary: '内置网页检索与内容读取能力。',
    group: '内置能力',
    iconKey: 'web',
    authMode: 'none',
    capabilities: ['搜索公开网页信息', '读取网页正文', '整理摘要与来源'],
    configFields: [],
  },
]

const DEFAULT_INSTALLED = alwaysOnBuiltinPlugins

type PendingOAuth = {
  root: string
  account: string
  pluginId: 'feishu' | 'github'
  redirectUri: string
  expiresAt: number
}

const pendingOAuthStates = new Map<string, PendingOAuth>()

function pruneExpiredOAuth(): void {
  const now = Date.now()
  for (const [state, entry] of pendingOAuthStates) {
    if (entry.expiresAt <= now) pendingOAuthStates.delete(state)
  }
}

function pluginsFilePath(root: string, account: string): string {
  return join(root, 'accounts', account, 'plugins.json')
}

function readPersisted(root: string, account: string): Record<string, PersistedPluginState> {
  const filePath = pluginsFilePath(root, account)
  if (!existsSync(filePath)) return {}
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<PersistedPluginsFile>
    if (!raw.plugins || typeof raw.plugins !== 'object') return {}
    return raw.plugins
  } catch {
    return {}
  }
}

function writePersisted(root: string, account: string, plugins: Record<string, PersistedPluginState>): void {
  const filePath = pluginsFilePath(root, account)
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  const payload: PersistedPluginsFile = { version: 1, plugins }
  writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, filePath)
}

const SYSTEM_MANAGED_PLUGINS = new Set([
  '@deepseek-ai/dsh-cua-bundle',
  '@deepseek-ai/dsh-computer-use',
  '@deepseek-ai/dsh-cua',
  '@deepseek-ai/dsh-experimental-cua-macos',
  '@deepseek-ai/dsh-browser-use',
  '@playwright/mcp',
])

function discoverRuntimePlugins(root: string): Array<{ id: string; name: string; version: string }> {
  const pkgPath = join(root, 'profiles', 'headless', 'package.json')
  if (!existsSync(pkgPath)) return []
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { dependencies?: Record<string, string> }
    const deps = pkg.dependencies ?? {}
    return Object.entries(deps)
      .filter(([pkgName]) => !SYSTEM_MANAGED_PLUGINS.has(pkgName))
      .map(([pkgName, version]) => ({
        id: 'dsh-' + pkgName.replace(/^@/, '').replace(/[^a-zA-Z0-9_-]+/g, '-').toLowerCase(),
        name: pkgName,
        version: String(version),
      }))
  } catch {
    return []
  }
}

function computeConfigured(entry: CatalogEntry, saved?: PersistedPluginState): boolean {
  if (entry.authMode === 'none') return true
  const config = saved?.config ?? {}
  if (entry.id === 'qq-mail') {
    return Boolean(config.email?.trim() && config.authCode?.trim())
  }
  if (entry.id === 'feishu') {
    return Boolean(saved?.accessToken || saved?.authorizedAccount)
  }
  if (entry.id === 'github') {
    return Boolean(saved?.accessToken || saved?.authorizedAccount || config.token?.trim())
  }
  return entry.configFields.every(f => typeof config[f.key] === 'string' && config[f.key]!.trim().length > 0)
}

/** Internal change detector; only an invalidation event is sent to clients. */
export function pluginStateRevision(root: string, account: string): string {
  const digest = createHash('sha256')
  for (const path of [pluginsFilePath(root, account), nativeConfigPath(join(root, 'accounts', account)), join(root, 'profiles', 'headless', 'package.json')]) {
    try {
      digest.update(readFileSync(path))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      digest.update('missing')
    }
    digest.update('\0')
  }
  return digest.digest('hex')
}

export function listPlugins(root: string, account: string): PluginItem[] {
  const persisted = readPersisted(root, account)
  const items: PluginItem[] = CATALOG.map(entry => {
    const saved = persisted[entry.id]
    const installed = alwaysOnBuiltinPlugins.has(entry.id) ? true : (saved ? saved.installed : DEFAULT_INSTALLED.has(entry.id))
    const enabled = alwaysOnBuiltinPlugins.has(entry.id) || (nativePluginEnabled(join(root, 'accounts', account), entry.id) ?? (saved ? saved.enabled : installed))
    const config = saved?.config ?? {}
    const svg = readPluginIconSvg(root, account, entry.id)
    return {
      ...entry,
      ...(svg ? { iconDataUrl: svgToDataUrl(svg) } : {}),
      source: 'catalog',
      installed,
      enabled: installed && enabled,
      configured: computeConfigured(entry, saved),
      ...(saved?.authorizedAccount ? { authorizedAccount: saved.authorizedAccount } : {}),
      config: Object.fromEntries(Object.entries(config).filter(([key]) => !entry.configFields.some(field => field.key === key && field.secret))),
      configuredSecrets: entry.configFields.filter(field => field.secret && config[field.key]).map(field => field.key),
      ...(saved?.updated_at ? { updated_at: saved.updated_at } : {}),
    }
  })

  for (const rt of discoverRuntimePlugins(root)) {
    const saved = persisted[rt.id]
    const svg = readPluginIconSvg(root, account, rt.id)
    items.push({
      id: rt.id,
      name: rt.name,
      summary: `DSH 运行时扩展包（${rt.version}）`,
      group: '运行时扩展',
      iconKey: 'runtime',
      ...(svg ? { iconDataUrl: svgToDataUrl(svg) } : {}),
      authMode: 'none',
      capabilities: ['由 DSH Headless Profile 加载运行'],
      configFields: [],
      source: 'runtime',
      version: rt.version,
      installed: true,
      enabled: saved ? saved.enabled : true,
      configured: true,
      config: saved?.config ?? {},
      ...(saved?.updated_at ? { updated_at: saved.updated_at } : {}),
    })
  }

  return items
}

export function updatePlugin(
  root: string,
  account: string,
  id: string,
  patch: { installed?: boolean; enabled?: boolean; config?: Record<string, string>; clearSecrets?: string[] },
): PluginItem | null {
  const currentList = listPlugins(root, account)
  const target = currentList.find(item => item.id === id)
  if (!target) return null

  const persisted = readPersisted(root, account)
  const existing = persisted[id]
  const nextInstalled =
    target.source === 'runtime' || alwaysOnBuiltinPlugins.has(id)
      ? true
      : typeof patch.installed === 'boolean'
        ? patch.installed
        : target.installed
  const nextEnabled = alwaysOnBuiltinPlugins.has(id) ? true :
    !nextInstalled || patch.installed === false
      ? false
      : typeof patch.enabled === 'boolean'
        ? patch.enabled
        : patch.installed === true
          ? true
          : target.enabled

  const nextConfig: Record<string, string> = { ...existing?.config }
  if (patch.config && typeof patch.config === 'object') {
    for (const field of target.configFields) {
      if (field.key in patch.config && typeof patch.config[field.key] === 'string') {
        const value = patch.config[field.key]!.trim().slice(0, 2000)
        if (!field.secret || value) nextConfig[field.key] = value
      }
    }
  }

  for (const field of target.configFields) {
    if (field.secret && patch.clearSecrets?.includes(field.key)) delete nextConfig[field.key]
  }
  const now = new Date().toISOString()
  const nextState: PersistedPluginState = {
    installed: nextInstalled,
    enabled: nextEnabled,
    config: nextConfig,
    ...(nextInstalled && existing?.authorizedAccount ? { authorizedAccount: existing.authorizedAccount } : {}),
    ...(nextInstalled && existing?.accessToken ? { accessToken: existing.accessToken } : {}),
    ...(nextInstalled && existing?.refreshToken ? { refreshToken: existing.refreshToken } : {}),
    updated_at: now,
  }
  if (!setNativePluginEnabled(join(root, 'accounts', account), id, nextInstalled && nextEnabled)) {
    persisted[id] = nextState
    writePersisted(root, account, persisted)
  }

  const catalogEntry = CATALOG.find(c => c.id === id)
  const { authorizedAccount: _dropped, ...baseTarget } = target
  return {
    ...baseTarget,
    installed: nextInstalled,
    enabled: nextEnabled,
    configured: catalogEntry ? computeConfigured(catalogEntry, nextState) : true,
    ...(nextState.authorizedAccount ? { authorizedAccount: nextState.authorizedAccount } : {}),
    config: Object.fromEntries(Object.entries(nextConfig).filter(([key]) => !target.configFields.some(field => field.key === key && field.secret))),
    configuredSecrets: target.configFields.filter(field => field.secret && nextConfig[field.key]).map(field => field.key),
    updated_at: now,
  }
}

export async function verifyPlugin(
  root: string,
  account: string,
  id: string,
): Promise<{ ok: boolean; message: string; item?: PluginItem }> {
  const t = (zh: string, en: string) => readAccountUserProfile(join(root, 'accounts', account)).language === 'en' ? en : zh
  const persisted = readPersisted(root, account)
  const saved = persisted[id]
  const config = saved?.config ?? {}

  if (id === 'qq-mail') {
    const email = (config.email ?? '').trim()
    const authCode = (config.authCode ?? '').trim()
    if (!/^[^\s@]+@(?:qq\.com|foxmail\.com|vip\.qq\.com)$/i.test(email)) {
      return { ok: false, message: t('请输入有效的 QQ 邮箱地址（@qq.com / @foxmail.com）', "Enter a valid QQ email address (@qq.com or @foxmail.com)") }
    }
    if (!/^\S{16}$/.test(authCode)) {
      return { ok: false, message: t('QQ 邮箱 IMAP/SMTP 授权码须为 16 位字符', "The QQ Mail IMAP/SMTP authorization code must contain 16 characters") }
    }
    persisted[id] = {
      ...(saved ?? { installed: true, enabled: true, config }),
      installed: true,
      enabled: true,
      authorizedAccount: email,
      updated_at: new Date().toISOString(),
    }
    writePersisted(root, account, persisted)
    const item = listPlugins(root, account).find(i => i.id === id)
    return { ok: true, message: t(`QQ 邮箱 ${email} 配置校验通过`, `QQ Mail ${email} configuration verified`), ...(item ? { item } : {}) }
  }

  if (id === 'github') {
    const token = (saved?.accessToken || config.token || '').trim()
    if (!token) {
      return { ok: false, message: t('请先填写 Personal Access Token 或完成网页 OAuth 授权', "Enter a Personal Access Token or authorize in your browser first") }
    }
    try {
      const res = await fetch('https://api.github.com/user', {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'ds-dot-gateway',
        },
        signal: AbortSignal.timeout(10_000),
      })
      if (!res.ok) {
        return { ok: false, message: t(`GitHub 验证失败（HTTP ${res.status}），请检查 Token 是否有效`, `GitHub verification failed (HTTP ${res.status}). Check your token.`) }
      }
      const user = (await res.json()) as { login?: string; name?: string }
      const handle = user.login ? `@${user.login}` : user.name || t('GitHub 用户', "GitHub user")
      persisted[id] = {
        ...(saved ?? { installed: true, enabled: true, config }),
        installed: true,
        enabled: true,
        authorizedAccount: handle,
        updated_at: new Date().toISOString(),
      }
      writePersisted(root, account, persisted)
      const item = listPlugins(root, account).find(i => i.id === id)
      return { ok: true, message: t(`已连接 GitHub 账号 ${handle}`, `Connected to GitHub account ${handle}`), ...(item ? { item } : {}) }
    } catch {
      return { ok: false, message: t('无法连接 GitHub API，请检查网络后重试', "Cannot connect to GitHub. Check your network and try again.") }
    }
  }

  return { ok: false, message: t('该插件暂不支持独立验证', "This plugin does not support standalone verification") }
}

export function startPluginOAuth(
  root: string,
  account: string,
  pluginId: string,
  origin: string,
): { authorizationUrl: string; state: string } {
  pruneExpiredOAuth()
  if (pluginId !== 'feishu' && pluginId !== 'github') {
    throw new Error('oauth_not_supported')
  }
  const persisted = readPersisted(root, account)
  const config = persisted[pluginId]?.config ?? {}
  const state = randomBytes(24).toString('base64url')
  const redirectUri = `${origin.replace(/\/+$/, '')}/api/v1/plugins/${pluginId}/oauth/callback`

  if (pluginId === 'feishu') {
    const appId = (config.appId ?? '').trim()
    const appSecret = (config.appSecret ?? '').trim()
    if (!appId || !appSecret) throw new Error('missing_oauth_credentials')
    pendingOAuthStates.set(state, {
      root,
      account,
      pluginId: 'feishu',
      redirectUri,
      expiresAt: Date.now() + 10 * 60 * 1000,
    })
    const params = new URLSearchParams({
      app_id: appId,
      redirect_uri: redirectUri,
      state,
    })
    return {
      authorizationUrl: `https://accounts.feishu.cn/open-apis/authen/v1/authorize?${params.toString()}`,
      state,
    }
  }

  const clientId = (config.clientId ?? '').trim()
  const clientSecret = (config.clientSecret ?? '').trim()
  if (!clientId || !clientSecret) throw new Error('missing_oauth_credentials')
  pendingOAuthStates.set(state, {
    root,
    account,
    pluginId: 'github',
    redirectUri,
    expiresAt: Date.now() + 10 * 60 * 1000,
  })
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: 'read:user repo',
    state,
  })
  return {
    authorizationUrl: `https://github.com/login/oauth/authorize?${params.toString()}`,
    state,
  }
}

export async function completePluginOAuthCallback(
  pluginId: string,
  code: string,
  state: string,
): Promise<{ ok: boolean; title: string; detail: string }> {
  pruneExpiredOAuth()
  const pending = pendingOAuthStates.get(state)
  const t = (zh: string, en: string) => pending && readAccountUserProfile(join(pending.root, 'accounts', pending.account)).language === 'en' ? en : zh
  if (!pending || pending.pluginId !== pluginId) {
    return { ok: false, title: t('授权已失效', "Authorization expired"), detail: t('授权链接已过期或不匹配，请返回应用重新发起授权。', "The authorization link has expired or does not match. Return to the app and try again.") }
  }
  pendingOAuthStates.delete(state)

  const persisted = readPersisted(pending.root, pending.account)
  const saved = persisted[pluginId] ?? { installed: true, enabled: true, config: {}, updated_at: new Date().toISOString() }
  const config = saved.config ?? {}

  if (pluginId === 'feishu') {
    try {
      const appTokenRes = await fetch('https://open.feishu.cn/open-apis/auth/v3/app_access_token/internal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ app_id: config.appId, app_secret: config.appSecret }),
        signal: AbortSignal.timeout(12_000),
      })
      const appTokenJson = (await appTokenRes.json()) as { code?: number; app_access_token?: string; msg?: string }
      if (!appTokenRes.ok || !appTokenJson.app_access_token) {
        return { ok: false, title: t('飞书应用凭证无效', "Invalid Feishu credentials"), detail: appTokenJson.msg || t('请检查 App ID 与 App Secret 是否正确。', "Check your App ID and App Secret.") }
      }

      const oidcRes = await fetch('https://open.feishu.cn/open-apis/authen/v1/oidc/access_token', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${appTokenJson.app_access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ grant_type: 'authorization_code', code }),
        signal: AbortSignal.timeout(12_000),
      })
      const oidcJson = (await oidcRes.json()) as {
        code?: number
        msg?: string
        data?: { access_token?: string; refresh_token?: string }
      }
      const userToken = oidcJson.data?.access_token
      if (!oidcRes.ok || !userToken) {
        return { ok: false, title: t('飞书换取令牌失败', "Could not obtain a Feishu token"), detail: oidcJson.msg || t('请确认回调地址已在飞书开放平台白名单中。', "Check that the callback URL is allowed in your Feishu app settings.") }
      }

      let accountName = t('飞书已授权用户', "Authorized Feishu user")
      try {
        const infoRes = await fetch('https://open.feishu.cn/open-apis/authen/v1/user_info', {
          headers: { Authorization: `Bearer ${userToken}` },
          signal: AbortSignal.timeout(8_000),
        })
        const infoJson = (await infoRes.json()) as { data?: { name?: string; en_name?: string } }
        if (infoJson.data?.name) accountName = infoJson.data.name
        else if (infoJson.data?.en_name) accountName = infoJson.data.en_name
      } catch {
        // optional user info lookup
      }

      persisted.feishu = {
        ...saved,
        installed: true,
        enabled: true,
        accessToken: userToken,
        ...(oidcJson.data?.refresh_token ? { refreshToken: oidcJson.data.refresh_token } : {}),
        authorizedAccount: accountName,
        updated_at: new Date().toISOString(),
      }
      writePersisted(pending.root, pending.account, persisted)
      return { ok: true, title: t('飞书授权成功', "Feishu authorization complete"), detail: t(`已连接飞书账号「${accountName}」，你可以关闭此页面返回应用。`, `Connected to Feishu account ${accountName}. You can close this page and return to the app.`) }
    } catch {
      return { ok: false, title: t('飞书授权异常', "Feishu authorization failed"), detail: t('请求飞书开放平台失败，请检查网络后重试。', "Cannot connect to Feishu. Check your network and try again.") }
    }
  }

  if (pluginId === 'github') {
    try {
      const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          client_id: config.clientId,
          client_secret: config.clientSecret,
          code,
          redirect_uri: pending.redirectUri,
        }),
        signal: AbortSignal.timeout(12_000),
      })
      const tokenJson = (await tokenRes.json()) as { access_token?: string; error_description?: string }
      if (!tokenRes.ok || !tokenJson.access_token) {
        return { ok: false, title: t('GitHub 授权失败', "GitHub authorization failed"), detail: tokenJson.error_description || t('无法换取访问令牌。', "Could not obtain an access token.") }
      }

      let handle = t('GitHub 已授权用户', "Authorized GitHub user")
      try {
        const userRes = await fetch('https://api.github.com/user', {
          headers: {
            Authorization: `Bearer ${tokenJson.access_token}`,
            Accept: 'application/vnd.github+json',
            'User-Agent': 'ds-dot-gateway',
          },
          signal: AbortSignal.timeout(8_000),
        })
        const userJson = (await userRes.json()) as { login?: string; name?: string }
        if (userJson.login) handle = `@${userJson.login}`
        else if (userJson.name) handle = userJson.name
      } catch {
        // optional user lookup
      }

      persisted.github = {
        ...saved,
        installed: true,
        enabled: true,
        accessToken: tokenJson.access_token,
        authorizedAccount: handle,
        updated_at: new Date().toISOString(),
      }
      writePersisted(pending.root, pending.account, persisted)
      return { ok: true, title: t('GitHub 授权成功', "GitHub authorization complete"), detail: t(`已连接 GitHub 账号 ${handle}，你可以关闭此页面返回应用。`, `Connected to GitHub account ${handle}. You can close this page and return to the app.`) }
    } catch {
      return { ok: false, title: t('GitHub 授权异常', "GitHub authorization failed"), detail: t('请求 GitHub 失败，请检查网络后重试。', "Cannot connect to GitHub. Check your network and try again.") }
    }
  }

  return { ok: false, title: t('不支持的授权类型', "Unsupported authorization type"), detail: t('请返回应用重试。', "Return to the app and try again.") }
}
