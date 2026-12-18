/**
 * Works out a site's cloaking conditions from the outside.
 *
 * Starting from the Meta identity that revealed the hidden page, each test
 * changes one thing (drops fbclid, drops the Facebook referer, uses a normal
 * browser, a desktop, no JavaScript, no proxy, …) and checks whether the
 * hidden page still comes back. What has to stay for the hidden page to
 * appear is a condition. Raw server responses (no browser) and a visit with
 * JavaScript off tell server-side cloaking from client-side.
 *
 * The site's server code (.htaccess, PHP, Worker…) is sent to visitors Fully-Loaded
 * and can be read; this finds what it does, how it is written. Fully-Loaded
 * means with JavaScript on, cookies set, etc.
 */
import { request, ProxyAgent } from 'undici'
import { CloakingManager } from './cloaking'
import { analyzeScript } from './cloak-logic'
import { DEFAULT_USER_AGENT, type DeviceKind, type ProxyConfig, type SocialProfile } from './types'

/** How a test page is fetched: a real browser, or the raw server response. */
export type ProbeChannel = 'browser' | 'http'

export type ConditionKey = 'clickId' | 'utmParams' | 'metaReferer' | 'metaBrowser' | 'mobileDevice' | 'country'

export type ProbeTestId =
  | 'baseline'
  | 'no-click-id'
  | 'no-utm'
  | 'no-referer'
  | 'plain-browser'
  | 'desktop'
  | 'no-javascript'
  | 'http-normal'
  | 'http-baseline'
  | 'http-no-proxy'
  | 'baseline-again'

export interface ProbeTestSpec {
  id: ProbeTestId
  label: string
  /** The condition this test checks, if any (some tests only serve as references). */
  condition: ConditionKey | null
  /** Identity to visit as; null = the crawler's normal identity. */
  profile: SocialProfile | null
  channel: ProbeChannel
  javascript: boolean
  /** False to go around the configured proxy (this computer's own IP). */
  proxy: boolean
}

export interface ProbeFetch {
  html: string | null
  /** Response headers of the page (lower-case names). */
  headers: Record<string, string>
  finalUrl: string
  /** HTTP redirects passed through before finalUrl (browser channel). */
  redirects: string[]
}

export type TestOutcome = 'hidden' | 'safe' | 'error' | 'reference'

export interface ProbeTestResult {
  id: ProbeTestId
  test: string
  outcome: TestOutcome
  /** Shown the hidden page? null when it could not be told. */
  hiddenPage: boolean | null
  similarityToHidden: number | null
  similarityToNormal: number | null
  finalUrl: string | null
}

export type ConditionVerdict = 'required' | 'not needed' | 'unknown' | 'not tested'

export interface ConditionFinding {
  verdict: ConditionVerdict
  detail: string
}

export type CloakingSide = 'server' | 'client' | 'hybrid' | 'unknown'

export interface ConditionsFound {
  host: string
  testedPage: string
  testedAt: string
  startIdentity: { id: string; label: string }
  proxyCountry: string | null
  directCountry: string | null
  /** One line: when the hidden page is shown. */
  rule: string
  conditions: Record<ConditionKey, ConditionFinding>
  cloakingSide: CloakingSide
  sideReasons: string[]
  decisionPoint: string
  serverStack: string[]
  decisionHeaders: Record<string, string>
  tests: ProbeTestResult[]
  /** False when the site stopped showing the hidden page during the tests. */
  reliable: boolean
  notes: string[]
}

/** Ordinary (not in-app) browsers for each device, for the "normal browser" test. */
export const PLAIN_UA: Record<DeviceKind, string> = {
  ios: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  android: 'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  desktop: DEFAULT_USER_AGENT
}

const CLICK_ID = /^(fbclid|gclid|msclkid|ttclid|wbraid|gbraid)$/i
const UTM = /^utm_/i

const CONDITION_LABELS: Record<ConditionKey, string> = {
  clickId: 'click ID (fbclid) present',
  utmParams: 'utm parameters present',
  metaReferer: 'Meta referer',
  metaBrowser: 'Meta in-app browser',
  mobileDevice: 'mobile device',
  country: 'visitor country'
}

// ---------------------------------------------------------------------------
// Gate probe: replay a client-side gate's own request to the server, changing
// one thing at a time, to read the server's rules directly. More exact than
// the page probe, because it asks the decision endpoint itself.
// ---------------------------------------------------------------------------

