import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import { composeEntries } from '@deepseek-ai/dsh-app-boot'

export function modelCompatibilityPatches(patches: PatchOptions[], backgroundTask = false): PatchOptions[] {
  const routes: PatchOptions[] = []
  function visit(entries: EntryOptions[]) {
    for (const entry of entries) {
      const { id, name, config } = entry
      switch (name) {
        case '@deepseek-ai/dsh-llm-pi-ai': {
          const providers = { ...config?.providers }
          let changed = false
          for (const [key, route] of Object.entries(providers) as [string, any][]) {
            // Temporary compatibility for already-saved mobile Sol profiles.
            // Keep the original profile/credentials intact; use the native pi-ai
            // Responses adapter, as DSH Go's selectable protocol does.
            if (key === 'openai-api' && route.api === 'openai-completions'
              && route.baseURL?.replace(/\/+$/, '') === 'https://api.openai.com/v1'
              && route.models?.some((model: any) => (typeof model === 'string' ? model : model.id) === 'gpt-6.1-sol')) {
              providers[key] = { ...route, api: 'openai-responses' }
              changed = true
            }
            // Older profiles predate Flash vision. An id-only entry can inherit
            // a text-only catalog entry even when defaultInput includes images.
            // Only fill missing declarations on the official, verified route.
            let official = false
            try { official = new URL(route.baseURL).origin === 'https://api.deepseek.com' } catch {}
            if (!official || !Array.isArray(route.models)
              || (route.defaultInput !== undefined && !route.defaultInput.includes('image'))) continue
            providers[key] = { ...route, models: route.models.map((model: any) => {
              const entry = typeof model === 'string' ? { id: model } : model
              if (entry?.id !== 'deepseek-flash' || entry.input !== undefined) return model
              changed = true
              return { ...entry, input: ['text', 'image'] }
            }) }
          }
          const route = providers['deepseek-chat-api']
          // Reasoning-effort compatibility remains scoped to background workers.
          if (backgroundTask && route?.api === 'openai-completions' && route.compat?.thinkingFormat === 'deepseek'
            && Array.isArray(route.models)) {
            const models = route.models.map((model: { id?: string; reasoningEfforts?: unknown; compat?: object } | string) =>
              typeof model === 'object' && model.id === 'deepseek-flash' && model.reasoningEfforts === undefined
                ? { ...model, reasoningEfforts: { low: 'low', high: 'high' }, compat: { supportsReasoningEffort: true, ...model.compat } }
                : model)
            providers['deepseek-chat-api'] = { ...route, models }
            changed = true
          }
          if (changed) routes.push({ id, name, config: { ...config, providers } })
          break
        }
      }
      if (entry.group && Array.isArray(config)) visit(config)
    }
  }
  visit(composeEntries([patches]))
  return routes
}
