import puppeteer, { type Browser, type BrowserContext, type CookieData, type HTTPResponse, type Page, type Viewport } from 'puppeteer-core'
import type { CrawlConfig, DeviceKind } from './types'
import type { GateCall, RuntimeEvent, RuntimeTrace, SwipeOutcome } from './cloak-logic'

export interface RenderOptions {
  /** Use a fresh browser profile: no cookies or storage from earlier visits. */
  isolated?: boolean
  /** Set false to load the page with JavaScript turned off. */
  javascript?: boolean
  /**
   * Watch what the page's code does (gesture handlers, history changes,
   * redirects, new windows) and which file and line does it, then swipe the
   * page like a phone user and record what changes. Fills `trace`.
   */
  watchLogic?: boolean
}

export interface RenderResult {
  html: string
  resources: string[]
  /** Response headers of the page's own document (lower-case names). */
  headers: Record<string, string>
  /** URL the tab ended on, after any redirects. */
  finalUrl: string
  /** URLs the page redirected through before `finalUrl`, in order. */
  redirects: string[]
  /**
   * The page exactly as the server sent it (before any JavaScript ran), for
   * the document the tab ended on. Null when it could not be read.
   */
  sourceHtml: string | null
  /** What the page's code did and what a swipe changed; only with `watchLogic`. */
  trace: RuntimeTrace | null
  /**
   * When a client-side gate swapped the page for HTML fetched from the server
   * (the cloaking brain stays on the server), the page it wrote, exactly as it
   * arrived — the real hidden page to clone. Null when nothing did this.
   */
  gateDocument: string | null
  /** The request the gate made to decide the page, for replaying it. */
  gateCall: GateCall | null
  /** Same-origin POST endpoints the page called (decision APIs, not pages). */
  gateEndpoints: string[]
}

/** Names of the page-to-Clonexa channels the runtime hooks report through. */
const TRACE_BINDING = '__clonexaTrace'
const GATE_BINDING = '__clonexaGate'

/** Cap on runtime events kept per page, so a noisy page cannot grow without bound. */
const MAX_TRACE_EVENTS = 500

/**
 * Hooks put into the page before any of its own code runs. Each call worth
 * knowing about is reported once, with the file, line and column of the
 * site's code that made it, taken from the call stack. Stack-based, so it
 * works on minified and obfuscated code too: whatever the code looks like,
 * the browser knows where it is running.
 */