/** One visitor identity to replay the gate request as. */
export interface GateVisitor {
  /** Referer header and any URL-valued ("referrer") body field. */
  referer: string
  userAgent: string
  /** Mobile sets phone-sized screen/viewport body fields; desktop sets large. */
  mobile: boolean
  /** Keep the click ID (fbclid) in the endpoint's query. */
  clickId: boolean
  /** Go through the configured proxy (false = this computer's own IP). */
  proxy: boolean
}

export interface GateProbeCase {
  id: string
  label: string
  condition: ConditionKey | null
  visitor: GateVisitor
}

export interface GateProbeResult {
  id: string
  label: string
  status: number
  /** The server returned the hidden page (2xx carrying a page / allowed flag). */
  allowed: boolean
}

export interface GateProbeReport {
  endpoint: string
  method: string
  rule: string
  conditions: Partial<Record<ConditionKey, ConditionFinding>>
  tests: GateProbeResult[]
  reliable: boolean
  note: string
}

/** Field names in the gate's JSON body that hold a screen / viewport size. */
export const SCREEN_FIELD = /(screen|viewport|window|inner|outer|avail).*?(width|height)|^(width|height)$|device.?pixel/i
export const REFERER_FIELD = /ref(err?er)?|from|source|landing/i

/**
 * Rewrite the gate's request body for a given visitor: point referrer fields at
 * `v.referer` and set screen/viewport fields to a phone or a desktop. Non-JSON
 * or unrecognised bodies are returned unchanged.
 */
export function gateBodyFor(baselineBody: string | null, v: GateVisitor): string | null {
  if (!baselineBody) return baselineBody
  let data: unknown
  try {
    data = JSON.parse(baselineBody)
  } catch {
    return baselineBody
  }
  const [w, h] = v.mobile ? [390, 844] : [1920, 1080]
  const walk = (obj: unknown): void => {
    if (!obj || typeof obj !== 'object') return
    for (const [k, val] of Object.entries(obj as Record<string, unknown>)) {
      if (typeof val === 'object' && val !== null) { walk(val); continue }
      if (REFERER_FIELD.test(k) && (typeof val === 'string')) {
        ;(obj as Record<string, unknown>)[k] = v.referer
      } else if (SCREEN_FIELD.test(k) && typeof val === 'number') {
        ;(obj as Record<string, unknown>)[k] = /height/i.test(k) ? h : w
      }
    }
  }
  walk(data)
  return JSON.stringify(data)
}

/** The gate URL with the click ID kept or stripped. */
export function gateUrlFor(endpoint: string, keepClickId: boolean): string {
  try {
    const u = new URL(endpoint)
    if (!keepClickId) {
      for (const k of [...u.searchParams.keys()]) {
        if (CLICK_ID.test(k) || UTM.test(k)) u.searchParams.delete(k)
      }
    }
    return u.toString()
  } catch {
    return endpoint
  }
}

/** Did the gate hand back the hidden page? */
export function gateAllowed(status: number, body: string | null): boolean {
  if (status < 200 || status >= 300 || !body) return false
  if (/<!doctype html|<html[\s>]/i.test(body)) return true
  try {
    const json = JSON.stringify(JSON.parse(body))
    return /"allowed"\s*:\s*true/i.test(json) || /<!doctype html|<html[\s>]/i.test(json)
  } catch {
    return false
  }
}

