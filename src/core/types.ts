/* ------------------------------------------------------------------ */
/*  Clonexa — Shared  type definitions                                */
/* ------------------------------------------------------------------ */

/**
 * A project is either a plain mirror (`normal`) or a cloaking capture
 * (`cloaking`). Normal projects never run any cloaking logic — a cloaking site
 * is mirrored as its safe page. Cloaking projects enable the full cloaking
 * stack (Meta identities, variants, probe, proxy) and refuse a site that shows
 * no cloaking.
 */
export type ProjectMode = 'normal' | 'cloaking'

export interface CrawlProject {
  id: string
  name: string
  url: string
  outputDir: string
  mode: ProjectMode
  status: ProjectStatus
  config: CrawlConfig
  stats: CrawlStats
  schedule?: ScheduleConfig
  createdAt: string
  updatedAt: string
}

export type ProjectStatus =
  | 'idle'
  | 'crawling'
  | 'paused'
  | 'completed'
  | 'error'
  | 'scheduled'

export interface CrawlConfig {
  maxDepth: number
  maxPages: number
  maxFileSize: number
  concurrency: number
  requestDelay: number
  downloadSpeedLimit: number
  timeout: number
  userAgent: string
  respectRobotsTxt: boolean
  /** Also queue pages listed in sitemap.xml / robots.txt sitemaps (default true). */
  useSitemaps?: boolean
  enableJsRendering: boolean
  jsRenderWaitTime: number
  chromiumPath?: string
  domainRestriction: 'same-host' | 'same-domain' | 'any'
  filters: FilterConfig
  auth?: AuthConfig
  proxy?: ProxyConfig
  retries: number
  retryDelay: number
  /**
   * Cloaking counter-measures. Many sites serve a stripped-down "safe" page to
   * ordinary visitors but reveal the real ("premium") content only when the
   * request appears to come from a social platform — detected via the Referer
   * header, a tracking query parameter (fbclid / gclid / …) or a social
   * crawler User-Agent. When enabled, the crawler fetches each HTML page with
   * that social identity so the premium page is the one that gets cloned.
   */
  cloaking?: CloakingConfig
}

export interface CloakingConfig {
  enabled: boolean
  /**
   * - `auto`:  fetch every HTML page normally, then open it as each Meta
   *            visitor (see `profiles`) until one shows a different page.
   * - `meta`:  always fetch HTML pages as the first Meta visitor.
   * - `normal`: never use the social identity (cloaking off).
   */
  strategy: 'auto' | 'meta' | 'normal'
  /** Referer sent for the social-variant fetch (e.g. Facebook link shim). */
  metaReferer: string
  /** Optional social-crawler User-Agent used for the social variant. */
  metaUserAgent: string
  /** Query parameters that trigger the premium/real page on cloaked sites. */
  metaParams: string[]
  /** Strip meta tracking params from saved URLs so the offline copy uses clean paths. */
  stripMetaParams: boolean
  /**
   * When a page is confirmed cloaked, also keep both versions side by side
   * under `_cloaking/<host>/{normal,alternate}/pages/` with comparison
   * evidence in `_cloaking/<host>/evidence/`. Costs one extra fetch per
   * cloaked page. Defaults to true when omitted.
   */
  saveVariants?: boolean
  /**
   * On the first cloaked page of each site, visit it again changing one thing
   * at a time (no fbclid, no referer, normal browser, desktop, no JavaScript,
   * no proxy) to work out the cloaking conditions and whether the server or
   * the browser decides. Written to `_cloaking/<host>/evidence/conditions-found.json`.
   * About ten extra page loads per site. Defaults to true when omitted.
   */
  probeConditions?: boolean
  /**
   * Meta (Facebook / Instagram / Messenger) visitor identities to test every
   * HTML page with. Each one is compared against the normal page; the first
   * that shows a different page reveals the cloak. Defaults to
   * META_SOCIAL_PROFILES, with the first entry taking `metaUserAgent` and
   * `metaReferer` from this config.
   */
  profiles?: SocialProfile[]
}

/** Device a social profile pretends to be; drives the browser fingerprint. */
export type DeviceKind = 'ios' | 'android' | 'desktop'

/** One social-platform visitor identity (app + device + how it arrives). */
export interface SocialProfile {
  id: string
  label: string
  userAgent: string
  referer: string
  device: DeviceKind
  /**
   * Query parameters added to the page URL. The value `{fbclid}` is replaced
   * with a random Facebook click id generated once per crawl.
   */
  params: Record<string, string>
}

