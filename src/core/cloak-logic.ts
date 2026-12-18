/**
 * Finds the JavaScript that does the cloaking: code that checks whether the
 * visitor came from a Meta app (User-Agent, fbclid, referrer), hides or swaps
 * content, hijacks the back button or swipe, redirects, or reads the flags a
 * traffic-distribution system set for the visitor.
 *
 * It also tells apart third-party ad / analytics / tracking scripts, which a
 * clone does not need and which are not downloaded for hidden pages.
 */

export type ScriptRole = 'cloaking' | 'page' | 'third-party'

export interface LogicFinding {
  kind: LogicKind
  detail: string
  /** 1-based line of the first match. */
  line: number
  /** The matched line, trimmed to a readable length. */
  snippet: string
  /**
   * 'runtime' when the browser saw this code do it while the page ran (works
   * on minified and obfuscated code); absent for a match in the code text.
   */
  seen?: 'runtime'
}

// ---------------------------------------------------------------------------
// Runtime watch: what the page's code really did in the browser.
// ---------------------------------------------------------------------------

/**
 * One thing the page's code did, recorded by hooks the renderer puts in the
 * page before any of the site's code runs.
 * - listen:   registered a handler (touch, pointer, mouse, popstate, …)
 * - fired:    such a handler ran
 * - history:  called history.pushState / replaceState
 * - navigate: sent the tab to another page (location.href, assign, replace, …)
 * - open:     called window.open
 * - write:    called document.write
 */
export interface RuntimeEvent {
  action: 'listen' | 'fired' | 'history' | 'navigate' | 'open' | 'write'
  /** Event type (listen / fired), method and URL (history), target URL (navigate / open). */
  detail: string
  /** While the page loaded, or after Clonexa swiped it. */
  phase: 'load' | 'swipe'
  /** The script whose code did it (the page's own URL for inline scripts); null if unknown. */
  script: string | null
  /** 1-based line and column in that script (or in the HTML, for inline scripts). */
  line: number
  column: number
}

/** What happened when Clonexa swiped the page like a phone user. */
export interface SwipeOutcome {
  /** Gestures performed, e.g. ['swipe-up', 'swipe-left']. */
  gestures: string[]
  urlBefore: string
  urlAfter: string
  /** The tab went to another page. */
  navigated: boolean
  /** The visible content changed without leaving the page (overlay gone, slide changed, …). */
  contentChanged: boolean
}

export interface RuntimeTrace {
  events: RuntimeEvent[]
  swipe: SwipeOutcome | null
}

/**
 * A request a client-side gate made to decide the page: it posts what it sees
 * about the visitor and the server replies with the page to show. The reply's
 * HTML is the real hidden page; the decision runs on the server and is not in
 * the reply. `script` is the gate code's location (the page URL for inline).
 */
export interface GateCall {
  url: string
  method: string
  /** The body the gate sent (visitor data), capped; null for a GET. */
  requestBody: string | null
  status: number
  script: string | null
  line: number
  column: number
}

/** A behaviour seen at runtime, tied to the script and line that did it. */
export interface RuntimeFinding {
  script: string
  line: number
  column: number
  kind: LogicKind
  detail: string
  weight: number
}

const GESTURE_EVENT = /^(touch|pointer|mouse)(start|down|move|up|end)$|^wheel$/

/**
 * Turn a runtime trace into findings per script location. Only the site's
 * own code counts: events from ad / analytics scripts are dropped. Weights
 * are high because these are things the code was seen doing, not guesses
 * from its text.
 */