/** The gate requests to make, each changing one thing from the baseline. */
export function planGateProbe(profile: SocialProfile, opts: { proxyActive: boolean }): GateProbeCase[] {
  const metaReferer = profile.referer || 'https://m.facebook.com/'
  const base: GateVisitor = { referer: metaReferer, userAgent: profile.userAgent, mobile: profile.device !== 'desktop', clickId: true, proxy: true }
  const cases: GateProbeCase[] = [
    { id: 'baseline', label: `baseline (full ${profile.label} visitor)`, condition: null, visitor: base },
    { id: 'no-referer', label: 'without the Meta referer', condition: 'metaReferer', visitor: { ...base, referer: '' } },
    { id: 'other-referer', label: 'referer from another site (not Meta)', condition: 'metaReferer', visitor: { ...base, referer: 'https://www.google.com/' } },
    { id: 'plain-browser', label: 'ordinary browser instead of the Meta app', condition: 'metaBrowser', visitor: { ...base, userAgent: PLAIN_UA[profile.device] } },
    { id: 'desktop', label: 'desktop computer instead of a phone', condition: 'mobileDevice', visitor: { ...base, userAgent: PLAIN_UA.desktop, mobile: false } }
  ]
  if (Object.keys(profile.params).some((k) => CLICK_ID.test(k))) {
    cases.push({ id: 'no-click-id', label: 'without the fbclid click ID', condition: 'clickId', visitor: { ...base, clickId: false } })
  }
  if (opts.proxyActive) {
    cases.push({ id: 'no-proxy', label: 'from this computer\'s own IP (no proxy)', condition: 'country', visitor: { ...base, proxy: false } })
  }
  cases.push({ id: 'baseline-again', label: 'baseline again (does the server still allow this IP?)', condition: null, visitor: base })
  return cases
}

/** Turn gate-probe results into conditions and a one-line rule. */
export function interpretGateProbe(
  endpoint: string,
  method: string,
  results: GateProbeResult[],
  cases: GateProbeCase[],
  countries: { proxy: string | null; direct: string | null }
): GateProbeReport {
  const by = (id: string): GateProbeResult | undefined => results.find((r) => r.id === id)
  const baselineOk = by('baseline')?.allowed === true
  const again = by('baseline-again')
  const reliable = baselineOk && again?.allowed !== false
  const conditions: Partial<Record<ConditionKey, ConditionFinding>> = {}
  for (const c of cases) {
    if (!c.condition || c.id === 'baseline' || c.id === 'baseline-again') continue
    const r = by(c.id)
    if (!r) continue
    conditions[c.condition] = !baselineOk
      ? { verdict: 'unknown', detail: `Test "${c.label}" could not be judged (baseline failed).` }
      : r.allowed
        ? { verdict: 'not needed', detail: `Test "${c.label}": the server still returned the hidden page.` }
        : { verdict: 'required', detail: `Test "${c.label}": the server refused (${r.status || 'no reply'}).` }
  }
  if (conditions.country && conditions.country.verdict === 'required') {
    conditions.country.detail = `${countries.proxy ?? 'the proxy country'} is allowed; ${countries.direct ?? 'this computer\'s country'} is refused.`
  }
  const required = (Object.keys(conditions) as ConditionKey[]).filter((k) => conditions[k]?.verdict === 'required')
  const rule = !baselineOk
    ? 'The gate endpoint did not return the hidden page on a fresh request, so its rules could not be read.'
    : required.length > 0
      ? 'Server returns the hidden page when: ' + required.map((k) => k === 'country'
        ? `country ${countries.proxy ?? '(proxy)'}${countries.direct ? ` (not ${countries.direct})` : ''}`
        : CONDITION_LABELS[k]).join(' AND ')
      : 'The server returned the hidden page for every single change tried; a combination, or the IP, decides.'
  return {
    endpoint,
    method,
    rule,
    conditions,
    tests: results,
    reliable,
    note:
      'Read by replaying the gate\'s own request to the server, changing one thing at a time. The server\'s decision ' +
      'code is not downloadable; these are its rules as seen from outside.'
  }
}

/** Send one gate-probe request (replaying the gate's call with one change). */
export async function runGateCase(
  endpoint: string,
  method: string,
  baselineBody: string | null,
  c: GateProbeCase,
  proxy: ProxyConfig | undefined
): Promise<GateProbeResult> {
  const result = (status: number, body: string | null): GateProbeResult =>
    ({ id: c.id, label: c.label, status, allowed: gateAllowed(status, body) })
  const target = gateUrlFor(endpoint, c.visitor.clickId)
  const body = gateBodyFor(baselineBody, c.visitor)
  const headers: Record<string, string> = {
    'user-agent': c.visitor.userAgent,
    accept: 'application/json, text/plain, */*'
  }
  if (c.visitor.referer) headers.referer = c.visitor.referer
  if (body !== null) headers['content-type'] = 'application/json'
  try {
    headers.origin = new URL(endpoint).origin
  } catch { /* leave origin unset */ }

  let agent: ProxyAgent | undefined
  if (c.visitor.proxy && proxy?.host && proxy.protocol !== 'socks5') {
    agent = new ProxyAgent({
      uri: `${proxy.protocol || 'http'}://${proxy.host}:${proxy.port}`,
      token: proxy.username
        ? 'Basic ' + Buffer.from(`${proxy.username}:${proxy.password || ''}`).toString('base64')
        : undefined,
      connectTimeout: 15_000
    })
  }
  try {
    const res = await request(target, {
      method: method === 'GET' ? 'GET' : 'POST',
      headers,
      body: method === 'GET' ? undefined : body ?? undefined,
      dispatcher: agent,
      headersTimeout: 15_000,
      bodyTimeout: 15_000
    })
    const text = await res.body.text()
    return result(res.statusCode, text)
  } catch {
    return result(0, null)
  } finally {
    if (agent) await agent.close().catch(() => {})
  }
}

