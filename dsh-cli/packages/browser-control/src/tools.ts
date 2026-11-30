import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-llm'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { Browser, BrowserContext, Page } from 'playwright-core'

type BrowserControlConfig = {
  browserUseEnabled: boolean
  browserMode: 'headless' | 'cdp'
  browserMaxTabs: number
  browserCdpUrl: string
}

function resolveDshHome(): string {
  return process.env.DSH_HOME?.trim() || join(homedir(), '.ds-dot')
}

export function readBrowserControlConfig(): BrowserControlConfig {
  const defaults: BrowserControlConfig = {
    browserUseEnabled: true,
    browserMode: 'headless',
    browserMaxTabs: 8,
    browserCdpUrl: 'http://127.0.0.1:9222',
  }
  const file = join(resolveDshHome(), 'desktop-control.json')
  if (!existsSync(file)) return defaults
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<BrowserControlConfig>
    const maxTabs = typeof raw.browserMaxTabs === 'number' && Number.isInteger(raw.browserMaxTabs)
      ? Math.min(10, Math.max(1, raw.browserMaxTabs))
      : defaults.browserMaxTabs
    return {
      browserUseEnabled: typeof raw.browserUseEnabled === 'boolean' ? raw.browserUseEnabled : defaults.browserUseEnabled,
      browserMode: raw.browserMode === 'cdp' ? 'cdp' : 'headless',
      browserMaxTabs: maxTabs,
      browserCdpUrl: typeof raw.browserCdpUrl === 'string' && raw.browserCdpUrl.trim()
        ? raw.browserCdpUrl.trim()
        : defaults.browserCdpUrl,
    }
  } catch {
    return defaults
  }
}

function detectSystemBrowserExecutable(): string | undefined {
  const envPath = process.env.DS_DOT_BROWSER_EXECUTABLE?.trim()
  if (envPath && existsSync(envPath)) return envPath

  const candidates =
    process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
          '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
        ]
      : process.platform === 'win32'
        ? [
            'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
            'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
            'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
            'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
          ]
        : [
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
            '/usr/bin/microsoft-edge',
          ]

  return candidates.find((p) => existsSync(p))
}

export class MultiTabBrowserPool {
  private browser: Browser | null = null
  private context: BrowserContext | null = null
  private cdpConnected = false
  private tabs = new Map<string, Page>()
  private nextTabNum = 1
  private launching: Promise<BrowserContext> | null = null
  private disposed = false
  private disposal: Promise<void> | null = null
  private readonly forceHeadless: boolean

  constructor(options?: { forceHeadless?: boolean }) {
    this.forceHeadless = options?.forceHeadless === true
  }

  private readEffectiveConfig(): BrowserControlConfig {
    const cfg = readBrowserControlConfig()
    if (this.forceHeadless) {
      return { ...cfg, browserMode: 'headless' }
    }
    return cfg
  }

  private async ensureContext(cfg: BrowserControlConfig): Promise<BrowserContext> {
    if (this.disposed) throw new Error('Browser Run has ended')
    if (this.context && this.browser?.isConnected()) {
      return this.context
    }
    if (this.launching) return this.launching

    this.launching = (async () => {
      const { chromium } = await import('playwright-core')
      if (cfg.browserMode === 'cdp') {
        const browser = await chromium.connectOverCDP(cfg.browserCdpUrl, { timeout: 8000 })
        this.browser = browser
        this.cdpConnected = true
        const existing = browser.contexts()[0]
        this.context = existing ?? (await browser.newContext({ viewport: { width: 1280, height: 800 } }))
      } else {
        const executablePath = detectSystemBrowserExecutable()
        const browser = await chromium.launch({
          headless: true,
          ...(executablePath ? { executablePath } : {}),
          args: ['--disable-blink-features=AutomationControlled', '--no-first-run', '--no-default-browser-check'],
        })
        this.browser = browser
        this.cdpConnected = false
        this.context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
      }
      this.browser.once('disconnected', () => {
        this.browser = null
        this.context = null
        this.tabs.clear()
      })
      return this.context
    })().finally(() => {
      this.launching = null
    })

    return this.launching
  }

  private pruneClosedTabs(): void {
    for (const [id, page] of this.tabs) {
      if (page.isClosed()) this.tabs.delete(id)
    }
  }

  async openTab(url: string, waitUntil: 'load' | 'domcontentloaded' | 'networkidle' = 'domcontentloaded') {
    const cfg = this.readEffectiveConfig()
    if (!cfg.browserUseEnabled) throw new Error('浏览器操控已在设置中关闭')
    this.pruneClosedTabs()
    if (this.tabs.size >= cfg.browserMaxTabs) {
      throw new Error(`已达到最大并发标签页上限 (${cfg.browserMaxTabs})，请先使用 browser_close_tab 关闭不再需要的标签页`)
    }
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new ToolArgsError(['仅支持 http:// 或 https:// 网址'])
    }
    const context = await this.ensureContext(cfg)
    if (this.disposed) throw new Error('Browser Run has ended')
    const page = await context.newPage()
    const tabId = `tab-${this.nextTabNum++}`
    this.tabs.set(tabId, page)
    page.once('close', () => { this.tabs.delete(tabId) })

