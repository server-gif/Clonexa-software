import { EventEmitter } from 'node:events'
import { basename, posix } from 'node:path'
import { unlink } from 'node:fs/promises'
import { gunzipSync } from 'node:zlib'
import type {
  SocialProfile,
  CrawlProject,
  CrawlConfig,
  CrawlStats,
  DownloadResult,
  DiscoveredUrl,
  ResourceType,
  LogEntry
} from './types'
import { defaultStats } from './types'
import { UrlQueue } from './queue'
import { Downloader } from './downloader'
import { FilterEngine, guessResourceType } from './filters'
import { FileStorage } from './storage'
import { StateManager } from './state-manager'
import { RobotsParser } from './robots'
import { JsRenderer } from './renderer'
import { CloakingManager, type CloakMarker } from './cloaking'
import { CloakVariantStore, absoluteUrls, evidenceDir, externalScripts, unrevealedHint, type DetectionSource } from './cloak-variants'
import { isThirdPartyTracker, type GateCall, type RuntimeTrace } from './cloak-logic'
import { checkDirect, checkProxy, describeProxyCheck } from './proxy-check'
import {
  PLAIN_UA,
  interpretGateProbe,
  interpretProbe,
  planGateProbe,
  planProbe,
  runGateCase,
  type GateProbeReport,
  type GateProbeResult,
  type ProbeFetch,
  type ProbeTestSpec
} from './cloak-probe'
import { parseHtml } from './parser/html-parser'
import { parseCss } from './parser/css-parser'
import { parseJs } from './parser/js-parser'
import { parseSvg } from './parser/svg-parser'
import { extractSitemapLocs } from './parser/sitemap-parser'
import { urlToFilePath, rewriteHtml, rewriteCss } from './url-rewriter'

/** One fetched version of an HTML page. */
interface HtmlVariant {
  htmlContent: string
  buffer: Buffer
  contentType: string
  headers: Record<string, string>
  resources: string[]
  /** Set when the browser rendered it: where it ended up and how. */
  finalUrl?: string
  redirects?: string[]
  /** The page exactly as the server sent it, when the renderer could read it. */
  sourceHtml?: string | null
  /** What the page's code did in the browser (Meta visits only). */
  trace?: RuntimeTrace | null
  /** A client-side gate's reply (the real hidden page) and the request for it. */
  gateDocument?: string | null
  gateCall?: GateCall | null
}

/** How the hidden (Meta) version of a page was reached and what it loaded. */
interface HiddenFetch {
  finalUrl: string
  redirects: string[]
  headers: Record<string, string>
  resources: string[]
  sourceHtml: string | null
  /** What the hidden page's code did in the browser, and what a swipe changed. */
  trace: RuntimeTrace | null
  /** When a client-side gate wrote the page, its HTML exactly as the server sent it. */
  gateDocument: string | null
  /** The request that gate made, for the probe to replay. */
  gateCall: GateCall | null
}

/** Cap on files fetched from other domains for one hidden page. */
const MAX_HIDDEN_ASSETS = 400

/** The normal version of a page whose Meta version was found to differ. */
interface PrefetchedNormal {
  html: string
  sourceHtml: string | null
  headers: Record<string, string>
  detectedBy: DetectionSource
  profile: SocialProfile
  profilesChecked: string[]
  markers: CloakMarker[]
}

export class Crawler extends EventEmitter {
  private project: CrawlProject
  private config: CrawlConfig
  private queue: UrlQueue
  private downloader: Downloader
  private filter: FilterEngine
  private storage: FileStorage
  private stateManager: StateManager
  private robots: RobotsParser
  private renderer: JsRenderer | null = null
  private cloaking: CloakingManager
  /** Separate normal/alternate copies of pages confirmed as cloaked. */
  private variants: CloakVariantStore
  /**
   * Files a hidden (cloaked) page loads, allowed from any domain so the hidden
   * page works offline; the normal site keeps its domain restriction.
   */
  private hiddenAssets = new Set<string>()
  /**
   * Server endpoints a client-side gate calls to decide the page (origin +
   * path, e.g. `https://site.com/visitor-check`). These are APIs, not pages:
   * they are not crawled, saved as variants or probed as pages.
   */
  private gateEndpoints = new Set<string>()
  /** Sites whose cloaking conditions were already worked out. */
  private probedHosts = new Set<string>()
  /** Country the proxy exits in (from the start-of-crawl check). */
  private proxyCountry: string | null = null
  /** Sites already warned about a cloak that could not be revealed. */
  private unrevealedOrigins = new Set<string>()
  /** origin -> visitor country the site's CDN reported (null when unknown). */
  private countryByOrigin = new Map<string, string | null>()
  private stats: CrawlStats
  private paused = false
  private cancelled = false
  private processing = false
  private activeCount = 0
  /** url -> content-type of saved files (tiny; used for post-processing) */
  private savedContentTypes = new Map<string, string>()
  private activeDownloads = new Map<string, { downloaded: number; total: number }>()

  constructor(project: CrawlProject, stateManager: StateManager) {
    super()
    this.project = project
    this.config = project.config
    this.stateManager = stateManager
    this.queue = new UrlQueue()
    this.downloader = new Downloader(this.config)
    this.downloader.setOriginHost(project.url)
    this.filter = new FilterEngine(
      this.config.filters,
      this.config.maxDepth,
      this.config.maxFileSize,
      this.config.domainRestriction,
      project.url
    )
    this.storage = new FileStorage(project.outputDir)
    this.robots = new RobotsParser()
    this.cloaking = new CloakingManager(this.config)
    this.variants = new CloakVariantStore(this.storage)
    this.stats = { ...defaultStats() }

    // Forward downloader events and keep active slot state for UI
    this.downloader.on('download-start', (data: { url: string }) => {
      this.activeDownloads.set(data.url, { downloaded: 0, total: 0 })
      this.emitActiveDownloads()
    })

    this.downloader.on('download-progress', (data: { url: string; downloaded: number; total: number }) => {
      this.activeDownloads.set(data.url, {
        downloaded: data.downloaded || 0,
        total: data.total || 0
      })
      this.emitEvent('download-progress', data)
      this.emitActiveDownloads()
    })

    this.downloader.on('download-complete', (data: { url: string }) => {
      this.activeDownloads.delete(data.url)
      this.emitActiveDownloads()
    })

    this.downloader.on('download-error', (data: { url: string }) => {
      this.activeDownloads.delete(data.url)
      this.emitActiveDownloads()
    })
  }

