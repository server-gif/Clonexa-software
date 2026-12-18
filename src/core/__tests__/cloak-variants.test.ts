import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileStorage } from '../storage'
import { CloakingManager } from '../cloaking'
import {
  CloakVariantStore,
  variantFilePath,
  unrevealedHint,
  inlineScripts,
  externalScripts,
  variantLogicDir
} from '../cloak-variants'
import { defaultCrawlConfig, META_SOCIAL_PROFILES } from '../types'
import { analyzeRuntime, analyzeScript, isThirdPartyTracker, mergeRuntime, snippetAt } from '../cloak-logic'

const SAFE = `<html><head><title>Healthy recipes</title></head><body>
<h1>Healthy recipes</h1><p>${'Fresh salad with olive oil lemon and herbs for summer lunch. '.repeat(10)}</p>
<img src="/img/salad.jpg"></body></html>`

const PREMIUM = `<html><head><title>Limited offer</title></head><body>
<h1>Limited offer</h1><p>${'Order today and get the special discount bundle shipped free worldwide. '.repeat(10)}</p>
<img src="/img/product.png"><a href="/checkout">Buy</a></body></html>`

describe('CloakingManager.compare', () => {
  it('reports every differing signal for two different pages', () => {
    const result = CloakingManager.compare(SAFE, PREMIUM)
    expect(result.cloaked).toBe(true)
    const kinds = result.signals.map((s) => s.kind)
    expect(kinds).toContain('title')
    expect(kinds).toContain('text-similarity')
    expect(result.normal.title).toBe('Healthy recipes')
    expect(result.alternate.title).toBe('Limited offer')
  })

  it('treats identical pages as not cloaked', () => {
    const result = CloakingManager.compare(SAFE, SAFE)
    expect(result.cloaked).toBe(false)
    expect(result.signals).toEqual([])
    expect(result.similarity).toBe(1)
    expect(CloakingManager.isCloaked(SAFE, SAFE)).toBe(false)
  })
})

describe('variantFilePath', () => {
  it('places variants in a site tree under _cloaking/<host>/<kind>/<host>/', () => {
    expect(variantFilePath('https://site.com/about', 'normal')).toBe('_cloaking/site.com/normal/site.com/about/index.html')
    expect(variantFilePath('https://site.com/', 'alternate')).toBe('_cloaking/site.com/alternate/site.com/index.html')
  })
})

