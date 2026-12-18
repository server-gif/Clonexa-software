import { describe, it, expect } from 'vitest'
import { META_SOCIAL_PROFILES } from '../types'
import {
  planProbe,
  interpretProbe,
  serverStack,
  decisionPoint,
  gateBodyFor,
  gateUrlFor,
  gateAllowed,
  planGateProbe,
  interpretGateProbe,
  type GateProbeResult,
  type ProbeFetch,
  type ProbeTestId,
  type ProbeTestSpec
} from '../cloak-probe'

const SAFE = `<html><head><title>Healthy recipes</title></head><body>
<h1>Healthy recipes</h1><p>${'Fresh salad with olive oil lemon and herbs for summer lunch. '.repeat(10)}</p></body></html>`

const HIDDEN = `<html><head><title>Limited offer</title></head><body>
<h1>Limited offer</h1><p>${'Order today and get the special discount bundle shipped free worldwide. '.repeat(10)}</p></body></html>`

const fbIos = META_SOCIAL_PROFILES.find((p) => p.id === 'facebook-ios')!

function page(html: string | null): ProbeFetch {
  return { html, headers: {}, finalUrl: 'https://site.com/', redirects: [] }
}

/** Results where each test returns the page `answer(id)` says. */
function run(specs: ProbeTestSpec[], answer: (id: ProbeTestId) => string | null) {
  return specs.map((spec) => ({ spec, fetch: page(answer(spec.id)) }))
}

describe('planProbe', () => {
  it('changes one thing per test, and checks no-proxy only when a proxy is set', () => {
    const ids = planProbe(fbIos, { proxyActive: true, hasBrowser: true }).map((t) => t.id)
    expect(ids).toEqual([
      'baseline', 'no-click-id', 'no-referer', 'plain-browser', 'desktop',
      'no-javascript', 'http-normal', 'http-baseline', 'http-no-proxy', 'baseline-again'
    ])
    const noProxy = planProbe(fbIos, { proxyActive: false, hasBrowser: true }).map((t) => t.id)
    expect(noProxy).not.toContain('http-no-proxy')

    const noClick = planProbe(fbIos, { proxyActive: false, hasBrowser: true }).find((t) => t.id === 'no-click-id')!
    expect(noClick.profile!.params).toEqual({})
    expect(noClick.profile!.referer).toBe(fbIos.referer)
  })

  it('tests utm parameters for identities that send them', () => {
    const ig = META_SOCIAL_PROFILES.find((p) => p.id === 'instagram-ios')!
    const noUtm = planProbe(ig, { proxyActive: false, hasBrowser: true }).find((t) => t.id === 'no-utm')!
    expect(noUtm.profile!.params).toEqual({ fbclid: '{fbclid}' })
  })
})

