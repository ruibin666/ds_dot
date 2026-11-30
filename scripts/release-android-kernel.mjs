#!/usr/bin/env node
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, cpSync, renameSync, readdirSync, rmSync } from 'node:fs'
import { dirname, resolve, join, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const [command, ...argv] = process.argv.slice(2)
const option = (name, fallback) => { const index = argv.indexOf('--' + name); return index < 0 ? fallback : argv[index + 1] }
const keyPath = resolve(option('key', join(homedir(), '.config/personal-agent/release-signing/android.pem')))
const keyId = option('key-id', 'android-2026-01')
const keysPath = join(root, 'app/mobile/android/app/src/main/assets/release-keys.json')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
function gh(args, json = true) {
  const result = execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
  return json ? JSON.parse(result) : result
}
function verifyProductionApk(apk, aapt, apksigner) {
  const expected = (process.env.DS_DOT_ANDROID_CERT_SHA256 ?? '').replaceAll(':', '').toLowerCase()
  if (!/^[a-f0-9]{64}$/.test(expected)) throw Error('Set DS_DOT_ANDROID_CERT_SHA256 to the production APK certificate fingerprint')
  const badging = execFileSync(aapt, ['dump', 'badging', apk], { encoding: 'utf8' })
  if (/^application-debuggable/m.test(badging)) throw Error('Debuggable APK cannot be released')
  const certificates = execFileSync(apksigner, ['verify', '--verbose', '--print-certs', apk], { encoding: 'utf8' })
  const digests = [...certificates.matchAll(/^Signer #\d+ certificate SHA-256 digest: ([a-f0-9:]+)$/gmi)].map(m => m[1].replaceAll(':', '').toLowerCase())
  if (digests.length !== 1 || digests[0] !== expected || /certificate DN:.*CN=Android Debug/i.test(certificates)) throw Error('APK is not signed by the production certificate')
  return badging
}
function androidTools() {
  if (option('aapt') && option('apksigner')) return [option('aapt'), option('apksigner')]
  const sdk = process.env.ANDROID_SDK_ROOT || process.env.ANDROID_HOME || join(homedir(), 'Library/Android/sdk')
  const version = readdirSync(join(sdk, 'build-tools')).sort((a,b) => a.localeCompare(b, undefined, { numeric: true })).at(-1)
  return [option('aapt', join(sdk, 'build-tools', version, 'aapt')), option('apksigner', join(sdk, 'build-tools', version, 'apksigner'))]
}
if (command === 'init-key') {
  if (existsSync(keyPath)) throw Error('Signing key already exists; refusing to replace it')
  mkdirSync(dirname(keyPath), { recursive: true, mode: 0o700 })
  const keys = generateKeyPairSync('rsa', { modulusLength: 3072 })
  writeFileSync(keyPath, keys.privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600, flag: 'wx' })
  chmodSync(keyPath, 0o600)
  const publicKeys = existsSync(keysPath) ? JSON.parse(readFileSync(keysPath)) : {}
  if (publicKeys[keyId]) throw Error('Key id already pinned; use a new key id')
  publicKeys[keyId] = keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  mkdirSync(dirname(keysPath), { recursive: true })
  writeFileSync(keysPath, JSON.stringify(publicKeys, null, 2) + '\n')
  console.log('Created protected local signing key and pinned public key: ' + keyId)
} else if (command === 'prepare') {
  const config = JSON.parse(readFileSync(resolve(option('config', join(root, 'release/android-kernel.json')))))
  if (!/^[\w.-]+\/[\w.-]+$/.test(config.github_repo)) throw Error('Configure github_repo first')
  if (!['stable', 'beta'].includes(config.channel)) throw Error('Unknown release channel')
  if (!config.rootfs_versions?.length || !Number.isSafeInteger(config.min_app_build)) throw Error('Missing compatibility policy')
  const meta = JSON.parse(readFileSync(join(root, 'app/mobile/runtime/kernel-meta.json')))
  if (meta.dirty) throw Error('Release build must come from a clean source commit')
  if (meta.data_epoch !== 1 || meta.platform !== 'linux-arm64') throw Error('Unsupported kernel data/platform contract')
  const sequence = Number(option('sequence', String(Date.now())))
  if (!Number.isSafeInteger(sequence) || sequence <= 0) throw Error('Invalid release sequence')
  if (!/^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/.test(config.product_version)) throw Error('Use a semantic product_version')
  const tag = `android-${config.channel}-${config.product_version}`
  const out = resolve(option('out', join(root, 'app/mobile/dist/releases', tag)))
  if (existsSync(out)) throw Error('Release directory already exists; never overwrite a release')
  mkdirSync(out, { recursive: true })
  const archive = join(root, 'app/mobile/dist', `dsh-kernel-${meta.kernel_version}.tar.gz`)
  const components = [{ id: 'kernel', version: meta.kernel_version, file: archive }, ...(config.components ?? [])]
  const artifacts = {}
  for (const component of components) {
    const file = resolve(root, component.file)
    const bytes = readFileSync(file)
    if (component.id === 'xfce4-desktop') {
      const desktop = JSON.parse(execFileSync('tar', ['-xOf', file, './pa-desktop-meta.json'], { encoding: 'utf8' }))
      if (desktop.version !== component.version || desktop.platform !== 'linux-arm64' || desktop.browser !== 'epiphany') throw Error('Desktop/browser package identity does not match release config')
    }
    const filename = basename(file)
    if (!/^[\w.-]+$/.test(filename) || artifacts[component.id]) throw Error('Invalid or duplicate artifact')
    if (existsSync(join(out, filename))) throw Error('Duplicate asset filename')
    cpSync(file, join(out, filename))
    const componentTag = `component-${component.id}-${component.version}`
    artifacts[component.id] = { version: component.version, platform: 'linux-arm64', github_tag: componentTag,
      path: `releases/${componentTag}/${filename}`, sha256: hash(bytes), size_bytes: bytes.length }
  }
  const payload = Buffer.from(JSON.stringify({ schema_version: 2, product: 'personal-agent-android', release_sequence: sequence,
    channel: config.channel, product_version: config.product_version, release_notes: config.release_notes ?? '', published_at: new Date().toISOString(), expires_at: new Date(Date.now() + 30 * 86400000).toISOString(),
    github_repo: config.github_repo, github_tag: tag, min_app_build: config.min_app_build, data_epoch: meta.data_epoch,
    rootfs_versions: config.rootfs_versions, mirrors: config.mirrors ?? [], artifacts, source_revision: meta.source_revision, build_id: meta.build_id }))
  const key = createPrivateKey(readFileSync(keyPath))
  const publicKey = createPublicKey(key)
  const pinned = JSON.parse(readFileSync(keysPath))[keyId]
  if (publicKey.export({ type: 'spki', format: 'der' }).toString('base64') !== pinned) throw Error('Signing key is not pinned in the app')
  const signature = sign('sha256', payload, key)
  if (!verify('sha256', payload, publicKey, signature)) throw Error('Signature self-check failed')
  writeFileSync(join(out, 'manifest.json'), JSON.stringify({ key_id: keyId, algorithm: 'RSA-SHA256', payload: payload.toString('base64'), signature: signature.toString('base64') }) + '\n')
  writeFileSync(join(out, 'release-info.json'), JSON.stringify({ tag, repo: config.github_repo, channel: config.channel, product_version: config.product_version, app_build: config.app_build, source_revision: meta.source_revision }, null, 2) + '\n')
  console.log('Prepared signed release: ' + out)
 } else if (command === 'bundle') {
  const directory = resolve(option('dir', ''))
  const envelope = JSON.parse(readFileSync(join(directory, 'manifest.json')))
  const manifest = JSON.parse(Buffer.from(envelope.payload, 'base64'))
  const out = join(root, 'app/mobile/android/app/src/main/assets/bootstrap')
  rmSync(out, { recursive: true, force: true })
  mkdirSync(out, { recursive: true })
  // The embedded index describes runtime components only, never the enclosing APK.
  delete manifest.app
  const payload = Buffer.from(JSON.stringify(manifest))
  const key = createPrivateKey(readFileSync(keyPath))
  if (createPublicKey(key).export({type:'spki',format:'der'}).toString('base64') !== JSON.parse(readFileSync(keysPath))[keyId]) throw Error('Unpinned signing key')
  writeFileSync(join(out, 'manifest.json'), JSON.stringify({key_id:keyId,algorithm:'RSA-SHA256',payload:payload.toString('base64'),signature:sign('sha256',payload,key).toString('base64')})+'\n')
  for (const id of ['kernel', 'android-proot-base', 'xfce4-desktop']) {
    const artifact = manifest.artifacts[id]
    const file = join(directory, basename(artifact.path))
    if (hash(readFileSync(file)) !== artifact.sha256) throw Error('Bundled component changed')
    cpSync(file, join(out, `${id}.bin`))
  }
  console.log('Bundled signed base and desktop environment; no token/private key included')
} else if (command === 'attach-apk') {
  const directory = resolve(option('dir', ''))
  const info = JSON.parse(readFileSync(join(directory, 'release-info.json')))
  const envelope = JSON.parse(readFileSync(join(directory, 'manifest.json')))
  const manifest = JSON.parse(Buffer.from(envelope.payload, 'base64'))
  const apk = resolve(option('apk', join(root, 'app/mobile/build/app/outputs/flutter-apk/app-release.apk')))
  const badging = verifyProductionApk(apk, ...androidTools())
  const identity = badging.match(/package: name='([^']+)' versionCode='([^']+)' versionName='([^']+)'/)
  if (!identity || identity[1] !== 'dev.personalagent.embedded' || Number(identity[2]) !== info.app_build || identity[3] !== info.product_version) throw Error('APK identity/version differs from release config')
  const embedded = JSON.parse(execFileSync('unzip', ['-p', apk, 'assets/bootstrap/manifest.json'], {encoding:'utf8'}))
  const embeddedPayload = Buffer.from(embedded.payload, 'base64')
  const embeddedKey = JSON.parse(readFileSync(keysPath))[embedded.key_id]
  if (!embeddedKey || !verify('sha256', embeddedPayload, createPublicKey({key:Buffer.from(embeddedKey,'base64'),type:'spki',format:'der'}), Buffer.from(embedded.signature,'base64'))) throw Error('Invalid embedded signature')
  const base = JSON.parse(embeddedPayload)
  if (base.app) throw Error('Embedded index must not reference an APK')
  for (const id of ['kernel','android-proot-base','xfce4-desktop']) {
    const packed = execFileSync('unzip', ['-p', apk, `assets/bootstrap/${id}.bin`], {maxBuffer:512*1024*1024})
    if (hash(packed) !== base.artifacts[id].sha256 || base.artifacts[id].sha256 !== manifest.artifacts[id].sha256) throw Error('APK bundled component differs from signed release')
  }
  const bytes = readFileSync(apk)
  const filename = `Personal-Agent-${info.product_version}-android-arm64.apk`
  cpSync(apk, join(directory, filename))
  manifest.app = { version: info.product_version, build: info.app_build, platform: 'android-arm64', github_tag: info.tag,
    path: `releases/${info.tag}/${filename}`, sha256: hash(bytes), size_bytes: bytes.length }
  const payload = Buffer.from(JSON.stringify(manifest))
  const key = createPrivateKey(readFileSync(keyPath))
  if (createPublicKey(key).export({type:'spki',format:'der'}).toString('base64') !== JSON.parse(readFileSync(keysPath))[keyId]) throw Error('Unpinned signing key')
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify({key_id:keyId,algorithm:'RSA-SHA256',payload:payload.toString('base64'),signature:sign('sha256',payload,key).toString('base64')})+'\n')
  console.log('Signed product APK descriptor: ' + filename)
} else if (command === 'mirror-layout') {
  const directory = resolve(option('dir', ''))
  const out = resolve(option('out', join(root, 'app/mobile/dist/oss')))
  const signed = readFileSync(join(directory, 'manifest.json'))
  const envelope = JSON.parse(signed)
  const payload = Buffer.from(envelope.payload, 'base64')
  const pinned = JSON.parse(readFileSync(keysPath))[envelope.key_id]
  if (!pinned || !verify('sha256', payload, createPublicKey({ key: Buffer.from(pinned, 'base64'), type: 'spki', format: 'der' }), Buffer.from(envelope.signature, 'base64'))) throw Error('Invalid release signature')
  const manifest = JSON.parse(payload)
  for (const artifact of [...Object.values(manifest.artifacts), ...(manifest.app ? [manifest.app] : [])]) {
    if (artifact.path.split('/').some(part => !/^[\w.-]+$/.test(part) || part === '..')) throw Error('Unsafe artifact path')
    const source = join(directory, basename(artifact.path))
    const bytes = readFileSync(source)
    if (hash(bytes) !== artifact.sha256 || bytes.length !== artifact.size_bytes) throw Error('Artifact changed after signing')
    const target = join(out, artifact.path)
    if (existsSync(target) && hash(readFileSync(target)) !== artifact.sha256) throw Error('Mirror already contains different bytes')
    mkdirSync(dirname(target), { recursive: true }); cpSync(source, target)
  }
  const channelPath = join(out, 'channels', `${manifest.channel}.json`)
  mkdirSync(dirname(channelPath), { recursive: true })
  writeFileSync(channelPath + '.tmp', signed); renameSync(channelPath + '.tmp', channelPath)
  console.log('OSS layout ready; sync releases first, then channels: ' + out)
} else if (command === 'publish') {
  const directory = resolve(option('dir', ''))
  const info = JSON.parse(readFileSync(join(directory, 'release-info.json')))
  const repo = gh(['api', `repos/${info.repo}`])
  if (!repo.private) throw Error('This release workflow requires a private GitHub repository')
  const envelope = JSON.parse(readFileSync(join(directory, 'manifest.json')))
  const payload = Buffer.from(envelope.payload, 'base64')
  const pinned = JSON.parse(readFileSync(keysPath))[envelope.key_id]
  if (!pinned || !verify('sha256', payload, createPublicKey({ key: Buffer.from(pinned, 'base64'), type: 'spki', format: 'der' }), Buffer.from(envelope.signature, 'base64'))) throw Error('Invalid release signature')
  const manifest = JSON.parse(payload)
  if (manifest.github_repo !== info.repo || manifest.github_tag !== info.tag || new Date(manifest.expires_at) <= new Date()) throw Error('Release metadata mismatch or expired')
  const files = [join(directory, 'manifest.json')]
  const checksums = []
  for (const [id, artifact] of Object.entries(manifest.artifacts)) {
    const file = join(directory, basename(artifact.path)); const bytes = readFileSync(file)
    if (bytes.length !== artifact.size_bytes || hash(bytes) !== artifact.sha256) throw Error('Artifact changed after signing')
    let existing
    try { existing = JSON.parse(execFileSync('gh', ['api', `repos/${info.repo}/releases/tags/${artifact.github_tag}`], {encoding:'utf8',stdio:['ignore','pipe','pipe']})) }
    catch (error) { if (!String(error.stderr).includes('404')) throw error }
    if (existing) {
      const asset = existing.assets.find(asset => asset.name === basename(file))
      if (!asset || asset.size !== artifact.size_bytes || asset.digest !== 'sha256:'+artifact.sha256 || existing.draft) throw Error('Existing component differs or is not published')
      console.log('Reusing component: ' + artifact.github_tag)
    } else {
      gh(['release','create',artifact.github_tag,'--repo',info.repo,'--prerelease','--latest=false','--title',`${id} ${artifact.version}`,
        '--notes',`Shared Android ARM64 component. SHA-256: ${artifact.sha256}. Retain while referenced by product releases.`,file],false)
    }
    checksums.push(`${artifact.sha256}  ${basename(file)}`)
  }
  if (manifest.app) {
    const file = join(directory, basename(manifest.app.path)); const bytes = readFileSync(file)
    if (bytes.length !== manifest.app.size_bytes || hash(bytes) !== manifest.app.sha256) throw Error('APK changed after signing')
    verifyProductionApk(file, ...androidTools())
    files.push(file); checksums.push(`${manifest.app.sha256}  ${basename(file)}`)
  }
  checksums.push(`${hash(readFileSync(files[0]))}  manifest.json`)
  writeFileSync(join(directory, 'SHA256SUMS.txt'),checksums.join('\n')+'\n'); files.push(join(directory, 'SHA256SUMS.txt'))
  const notes = `Personal Agent ${info.product_version} · Android ARM64 · Private beta\n\n${manifest.release_notes}\n\nInstall the APK asset below. It includes the CLI and base Linux environment; desktop/browser are optional downloads. The APK uses the verified production signing certificate.\n\nComponents (reused, independently versioned):\n` + Object.entries(manifest.artifacts).map(([id,a])=>`- ${id}: ${a.version} — https://github.com/${info.repo}/releases/tag/${a.github_tag}`).join('\n')
  writeFileSync(join(directory, 'RELEASE_NOTES.md'), notes+'\n')
  // gh refuses an existing tag/release; upload all assets before making the draft visible.
  gh(['release', 'create', info.tag, '--repo', info.repo, '--draft', '--title', `Personal Agent ${info.product_version}`, '--notes-file', join(directory, 'RELEASE_NOTES.md'), ...files], false)
  if (argv.includes('--activate')) gh(['release', 'edit', info.tag, '--repo', info.repo, '--draft=false', `--prerelease=${info.channel === 'beta'}`, '--latest=false'], false)
  console.log('Release uploaded: ' + info.repo + '/' + info.tag + (argv.includes('--activate') ? '' : ' (draft)'))
} else {
  console.log('Usage: node scripts/release-android-kernel.mjs init-key | prepare [--config file] | bundle --dir directory | attach-apk --dir directory [--apk file] | publish --dir directory [--activate] | mirror-layout --dir directory [--out directory]')
  if (command !== '--help') process.exitCode = 1
}