function installLogicHooks(bindings: { event: string; gate: string; events: boolean }): void {
  if (window.top !== window) return // the page itself, not ad iframes
  const win = window as unknown as Record<string, (s: string) => void>
  const send = win[bindings.event]
  const sendGate = win[bindings.gate]
  // Gesture / history / navigation watch (heavier). Gate capture (which page a
  // server decided, and the endpoint it used) always runs when its channel is
  // present, so even a plain render reports decision endpoints.
  const events = bindings.events && typeof send === 'function'
  if (typeof send !== 'function' && typeof sendGate !== 'function') return
  const reported = new Set<string>()

  // --- Client-side gate: visitor data sent out, a page written back ----------
  // A cloak like this keeps the decision on the server: a small script posts
  // what it sees (referrer, screen, query) to an endpoint, and swaps the page
  // for the HTML that comes back. The decision code never reaches the browser,
  // but the request, the answer and the page it writes all do.
  const sameOrigin = (u: string): boolean => {
    try { return new URL(u, location.href).origin === location.origin } catch { return false }
  }
  const asText = (body: unknown): string | null => {
    if (typeof body === 'string') return body.length <= 65536 ? body : body.slice(0, 65536)
    return null
  }
  // The largest HTML found in a reply (directly, or as a string inside JSON).
  const htmlInReply = (text: string): string | null => {
    if (/<!doctype html|<html[\s>]/i.test(text)) return text
    try {
      const found: string[] = []
      const walk = (v: unknown): void => {
        if (typeof v === 'string') { if (/<!doctype html|<html[\s>]/i.test(v)) found.push(v) }
        else if (v && typeof v === 'object') for (const x of Object.values(v)) walk(x)
      }
      walk(JSON.parse(text))
      return found.sort((a, b) => b.length - a.length)[0] ?? null
    } catch { return null }
  }
  const gateSeen = new Set<string>()
  const reportGate = (url: string, method: string, requestBody: string | null, status: number, reply: string, at: Where): void => {
    if (typeof sendGate !== 'function' || !sameOrigin(url)) return
    const html = htmlInReply(reply)
    if (!html) return
    const abs = new URL(url, location.href).toString()
    if (gateSeen.has(abs)) return
    gateSeen.add(abs)
    try {
      sendGate(JSON.stringify({ url: abs, method, requestBody, status, html, script: at.script, line: at.line, column: at.column }))
    } catch { /* channel gone or payload too big */ }
  }
  // A same-origin POST the page makes is a candidate decision endpoint, even
  // when this visit was refused (403): reported early so the crawler can tell
  // it is an API, not a page, before it is crawled.
  const endpointSeen = new Set<string>()
  const noteEndpoint = (url: string, method: string, hasBody: boolean): void => {
    if (typeof sendGate !== 'function' || method !== 'POST' || !hasBody || !sameOrigin(url)) return
    try {
      const abs = new URL(url, location.href).toString()
      if (endpointSeen.has(abs)) return
      endpointSeen.add(abs)
      sendGate(JSON.stringify({ endpoint: abs }))
    } catch { /* bad URL */ }
  }

  const where = (): { script: string | null; line: number; column: number } => {
    const limit = Error.stackTraceLimit
    Error.stackTraceLimit = 40
    const stack = new Error().stack || ''
    Error.stackTraceLimit = limit
    for (const frame of stack.split('\n').slice(1)) {
      // The first http(s) location is the site's code; the hooks themselves
      // have no URL. For eval'd code this is the script that called eval.
      const m = frame.match(/(https?:\/\/[^\s()]+?):(\d+):(\d+)/)
      if (m) return { script: m[1], line: Number(m[2]), column: Number(m[3]) }
    }
    return { script: null, line: 0, column: 0 }
  }
  type Where = ReturnType<typeof where>
  const report = (action: string, detail: string, at: Where = where()): void => {
    const key = `${action}|${detail}|${at.script}|${at.line}|${at.column}`
    if (reported.has(key) || reported.size > 2000) return
    reported.add(key)
    try {
      send(JSON.stringify({ action, detail, ...at }))
    } catch { /* channel gone */ }
  }

  const WATCHED = /^(touch(start|move|end)|pointer(down|move|up)|mouse(down|move|up)|wheel|popstate|hashchange|beforeunload|pagehide)$/
  const wrapped = new WeakMap<object, EventListener>()
  // `at` is where the handler was registered: when the browser calls it,
  // no site code is on the stack yet, and the handler is the code there.
  const wrap = (type: string, fn: EventListener, at: Where): EventListener => {
    let w = wrapped.get(fn)
    if (!w) {
      let firedOnce = false
      w = function (this: unknown, ev: Event) {
        if (!firedOnce) {
          firedOnce = true
          report('fired', type, at)
        }
        return fn.call(this, ev)
      }
      wrapped.set(fn, w)
    }
    return w
  }

  if (events) {
  const proto = EventTarget.prototype
  const addListener = proto.addEventListener
  const removeListener = proto.removeEventListener
  proto.addEventListener = function (
    this: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions
  ) {
    if (WATCHED.test(type) && typeof listener === 'function') {
      const at = where()
      report('listen', type, at)
      return addListener.call(this, type, wrap(type, listener, at), options)
    }
    return addListener.call(this, type, listener, options)
  }
  proto.removeEventListener = function (
    this: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions
  ) {
    const w = typeof listener === 'function' ? wrapped.get(listener) : undefined
    return removeListener.call(this, type, w ?? listener, options)
  }

  // `window.onpopstate = …`, `el.ontouchstart = …`
  const hookHandler = (target: object, prop: string): void => {
    const desc = Object.getOwnPropertyDescriptor(target, prop)
    if (!desc?.set || !desc.get || !desc.configurable) return
    const type = prop.slice(2)
    Object.defineProperty(target, prop, {
      configurable: true,
      enumerable: desc.enumerable,
      get: desc.get,
      set(this: unknown, fn: unknown) {
        if (typeof fn === 'function') {
          const at = where()
          report('listen', type, at)
          return desc.set!.call(this, wrap(type, fn as EventListener, at))
        }
        return desc.set!.call(this, fn)
      }
    })
  }
  for (const prop of ['onpopstate', 'onhashchange', 'onbeforeunload', 'ontouchstart', 'ontouchmove', 'ontouchend']) {
    hookHandler(window, prop)
    hookHandler(Document.prototype, prop)
    hookHandler(HTMLElement.prototype, prop)
  }

  const history = window.history
  for (const method of ['pushState', 'replaceState'] as const) {
    const original = history[method]
    history[method] = function (this: History, ...args: Parameters<History['pushState']>) {
      let target = ''
      try {
        target = args[2] ? new URL(String(args[2]), location.href).toString() : location.href
      } catch { /* bad URL: the browser will throw */ }
      report('history', `${method} ${target}`)
      return original.apply(this, args)
    }
  }

  const open = window.open
  window.open = function (this: Window, ...args: Parameters<Window['open']>) {
    report('open', String(args[0] ?? ''))
    return open.apply(this, args)
  }
  } // end if (events)

  for (const method of ['write', 'writeln'] as const) {
    const original = Document.prototype[method]
    Document.prototype[method] = function (this: Document, ...args: string[]) {
      report('write', method)
      const written = args.join('')
      if (typeof sendGate === 'function' && /<!doctype html|<html[\s>]/i.test(written)) {
        try { sendGate(JSON.stringify({ wrote: written.slice(0, 4_000_000), script: where().script })) } catch { /* too big */ }
      }
      return original.apply(this, args)
    }
  }

  // A gate reads what the page posts back and swaps content via innerHTML
  // rather than document.write; capture that reply too.
  const elementHtml = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML')
  if (elementHtml?.set) {
    Object.defineProperty(Element.prototype, 'innerHTML', {
      ...elementHtml,
      set(this: Element, value: string) {
        if (typeof sendGate === 'function' && (this === document.body || this === document.documentElement) &&
            typeof value === 'string' && /<!doctype html|<html[\s>]|<head[\s>]/i.test(value)) {
          try { sendGate(JSON.stringify({ wrote: value.slice(0, 4_000_000), script: where().script })) } catch { /* too big */ }
        }
        return elementHtml.set!.call(this, value)
      }
    })
  }

  // fetch(): record a same-origin reply that carries a page.
  const origFetch = window.fetch
  if (typeof origFetch === 'function') {
    window.fetch = function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url
      const method = (init?.method || (input instanceof Request ? input.method : 'GET') || 'GET').toUpperCase()
      const body = asText(init?.body)
      const at = where()
      noteEndpoint(url, method, init?.body != null)
      const p = origFetch.call(this as never, input as never, init as never)
      p.then((res) => {
        res.clone().text().then((text) => reportGate(url, method, body, res.status, text, at)).catch(() => {})
      }).catch(() => {})
      return p
    }
  }

  // XMLHttpRequest: the same, for older code.
  const xhrOpen = XMLHttpRequest.prototype.open
  const xhrSend = XMLHttpRequest.prototype.send
  XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, method: string, url: string, ...rest: unknown[]) {
    ;(this as unknown as { __gm?: unknown }).__gm = { method: String(method || 'GET').toUpperCase(), url: String(url) }
    // @ts-expect-error forward the remaining optional args unchanged
    return xhrOpen.call(this, method, url, ...rest)
  }
  XMLHttpRequest.prototype.send = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
    const gm = (this as unknown as { __gm?: { method: string; url: string } }).__gm
    if (gm) {
      const at = where()
      noteEndpoint(gm.url, gm.method, body != null)
      this.addEventListener('load', () => {
        let text = ''
        try { text = this.responseType === '' || this.responseType === 'text' ? this.responseText : '' } catch { /* opaque */ }
        if (text) reportGate(gm.url, gm.method, asText(body), this.status, text, at)
      })
    }
    return xhrSend.call(this, body ?? null)
  }
}