    await page.goto(parsed.href, { waitUntil, timeout: 25000 })
    const title = await page.title().catch(() => '')
    const preview = await page.evaluate(`(() => ((document.body && document.body.innerText) || '').replace(/\\s+/g, ' ').trim().slice(0, 600))()`).catch(() => '') as string
    return { tab_id: tabId, url: page.url(), title, text_preview: preview }
  }

  async listTabs() {
    const cfg = this.readEffectiveConfig()
    this.pruneClosedTabs()
    const items: Array<{ tab_id: string; url: string; title: string }> = []
    for (const [tabId, page] of this.tabs) {
      const title = await page.title().catch(() => '')
      items.push({ tab_id: tabId, url: page.url(), title })
    }
    return { tabs: items, count: items.length, max_tabs: cfg.browserMaxTabs, mode: cfg.browserMode }
  }

  private requireTab(tabId: string): Page {
    this.pruneClosedTabs()
    const page = this.tabs.get(tabId)
    if (!page || page.isClosed()) {
      throw new ToolArgsError([`未找到标签页 "${tabId}"，请先调用 browser_list_tabs 或 browser_open_tab`])
    }
    return page
  }

  async snapshotTab(tabId: string, maxChars = 4000) {
    const page = this.requireTab(tabId)
    const bounded = Math.min(12000, Math.max(500, maxChars))
    const script = `((limit) => {
      const interactiveSelector = 'a[href], button, input, textarea, select, [role="button"], [role="link"], [role="tab"], [contenteditable="true"]';
      const nodes = Array.from(document.querySelectorAll(interactiveSelector));
      const elements = [];
      let refIdx = 1;
      for (const el of nodes) {
        if (refIdx > 120) break;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        const style = window.getComputedStyle(el);
        if (style.visibility === 'hidden' || style.display === 'none') continue;
        const ref = 'e' + (refIdx++);
        el.setAttribute('data-dot-ref', ref);
        const tag = el.tagName.toLowerCase();
        const role = el.getAttribute('role') || tag;
        const label = (
          el.getAttribute('aria-label') ||
          el.placeholder ||
          el.innerText ||
          el.value ||
          ''
        ).replace(/\\s+/g, ' ').trim().slice(0, 80);
        const href = tag === 'a' && el.href ? el.href : '';
        const suffix = href ? ' -> ' + href.slice(0, 120) : '';
        elements.push('[' + ref + '] ' + role + (label ? ' "' + label + '"' : '') + suffix);
      }
      const text = ((document.body && document.body.innerText) || '').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, limit);
      return { url: window.location.href, title: document.title, elements, text };
    })(${bounded})`
    const data = await page.evaluate(script) as { url: string; title: string; elements: string[]; text: string }
    return { tab_id: tabId, ...data }
  }

  async clickTab(tabId: string, ref?: string, selector?: string) {
    const page = this.requireTab(tabId)
    const target = ref ? `[data-dot-ref="${ref.replace(/[^a-zA-Z0-9_-]/g, '')}"]` : selector?.trim()
    if (!target) throw new ToolArgsError(['请提供 ref（来自 browser_snapshot）或 CSS selector'])
    await page.locator(target).first().click({ timeout: 10000 })
    await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {})
    return { tab_id: tabId, url: page.url(), title: await page.title().catch(() => '') }
  }

  async typeTab(tabId: string, text: string, ref?: string, selector?: string, submit = false) {
    const page = this.requireTab(tabId)
    const target = ref ? `[data-dot-ref="${ref.replace(/[^a-zA-Z0-9_-]/g, '')}"]` : selector?.trim()
    if (!target) throw new ToolArgsError(['请提供 ref（来自 browser_snapshot）或 CSS selector'])
    const loc = page.locator(target).first()
    await loc.fill(text, { timeout: 10000 })
    if (submit) {
      await loc.press('Enter')
      await page.waitForLoadState('domcontentloaded', { timeout: 6000 }).catch(() => {})
    }
    return { tab_id: tabId, url: page.url(), title: await page.title().catch(() => '') }
  }

  async screenshotTab(tabId: string, cwd: string, fullPage = false) {
    const page = this.requireTab(tabId)
    const outDir = resolve(cwd, '.browser-screenshots')
    mkdirSync(outDir, { recursive: true })
    const filePath = join(outDir, `${tabId}-${Date.now()}.png`)
    await page.screenshot({ path: filePath, fullPage })
    return { tab_id: tabId, path: filePath, url: page.url(), title: await page.title().catch(() => '') }
  }

  async closeTab(tabId: string) {
    const page = this.requireTab(tabId)
    this.tabs.delete(tabId)
    await page.close().catch(() => {})
    return { closed: tabId, remaining_tabs: this.tabs.size }
  }

  dispose(): Promise<void> {
    this.disposed = true
    this.disposal ??= this.closeOwnedResources()
    return this.disposal
  }

  private async closeOwnedResources(): Promise<void> {
    if (this.launching) await Promise.allSettled([this.launching])
    for (const page of this.tabs.values()) {
      await page.close().catch(() => {})
    }
    this.tabs.clear()
    if (this.browser && !this.cdpConnected) {
      await this.browser.close().catch(() => {})
    }
    this.browser = null
    this.context = null
  }
}