export function analyzeRuntime(trace: RuntimeTrace): RuntimeFinding[] {
  const out: RuntimeFinding[] = []
  const seen = new Set<string>()
  const swipeEffect = !!trace.swipe && (trace.swipe.navigated || trace.swipe.contentChanged)
  const events = trace.events.filter((e) => e.script && !isThirdPartyTracker(e.script))
  // Scripts that both add history entries and listen for "back".
  const pushers = new Set(events.filter((e) => e.action === 'history').map((e) => e.script))
  const add = (e: RuntimeEvent, kind: LogicKind, detail: string, weight: number): void => {
    const key = `${e.script}:${e.line}:${kind}:${detail}`
    if (seen.has(key)) return
    seen.add(key)
    out.push({ script: e.script!, line: e.line, column: e.column, kind, detail, weight })
  }

  for (const e of events) {
    switch (e.action) {
      case 'navigate':
        if (e.phase === 'swipe') add(e, 'swipe', `opened ${e.detail} when the page was swiped`, 4)
        else add(e, 'redirect', `sent the browser to ${e.detail} while the page loaded`, 3)
        break
      case 'history':
        if (e.phase === 'swipe') add(e, 'swipe', `changed the address (${e.detail}) when the page was swiped`, 3)
        else add(e, 'back-button', `added a history entry while loading (${e.detail})`, 1)
        break
      case 'open':
        add(e, 'redirect', `opened a new window: ${e.detail}`, 2)
        break
      case 'write':
        add(e, 'content-swap', 'rewrote the page with document.write', 1)
        break
      case 'listen':
        if (e.detail === 'popstate' && pushers.has(e.script)) {
          add(e, 'back-button', 'catches the back button (pushState + popstate handler)', 3)
        }
        break
      case 'fired':
        if (e.phase === 'swipe' && GESTURE_EVENT.test(e.detail)) {
          add(
            e,
            'swipe',
            swipeEffect
              ? `handled the swipe (${e.detail}) and the page changed`
              : `handled the swipe (${e.detail})`,
            swipeEffect ? 3 : 1
          )
        }
        break
    }
  }
  return out
}

/**
 * Add what a script was seen doing at runtime to what its text showed.
 * `findings` must already be located in the script (line within the script).
 */
export function mergeRuntime(analysis: ScriptAnalysis, findings: LogicFinding[], weight: number): ScriptAnalysis {
  if (analysis.role === 'third-party' || findings.length === 0) return analysis
  const merged = [...analysis.findings]
  const keys = new Set(merged.map((f) => `${f.kind}:${f.detail}:${f.seen ?? ''}`))
  for (const f of findings) {
    const key = `${f.kind}:${f.detail}:runtime`
    if (keys.has(key)) continue
    keys.add(key)
    merged.push({ ...f, seen: 'runtime' })
  }
  const score = analysis.score + weight
  return { role: score >= CLOAKING_SCORE ? 'cloaking' : 'page', score, findings: merged }
}

/** The code at a 1-based line and column, trimmed to a readable length. */
export function snippetAt(code: string, line: number, column: number): string {
  const lines = code.split('\n')
  const text = lines[line - 1] ?? ''
  if (text.length <= 200) return text.trim()
  // Minified code: the text around the column.
  const at = Math.max(0, column - 1)
  return text.slice(Math.max(0, at - 80), at + 120).trim()
}

export interface ScriptAnalysis {
  role: ScriptRole
  /** Sum of the weights of the kinds found; 3 or more makes it cloaking logic. */
  score: number
  findings: LogicFinding[]
}

export type LogicKind =
  | 'meta-app-check'
  | 'click-id'
  | 'referrer-check'
  | 'traffic-flag'
  | 'cloaker'
  | 'bot-check'
  | 'back-button'
  | 'swipe'
  | 'redirect'
  | 'content-swap'
  | 'device-check'
  | 'geo-check'
  | 'obfuscated'
  | 'gate'

interface Rule {
  kind: LogicKind
  detail: string
  pattern: RegExp
  weight: number
  /** The rule counts only when this also matches somewhere in the code. */
  requires?: RegExp
}