/** Chrome's record of which code started a request, as puppeteer gives it. */
interface Initiator {
  type: string
  stack?: StackTrace
}
interface StackTrace {
  callFrames: Array<{ url: string; lineNumber: number; columnNumber: number }>
  parent?: StackTrace
}

/** The site code (file, 1-based line and column) that started a navigation, if a script did. */
function scriptInitiator(initiator: Initiator | undefined): Omit<RuntimeEvent, 'action' | 'detail' | 'phase'> | null {
  if (!initiator || initiator.type !== 'script') return null
  for (let stack = initiator.stack; stack; stack = stack.parent) {
    for (const f of stack.callFrames) {
      if (/^https?:/.test(f.url)) return { script: f.url, line: f.lineNumber + 1, column: f.columnNumber + 1 }
    }
  }
  return null
}

const COOKIE_ATTRIBUTE = /^(path|domain|expires|max-age|secure|httponly|samesite)$/i

/**
 * Maximum time (ms) to wait for the secondary "network idle" settle after the
 * DOM has loaded. Many modern sites (SPAs, game sites, analytics) keep a
 * long-lived connection open, so `networkidle0`/`networkidle2` may never fire.
 * We cap the wait so the crawl never stalls on a single page.
 */
const NETWORK_IDLE_CAP = 8_000

/**
 * How long (ms) the DOM must stay mutation-free before we consider the page
 * "settled". Complement to network-idle: catches content injected by JS after
 * the network goes quiet (e.g. client-side routing, lazy components).
 */
const DOM_QUIET_WINDOW = 1_200

/** Hard cap (ms) on the DOM-stability wait so a noisy page cannot stall us. */
const DOM_QUIET_CAP = 12_000

/**
 * Browser fingerprint for each kind of device a visitor identity claims to be.
 * Cloakers check these from JavaScript (screen size, touch, platform, client
 * hints, `window.chrome`), so they must agree with the User-Agent: an iPhone
 * UA on a 1366px Windows screen is an obvious bot.
 */
interface DeviceFingerprint {
  viewport: Viewport
  platform: string
  maxTouchPoints: number
  hardwareConcurrency: number
  /** null removes navigator.deviceMemory (Safari has none). */
  deviceMemory: number | null
  /** Desktop Chrome lists PDF viewer plugins; mobile browsers list none. */
  pdfPlugins: boolean
  /** Safari has neither window.chrome nor navigator.userAgentData. */
  isSafari: boolean
  webglVendor: string
  webglRenderer: string
  uaMetadata?: {
    brands: Array<{ brand: string; version: string }>
    platform: string
    platformVersion: string
    architecture: string
    model: string
    mobile: boolean
  }
}

