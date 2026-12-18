/**
 * Website-URL validation shared by the renderer (Home quick start, project
 * form) and the main process (before a crawl starts).
 *
 * Accepts only a real website address: http(s) with a proper domain
 * (`example.com`, `sub.example.co.in`, IDN), `localhost`, or a literal IP.
 * A missing scheme is filled in as https://. Plain text, single words,
 * other schemes (ftp:, mailto:, javascript:) and malformed hosts are refused.
 */

export type UrlCheckReason = 'empty' | 'spaces' | 'protocol' | 'host'

export type UrlCheck =
  | { ok: true; url: string; hostname: string }
  | { ok: false; reason: UrlCheckReason }

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const TLD = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/
const IPV4 = /^(?:\d{1,3})(?:\.\d{1,3}){3}$/

export function checkWebsiteUrl(input: string | null | undefined): UrlCheck {
  const raw = (input ?? '').trim()
  if (!raw || /^https?:\/{0,2}$/i.test(raw)) return { ok: false, reason: 'empty' }
  if (/\s/.test(raw)) return { ok: false, reason: 'spaces' }

  let candidate = raw
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(raw)
  if (scheme) {
    if (!/^https?$/i.test(scheme[1])) return { ok: false, reason: 'protocol' }
  } else if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(raw)) {
    // mailto:, javascript:, data:, ... (but not host:port like localhost:3000)
    return { ok: false, reason: 'protocol' }
  } else {
    candidate = `https://${raw}`
  }

  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    return { ok: false, reason: 'host' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'protocol' }
  }

  const host = parsed.hostname.toLowerCase()
  if (!isWebsiteHost(host, candidate)) return { ok: false, reason: 'host' }
  return { ok: true, url: candidate, hostname: host }
}

function isWebsiteHost(host: string, candidate: string): boolean {
  if (!host) return false
  if (host === 'localhost') return true
  if (host.startsWith('[')) return true // IPv6 literal, already parsed by URL
  if (IPV4.test(host)) {
    // The URL parser turns odd input like "https://123" into "0.0.0.123";
    // only accept an IP the user actually typed in dotted form.
    return host.split('.').every((n) => Number(n) <= 255) && candidate.toLowerCase().includes(host)
  }
  const labels = host.split('.')
  if (labels.length < 2) return false
  if (!labels.every((l) => LABEL.test(l))) return false
  return TLD.test(labels[labels.length - 1])
}
