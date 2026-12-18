import { randomBytes } from 'node:crypto'
import type { CloakingConfig, CrawlConfig, DeviceKind, SocialProfile } from './types'
import { FACEBOOK_IN_APP_UA, META_SOCIAL_PROFILES } from './types'

/**
 * Minimum relative length difference (after stripping scripts/styles) between
 * the normal and social variants for two fetches to be considered "cloaked".
 */
const CLOAK_SIZE_THRESHOLD = 0.15

/**
 * Two rendered pages whose visible word-set overlap falls below this Jaccard
 * similarity are treated as different pages (cloaked), even when their titles
 * and overall byte sizes happen to match.
 */
const CLOAK_TEXT_SIMILARITY_THRESHOLD = 0.55

/**
 * Pages shorter than this (after stripping scripts/styles) are treated as
 * "empty / placeholder" and trigger a social-variant retry even when the
 * auto-probe decided the site was not cloaked.
 */
const SUSPICIOUSLY_SHORT = 400

/** Measurable facts about one page variant. */
export interface PageFingerprint {
  title: string
  canonical: string
  ogUrl: string
  ogTitle: string
  /** Length of the text left after removing scripts, styles and comments. */
  textLength: number
  links: number
  images: number
  headings: number
}

export interface CloakSignal {
  kind: 'text-length' | 'title' | 'canonical' | 'og:url' | 'og:title' | 'text-similarity' | 'structure'
  detail: string
}

export interface CloakComparison {
  cloaked: boolean
  /** Every signal that fired; empty when the variants look like the same page. */
  signals: CloakSignal[]
  /** Visible-word Jaccard similarity, or null when either page is too short to measure. */
  similarity: number | null
  normal: PageFingerprint
  alternate: PageFingerprint
}

/**
 * A trace of cloaking software in a response, found even when the hidden page
 * itself could not be revealed. `strong` markers prove cloaking on their own;
 * `weak` ones only together.
 */
export interface CloakMarker {
  kind: 'cloak-header' | 'proxy-detected' | 'geo-vary' | 'referer-vary' | 'cloak-script'
  strength: 'strong' | 'weak'
  detail: string
}

/** Words cloaking/TDS software puts in its own response headers. */
const CLOAK_HEADER_WORDS = /cloak|white[-_ ]?page|safe[-_ ]?page|money[-_ ]?page|black[-_ ]?page|offer[-_ ]?page/i

/**
 * A cloaker's own decision header saying it spotted a VPN / proxy / data-centre
 * IP and served the "white" (safe) page, e.g. `x-td-reason: ownhouse_white_vpn_proxy`.
 */
const PROXY_DETECTED = /(vpn|proxy|datacenter|data[-_]?center|hosting)/i
const SAFE_DECISION = /(white|safe|block|deny|denied|bot|fallback)/i

/** Headers whose values are long policy/URL lists that could match by accident. */
const IGNORED_HEADERS = new Set(['content-security-policy', 'content-security-policy-report-only', 'report-to', 'nel', 'link'])

/** Request headers CDNs use to tell a page which country the visitor is in. */
const GEO_VARY = /cf-ipcountry|cloudfront-viewer-country|x-vercel-ip-country|x-appengine-country|x-country|x-geo/i

/** Known cloaking services and traffic-distribution systems (TDS). */
const CLOAK_SCRIPT = /\b(keitaro|binom|adspect|trafficarmor|cloakit|hideclick|magicchecker|palladium|noipfraud|trafficshield|cloakerly|ad-?cloak)\b/i

/** The request identities used for the variants, written to conditions.json. */
export interface VariantConditions {
  strategy: CloakingConfig['strategy']
  normal: { userAgent: string; referer: null; params: null }
  /** Every Meta identity each page is checked with, in the order tried. */
  alternates: Array<{
    id: string
    label: string
    device: DeviceKind
    userAgent: string
    referer: string
    params: Record<string, string>
  }>
  /** Per-origin identity that revealed the cloak. */
  revealingProfiles: Record<string, string>
}