describe('CloakVariantStore', () => {
  let dir: string
  let storage: FileStorage

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'clonexa-variants-'))
    storage = new FileStorage(dir)
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('saves both variants as offline site trees and writes evidence', async () => {
    const store = new CloakVariantStore(storage)
    const url = 'https://site.com/'
    await storage.save('site.com/img/salad.jpg', Buffer.from('jpg'))
    storage.register('https://site.com/img/salad.jpg', 'site.com/img/salad.jpg')

    await store.record({
      url,
      normalHtml: SAFE,
      alternateHtml: PREMIUM,
      comparison: CloakingManager.compare(SAFE, PREMIUM),
      detectedBy: 'per-page',
      revealedBy: { id: 'instagram-ios', label: 'Instagram app (iPhone)' },
      profilesChecked: ['facebook-ios', 'facebook-android', 'instagram-ios'],
      normalAssets: ['https://site.com/img/salad.jpg'],
      alternateAssets: ['https://site.com/img/product.png'],
      mirrorPath: 'site.com/index.html',
      mirrorVariant: 'alternate'
    })

    await store.buildSiteTrees((u) => storage.getLocalPath(u))
    const normal = readFileSync(join(dir, '_cloaking/site.com/normal/site.com/index.html'), 'utf-8')
    // The image is copied into the variant's own tree, at the site's path.
    expect(normal).toContain('src="./img/salad.jpg"')
    expect(readFileSync(join(dir, '_cloaking/site.com/normal/site.com/img/salad.jpg'), 'utf-8')).toBe('jpg')
    expect(readFileSync(join(dir, '_cloaking/site.com/alternate/site.com/index.html'), 'utf-8')).toContain('Limited offer')

    const manager = new CloakingManager(defaultCrawlConfig())
    await store.writeEvidence(manager.describeConditions('TestUA'), url)

    const diff = JSON.parse(readFileSync(join(dir, '_cloaking/site.com/evidence/differences.json'), 'utf-8'))
    expect(diff.cloakedPages).toBe(1)
    expect(diff.pages[0].assets.normalOnly).toEqual(['https://site.com/img/salad.jpg'])
    expect(diff.pages[0].assets.alternateOnly).toEqual(['https://site.com/img/product.png'])
    expect(diff.pages[0].revealedBy.id).toBe('instagram-ios')

    const cond = JSON.parse(readFileSync(join(dir, '_cloaking/site.com/evidence/conditions.json'), 'utf-8'))
    expect(cond.normal.userAgent).toBe('TestUA')
    const ids = cond.alternates.map((a: { id: string }) => a.id)
    expect(ids).toEqual(META_SOCIAL_PROFILES.map((p) => p.id))
    expect(cond.alternates[0].referer).toBe('https://m.facebook.com/')
    expect(cond.alternates[0].params.fbclid).toMatch(/^IwAR/)
  })

  it('keeps records from an earlier run when writing evidence again', async () => {
    const manager = new CloakingManager(defaultCrawlConfig())
    const base = {
      normalHtml: SAFE,
      alternateHtml: PREMIUM,
      comparison: CloakingManager.compare(SAFE, PREMIUM),
      detectedBy: 'per-page' as const,
      revealedBy: { id: 'facebook-ios', label: 'Facebook app (iPhone)' },
      profilesChecked: ['facebook-ios'],
      normalAssets: [],
      alternateAssets: [],
      mirrorPath: null,
      mirrorVariant: 'alternate' as const
    }

    const first = new CloakVariantStore(storage)
    await first.record({ ...base, url: 'https://site.com/a' })
    await first.writeEvidence(manager.describeConditions('UA'), 'https://site.com/')

    const second = new CloakVariantStore(storage)
    await second.record({ ...base, url: 'https://site.com/b' })
    await second.writeEvidence(manager.describeConditions('UA'), 'https://site.com/')

    const diff = JSON.parse(readFileSync(join(dir, '_cloaking/site.com/evidence/differences.json'), 'utf-8'))
    expect(diff.pages.map((p: { url: string }) => p.url)).toEqual(['https://site.com/a', 'https://site.com/b'])
  })
})

describe('CloakingManager Meta profiles', () => {
  it('checks Facebook, Instagram and Messenger on iPhone, Android and desktop', () => {
    const manager = new CloakingManager(defaultCrawlConfig())
    const devices = new Set(manager.profiles.map((p) => p.device))
    expect(devices).toEqual(new Set(['ios', 'android', 'desktop']))
    const uas = manager.profiles.map((p) => p.userAgent).join(' | ')
    expect(uas).toContain('FBAN/FBIOS')
    expect(uas).toContain('FB_IAB/FB4A')
    expect(uas).toContain('Instagram')
    expect(uas).toContain('MessengerForiOS')
  })

  it('tries the identity that revealed a cloak first on the same site', () => {
    const manager = new CloakingManager(defaultCrawlConfig())
    expect(manager.profileFor('https://site.com/a').id).toBe('facebook-ios')
    manager.recordWinner('https://site.com/a', 'instagram-android')
    expect(manager.profileFor('https://site.com/b').id).toBe('instagram-android')
    expect(manager.profilesFor('https://site.com/b')).toHaveLength(META_SOCIAL_PROFILES.length)
    expect(manager.profileFor('https://other.com/').id).toBe('facebook-ios')
  })

  it('adds each profile params and strips them all from saved URLs', () => {
    const manager = new CloakingManager(defaultCrawlConfig())
    const ig = manager.profiles.find((p) => p.id === 'instagram-ios')!
    const metaUrl = manager.buildMetaUrl('https://site.com/page?id=7', ig)
    const parsed = new URL(metaUrl)
    expect(parsed.searchParams.get('fbclid')).toMatch(/^IwAR/)
    expect(parsed.searchParams.get('utm_source')).toBe('ig')
    expect(manager.stripMetaParams(metaUrl)).toBe('https://site.com/page?id=7')
  })
})

