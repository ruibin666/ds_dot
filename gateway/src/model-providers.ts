import {
  editSharedModels,
  clearModelReasoning,
  modelConfig,
  readCredentialRef,
  readSharedModels,
  setModelFields,
  setModelProvider,
} from '../../dsh-cli/packages/config-editor/lib/shared-models.js'

export type ModelProviderSpec = {
  id: string
  providerKey: string
  displayName: string
  apiKeyEnv: string
  baseURL: string
  models: string[]
  isAnthropic?: boolean
  deepseekCompat?: boolean
}

export const MODEL_PROVIDER_CATALOG: readonly ModelProviderSpec[] = [
  {
    id: 'deepseek',
    providerKey: 'deepseek-chat-api',
    displayName: 'DeepSeek 官方 Chat API',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    baseURL: 'https://api.deepseek.com/v1',
    models: ['deepseek-chat', 'deepseek-reasoner', 'deepseek-flash'],
    deepseekCompat: true,
  },
  {
    id: 'openai',
    providerKey: 'openai-api',
    displayName: 'OpenAI 官方 API',
    apiKeyEnv: 'OPENAI_API_KEY',
    baseURL: 'https://api.openai.com/v1',
    models: ['gpt-4.1', 'gpt-4o', 'o4-mini'],
  },
  {
    id: 'anthropic',
    providerKey: 'anthropic-api',
    displayName: 'Anthropic API',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    baseURL: 'https://api.anthropic.com',
    models: ['claude-sonnet-4-20250514', 'claude-3-7-sonnet-latest', 'claude-3-5-haiku-latest'],
    isAnthropic: true,
  },
  {
    id: 'gemini',
    providerKey: 'gemini-api',
    displayName: 'Google Gemini API',
    apiKeyEnv: 'GEMINI_API_KEY',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
    models: ['gemini-2.5-pro', 'gemini-2.5-flash'],
  },
  {
    id: 'openrouter',
    providerKey: 'openrouter-api',
    displayName: 'OpenRouter API',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    baseURL: 'https://openrouter.ai/api/v1',
    models: ['deepseek/deepseek-chat-v3-0324', 'anthropic/claude-sonnet-4', 'openai/gpt-4o'],
  },
  {
    id: 'siliconflow',
    providerKey: 'siliconflow-api',
    displayName: '硅基流动 API',
    apiKeyEnv: 'SILICONFLOW_API_KEY',
    baseURL: 'https://api.siliconflow.cn/v1',
    models: ['deepseek-ai/DeepSeek-V3', 'deepseek-ai/DeepSeek-R1', 'Qwen/Qwen2.5-72B-Instruct'],
  },
  {
    id: 'custom', providerKey: 'custom-api', displayName: '自定义供应商',
    apiKeyEnv: 'CUSTOM_API_KEY', baseURL: '', models: [],
  },
]

export type ModelProviderView = {
  id: string
  active: boolean
  configured: boolean
  maskedKey: string | null
  baseURL: string
  model: string
}

export type ModelProvidersSnapshot = {
  activeProviderId: string
  activeModel: string
  items: ModelProviderView[]
}

function maskSecret(secret: string): string {
  const trimmed = secret.trim()
  if (trimmed.length <= 8) return '••••••••'
  return `${trimmed.slice(0, 5)}••••${trimmed.slice(-4)}`
}

function providerKeyToId(providerKey: string): string {
  if (providerKey === 'deepseek-account') {
    return 'deepseek-account'
  }
  if (providerKey === 'deepseek-official' || providerKey === 'deepseek-chat-api' || providerKey === 'deepseek-chat-quick') {
    return 'deepseek'
  }
  const matched = MODEL_PROVIDER_CATALOG.find(item => item.providerKey === providerKey || item.id === providerKey)
  return matched?.id ?? providerKey
}

