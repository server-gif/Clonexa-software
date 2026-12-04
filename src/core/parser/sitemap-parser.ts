/**
 * Extract the <loc> URLs from a sitemap or sitemap index document.
 * Handles CDATA-wrapped values and the XML entities allowed in sitemaps.
 * Only absolute http(s) URLs are returned.
 */
export function extractSitemapLocs(xml: string): string[] {
  const urls: string[] = []
  const locPattern = /<loc>\s*(?:<!\[CDATA\[)?\s*([\s\S]*?)\s*(?:\]\]>)?\s*<\/loc>/gi
  let match: RegExpExecArray | null
  while ((match = locPattern.exec(xml)) !== null) {
    const value = match[1]
      .replace(/&amp;/g, '&')
      .replace(/&apos;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/&gt;/g, '>')
      .replace(/&lt;/g, '<')
      .trim()
    if (/^https?:\/\//i.test(value)) urls.push(value)
  }
  return urls
}