describe('CloakingManager.findMarkers', () => {
  it('finds a cloaking decision header and a country Vary (capitalsyncpro-style)', () => {
    const markers = CloakingManager.findMarkers(
      {
        'x-td-reason': 'cloak_fallback',
        'x-td-tier': 'tier3',
        vary: 'User-Agent, Cookie, Referer, Accept-Language, Sec-Fetch-Site, CF-IPCountry'
      },
      '<html></html>'
    )
    expect(markers.map((m) => m.kind).sort()).toEqual(['cloak-header', 'geo-vary', 'referer-vary'])
    expect(CloakingManager.markersConfirmCloaking(markers)).toBe(true)
  })

  it('recognises a cloaker that caught the proxy, and says to use a residential one', () => {
    const markers = CloakingManager.findMarkers(
      { 'x-td-reason': 'ownhouse_white_vpn_proxy', 'x-td-tier': 'tier1', vary: 'Referer, CF-IPCountry' },
      ''
    )
    expect(markers.map((m) => m.kind)).toContain('proxy-detected')
    expect(CloakingManager.markersConfirmCloaking(markers)).toBe(true)
    expect(unrevealedHint(markers, 'DE')).toContain('residential')
    expect(unrevealedHint(markers, 'DE')).toContain('country DE')
  })

  it('finds traffic-distribution scripts only inside script tags', () => {
    const inScript = CloakingManager.findMarkers({}, '<script src="https://trk.example/keitaro.js"></script>')
    expect(inScript.map((m) => m.kind)).toEqual(['cloak-script'])
    expect(CloakingManager.findMarkers({}, '<p>We compared keitaro and binom.</p>')).toEqual([])
  })

  it('does not call ordinary sites cloaked', () => {
    expect(CloakingManager.findMarkers({ vary: 'Accept-Encoding', server: 'nginx' }, '<p>hi</p>')).toEqual([])
    // A shop that localises by country alone is not proof of cloaking.
    const geoOnly = CloakingManager.findMarkers({ vary: 'CF-IPCountry' }, '')
    expect(CloakingManager.markersConfirmCloaking(geoOnly)).toBe(false)
    // Header values with long policy lists are ignored.
    const csp = CloakingManager.findMarkers({ 'content-security-policy': "script-src https://cloakroom.example" }, '')
    expect(csp).toEqual([])
  })
})

describe('CloakVariantStore unrevealed pages', () => {
  let dir: string
  let storage: FileStorage

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'clonexa-unrevealed-'))
    storage = new FileStorage(dir)
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('creates the cloaking folder and explains the country block', async () => {
    const store = new CloakVariantStore(storage)
    const markers = CloakingManager.findMarkers({ 'x-td-reason': 'cloak_fallback', vary: 'Referer, CF-IPCountry' }, '')
    await store.recordUnrevealed({
      url: 'https://site.com/',
      normalHtml: SAFE,
      markers,
      visitorCountry: 'IN',
      profilesChecked: META_SOCIAL_PROFILES.map((p) => p.id),
      mirrorPath: 'site.com/index.html'
    })
    expect(store.unrevealedCount).toBe(1)
    await store.writeEvidence(new CloakingManager(defaultCrawlConfig()).describeConditions('UA'), 'https://site.com/')

    expect(readFileSync(join(dir, '_cloaking/site.com/normal/site.com/index.html'), 'utf-8')).toContain('Healthy recipes')
    const diff = JSON.parse(readFileSync(join(dir, '_cloaking/site.com/evidence/differences.json'), 'utf-8'))
    expect(diff.cloakedPages).toBe(0)
    expect(diff.unrevealedCloakedPages).toBe(1)
    expect(diff.unrevealedPages[0].hint).toContain('country IN')
    expect(diff.unrevealedPages[0].hint).toContain('Proxy')
    expect(diff.summary).toContain('could not be revealed')
  })
})