  async start(): Promise<void> {
    if (this.processing) return
    this.processing = true
    this.cancelled = false
    this.paused = false
    this.stats.startTime = new Date().toISOString()

    this.log('info', `Starting crawl: ${this.project.url}`)
    await this.logProxyStatus()
    this.updateStatus('crawling')

    // Initialize JS renderer if needed
    if (this.config.enableJsRendering) {
      try {
        this.renderer = new JsRenderer()
        await this.renderer.launch(this.config)
        this.log('info', 'JS renderer initialized')
      } catch (err) {
        this.log('warn', `JS renderer failed to start: ${err}. Falling back to static crawling.`)
        this.renderer = null
      }
    }

    // Fetch robots.txt
    if (this.config.respectRobotsTxt) {
      await this.fetchRobots()
    }

    // Check for resume state
    const pendingUrls = this.stateManager.getPendingUrls(this.project.id)
    const completedUrls = this.stateManager.getCompletedUrls(this.project.id)
    const incremental = this.project.schedule?.incrementalOnly === true

    // Cloaking project: confirm the entry page actually cloaks before mirroring
    // the whole site. A plain site is refused here — it belongs to a normal
    // "Clone Full Site" project. Only on a fresh start (not resume/incremental).
    if (this.project.mode === 'cloaking' && pendingUrls.length === 0 && !incremental) {
      const confirmed = await this.precheckCloaking()
      if (this.cancelled) {
        if (this.renderer) { await this.renderer.close(); this.renderer = null }
        this.processing = false
        this.updateStatus('idle')
        return
      }
      if (!confirmed) {
        this.log(
          'error',
          'No cloaking found on this site. Use "Normal Full Site" for a normal mirror. ' +
            'If the cloak is geo-gated, set a proxy for the target country in Settings and retry.'
        )
        if (this.renderer) { await this.renderer.close(); this.renderer = null }
        this.stats.endTime = new Date().toISOString()
        this.processing = false
        this.updateStatus('error')
        this.emitEvent('crawl-error', { message: 'not-cloaking' })
        return
      }
      this.log('info', 'Cloaking confirmed on the entry page — capturing the site.')
    }

    if (pendingUrls.length > 0) {
      this.log('info', `Resuming: ${pendingUrls.length} pending URLs`)
      this.queue.markSeen(completedUrls)
      for (const pu of pendingUrls) {
        this.queue.enqueue({
          url: pu.url,
          parentUrl: pu.parentUrl,
          depth: pu.depth,
          priority: 0,
          // Type is not persisted; re-guess from the URL so assets keep
          // asset semantics (depth/renderer/limit handling) after resume.
          type: guessResourceType(pu.url),
          retries: 0
        })
      }
    } else if (incremental && completedUrls.length > 0) {
      // Incremental update: re-visit every known URL with conditional
      // requests (If-None-Match / If-Modified-Since). Unchanged files come
      // back as 304 and are skipped; new links are discovered from pages.
      this.log('info', `Incremental update: checking ${completedUrls.length} known URLs for changes`)
      this.queue.enqueue({
        url: this.project.url,
        parentUrl: null,
        depth: 0,
        priority: 0,
        type: 'html',
        retries: 0
      })
      for (const url of completedUrls) {
        this.queue.enqueue({
          url,
          parentUrl: null,
          depth: 0,
          priority: 0,
          type: guessResourceType(url),
          retries: 0
        })
      }
    } else {
      // Fresh start
      this.stateManager.clearProjectUrls(this.project.id)
      this.queue.enqueue({
        url: this.project.url,
        parentUrl: null,
        depth: 0,
        priority: 0,
        type: 'html',
        retries: 0
      })
      this.stateManager.addUrl(this.project.id, this.project.url, null, 0)

      // Seed pages listed in sitemaps so orphan pages (not linked from any
      // other page) are mirrored too. Skipped for single-page grabs.
      if (this.config.useSitemaps !== false && this.config.maxPages !== 1) {
        await this.seedFromSitemaps()
      }
    }

    // Auth cookies
    if (this.config.auth?.cookies) {
      this.downloader.setCookies(this.project.url, this.config.auth.cookies)
    }

    // Process queue
    await this.processQueue()

    // Post-processing: rewrite URLs in all HTML and CSS files
    if (!this.cancelled) {
      await this.rewriteAllUrls()
    }

    await this.finalizeVariants()

    // Cleanup
    if (this.renderer) {
      await this.renderer.close()
    }

    this.stats.endTime = new Date().toISOString()
    this.stats.duration =
      new Date(this.stats.endTime).getTime() - new Date(this.stats.startTime!).getTime()

    this.processing = false

    if (this.cancelled) {
      this.updateStatus('idle')
      this.log('info', 'Crawl cancelled')
    } else if (this.stats.failedUrls > 0 && this.stats.downloadedUrls === 0) {
      this.updateStatus('error')
      this.log('error', 'Crawl completed with all failures')
    } else {
      this.updateStatus('completed')
      this.log('info', `Crawl completed: ${this.stats.downloadedUrls} files, ${formatBytes(this.stats.totalBytes)}`)
    }

    this.activeDownloads.clear()
    this.emitActiveDownloads()

    this.emitEvent('crawl-complete', this.stats)
  }

  pause(): void {
    this.paused = true
    this.downloader.pause()
    this.updateStatus('paused')
    this.log('info', 'Crawl paused')
    this.emitEvent('crawl-paused', null)
  }

  resume(): void {
    this.paused = false
    this.downloader.resume()
    this.updateStatus('crawling')
    this.log('info', 'Crawl resumed')
    this.emitEvent('crawl-resumed', null)
    if (!this.processing) {
      this.processing = true
      this.processQueue().then(() => {
        this.processing = false
      })
    }
  }

  cancel(): void {
    this.cancelled = true
    this.paused = false
    this.downloader.cancel()
    this.log('info', 'Crawl cancellation requested')
  }

  setConcurrency(concurrency: number): void {
    this.downloader.setConcurrency(concurrency)
    this.config.concurrency = concurrency
    this.log('info', `Concurrency changed to ${concurrency}`)
  }

  setRequestDelay(delayMs: number): void {
    this.downloader.setRequestDelay(delayMs)
    this.config.requestDelay = Math.max(0, Math.round(delayMs || 0))
    this.log('info', `Request delay changed to ${this.config.requestDelay}ms`)
  }

  setDownloadSpeedLimit(kbps: number): void {
    this.downloader.setDownloadSpeedLimit(kbps)
    this.config.downloadSpeedLimit = Math.max(0, Math.round(kbps || 0))
    this.log('info', `Download speed limit changed to ${this.config.downloadSpeedLimit}KB/s`)
  }

  getStats(): CrawlStats {
    return {
      ...this.stats,
      currentUrl: this.stats.currentUrl,
      downloadSpeed: this.downloader.speed
    }
  }

  isPaused(): boolean {
    return this.paused
  }

  getOutputDir(): string {
    return this.project.outputDir
  }

  /* ---- Private methods ---- */

  private async processQueue(): Promise<void> {
    const promises: Promise<void>[] = []

    while (!this.cancelled) {
      if (this.paused) {
        await this.delay(500)
        continue
      }

      if (this.queue.isEmpty() && this.activeCount === 0) break
      if (this.queue.isEmpty()) {
        await this.delay(100)
        continue
      }

      // Fill up to concurrency limit (read dynamically so live changes take effect)
      while (this.activeCount < this.config.concurrency && !this.queue.isEmpty() && !this.paused && !this.cancelled) {
        const item = this.queue.dequeue()
        if (!item) break

        this.activeCount++
        const p = this.processUrl(item).finally(() => {
          this.activeCount--
        })
        promises.push(p)
      }

      await this.delay(50)
    }

    // Wait for all in-flight downloads
    await Promise.allSettled(promises)
  }