const RULES: Rule[] = [
  {
    kind: 'meta-app-check',
    detail: 'checks for a Facebook / Instagram / Messenger in-app browser',
    pattern: /FBAN|FBAV|FB_IAB|FBIOS|FB4A|FBSN|Instagram|MessengerFor|\bfb_iab\b/,
    requires: /userAgent|navigator\.vendor/,
    weight: 4
  },
  {
    kind: 'click-id',
    detail: 'reads an ad click ID (fbclid / gclid / ttclid …)',
    pattern: /\b(fbclid|gclid|ttclid|msclkid|wbraid|gbraid|twclid)\b/,
    weight: 2
  },
  {
    kind: 'referrer-check',
    detail: 'checks which site the visitor came from',
    pattern: /document\.referrer/,
    weight: 1
  },
  {
    kind: 'referrer-check',
    detail: 'checks for a Meta referrer',
    pattern: /(facebook|instagram|fb)\.com/i,
    requires: /document\.referrer/,
    weight: 2
  },
  {
    kind: 'traffic-flag',
    detail: 'reads a per-visitor flag set by the cloaker (offer / safe page, tier, overlay)',
    pattern:
      /__overlayActive|TRAFFIC_PAGE_TYPE|__adTier|\b__?td_[a-z]|traffic[_-]?director|\b(white|black|money|safe|offer)[_-]?page\b|\bis_?(bot|human|moderator|reviewer)\b/i,
    weight: 3
  },
  {
    kind: 'cloaker',
    detail: 'names known cloaking / traffic-distribution software',
    pattern:
      /\b(keitaro|binom|adspect|cloakit|trafficarmor|magicchecker|noipfraud|hideclick|palladium|ipcloak|leadcloak|justcloakit|cloakerly)\b/i,
    weight: 4
  },
  {
    kind: 'bot-check',
    detail: 'detects bots, headless browsers or ad reviewers',
    pattern: /navigator\.webdriver|HeadlessChrome|callPhantom|_phantom|__nightmare|__selenium|domAutomation|facebookexternalhit|Googlebot|AdsBot/,
    weight: 2
  },
  {
    kind: 'back-button',
    detail: 'takes over the back button (history push + popstate)',
    pattern: /['"]popstate['"]|onpopstate/,
    requires: /history\.(pushState|replaceState)/,
    weight: 3
  },
  {
    kind: 'swipe',
    detail: 'handles swipe / touch gestures',
    pattern: /\bswipe|touchstart|touchmove|touchend|pointermove/i,
    weight: 1
  },
  {
    kind: 'redirect',
    detail: 'sends the visitor to another URL',
    pattern: /location\.(replace|assign)\s*\(|\blocation(\.href)?\s*=(?!=)|window\.open\s*\(|http-equiv=["']?refresh/i,
    weight: 1
  },
  {
    kind: 'content-swap',
    detail: 'replaces the page content from script',
    pattern: /document\.write\s*\(|(body|documentElement)\.innerHTML\s*=(?!=)|\.outerHTML\s*=(?!=)|replaceChildren\s*\(/,
    weight: 1
  },
  {
    kind: 'device-check',
    detail: 'checks the device (touch, platform, screen, memory)',
    pattern: /maxTouchPoints|'ontouchstart'\s+in|navigator\.platform|deviceMemory|userAgentData|matchMedia\(\s*['"]\((pointer|hover)/,
    weight: 1
  },
  {
    kind: 'geo-check',
    detail: 'looks up the visitor country, IP address or time zone',
    pattern: /ipapi|ipinfo\.io|ip-api\.com|ipify|geoip|cdn-cgi\/trace|freegeoip|resolvedOptions\(\)\.timeZone/i,
    weight: 2
  },
  {
    kind: 'gate',
    detail: 'asks a server endpoint who the visitor is, then swaps the page for the reply (server-decided cloak)',
    // Sends what it sees to the server (fetch / XHR / beacon) and writes the
    // reply into the page. The decision stays on the server; this is its hand.
    pattern: /fetch\s*\(|XMLHttpRequest|navigator\.sendBeacon/,
    requires: /document\.write|document\.open|(body|documentElement)\.innerHTML\s*=(?!=)|\.outerHTML\s*=(?!=)/,
    weight: 4
  },
  {
    kind: 'obfuscated',
    detail: 'runs hidden (encoded) code',
    pattern: /eval\s*\(\s*(atob|unescape|decodeURIComponent)\s*\(|new\s+Function\s*\(\s*atob|(\\x[0-9a-f]{2}){24}/i,
    weight: 2
  }
]

/** Score at which a script counts as cloaking logic. */
const CLOAKING_SCORE = 3

/**
 * Tokens that identify an ad-network / ad-serving script. Used to avoid
 * misclassifying ad code (which uses generic guard names like __overlayActive
 * and __adTier) as cloaking logic.
 */
const AD_NETWORK = /googletag|pubads|adsbygoogle|googlesyndication|doubleclick|adservice|googleads|gpt\.js|adsense/i

/**
 * Hosts of ad, analytics, tag-manager, consent and tracking scripts. They do
 * not decide what a visitor sees, so a clone skips them.
 */
const THIRD_PARTY_HOSTS = [
  'doubleclick.net',
  '2mdn.net',
  'googlesyndication.com',
  'googletagservices.com',
  'googletagmanager.com',
  'google-analytics.com',
  'analytics.google.com',
  'googleadservices.com',
  'adservice.google.com',
  'imasdk.googleapis.com',
  'fundingchoicesmessages.google.com',
  'pagead2.googlesyndication.com',
  'connect.facebook.net',
  'static.cloudflareinsights.com',
  'clarity.ms',
  'hotjar.com',
  'hotjar.io',
  'analytics.tiktok.com',
  'snap.licdn.com',
  'bat.bing.com',
  'mc.yandex.ru',
  'cdn.segment.com',
  'cdn.mxpnl.com',
  'js-agent.newrelic.com',
  'nr-data.net',
  'browser.sentry-cdn.com',
  'adnxs.com',
  'amazon-adsystem.com',
  'criteo.com',
  'criteo.net',
  'taboola.com',
  'outbrain.com',
  'mgid.com',
  'pubmatic.com',
  'rubiconproject.com',
  'openx.net',
  'adsrvr.org',
  'quantserve.com',
  'scorecardresearch.com',
  'moatads.com',
  'cdn.onesignal.com',
  'cookielaw.org',
  'cookiebot.com'
]

/** An ad / analytics / tracking file a clone does not need. */
export function isThirdPartyTracker(url: string): boolean {
  let host: string
  try {
    host = new URL(url).hostname.toLowerCase()
  } catch {
    return false
  }
  return THIRD_PARTY_HOSTS.some((h) => host === h || host.endsWith('.' + h))
}

/**
 * Classify one script. `url` is the script's address (omit for inline code).
 * Third-party trackers are reported as such without scanning; anything else
 * scoring 3 or more is cloaking logic.
 */
export function analyzeScript(code: string, url?: string): ScriptAnalysis {
  if (url && isThirdPartyTracker(url)) return { role: 'third-party', score: 0, findings: [] }

  const findings: LogicFinding[] = []
  const seen = new Set<string>()
  let score = 0
  for (const rule of RULES) {
    if (rule.requires && !rule.requires.test(code)) continue
    const m = rule.pattern.exec(code)
    if (!m) continue
    // __overlayActive and __adTier are used by ad stacks (googletag/AdSense) as
    // ordinary run guards / price tiers, not by cloakers. Ignore the traffic-flag
    // finding when it comes from one of those and the script is clearly an ad
    // script, so ad code is not misclassified as cloaking.
    if (
      rule.kind === 'traffic-flag' &&
      /^__overlayActive|__adTier$/.test(m[0]) &&
      AD_NETWORK.test(code)
    ) continue
    const key = `${rule.kind}:${rule.detail}`
    if (seen.has(key)) continue
    seen.add(key)
    score += rule.weight
    findings.push({ kind: rule.kind, detail: rule.detail, ...locate(code, m.index) })
  }
  return { role: score >= CLOAKING_SCORE ? 'cloaking' : 'page', score, findings }
}

function locate(code: string, index: number): { line: number; snippet: string } {
  const before = code.slice(0, index)
  const line = before.split('\n').length
  const start = before.lastIndexOf('\n') + 1
  const endAt = code.indexOf('\n', index)
  let snippet = code.slice(start, endAt === -1 ? undefined : endAt).trim()
  if (snippet.length > 200) {
    // Minified code: show the text around the match instead of the whole line.
    const at = index - start
    snippet = code.slice(start + Math.max(0, at - 80), start + at + 120).trim()
  }
  return { line, snippet }
}