export class CloakingManager {
  private config: CloakingConfig
  /** origin -> id of the profile that revealed a cloak there (tried first next time). */
  private winner = new Map<string, string>()
  private readonly profileList: SocialProfile[]
  /** Every query parameter a meta fetch may add; stripped from saved URLs. */
  private readonly trackingParams: string[]
  /** Reusable fbclid-like token generated once per crawl. */
  private readonly fbclid: string

  constructor(config: CrawlConfig) {
    this.config = config.cloaking ?? {
      enabled: true,
      strategy: 'auto',
      metaReferer: 'https://m.facebook.com/',
      metaUserAgent: FACEBOOK_IN_APP_UA,
      metaParams: ['fbclid', 'gclid', 'msclkid'],
      stripMetaParams: true
    }
    this.profileList = resolveProfiles(this.config)
    this.trackingParams = [
      ...new Set([
        ...this.config.metaParams,
        ...this.profileList.flatMap((p) => Object.keys(p.params))
      ])
    ]
    // Facebook fbclid values are ~28–36 char base64url strings. A random
    // token of the same shape is accepted by virtually all cloaking setups
    // (the param is only used as a trigger, not cryptographically verified).
    this.fbclid = 'IwAR' + randomBytes(24).toString('base64url')
  }

  get isActive(): boolean {
    return this.config.enabled && this.config.strategy !== 'normal'
  }

  get strategy(): CloakingConfig['strategy'] {
    return this.config.strategy
  }

  /** All Meta identities, in configured order. */
  get profiles(): SocialProfile[] {
    return this.profileList
  }

  /**
   * Profiles to try for a URL: the one that already revealed a cloak on this
   * origin goes first, so cloaked sites usually need only one extra fetch.
   */
  profilesFor(url: string): SocialProfile[] {
    const id = this.winner.get(originOf(url))
    if (!id) return this.profileList
    const first = this.profileList.find((p) => p.id === id)
    return first ? [first, ...this.profileList.filter((p) => p !== first)] : this.profileList
  }

  /** The identity to fetch a URL with when the site is known to be cloaked. */
  profileFor(url: string): SocialProfile {
    return this.profilesFor(url)[0]
  }

  /** Remember which identity revealed a cloak on this URL's origin. */
  recordWinner(url: string, profileId: string): void {
    const origin = originOf(url)
    if (origin) this.winner.set(origin, profileId)
  }

  /**
   * Add the profile's trigger parameters (fbclid, utm_source, …) to a URL so
   * server-side cloaking logic reveals the real page. Parameters already on
   * the URL are kept.
   */
  buildMetaUrl(url: string, profile: SocialProfile = this.profileFor(url)): string {
    try {
      const parsed = new URL(url)
      for (const [name, value] of Object.entries(profile.params)) {
        if (!parsed.searchParams.has(name)) {
          parsed.searchParams.set(name, value === '{fbclid}' ? this.fbclid : value)
        }
      }
      return parsed.toString()
    } catch {
      return url
    }
  }

  /**
   * Remove tracking parameters (fbclid, gclid, utm_source, …) from a URL so
   * the offline copy stores clean, canonical paths. Other query parameters
   * are kept untouched.
   */
  stripMetaParams(url: string): string {
    if (!this.config.stripMetaParams) return url
    try {
      const parsed = new URL(url)
      let changed = false
      for (const param of this.trackingParams) {
        if (parsed.searchParams.has(param)) {
          parsed.searchParams.delete(param)
          changed = true
        }
      }
      return changed ? parsed.toString() : url
    } catch {
      return url
    }
  }

  /** HTTP headers that make the request look like it came from the profile's app. */
  getMetaHeaders(profile: SocialProfile = this.profileList[0]): Record<string, string> {
    return { Referer: profile.referer, 'User-Agent': profile.userAgent }
  }

  /** Whether cloaked pages should also be stored as separate normal/alternate variants. */
  get saveVariants(): boolean {
    return this.isActive && this.config.saveVariants !== false
  }