describe('hidden page logic capture', () => {
  let dir: string
  let storage: FileStorage

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'clonexa-logic-'))
    storage = new FileStorage(dir)
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  const HIDDEN = `<html><head><title>Offer</title>
<link rel="stylesheet" href="/css/site.css">
<script>window.__overlayActive=true;window.__TRAFFIC_PAGE_TYPE__="premium";var pool=["https://cdn.other.net/pool-1.webp"];</script>
<script type="application/ld+json">{"@type":"WebPage"}</script>
<script src="https://cdn.other.net/overlay.js"></script>
<script src="https://securepubads.g.doubleclick.net/tag/js/gpt.js"></script>
<script src="/beacon.js"></script>
<script>  </script>
</head><body><h1>Offer</h1><img src="https://cdn.other.net/hero.webp"></body></html>`

  it('splits inline scripts out and lists external ones', () => {
    expect(inlineScripts(HIDDEN).map((s) => s.type)).toEqual(['text/javascript', 'application/ld+json'])
    expect(externalScripts(HIDDEN, 'https://site.com/r-1.html')).toEqual([
      'https://cdn.other.net/overlay.js',
      'https://securepubads.g.doubleclick.net/tag/js/gpt.js',
      'https://site.com/beacon.js'
    ])
    expect(variantLogicDir('https://site.com/')).toBe('_cloaking/site.com/logic/index')
    expect(variantLogicDir('https://site.com/blog/post')).toBe('_cloaking/site.com/logic/blog/post/index')
  })

  it('finds the cloaking scripts, copies them to logic/ and builds the hidden site tree', async () => {
    const store = new CloakVariantStore(storage)
    const files: Record<string, [string, string]> = {
      'https://cdn.other.net/overlay.js': ['cdn.other.net/overlay.js', 'document.body.addEventListener("touchstart",go)'],
      'https://site.com/beacon.js': ['site.com/beacon.js', 'var c=new URLSearchParams(location.search).get("fbclid");if(document.referrer){send(c)}'],
      'https://cdn.other.net/hero.webp': ['cdn.other.net/hero.webp', 'img'],
      'https://cdn.other.net/pool-1.webp': ['cdn.other.net/pool-1.webp', 'pool'],
      'https://site.com/css/site.css': ['site.com/css/site.css', '@font-face{src:url("../fonts/a.woff2")}'],
      'https://site.com/fonts/a.woff2': ['site.com/fonts/a.woff2', 'font']
    }
    for (const [url, [path, body]] of Object.entries(files)) {
      await storage.save(path, Buffer.from(body))
      storage.register(url, path)
    }
    const rendered = HIDDEN.replace('</head>', '<script src="https://cdn.other.net/injected.js"></script></head>')
    await store.record({
      url: 'https://site.com/',
      normalHtml: SAFE,
      alternateHtml: rendered,
      alternateSourceHtml: HIDDEN,
      comparison: CloakingManager.compare(SAFE, HIDDEN),
      detectedBy: 'per-page',
      revealedBy: { id: 'facebook-ios', label: 'Facebook app (iPhone)' },
      profilesChecked: ['facebook-ios'],
      navigation: {
        finalUrl: 'https://site.com/r-1.html?_t=abc',
        redirects: ['https://site.com/?fbclid=IwARx'],
        headers: { 'x-td-reason': 'direct_offer', 'cf-ray': 'zzz', vary: 'Referer' }
      },
      normalAssets: [],
      alternateAssets: [],
      mirrorPath: 'site.com/index.html',
      mirrorVariant: 'alternate'
    })
    const lookup = (u: string): string | null => storage.getLocalPath(u)
    expect(await store.writeLogic(lookup)).toBe(2)
    await store.buildSiteTrees(lookup)

    const logic = '_cloaking/site.com/logic/index'
    expect(readFileSync(join(dir, logic, 'alternate-inline-01.js'), 'utf-8')).toContain('__overlayActive')
    expect(readFileSync(join(dir, logic, 'site.com/beacon.js'), 'utf-8')).toContain('fbclid')
    const report = JSON.parse(readFileSync(join(dir, logic, 'cloak-logic.json'), 'utf-8'))
    expect(report.navigation.decisionHeaders).toEqual({ 'x-td-reason': 'direct_offer', vary: 'Referer' })
    expect(report.summary.cloakingScripts).toBe(2)
    expect(report.summary.thirdPartySkipped).toBe(1)
    const byUrl = Object.fromEntries(report.scripts.map((s: { url: string | null; role: string }) => [s.url, s.role]))
    expect(byUrl['https://securepubads.g.doubleclick.net/tag/js/gpt.js']).toBe('third-party')
    expect(byUrl['https://cdn.other.net/overlay.js']).toBe('page')
    // A script only the rendered page had is still found.
    expect(byUrl['https://cdn.other.net/injected.js']).toBe('page')

    // Hidden page: the server's HTML, at the site's own paths, with its files.
    const tree = '_cloaking/site.com/alternate'
    const page = readFileSync(join(dir, tree, 'site.com/index.html'), 'utf-8')
    expect(page).not.toContain('injected.js')
    expect(page).toContain('src="../cdn.other.net/hero.webp"')
    expect(page).toContain('src="./beacon.js"')
    expect(readFileSync(join(dir, tree, 'site.com/r-1.html'), 'utf-8')).toContain('<h1>Offer</h1>')
    expect(readFileSync(join(dir, tree, 'cdn.other.net/hero.webp'), 'utf-8')).toBe('img')
    expect(readFileSync(join(dir, tree, 'site.com/fonts/a.woff2'), 'utf-8')).toBe('font')
    // Named only inside a script, still copied.
    expect(readFileSync(join(dir, tree, 'cdn.other.net/pool-1.webp'), 'utf-8')).toBe('pool')
  })

  it('marks scripts the browser saw handling the swipe as cloaking, even when obfuscated', async () => {
    const store = new CloakVariantStore(storage)
    // Nothing in this code matches a text rule: the names are hidden.
    const obfuscatedInline = "var _0x1a=['\\x74\\x6f\\x75\\x63\\x68'];\nwindow[_0x1a[1]](_0x1a[0]+'end',_0x9)"
    const hidden = `<html><head><title>Offer</title>
<script>${obfuscatedInline}</script>
<script src="https://cdn.other.net/s.min.js"></script>
</head><body><h1>Offer</h1></body></html>`
    await storage.save('cdn.other.net/s.min.js', Buffer.from('!function(a){a[b](c,d)}(window);var z=1'))
    storage.register('https://cdn.other.net/s.min.js', 'cdn.other.net/s.min.js')
    const inlineLine = 2 // the <script> line in `hidden`
    await store.record({
      url: 'https://site.com/',
      normalHtml: SAFE,
      alternateHtml: hidden,
      alternateSourceHtml: hidden,
      alternateTrace: {
        events: [
          // Inline handler fired on the swipe, at line 2 of the inline code (line 3 of the HTML).
          { action: 'listen', detail: 'touchend', phase: 'load', script: 'https://site.com/', line: inlineLine + 1, column: 1 },
          { action: 'fired', detail: 'touchend', phase: 'swipe', script: 'https://site.com/', line: inlineLine + 1, column: 20 },
          // The minified file sent the tab away after the swipe.
          { action: 'navigate', detail: 'https://site.com/next', phase: 'swipe', script: 'https://cdn.other.net/s.min.js', line: 1, column: 15 },
          // Ad code is never counted.
          { action: 'fired', detail: 'touchend', phase: 'swipe', script: 'https://securepubads.g.doubleclick.net/x.js', line: 1, column: 1 }
        ],
        swipe: { gestures: ['swipe-up'], urlBefore: 'https://site.com/', urlAfter: 'https://site.com/next', navigated: true, contentChanged: false }
      },
      comparison: CloakingManager.compare(SAFE, hidden),
      detectedBy: 'per-page',
      revealedBy: { id: 'facebook-ios', label: 'Facebook app (iPhone)' },
      profilesChecked: ['facebook-ios'],
      navigation: null,
      normalAssets: [],
      alternateAssets: [],
      mirrorPath: 'site.com/index.html',
      mirrorVariant: 'alternate'
    })
    const lookup = (u: string): string | null => storage.getLocalPath(u)
    expect(await store.writeLogic(lookup)).toBe(2)

    const logic = '_cloaking/site.com/logic/index'
    expect(readFileSync(join(dir, logic, 'alternate-inline-01.js'), 'utf-8')).toBe(obfuscatedInline)
    expect(readFileSync(join(dir, logic, 'cdn.other.net/s.min.js'), 'utf-8')).toContain('a[b](c,d)')
    const report = JSON.parse(readFileSync(join(dir, logic, 'cloak-logic.json'), 'utf-8'))
    const inline = report.scripts.find((s: { source: string }) => s.source === 'inline')
    expect(inline.role).toBe('cloaking')
    expect(inline.findings).toContainEqual(expect.objectContaining({
      kind: 'swipe', seen: 'runtime', line: 2, snippet: "window[_0x1a[1]](_0x1a[0]+'end',_0x9)"
    }))
    const min = report.scripts.find((s: { url: string | null }) => s.url === 'https://cdn.other.net/s.min.js')
    expect(min.role).toBe('cloaking')
    expect(min.findings[0]).toMatchObject({ kind: 'swipe', seen: 'runtime', line: 1, detail: 'opened https://site.com/next when the page was swiped' })
    expect(report.runtime.alternate).toMatchObject({ watched: true, scriptsSeenRunning: 2, unmatched: [] })
    expect(report.runtime.alternate.swipe.navigated).toBe(true)
    expect(report.runtime.normal).toEqual({ watched: false })
  })

  it('finds the code on the normal page that sends visitors to the hidden page', async () => {
    const store = new CloakVariantStore(storage)
    // The safe page carries the decision; the same file is on the hidden page too.
    const safe = SAFE.replace('</head>', '<script src="/gate.js"></script></head>')
    const hidden = '<html><head><script src="/gate.js"></script></head><body><h1>Offer</h1></body></html>'
    await storage.save('site.com/gate.js', Buffer.from('(function(n,l){var t=n[0];l[t]=n[1]})(["href","/r-1.html"],location)'))
    storage.register('https://site.com/gate.js', 'site.com/gate.js')
    await store.record({
      url: 'https://site.com/',
      normalHtml: safe,
      alternateHtml: hidden,
      alternateTrace: { events: [], swipe: null },
      normalTrace: {
        events: [
          { action: 'navigate', detail: 'https://site.com/r-1.html', phase: 'load', script: 'https://site.com/gate.js', line: 1, column: 40 }
        ],
        swipe: null
      },
      comparison: CloakingManager.compare(safe, hidden),
      detectedBy: 'per-page',
      revealedBy: { id: 'facebook-ios', label: 'Facebook app (iPhone)' },
      profilesChecked: ['facebook-ios'],
      navigation: null,
      normalAssets: [],
      alternateAssets: [],
      mirrorPath: 'site.com/index.html',
      mirrorVariant: 'alternate'
    })
    expect(await store.writeLogic((u) => storage.getLocalPath(u))).toBe(1)

    const logic = '_cloaking/site.com/logic/index'
    const report = JSON.parse(readFileSync(join(dir, logic, 'cloak-logic.json'), 'utf-8'))
    // Listed once, with what it did on the normal page.
    const gates = report.scripts.filter((s: { url: string | null }) => s.url === 'https://site.com/gate.js')
    expect(gates).toHaveLength(1)
    expect(gates[0]).toMatchObject({ role: 'cloaking', score: 3 })
    expect(gates[0].findings[0]).toMatchObject({
      kind: 'redirect', seen: 'runtime', detail: 'sent the browser to https://site.com/r-1.html while the page loaded'
    })
    expect(readFileSync(join(dir, logic, 'site.com/gate.js'), 'utf-8')).toContain('location')
    expect(report.runtime.normal).toMatchObject({ watched: true, scriptsSeenRunning: 1, visitor: 'ordinary iPhone Safari, not from a Meta app' })
    expect(report.runtime.alternate).toMatchObject({ watched: true, scriptsSeenRunning: 0 })
  })

  it('marks a client-side gate script as cloaking and records its endpoint', async () => {
    const store = new CloakVariantStore(storage)
    // The gate posts visitor data and writes the reply in; obfuscated enough
    // that the text scan alone would not reach the cloaking score.
    const gateCode = 'fetch("/visitor-check"+location.search,{method:"POST",body:JSON.stringify({r:document.referrer})}).then(x=>x.json()).then(d=>{if(d.h){document.open();document.write(d.h);document.close()}})'
    const safe = '<html><head><title>Safe</title><script src="/vg.js"></script></head><body><p>safe</p></body></html>'
    const hidden = '<!doctype html><html><head><title>XStream</title></head><body><h1>Offer</h1></body></html>'
    await storage.save('site.com/vg.js', Buffer.from(gateCode))
    storage.register('https://site.com/vg.js', 'site.com/vg.js')
    await store.record({
      url: 'https://site.com/',
      normalHtml: safe,
      alternateHtml: hidden,
      alternateSourceHtml: hidden, // the gate's reply = the real hidden page
      alternateTrace: { events: [], swipe: null },
      gateCall: {
        url: 'https://site.com/visitor-check?fbclid=ABC',
        method: 'POST',
        requestBody: '{"r":"https://m.facebook.com/"}',
        status: 200,
        script: 'https://site.com/vg.js',
        line: 1,
        column: 1
      },
      comparison: CloakingManager.compare(safe, hidden),
      detectedBy: 'per-page',
      revealedBy: { id: 'facebook-ios', label: 'Facebook app (iPhone)' },
      profilesChecked: ['facebook-ios'],
      navigation: null,
      normalAssets: [],
      alternateAssets: [],
      mirrorPath: 'site.com/index.html',
      mirrorVariant: 'alternate'
    })
    expect(await store.writeLogic((u) => storage.getLocalPath(u))).toBe(1)

    const logic = '_cloaking/site.com/logic/index'
    const report = JSON.parse(readFileSync(join(dir, logic, 'cloak-logic.json'), 'utf-8'))
    const vg = report.scripts.find((s: { url: string | null }) => s.url === 'https://site.com/vg.js')
    expect(vg.role).toBe('cloaking')
    expect(vg.findings.some((f: { kind: string }) => f.kind === 'gate')).toBe(true)
    expect(report.gate).toMatchObject({ endpoint: 'https://site.com/visitor-check?fbclid=ABC', method: 'POST', calledBy: 'https://site.com/vg.js' })
    // The gate script is copied into the logic folder.
    expect(readFileSync(join(dir, logic, 'site.com/vg.js'), 'utf-8')).toContain('visitor-check')
    // The hidden page saved is the gate's reply, not the safe page.
    expect(readFileSync(join(dir, '_cloaking/site.com/alternate/site.com/index.html'), 'utf-8')).toContain('XStream')
  })

  it('gives each inline script its position in the HTML', () => {
    const scripts = inlineScripts('<p>a</p>\n  <script>\n  var x = 1\n</script><script>go()</script>')
    expect(scripts.map((s) => [s.code, s.line, s.column])).toEqual([['var x = 1', 3, 3], ['go()', 4, 18]])
  })
})