describe('interpretProbe', () => {
  const base = {
    url: 'https://site.com/',
    profile: fbIos,
    normalHtml: SAFE,
    hiddenHtml: HIDDEN,
    normalHeaders: { 'cf-ray': 'x', server: 'cloudflare' },
    hiddenHeaders: { 'x-td-reason': 'direct_offer', 'x-td-engine': 'csp-ownhouse-2.0.0', 'cf-ray': 'y' },
    hiddenNavigation: { finalUrl: 'https://site.com/r-1.html?_t=a', redirects: ['https://site.com/?fbclid=IwAR123'] },
    proxyCountry: 'GB',
    directCountry: 'IN'
  }

  it('finds a server-side cloak that needs fbclid and the proxy country', () => {
    const specs = planProbe(fbIos, { proxyActive: true, hasBrowser: true })
    const report = interpretProbe({
      ...base,
      results: run(specs, (id) =>
        id === 'no-click-id' || id === 'http-normal' || id === 'http-no-proxy' ? SAFE : HIDDEN
      )
    })
    expect(report.conditions.clickId.verdict).toBe('required')
    expect(report.conditions.metaReferer.verdict).toBe('not needed')
    expect(report.conditions.metaBrowser.verdict).toBe('not needed')
    expect(report.conditions.mobileDevice.verdict).toBe('not needed')
    expect(report.conditions.country.verdict).toBe('required')
    expect(report.conditions.country.detail).toContain('GB')
    expect(report.rule).toBe('Hidden page shown when: click ID (fbclid) present AND country GB (not IN)')
    expect(report.cloakingSide).toBe('server')
    expect(report.decisionPoint).toBe("HTTP redirect by the site's server: /?fbclid=… → /r-1.html?_t=a")
    expect(report.serverStack).toContain('Cloudflare')
    expect(report.serverStack).toContain('Custom software (x-td-engine: csp-ownhouse-2.0.0)')
    expect(report.decisionHeaders['x-td-reason']).toBe('direct_offer')
    expect(report.reliable).toBe(true)
  })

  it('finds a client-side cloak: same server HTML, JavaScript checks the in-app browser', () => {
    const specs = planProbe(fbIos, { proxyActive: false, hasBrowser: true })
    const hiddenWithScript = HIDDEN.replace(
      '</body>',
      '<script>if(/FBAN|FBAV/.test(navigator.userAgent)){document.body.innerHTML=offer}</script></body>'
    )
    const report = interpretProbe({
      ...base,
      hiddenHtml: hiddenWithScript,
      hiddenNavigation: null,
      proxyCountry: null,
      directCountry: 'IN',
      results: run(specs, (id) =>
        ['plain-browser', 'desktop', 'no-javascript'].includes(id) || id.startsWith('http-') ? SAFE : hiddenWithScript
      )
    })
    expect(report.cloakingSide).toBe('client')
    expect(report.conditions.metaBrowser.verdict).toBe('required')
    // Desktop also drops the app, so the device on its own is unknown.
    expect(report.conditions.mobileDevice.verdict).toBe('unknown')
    expect(report.conditions.country.verdict).toBe('not tested')
    expect(report.rule).toBe('Hidden page shown when: Meta in-app browser')
    expect(report.decisionPoint).toBe('Same address; JavaScript changes the content in the browser.')
  })

  it('warns when the site stops showing the hidden page during the tests', () => {
    const specs = planProbe(fbIos, { proxyActive: false, hasBrowser: true })
    const report = interpretProbe({
      ...base,
      results: run(specs, (id) => (id === 'baseline' ? HIDDEN : SAFE))
    })
    expect(report.reliable).toBe(false)
    expect(report.notes[0]).toContain('stopped showing the hidden page')
  })

  it('says so when the hidden page cannot be reproduced at all', () => {
    const specs = planProbe(fbIos, { proxyActive: false, hasBrowser: true })
    const report = interpretProbe({ ...base, results: run(specs, () => SAFE) })
    expect(report.reliable).toBe(false)
    expect(report.rule).toContain('could not be reproduced')
    expect(report.conditions.clickId.verdict).toBe('unknown')
  })
})

describe('serverStack and decisionPoint', () => {
  it('names the technologies the headers show', () => {
    expect(serverStack([{ server: 'nginx/1.24.0', 'x-powered-by': 'PHP/8.2.1' }])).toEqual([
      'Nginx (nginx/1.24.0)',
      'PHP (PHP/8.2.1)'
    ])
    expect(serverStack([{ server: 'Apache', 'set-cookie': 'connect.sid=abc' }])).toEqual([
      'Apache (Apache)',
      'Node.js (connect.sid cookie)'
    ])
  })

  it('spots a redirect through a tracker domain and a JavaScript redirect', () => {
    expect(
      decisionPoint('https://site.com/', { finalUrl: 'https://offer.com/lp', redirects: ['https://site.com/', 'https://trk.example/click'] }, 'server')
    ).toContain('trk.example, offer.com')
    expect(decisionPoint('https://site.com/', { finalUrl: 'https://site.com/go', redirects: [] }, 'client')).toBe(
      'JavaScript redirect after the page loaded: / → /go'
    )
  })
})

