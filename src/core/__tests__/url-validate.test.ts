import { describe, expect, it } from 'vitest'
import { checkWebsiteUrl } from '../url-validate'

describe('checkWebsiteUrl', () => {
  it.each([
    ['https://example.com', 'https://example.com', 'example.com'],
    ['http://example.com/path?q=1#x', 'http://example.com/path?q=1#x', 'example.com'],
    ['example.com', 'https://example.com', 'example.com'],
    ['  www.example.co.in/about  ', 'https://www.example.co.in/about', 'www.example.co.in'],
    ['HTTPS://Sub.Example.COM', 'HTTPS://Sub.Example.COM', 'sub.example.com'],
    ['https://example.com:8080/', 'https://example.com:8080/', 'example.com'],
    ['localhost:3000', 'https://localhost:3000', 'localhost'],
    ['http://127.0.0.1:8765/', 'http://127.0.0.1:8765/', '127.0.0.1'],
    ['192.168.1.5', 'https://192.168.1.5', '192.168.1.5'],
    ['https://[::1]:8080', 'https://[::1]:8080', '[::1]'],
    ['https://müller.de', 'https://müller.de', 'xn--mller-kva.de'],
    ['https://my-site.xn--p1ai', 'https://my-site.xn--p1ai', 'my-site.xn--p1ai']
  ])('accepts %s', (input, url, hostname) => {
    expect(checkWebsiteUrl(input)).toEqual({ ok: true, url, hostname })
  })

  it.each([
    ['', 'empty'],
    ['   ', 'empty'],
    ['https://', 'empty'],
    ['http://', 'empty'],
    ['hello world', 'spaces'],
    ['https://exa mple.com', 'spaces'],
    ['ftp://example.com', 'protocol'],
    ['file:///C:/x.html', 'protocol'],
    ['mailto:a@example.com', 'protocol'],
    ['javascript:alert(1)', 'protocol'],
    ['abc', 'host'],
    ['hello', 'host'],
    ['https://hello', 'host'],
    ['123', 'host'],
    ['https://.com', 'host'],
    ['https://foo..com', 'host'],
    ['https://-x-.com', 'host'],
    ['https://example.c', 'host'],
    ['https://example.123', 'host'],
    ['https://exa_mple.com', 'host'],
    ['https://999.1.1.1', 'host']
  ])('rejects %s (%s)', (input, reason) => {
    expect(checkWebsiteUrl(input)).toEqual({ ok: false, reason })
  })
})