describe('analyzeRuntime', () => {
  const at = { script: 'https://site.com/a.js', line: 1, column: 1 }
  it('weighs what the code was seen doing', () => {
    const found = analyzeRuntime({
      events: [
        { ...at, action: 'history', detail: 'pushState https://site.com/#x', phase: 'load' },
        { ...at, action: 'listen', detail: 'popstate', phase: 'load' },
        { ...at, action: 'navigate', detail: 'https://site.com/r-1.html', phase: 'load' },
        { ...at, action: 'fired', detail: 'touchmove', phase: 'swipe' }
      ],
      swipe: { gestures: ['swipe-up'], urlBefore: 'u', urlAfter: 'u', navigated: false, contentChanged: false }
    })
    expect(found.map((f) => [f.kind, f.weight])).toEqual([
      ['back-button', 1],
      ['back-button', 3],
      ['redirect', 3],
      ['swipe', 1] // the swipe changed nothing
    ])
  })

  it('adds runtime findings to the text analysis and can make a script cloaking', () => {
    const merged = mergeRuntime(analyzeScript('var a=1'), [{ kind: 'swipe', detail: 'd', line: 1, snippet: 'var a=1' }], 3)
    expect(merged).toMatchObject({ role: 'cloaking', score: 3 })
    expect(merged.findings[0].seen).toBe('runtime')
    expect(snippetAt('a\nbb', 2, 1)).toBe('bb')
  })
})