/** The tests to run for a page revealed by `profile`, in order. */
export function planProbe(
  profile: SocialProfile,
  opts: { proxyActive: boolean; hasBrowser: boolean }
): ProbeTestSpec[] {
  const browser = opts.hasBrowser ? 'browser' : 'http'
  const tests: ProbeTestSpec[] = []
  const add = (
    id: ProbeTestId,
    label: string,
    condition: ConditionKey | null,
    p: SocialProfile | null,
    extra: Partial<ProbeTestSpec> = {}
  ): void => {
    tests.push({ id, label, condition, profile: p, channel: browser, javascript: true, proxy: true, ...extra })
  }
  const withParams = (keep: (k: string) => boolean): SocialProfile => ({
    ...profile,
    params: Object.fromEntries(Object.entries(profile.params).filter(([k]) => keep(k)))
  })

  add('baseline', `baseline (full ${profile.label} visitor)`, null, profile)
  if (Object.keys(profile.params).some((k) => CLICK_ID.test(k))) {
    add('no-click-id', 'without fbclid', 'clickId', withParams((k) => !CLICK_ID.test(k)))
  }
  if (Object.keys(profile.params).some((k) => UTM.test(k))) {
    add('no-utm', 'without utm parameters', 'utmParams', withParams((k) => !UTM.test(k)))
  }
  if (profile.referer) {
    add('no-referer', 'without Meta referer', 'metaReferer', { ...profile, referer: '' })
  }
  if (profile.userAgent !== PLAIN_UA[profile.device]) {
    add('plain-browser', `normal ${profile.device} browser instead of the app`, 'metaBrowser', {
      ...profile,
      userAgent: PLAIN_UA[profile.device]
    })
  }
  if (profile.device !== 'desktop') {
    add('desktop', 'desktop computer instead of a phone', 'mobileDevice', {
      ...profile,
      userAgent: PLAIN_UA.desktop,
      device: 'desktop'
    })
  }
  if (opts.hasBrowser) {
    add('no-javascript', 'JavaScript turned off', null, profile, { javascript: false })
  }
  // Raw server responses (no browser, no JavaScript): differ only if the server decides.
  add('http-normal', 'raw server response, normal visitor', null, null, { channel: 'http' })
  add('http-baseline', 'raw server response, Meta visitor', null, profile, { channel: 'http' })
  if (opts.proxyActive) {
    add('http-no-proxy', 'without proxy (this computer\'s own IP)', 'country', profile, { channel: 'http', proxy: false })
  }
  add('baseline-again', 'baseline again (does the site still accept this IP?)', null, profile)
  return tests
}

/** Whether a page is the hidden one, judged against the two references of its channel. */
export function classify(
  html: string | null,
  normalRef: string | null,
  hiddenRef: string | null
): { outcome: TestOutcome; simHidden: number | null; simNormal: number | null } {
  if (!html || !normalRef || !hiddenRef) return { outcome: 'error', simHidden: null, simNormal: null }
  // The references must differ, or nothing can be told apart.
  if (!CloakingManager.compare(normalRef, hiddenRef).cloaked) return { outcome: 'error', simHidden: null, simNormal: null }
  const toHidden = CloakingManager.compare(hiddenRef, html)
  const toNormal = CloakingManager.compare(normalRef, html)
  const simHidden = toHidden.similarity
  const simNormal = toNormal.similarity
  if (simHidden !== null && simNormal !== null && simHidden !== simNormal) {
    return { outcome: simHidden > simNormal ? 'hidden' : 'safe', simHidden, simNormal }
  }
  // Too little text to measure: go by which page it is not different from.
  if (!toHidden.cloaked && toNormal.cloaked) return { outcome: 'hidden', simHidden, simNormal }
  if (toHidden.cloaked && !toNormal.cloaked) return { outcome: 'safe', simHidden, simNormal }
  return { outcome: 'error', simHidden, simNormal }
}

