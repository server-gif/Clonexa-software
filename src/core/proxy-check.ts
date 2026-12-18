import { request, ProxyAgent } from 'undici'
import type { ProxyConfig } from './types'

/** Outcome of sending one request through a proxy. */
export interface ProxyCheckResult {
  ok: boolean
  /** Public IP address websites see through the proxy. */
  ip: string | null
  /** Two-letter country of that IP, e.g. `GB`. */
  country: string | null
  /** Round-trip time of the test request. */
  ms: number
  /** Why it failed, in plain words (null when ok). */
  error: string | null
}

/** Reports the caller's public IP and country; no account or key needed. */
const TRACE_URL = 'https://www.cloudflare.com/cdn-cgi/trace'
const TIMEOUT_MS = 15_000

/**
 * Send one request through `proxy` and report the IP and country websites
 * will see. Used by Settings > Test Proxy and at the start of every crawl.
 */
export async function checkProxy(proxy: ProxyConfig): Promise<ProxyCheckResult> {
  const started = Date.now()
  const fail = (error: string): ProxyCheckResult => ({
    ok: false, ip: null, country: null, ms: Date.now() - started, error
  })

  if (!proxy.host || !(proxy.port > 0)) return fail('Proxy host or port is empty.')
  if (proxy.protocol === 'socks5') return fail('SOCKS5 proxies are not supported; use an HTTP proxy.')

  const token = proxy.username
    ? 'Basic ' + Buffer.from(`${proxy.username}:${proxy.password || ''}`).toString('base64')
    : undefined
  const agent = new ProxyAgent({
    uri: `${proxy.protocol || 'http'}://${proxy.host}:${proxy.port}`,
    token,
    connectTimeout: TIMEOUT_MS
  })
  try {
    return await trace(agent, started)
  } finally {
    await agent.close().catch(() => {})
  }
}

/** The IP and country websites see without any proxy (this computer's own connection). */
export async function checkDirect(): Promise<ProxyCheckResult> {
  return trace(undefined, Date.now())
}

async function trace(dispatcher: ProxyAgent | undefined, started: number): Promise<ProxyCheckResult> {
  const fail = (error: string): ProxyCheckResult => ({
    ok: false, ip: null, country: null, ms: Date.now() - started, error
  })
  try {
    const res = await request(TRACE_URL, {
      dispatcher,
      headersTimeout: TIMEOUT_MS,
      bodyTimeout: TIMEOUT_MS
    })
    const body = await res.body.text()
    if (res.statusCode !== 200) return fail(`The test site answered HTTP ${res.statusCode}.`)
    const ip = body.match(/^ip=(.+)$/m)?.[1]?.trim() ?? null
    const country = body.match(/^loc=([A-Z]{2})$/m)?.[1] ?? null
    return { ok: true, ip, country, ms: Date.now() - started, error: null }
  } catch (err) {
    return fail(describeError(err))
  }
}

/** One-line description of a check, for the crawl log. */
export function describeProxyCheck(proxy: ProxyConfig, result: ProxyCheckResult): string {
  const at = `${proxy.host}:${proxy.port}`
  if (!result.ok) return `Proxy ${at} is NOT working: ${result.error}`
  const where = [result.ip, result.country].filter(Boolean).join(', ')
  return `Proxy ${at} is working${where ? ` (websites see ${where})` : ''}, ${result.ms} ms`
}

/** Exported for tests. */
export function describeError(err: unknown): string {
  const e = err as { message?: string; code?: string; cause?: { code?: string; message?: string } }
  const text = `${e?.message ?? ''} ${e?.code ?? ''} ${e?.cause?.code ?? ''} ${e?.cause?.message ?? ''}`
  // Connection-level failures first: their text carries the proxy's address,
  // and a port such as 54073 must not be mistaken for an HTTP 407.
  if (/ECONNREFUSED/.test(text)) return 'The proxy refused the connection (wrong port, or the proxy is down).'
  if (/ENOTFOUND|EAI_AGAIN/.test(text)) return 'Proxy host not found (check the host name).'
  if (/(?<![\d.:])407(?!\d)/.test(text)) return 'Wrong proxy username or password (407).'
  if (/TIMEOUT|ETIMEDOUT|timed? ?out/i.test(text)) return 'The proxy did not answer in time (down or too slow).'
  if (/ECONNRESET|socket hang up|closed/i.test(text)) return 'The proxy closed the connection.'
  if (/\(40[0-9]\)|\(5\d\d\)/.test(text)) return `The proxy rejected the request: ${e?.message ?? 'unknown error'}`
  return e?.message || 'Unknown error.'
}
