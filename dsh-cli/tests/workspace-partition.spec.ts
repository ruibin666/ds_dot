import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { workspacePartition } from '../src/workspace-partition.ts'

it('shares a local day across workers and keeps same-name files on either side of midnight distinct', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dot-workdays-')))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const before = new Date(2026, 10, 22, 23, 59, 59)
  const after = new Date(2026, 10, 23, 0, 0, 1)
  const days = await Promise.all([before, after, after].map(date => workspacePartition(root, date)))
  expect(days).toEqual(['2026-11-22', '2026-11-23', '2026-11-23'].map(day => join(root, day)))
  await writeFile(join(days[0]!, 'report.md'), 'first')
  await writeFile(join(days[1]!, 'report.md'), 'second')
  expect(await readFile(join(days[0]!, 'report.md'), 'utf8')).toBe('first')
  await symlink(tmpdir(), join(root, '2026-11-24'))
  await expect(workspacePartition(root, new Date(2026, 10, 24))).rejects.toThrow()
})
