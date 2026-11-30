import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export function resolveNativeHelper(candidates: string[]): { appBundlePath: string; executablePath: string } | null {
  for (const binDir of candidates) {
    const currentFile = join(binDir, 'current.json')
    if (!existsSync(currentFile)) continue
    try {
      const { bundle } = JSON.parse(readFileSync(currentFile, 'utf8')) as { bundle?: string }
      if (!bundle) continue
      const appBundlePath = resolve(binDir, bundle, 'DSH Computer Use.app')
      const macOsDir = join(appBundlePath, 'Contents', 'MacOS')
      if (!existsSync(macOsDir)) continue
      const binaries = readdirSync(macOsDir).filter((name) => !name.startsWith('.'))
      if (!binaries[0]) continue
      return {
        appBundlePath,
        executablePath: join(macOsDir, binaries[0]),
      }
    } catch {
      // Try next candidate
    }
  }
  return null
}
