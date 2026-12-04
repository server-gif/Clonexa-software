import { describe, it, expect } from 'vitest'
import { extractSitemapLocs } from '../parser/sitemap-parser'

describe('extractSitemapLocs', () => {
  it('extracts page URLs from a urlset', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://example.com/</loc><priority>1.0</priority></url>
  <url>
    <loc>
      https://example.com/about
    </loc>
  </url>
</urlset>`
    expect(extractSitemapLocs(xml)).toEqual(['https://example.com/', 'https://example.com/about'])
  })

  it('extracts child sitemaps from a sitemap index', () => {
    const xml = `<sitemapindex><sitemap><loc>https://example.com/sitemap-posts.xml</loc></sitemap></sitemapindex>`
    expect(extractSitemapLocs(xml)).toEqual(['https://example.com/sitemap-posts.xml'])
  })

  it('decodes entities and unwraps CDATA', () => {
    const xml = `<urlset>
  <url><loc>https://example.com/search?a=1&amp;b=2</loc></url>
  <url><loc><![CDATA[https://example.com/cdata-page]]></loc></url>
</urlset>`
    expect(extractSitemapLocs(xml)).toEqual([
      'https://example.com/search?a=1&b=2',
      'https://example.com/cdata-page'
    ])
  })

  it('ignores non-http values', () => {
    const xml = `<urlset><url><loc>/relative</loc></url><url><loc>ftp://x/y</loc></url></urlset>`
    expect(extractSitemapLocs(xml)).toEqual([])
  })
})