export const BROWSER_USE_TOOL_NAMES = [
  'browser_open_tab',
  'browser_list_tabs',
  'browser_snapshot',
  'browser_click',
  'browser_type',
  'browser_screenshot',
  'browser_close_tab',
] as const

export function registerBrowserUse(
  ctx: Context,
  tenantPolicy?: { allowHeadlessBrowser: boolean; allowHostBrowserCdp: boolean },
): () => Promise<void> {
  if (tenantPolicy && !tenantPolicy.allowHeadlessBrowser) {
    return async () => {}
  }
  const cfg = readBrowserControlConfig()
  if (!cfg.browserUseEnabled) {
    return async () => {}
  }

  const pool = new MultiTabBrowserPool({ forceHeadless: tenantPolicy ? !tenantPolicy.allowHostBrowserCdp : false })

  ctx.tools.register(defineTool({
    name: 'browser_open_tab',
    description: 'Open a new background browser tab and navigate to a URL. Multiple tabs can stay open and run concurrently without stealing desktop focus.',
    parameters: {
      url: { type: 'string', required: true, description: 'HTTP or HTTPS URL to open.' },
      wait_until: { type: 'string', description: 'load | domcontentloaded | networkidle (default: domcontentloaded).' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ url, wait_until }) {
      const mode = wait_until === 'load' || wait_until === 'networkidle' ? wait_until : 'domcontentloaded'
      return JSON.stringify(await pool.openTab(String(url), mode))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_list_tabs',
    description: 'List all currently open background browser tabs with their tab_id, URL, and title.',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute() {
      return JSON.stringify(await pool.listTabs())
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_snapshot',
    description: 'Read interactive elements (with [e1], [e2] refs) and visible text from a specific background browser tab.',
    parameters: {
      tab_id: { type: 'string', required: true, description: 'Target tab_id from browser_open_tab or browser_list_tabs.' },
      max_chars: { type: 'number', description: 'Max characters of visible page text to return (default 4000).' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ tab_id, max_chars }) {
      const snap = await pool.snapshotTab(String(tab_id), typeof max_chars === 'number' ? max_chars : 4000)
      return [
        `Tab: ${snap.tab_id} | ${snap.title}`,
        `URL: ${snap.url}`,
        '',
        'Interactive Elements:',
        snap.elements.length ? snap.elements.join('\n') : '(none)',
        '',
        'Page Text:',
        snap.text || '(empty)',
      ].join('\n')
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_click',
    description: 'Click an interactive element in a specific background browser tab by ref (e.g. "e3" from browser_snapshot) or CSS selector.',
    parameters: {
      tab_id: { type: 'string', required: true, description: 'Target tab_id.' },
      ref: { type: 'string', description: 'Element ref from browser_snapshot, e.g. "e3".' },
      selector: { type: 'string', description: 'Optional CSS selector if ref is not used.' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ tab_id, ref, selector }) {
      return JSON.stringify(await pool.clickTab(String(tab_id), typeof ref === 'string' ? ref : undefined, typeof selector === 'string' ? selector : undefined))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_type',
    description: 'Fill text into an input/textarea in a specific background browser tab by ref or CSS selector, with optional Enter submit.',
    parameters: {
      tab_id: { type: 'string', required: true, description: 'Target tab_id.' },
      text: { type: 'string', required: true, description: 'Text to type into the field.' },
      ref: { type: 'string', description: 'Element ref from browser_snapshot, e.g. "e2".' },
      selector: { type: 'string', description: 'Optional CSS selector if ref is not used.' },
      submit: { type: 'boolean', description: 'Press Enter after typing (default false).' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ tab_id, text, ref, selector, submit }) {
      return JSON.stringify(await pool.typeTab(String(tab_id), String(text), typeof ref === 'string' ? ref : undefined, typeof selector === 'string' ? selector : undefined, Boolean(submit)))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_screenshot',
    description: 'Capture a PNG screenshot of a specific background browser tab to disk; you can inspect it with read_image or deliver it with present.',
    parameters: {
      tab_id: { type: 'string', required: true, description: 'Target tab_id.' },
      full_page: { type: 'boolean', description: 'Capture full scrollable page (default false).' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ tab_id, full_page }, exec) {
      const cwd = exec.agent ? ctx.workingDirectory.get(exec.agent.session) : process.cwd()
      return JSON.stringify(await pool.screenshotTab(String(tab_id), cwd, Boolean(full_page)))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_close_tab',
    description: 'Close a background browser tab to free a concurrent tab slot.',
    parameters: {
      tab_id: { type: 'string', required: true, description: 'Target tab_id to close.' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ tab_id }) {
      return JSON.stringify(await pool.closeTab(String(tab_id)))
    },
  }))

  const cleanup = () => { void pool.dispose() }
  process.once('exit', cleanup)
  return async () => {
    process.removeListener('exit', cleanup)
    await pool.dispose()
  }
}
