import { load, type CheerioAPI } from 'cheerio'
import type { DiscoveredUrl, ResourceType } from '../types'
import { parseSrcset } from './srcset-parser'
import { parseJs } from './js-parser'

export function parseHtml(html: string, baseUrl: string): DiscoveredUrl[] {
  const $ = load(html)
  const urls: DiscoveredUrl[] = []
  const base = resolveBaseUrl($, baseUrl)

  // <a href>
  $('a[href]').each((_, el) => {
    const href = $(el).attr('href')
    if (href) push(urls, href, 'html', base, 'href')
  })

  // <link href> (stylesheets, icons, preload)
  $('link[href]').each((_, el) => {
    const href = $(el).attr('href')
    const rel = ($(el).attr('rel') || '').toLowerCase()
    if (!href) return
    if (rel.includes('stylesheet')) push(urls, href, 'css', base, 'href')
    else if (rel.includes('icon') || rel.includes('apple-touch')) push(urls, href, 'image', base, 'href')
    else if (rel === 'preload') {
      const as = ($(el).attr('as') || '').toLowerCase()
      const type = asToType(as)
      push(urls, href, type, base, 'href')
    } else push(urls, href, 'other', base, 'href')
  })

  // <script src>
  $('script[src]').each((_, el) => {
    const src = $(el).attr('src')
    if (src) push(urls, src, 'js', base, 'src')
  })

  // <img src> and <img srcset>
  $('img').each((_, el) => {
    const src = $(el).attr('src')
    if (src) push(urls, src, 'image', base, 'src')
    const srcset = $(el).attr('srcset')
    if (srcset) {
      for (const entry of parseSrcset(srcset)) {
        push(urls, entry, 'image', base, 'srcset')
      }
    }
  })

  // <source srcset> (inside <picture>, and standalone)
  $('source[srcset]').each((_, el) => {
    const srcset = $(el).attr('srcset')
    if (srcset) {
      for (const entry of parseSrcset(srcset)) {
        push(urls, entry, 'image', base, 'srcset')
      }
    }
  })

  // <video>, <audio>, <source>
  $('video[src], audio[src]').each((_, el) => {
    const src = $(el).attr('src')
    if (src) push(urls, src, 'media', base, 'src')
  })
  $('video[poster]').each((_, el) => {
    const poster = $(el).attr('poster')
    if (poster) push(urls, poster, 'image', base, 'poster')
  })
  $('source[src]').each((_, el) => {
    const src = $(el).attr('src')
    if (src) push(urls, src, 'media', base, 'src')
  })

  // <track src> (subtitles/captions for video & audio)
  $('track[src]').each((_, el) => {
    const src = $(el).attr('src')
    if (src) push(urls, src, 'other', base, 'src')
  })

  // Lazy-loaded media. Many sites defer real URLs into data-* attributes and
  // swap them in with JS on scroll/intersection; without these the offline
  // copy loses images that never appear in plain src/srcset.
  const LAZY_URL_ATTRS = [
    'data-src',
    'data-lazy-src',
    'data-original',
    'data-original-src',
    'data-url',
    'data-image',
    'data-hi-res-src',
    'data-fallback-src',
    'data-echo'
  ]
  const LAZY_SRCSET_ATTRS = ['data-srcset', 'data-lazy-srcset', 'data-bgset']
  const LAZY_BG_ATTRS = ['data-bg', 'data-background', 'data-background-image', 'data-poster']
  const lazySelector = [...LAZY_URL_ATTRS, ...LAZY_SRCSET_ATTRS, ...LAZY_BG_ATTRS]
    .map((a) => `[${a}]`)
    .join(', ')
  $(lazySelector).each((_, el) => {
    const $el = $(el)
    for (const attr of LAZY_URL_ATTRS) {
      const v = $el.attr(attr)
      if (v) push(urls, v, 'image', base, attr)
    }
    for (const attr of LAZY_SRCSET_ATTRS) {
      const v = $el.attr(attr)
      if (v) {
        for (const entry of parseSrcset(v)) push(urls, entry, 'image', base, attr)
      }
    }
    for (const attr of LAZY_BG_ATTRS) {
      const v = $el.attr(attr)
      if (!v) continue
      const urlMatch = v.match(/url\(\s*['"]?([^'")\s]+)['"]?\s*\)/i)
      push(urls, urlMatch ? urlMatch[1] : v, 'image', base, attr)
    }
  })

  // <iframe src>
  $('iframe[src]').each((_, el) => {
    const src = $(el).attr('src')
    if (src) push(urls, src, 'html', base, 'src')
  })

  // <object data>
  $('object[data]').each((_, el) => {
    const data = $(el).attr('data')
    if (data) push(urls, data, 'other', base, 'data')
  })

  // <embed src>
  $('embed[src]').each((_, el) => {
    const src = $(el).attr('src')
    if (src) push(urls, src, 'other', base, 'src')
  })

  // <meta content> for og:image, twitter:image
  $('meta[content]').each((_, el) => {
    const property = $(el).attr('property') || $(el).attr('name') || ''
    const content = $(el).attr('content') || ''
    if (/og:image|twitter:image|msapplication-TileImage/i.test(property)) {
      if (content.startsWith('http') || content.startsWith('/')) {
        push(urls, content, 'image', base, 'content')
      }
    }
  })

  // Inline style attributes with url()
  $('[style]').each((_, el) => {
    const style = $(el).attr('style')
    if (style) {
      const matches = style.matchAll(/url\(\s*['"]?([^'")\s]+)['"]?\s*\)/gi)
      for (const m of matches) {
        push(urls, m[1], 'image', base, 'style')
      }
    }
  })

  // <style> blocks
  $('style').each((_, el) => {
    const css = $(el).text()
    if (css) {
      const matches = css.matchAll(/url\(\s*['"]?([^'")\s]+)['"]?\s*\)/gi)
      for (const m of matches) {
        push(urls, m[1], 'image', base, 'style')
      }
    }
  })

  // Inline <script> blocks. Many sites (especially SPAs and "cloaked"
  // pages) embed route configs, API endpoints and data-URLs inside inline scripts
  // rather than <a href>. Scan them the same way we scan external JS files
  // so those pages get discovered too.
  $('script').each((_, el) => {
    const $el = $(el)
    // External scripts are already discovered by the <script src> pass above.
    if ($el.attr('src')) return
    const code = $el.text()
    if (!code || code.length < 8) return
    for (const found of parseJs(code, base)) {
      urls.push(found)
    }
  })

  // Favicon
  if (!urls.some((u) => u.sourceAttribute === 'href' && /favicon/i.test(u.url))) {
    push(urls, '/favicon.ico', 'image', base, 'implicit')
  }

  return urls
}

function resolveBaseUrl($: CheerioAPI, pageUrl: string): string {
  const baseTag = $('base[href]').first().attr('href')
  if (baseTag) {
    try {
      return new URL(baseTag, pageUrl).toString()
    } catch { /* fall through */ }
  }
  return pageUrl
}

function push(
  urls: DiscoveredUrl[],
  rawUrl: string,
  type: ResourceType,
  base: string,
  attr: string
): void {
  const trimmed = rawUrl.trim()
  if (!trimmed) return
  if (trimmed.startsWith('data:') || trimmed.startsWith('javascript:') || trimmed.startsWith('mailto:')) return
  if (trimmed.startsWith('#')) return

  try {
    const resolved = new URL(trimmed, base).toString()
    urls.push({ url: resolved, type, sourceUrl: base, sourceAttribute: attr })
  } catch {
    // skip invalid URLs
  }
}

function asToType(as: string): ResourceType {
  switch (as) {
    case 'style': return 'css'
    case 'script': return 'js'
    case 'image': return 'image'
    case 'font': return 'font'
    case 'video': case 'audio': return 'media'
    default: return 'other'
  }
}