export interface InterpretInput {
  url: string
  profile: SocialProfile
  /** The normal and hidden pages found by the crawl (rendered). */
  normalHtml: string
  hiddenHtml: string
  normalHeaders: Record<string, string>
  hiddenHeaders: Record<string, string>
  hiddenNavigation: { finalUrl: string; redirects: string[] } | null
  results: Array<{ spec: ProbeTestSpec; fetch: ProbeFetch }>
  proxyCountry: string | null
  directCountry: string | null
}

/** Turn the test results into conditions, a rule, the cloaking side and where it was decided. */
export function interpretProbe(input: InterpretInput): ConditionsFound {
  const { url, profile, results } = input
  const get = (id: ProbeTestId) => results.find((r) => r.spec.id === id)
  const baseline = get('baseline')
  const browserHidden = baseline?.fetch.html ?? input.hiddenHtml
  const httpNormal = get('http-normal')?.fetch.html ?? null
  const httpBaseline = get('http-baseline')?.fetch.html ?? null
  const httpCloaked = !!httpNormal && !!httpBaseline && CloakingManager.compare(httpNormal, httpBaseline).cloaked

  const tests: ProbeTestResult[] = results.map(({ spec, fetch }) => {
    let c: ReturnType<typeof classify>
    if (spec.id === 'http-normal') {
      c = { outcome: 'reference', simHidden: null, simNormal: null }
    } else if (spec.channel === 'http') {
      c = spec.id === 'http-baseline'
        ? { outcome: fetch.html ? (httpCloaked ? 'hidden' : 'safe') : 'error', simHidden: null, simNormal: null }
        : httpCloaked ? classify(fetch.html, httpNormal, httpBaseline) : { outcome: 'error', simHidden: null, simNormal: null }
    } else {
      c = classify(fetch.html, input.normalHtml, spec.id === 'baseline' ? input.hiddenHtml : browserHidden)
    }
    return {
      id: spec.id,
      test: spec.label,
      outcome: c.outcome,
      hiddenPage: c.outcome === 'hidden' ? true : c.outcome === 'safe' ? false : null,
      similarityToHidden: round(c.simHidden),
      similarityToNormal: round(c.simNormal),
      finalUrl: fetch.finalUrl || null
    }
  })
  const outcome = (id: ProbeTestId): TestOutcome | null => tests.find((t) => t.id === id)?.outcome ?? null

  const notes: string[] = []
  const baselineOk = outcome('baseline') === 'hidden'
  const again = outcome('baseline-again')
  const reliable = baselineOk && again !== 'safe'
  if (!baselineOk) {
    notes.push(
      'The hidden page could not be reproduced on a fresh visit, so no condition can be told. ' +
        'The site may show it only once per visitor/IP, at random, or at certain times.'
    )
  } else if (again === 'safe') {
    notes.push(
      'The site stopped showing the hidden page to this IP during the tests (it remembers visitors ' +
        'or blocks repeat visits). Results of the later tests may be wrong.'
    )
  }

  // --- Conditions -----------------------------------------------------------
  const conditions = {} as Record<ConditionKey, ConditionFinding>
  for (const key of Object.keys(CONDITION_LABELS) as ConditionKey[]) {
    conditions[key] = { verdict: 'not tested', detail: 'No test for this identity.' }
  }
  for (const r of results) {
    const key = r.spec.condition
    if (!key) continue
    const o = outcome(r.spec.id)
    conditions[key] = !baselineOk || o === 'error' || o === null
      ? { verdict: 'unknown', detail: `Test "${r.spec.label}" gave no usable answer.` }
      : o === 'hidden'
        ? { verdict: 'not needed', detail: `Test "${r.spec.label}": the hidden page was still shown.` }
        : { verdict: 'required', detail: `Test "${r.spec.label}": the safe page was shown instead.` }
  }
  if (profile.device === 'desktop' && baselineOk) {
    conditions.mobileDevice = { verdict: 'not needed', detail: 'Revealed on a desktop browser.' }
  }
  // The desktop test also drops the in-app browser; if that alone is required,
  // the desktop result says nothing about the device.
  if (conditions.metaBrowser.verdict === 'required' && conditions.mobileDevice.verdict === 'required') {
    conditions.mobileDevice = {
      verdict: 'unknown',
      detail: 'The Meta in-app browser is required, which only exists on phones, so the device alone could not be tested.'
    }
  }
  const proxyTest = results.find((r) => r.spec.id === 'http-no-proxy')
  if (!proxyTest) {
    conditions.country = {
      verdict: 'not tested',
      detail: 'No proxy is set, so only one country was seen. Enable a proxy in Settings to compare countries.'
    }
  } else if (!httpCloaked) {
    conditions.country = {
      verdict: 'unknown',
      detail: 'Tested only on raw server responses, and the server sends the same page to both; the choice is made in the browser.'
    }
  } else if (conditions.country.verdict === 'required') {
    conditions.country = {
      verdict: 'required',
      detail: `${input.proxyCountry ?? 'The proxy country'} gets the hidden page; ${input.directCountry ?? 'this computer\'s country'} gets the safe page.`
    }
  } else if (conditions.country.verdict === 'not needed') {
    conditions.country = {
      verdict: 'not needed',
      detail: `Hidden page shown both through the proxy (${input.proxyCountry ?? '?'}) and directly (${input.directCountry ?? '?'}).`
    }
  }

  const required = (Object.keys(conditions) as ConditionKey[]).filter((k) => conditions[k].verdict === 'required')
  const rule = !baselineOk
    ? 'Not determined: the hidden page could not be reproduced.'
    : required.length > 0
      ? 'Hidden page shown when: ' + required.map((k) => k === 'country'
        ? `country ${input.proxyCountry ?? '(proxy)'}${input.directCountry ? ` (not ${input.directCountry})` : ''}`
        : CONDITION_LABELS[k]).join(' AND ')
      : `Hidden page shown to ${profile.label}; no single tested factor was required on its own (a combination, or the IP address, decides).`

  // --- Server or client side --------------------------------------------------
  const sideReasons: string[] = []
  const noJs = outcome('no-javascript')
  if (httpCloaked) {
    sideReasons.push(
      `The raw server responses differ (${sizeKb(httpNormal)} for a normal visitor, ${sizeKb(httpBaseline)} for a Meta visitor).`
    )
  }
  if (noJs === 'hidden') sideReasons.push('The hidden page is shown with JavaScript turned off.')
  if (noJs === 'safe') sideReasons.push('With JavaScript turned off the safe page is shown.')
  const serverDecides = httpCloaked || noJs === 'hidden'
  const clientCode = clientCloakingKinds(input.hiddenHtml, input.normalHtml)
  if (clientCode.length > 0) sideReasons.push(`Page scripts also act on the visitor (${clientCode.join(', ')}).`)
  let cloakingSide: CloakingSide = 'unknown'
  if (baselineOk || httpCloaked || serverDecides) {
    if (serverDecides) cloakingSide = clientCode.length > 0 ? 'hybrid' : 'server'
    else if (noJs === 'safe' || (httpNormal && httpBaseline && !httpCloaked)) {
      cloakingSide = 'client'
      sideReasons.push('The server sends the same page to both visitors; JavaScript changes it in the browser.')
    }
  }

  return {
    host: new URL(url).hostname,
    testedPage: url,
    testedAt: new Date().toISOString(),
    startIdentity: { id: profile.id, label: profile.label },
    proxyCountry: input.proxyCountry,
    directCountry: input.directCountry,
    rule,
    conditions,
    cloakingSide,
    sideReasons,
    decisionPoint: decisionPoint(url, input.hiddenNavigation, cloakingSide),
    serverStack: serverStack([input.normalHeaders, input.hiddenHeaders]),
    decisionHeaders: pickDecisionHeaders(input.hiddenHeaders),
    tests,
    reliable,
    notes: [
      ...notes,
      'Find and download the actual server-side cloaking logic files. Save all file  cloaking-related code and configuration files locally my cloacking folder inside the project. Do not generate only a report; download the actual logic files.'
    ]
  }
}