  private async processUrl(item: { url: string; parentUrl: string | null; depth: number; type: ResourceType }): Promise<void> {
    const { url: rawUrl, depth, type } = item
    // Canonicalize: strip social tracking params (fbclid/gclid/…) so every
    // saved file uses a clean path and the same page is never crawled twice under
    // different param values.
    const url = this.cloaking.stripMetaParams(rawUrl)
    this.stats.currentUrl = url
    this.emitStats()

    // A client-side gate's decision endpoint is an API, not a page: never crawl
    // it (a GET returns the hidden page for some visitors and a 403 for others,
    // which otherwise looks like a cloaked page of its own).
    if (this.isGateEndpoint(url)) {
      this.stateManager.updateUrlStatus(this.project.id, url, 'skipped', undefined, undefined, undefined, 'gate-endpoint')
      this.stats.skippedUrls++
      return
    }

    if (this.hasReachedPageLimit() && this.isPageResource(type)) {
      this.stateManager.updateUrlStatus(this.project.id, url, 'skipped', undefined, undefined, undefined, 'page-limit-reached')
      this.stats.skippedUrls++
      return
    }

    // Check robots.txt
    if (this.config.respectRobotsTxt && !this.robots.isAllowed(url)) {
      this.log('debug', `Blocked by robots.txt: ${url}`)
      this.stateManager.updateUrlStatus(this.project.id, url, 'skipped', undefined, undefined, undefined, 'robots.txt')
      this.stats.skippedUrls++
      return
    }

    // Check filters
    if (!this.filter.shouldCrawl(url, depth, this.hiddenAssets.has(url))) {
      this.stateManager.updateUrlStatus(this.project.id, url, 'skipped', undefined, undefined, undefined, 'filtered')
      this.stats.skippedUrls++
      return
    }

    try {
      let htmlContent: string | null = null
      let buffer: Buffer
      let contentType: string
      let responseHeaders: Record<string, string> = {}
      let hiddenFetch: HiddenFetch | null = null
      /** The normally fetched page as the server sent it (renderer only). */
      let normalSource: string | null = null

      // Incremental mode: conditional request for previously completed URLs
      let extraHeaders: Record<string, string> | undefined
      if (this.project.schedule?.incrementalOnly === true) {
        const validators = this.stateManager.getUrlValidators(this.project.id, url)
        if (validators && validators.status === 'completed') {
          if (validators.etag) {
            extraHeaders = { 'If-None-Match': validators.etag }
          } else if (validators.lastModified) {
            extraHeaders = { 'If-Modified-Since': validators.lastModified }
          }
        }
      }

      // --- Cloaking identity ------------------------------------------------
      // With the `meta` strategy every HTML page is fetched straight away as a
      // Meta-app visitor. Otherwise it is fetched normally here and checked
      // against every Meta identity further down. Static assets are never
      // cloaked, so they keep the normal identity.
      const isHtmlPage = type === 'html' || type === 'other'
      const useMeta = isHtmlPage && this.cloaking.shouldUseMeta(url)
      const metaProfile = useMeta ? this.cloaking.profileFor(url) : null
      const metaHeaders = metaProfile ? this.cloaking.getMetaHeaders(metaProfile) : {}
      const fetchUrl = metaProfile ? this.cloaking.buildMetaUrl(url, metaProfile) : url
      const fetchReferer = metaHeaders.Referer
      const mergedHeaders: Record<string, string> = { ...metaHeaders, ...(extraHeaders || {}) }

      // Use JS renderer for HTML pages if enabled
      if (this.renderer && isHtmlPage) {
        const rendered = await this.renderer.render(
          fetchUrl,
          this.config.jsRenderWaitTime,
          fetchReferer,
          metaProfile?.userAgent,
          metaProfile?.device,
          { watchLogic: !!metaProfile }
        )
        // Any decision endpoint the page called is an API, not a page: record
        // it at once, before its URL is discovered and enqueued below.
        for (const ep of rendered?.gateEndpoints ?? []) this.registerGateEndpoint(ep)
        // A URL without an extension may turn out to be a stylesheet, script,
        // JSON or image (e.g. fonts.googleapis.com/css?family=…). Chrome shows
        // those wrapped in an HTML page, which must not be saved as the file or
        // checked for cloaking: fetch it as a plain file instead.
        const servedType = (rendered?.headers['content-type'] ?? '').toLowerCase()
        if (rendered && (!servedType || servedType.includes('html'))) {
          htmlContent = rendered.html
          buffer = Buffer.from(rendered.html, 'utf-8')
          contentType = 'text/html'
          responseHeaders = rendered.headers
          if (metaProfile) {
            hiddenFetch = {
              finalUrl: rendered.finalUrl,
              redirects: rendered.redirects,
              headers: rendered.headers,
              resources: rendered.resources,
              sourceHtml: rendered.sourceHtml,
              trace: rendered.trace,
              gateDocument: rendered.gateDocument,
              gateCall: rendered.gateCall
            }
          } else {
            normalSource = rendered.sourceHtml
          }
          // Remember a gate's decision endpoint before its URL is enqueued below.
          if (rendered.gateCall) this.registerGateEndpoint(rendered.gateCall.url)

          // Process dynamically discovered resources
          for (const res of rendered.resources) {
            this.enqueueUrl(res, url, depth, guessResourceType(res))
          }
        } else {
          // Fallback to static download
          const result = await this.downloader.download(fetchUrl, mergedHeaders)
          if (result.notModified) {
            this.stats.skippedUrls++
            this.log('debug', `Unchanged (304): ${url}`)
            this.emitStats()
            return
          }
          if (!result.success) {
            this.handleFailure(url, result.error || 'Download failed')
            return
          }
          contentType = result.contentType
          responseHeaders = result.headers

          // Large binaries stream to disk without touching memory
          const streamedPath = this.downloader.takeStreamedFile(fetchUrl)
          if (streamedPath) {
            await this.saveStreamedFile(url, streamedPath, contentType, result, responseHeaders)
            return
          }

          buffer = await this.downloader.getBuffer(fetchUrl)
        }
      } else {
        // Static download
        const result = await this.downloader.download(fetchUrl, mergedHeaders)
        if (result.notModified) {
          this.stats.skippedUrls++
          this.log('debug', `Unchanged (304): ${url}`)
          this.emitStats()
          return
        }
        if (!result.success) {
          this.handleFailure(url, result.error || 'Download failed')
          return
        }
        contentType = result.contentType
        responseHeaders = result.headers

        // Large binaries stream to disk without touching memory
        const streamedPath = this.downloader.takeStreamedFile(fetchUrl)
        if (streamedPath) {
          await this.saveStreamedFile(url, streamedPath, contentType, result, responseHeaders)
          return
        }

        buffer = await this.downloader.getBuffer(fetchUrl)
      }

      // Per-page cloaking check: every HTML page fetched normally is also opened
      // as each Meta-app visitor (Facebook / Instagram / Messenger, iPhone /
      // Android / desktop) until one shows a different page. The identity that
      // revealed a cloak on a site is tried first on that site's later pages.
      // When a version differs, or the normal page looks like a placeholder or
      // carries client-side cloaking JS, the Meta version is the one mirrored.
      //
      // Cloaking software also leaves markers (headers such as
      // `x-…: cloak_fallback`, `Vary: CF-IPCountry`, TDS scripts). When markers
      // prove a cloak but no identity reveals it, the page is still recorded as
      // cloaked, with what blocked it (usually the visitor's country).
      let prefetchedNormal: PrefetchedNormal | null = null
      let unrevealed: { html: string; sourceHtml: string | null; markers: CloakMarker[]; checked: string[] } | null = null
      if (
        !useMeta &&
        this.cloaking.isActive &&
        contentType.includes('html')
      ) {
        const normalHtml = htmlContent ?? buffer.toString('utf-8')
        const markers = CloakingManager.findMarkers(responseHeaders, normalHtml)
        const search = normalHtml ? await this.findMetaVariant(url, normalHtml) : null
        const found = search?.hit ?? null
        if (!found && search && CloakingManager.markersConfirmCloaking(markers)) {
          unrevealed = { html: normalHtml, sourceHtml: normalSource, markers, checked: search.checked }
        }
        if (found) {
          this.log(
            'info',
            found.differs
              ? `Cloaking detected for ${found.profile.label}: ${url}`
              : `Cloaking placeholder/signals detected, using ${found.profile.label} version: ${url}`
          )
          prefetchedNormal = {
            html: normalHtml,
            sourceHtml: normalSource,
            headers: responseHeaders,
            detectedBy: found.differs ? 'per-page' : 'safety-net',
            profile: found.profile,
            profilesChecked: search?.checked ?? [],
            markers
          }
          htmlContent = found.variant.htmlContent
          buffer = found.variant.buffer
          contentType = found.variant.contentType
          responseHeaders = found.variant.headers
          hiddenFetch = {
            finalUrl: found.variant.finalUrl ?? url,
            redirects: found.variant.redirects ?? [],
            headers: found.variant.headers,
            resources: found.variant.resources,
            sourceHtml: found.variant.sourceHtml ?? null,
            trace: found.variant.trace ?? null,
            gateDocument: found.variant.gateDocument ?? null,
            gateCall: found.variant.gateCall ?? null
          }
          if (hiddenFetch.gateCall) this.registerGateEndpoint(hiddenFetch.gateCall.url)
          if (found.differs) {
            this.allowHiddenAssets(found.variant.htmlContent, hiddenFetch, url, depth)
          }
          for (const res of found.variant.resources) {
            this.enqueueUrl(res, url, depth, guessResourceType(res))
          }
        }
      }

      // MIME filter
      if (!this.filter.shouldDownloadByMime(contentType)) {
        this.stateManager.updateUrlStatus(this.project.id, url, 'skipped', undefined, undefined, undefined, 'mime-filtered')
        this.stats.skippedUrls++
        this.downloader.discardBuffer(fetchUrl)
        return
      }

      const shouldPersist = this.filter.shouldPersist(url, contentType)

      // Still parse HTML/CSS/JS for discovery, but do not save files excluded by extension filters.
      if (!shouldPersist) {
        this.stateManager.updateUrlStatus(this.project.id, url, 'skipped', undefined, contentType, buffer.length, 'extension-filtered')
        this.stats.skippedUrls++

        if (!htmlContent) {
          htmlContent = contentType.includes('html') ? buffer.toString('utf-8') : null
        }

        const discoveredUrls = this.parseContent(url, buffer, contentType, htmlContent)
        this.downloader.discardBuffer(fetchUrl)
        for (const discovered of discoveredUrls) {
          this.enqueueUrl(discovered.url, url, depth)
        }

        this.emitStats()
        return
      }

      // Determine local path and save
      const localPath = urlToFilePath(url)
      const savedPath = await this.storage.save(localPath, buffer, contentType, url)
      this.storage.register(url, savedPath)
      this.savedContentTypes.set(url, contentType)

      // Update state
      this.stateManager.updateUrlStatus(
        this.project.id,
        url,
        'completed',
        savedPath,
        contentType,
        buffer.length,
        undefined,
        responseHeaders['etag'] || undefined,
        responseHeaders['last-modified'] || undefined
      )

      // Update stats
      this.stats.downloadedUrls++
      this.stats.filesDownloaded++
      this.stats.totalBytes += buffer.length
      const resourceType = guessResourceType(url, contentType)
      const typeStats = this.stats.byType[resourceType] || { count: 0, bytes: 0 }
      this.stats.byType[resourceType] = {
        count: typeStats.count + 1,
        bytes: typeStats.bytes + buffer.length
      }

      // Parse for more URLs
      if (!htmlContent) {
        htmlContent = contentType.includes('html') ? buffer.toString('utf-8') : null
      }

      const discoveredUrls = this.parseContent(url, buffer, contentType, htmlContent)
      for (const discovered of discoveredUrls) {
        this.enqueueUrl(discovered.url, url, depth, discovered.type)
      }

      if (htmlContent && this.cloaking.saveVariants) {
        await this.captureVariants(url, depth, savedPath, htmlContent, metaProfile, prefetchedNormal, hiddenFetch)
      }
      if (unrevealed) {
        // The safe page's own scripts often hold the client-side cloak.
        this.allowLogicScripts(unrevealed.sourceHtml || unrevealed.html, url, url, depth)
        await this.recordUnrevealedCloak(url, savedPath, responseHeaders, unrevealed)
      }

      this.emitStats()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.handleFailure(url, message)
    }
  }

