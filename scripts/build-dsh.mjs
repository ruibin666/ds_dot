#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const packages = [
  'core', 'runtime', 'memory', 'calendar',
  ...['config-editor', 'native-capabilities', 'phone-control', 'xfce-control',
    'browser-control', 'computer-control', 'device-bridge', 'personal-agent'].map(name => `dsh-cli/packages/${name}`),
  'gateway', 'dsh-cli/packages/headless', 'dsh-cli',
]
const tsc = join(root, 'dsh-cli/node_modules/typescript/bin/tsc')
for (const pkg of packages) {
  const directory = join(root, pkg)
  rmSync(join(directory, 'lib'), { recursive: true, force: true })
  execFileSync(process.execPath, [tsc, '-p', directory], { cwd: root, stdio: 'inherit' })
}
