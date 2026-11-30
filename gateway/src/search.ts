import { createHash } from 'node:crypto'
import type { HistoryReader } from './history.ts'
import { listLibraryFiles } from './library-files.ts'

export type SearchKind = 'message' | 'file' | 'setting'
export type SearchHit = {
  id: string
  kind: SearchKind
  title: string
  snippet: string
  updated_at: string
  target: Record<string, unknown>
}
type Candidate = SearchHit & { keywords?: string; score?: number }

// Stable destination keys, independent of a particular client's navigation UI.
// Index labels only: never configuration values, account credentials or memory.
const settings = [
  ['system', '系统语言', '设置 / 系统', '语言 中文 英语 system language English Chinese'],
  ['account', '账户资料', '设置 / 账户', '头像 个人资料 profile avatar'],
  ['account.memory', '长期记忆', '设置 / 账户 / 长期记忆', '用户记忆 添加记忆 删除记忆 memory'],
  ['plugins', '插件', '设置 / 插件', '扩展 工具 插件管理 plugins extensions'],
  ['model_service', '模型服务', '设置 / 模型服务', 'DeepSeek 登录 授权 模型 自定义 API 服务商 model service provider'],
  ['runtime', '运行环境', '设置 / 运行环境', '内核 本体 本地引擎 启动 停止 更新 安装 runtime engine updates'],
  ['runtime.desktop', '云电脑', '设置 / 运行环境 / 云电脑', 'XFCE 桌面 扩展内核 安装 更新 desktop computer XFCE'],
  ['model_permission', '模型权限', '设置 / 模型权限', '审批 授权 执行权限 permissions approvals'],
  ['notifications', '通知与提醒', '设置 / 通知与提醒', '消息通知 主动提醒 主动程度 免打扰 时段 notifications reminders quiet hours'],
  ['system_permissions', '系统权限', '设置 / 系统权限', '日历 相册 位置 通讯录 读取应用通知 短信 应用使用情况 权限管理 permissions photos files location contacts'],
  ['background', '后台优化', '设置 / 后台优化', '电池优化 保活 系统启动管理 后台运行 background battery'],
  ['appearance', '外观', '设置 / 外观', '主题 浅色 深色 跟随系统 appearance theme dark light'],
] as const

export function parseSearchQuery(params: URLSearchParams) {
  for (const key of params.keys()) {
    if (!['q', 'kind', 'limit', 'cursor'].includes(key) || params.getAll(key).length !== 1) return
  }
  const q = (params.get('q') ?? '').normalize('NFKC').trim()
  const kind = params.get('kind') ?? 'all'
  const limit = params.get('limit') ?? '30'
  const cursor = params.get('cursor')
  if (q.length > 200 || !['all', 'message', 'file', 'setting'].includes(kind) ||
      !/^[1-9]\d?$/.test(limit) || Number(limit) > 50 || cursor === '' || (cursor?.length ?? 0) > 256) return
  return { q, kind: kind as SearchKind | 'all', limit: Number(limit), cursor }
}

const normalize = (value: string) => value.normalize('NFKC').toLocaleLowerCase()
function excerpt(text: string, tokens: string[]) {
  const plain = text.replace(/\s+/g, ' ').trim()
  const index = normalize(plain).indexOf(tokens[0]!)
  const start = Math.max(0, index - 35)
  return (start ? '…' : '') + plain.slice(start, start + 160) + (plain.length > start + 160 ? '…' : '')
}

export async function search(
  root: string, account: string, bot: string, readHistory: HistoryReader,
  query: NonNullable<ReturnType<typeof parseSearchQuery>>,
) {
  const { q, kind, limit, cursor } = query
  if (!q) return { query: q, items: [], total: 0, next_cursor: null }
  const tokens = normalize(q).split(/\s+/)
  const candidates: Candidate[] = []
  // Share the history snapshot with the file provider (conversation attachments).
  const snapshot = kind === 'setting' ? null : await readHistory(root, account, bot)
  if (kind === 'all' || kind === 'message') {
    for (const message of snapshot!.messages) {
      const rows = message.group
        ? message.group.items.map(item => ({
            id: item.message_id,
            text: item.parts.map(part => part.type === 'text' ? part.text : part.attachment.name).join('\n'),
          }))
        : [{ id: snapshot!.sessionId + ':' + message.seq, text: message.text }]
      for (const row of rows) {
        candidates.push({
          id: 'message:' + row.id, kind: 'message',
          title: message.role === 'user' ? '我的消息' : '助手回复',
          snippet: row.text,
          updated_at: message.group?.created_at ?? message.received_at ?? '',
          target: {
            type: 'message', bot_id: bot, message_id: row.id,
            session_id: snapshot!.sessionId,
            ...(message.group ? { group_id: message.group.group_id } : {}),
          },
        })
      }
    }
  }
  if (kind === 'all' || kind === 'file') {
    for (const file of await listLibraryFiles(root, account, bot, async () => snapshot!)) {
      candidates.push({
        id: 'file:' + file.id, kind: 'file', title: file.name, snippet: '',
        updated_at: file.updated_at,
        target: { type: 'file', bot_id: bot, file },
      })
    }
  }
  if (kind === 'all' || kind === 'setting') {
    for (const [key, title, path, keywords] of settings) {
      candidates.push({
        id: 'setting:' + key, kind: 'setting', title, snippet: path, keywords,
        updated_at: '', target: { type: 'setting', setting_id: key },
      })
    }
  }
  const hits = candidates.filter(hit => {
    const title = normalize(hit.title)
    const content = normalize(hit.kind === 'message' ? hit.snippet : [hit.title, hit.snippet, hit.keywords ?? ''].join(' '))
    if (!tokens.every(token => content.includes(token))) return false
    hit.score = title === normalize(q) ? 4 : title.startsWith(normalize(q)) ? 3 :
      tokens.every(token => title.includes(token)) ? 2 : 1
    return true
  }).sort((a, b) => b.score! - a.score! || b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id))
  const signature = createHash('sha256').update(JSON.stringify([
    account, bot, q, kind, hits.map(h => [h.id, h.title, h.snippet, h.updated_at]),
  ])).digest('base64url')
  let offset = 0
  if (cursor) {
    const match = /^([A-Za-z0-9_-]+):(\d+)$/.exec(cursor)
    if (!match || match[1] !== signature) return null
    offset = Number(match[2])
    if (!Number.isSafeInteger(offset) || offset > hits.length) return null
  }
  return {
    query: q,
    items: hits.slice(offset, offset + limit).map(({ keywords: _keywords, score: _score, ...hit }) => ({
      ...hit, snippet: excerpt(hit.snippet, tokens),
    })),
    total: hits.length,
    next_cursor: offset + limit < hits.length ? signature + ':' + (offset + limit) : null,
  }
}
