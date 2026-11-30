import { controlXfceDesktop, xfceLifecycleStatus } from '../../dsh-cli/packages/xfce-control/lib/lifecycle.js'
import type { IncomingMessage } from 'node:http'
import { type AccountClientMeta, getDeepSeekAccountManager } from './deepseek-account.ts'
import { readDesktopControlSettings, revokeAuthorizedDesktopApp, saveDesktopControlSettings } from './desktop-control.ts'
import { readModelProviders, saveModelProvider, testModelProvider, listProviderModels, type ModelProviderInput } from './model-providers.ts'
import { readJsonBody, readJsonObject } from './request-body.ts'

const modelProvidersPath = '/api/v1/settings/providers'
const modelProviderItemPattern = /^\/api\/v1\/settings\/providers\/([a-zA-Z0-9_-]+)$/
const modelProviderTestPattern = /^\/api\/v1\/settings\/providers\/([a-zA-Z0-9_-]+)\/test$/
const modelProviderModelsPattern = /^\/api\/v1\/settings\/providers\/([a-zA-Z0-9_-]+)\/models$/
const desktopControlPath = '/api/v1/settings/desktop-control'
const desktopControlAppPattern = /^\/api\/v1\/settings\/desktop-control\/apps\/([a-zA-Z0-9_.:-]+)$/
const deepseekAccountPath = '/api/v1/account/deepseek'
const deepseekAccountStartPath = '/api/v1/account/deepseek/start'
const deepseekAccountCancelPath = '/api/v1/account/deepseek/cancel'
const deepseekAccountSignOutPath = '/api/v1/account/deepseek/sign-out'
const deepseekAccountProfilePath = '/api/v1/account/deepseek/profile'
const deepseekAccountBalancePath = '/api/v1/account/deepseek/balance'
const deepseekAccountActivatePath = '/api/v1/account/deepseek/activate'

export type SettingsRouteContext = {
  root: string
  req: IncomingMessage
  isAdmin: boolean
  isLocalListener?: boolean
  reply: (status: number, body: unknown) => void
  fail: (status: number, code: string) => void
}

export function matchSettingsRoute(path: string) {
  const desktopAction = /^\/api\/v1\/desktop\/(start|pause|restart)$/.exec(path)?.[1] as 'start' | 'pause' | 'restart' | undefined
  const desktopStatus = path === '/api/v1/desktop/status'
  const modelProviderId = modelProviderItemPattern.exec(path)?.[1]
  const modelProviderModelsId = modelProviderModelsPattern.exec(path)?.[1]
  const modelProviderTestId = modelProviderTestPattern.exec(path)?.[1]
  const desktopControlAppId = desktopControlAppPattern.exec(path)?.[1]
  const method = desktopAction ? 'POST' : desktopStatus ? 'GET' :
    path === modelProvidersPath ||
    path === deepseekAccountPath ||
    path === deepseekAccountProfilePath ||
    path === deepseekAccountBalancePath
      ? 'GET'
      : modelProviderId
        ? 'PUT'
        : modelProviderTestId || modelProviderModelsId ||
            path === deepseekAccountStartPath ||
            path === deepseekAccountCancelPath ||
            path === deepseekAccountSignOutPath ||
            path === deepseekAccountActivatePath
          ? 'POST'
          : path === desktopControlPath
            ? 'GET, PUT'
            : desktopControlAppId
              ? 'DELETE'
              : undefined
  if (!method) return undefined
  return {
    method,
    async handle({ root, req, isAdmin, isLocalListener, reply, fail }: SettingsRouteContext) {
      if (!isAdmin) return fail(403, 'forbidden')
      if (desktopAction || desktopStatus) {
        if (!isLocalListener) return fail(403, 'local_listener_required')
        try {
          return reply(200, desktopAction ? await controlXfceDesktop(desktopAction) : xfceLifecycleStatus())
        } catch (error) {
          return reply(503, { error: { code: 'desktop_control_failed', message: (error as Error).message } })
        }
      }
      if (path === modelProvidersPath) {
        return reply(200, readModelProviders(root))
      }
      if (modelProviderId) {
        const body = await readJsonObject(req, fail, 16384)
        if (!body) return
        try {
          return reply(200, await saveModelProvider(root, modelProviderId, body as ModelProviderInput))
        } catch (err) {
          const e = err as { status?: number; code?: string }
          return fail(e.status ?? 400, e.code ?? 'invalid_request')
        }
      }
      if (modelProviderModelsId) {
        const body = await readJsonObject(req, fail, 16384)
        if (!body) return
        try {
          return reply(200, await listProviderModels(root, modelProviderModelsId, body as ModelProviderInput))
        } catch (err) {
          const e = err as { status?: number; code?: string }
          return fail(e.status ?? 502, e.code ?? 'provider_models_failed')
        }
      }
      if (modelProviderTestId) {
        if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
          return fail(415, 'unsupported_media_type')
        }
        const body = (await readJsonBody(req, 16384)) as { model?: string; apiKey?: string } | null
        return reply(200, await testModelProvider(root, modelProviderTestId, body ?? {}))
      }
      if (path === deepseekAccountPath) {
        return reply(200, getDeepSeekAccountManager(root).getState())
      }
      if (path === deepseekAccountStartPath) {
        if (!isLocalListener) return fail(403, 'local_listener_required')
        const body = await readJsonObject(req, fail, 8192)
        if (!body) return
        const callbackOrigin = typeof body.callbackOrigin === 'string' ? body.callbackOrigin : ''
        if (!callbackOrigin) return fail(400, 'invalid_request')
        return reply(
          200,
          await getDeepSeekAccountManager(root).startSignIn({
            callbackOrigin,
            client: body.client as AccountClientMeta | undefined,
          }),
        )
      }
      if (path === deepseekAccountCancelPath) {
        const body = (await readJsonBody(req, 4096)) as { attemptId?: string } | null
        return reply(200, await getDeepSeekAccountManager(root).cancelSignIn(body?.attemptId))
      }
      if (path === deepseekAccountSignOutPath) {
        const body = (await readJsonBody(req, 4096)) as { client?: AccountClientMeta } | null
        return reply(200, await getDeepSeekAccountManager(root).signOut(body?.client))
      }
      if (path === deepseekAccountProfilePath) {
        return reply(200, { profile: await getDeepSeekAccountManager(root).getProfile() })
      }
      if (path === deepseekAccountBalancePath) {
        return reply(200, { balance: await getDeepSeekAccountManager(root).getBalance() })
      }
      if (path === deepseekAccountActivatePath) {
        const body = (await readJsonBody(req, 4096)) as { model?: string } | null
        try {
          return reply(200, await getDeepSeekAccountManager(root).activateModel(body?.model))
        } catch (err) {
          const e = err as { status?: number; code?: string }
          return fail(e.status ?? 400, e.code ?? 'invalid_request')
        }
      }
      if (path === desktopControlPath) {
        if (req.method === 'GET') return reply(200, readDesktopControlSettings(root))
        const body = await readJsonObject(req, fail, 16384)
        if (!body) return
        return reply(200, saveDesktopControlSettings(root, body))
      }
      if (desktopControlAppId) {
        return reply(200, revokeAuthorizedDesktopApp(root, decodeURIComponent(desktopControlAppId)))
      }
    },
  }
}