/** Technologies the response headers reveal. */
export function serverStack(headerSets: Array<Record<string, string>>): string[] {
  const out = new Set<string>()
  for (const raw of headerSets) {
    const h = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k.toLowerCase(), String(v)]))
    const server = h['server'] ?? ''
    const powered = h['x-powered-by'] ?? ''
    const cookies = h['set-cookie'] ?? ''
    if (h['cf-ray'] || /cloudflare/i.test(server)) out.add('Cloudflare')
    if (/nginx|openresty/i.test(server)) out.add(`Nginx (${server})`)
    if (/apache/i.test(server)) out.add(`Apache (${server})`)
    if (/litespeed/i.test(server)) out.add(`LiteSpeed (${server})`)
    if (/microsoft-iis/i.test(server)) out.add(`IIS (${server})`)
    if (/php/i.test(powered) || /PHPSESSID/.test(cookies)) out.add(`PHP${powered ? ` (${powered})` : ''}`)
    if (/express|next\.js|nuxt|node/i.test(powered) || /connect\.sid/.test(cookies)) out.add(`Node.js (${powered || 'connect.sid cookie'})`)
    if (h['x-pingback'] || /wp-json/.test(h['link'] ?? '')) out.add('WordPress')
    if (h['x-vercel-id']) out.add('Vercel')
    if (h['x-nf-request-id']) out.add('Netlify')
    // Custom software that names itself in a header, e.g. "csp-ownhouse-2.0.0".
    for (const [name, value] of Object.entries(h)) {
      if (!name.startsWith('x-') && name !== 'server') continue
      if (/worker/i.test(name) || /worker/i.test(value)) out.add(`Cloudflare Worker (${name}: ${value})`)
      else if (/^[a-z][\w.-]*-v?\d+\.\d+(\.\d+)?$/i.test(value.trim())) out.add(`Custom software (${name}: ${value.trim()})`)
    }
  }
  return [...out]
}

