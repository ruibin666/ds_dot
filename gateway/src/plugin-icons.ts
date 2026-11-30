import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

// Official brand SVG artwork for first-party integrations (served via /api/v1/plugins/:id/icon)
const BUILTIN_SVGS: Record<string, string> = {
  // QQ Mail official-style envelope & gold accent mark
  'qq-mail': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" fill="none">
  <rect width="48" height="48" rx="12" fill="#12B7F5"/>
  <rect x="8" y="13" width="32" height="22" rx="4" fill="#FFFFFF"/>
  <path d="M10.5 15.5L24 25.5L37.5 15.5" stroke="#12B7F5" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M10.5 32.5L19 24.5M37.5 32.5L29 24.5" stroke="#FFB800" stroke-width="2.2" stroke-linecap="round"/>
</svg>`,

  // Feishu (Lark) official geometric wing mark
  feishu: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" fill="none">
  <rect width="48" height="48" rx="12" fill="#EEF6FF"/>
  <path d="M11.5 13.8C11.5 12.6 12.8 11.9 13.8 12.6L35.4 25.6C36.4 26.2 36.1 27.7 35 27.9L24.2 29.7L11.5 13.8Z" fill="#00D6B9"/>
  <path d="M11.5 13.8L24.2 29.7L17.4 35.6C16.5 36.4 15.1 35.8 15 34.6L11.5 13.8Z" fill="#3370FF"/>
  <path d="M24.2 29.7L35 27.9L23.5 35.4C22.4 36.1 21 35.3 21.1 34L21.5 31.2L24.2 29.7Z" fill="#1456F0"/>
</svg>`,

  // GitHub official Octocat mark
  github: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" fill="none">
  <rect width="48" height="48" rx="12" fill="#24292F"/>
  <path fill-rule="evenodd" clip-rule="evenodd" d="M24 10C16.26 10 10 16.28 10 24.04C10 30.25 14.02 35.51 19.58 37.37C20.28 37.5 20.54 37.07 20.54 36.7C20.54 36.37 20.53 35.48 20.52 34.31C16.62 35.16 15.8 32.43 15.8 32.43C15.16 30.8 14.24 30.37 14.24 30.37C12.97 29.5 14.34 29.52 14.34 29.52C15.74 29.62 16.48 30.97 16.48 30.97C17.73 33.11 19.76 32.49 20.56 32.13C20.69 31.22 21.05 30.6 21.45 30.25C18.34 29.9 15.07 28.69 15.07 23.3C15.07 21.77 15.62 20.51 16.51 19.53C16.37 19.18 15.89 17.75 16.65 15.82C16.65 15.82 17.83 15.44 20.5 17.26C21.62 16.95 22.81 16.79 24 16.79C25.19 16.79 26.38 16.95 27.5 17.26C30.17 15.44 31.35 15.82 31.35 15.82C32.11 17.75 31.63 19.18 31.49 19.53C32.39 20.51 32.93 21.77 32.93 23.3C32.93 28.7 29.65 29.89 26.53 30.24C27.04 30.68 27.49 31.54 27.49 32.86C27.49 34.76 27.47 36.29 27.47 36.7C27.47 37.07 27.72 37.51 28.43 37.37C33.99 35.5 38 30.24 38 24.04C38 16.28 31.73 10 24 10Z" fill="#FFFFFF"/>
</svg>`,
}

export function readPluginIconSvg(root: string, account: string, pluginId: string): string | null {
  if (!/^[a-zA-Z0-9_-]+$/.test(pluginId)) return null
  // 1. Check account-level custom icon override: accounts/<account>/plugin-icons/<id>.svg
  const customPath = join(root, 'accounts', account, 'plugin-icons', `${pluginId}.svg`)
  if (existsSync(customPath)) {
    try {
      const svg = readFileSync(customPath, 'utf8').trim()
      if (svg.startsWith('<svg')) return svg
    } catch {
      // fall through
    }
  }
  // 2. Built-in official brand SVG
  return BUILTIN_SVGS[pluginId] ?? null
}

export function svgToDataUrl(svg: string): string {
  return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`
}
