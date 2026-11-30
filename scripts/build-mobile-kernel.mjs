#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const runtimeDir = join(repoRoot, 'app', 'mobile', 'runtime')
const distDir = join(repoRoot, 'app', 'mobile', 'dist')
const skipBuild = process.argv.includes('--skip-build')
const skipArchive = process.argv.includes('--skip-archive')

const excludedNodeModules = new Set([
  'typescript',
  'vitest',
  '@vitest',
  '@types',
  '@deepseek-ai/dsh-llm-mock-server',
  '@deepseek-ai/libreoffice-kit-wasm',
  '@deepseek-ai/dsh-web-frontend',
  '@deepseek-ai/dsh-experimental-inspector',
  '@deepseek-ai/dsh-experimental-cua-macos',
  '@deepseek-ai/dsh-experimental-liveshare',
  'playwright-core',
  'node-pty',
  '.bin',
  '.vite',
])

const excludedPackagePatterns = [
  /-darwin-(?:arm64|x64|universal)(?:$|-)/,
  /-win32-(?:arm64|x64|ia32)(?:$|-)/,
  /^@deepseek-ai\/libreoffice-kit-/,
  /^@deepseek-ai\/dsh-(?:experimental-)?client-ui-/,
]

function shouldCopyNodeModule(src) {
  const rel = src.slice(join(repoRoot, 'dsh-cli', 'node_modules').length + 1)
  if (!rel) return true
  const normalized = rel.replace(/\\/g, '/')
  const parts = normalized.split('/')
  const pkgName = parts[0].startsWith('@') && parts[1] ? `${parts[0]}/${parts[1]}` : parts[0]
  // Keep sharp's JS dependency; install only the target's native packages below.
  if (parts[0] === '@img' && parts.length > 1 && pkgName !== '@img/colour') return false
  if (excludedNodeModules.has(parts[0]) || excludedNodeModules.has(pkgName)) return false
  if (excludedPackagePatterns.some(pattern => pattern.test(pkgName))) return false
  // Deduplicate 62 identical nested zod copies inside @deepseek-ai/* (resolves to top-level zod).
  if (parts[0] === '@deepseek-ai' && parts[2] === 'node_modules' && parts[3] === 'zod') return false
  // Strip TypeScript source and source-map files not needed at runtime.
  if (parts[0] === '@deepseek-ai' && parts[2] === 'src') return false
  if (parts[0] === 'zod' && parts[1] === 'src') return false
  if (/\.(?:d\.ts|d\.ts\.map|js\.map|mjs\.map|cjs\.map)$/.test(normalized)) return false
  return true
}

function copyIfExists(relPath, filter) {
  const from = join(repoRoot, relPath)
  if (!existsSync(from)) return
  const to = join(runtimeDir, relPath)
  mkdirSync(dirname(to), { recursive: true })
  cpSync(from, to, { recursive: true, dereference: false, ...(filter ? { filter } : {}) })
}

if (!skipBuild) {
  console.log('[mobile-kernel] Building workspace packages...')
  execFileSync('npm', ['--prefix', join(repoRoot, 'dsh-cli'), 'run', 'build'], {
    cwd: repoRoot,
    stdio: 'inherit',
  })
}

const dshPkg = JSON.parse(readFileSync(join(repoRoot, 'dsh-cli', 'package.json'), 'utf8'))
const sourceRevision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim()
const buildId = new Date().toISOString().replace(/[-:.]/g, '') + '-' + sourceRevision.slice(0, 8)
const kernelVersion = process.env.PA_KERNEL_VERSION || `${dshPkg.version}-pa.${buildId}`

console.log(`[mobile-kernel] Staging runtime v${kernelVersion} -> app/mobile/runtime/`)
rmSync(runtimeDir, { recursive: true, force: true })
mkdirSync(runtimeDir, { recursive: true })

for (const pkg of ['core', 'runtime', 'memory', 'calendar', 'gateway']) {
  copyIfExists(join(pkg, 'package.json'))
  copyIfExists(join(pkg, 'lib'))
}
copyIfExists(join('calendar', 'node_modules'))

copyIfExists(join('dsh-cli', 'package.json'))
copyIfExists(join('dsh-cli', 'bin'))
copyIfExists(join('dsh-cli', 'config'))
copyIfExists(join('dsh-cli', 'lib'))
const cliPackage = JSON.parse(readFileSync(join(repoRoot, 'dsh-cli/package.json'), 'utf8'))
for (const workspace of cliPackage.workspaces) {
  for (const asset of ['package.json', 'lib', 'config', 'cordis.patch.yml', 'locale']) {
    copyIfExists(join('dsh-cli', workspace, asset))
  }
}
copyIfExists(join('dsh-cli', 'node_modules'), shouldCopyNodeModule)
for (const workspace of cliPackage.workspaces) {
  const manifest = JSON.parse(readFileSync(join(repoRoot, 'dsh-cli', workspace, 'package.json'), 'utf8'))
  const linkPath = join(runtimeDir, 'dsh-cli/node_modules', manifest.name)
  rmSync(linkPath, { recursive: true, force: true })
  mkdirSync(dirname(linkPath), { recursive: true })
  symlinkSync('../../' + workspace, linkPath)
}