function providerProfile(spec: ModelProviderSpec, model: string, previous: Record<string, any> = {}) {
  if (
    !previous ||
    typeof previous !== 'object' ||
    Array.isArray(previous) ||
    (previous.models !== undefined && !Array.isArray(previous.models))
  ) {
    throw new Error('model_config_expression_not_supported')
  }
  const models = new Map<string, Record<string, unknown>>()
  for (const item of previous.models ?? []) {
    if (typeof item === 'string') {
      models.set(item, { id: item, input: ['text', 'image'] })
    } else if (item && typeof item.id === 'string') {
      models.set(item.id, item)
    }
  }
  for (const id of [model, ...spec.models]) {
    if (!models.has(id)) {
      models.set(id, { id, input: ['text', 'image'] })
    }
  }
  // GPT-6.1 Sol function tools require Responses with the default reasoning mode.
  const solResponses = spec.id === 'openai' && model === 'gpt-6.1-sol'
    && spec.baseURL.replace(/\/+$/, '') === 'https://api.openai.com/v1'
    && (previous.api === undefined || previous.api === 'openai-completions')
  return {
    ...previous,
    displayName: spec.displayName,
    apiKeyEnv: spec.apiKeyEnv,
    api: solResponses ? 'openai-responses' : previous.api ?? (spec.isAnthropic ? 'anthropic-messages' : 'openai-completions'),
    baseURL: previous.baseURL ?? spec.baseURL,
    defaultInput: ['text', 'image'],
    headers: { ...previous.headers, 'Accept-Encoding': 'identity' },
    ...(spec.deepseekCompat ? { compat: { ...previous.compat, thinkingFormat: 'deepseek' } } : {}),
    models: [...models.values()],
  }
}

export function readModelProviders(root: string): ModelProvidersSnapshot {
  const active = readSharedModels(root)
  const activeProviderId = providerKeyToId(active.provider)

  const items: ModelProviderView[] = MODEL_PROVIDER_CATALOG.map(spec => {
    const rawKey = readCredentialRef(root, spec.apiKeyEnv) ?? ''
    const isActive = spec.id === activeProviderId
    const saved = active.providers[spec.providerKey]
    return {
      id: spec.id,
      active: isActive,
      configured: Boolean(rawKey),
      maskedKey: rawKey ? maskSecret(rawKey) : null,
      baseURL: saved?.baseURL ?? spec.baseURL,
      model: isActive && active.model ? active.model : saved?.preferredModel ?? '',
    }
  })

  return {
    activeProviderId,
    activeModel: active.model,
    items,
  }
}

export type ModelProviderInput = { model?: string; apiKey?: string; baseURL?: string; activate?: boolean }

function resolveProvider(id: string, input: ModelProviderInput): ModelProviderSpec {
  const spec = MODEL_PROVIDER_CATALOG.find(item => item.id === id)
  if (!spec) throw Object.assign(new Error('Unknown provider'), { status: 404, code: 'provider_not_found' })
  const raw = input.baseURL ?? spec.baseURL
  let url: URL
  try { url = new URL(raw) } catch {
    throw Object.assign(new Error('Invalid provider URL'), { status: 400, code: 'invalid_provider_url' })
  }
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) || url.username || url.password || url.search || url.hash) {
    throw Object.assign(new Error('Invalid provider URL'), { status: 400, code: 'invalid_provider_url' })
  }
  return { ...spec, baseURL: url.toString().replace(/\/+$/, '') }
}

/** Fetch the provider's actual catalog; never substitute preset model IDs. */
export async function listProviderModels(root: string, id: string, input: ModelProviderInput): Promise<{ models: string[] }> {
  const spec = resolveProvider(id, input)
  // Reuse credentials only for the exact configured endpoint.
  const savedURL = readSharedModels(root).providers[spec.providerKey]?.baseURL ?? MODEL_PROVIDER_CATALOG.find(item => item.id === id)!.baseURL
  const sameEndpoint = spec.baseURL === savedURL.replace(/\/+$/, '')
  const apiKey = input.apiKey?.trim() || (sameEndpoint ? readCredentialRef(root, spec.apiKeyEnv) : '')
  if (!apiKey) throw Object.assign(new Error('API key required'), { status: 400, code: 'api_key_required' })
  const endpoint = `${spec.baseURL}${spec.isAnthropic && !spec.baseURL.endsWith('/v1') ? '/v1' : ''}/models`
  const headers: Record<string, string> = spec.isAnthropic
    ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
    : { Authorization: `Bearer ${apiKey}` }
  const signal = AbortSignal.timeout(15000)
  const models = new Set<string>()
  let after: string | undefined
  do {
    const url = new URL(endpoint)
    if (spec.isAnthropic) {
      url.searchParams.set('limit', '1000')
      if (after) url.searchParams.set('after_id', after)
    }
    let response: Response
    try { response = await fetch(url, { headers, redirect: 'error', signal }) } catch {
      throw Object.assign(new Error('Provider unavailable'), { status: 502, code: 'provider_unavailable' })
    }
    if (!response.ok) throw Object.assign(new Error('Provider request failed'), {
      status: 502, code: response.status === 401 || response.status === 403 ? 'provider_auth_failed' : 'provider_models_failed',
    })
    const body = await response.json() as { data?: { id?: unknown }[]; has_more?: boolean; last_id?: string }
    if (!Array.isArray(body.data)) throw Object.assign(new Error('Invalid model list'), { status: 502, code: 'invalid_model_list' })
    for (const item of body.data) if (typeof item.id === 'string' && item.id.trim()) models.add(item.id)
    const next = spec.isAnthropic && body.has_more ? body.last_id : undefined
    if (next && next === after) throw Object.assign(new Error('Invalid model pagination'), { status: 502, code: 'invalid_model_list' })
    after = next
  } while (after)
  return { models: [...models] }
}

