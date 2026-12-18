/* ------------------------------------------------------------------ */
/*  Clonexa — Python engine bridge                                     */
/* ------------------------------------------------------------------ */
/**
 * Spawns a standalone Python crawl engine (see `python-engine/`) as a child
 * process and translates its JSON-lines stdio protocol back into the exact
 * surface the Electron host already expects from the TypeScript `Crawler`:
 * the same `crawl-event` / `log` events and the same `StateManager` writes.
 *
 * This lets a project run on the Python engine without any change to the
 * renderer, the IPC handlers, or the database — `PythonCrawler` is a drop-in
 * replacement for `Crawler` with the same public methods.
 *
 * Protocol (one JSON object per stdout line):
 *   { "type": "log",        level, message, url? }
 *   { "type": "url-status", url, status, localPath?, size?, contentType?, error?, reason? }
 *   { "type": "stats",      downloaded, failed, queued, totalBytes, currentUrl }
 *   { "type": "done",       downloaded, failed, totalBytes }
 *   { "type": "error",      message }
 * Commands written to the engine's stdin:
 *   { "cmd": "cancel" | "pause" | "resume" }
 */
import { EventEmitter } from 'node:events'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface, type Interface } from 'node:readline'
import { existsSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { app } from 'electron'
import type { StateManager } from '../core/state-manager'
import type { CrawlProject, CrawlStats, LogEntry, ProjectMode, ResourceType } from '../core/types'
import { defaultStats } from '../core/types'

/** Map an HTTP content-type to the byType buckets the UI already renders. */
function classify(contentType: string | undefined): ResourceType {
  const ct = (contentType || '').toLowerCase()
  if (ct.includes('html') || ct.includes('xhtml')) return 'html'
  if (ct.includes('css')) return 'css'
  if (ct.includes('javascript') || ct.includes('ecmascript') || ct.includes('/json')) return 'js'
  if (ct.startsWith('image/')) return 'image'
  if (ct.includes('font') || ct.includes('woff') || ct.includes('ttf') || ct.includes('otf')) return 'font'
  if (ct.startsWith('video/') || ct.startsWith('audio/')) return 'media'
  return 'other'
}

/**
 * Resolve how to launch the engine for a mode. Prefers, in order:
 *   1. a PyInstaller-bundled executable in a packaged app,
 *   2. the engine's own virtual-env Python in development,
 *   3. a system Python on PATH.
 */
function resolveEngine(mode: ProjectMode): { command: string; args: string[]; cwd: string } {
  const engineDirName = mode === 'cloaking' ? 'cloaking' : 'normal'
  const rootDir = app.isPackaged
    ? join(process.resourcesPath, 'python-engine')
    : join(app.getAppPath(), 'python-engine')
  const scriptDir = join(rootDir, engineDirName)

  // 1. Bundled single-file executable (produced by PyInstaller for release).
  const exeName = process.platform === 'win32' ? `clonexa-${engineDirName}.exe` : `clonexa-${engineDirName}`
  const bundledExe = join(scriptDir, exeName)
  if (existsSync(bundledExe)) {
    // The config path is appended at spawn time; engine.py requires `--config`.
    return { command: bundledExe, args: ['--config'], cwd: scriptDir }
  }

  // 2. The engine's virtual-env interpreter (dev).
  const venvPython =
    process.platform === 'win32'
      ? join(scriptDir, '.venv', 'Scripts', 'python.exe')
      : join(scriptDir, '.venv', 'bin', 'python')
  const python = existsSync(venvPython)
    ? venvPython
    : process.platform === 'win32'
      ? 'python'
      : 'python3'

  // Running the script by full path keeps sys.path[0] = scriptDir, so the
  // engine's local `import ipc` resolves regardless of cwd.
  return { command: python, args: [join(scriptDir, 'engine.py'), '--config'], cwd: scriptDir }
}

/**
 * Drop-in replacement for `Crawler` that runs the crawl in a Python subprocess.
 * Only the methods the IPC layer actually uses are implemented; live tuning
 * (concurrency / delay / speed limit) is accepted but is a no-op because the
 * engine reads its configuration once at launch.
 */
export class PythonCrawler extends EventEmitter {
  private readonly project: CrawlProject
  private readonly stateManager: StateManager
  private stats: CrawlStats = defaultStats()
  private child: ChildProcessWithoutNullStreams | null = null
  private rl: Interface | null = null
  private configDir: string | null = null
  private paused = false
  /**
   * Monotonic count of every URL the engine has discovered (its `total`). Using
   * this for totalUrls — instead of the live queue size — keeps the progress bar
   * a smooth 0→100 climb, the way the TypeScript crawler behaved, rather than
   * jumping around as new URLs are found.
   */
  private discovered = 0
  private lastEmit = 0
  private finished = false

  constructor(project: CrawlProject, stateManager: StateManager) {
    super()
    this.project = project
    this.stateManager = stateManager
    this.stats = { ...defaultStats(), startTime: new Date().toISOString() }
  }

  getStats(): CrawlStats {
    return this.stats
  }

  isPaused(): boolean {
    return this.paused
  }

  getOutputDir(): string {
    return this.project.outputDir
  }

  // Engine config is read once at launch; live tuning is not supported.
  setConcurrency(_n: number): void {}
  setRequestDelay(_ms: number): void {}
  setDownloadSpeedLimit(_kbps: number): void {}

  pause(): void {
    this.paused = true
    this.send({ cmd: 'pause' })
    this.updateStatus('paused')
    this.emitEvent('crawl-paused', null)
  }

  resume(): void {
    this.paused = false
    this.send({ cmd: 'resume' })
    this.updateStatus('crawling')
    this.emitEvent('crawl-resumed', null)
  }

  cancel(): void {
    this.send({ cmd: 'cancel' })
    // The engine stops its queue and emits `done`; finish() handles cleanup.
  }

  /** Launch the engine and resolve when it exits (success or failure). */
  start(): Promise<void> {
    return new Promise<void>((resolve) => {
      let resolved = false
      const done = (): void => {
        if (resolved) return
        resolved = true
        this.cleanup()
        resolve()
      }

      const { command, args, cwd } = resolveEngine(this.project.mode)

      // Write the engine config to a private temp file passed as --config.
      let configPath: string
      try {
        this.configDir = mkdtempSync(join(tmpdir(), 'clonexa-engine-'))
        configPath = join(this.configDir, 'config.json')
        writeFileSync(configPath, JSON.stringify(this.buildConfig()), 'utf-8')
      } catch (e) {
        this.fail(`Failed to prepare engine config: ${(e as Error).message}`)
        return done()
      }

      this.updateStatus('crawling')

      let child: ChildProcessWithoutNullStreams
      try {
        child = spawn(command, [...args, configPath], {
          cwd,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe']
        })
      } catch (e) {
        this.fail(`Failed to start Python engine: ${(e as Error).message}`)
        return done()
      }
      this.child = child

      child.on('error', (err) => {
        this.fail(
          `Python engine could not start (${err.message}). ` +
            `Ensure Python and the engine dependencies are installed.`
        )
        done()
      })

      this.rl = createInterface({ input: child.stdout })
      this.rl.on('line', (line) => this.handleLine(line))

      // Surface engine diagnostics (tracebacks, warnings) in the project log.
      createInterface({ input: child.stderr }).on('line', (line) => {
        const text = line.trim()
        if (text) this.log('debug', `[engine] ${text}`)
      })

      child.on('close', (code) => {
        // If the process died without a clean `done`/`error` event, record it.
        if (!this.finished) {
          if (code === 0) {
            this.finish()
          } else {
            this.fail(`Python engine exited with code ${code ?? 'unknown'}`)
          }
        }
        done()
      })
    })
  }

  // ---- protocol handling ----------------------------------------------------

  private handleLine(line: string): void {
    const text = line.trim()
    if (!text) return
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(text)
    } catch {
      this.log('debug', `[engine] ${text}`)
      return
    }

    switch (msg.type) {
      case 'log':
        this.log(
          (msg.level as LogEntry['level']) || 'info',
          String(msg.message ?? ''),
          msg.url ? String(msg.url) : undefined
        )
        break
      case 'url-status':
        this.onUrlStatus(msg)
        break
      case 'stats':
        if (typeof msg.total === 'number')
          this.discovered = Math.max(this.discovered, msg.total)
        if (typeof msg.currentUrl === 'string') this.stats.currentUrl = msg.currentUrl
        if (typeof msg.totalBytes === 'number') this.stats.totalBytes = msg.totalBytes
        this.recomputeTotal()
        this.emitStats()
        break
      case 'done':
        if (typeof msg.totalBytes === 'number') this.stats.totalBytes = msg.totalBytes
        this.finish()
        break
      case 'error':
        this.fail(String(msg.message ?? 'Unknown engine error'))
        break
      default:
        break
    }
  }

  private onUrlStatus(msg: Record<string, unknown>): void {
    const url = String(msg.url ?? '')
    if (!url) return
    const status = String(msg.status ?? '')
    const localPath = msg.localPath ? String(msg.localPath) : undefined
    const contentType = msg.contentType ? String(msg.contentType) : undefined
    const size = typeof msg.size === 'number' ? msg.size : undefined
    const reason = msg.error ? String(msg.error) : msg.reason ? String(msg.reason) : undefined

    // updateUrlStatus only updates existing rows, so track the URL first.
    this.stateManager.addUrl(this.project.id, url, null, 0)
    this.stateManager.updateUrlStatus(
      this.project.id,
      url,
      status,
      localPath,
      contentType,
      size,
      reason
    )

    if (status === 'completed') {
      this.stats.downloadedUrls += 1
      this.stats.filesDownloaded += 1
      if (typeof size === 'number') this.stats.totalBytes += size
      const type = classify(contentType)
      const bucket = this.stats.byType[type] || { count: 0, bytes: 0 }
      bucket.count += 1
      bucket.bytes += size || 0
      this.stats.byType[type] = bucket
    } else if (status === 'failed') {
      this.stats.failedUrls += 1
    } else if (status === 'skipped') {
      this.stats.skippedUrls += 1
    }
    this.recomputeTotal()
    this.emitStats()
  }

  private recomputeTotal(): void {
    // Use the monotonic discovered count as the denominator so the progress bar
    // only ever climbs (0→100), like the TypeScript crawler did. Fall back to the
    // processed count so the total is never smaller than what is already done.
    const processed =
      this.stats.downloadedUrls + this.stats.failedUrls + this.stats.skippedUrls
    this.stats.totalUrls = Math.max(this.discovered, processed)
  }

  // ---- finish / fail --------------------------------------------------------

  private finish(): void {
    if (this.finished) return
    this.finished = true
    this.stats.endTime = new Date().toISOString()
    this.stats.currentUrl = undefined
    this.updateStatus('completed')
    this.emitEvent('crawl-complete', this.stats)
  }

  private fail(message: string): void {
    if (this.finished) return
    this.finished = true
    this.stats.endTime = new Date().toISOString()
    this.log('error', message)
    this.updateStatus('error')
    this.emitEvent('crawl-error', { message })
  }

  private cleanup(): void {
    try {
      this.rl?.close()
    } catch {
      /* ignore */
    }
    this.rl = null
    this.child = null
    if (this.configDir) {
      try {
        rmSync(this.configDir, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
      this.configDir = null
    }
  }

  // ---- helpers --------------------------------------------------------------

  private send(obj: Record<string, unknown>): void {
    const child = this.child
    if (!child || child.stdin.destroyed) return
    try {
      child.stdin.write(JSON.stringify(obj) + '\n')
    } catch {
      /* the engine may have already exited */
    }
  }

  private buildConfig(): Record<string, unknown> {
    const c = this.project.config
    return {
      url: this.project.url,
      outputDir: this.project.outputDir,
      maxDepth: c.maxDepth,
      maxPages: c.maxPages,
      concurrency: c.concurrency,
      requestDelayMs: c.requestDelay,
      timeoutMs: c.timeout,
      userAgent: c.userAgent,
      respectRobotsTxt: c.respectRobotsTxt,
      domainRestriction: c.domainRestriction,
      maxFileSize: c.maxFileSize,
      includeExtensions: c.filters?.includeExtensions ?? [],
      excludeExtensions: c.filters?.excludeExtensions ?? [],
      enableJsRendering: c.enableJsRendering,
      jsRenderWaitTimeMs: c.jsRenderWaitTime,
      chromiumPath: c.chromiumPath,
      // Cloaking engine only: whether to work out each site's cloaking
      // conditions, and the proxy to reach cloaked pages through. Harmless
      // extra keys for the normal engine, which ignores them.
      probeConditions: c.cloaking?.probeConditions !== false,
      proxy: c.proxy
        ? {
            host: c.proxy.host,
            port: c.proxy.port,
            username: c.proxy.username,
            password: c.proxy.password,
            protocol: c.proxy.protocol
          }
        : undefined
    }
  }

  private updateStatus(status: CrawlProject['status']): void {
    this.project.status = status
    this.stateManager.updateProject(this.project.id, { status, stats: this.stats })
  }

  private emitStats(): void {
    const now = Date.now()
    // Throttle so a fast crawl does not flood the renderer.
    if (now - this.lastEmit < 120 && !this.finished) return
    this.lastEmit = now
    this.emitEvent('stats-update', this.stats)
  }

  private emitEvent(type: string, data: unknown): void {
    this.emit('crawl-event', { type, data, timestamp: new Date().toISOString() })
  }

  private log(level: LogEntry['level'], message: string, url?: string): void {
    const entry: LogEntry = { level, message, url, timestamp: new Date().toISOString() }
    this.emit('log', entry)
  }
}