describe('gate probe', () => {
  const fb = META_SOCIAL_PROFILES.find((p) => p.id === 'facebook-ios')!
  const body = '{"landingReferrer":"https://m.facebook.com/","screenWidth":390,"screenHeight":844,"viewportWidth":390,"viewportHeight":844}'

  it('rewrites referrer and screen fields for a visitor, leaving other fields', () => {
    const desktop = gateBodyFor(body, { referer: '', userAgent: 'x', mobile: false, clickId: true, proxy: true })
    const d = JSON.parse(desktop!)
    expect(d.landingReferrer).toBe('')
    expect([d.screenWidth, d.screenHeight]).toEqual([1920, 1080])
    expect([d.viewportWidth, d.viewportHeight]).toEqual([1920, 1080])
    const mobile = JSON.parse(gateBodyFor(body, { referer: 'https://m.facebook.com/', userAgent: 'x', mobile: true, clickId: true, proxy: true })!)
    expect([mobile.screenWidth, mobile.screenHeight]).toEqual([390, 844])
    // Non-JSON bodies are left untouched.
    expect(gateBodyFor('a=1&b=2', { referer: '', userAgent: 'x', mobile: true, clickId: true, proxy: true })).toBe('a=1&b=2')
  })

  it('keeps or strips the click ID in the endpoint URL', () => {
    expect(gateUrlFor('https://s.com/visitor-check?fbclid=ABC&x=1', false)).toBe('https://s.com/visitor-check?x=1')
    expect(gateUrlFor('https://s.com/visitor-check?fbclid=ABC', true)).toBe('https://s.com/visitor-check?fbclid=ABC')
  })

  it('reads the reply: a page or allowed:true is the hidden page, 403 is not', () => {
    expect(gateAllowed(200, '{"allowed":true,"html":"<!doctype html><html></html>"}')).toBe(true)
    expect(gateAllowed(200, '<!DOCTYPE html><html><body>x</body></html>')).toBe(true)
    expect(gateAllowed(403, 'Forbidden')).toBe(false)
    expect(gateAllowed(200, '{"allowed":false}')).toBe(false)
    expect(gateAllowed(0, null)).toBe(false)
  })

  it('plans a case per factor and includes a proxy test only with a proxy', () => {
    const ids = planGateProbe(fb, { proxyActive: true }).map((c) => c.id)
    expect(ids).toContain('no-referer')
    expect(ids).toContain('desktop')
    expect(ids).toContain('no-proxy')
    expect(ids[0]).toBe('baseline')
    expect(ids[ids.length - 1]).toBe('baseline-again')
    expect(planGateProbe(fb, { proxyActive: false }).map((c) => c.id)).not.toContain('no-proxy')
  })

  it('works out the server rule from the replies', () => {
    const cases = planGateProbe(fb, { proxyActive: true })
    const allow = (id: string): GateProbeResult => ({ id, label: id, status: 200, allowed: true })
    const block = (id: string): GateProbeResult => ({ id, label: id, status: 403, allowed: false })
    // Meta referer required, mobile required; everything else allowed.
    const results = cases.map((c) =>
      c.id === 'no-referer' || c.id === 'other-referer' || c.id === 'desktop' ? block(c.id) : allow(c.id)
    )
    const rep = interpretGateProbe('https://s.com/visitor-check', 'POST', results, cases, { proxy: 'GB', direct: 'IN' })
    expect(rep.reliable).toBe(true)
    expect(rep.rule).toBe('Server returns the hidden page when: Meta referer AND mobile device')
    expect(rep.conditions.metaReferer?.verdict).toBe('required')
    expect(rep.conditions.mobileDevice?.verdict).toBe('required')
    expect(rep.conditions.clickId?.verdict).toBe('not needed')
    expect(rep.conditions.country?.verdict).toBe('not needed')
  })
})
