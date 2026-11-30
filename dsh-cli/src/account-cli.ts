import {
  createAdminAccount,
  listAdminAccounts,
  listAdminAccountSessions,
  resetAdminAccountPassword,
  resolveAccountTarget,
  revokeAdminAccountSession,
  updateAdminAccount,
  validateNewAccount,
} from '../../gateway/lib/account-service.js'
import { readNewPassword } from './password-input.ts'
import { initializeProductState } from './product-home.ts'

export type AccountCommand =
  | { action: 'list'; json: boolean }
  | { action: 'create'; username: string; displayName?: string | undefined; json: boolean }
  | { action: 'passwd'; username?: string | undefined }
  | { action: 'disable'; username: string }
  | { action: 'enable'; username: string }
  | { action: 'sessions'; username?: string | undefined; revoke?: string | undefined; json: boolean }

export async function runAccountCli(root: string, command: AccountCommand): Promise<void> {
  await initializeProductState(root)
  switch (command.action) {
    case 'list': {
      const summary = listAdminAccounts(root)
      const items = summary.items.map(({ active_sessions: _sessions, ...item }) => item)
      if (command.json) {
        console.log(JSON.stringify({ multi_account_enabled: summary.multi_account_enabled, items }, null, 2))
      } else {
        console.log(`Multi-account: ${summary.multi_account_enabled ? 'enabled' : 'disabled'}`)
        for (const item of items) {
          console.log(
            `- ${item.username} (${item.display_name}) [${item.role}] status=${item.status} password:${item.has_password ? 'set' : 'unset'} id=${item.id}`,
          )
        }
      }
      return
    }
    case 'create': {
      const username = validateNewAccount(root, command.username)
      const created = await createAdminAccount(
        root,
        {
          username,
          display_name: command.displayName,
          password: await readNewPassword(),
        },
        1,
      )
      const { has_password: _password, active_sessions: _sessions, ...item } = created
      if (command.json) {
        console.log(JSON.stringify(item, null, 2))
      } else {
        console.log(`Account created: ${item.username} (id=${item.id}, role=member)`)
      }
      return
    }
    case 'passwd': {
      const target = resolveAccountTarget(root, command.username)
      await resetAdminAccountPassword(root, target.id, await readNewPassword(), 1)
      console.log(
        command.username
          ? `Password updated for ${target.username} (existing sessions revoked)`
          : 'Default account password set',
      )
      return
    }
    case 'disable':
    case 'enable': {
      const target = resolveAccountTarget(root, command.username)
      const status = command.action === 'disable' ? 'disabled' : 'active'
      updateAdminAccount(root, target.id, { status })
      console.log(`Account ${target.username} ${status === 'disabled' ? 'disabled (sessions revoked)' : 'enabled'}`)
      return
    }
    case 'sessions': {
      const target = resolveAccountTarget(root, command.username)
      if (command.revoke) {
        revokeAdminAccountSession(root, target.id, command.revoke)
        if (command.revoke === 'all') {
          if (command.json) {
            console.log(JSON.stringify({ username: target.username, revoked: 'all' }))
          } else {
            console.log(`Revoked all sessions for ${target.username}`)
          }
        } else if (command.json) {
          console.log(JSON.stringify({ username: target.username, device_id: command.revoke, revoked: true }))
        } else {
          console.log(`Revoked session ${command.revoke} for ${target.username}`)
        }
        return
      }
      const items = listAdminAccountSessions(root, target.id).items.map(row => ({
        ...row,
        created_at: row.created_at === null ? null : new Date(row.created_at).toISOString(),
        last_used_at: row.last_used_at === null ? null : new Date(row.last_used_at).toISOString(),
      }))
      if (command.json) {
        console.log(JSON.stringify({ username: target.username, items }, null, 2))
      } else if (!items.length) {
        console.log(`No active sessions for ${target.username}`)
      } else {
        console.log(`Active sessions for ${target.username}:`)
        for (const item of items) {
          console.log(`- ${item.device_id} [${item.kind}] label=${item.label ?? '-'} last_used=${item.last_used_at ?? '-'}`)
        }
      }
      return
    }
  }
}
