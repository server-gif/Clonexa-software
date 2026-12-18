import { describe, it, expect } from 'vitest'
import { createServer } from 'node:net'
import { checkProxy, describeProxyCheck } from '../proxy-check'

/** A local port with nothing listening on it. */
async function closedPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

describe('checkProxy', () => {
  it('rejects an empty host or port without connecting', async () => {
    const r = await checkProxy({ host: '', port: 0, protocol: 'http' })
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/empty/)
  })

  it('says SOCKS5 is not supported', async () => {
    const r = await checkProxy({ host: '127.0.0.1', port: 1080, protocol: 'socks5' })
    expect(r.error).toMatch(/SOCKS5/)
  })

  it('reports a proxy that refuses connections', async () => {
    const r = await checkProxy({ host: '127.0.0.1', port: await closedPort(), protocol: 'http' })
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/refused/)
  })

  it('reports wrong credentials when the proxy answers 407', async () => {
    const server = createServer((socket) => {
      socket.once('data', () => {
        socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n')
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    try {
      const r = await checkProxy({ host: '127.0.0.1', port, username: 'u', password: 'bad', protocol: 'http' })
      expect(r.ok).toBe(false)
      expect(r.error).toMatch(/username or password/)
    } finally {
      server.close()
    }
  })
})

describe('describeProxyCheck', () => {
  const proxy = { host: '45.38.107.97', port: 6014, protocol: 'http' as const }

  it('names the IP and country websites see', () => {
    const line = describeProxyCheck(proxy, { ok: true, ip: '45.38.107.97', country: 'GB', ms: 820, error: null })
    expect(line).toBe('Proxy 45.38.107.97:6014 is working (websites see 45.38.107.97, GB), 820 ms')
  })

  it('says clearly when it is not working', () => {
    const line = describeProxyCheck(proxy, { ok: false, ip: null, country: null, ms: 15000, error: 'The proxy did not answer in time (down or too slow).' })
    expect(line).toContain('NOT working')
  })
})