export interface FilterConfig {
  includePatterns: string[]
  excludePatterns: string[]
  includeExtensions: string[]
  excludeExtensions: string[]
  includeMimeTypes: string[]
  excludeMimeTypes: string[]
}

export interface AuthConfig {
  type: 'none' | 'basic' | 'cookie' | 'form-login'
  username?: string
  password?: string
  cookies?: string
  loginUrl?: string
  headers?: Record<string, string>
}

export interface ProxyConfig {
  host: string
  port: number
  username?: string
  password?: string
  protocol: 'http' | 'https' | 'socks5'
}

export interface ScheduleConfig {
  enabled: boolean
  cron: string
  incrementalOnly: boolean
  lastRun?: string
  nextRun?: string
}

export interface CrawlStats {
  totalUrls: number
  downloadedUrls: number
  failedUrls: number
  skippedUrls: number
  totalBytes: number
  filesDownloaded: number
  startTime?: string
  endTime?: string
  duration?: number
  currentUrl?: string
  downloadSpeed?: number
  byType: Record<string, { count: number; bytes: number }>
}

export interface QueueItem {
  url: string
  parentUrl: string | null
  depth: number
  priority: number
  type: ResourceType
  retries: number
}

export type ResourceType =
  | 'html'
  | 'css'
  | 'js'
  | 'image'
  | 'font'
  | 'media'
  | 'other'

export interface DownloadResult {
  url: string
  localPath: string
  statusCode: number
  contentType: string
  size: number
  success: boolean
  error?: string
  headers: Record<string, string>
  /** Conditional request hit (HTTP 304) — the local copy is still current. */
  notModified?: boolean
}

export interface DiscoveredUrl {
  url: string
  type: ResourceType
  sourceUrl: string
  sourceAttribute: string
}

export interface CrawlEvent {
  type: CrawlEventType
  data: unknown
  timestamp: string
}

export type CrawlEventType =
  | 'url-queued'
  | 'download-start'
  | 'download-complete'
  | 'download-error'
  | 'download-progress'
  | 'parse-complete'
  | 'crawl-complete'
  | 'crawl-paused'
  | 'crawl-resumed'
  | 'crawl-error'
  | 'stats-update'
  | 'log'

export interface LogEntry {
  level: 'info' | 'warn' | 'error' | 'debug'
  message: string
  url?: string
  timestamp: string
  details?: unknown
}

export interface AppSettings {
  theme: 'light' | 'dark' | 'system'
  defaultOutputDir: string
  defaultConcurrency: number
  defaultDownloadSpeedLimit: number
  defaultUserAgent: string
  defaultMaxDepth: number
  chromiumPath: string
  chromiumInstalled: boolean
  respectRobotsTxt: boolean
  proxyEnabled: boolean
  proxyHost: string
  proxyPort: number
  proxyUsername: string
  proxyPassword: string
  maxLogEntries: number
  minimizeToTray: boolean
  checkForUpdates: boolean
  autoResumeOnLaunch: boolean
  defaultRequestDelay: number
  /** Work out the cloaking conditions on each site's first cloaked page (cloaking.probeConditions). */
  probeConditions: boolean
}

/* ------------------------------------------------------------------ */
/*  Default values                                                     */
/* ------------------------------------------------------------------ */

// A current desktop-Chrome UA. Many sites serve a 403, an empty page, or a
// bot-only variant to unknown User-Agents (what users perceive as "cloaking");
// identifying as a mainstream browser makes those sites return the real page.
export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

// Facebook's external-hit crawler UA. Cloaking setups serve the *safe* page to
// this UA (it is how Facebook's reviewers/crawlers identify), so it must NOT be
// used to reveal the real page. Kept for reference / explicit opt-in only.
export const FACEBOOK_EXTERNALHIT_UA =
  'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)'

// A real human visitor inside Facebook's in-app browser (iOS). Cloaks show the
// real page to visitors like this: a real mobile browser arriving from Facebook
// with an fbclid. Used for the "social variant" fetch.
export const FACEBOOK_IN_APP_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/470.0.0.40.97;FBBV/620000000;FBDV/iPhone15,2;FBMD/iPhone;FBSN/iOS;FBSV/17.5;FBSS/3;FBLC/en_US;FBOP/5]'

const ANDROID_WEBVIEW =
  'Mozilla/5.0 (Linux; Android 14; SM-S918B Build/UP1A.231005.007; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.135 Mobile Safari/537.36'

/**
 * The in-app browsers of Meta's apps, plus desktop Facebook. A cloak that only
 * reveals its real page to Meta ad traffic will show it to at least one of
 * these. Order matters: the first profile that reveals a cloak on a site is
 * tried first on that site's later pages.
 */