const DEVICES: Record<DeviceKind, DeviceFingerprint> = {
  desktop: {
    viewport: { width: 1366, height: 900, deviceScaleFactor: 1 },
    platform: 'Win32',
    maxTouchPoints: 0,
    hardwareConcurrency: 8,
    deviceMemory: 8,
    pdfPlugins: true,
    isSafari: false,
    webglVendor: 'Intel Inc.',
    webglRenderer: 'Intel Iris OpenGL Engine'
  },
  ios: {
    viewport: { width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
    platform: 'iPhone',
    maxTouchPoints: 5,
    hardwareConcurrency: 6,
    deviceMemory: null,
    pdfPlugins: false,
    isSafari: true,
    webglVendor: 'Apple Inc.',
    webglRenderer: 'Apple GPU'
  },
  android: {
    viewport: { width: 412, height: 915, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true },
    platform: 'Linux armv81',
    maxTouchPoints: 5,
    hardwareConcurrency: 8,
    deviceMemory: 8,
    pdfPlugins: false,
    isSafari: false,
    webglVendor: 'Qualcomm',
    webglRenderer: 'Adreno (TM) 740',
    uaMetadata: {
      brands: [
        { brand: 'Chromium', version: '131' },
        { brand: 'Android WebView', version: '131' },
        { brand: 'Not_A Brand', version: '24' }
      ],
      platform: 'Android',
      platformVersion: '14.0.0',
      architecture: '',
      model: 'SM-S918B',
      mobile: true
    }
  }
}

export class JsRenderer {
  private browser: Browser | null = null
  private chromiumPath = ''
  private cookieHeader = ''
  private userAgent = ''
  /** Proxy login; Chrome's --proxy-server flag cannot carry credentials. */
  private proxyAuth: { username: string; password: string } | null = null

  async launch(config: CrawlConfig): Promise<void> {
    const args = [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-extensions',
      '--no-first-run',
      // Reduce headless/bot fingerprint so anti-bot challenges (Cloudflare,
      // etc.) are more likely to serve the real page instead of a block page.
      '--disable-blink-features=AutomationControlled',
      '--disable-features=IsolateOrigins,site-per-process',
      // Cloaking counter-measures: mimic a real desktop Chrome session so the
      // site serves the human-facing page (not the bot/scraper variant).
      '--disable-features=AutomationControlled,site-per-process,TranslateUI',
      '--disable-infobars',
      '--window-size=1366,900',
      '--lang=en-US,en;q=0.9',
      '--disable-automation'
    ]

    if (config.proxy?.host) {
      const protocol = config.proxy.protocol || 'http'
      args.push(`--proxy-server=${protocol}://${config.proxy.host}:${config.proxy.port}`)
      this.proxyAuth = config.proxy.username
        ? { username: config.proxy.username, password: config.proxy.password || '' }
        : null
    }

    // Carry the crawl's identity + auth session into the headless browser so
    // login-protected and SPA pages render as the real user sees them.
    this.userAgent = config.userAgent || ''
    this.cookieHeader = config.auth?.cookies || ''

    // Prefer a user-configured Chromium path; fall back to auto-detection.
    this.chromiumPath = await this.resolveChromiumPath(config)
    if (!this.chromiumPath) {
      throw new Error('No Chromium/Chrome installation found. Enable JS rendering in settings with a valid Chromium path.')
    }

    this.browser = await puppeteer.launch({
      executablePath: this.chromiumPath,
      headless: true,
      args
    })
  }

  async render(
    url: string,
    waitTime: number,
    referer?: string,
    userAgent?: string,
    device: DeviceKind = 'desktop',
    options: RenderOptions = {}
  ): Promise<RenderResult | null> {
    if (!this.browser) return null

    let page: Page | null = null
    // A fresh browser profile (no cookies or storage from earlier pages) when
    // asked, so one test visit cannot influence the next.
    let context: BrowserContext | null = null
    const interceptedResources: string[] = []
    let docHeaders: Record<string, string> = {}
    let redirects: string[] = []
    // Last main-frame document response: the server's own HTML of the page
    // the tab ends on, even when JavaScript navigated there after load.
    let lastDocument: HTTPResponse | null = null
    // Runtime watch (options.watchLogic): what the page's code did, and when.
    const watching = !!options.watchLogic && options.javascript !== false
    // Gate capture runs on every scripted render (not only when watching), so a
    // client-side gate's decision endpoint is seen and reported before the
    // crawler dequeues it — otherwise it is crawled as if it were a page.
    const captureGate = options.javascript !== false
    const events: RuntimeEvent[] = []
    let phase: RuntimeEvent['phase'] = 'load'
    let swipe: SwipeOutcome | null = null
    const record = (e: Omit<RuntimeEvent, 'phase'>): void => {
      if (events.length < MAX_TRACE_EVENTS) events.push({ ...e, phase })
    }
    const traceResult = (): RuntimeTrace | null => (watching ? { events, swipe } : null)
    // A client-side gate's reply (the real hidden page) and the request for it.
    let gateDocument: string | null = null
    let gateCall: GateCall | null = null
    const gateEndpoints = new Set<string>()
    const readSource = async (): Promise<string | null> => {
      if (!lastDocument) return null
      try {
        return await lastDocument.text()
      } catch {
        return null
      }
    }

    try {
      if (options.isolated) {
        context = await this.browser.createBrowserContext()
        page = await context.newPage()
      } else {
        page = await this.browser.newPage()
      }
      if (options.javascript === false) await page.setJavaScriptEnabled(false)
      if (this.proxyAuth) await page.authenticate(this.proxyAuth).catch(() => {})

      // Share auth cookies + User-Agent before navigating. When a cloaking
      // meta-identity UA is supplied (e.g. the Facebook in-app browser), use it so
      // both the HTTP User-Agent header and navigator.userAgent expose the
      // social identity — server- and client-side cloaks key off either.
      const fp = DEVICES[device]
      await this.applySession(page, url, userAgent, fp)

      // --- Cloaking / anti-detection stealth layer --------------------------
      // Cloaking sites detect headless/automated browsers via a set of JS
      // fingerprints and serve a stripped-down "bot" page instead of the real
      // content. The block below rewrites those fingerprints to look like a
      // normal desktop Chrome, so the site returns the human-facing version
      // (the one we actually want to clone).
      // The fingerprint follows the device the identity claims (desktop,
      // iPhone or Android) so it agrees with the User-Agent.
      //
      // Some TypeScript runners (tsx, used by the CLI) wrap named functions in a
      // `__name()` helper that does not exist inside the page; without this
      // no-op the stealth script below throws before changing anything.
      await page.evaluateOnNewDocument('globalThis.__name = globalThis.__name || ((f) => f);')
      await page.evaluateOnNewDocument((d: DeviceFingerprint) => {
        const passThrough = (): void => {}
        const define = (obj: object, key: string, value: unknown): void => {
          try {
            Object.defineProperty(obj, key, { get: () => value, configurable: true })
          } catch { /* not redefinable */ }
        }
        // 1. navigator.webdriver must be undefined (puppeteer sets it to true)
        define(navigator, 'webdriver', undefined)

        // 2. Chrome exposes `window.chrome`; Safari (iPhone) has none, and no
        //    navigator.userAgentData either.
        const w = window as unknown as { chrome?: unknown }
        if (d.isSafari) {
          try { delete w.chrome } catch { /* ignore */ }
          define(window, 'chrome', undefined)
          define(Navigator.prototype, 'userAgentData', undefined)
        } else if (!w.chrome) {
          w.chrome = { runtime: { connect: passThrough, sendMessage: passThrough } }
        }

        // 3. navigator.languages should be a non-empty array.
        define(navigator, 'languages', ['en-US', 'en'])

        // 4. Plugins: desktop Chrome lists PDF viewers, mobile browsers none.
        const makePlugin = (name: string): Plugin =>
          ({ name, description: 'Portable Document Format', filename: 'internal-pdf-viewer', length: 0 } as unknown as Plugin)
        const plugins = d.pdfPlugins
          ? ['PDF Viewer', 'Chrome PDF Viewer', 'Chromium PDF Viewer', 'Microsoft Edge PDF Viewer', 'WebKit built-in PDF'].map(makePlugin)
          : []
        define(navigator, 'plugins', plugins)
        define(navigator, 'mimeTypes', { length: 0 } as unknown as MimeTypeArray)

        // 5. Hardware and touch fingerprint of the claimed device.
        define(navigator, 'hardwareConcurrency', d.hardwareConcurrency)
        if (d.deviceMemory === null) {
          define(Navigator.prototype, 'deviceMemory', undefined)
        } else {
          define(navigator, 'deviceMemory', d.deviceMemory)
        }
        define(navigator, 'platform', d.platform)
        define(navigator, 'maxTouchPoints', d.maxTouchPoints)

        // 6. WebGL vendor/renderer should look like a real GPU, not SwiftShader.
        try {
          const getParameter = WebGLRenderingContext.prototype.getParameter
          WebGLRenderingContext.prototype.getParameter = function (parameter: number) {
            if (parameter === 37445) return d.webglVendor // UNMASKED_VENDOR_WEBGL
            if (parameter === 37446) return d.webglRenderer // UNMASKED_RENDERER_WEBGL
            return getParameter.call(this, parameter)
          }
        } catch { /* WebGL may be unavailable */ }

        // 7. Permissions API — notification query should match Notification.permission
        //    (default in headless is 'prompt', which is a tell).
        const originalQuery = window.navigator.permissions?.query
        if (originalQuery) {
          window.navigator.permissions.query = (parameters) =>
            parameters.name === 'notifications'
              ? Promise.resolve({ state: Notification.permission } as PermissionStatus)
              : originalQuery(parameters)
        }
      }, fp)

      // Capture client-side (SPA) navigation. Many "cloaking" / SPA pages
      // only reveal their routes via history.pushState/replaceState after
      // the initial load — there is no <a href> for the crawler to follow.
      // We hook the History API and collect every route the page navigates to
      // so those URLs can be crawled too.
      await page.evaluateOnNewDocument(() => {
        const w = window as unknown as { __clonexaRoutes?: string[] }
        w.__clonexaRoutes = []
        const push = (target: string | URL | null | undefined) => {
          if (!target) return
          try {
            const u = new URL(target as string, window.location.href)
            if (u.origin === window.location.origin) {
              w.__clonexaRoutes!.push(u.pathname + u.search + u.hash)
            }
          } catch { /* ignore invalid */ }
        }
        const origPush = window.history.pushState.bind(window.history)
        const origReplace = window.history.replaceState.bind(window.history)
        window.history.pushState = function (...args: Parameters<History['pushState']>) {
          push(args[2])
          return origPush(...args)
        }
        window.history.replaceState = function (...args: Parameters<History['replaceState']>) {
          push(args[2])
          return origReplace(...args)
        }
        window.addEventListener('popstate', () => push(window.location.href))
      })

      // Runtime watch: hooks report, from inside the page, which file and line
      // of the site's code registers gesture handlers, changes history, opens
      // windows or writes the document.
      if (watching) {
        await page.exposeFunction(TRACE_BINDING, (json: string) => {
          try {
            const e = JSON.parse(json) as Omit<RuntimeEvent, 'phase'>
            record({ action: e.action, detail: String(e.detail), script: e.script, line: e.line, column: e.column })
          } catch { /* malformed report */ }
        })
      }
      if (captureGate) {
        await page.exposeFunction(GATE_BINDING, (json: string) => {
          try {
            const g = JSON.parse(json) as { wrote?: string; endpoint?: string } & Partial<GateCall> & { html?: string }
            // A same-origin POST endpoint the page called (decision API, not a page).
            if (typeof g.endpoint === 'string') {
              gateEndpoints.add(g.endpoint)
              return
            }
            // The page a gate wrote in (document.write / innerHTML); keep the largest.
            if (typeof g.wrote === 'string') {
              if (!gateDocument || g.wrote.length > gateDocument.length) gateDocument = g.wrote
              return
            }
            // A same-origin reply that carried a page: the hidden HTML, and the
            // request that fetched it (for the probe to replay).
            if (typeof g.html === 'string' && typeof g.url === 'string') {
              if (!gateDocument || g.html.length > gateDocument.length) gateDocument = g.html
              if (!gateCall) {
                gateCall = {
                  url: g.url,
                  method: String(g.method || 'GET'),
                  requestBody: typeof g.requestBody === 'string' ? g.requestBody : null,
                  status: Number(g.status || 0),
                  script: g.script ?? null,
                  line: Number(g.line || 0),
                  column: Number(g.column || 0)
                }
              }
            }
          } catch { /* malformed report */ }
        })
      }
      if (watching || captureGate) {
        await page.evaluateOnNewDocument(installLogicHooks, {
          event: TRACE_BINDING,
          gate: GATE_BINDING,
          events: watching
        })
      }

      // Screen size, pixel ratio and touch of the claimed device.
      await page.setViewport(fp.viewport).catch(() => {})

      // Send real-browser HTTP headers. Cloaking sites inspect Accept-Language,
      // Sec-Fetch-* and the Accept header to decide whether to serve the human
      // page or a bot variant.
      // Accept-Language goes on every request, as a browser sends it.
      // The social Referer is passed to page.goto() below, which sends the
      // header and sets document.referrer. It must not also go in the extra
      // headers: with request interception on, Chrome then blocks the
      // navigation (net::ERR_BLOCKED_BY_CLIENT).
      await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' }).catch(() => {})
      // The rest describe opening a page, so they go only on the visit's first
      // document request. On every request they would mark each script and
      // image as a page load, and Chrome refuses those requests
      // (net::ERR_INVALID_ARGUMENT): no external script would ever run.
      const navigationHeaders: Record<string, string> = {
        Accept:
          'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
        // A click from a Meta app arrives cross-site; a typed URL has no site.
        'Sec-Fetch-Site': referer ? 'cross-site' : 'none',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-User': '?1',
        'Sec-Fetch-Dest': 'document',
        'Upgrade-Insecure-Requests': '1'
      }
      let firstDocument = true

      // Intercept network requests to capture dynamically loaded resources
      await page.setRequestInterception(true)
      const mainFrame = page.mainFrame()
      page.on('request', (req) => {
        const resourceUrl = req.url()
        const type = req.resourceType()
        // A redirect done from script (location.href = …, location.replace,
        // form submit) cannot be hooked inside the page, but Chrome reports
        // which code started each navigation.
        if (watching && req.isNavigationRequest() && req.frame() === mainFrame) {
          const at = scriptInitiator(req.initiator())
          if (at) record({ action: 'navigate', detail: resourceUrl, ...at })
        }
        // Static assets plus runtime data: 'xhr'/'fetch' capture the JSON/API
        // responses a page loads after render, so the offline copy keeps the
        // data those pages depend on. Off-host URLs are dropped later by the
        // crawler's domain restriction, so this does not pull in third parties.
        if (['image', 'stylesheet', 'script', 'font', 'media', 'xhr', 'fetch'].includes(type)) {
          interceptedResources.push(resourceUrl)
        }
        if (firstDocument && req.isNavigationRequest() && req.frame() === mainFrame) {
          firstDocument = false
          req.continue({ headers: { ...req.headers(), ...navigationHeaders } }).catch(() => {})
          return
        }
        req.continue().catch(() => {})
      })
      page.on('response', (res) => {
        const req = res.request()
        if (req.resourceType() !== 'document' || res.frame() !== mainFrame) return
        if (res.status() >= 300 && res.status() < 400) return
        lastDocument = res
      })

      // --- Robust navigation -------------------------------------------------
      // Use 'domcontentloaded' as the primary wait (it always fires, unlike
      // networkidle0 which hangs on sites with persistent connections). Then
      // race a network-idle settle against a short cap so we capture JS-injected
      // content without stalling the whole crawl.
      const response = await page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: 45_000,
        ...(referer ? { referer } : {})
      })
      docHeaders = response?.headers() ?? {}
      redirects = response?.request().redirectChain().map((r) => r.url()) ?? []

      // Secondary settle: wait for network to go quiet, but never longer than
      // NETWORK_IDLE_CAP. 'networkidle2' tolerates up to 2 open connections,
      // which covers analytics beacons that never fully close.
      await Promise.race([
        page.waitForNetworkIdle({ idleTime: 500, timeout: NETWORK_IDLE_CAP }).catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, NETWORK_IDLE_CAP))
      ])

      // Extra explicit wait the user configured (e.g. for known slow sites).
      if (waitTime > 0) {
        await page.evaluate(
          (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
          waitTime
        )
      }

      // Wait for the DOM to stop mutating — catches content rendered by JS
      // after the network goes quiet (client-side routing, lazy components).
      await this.waitForDomSettled(page, DOM_QUIET_WINDOW, DOM_QUIET_CAP)

      // Try to expand content that only appears after a click (tabs,
      // accordions, "load more", "play"/"start" buttons on game sites).
      await this.revealInteractiveContent(page)

      // Scroll to bottom to trigger lazy-loaded content
      await this.autoScroll(page)

      // Wait a bit more after scrolling for lazy images/components to load.
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 800)))

      // Collect any client-side (SPA) routes the page navigated to during
      // render. Resolve them against the final page URL so they are absolute.
      const spaRoutes = await page
        .evaluate(() => (window as unknown as { __clonexaRoutes?: string[] }).__clonexaRoutes || [])
        .catch(() => [] as string[])
      for (const route of spaRoutes) {
        try {
          interceptedResources.push(new URL(route, url).toString())
        } catch { /* ignore */ }
      }

      // Get rendered HTML
      const html = await page.content()
      const finalUrl = page.url()
      const sourceHtml = await readSource()

      // Swipe like a phone user, after the page is captured (a swipe may
      // leave the page), and see which code runs and what changes.
      if (watching) {
        swipe = await this.swipePage(page, !!fp.viewport.hasTouch, () => {
          phase = 'swipe'
        })
      }

      return {
        html,
        resources: [...new Set(interceptedResources)],
        headers: docHeaders,
        finalUrl,
        redirects,
        sourceHtml,
        trace: traceResult(),
        gateDocument,
        gateCall,
        gateEndpoints: [...gateEndpoints]
      }
    } catch {
      // Even if something threw mid-render, try to salvage whatever DOM the
      // browser has painted so far. Returning null would force a static
      // fallback that loses the JS-rendered content entirely.
      if (page) {
        try {
          // A failed navigation leaves Chrome's own error page in the tab; that
          // is not site content and would look like a different page.
          if (page.url().startsWith('chrome-error://')) return null
          const html = await page.content()
          if (html && html.length > 0) {
            return {
              html,
              resources: [...new Set(interceptedResources)],
              headers: docHeaders,
              finalUrl: page.url(),
              redirects,
              sourceHtml: await readSource(),
              trace: traceResult(),
              gateDocument,
              gateCall,
              gateEndpoints: [...gateEndpoints]
            }
          }
        } catch { /* page may be closed */ }
      }
      return null
    } finally {
      if (page) await page.close().catch(() => {})
      if (context) await context.close().catch(() => {})
    }
  }

  /**
   * Swipe the page up, then left, the way a phone user would (touch on
   * phones, mouse drag on desktop), and report whether it went to another
   * page or changed what is shown. `onStart` runs before the first gesture,
   * so everything the page's code does from then on counts as a reaction to
   * the swipe.
   */
  private async swipePage(page: Page, touch: boolean, onStart: () => void): Promise<SwipeOutcome | null> {
    const signature = (): Promise<string> =>
      page.evaluate(() => {
        const text = document.body?.innerText || ''
        return `${text.length}:${text.slice(0, 400)}`
      })
    try {
      const urlBefore = page.url()
      const before = await signature()
      const { width, height } = page.viewport() ?? { width: 390, height: 844 }
      const moves = [
        { name: 'swipe-up', from: [width / 2, height * 0.75], to: [width / 2, height * 0.25] },
        { name: 'swipe-left', from: [width * 0.85, height / 2], to: [width * 0.15, height / 2] }
      ]
      const gestures: string[] = []
      onStart()
      for (const g of moves) {
        gestures.push(g.name)
        const [x0, y0] = g.from
        const [x1, y1] = g.to
        const steps = 8
        try {
          if (touch) {
            await page.touchscreen.touchStart(x0, y0)
            for (let i = 1; i <= steps; i++) {
              await page.touchscreen.touchMove(x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps)
            }
            await page.touchscreen.touchEnd()
          } else {
            await page.mouse.move(x0, y0)
            await page.mouse.down()
            await page.mouse.move(x1, y1, { steps })
            await page.mouse.up()
          }
        } catch {
          break // the page went away mid-gesture
        }
        await new Promise((resolve) => setTimeout(resolve, 900))
        if (page.url() !== urlBefore) break
      }
      // Let a navigation the swipe started get going.
      await page.waitForNavigation({ timeout: 2_500, waitUntil: 'domcontentloaded' }).catch(() => {})
      const urlAfter = page.url()
      const navigated = urlAfter !== urlBefore
      const after = navigated ? before : await signature().catch(() => before)
      return { gestures, urlBefore, urlAfter, navigated, contentChanged: !navigated && after !== before }
    } catch {
      return null
    }
  }

  /**
   * Resolve once the DOM has not mutated for `quietMs` consecutive ms, or
   * `capMs` elapses (whichever comes first). Uses a MutationObserver so we
   * react to real changes rather than guessing a fixed sleep.
   */
  private async waitForDomSettled(page: Page, quietMs: number, capMs: number): Promise<void> {
    try {
      await page.evaluate(
        ({ quietMs, capMs }: { quietMs: number; capMs: number }) =>
          new Promise<void>((resolve) => {
            let timer: ReturnType<typeof setTimeout> | null = null
            const cap = setTimeout(() => {
              observer.disconnect()
              if (timer) clearTimeout(timer)
              resolve()
            }, capMs)

            const mark = (): void => {
              if (timer) clearTimeout(timer)
              timer = setTimeout(() => {
                observer.disconnect()
                clearTimeout(cap)
                resolve()
              }, quietMs)
            }

            const observer = new MutationObserver(mark)
            observer.observe(document.documentElement, {
              childList: true,
              subtree: true,
              attributes: true,
              characterData: true
            })
            mark()
          }),
        { quietMs, capMs }
      )
    } catch {
      // ignore — fall through to the rest of the render pipeline
    }
  }

  /**
   * Click elements that commonly gate content behind a user gesture, so the
   * rendered HTML includes the "real" page rather than a placeholder. Targets
   * are matched conservatively (by text + role) and each click is guarded by
   * a short settle so the new content is captured.
   */
  private async revealInteractiveContent(page: Page): Promise<void> {
    try {
      // Selectors for content-revealing controls, ordered by likelihood of
      // unlocking meaningful content.
      const selectors = [
        'button',
        '[role="tab"]',
        '[role="button"]',
        'a[href]',
        'summary',
        '.accordion-header',
        '.tab',
        '[data-toggle]',
        '[aria-expanded="false"]'
      ]

      const clicked = await page.evaluate(
        ({ selectors }: { selectors: string[] }) => {
          const seen = new Set<Element>()
          const clickedEls: Element[] = []
          const phrases = /^(load more|more|show more|view more|see more|next|play|start|continue|展开|更多|查看更多|下一页|加载更多)/i

          for (const sel of selectors) {
            const nodes = document.querySelectorAll(sel)
            for (const el of Array.from(nodes)) {
              if (seen.has(el)) continue
              // Only click elements likely to reveal in-page content, not
              // external links or form submissions.
              const tag = el.tagName.toLowerCase()
              const text = (el.textContent || '').trim().slice(0, 40)
              const ariaLabel = (el.getAttribute('aria-label') || '').trim()
              const href = el.getAttribute('href') || ''
              const type = el.getAttribute('type')

              // Skip obvious external links and submit buttons.
              if (tag === 'a' && (href.startsWith('http') || href.startsWith('//'))) continue
              if (type === 'submit' || type === 'reset') continue
              // Skip elements that are hidden or zero-sized.
              const rect = el.getBoundingClientRect()
              if (rect.width === 0 || rect.height === 0) continue
              const style = window.getComputedStyle(el)
              if (style.display === 'none' || style.visibility === 'hidden') continue

              const looksLikeReveal =
                phrases.test(text) ||
                phrases.test(ariaLabel) ||
                el.getAttribute('aria-expanded') === 'false' ||
                el.classList.contains('accordion-header') ||
                el.classList.contains('tab') ||
                tag === 'summary'

              if (!looksLikeReveal) continue

              seen.add(el)
              try {
                ;(el as HTMLElement).click()
                clickedEls.push(el)
              } catch { /* not clickable */ }

              if (clickedEls.length >= 12) break
            }
            if (clickedEls.length >= 12) break
          }
          return clickedEls.length
        },
        { selectors }
      )

      // Give any newly-rendered content time to paint after the clicks.
      if (clicked > 0) {
        await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 1200)))
      }
    } catch {
      // Interaction is best-effort; never fail the whole render over it.
    }
  }

  private async applySession(
    page: Page,
    url: string,
    userAgentOverride: string | undefined,
    fp: DeviceFingerprint
  ): Promise<void> {
    const ua = userAgentOverride || this.userAgent
    if (ua) {
      // Also sets navigator.platform and the Sec-CH-UA client hints so they
      // agree with the claimed device.
      await page
        .setUserAgent({ userAgent: ua, platform: fp.platform, userAgentMetadata: fp.uaMetadata })
        .catch(() => {})
    }
    if (!this.cookieHeader) return

    let hostname: string
    try {
      hostname = new URL(url).hostname
    } catch {
      return
    }

    // Accepts browser-style pairs ("sid=x; theme=dark") and raw Set-Cookie
    // lines; attribute fragments are skipped.
    const cookies: CookieData[] = []
    for (const frag of this.cookieHeader.split(/[;\r\n]+/)) {
      const eq = frag.indexOf('=')
      if (eq <= 0) continue
      const name = frag.slice(0, eq).trim()
      if (!name || COOKIE_ATTRIBUTE.test(name)) continue
      cookies.push({ name, value: frag.slice(eq + 1).trim(), domain: hostname, path: '/' })
    }
    if (cookies.length > 0) {
      await page.browserContext().setCookie(...cookies).catch(() => {})
    }
  }

  async close(): Promise<void> {
    if (this.browser) {
      await this.browser.close().catch(() => {})
      this.browser = null
    }
  }

  private async autoScroll(page: Page): Promise<void> {
    await page.evaluate(async () => {
      await new Promise<void>((resolve) => {
        let totalHeight = 0
        const distance = 300
        const maxScrolls = 50
        let scrollCount = 0

        const timer = setInterval(() => {
          const scrollHeight = document.body.scrollHeight
          window.scrollBy(0, distance)
          totalHeight += distance
          scrollCount++

          if (totalHeight >= scrollHeight || scrollCount >= maxScrolls) {
            clearInterval(timer)
            window.scrollTo(0, 0) // scroll back to top
            resolve()
          }
        }, 100)
      })
    })
  }

  static async findChromiumPath(): Promise<string> {
    const renderer = new JsRenderer()
    return renderer.findChromium()
  }

  private async resolveChromiumPath(config: CrawlConfig): Promise<string> {
    if (config.chromiumPath) {
      const { existsSync } = await import('node:fs')
      if (existsSync(config.chromiumPath)) {
        return config.chromiumPath
      }
    }
    return this.findChromium()
  }

  private async findChromium(): Promise<string> {
    const { execSync } = await import('node:child_process')
    const { existsSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { platform, env } = await import('node:process')

    const candidates: string[] = []

    if (platform === 'win32') {
      const programFiles = env['PROGRAMFILES'] || 'C:\\Program Files'
      const programFilesX86 = env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)'
      const localAppData = env['LOCALAPPDATA'] || ''
      candidates.push(
        join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        join(programFiles, 'Chromium', 'Application', 'chrome.exe'),
        join(localAppData, 'Chromium', 'Application', 'chrome.exe'),
        join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
      )
    } else if (platform === 'darwin') {
      candidates.push(
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
      )
    } else {
      // Linux
      candidates.push(
        '/usr/bin/google-chrome',
        '/usr/bin/google-chrome-stable',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
        '/snap/bin/chromium',
        '/usr/bin/microsoft-edge'
      )
      // Try which
      try {
        const path = execSync('which google-chrome || which chromium || which chromium-browser', {
          encoding: 'utf-8'
        }).trim()
        if (path) candidates.unshift(path)
      } catch { /* ignore */ }
    }

    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate
    }

    return ''
  }
}