export async function saveModelProvider(
  root: string,
  id: string,
  input: ModelProviderInput,
): Promise<ModelProvidersSnapshot> {
  const spec = resolveProvider(id, input)

  const model = typeof input.model === 'string' && input.model.trim() ? input.model.trim() : spec.models[0]
  if (!model) throw Object.assign(new Error('Model required'), { status: 400, code: 'model_required' })
  const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : ''

  const savedURL = readSharedModels(root).providers[spec.providerKey]?.baseURL ?? MODEL_PROVIDER_CATALOG.find(item => item.id === id)!.baseURL
  if (!apiKey && spec.baseURL !== savedURL.replace(/\/+$/, '')) {
    throw Object.assign(new Error('API key required for changed endpoint'), { status: 400, code: 'api_key_required' })
  }
  const existingKey = readCredentialRef(root, spec.apiKeyEnv)
  if (!apiKey && !existingKey) {
    throw Object.assign(new Error('API key required'), { status: 400, code: 'api_key_required' })
  }

  await editSharedModels(
    root,
    document => {
      const config = modelConfig(document, 'llm-pi-ai') ?? {}
      const providers = { ...config.providers }
      setModelProvider(document, spec.providerKey, providerProfile(spec, model, { ...providers[spec.providerKey], preferredModel: model, ...(input.baseURL ? { baseURL: spec.baseURL } : {}) }))
      if (spec.deepseekCompat) {
        setModelProvider(document, 'deepseek-chat-quick', {
          ...providerProfile(spec, model, { ...providers['deepseek-chat-quick'], ...(input.baseURL ? { baseURL: spec.baseURL } : {}) }),
          models: [{ id: model, input: ['text', 'image'], reasoningEfforts: { off: 'off', high: 'high' } }],
        })
      }
      // Existing settings saves preserve selection; onboarding explicitly activates it.
      if (input.activate === true) {
        clearModelReasoning(document)
        setModelFields(document, 'agent-default-model', { provider: spec.providerKey, model })
      }
    },
    apiKey ? { name: spec.apiKeyEnv, value: apiKey } : undefined,
  )
  return readModelProviders(root)
}

export async function testModelProvider(
  root: string,
  id: string,
  input: { model?: string; apiKey?: string },
): Promise<{ ok: boolean; message: string }> {
  const spec = MODEL_PROVIDER_CATALOG.find(item => item.id === id)
  if (!spec) return { ok: false, message: '未知的供应商' }

  const apiKey =
    (typeof input.apiKey === 'string' ? input.apiKey.trim() : '') ||
    readCredentialRef(root, spec.apiKeyEnv) ||
    ''

  if (!apiKey) {
    return { ok: false, message: '请先填写 API 密钥' }
  }

  const endpoint = `${spec.baseURL.replace(/\/+$/, '')}${spec.isAnthropic ? '/v1' : ''}/models`
  const headers: Record<string, string> = spec.isAnthropic
    ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
    : { Authorization: `Bearer ${apiKey}` }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 8000)
  try {
    const res = await fetch(endpoint, { method: 'GET', redirect: 'error', headers, signal: controller.signal })
    if (res.ok) {
      return { ok: true, message: `连接成功，${spec.displayName.replace(/ API$/, '')} 鉴权通过` }
    }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, message: `鉴权失败 (HTTP ${res.status})，请检查 API 密钥是否正确` }
    }
    return { ok: false, message: `接口返回异常 (HTTP ${res.status})` }
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      return { ok: false, message: '连接超时，请检查网络或代理设置' }
    }
    return { ok: false, message: '无法连接到供应商接口，请检查网络' }
  } finally {
    clearTimeout(timer)
  }
}