// Fetch required linux-arm64 optional native bindings (not installed when building on macOS).
const lockFile = join(repoRoot, 'dsh-cli', 'package-lock.json')
if (existsSync(lockFile)) {
  const lock = JSON.parse(readFileSync(lockFile, 'utf8'))
  const npmCacheDir = join(distDir, '.cache', 'npm-arm64')
  mkdirSync(npmCacheDir, { recursive: true })
  const wantedLinuxArm64 = [
    'node-addon-require-builtin-linux-arm64-gnu',
    '@deepseek-ai/node-addon-system-linux-arm64',
    '@koromix/koffi-linux-arm64',
    '@vscode/ripgrep-linux-arm64',
    '@img/sharp-linux-arm64',
    '@img/sharp-libvips-linux-arm64',
  ]
  for (const pkgName of wantedLinuxArm64) {
    const entry = lock.packages?.[`node_modules/${pkgName}`]
    if (!entry?.resolved) throw new Error(`Missing required linux-arm64 dependency in lockfile: ${pkgName}`)
    const tgzName = `${pkgName.replace('/', '__')}-${entry.version}.tgz`
    const tgzPath = join(npmCacheDir, tgzName)
    if (!existsSync(tgzPath)) {
      const mirrorUrl = entry.resolved.replace('https://registry.npmjs.org/', 'https://registry.npmmirror.com/')
      console.log(`[mobile-kernel] Fetching linux-arm64 binding ${pkgName}@${entry.version}`)
      try {
        execFileSync('curl', ['-fL', '--retry', '2', '--connect-timeout', '15', '-sS', '-o', `${tgzPath}.part`, mirrorUrl])
      } catch {
        execFileSync('curl', ['-fL', '--retry', '2', '--connect-timeout', '15', '-sS', '-o', `${tgzPath}.part`, entry.resolved])
      }
      execFileSync('mv', [`${tgzPath}.part`, tgzPath])
    }
    const integrity = entry.integrity?.split(' ').find(value => value.startsWith('sha512-'))
    if (!integrity || createHash('sha512').update(readFileSync(tgzPath)).digest('base64') !== integrity.slice(7)) {
      rmSync(tgzPath, { force: true })
      throw new Error(`Native dependency integrity mismatch: ${pkgName}`)
    }
    const targetPkgDir = join(runtimeDir, 'dsh-cli', 'node_modules', pkgName)
    rmSync(targetPkgDir, { recursive: true, force: true })
    mkdirSync(targetPkgDir, { recursive: true })
    execFileSync('tar', ['-xzf', tgzPath, '-C', targetPkgDir, '--strip-components=1'])
  }
}

// Fail packaging if a staged kernel would reproduce the phone's missing Sharp bindings.
for (const pkgName of ['sharp', '@img/colour', '@img/sharp-linux-arm64', '@img/sharp-libvips-linux-arm64']) {
  if (!existsSync(join(runtimeDir, 'dsh-cli', 'node_modules', pkgName, 'package.json'))) {
    throw new Error(`Missing required image dependency in mobile kernel: ${pkgName}`)
  }
}

const metadata = {
  kernel_version: kernelVersion,
  platform: 'linux-arm64',
  data_epoch: 1,
  build_id: buildId,
  source_revision: sourceRevision,
  dirty: execFileSync('git', ['status', '--porcelain'], { cwd: repoRoot, encoding: 'utf8' }).trim().length > 0,
  built_at: new Date().toISOString(),
  entry: 'dsh-cli/bin/ds-dot',
}
writeFileSync(join(runtimeDir, 'kernel-meta.json'), `${JSON.stringify(metadata, null, 2)}\n`)

if (!skipArchive) {
  mkdirSync(distDir, { recursive: true })
  const archiveName = `dsh-kernel-${kernelVersion}.tar.gz`
  const archivePath = join(distDir, archiveName)
  rmSync(archivePath, { force: true })

  console.log(`[mobile-kernel] Archiving -> app/mobile/dist/${archiveName}`)
  execFileSync('tar', [...(process.platform === 'darwin' ? ['--no-xattrs', '--no-mac-metadata', '--uid', '0', '--gid', '0', '--uname', 'root', '--gname', 'root'] : ['--owner=0', '--group=0', '--numeric-owner']), '-czf', archivePath, '-C', runtimeDir, '.'], {
    stdio: 'inherit',
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  })

  const archiveBytes = readFileSync(archivePath)
  const sha256 = createHash('sha256').update(archiveBytes).digest('hex')
  const sizeBytes = statSync(archivePath).size

  const manifest = {
    schema_version: 1,
    generated_at: metadata.built_at,
    mirrors: [
      { id: 'github', base_url: 'https://github.com/<org>/<repo>/releases/download' },
      { id: 'cn-mirror', base_url: 'https://<cn-mirror-host>/releases/download' },
    ],
    artifacts: {
      kernel: {
        version: kernelVersion,
        path: `kernel-v${kernelVersion}/${archiveName}`,
        sha256,
        size_bytes: sizeBytes,
      },
    },
  }
  writeFileSync(join(distDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  const localManifest = { ...manifest, mirrors: [{ id: 'usb-dev', base_url: 'http://127.0.0.1:8787' }], artifacts: { kernel: { ...manifest.artifacts.kernel, path: archiveName } } }
  writeFileSync(join(distDir, 'manifest-local.json'), JSON.stringify(localManifest, null, 2) + '\n')
  console.log(`[mobile-kernel] Done: ${(sizeBytes / (1024 * 1024)).toFixed(2)} MiB (sha256=${sha256.slice(0, 12)}...)`)
} else {
  console.log('[mobile-kernel] Staged runtime (archive skipped).')
}