  /** Describe the normal and social request identities (for evidence files). */
  describeConditions(normalUserAgent: string): VariantConditions {
    return {
      strategy: this.config.strategy,
      normal: { userAgent: normalUserAgent, referer: null, params: null },
      alternates: this.profileList.map((p) => ({
        id: p.id,
        label: p.label,
        device: p.device,
        userAgent: p.userAgent,
        referer: p.referer,
        params: Object.fromEntries(
          Object.entries(p.params).map(([k, v]) => [k, v === '{fbclid}' ? this.fbclid : v])
        )
      })),
      revealingProfiles: Object.fromEntries(this.winner)
    }
  }

  /** User-Agent of the primary Meta identity. */
  get metaUserAgent(): string {
    return this.profileList[0].userAgent
  }

  /**
   * Whether a URL should be fetched straight away as a Meta visitor. Only the
   * `meta` strategy does this; `auto` fetches normally and then checks every
   * Meta identity per page.
   */
  shouldUseMeta(_url: string): boolean {
    return this.isActive && this.config.strategy === 'meta'
  }

  /**
   * Find traces of cloaking software in a page's response headers and
   * scripts. This catches cloaks that decide by something Clonexa cannot
   * imitate (visitor country, IP reputation), so their real page never shows.
   */
  static findMarkers(headers: Record<string, string>, html: string): CloakMarker[] {
    const markers: CloakMarker[] = []
    for (const [rawName, rawValue] of Object.entries(headers)) {
      const name = rawName.toLowerCase()
      const value = String(rawValue)
      if (IGNORED_HEADERS.has(name)) continue
      if (name.startsWith('x-') && PROXY_DETECTED.test(value) && SAFE_DECISION.test(value)) {
        markers.push({ kind: 'proxy-detected', strength: 'strong', detail: `${name}: ${value.slice(0, 120)}` })
      } else if (CLOAK_HEADER_WORDS.test(name) || CLOAK_HEADER_WORDS.test(value)) {
        markers.push({ kind: 'cloak-header', strength: 'strong', detail: `${name}: ${value.slice(0, 120)}` })
      }
    }

    const vary = headers['vary'] ?? headers['Vary'] ?? ''
    const geo = vary.match(GEO_VARY)
    if (geo) {
      markers.push({ kind: 'geo-vary', strength: 'weak', detail: `page varies by visitor country (Vary: ${geo[0]})` })
    }
    if (/\breferer\b/i.test(vary)) {
      markers.push({ kind: 'referer-vary', strength: 'weak', detail: 'page varies by where the visitor came from (Vary: Referer)' })
    }

    // Script tags only, so the words in ordinary page text do not count.
    for (const tag of html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) || []) {
      const m = tag.match(CLOAK_SCRIPT)
      if (m) {
        markers.push({ kind: 'cloak-script', strength: 'strong', detail: `script references ${m[1]}` })
        break
      }
    }
    return markers
  }

  /** Whether markers prove cloaking: one strong marker, or two weak ones. */
  static markersConfirmCloaking(markers: CloakMarker[]): boolean {
    return markers.some((m) => m.strength === 'strong') || markers.filter((m) => m.strength === 'weak').length >= 2
  }

  /**
   * A page that looks like a cloaking placeholder (near-empty body, or a
   * "checking your browser" interstitial) is suspicious enough to retry with
   * the social identity even if the initial probe said "not cloaked".
   */
  isSuspiciousPlaceholder(html: string): boolean {
    const text = stripScriptsAndStyles(html).replace(/\s+/g, ' ').trim()
    if (text.length < SUSPICIOUSLY_SHORT) return true
    if (/checking your browser|just a moment|cf-chl|attention required|access denied/i.test(text)) {
      return true
    }
    return false
  }

  /**
   * Compare a normal fetch and a social-variant fetch. Returns true when they
   * look like two different pages — i.e. the site is actively cloaking.
   */
  static isCloaked(normalHtml: string, metaHtml: string): boolean {
    return CloakingManager.compare(normalHtml, metaHtml).cloaked
  }

  /**
   * Compare a normal fetch and a social-variant fetch and report every signal
   * that differs. The pages count as cloaked when any one signal fires:
   *  - stripped-text length differs by more than CLOAK_SIZE_THRESHOLD
   *  - <title> differs
   *  - canonical / og:url / og:title differ
   *  - visible word-set Jaccard similarity is below CLOAK_TEXT_SIMILARITY_THRESHOLD
   *  - structural footprint (anchor / image / heading counts) differs sharply
   */
  static compare(normalHtml: string, metaHtml: string): CloakComparison {
    const normal = fingerprint(normalHtml)
    const alternate = fingerprint(metaHtml)
    const signals: CloakSignal[] = []
    let similarity: number | null = null

    if (normal.textLength === 0 || alternate.textLength === 0) {
      return { cloaked: false, signals, similarity, normal, alternate }
    }

    const maxLen = Math.max(normal.textLength, alternate.textLength)
    const diff = Math.abs(normal.textLength - alternate.textLength) / maxLen
    if (diff > CLOAK_SIZE_THRESHOLD) {
      signals.push({ kind: 'text-length', detail: `text length differs by ${Math.round(diff * 100)}%` })
    }

    const pairs: Array<[CloakSignal['kind'], string, string]> = [
      ['title', normal.title, alternate.title],
      // Different canonical/og:url hints the server returned distinct pages.
      ['canonical', normal.canonical, alternate.canonical],
      ['og:url', normal.ogUrl, alternate.ogUrl],
      ['og:title', normal.ogTitle, alternate.ogTitle]
    ]
    for (const [kind, a, b] of pairs) {
      if (a && b && a !== b) signals.push({ kind, detail: `"${a}" vs "${b}"` })
    }

    // Visible-text similarity: a decoy "safe" page and the real premium page
    // usually share very little actual prose. Jaccard over word sets catches
    // this even when lengths and titles are close.
    const wordsA = tokenize(visibleText(normalHtml))
    const wordsB = tokenize(visibleText(metaHtml))
    if (wordsA.size > 8 && wordsB.size > 8) {
      similarity = Math.round(jaccard(wordsA, wordsB) * 1000) / 1000
      if (similarity < CLOAK_TEXT_SIMILARITY_THRESHOLD) {
        signals.push({ kind: 'text-similarity', detail: `visible-word similarity ${similarity}` })
      }
    }

    // Structural footprint: wildly different link/image/heading counts imply
    // two distinct pages rather than the same page with minor variations.
    if (structuralFootprintDiffers(normal, alternate)) {
      signals.push({
        kind: 'structure',
        detail:
          `links ${normal.links}/${alternate.links}, images ${normal.images}/${alternate.images}, ` +
          `headings ${normal.headings}/${alternate.headings}`
      })
    }

    return { cloaked: signals.length > 0, signals, similarity, normal, alternate }
  }

  /**
   * Whether the fetched HTML carries client-side cloaking fingerprints — JS
   * that branches on the referrer, a social tracking param, or the crawler
   * User-Agent. Pages that match are re-fetched with the social identity even
   * when the entry-page probe reported the site as not cloaked, so inner-page
   * cloaks are not missed.
   */
  hasCloakingSignals(html: string): boolean {
    // Only inline scripts are inspected, and only for checks that branch on a
    // social origin. Generic `navigator.userAgent` / `utm_*` usage is everywhere
    // (lazy-loaders, analytics, WordPress plugins) and caused false positives.
    const scripts = html.match(/<script\b(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/gi)
    if (!scripts) return false
    const code = scripts.join('\n')
    return (
      /document\.referrer[\s\S]{0,200}?(facebook|fb\.com|instagram|t\.co\b|tiktok)/i.test(code) ||
      /(facebook|instagram|tiktok)[\s\S]{0,200}?document\.referrer/i.test(code) ||
      /facebookexternalhit|[?&"']fbclid\b/i.test(code)
    )
  }
}

/**
 * Profiles from config, or the Meta defaults. Without explicit profiles the
 * first default takes the configured metaUserAgent / metaReferer, so older
 * configs keep their primary identity.
 */
function resolveProfiles(config: CloakingConfig): SocialProfile[] {
  if (config.profiles && config.profiles.length > 0) return config.profiles
  const [first, ...rest] = META_SOCIAL_PROFILES
  return [
    {
      ...first,
      userAgent: config.metaUserAgent || first.userAgent,
      referer: config.metaReferer || first.referer
    },
    ...rest
  ]
}

function originOf(url: string): string {
  try {
    return new URL(url).origin
  } catch {
    return ''
  }
}

function stripScriptsAndStyles(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
}

function extractTitle(html: string): string {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  return m ? m[1].trim() : ''
}

function extractMeta(html: string, rel: string): string {
  const re = new RegExp(`<link[^>]+rel=["']${rel}["'][^>]+href=["']([^"']+)["']`, 'i')
  const m = html.match(re)
  return m ? m[1].trim() : ''
}

/** Extract an OpenGraph <meta property="og:..." content="..."> value. */
function extractOpenGraph(html: string, property: string): string {
  const re = new RegExp(
    `<meta[^>]+property=["']${property}["'][^>]+content=["']([^"']+)["']`,
    'i'
  )
  let m = html.match(re)
  if (m) return m[1].trim()
  // Some sites use name= instead of property=.
  const re2 = new RegExp(
    `<meta[^>]+name=["']${property}["'][^>]+content=["']([^"']+)["']`,
    'i'
  )
  m = html.match(re2)
  return m ? m[1].trim() : ''
}

/** Rough visible text: drop tags, scripts, styles, and collapse whitespace. */
function visibleText(html: string): string {
  return stripScriptsAndStyles(html)
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Split text into lowercase word tokens (letters/digits only). */
function tokenize(text: string): Set<string> {
  const tokens = new Set<string>()
  for (const w of text.toLowerCase().match(/[a-z0-9]+/g) || []) {
    if (w.length > 1) tokens.add(w)
  }
  return tokens
}

/** Jaccard similarity between two word sets (0 = disjoint, 1 = identical). */
function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let inter = 0
  for (const w of a) if (b.has(w)) inter++
  const union = a.size + b.size - inter
  return union === 0 ? 0 : inter / union
}

/** Measurable facts about one page variant, used for comparison and evidence. */
function fingerprint(html: string): PageFingerprint {
  const count = (re: RegExp): number => (html.match(re) || []).length
  return {
    title: extractTitle(html),
    canonical: extractMeta(html, 'canonical'),
    ogUrl: extractOpenGraph(html, 'og:url'),
    ogTitle: extractOpenGraph(html, 'og:title'),
    textLength: stripScriptsAndStyles(html).replace(/\s+/g, ' ').trim().length,
    links: count(/<a\s/gi),
    images: count(/<img\s/gi),
    headings: count(/<h[1-6]\s/gi)
  }
}

/**
 * Returns true when the two pages have sharply different structural footprints
 * (anchor / image / heading counts), which is a strong signal that the server
 * returned two distinct pages rather than the same page with minor drift.
 */
function structuralFootprintDiffers(sa: PageFingerprint, sb: PageFingerprint): boolean {
  // Ignore tiny pages where a single element swings the ratio wildly.
  const maxCount = Math.max(sa.links, sb.links, sa.images, sb.images, sa.headings, sb.headings)
  if (maxCount <= 4) return false

  const rel = (x: number, y: number): number => Math.abs(x - y) / Math.max(x, y, 1)
  // At least one dimension differs by more than 60% relative to the larger.
  return (
    rel(sa.links, sb.links) > 0.6 ||
    rel(sa.images, sb.images) > 0.6 ||
    rel(sa.headings, sb.headings) > 0.6
  )
}