describe('analyzeScript', () => {
  it('recognises Meta in-app browser checks, back-button hijacks and cloaker flags', () => {
    const iab = analyzeScript('if (/FBAN|FBAV|Instagram/.test(navigator.userAgent)) { show() }')
    expect(iab.role).toBe('cloaking')
    expect(iab.findings[0]).toMatchObject({ kind: 'meta-app-check', line: 1 })

    const back = analyzeScript('history.pushState(null,"",location.href);\nwindow.addEventListener("popstate",()=>{location.replace(u)})')
    expect(back.role).toBe('cloaking')
    expect(back.findings.map((f) => f.kind)).toEqual(['back-button', 'redirect'])
    expect(back.findings[0].line).toBe(2)

    expect(analyzeScript('window.__overlayActive=true').role).toBe('cloaking')
  })

  it('leaves ordinary page code and trackers alone', () => {
    expect(analyzeScript('el.addEventListener("touchstart", slide)').role).toBe('page')
    expect(analyzeScript('function add(a,b){return a+b}').findings).toEqual([])
    expect(analyzeScript('anything', 'https://www.googletagmanager.com/gtm.js').role).toBe('third-party')
    expect(isThirdPartyTracker('https://pagead2.googlesyndication.com/x.js')).toBe(true)
    // Google's video-ad player listens for touches; it is not the site's swipe logic.
    expect(isThirdPartyTracker('https://s0.2mdn.net/instream/video/client.js')).toBe(true)
    expect(isThirdPartyTracker('https://cdn.other.net/x.js')).toBe(false)
  })

  it('flags a gate: posts visitor data to the server and writes the reply in', () => {
    const code = 'fetch("/visitor-check",{method:"POST",body:JSON.stringify({ref:document.referrer})}).then(r=>r.text()).then(h=>document.write(h))'
    const a = analyzeScript(code)
    expect(a.role).toBe('cloaking')
    expect(a.findings.some((f) => f.kind === 'gate')).toBe(true)
    // A plain analytics beacon (no page rewrite) is not a gate.
    expect(analyzeScript('fetch("/track",{method:"POST",body:JSON.stringify({ref:document.referrer})})').role).toBe('page')
  })
})