/** Where the decision shows itself: an HTTP redirect, a tracker domain, JavaScript, or the content itself. */
export function decisionPoint(
  url: string,
  nav: { finalUrl: string; redirects: string[] } | null,
  side: CloakingSide
): string {
  const host = safeHost(url)
  if (nav && nav.redirects.length > 0) {
    const chain = [...nav.redirects, nav.finalUrl]
    const outside = [...new Set(chain.map(safeHost).filter((h) => h && h !== host))]
    if (outside.length > 0) return `HTTP redirect through ${outside.join(', ')} (a tracker / TDS domain): ${chain.join(' → ')}`
    return `HTTP redirect by the site's server: ${chain.map(shortPath).join(' → ')}`
  }
  if (nav && pathOf(nav.finalUrl) !== pathOf(url)) {
    return `JavaScript redirect after the page loaded: ${shortPath(url)} → ${shortPath(nav.finalUrl)}`
  }
  if (side === 'client') return 'Same address; JavaScript changes the content in the browser.'
  if (side === 'server' || side === 'hybrid') return 'Same address; the server sends different HTML.'
  return 'Same address; different content.'
}

function clientCloakingKinds(...htmls: string[]): string[] {
  const kinds = new Set<string>()
  for (const html of htmls) {
    for (const m of html.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)) {
      const a = analyzeScript(m[1])
      if (a.role !== 'cloaking') continue
      for (const f of a.findings) kinds.add(f.kind)
    }
  }
  return [...kinds]
}

function pickDecisionHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) {
    const name = k.toLowerCase()
    if (name.startsWith('x-') || name === 'vary' || name === 'location') out[name] = String(v)
  }
  return out
}

function round(n: number | null): number | null {
  return n === null ? null : Math.round(n * 1000) / 1000
}

function sizeKb(html: string | null): string {
  return `${Math.round(Buffer.byteLength(html ?? '', 'utf-8') / 1024)} KB`
}

function safeHost(u: string): string {
  try {
    return new URL(u).hostname
  } catch {
    return ''
  }
}

function pathOf(u: string): string {
  try {
    return new URL(u).pathname.replace(/\/$/, '') || '/'
  } catch {
    return u
  }
}

function shortPath(u: string): string {
  try {
    const p = new URL(u)
    return p.pathname + (p.search ? p.search.replace(/(fbclid=)[^&]{6}[^&]*/, '$1…') : '')
  } catch {
    return u
  }
}
