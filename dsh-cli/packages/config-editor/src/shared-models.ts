/** Shared YAML/locking boundary for native settings, CLI, and Gateway models. */
import { existsSync, readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { isMap, isSeq, parseDocument, visit, type Document, type YAMLSeq } from 'yaml'

export function parsePatchDocument(text: string): Document & { contents: YAMLSeq } {
  const document = parseDocument(text || '[]\n', {
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }],
  })
  if (document.errors[0]) {
    throw new Error('invalid_model_configuration', { cause: document.errors[0] })
  }
  if (!isSeq(document.contents)) {
    throw new Error('Profile patch must be a YAML sequence')
  }
  return document as Document & { contents: YAMLSeq }
}

function readOptional(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined
}

/** Last explicit config wins, matching Cordis applyPatches; never evaluates !js. */
export function modelConfig(document: Document, id: string): Record<string, any> | undefined {
  if (!isSeq(document.contents)) {
    throw new Error('invalid_model_configuration')
  }
  let config: Record<string, any> | undefined
  for (const row of document.contents.items) {
    if (!isMap(row) || row.get('id') !== id || row.has('insert') || !row.has('config')) {
      continue
    }
    const node = row.get('config', true)
    if (!isMap(node)) {
      throw new Error('model_config_expression_not_supported')
    }
    config = node.toJSON() as Record<string, any>
  }
  return config
}

/** Edit fields in the last explicit row, preserving unrelated nodes and tags. */
function mutableConfig(document: Document, id: string) {
  if (!isSeq(document.contents)) {
    throw new Error('invalid_model_configuration')
  }
  const rows = document.contents.items.filter(
    row => isMap(row) && row.get('id') === id && !row.has('insert'),
  )
  let row = rows.at(-1)
  if (!isMap(row)) {
    document.add(document.createNode({ id, config: {} }))
    row = document.contents.items.at(-1)
  }
  if (!isMap(row)) {
    throw new Error('invalid_model_configuration')
  }
  if (!row.has('config')) {
    row.set('config', document.createNode({}))
  }
  const config = row.get('config', true)
  if (!isMap(config)) {
    throw new Error('model_config_expression_not_supported')
  }
  return config
}

export function setModelFields(document: Document, id: string, fields: Record<string, unknown>): void {
  const config = mutableConfig(document, id)
  for (const [key, value] of Object.entries(fields)) {
    config.set(key, document.createNode(value))
  }
}

export function setModelProvider(document: Document, key: string, value: unknown): void {
  const config = mutableConfig(document, 'llm-pi-ai')
  if (!config.has('providers')) {
    config.set('providers', document.createNode({}))
  }
  const providers = config.get('providers', true)
  if (!isMap(providers)) {
    throw new Error('model_config_expression_not_supported')
  }
  const previous = providers.get(key, true)
  if (previous) {
    visit(previous, {
      Scalar(_key, node) {
        if (node.tag === 'tag:yaml.org,2002:js') {
          throw new Error('model_config_expression_not_supported')
        }
      },
    })
  }
  providers.set(key, document.createNode(value))
}

export function readSharedModels(root: string) {
  const document = parsePatchDocument(readOptional(join(root, 'cordis.patch.yml')) ?? '[]\n')
  const selected = modelConfig(document, 'agent-default-model')
  return {
    provider: typeof selected?.provider === 'string' ? selected.provider : 'deepseek-official',
    model: typeof selected?.model === 'string' ? selected.model : 'deepseek-flash',
    reasoningEffort: typeof selected?.reasoningEffort === 'string' ? selected.reasoningEffort : undefined,
    providers: modelConfig(document, 'llm-pi-ai')?.providers ?? {},
    deepseek: modelConfig(document, 'llm-deepseek') ?? {},
  }
}