export const META_SOCIAL_PROFILES: SocialProfile[] = [
  {
    id: 'facebook-ios',
    label: 'Facebook app (iPhone)',
    userAgent: FACEBOOK_IN_APP_UA,
    referer: 'https://m.facebook.com/',
    device: 'ios',
    params: { fbclid: '{fbclid}' }
  },
  {
    id: 'facebook-android',
    label: 'Facebook app (Android)',
    userAgent: `${ANDROID_WEBVIEW} [FB_IAB/FB4A;FBAV/490.0.0.52.79;]`,
    referer: 'https://lm.facebook.com/',
    device: 'android',
    params: { fbclid: '{fbclid}' }
  },
  {
    id: 'instagram-ios',
    label: 'Instagram app (iPhone)',
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 350.0.0.25.101 (iPhone15,2; iOS 17_5; en_US; en; scale=3.00; 1179x2556; 640000000)',
    referer: 'https://l.instagram.com/',
    device: 'ios',
    params: { fbclid: '{fbclid}', utm_source: 'ig' }
  },
  {
    id: 'instagram-android',
    label: 'Instagram app (Android)',
    userAgent: `${ANDROID_WEBVIEW} Instagram 350.0.0.42.89 Android (34/14; 480dpi; 1080x2340; samsung; SM-S918B; dm3q; qcom; en_US; 640000000)`,
    referer: 'https://l.instagram.com/',
    device: 'android',
    params: { fbclid: '{fbclid}', utm_source: 'ig' }
  },
  {
    id: 'messenger-ios',
    label: 'Messenger app (iPhone)',
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/MessengerForiOS;FBAV/470.0.0.40.97;FBBV/620000000;FBDV/iPhone15,2;FBMD/iPhone;FBSN/iOS;FBSV/17.5;FBSS/3;FBLC/en_US;FBOP/5]',
    referer: 'https://l.messenger.com/',
    device: 'ios',
    params: { fbclid: '{fbclid}' }
  },
  {
    id: 'facebook-desktop',
    label: 'Facebook (desktop browser)',
    userAgent: DEFAULT_USER_AGENT,
    referer: 'https://www.facebook.com/',
    device: 'desktop',
    params: { fbclid: '{fbclid}', utm_source: 'facebook', utm_medium: 'paid' }
  }
]

export function defaultCrawlConfig(): CrawlConfig {
  return {
    maxDepth: 5,
    maxPages: 0,
    maxFileSize: 100 * 1024 * 1024,
    concurrency: 4,
    requestDelay: 100,
    downloadSpeedLimit: 0,
    timeout: 30_000,
    userAgent: DEFAULT_USER_AGENT,
    respectRobotsTxt: true,
    useSitemaps: true,
    enableJsRendering: true,
    jsRenderWaitTime: 3000,
    domainRestriction: 'same-host',
    filters: {
      includePatterns: [],
      excludePatterns: [],
      includeExtensions: [],
      excludeExtensions: [],
      includeMimeTypes: [],
      excludeMimeTypes: []
    },
    retries: 3,
    retryDelay: 1000,
    cloaking: {
      enabled: true,
      strategy: 'auto',
      metaReferer: 'https://m.facebook.com/',
      metaUserAgent: FACEBOOK_IN_APP_UA,
      // fbclid (Facebook) is the most common cloaking trigger; gclid (Google
      // Ads) and msclkid (Bing) appear on equivalent schemes.
      metaParams: ['fbclid', 'gclid', 'msclkid'],
      stripMetaParams: true,
      saveVariants: true
    }
  }
}

export function defaultStats(): CrawlStats {
  return {
    totalUrls: 0,
    downloadedUrls: 0,
    failedUrls: 0,
    skippedUrls: 0,
    totalBytes: 0,
    filesDownloaded: 0,
    byType: {}
  }
}

export function defaultAppSettings(): AppSettings {
  return {
    theme: 'system',
    defaultOutputDir: '',
    defaultConcurrency: 4,
    defaultDownloadSpeedLimit: 0,
    defaultUserAgent: DEFAULT_USER_AGENT,
    defaultMaxDepth: 5,
    chromiumPath: '',
    chromiumInstalled: false,
    respectRobotsTxt: true,
    proxyEnabled: false,
    proxyHost: '',
    proxyPort: 8080,
    proxyUsername: '',
    proxyPassword: '',
    maxLogEntries: 10_000,
    minimizeToTray: false,
    checkForUpdates: true,
    autoResumeOnLaunch: false,
    defaultRequestDelay: 100,
    probeConditions: true
  }
}