  private parseContent(
    url: string,
    buffer: Buffer,
    contentType: string,
    htmlContent: string | null
  ): DiscoveredUrl[] {
    const content = htmlContent ?? buffer.toString('utf-8')
    const mime = contentType.split(';')[0].trim().toLowerCase()

    if (mime.includes('html')) {
      return parseHtml(content, url)
    }
    if (mime.includes('css')) {
      return parseCss(content, url)
    }
    if (mime.includes('javascript')) {
      return parseJs(content, url)
    }
    if (mime.includes('svg')) {
      return parseSvg(content, url)
    }

    return []
  }

  private enqueueUrl(rawUrl: string, parentUrl: string, parentDepth: number, discoveredType?: ResourceType): void {
    // Strip social tracking params (fbclid/gclid/…) from every discovered link so
    // the queue and storage hold canonical URLs. The social param is re-added at
    // fetch time for HTML pages, so we still reach the premium variant.
    const url = this.cloaking.stripMetaParams(rawUrl)
    const type = discoveredType || guessResourceType(url)
    const depth = type === 'html' ? parentDepth + 1 : parentDepth

    if (this.hasReachedPageLimit() && this.isPageResource(type)) {
      return
    }

    const added = this.queue.enqueue({
      url,
      parentUrl,
      depth,
      priority: 0,
      type,
      retries: 0
    })

    if (added) {
      this.stateManager.addUrl(this.project.id, url, parentUrl, depth)
      this.stats.totalUrls++
      this.emitEvent('url-queued', { url, depth, type })
    }
  }

  /**
   * Open a page as each Meta-app visitor in turn and compare it with the
   * normal version. Returns the first identity whose page differs. When none
   * differs but the normal page looks like a placeholder or carries cloaking
   * JS, returns the first identity's version instead (`differs: false`).
   */
  /**
   * Whether the site cloaks at all, decided from its entry page. Used only by
   * cloaking-mode projects, which refuse a plain site. Confirmed when the page
   * calls a client-side decision gate, the server carries cloaking markers, or a
   * Meta identity reveals a different page. Geo-gated cloaks may need a proxy for
   * the target country to reveal, so a site may read as "not cloaking" without one.
   */
  private async precheckCloaking(): Promise<boolean> {
    const url = this.cloaking.stripMetaParams(this.project.url)
    try {
      let html: string | null = null
      let headers: Record<string, string> = {}
      let gate = false
      if (this.renderer) {
        const r = await this.renderer.render(url, this.config.jsRenderWaitTime, undefined, undefined, undefined, {
          watchLogic: false
        })
        if (r) {
          const servedType = (r.headers['content-type'] ?? '').toLowerCase()
          if (!servedType || servedType.includes('html')) {
            html = r.html
            headers = r.headers
            gate = !!r.gateCall || r.gateEndpoints.length > 0
          }
        }
      }
      if (!html) {
        const d = await this.downloader.download(url, {})
        if (d.success) {
          html = (await this.downloader.getBuffer(url)).toString('utf-8')
          headers = d.headers
        }
      }
      if (!html || this.cancelled) return false
      if (gate) return true
      if (CloakingManager.markersConfirmCloaking(CloakingManager.findMarkers(headers, html))) return true
      const search = await this.findMetaVariant(url, html)
      return !!search?.hit
    } catch {
      return false
    }
  }