function credentialDocument(text: string | undefined) {
  const document = parseDocument(text ?? 'version: 1\nrefs: {}\n')
  if (document.errors.length || !isMap(document.contents)) {
    throw new Error('invalid_credentials_configuration')
  }
  if (!document.has('refs')) {
    document.set('refs', document.createNode({}))
  }
  if (!isMap(document.get('refs', true))) {
    throw new Error('invalid_credentials_configuration')
  }
  return document
}

export function readCredentialRef(root: string, name: string): string | undefined {
  const value = credentialDocument(readOptional(join(root, '.credentials.yaml'))).getIn(['refs', name])
  return typeof value === 'string' && value.trim() ? value : process.env[name]?.trim() || undefined
}

export function readCredentialRecord(root: string, key: string): unknown {
  const doc = credentialDocument(readOptional(join(root, '.credentials.yaml')))
  const node = doc.getIn(['records', key], true)
  return node && typeof (node as { toJSON?: () => unknown }).toJSON === 'function'
    ? (node as { toJSON: () => unknown }).toJSON()
    : node
}

export async function writeCredentialRecord(root: string, key: string, record: unknown | undefined): Promise<void> {
  const credentialPath = join(root, '.credentials.yaml')
  return withFileLock(credentialPath, async () => {
    const doc = credentialDocument(readOptional(credentialPath))
    if (!doc.has('version')) doc.set('version', 1)
    if (record === undefined) {
      doc.deleteIn(['records', key])
    } else {
      doc.setIn(['records', key], doc.createNode(record))
    }
    await writeFileAtomic(credentialPath, String(doc), { mode: 0o600 })
  })
}

export async function ensureCredentialRecord<T>(
  root: string,
  key: string,
  create: (existing: unknown) => { write: boolean; record?: unknown; value: T },
): Promise<T> {
  const credentialPath = join(root, '.credentials.yaml')
  return withFileLock(credentialPath, async () => {
    const doc = credentialDocument(readOptional(credentialPath))
    const raw = doc.getIn(['records', key], true)
    const existing = raw && typeof (raw as { toJSON?: () => unknown }).toJSON === 'function'
      ? (raw as { toJSON: () => unknown }).toJSON()
      : raw
    const res = create(existing)
    if (res.write) {
      if (!doc.has('version')) doc.set('version', 1)
      doc.setIn(['records', key], doc.createNode(res.record))
      await writeFileAtomic(credentialPath, String(doc), { mode: 0o600 })
    }
    return res.value
  })
}

/** Share the native editor's writer lock and keep secrets out of process.env. */
export async function editSharedModels(
  root: string,
  change: (document: Document) => void,
  credential?: { name: string; value: string | null },
): Promise<void> {
  const patchPath = join(root, 'cordis.patch.yml')
  const credentialPath = join(root, '.credentials.yaml')
  return withFileLock(patchPath, () =>
    withFileLock(credentialPath, async () => {
      const beforeCredentials = readOptional(credentialPath)
      const patch = parsePatchDocument(readOptional(patchPath) ?? '[]\n')
      change(patch)
      const credentials = credentialDocument(beforeCredentials)
      if (credential) {
        if (credential.value === null) credentials.deleteIn(['refs', credential.name])
        else credentials.setIn(['refs', credential.name], credential.value)
      }
      try {
        if (credential) {
          await writeFileAtomic(credentialPath, String(credentials), { mode: 0o600 })
        }
        await writeFileAtomic(patchPath, String(patch), { mode: 0o600 })
      } catch (error) {
        if (credential) {
          if (beforeCredentials === undefined) {
            await rm(credentialPath, { force: true })
          } else {
            await writeFileAtomic(credentialPath, beforeCredentials, { mode: 0o600 })
          }
        }
        throw error
      }
    }),
  )
}

export function removeModelProvider(document: Document, key: string): void {
  const config = mutableConfig(document, 'llm-pi-ai')
  const providers = config.get('providers', true)
  if (isMap(providers)) providers.delete(key)
}

export function clearModelReasoning(document: Document): void {
  mutableConfig(document, 'agent-default-model').delete('reasoningEffort')
}