  private async findMetaVariant(
    url: string,
    normalHtml: string
  ): Promise<{
    hit: { profile: SocialProfile; variant: HtmlVariant; differs: boolean } | null
    checked: string[]
  }> {
    const suspicious =
      this.cloaking.isSuspiciousPlaceholder(normalHtml) || this.cloaking.hasCloakingSignals(normalHtml)
    const checked: string[] = []
    let fallback: { profile: SocialProfile; variant: HtmlVariant } | null = null

    for (const profile of this.cloaking.profilesFor(url)) {
      if (this.cancelled) break
      const variant = await this.fetchHtmlVariant(url, profile).catch(() => null)
      checked.push(profile.id)
      if (!variant?.htmlContent) continue
      fallback ??= { profile, variant }
      if (CloakingManager.isCloaked(normalHtml, variant.htmlContent)) {
        this.cloaking.recordWinner(url, profile.id)
        return { hit: { profile, variant, differs: true }, checked }
      }
    }

    if (suspicious && fallback) return { hit: { ...fallback, differs: false }, checked }
    return { hit: null, checked }
  }

  /**
   * Record a page whose markers prove cloaking although every Meta identity
   * got the same page, and say once per site what is needed to reveal it.
   */
  private async recordUnrevealedCloak(
    url: string,
    mirrorPath: string,
    headers: Record<string, string>,
    found: { html: string; sourceHtml: string | null; markers: CloakMarker[]; checked: string[] }
  ): Promise<void> {
    try {
      const visitorCountry = await this.visitorCountry(url, headers)
      const origin = new URL(url).origin
      if (!this.unrevealedOrigins.has(origin)) {
        this.unrevealedOrigins.add(origin)
        this.log(
          'warn',
          `Cloaking detected on ${origin} but the hidden page was not revealed ` +
            `(${found.markers.map((m) => m.detail).join('; ')}). ${unrevealedHint(found.markers, visitorCountry)}`
        )
      }
      this.log('info', `Cloaked page (not revealed): ${url}`, url)
      if (!this.cloaking.saveVariants) return
      await this.variants.recordUnrevealed({
        url,
        normalHtml: found.html,
        normalSourceHtml: found.sourceHtml,
        normalTrace: await this.watchNormalPage(url),
        markers: found.markers,
        visitorCountry,
        profilesChecked: found.checked,
        mirrorPath
      })
    } catch (err) {
      this.log('warn', `Could not record cloaking evidence for ${url}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /**
   * The country the site sees this crawl coming from. Only Cloudflare sites
   * report it (via /cdn-cgi/trace); goes through the configured proxy, so it
   * also shows whether the proxy's country is the one being used.
   */
  private async visitorCountry(url: string, headers: Record<string, string>): Promise<string | null> {
    let origin: string
    try {
      origin = new URL(url).origin
    } catch {
      return null
    }
    if (this.countryByOrigin.has(origin)) return this.countryByOrigin.get(origin) ?? null
    let country: string | null = null
    const isCloudflare = !!headers['cf-ray'] || /cloudflare/i.test(headers['server'] ?? '')
    if (isCloudflare) {
      try {
        const trace = (await this.downloader.getBuffer(`${origin}/cdn-cgi/trace`)).toString('utf-8')
        country = trace.match(/^loc=([A-Z]{2})$/m)?.[1] ?? null
      } catch { /* trace not reachable */ }
    }
    this.countryByOrigin.set(origin, country)
    return country
  }

  /**
   * Fetch a single HTML page as one visitor: a Meta profile (its trigger
   * params, Referer, User-Agent and device), or the normal identity when
   * `profile` is null. Prefers the JS renderer so client-side cloaks are seen.
   */
  private async fetchHtmlVariant(url: string, profile: SocialProfile | null): Promise<HtmlVariant | null> {
    const variantUrl = profile ? this.cloaking.buildMetaUrl(url, profile) : url
    const headers = profile ? this.cloaking.getMetaHeaders(profile) : {}

    if (this.renderer) {
      const rendered = await this.renderer.render(
        variantUrl,
        this.config.jsRenderWaitTime,
        profile?.referer,
        profile?.userAgent,
        profile?.device,
        { watchLogic: !!profile }
      )
      for (const ep of rendered?.gateEndpoints ?? []) this.registerGateEndpoint(ep)
      if (rendered) {
        return {
          htmlContent: rendered.html,
          buffer: Buffer.from(rendered.html, 'utf-8'),
          contentType: 'text/html',
          headers: rendered.headers,
          resources: rendered.resources,
          finalUrl: rendered.finalUrl,
          redirects: rendered.redirects,
          sourceHtml: rendered.sourceHtml,
          trace: rendered.trace,
          gateDocument: rendered.gateDocument,
          gateCall: rendered.gateCall
        }
      }
    }

    const result = await this.downloader.download(variantUrl, headers)
    if (!result.success) return null

    let buffer: Buffer
    const streamedPath = this.downloader.takeStreamedFile(variantUrl)
    if (streamedPath) {
      const { readFile } = await import('node:fs/promises')
      buffer = await readFile(streamedPath)
      await unlink(streamedPath).catch(() => {})
    } else {
      buffer = await this.downloader.getBuffer(variantUrl)
    }
    return {
      htmlContent: result.contentType.includes('html') ? buffer.toString('utf-8') : '',
      sourceHtml: result.contentType.includes('html') ? buffer.toString('utf-8') : null,
      buffer,
      contentType: result.contentType,
      headers: result.headers,
      resources: []
    }
  }

  /**
   * Store the normal and Meta versions of a page separately under
   * `_cloaking/<host>/` when they really differ, with comparison evidence.
   * The main mirror keeps the Meta version it already saved.
   */
  private async captureVariants(
    url: string,
    depth: number,
    mirrorPath: string,
    alternateHtml: string,
    metaProfile: SocialProfile | null,
    prefetchedNormal: PrefetchedNormal | null,
    hiddenFetch: HiddenFetch | null
  ): Promise<void> {
    try {
      let normalHtml: string | null = null
      let normalSourceHtml: string | null = null
      let normalHeaders: Record<string, string> = {}
      let normalResources: string[] = []
      let detectedBy: DetectionSource
      let profile: SocialProfile
      let profilesChecked: string[]

      if (prefetchedNormal !== null) {
        normalHtml = prefetchedNormal.html
        normalSourceHtml = prefetchedNormal.sourceHtml
        normalHeaders = prefetchedNormal.headers
        detectedBy = prefetchedNormal.detectedBy
        profile = prefetchedNormal.profile
        profilesChecked = prefetchedNormal.profilesChecked
      } else if (metaProfile) {
        detectedBy = 'meta-strategy'
        profile = metaProfile
        profilesChecked = [metaProfile.id]
        const normal = await this.fetchHtmlVariant(url, null)
        normalHtml = normal?.htmlContent || null
        normalSourceHtml = normal?.sourceHtml ?? null
        normalHeaders = normal?.headers ?? {}
        normalResources = normal?.resources ?? []
      } else {
        return
      }
      if (!normalHtml) return

      const comparison = CloakingManager.compare(normalHtml, alternateHtml)
      if (!comparison.cloaked) {
        this.log('debug', `Variants match, not stored separately: ${url}`)
        return
      }

      const normalAssets = [...new Set([
        ...this.assetUrls(normalHtml, url),
        ...normalResources.map((r) => this.cloaking.stripMetaParams(r))
      ])]
      // When a client-side gate wrote the page, its reply is the hidden page
      // exactly as the server sent it; the rendered DOM and the main-document
      // response (the safe page) are not. Prefer the gate's HTML everywhere.
      const gateDoc = hiddenFetch?.gateDocument ?? null
      const alternateExact = gateDoc ?? alternateHtml
      const alternateAssets = this.assetUrls(alternateExact, hiddenFetch?.finalUrl || url)
      // Download what the normal variant needs so it also renders offline.
      for (const asset of normalAssets) {
        this.enqueueUrl(asset, url, depth)
      }
      // And everything the hidden page loads, from any domain.
      this.allowHiddenAssets(alternateExact, hiddenFetch, url, depth)
      // The normal (safe) page's scripts from other domains too: a client-side
      // cloak usually lives there, deciding who is sent to the hidden page.
      this.allowLogicScripts(normalSourceHtml || normalHtml, url, url, depth)

      const rec = await this.variants.record({
        url,
        normalHtml,
        alternateHtml,
        normalSourceHtml,
        alternateSourceHtml: gateDoc ?? hiddenFetch?.sourceHtml ?? null,
        alternateResources: (hiddenFetch?.resources ?? []).map((r) => this.cloaking.stripMetaParams(r)),
        alternateTrace: hiddenFetch?.trace ?? null,
        normalTrace: await this.watchNormalPage(url),
        gateCall: hiddenFetch?.gateCall ?? null,
        comparison,
        detectedBy,
        revealedBy: { id: profile.id, label: profile.label },
        profilesChecked,
        markers: prefetchedNormal?.markers ?? [],
        navigation: hiddenFetch
          ? { finalUrl: hiddenFetch.finalUrl, redirects: hiddenFetch.redirects, headers: hiddenFetch.headers }
          : null,
        normalAssets,
        alternateAssets,
        mirrorPath,
        mirrorVariant: 'alternate'
      })
      this.log(
        'info',
        `Cloaked page stored as separate variants via ${profile.label} (${comparison.signals.map((s) => s.kind).join(', ')}): ${url}`,
        url
      )
      this.emitEvent('cloaked-page', { url, normalPath: rec.normalPath, alternatePath: rec.alternatePath })

      await this.probeConditions(url, profile, normalHtml, alternateHtml, normalHeaders, hiddenFetch)
    } catch (err) {
      this.log('warn', `Could not store cloaking variants for ${url}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /**
   * Queue every file a hidden page loads (scripts, styles, images, fonts,
   * media), whatever its domain, so the hidden page and its logic work
   * offline. Pages and API calls are left out.
   */
  private allowHiddenAssets(html: string, hidden: HiddenFetch | null, pageUrl: string, depth: number): void {
    const base = hidden?.finalUrl || pageUrl
    // Types from the HTML itself where known: a <script src> is a script even
    // when its URL has no .js extension.
    const candidates = new Map<string, ResourceType>()
    for (const d of parseHtml(html, base)) {
      candidates.set(this.cloaking.stripMetaParams(d.url), d.type)
    }
    for (const r of hidden?.resources ?? []) {
      const u = this.cloaking.stripMetaParams(r)
      if (!candidates.has(u)) candidates.set(u, guessResourceType(u))
    }
    // Files only named inside the page's scripts (e.g. a random image pool).
    for (const r of absoluteUrls(html)) {
      const u = this.cloaking.stripMetaParams(r)
      if (!candidates.has(u)) candidates.set(u, guessResourceType(u))
    }
    let added = 0
    for (const [asset, type] of candidates) {
      if (added >= MAX_HIDDEN_ASSETS) break
      if (type === 'html' || type === 'other') continue
      // Ads, analytics and trackers are not part of the page: leave them out.
      if (isThirdPartyTracker(asset)) continue
      if (!this.hiddenAssets.has(asset)) {
        this.hiddenAssets.add(asset)
        added++
      }
      this.enqueueUrl(asset, pageUrl, depth, type)
    }
  }

  /**
   * Work out a site's cloaking conditions on its first cloaked page: visit it
   * again changing one thing at a time and see when the hidden page stops
   * coming back. Writes `_cloaking/<host>/evidence/conditions-found.json`.
   */
  /**
   * Visit a cloaked page's normal (safe) version once more with the runtime
   * watch, as an ordinary phone browser (not a Meta app), and swipe it. On a
   * client-side cloak the code that decides who is sent to the hidden page
   * runs here, and swipe code often lives on this page too. Only cloaked
   * pages get this extra visit; null without the JS renderer.
   */
  /** Record a gate's decision endpoint (origin + path) so it is not crawled as a page. */
  private registerGateEndpoint(endpointUrl: string): void {
    const key = this.gateEndpointKey(endpointUrl)
    if (key) this.gateEndpoints.add(key)
  }

  /** Is this URL a known gate decision endpoint (ignoring its query)? */
  private isGateEndpoint(url: string): boolean {
    const key = this.gateEndpointKey(url)
    return !!key && this.gateEndpoints.has(key)
  }

  private gateEndpointKey(url: string): string | null {
    try {
      const u = new URL(url)
      return `${u.origin}${u.pathname}`
    } catch {
      return null
    }
  }

  private async watchNormalPage(url: string): Promise<RuntimeTrace | null> {
    if (!this.renderer || this.cancelled) return null
    try {
      const watched = await this.renderer.render(
        url,
        this.config.jsRenderWaitTime,
        undefined,
        PLAIN_UA.ios,
        'ios',
        { watchLogic: true, isolated: true }
      )
      return watched?.trace ?? null
    } catch {
      return null
    }
  }

  private async probeConditions(
    url: string,
    profile: SocialProfile,
    normalHtml: string,
    hiddenHtml: string,
    normalHeaders: Record<string, string>,
    hiddenFetch: HiddenFetch | null
  ): Promise<void> {
    if (this.config.cloaking?.probeConditions === false || this.cancelled) return
    let host: string
    try {
      host = new URL(url).hostname
    } catch {
      return
    }
    if (this.probedHosts.has(host)) return
    this.probedHosts.add(host)

    try {
      const proxyActive = !!this.config.proxy?.host
      const specs = planProbe(profile, { proxyActive, hasBrowser: !!this.renderer })
      this.log('info', `Cloaking: working out the conditions on ${url} (${specs.length} test visits)…`, url)
      const results: Array<{ spec: ProbeTestSpec; fetch: ProbeFetch }> = []
      for (const spec of specs) {
        if (this.cancelled) return
        results.push({ spec, fetch: await this.runProbeTest(url, spec) })
      }
      const directCountry = proxyActive ? (await checkDirect()).country : this.proxyCountry
      const report = interpretProbe({
        url,
        profile,
        normalHtml,
        hiddenHtml,
        normalHeaders,
        hiddenHeaders: hiddenFetch?.headers ?? {},
        hiddenNavigation: hiddenFetch ? { finalUrl: hiddenFetch.finalUrl, redirects: hiddenFetch.redirects } : null,
        results,
        proxyCountry: proxyActive ? this.proxyCountry : null,
        directCountry
      })
      // Client-side gate (vg.js-style): read the server's rules by replaying
      // its own request to the decision endpoint, one change at a time.
      const gate = hiddenFetch?.gateCall ?? null
      let gateProbe: GateProbeReport | null = null
      if (gate && !this.cancelled) {
        const cases = planGateProbe(profile, { proxyActive })
        const gateResults: GateProbeResult[] = []
        for (const c of cases) {
          if (this.cancelled) break
          gateResults.push(await runGateCase(gate.url, gate.method, gate.requestBody, c, this.config.proxy))
        }
        gateProbe = interpretGateProbe(gate.url, gate.method, gateResults, cases, {
          proxy: proxyActive ? this.proxyCountry : null,
          direct: directCountry
        })
      }
      const path = posix.join(evidenceDir(host), 'conditions-found.json')
      // A reliable gate probe (vg.js-style) tells us the server's decision
      // rules even when the page-level probe could not reproduce the hidden
      // page in the browser (e.g. the site shows it only once per visitor).
      const stripQuery = (u: string): string => {
        try { return new URL(u).origin + new URL(u).pathname } catch { return u.split('?')[0] }
      }
      let finalReport = report
      if (gateProbe && gateProbe.reliable) {
        const gateRule = `Gate at ${stripQuery(gateProbe.endpoint)}: ${gateProbe.rule}`
        finalReport = {
          ...report,
          rule: report.reliable ? report.rule : gateRule,
          cloakingSide: report.cloakingSide === 'unknown' ? 'server' : report.cloakingSide,
          reliable: report.reliable || gateProbe.reliable
        }
        if (finalReport.cloakingSide === 'server' && report.cloakingSide === 'unknown') {
          finalReport.sideReasons = [
            ...report.sideReasons,
            `The page calls a same-origin decision endpoint (${stripQuery(gateProbe.endpoint)}) that returns different HTML for different visitors.`
          ]
        }
      }
      await this.storage.save(path, Buffer.from(JSON.stringify({ ...finalReport, gateProbe }, null, 2), 'utf-8'))
      this.log(
        finalReport.reliable ? 'info' : 'warn',
        `Cloaking conditions for ${host}: ${finalReport.rule} | side: ${finalReport.cloakingSide} | ${finalReport.decisionPoint}` +
          (finalReport.reliable ? '' : ' (not reliable, see notes)') + ` | ${path}`,
        url
      )
    } catch (err) {
      this.log('warn', `Could not work out cloaking conditions for ${url}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** One test visit: a fresh browser profile, or a raw request with fresh cookies. */
  private async runProbeTest(url: string, spec: ProbeTestSpec): Promise<ProbeFetch> {
    const target = spec.profile ? this.cloaking.buildMetaUrl(url, spec.profile) : url
    const empty: ProbeFetch = { html: null, headers: {}, finalUrl: target, redirects: [] }
    if (spec.channel === 'browser' && this.renderer) {
      const r = await this.renderer
        .render(
          target,
          this.config.jsRenderWaitTime,
          spec.profile?.referer || undefined,
          spec.profile?.userAgent,
          spec.profile?.device,
          { isolated: true, javascript: spec.javascript }
        )
        .catch(() => null)
      return r ? { html: r.html, headers: r.headers, finalUrl: r.finalUrl, redirects: r.redirects } : empty
    }
    // A new downloader each time: no cookies from earlier visits.
    const downloader = new Downloader({
      ...this.config,
      retries: 1,
      requestDelay: 0,
      proxy: spec.proxy ? this.config.proxy : undefined
    })
    const headers: Record<string, string> = {}
    if (spec.profile?.userAgent) headers['User-Agent'] = spec.profile.userAgent
    if (spec.profile?.referer) headers.Referer = spec.profile.referer
    try {
      const res = await downloader.download(target, headers)
      if (!res.success) return { ...empty, headers: res.headers ?? {} }
      const streamed = downloader.takeStreamedFile(target)
      let buffer: Buffer
      if (streamed) {
        const { readFile } = await import('node:fs/promises')
        buffer = await readFile(streamed)
        await unlink(streamed).catch(() => {})
      } else {
        buffer = await downloader.getBuffer(target)
      }
      return { html: buffer.toString('utf-8'), headers: res.headers, finalUrl: target, redirects: [] }
    } catch {
      return empty
    }
  }

  /**
   * Say in the log whether this crawl goes through a proxy, and whether that
   * proxy works (its IP and country), before any page is fetched.
   */
  private async logProxyStatus(): Promise<void> {
    const proxy = this.config.proxy
    if (!proxy?.host) {
      this.log('info', 'Proxy: off, using the direct internet connection')
      return
    }
    const result = await checkProxy(proxy)
    this.proxyCountry = result.country
    this.log(result.ok ? 'info' : 'warn', describeProxyCheck(proxy, result))
  }

  /**
   * Queue a page's `<script src>` files from any domain (except ad / analytics
   * trackers), so the cloaking logic is cloned wherever it is hosted.
   */
  private allowLogicScripts(html: string, baseUrl: string, pageUrl: string, depth: number): void {
    for (const src of externalScripts(html, baseUrl)) {
      const asset = this.cloaking.stripMetaParams(src)
      if (isThirdPartyTracker(asset)) continue
      this.hiddenAssets.add(asset)
      this.enqueueUrl(asset, pageUrl, depth, 'js')
    }
  }

  /** Non-page resources (images, CSS, JS, fonts, …) referenced by an HTML document. */
  private assetUrls(html: string, pageUrl: string): string[] {
    const urls = parseHtml(html, pageUrl)
      .filter((d) => d.type !== 'html')
      .map((d) => this.cloaking.stripMetaParams(d.url))
    return [...new Set(urls)]
  }

  /** Rewrite variant pages for offline viewing and write the evidence files. */
  private async finalizeVariants(): Promise<void> {
    if (this.variants.size === 0) return
    try {
      const lookup = (u: string): string | null =>
        this.storage.getLocalPath(this.cloaking.stripMetaParams(u))
      const cloakingScripts = await this.variants.writeLogic(lookup)
      if (!this.cancelled) {
        await this.variants.buildSiteTrees(lookup)
      }
      if (cloakingScripts > 0) {
        this.log('info', `Cloaking: ${cloakingScripts} cloaking script(s) found and copied to the logic folder`)
      }
      const dirs = await this.variants.writeEvidence(
        this.cloaking.describeConditions(this.config.userAgent),
        this.project.url
      )
      this.log(
        'info',
        `Cloaking: ${this.variants.revealedCount} page(s) revealed (normal + alternate), ` +
          `${this.variants.unrevealedCount} cloaked but not revealed; evidence in ${dirs.join(', ')}`
      )
    } catch (err) {
      this.log('warn', `Could not write cloaking evidence: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  private async rewriteAllUrls(): Promise<void> {
    this.log('info', 'Rewriting URLs for offline browsing...')
    // Canonicalize every looked-up URL by stripping social tracking params, so
    // links that still carry fbclid/gclid resolve to the canonical saved file.
    const lookup = (url: string): string | null =>
      this.storage.getLocalPath(this.cloaking.stripMetaParams(url))
    const { readFile } = await import('node:fs/promises')
    const { join } = await import('node:path')

    let rewrittenCount = 0
    for (const [url, localPath] of this.storage.getAllMappings()) {
      const mime = this.savedContentTypes.get(url) || ''
      const isHtml = mime.includes('html') || /\.x?html?$/i.test(localPath)
      const isCss = mime.includes('css') || /\.css$/i.test(localPath)
      if (!isHtml && !isCss) continue

      try {
        // Mappings store output-root-relative paths; resolve before reading.
        const absoluteFile = join(this.storage.root, localPath)
        const content = await readFile(absoluteFile, 'utf-8')
        const rewritten = isHtml
          ? rewriteHtml(content, url, lookup)
          : rewriteCss(content, url, lookup)

        if (rewritten !== null && rewritten !== content) {
          await this.storage.save(localPath, Buffer.from(rewritten, 'utf-8'))
          rewrittenCount++
        }
      } catch { /* skip unreadable file */ }
    }

    // Free memory
    this.savedContentTypes.clear()
    this.log('info', `URL rewriting complete (${rewrittenCount} files updated)`)
  }

  private handleFailure(url: string, error: string): void {
    this.stats.failedUrls++
    this.stateManager.updateUrlStatus(this.project.id, url, 'failed', undefined, undefined, undefined, error)
    this.log('error', `Failed: ${url} — ${error}`)
    this.emitStats()
  }

  /**
   * Move a streamed large binary into the output directory. Streamed files
   * are non-text by construction, so there is nothing to parse for link
   * discovery — MIME/extension filters still apply.
   */
  private async saveStreamedFile(
    url: string,
    tempPath: string,
    contentType: string,
    result: DownloadResult,
    responseHeaders: Record<string, string>
  ): Promise<void> {
    try {
      if (!this.filter.shouldDownloadByMime(contentType)) {
        await unlink(tempPath).catch(() => {})
        this.stateManager.updateUrlStatus(
          this.project.id, url, 'skipped', undefined, contentType, result.size, 'mime-filtered'
        )
        this.stats.skippedUrls++
        this.emitStats()
        return
      }

      const localPath = urlToFilePath(url)
      const savedPath = await this.storage.saveFromFile(tempPath, localPath, contentType, url)
      this.storage.register(url, savedPath)
      this.savedContentTypes.set(url, contentType)

      this.stateManager.updateUrlStatus(
        this.project.id,
        url,
        'completed',
        savedPath,
        contentType,
        result.size,
        undefined,
        responseHeaders['etag'] || undefined,
        responseHeaders['last-modified'] || undefined
      )

      this.stats.downloadedUrls++
      this.stats.filesDownloaded++
      this.stats.totalBytes += result.size
      const resourceType = guessResourceType(url, contentType)
      const typeStats = this.stats.byType[resourceType] || { count: 0, bytes: 0 }
      this.stats.byType[resourceType] = {
        count: typeStats.count + 1,
        bytes: typeStats.bytes + result.size
      }
      this.log('info', `Saved (streamed, ${Math.round(result.size / 1024 / 1024)}MB): ${url}`)
      this.emitStats()
    } catch (err) {
      await unlink(tempPath).catch(() => {})
      this.handleFailure(url, err instanceof Error ? err.message : String(err))
    }
  }

  /**
   * Queue every URL listed in the site's sitemaps (robots.txt `Sitemap:`
   * entries plus the conventional /sitemap.xml). Sitemap indexes are
   * followed up to a fixed number of files. Queued URLs still pass the
   * normal robots/filter/page-limit checks in processUrl.
   */
  private async seedFromSitemaps(): Promise<void> {
    const MAX_SITEMAP_FILES = 50
    let origin: string
    try {
      origin = new URL(this.project.url).origin
    } catch {
      return
    }

    const pending = [...new Set([...this.robots.getSitemaps(), `${origin}/sitemap.xml`])]
    const visited = new Set<string>()
    let seeded = 0

    while (pending.length > 0 && visited.size < MAX_SITEMAP_FILES && !this.cancelled) {
      const sitemapUrl = pending.shift()!
      if (visited.has(sitemapUrl)) continue
      visited.add(sitemapUrl)

      let xml: string
      try {
        let buffer = await this.downloader.getBuffer(sitemapUrl)
        // Raw .xml.gz files arrive still gzipped (magic bytes 1f 8b).
        if (buffer.length > 2 && buffer[0] === 0x1f && buffer[1] === 0x8b) {
          buffer = gunzipSync(buffer)
        }
        xml = buffer.toString('utf-8')
      } catch {
        this.log('debug', `Sitemap not available: ${sitemapUrl}`)
        continue
      }

      const isIndex = /<sitemapindex[\s>]/i.test(xml)
      for (const loc of extractSitemapLocs(xml)) {
        if (isIndex) {
          if (!visited.has(loc)) pending.push(loc)
        } else {
          this.enqueueUrl(loc, this.project.url, 0)
          seeded++
        }
      }
    }

    if (seeded > 0) {
      this.log('info', `Sitemap: queued ${seeded} URLs from ${visited.size} sitemap file(s)`)
    }
  }

  private async fetchRobots(): Promise<void> {
    try {
      const parsed = new URL(this.project.url)
      const robotsUrl = `${parsed.protocol}//${parsed.host}/robots.txt`
      const buffer = await this.downloader.getBuffer(robotsUrl)
      this.robots.parse(robotsUrl, buffer.toString('utf-8'), this.config.userAgent)

      const delay = this.robots.getCrawlDelay()
      if (delay > 0 && delay > this.config.requestDelay) {
        this.config.requestDelay = delay
        this.log('info', `robots.txt crawl-delay applied: ${delay}ms`)
      }
    } catch {
      this.log('debug', 'No robots.txt found or failed to fetch')
    }
  }

  private updateStatus(status: CrawlProject['status']): void {
    this.project.status = status
    this.stateManager.updateProject(this.project.id, {
      status,
      stats: this.stats
    })
  }

  private emitStats(): void {
    this.stats.downloadSpeed = this.downloader.speed
    this.emitEvent('stats-update', this.stats)
  }

  private emitEvent(type: string, data: unknown): void {
    this.emit('crawl-event', {
      type,
      data,
      timestamp: new Date().toISOString()
    })
  }

  private hasReachedPageLimit(): boolean {
    return this.config.maxPages > 0 && this.getDownloadedPageCount() >= this.config.maxPages
  }

  private getDownloadedPageCount(): number {
    return this.stats.byType.html?.count || 0
  }

  private isPageResource(type: ResourceType): boolean {
    return type === 'html'
  }

  private emitActiveDownloads(): void {
    const rows = Array.from(this.activeDownloads.entries()).map(([url, state]) => {
      const parsed = new URL(url)
      const filename = basename(parsed.pathname) || parsed.hostname
      const percent = state.total > 0
        ? Math.max(0, Math.min(100, Math.round((state.downloaded / state.total) * 100)))
        : 0

      return {
        url,
        filename,
        percent
      }
    })

    this.emitEvent('active-downloads', rows)
  }

  private log(level: LogEntry['level'], message: string, url?: string): void {
    const entry: LogEntry = {
      level,
      message,
      url,
      timestamp: new Date().toISOString()
    }
    this.emit('log', entry)
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'
  if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB'
  return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB'
}
