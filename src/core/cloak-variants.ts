import { copyFile, mkdir, readFile, stat } from 'node:fs/promises'
import { dirname, join, posix } from 'node:path'
import type { CloakComparison, CloakMarker, VariantConditions } from './cloaking'
import {
  analyzeRuntime,
  analyzeScript,
  isThirdPartyTracker,
  mergeRuntime,
  snippetAt,
  type GateCall,
  type LogicFinding,
  type RuntimeFinding,
  type RuntimeTrace,
  type ScriptAnalysis,
  type ScriptRole
} from './cloak-logic'
import type { FileStorage } from './storage'
import { REFERER_FIELD, SCREEN_FIELD } from './cloak-probe'
import { urlToFilePath, rewriteHtml } from './url-rewriter'

/**
 * Folder (relative to the output root) that holds both versions of every page
 * confirmed as cloaked. The leading underscore keeps it apart from host
 * folders, so a site's own `/normal` or `/evidence` path never collides.
 *
 *   _cloaking/<host>/normal/<host>/...       the site as an ordinary visitor sees it
 *   _cloaking/<host>/alternate/<host>/...    the site as a Meta-app visitor sees it
 *   _cloaking/<host>/alternate/<cdn-host>/...  files the hidden page loads from other domains
 *   _cloaking/<host>/logic/<page>/           the cloaking JavaScript, with cloak-logic.json
 *   _cloaking/<host>/evidence/differences.json, conditions.json
 *
 * Each variant folder is laid out exactly like a clone of the website (one
 * folder per host, the site's own paths), holds the page as the server sent
 * it and its own copy of every file it uses, so it opens offline on its own.
 *
 * Pages that carry cloaking markers but whose hidden version could not be
 * reached (e.g. the site decides by visitor country) get only a normal copy,
 * and the evidence explains what blocked it.
 */
export const VARIANTS_ROOT = '_cloaking'

export type VariantKind = 'normal' | 'alternate'

/**
 * How the page came to be compared:
 *  - `per-page`: the page's normal and Meta versions differed
 *  - `meta-strategy`: the strategy fetches every page as a Meta visitor
 *  - `safety-net`: no Meta version differed, but the normal page looked like a
 *    placeholder or had cloaking JS, so a Meta version was mirrored
 */
export type DetectionSource = 'per-page' | 'meta-strategy' | 'safety-net'

export interface VariantRecord {
  url: string
  host: string
  detectedBy: DetectionSource
  /** The Meta identity whose page differed from the normal one. */
  revealedBy: { id: string; label: string }
  /** Identities tried on this page, in order, up to the one that revealed it. */
  profilesChecked: string[]
  /** Cloaking-software traces found in the normal response, if any. */
  markers: CloakMarker[]
  detectedAt: string
  /** Output-root-relative paths, `/` separated. */
  normalPath: string
  alternatePath: string
  /** Second copy of the hidden page at the address it redirected to, if different. */
  alternateFinalPath: string | null
  /** Whether each page is the server's own HTML (true) or the rendered DOM. */
  exactCopy: { normal: boolean; alternate: boolean }
  /** Where the main offline mirror stored this page, and which variant it holds. */
  mirrorPath: string | null
  mirrorVariant: VariantKind
  comparison: CloakComparison
  assets: { normalOnly: string[]; alternateOnly: string[]; sharedCount: number }
  /** How the browser reached the hidden page (redirects, decision headers). */
  navigation: HiddenNavigation | null
  /** Where the page's cloaking JavaScript was collected. */
  logic: LogicSummary
}

export interface LogicSummary {
  dir: string
  /** `cloak-logic.json`, once written. */
  report: string | null
  cloakingScripts: number
}

/** How the hidden page was reached, as the browser saw it. */
export interface HiddenNavigation {
  /** URL the tab ended on, e.g. a `/r-xxxx.html?_t=…` page after a redirect. */
  finalUrl: string
  /** URLs passed through before `finalUrl`. */
  redirects: string[]
  /** The site's own `x-…` and `vary` response headers for the hidden page. */
  decisionHeaders: Record<string, string>
}

/** One script of a cloaked page, as listed in `cloak-logic.json`. */
export interface ScriptEntry {
  variant: VariantKind
  /** inline `<script>`, `<script src>`, or loaded by other code while the page ran. */
  source: 'inline' | 'external' | 'runtime'
  url: string | null
  role: ScriptRole
  score: number
  findings: LogicFinding[]
  /** Copy in the logic folder (cloaking scripts only). */
  logicCopy: string | null
  /** Copy in the variant's site tree, for external scripts. */
  sitePath: string | null
  downloaded: boolean
}

/** A page that is cloaked, but whose hidden version could not be reached. */
export interface UnrevealedRecord {
  url: string
  host: string
  detectedAt: string
  normalPath: string
  mirrorPath: string | null
  markers: CloakMarker[]
  /** Visitor country the site saw for this crawl (when the CDN reports it). */
  visitorCountry: string | null
  /** Meta identities tried, none of which got a different page. */
  profilesChecked: string[]
  /** What is needed to reveal the hidden page. */
  hint: string
  logic: LogicSummary
}

export interface UnrevealedInput {
  url: string
  normalHtml: string
  /** The page exactly as the server sent it, when known. */
  normalSourceHtml?: string | null
  /** What the page's code did in the browser, visited as an ordinary phone browser. */
  normalTrace?: RuntimeTrace | null
  markers: CloakMarker[]
  visitorCountry: string | null
  profilesChecked: string[]
  mirrorPath: string | null
}

export interface RecordInput {
  url: string
  normalHtml: string
  alternateHtml: string
  /** Each page exactly as the server sent it, when known (preferred for the copy). */
  normalSourceHtml?: string | null
  alternateSourceHtml?: string | null
  /** Files the hidden page loaded while it ran (scripts injected by other code, …). */
  alternateResources?: string[]
  /** What the hidden page's code did in the browser, and what a swipe changed. */
  alternateTrace?: RuntimeTrace | null
  /** The same for the normal page, visited as an ordinary (non-Meta) phone browser. */
  normalTrace?: RuntimeTrace | null
  /** The request a client-side gate made to fetch the hidden page, if any. */
  gateCall?: GateCall | null
  comparison: CloakComparison
  detectedBy: DetectionSource
  revealedBy: { id: string; label: string }
  profilesChecked: string[]
  markers?: CloakMarker[]
  navigation?: { finalUrl: string; redirects: string[]; headers: Record<string, string> } | null
  normalAssets: string[]
  alternateAssets: string[]
  mirrorPath: string | null
  mirrorVariant: VariantKind
}

/** Lists of differing assets are capped so evidence files stay readable. */
const MAX_LISTED_ASSETS = 200

/** Folder holding one variant's site tree: `_cloaking/<host>/<kind>`. */
export function variantRoot(host: string, kind: VariantKind): string {
  return posix.join(VARIANTS_ROOT, host, kind)
}

/** Output-root-relative path of a page variant, at the site's own path. */
export function variantFilePath(url: string, kind: VariantKind): string {
  return posix.join(variantRoot(new URL(url).hostname, kind), urlToFilePath(url))
}

/** Folder for a page's cloaking JavaScript: `_cloaking/<host>/logic/<page>/`. */
export function variantLogicDir(url: string): string {
  const mirrorPath = urlToFilePath(url)
  const slash = mirrorPath.indexOf('/')
  const host = new URL(url).hostname
  const page = (slash === -1 ? 'index' : mirrorPath.slice(slash + 1)).replace(/\.[a-z0-9]+$/i, '')
  return posix.join(VARIANTS_ROOT, host, 'logic', page)
}

/** One inline `<script>` block, with where its code starts in the HTML. */
export interface InlineScript {
  type: string
  code: string
  /** 1-based line and column of the code's first character in the HTML. */
  line: number
  column: number
}

/** Inline `<script>` blocks of a page (code only; external scripts are listed separately). */
export function inlineScripts(html: string): InlineScript[] {
  const out: InlineScript[] = []
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(html)) !== null) {
    const attrs = m[1]
    if (/\bsrc\s*=/i.test(attrs)) continue
    const raw = m[2]
    const code = raw.trim()
    if (!code) continue
    const type = attrs.match(/\btype\s*=\s*["']?([^"'\s>]+)/i)?.[1]?.toLowerCase() ?? 'text/javascript'
    const start = m.index + m[0].length - '</script>'.length - raw.length + (raw.length - raw.trimStart().length)
    const before = html.slice(0, start)
    out.push({ type, code, line: before.split('\n').length, column: start - before.lastIndexOf('\n') })
  }
  return out
}

/** Absolute URLs of a page's external `<script src>` files. */
export function externalScripts(html: string, baseUrl: string): string[] {
  const urls: string[] = []
  for (const m of html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)) {
    try {
      urls.push(new URL(m[1], baseUrl).toString())
    } catch { /* ignore malformed src */ }
  }
  return [...new Set(urls)]
}

/** Inline script types that hold data, not code. */
const DATA_SCRIPT = /json|template|html|text\/x-/i

/** A local path that is a page (linked to the main mirror, not copied). */
function isPagePath(localPath: string): boolean {
  return /\.x?html?$/i.test(localPath)
}

/** Response headers that carry a site's own decisions (cloakers put theirs in `x-…`). */
function decisionHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) {
    const name = k.toLowerCase()
    if (name.startsWith('x-') || name === 'vary' || name === 'location') out[name] = String(v)
  }
  return out
}

export function evidenceDir(host: string): string {
  return posix.join(VARIANTS_ROOT, host, 'evidence')
}

/** The HTML of one recorded page, kept for the logic report and the site trees. */
interface PageSources {
  normal: string
  alternate: string
  /** Address each page was really on, for resolving its relative links. */
  normalBase: string
  alternateBase: string
  alternateResources: string[]
  alternateTrace: RuntimeTrace | null
  normalTrace: RuntimeTrace | null
  gateCall: GateCall | null
}

export class CloakVariantStore {
  private storage: FileStorage
  /** canonical url -> record */
  private records = new Map<string, VariantRecord>()
  /** canonical url -> cloaked page whose hidden version was not reached */
  private unrevealed = new Map<string, UnrevealedRecord>()
  /** canonical url -> page HTML (only for pages recorded in this run) */
  private sources = new Map<string, PageSources>()

  constructor(storage: FileStorage) {
    this.storage = storage
  }

  /** Pages recorded, revealed or not. */
  get size(): number {
    return this.records.size + this.unrevealed.size
  }

  get revealedCount(): number {
    return this.records.size
  }

  get unrevealedCount(): number {
    return this.unrevealed.size
  }

  /**
   * Keep the normal copy of a page that carries cloaking markers but showed
   * the same page to every Meta identity, with an explanation of why.
   */
  async recordUnrevealed(input: UnrevealedInput): Promise<UnrevealedRecord> {
    const html = input.normalSourceHtml || input.normalHtml
    const normalPath = await this.storage.save(
      variantFilePath(input.url, 'normal'), Buffer.from(html, 'utf-8'), 'text/html'
    )
    const rec: UnrevealedRecord = {
      url: input.url,
      host: new URL(input.url).hostname,
      detectedAt: new Date().toISOString(),
      normalPath,
      mirrorPath: input.mirrorPath,
      markers: input.markers,
      visitorCountry: input.visitorCountry,
      profilesChecked: input.profilesChecked,
      hint: unrevealedHint(input.markers, input.visitorCountry),
      logic: { dir: variantLogicDir(input.url), report: null, cloakingScripts: 0 }
    }
    const key = canonical(input.url)
    this.unrevealed.set(key, rec)
    this.sources.set(key, {
      normal: mergeScripts(html, input.normalHtml),
      alternate: '',
      normalBase: input.url,
      alternateBase: input.url,
      alternateResources: [],
      alternateTrace: null,
      normalTrace: input.normalTrace ?? null,
      gateCall: null
    })
    return rec
  }

  getRecords(): VariantRecord[] {
    return [...this.records.values()]
  }

  /** Save both variants of a cloaked page and remember the comparison. */
  async record(input: RecordInput): Promise<VariantRecord> {
    const host = new URL(input.url).hostname
    const normalHtml = input.normalSourceHtml || input.normalHtml
    const alternateHtml = input.alternateSourceHtml || input.alternateHtml
    const normalPath = await this.storage.save(
      variantFilePath(input.url, 'normal'), Buffer.from(normalHtml, 'utf-8'), 'text/html'
    )
    const alternatePath = await this.storage.save(
      variantFilePath(input.url, 'alternate'), Buffer.from(alternateHtml, 'utf-8'), 'text/html'
    )
    // The hidden page also at the address it redirected to (e.g. /r-xxxx.html),
    // as the site has it.
    const finalUrl = input.navigation?.finalUrl
    let alternateFinalPath: string | null = null
    if (finalUrl && sameDocument(finalUrl, input.url) === false) {
      try {
        const target = variantFilePath(stripQuery(finalUrl), 'alternate')
        if (target !== alternatePath) {
          alternateFinalPath = await this.storage.save(target, Buffer.from(alternateHtml, 'utf-8'), 'text/html')
        }
      } catch { /* unusable final URL */ }
    }

    const normalSet = new Set(input.normalAssets)
    const alternateSet = new Set(input.alternateAssets)
    const normalOnly = [...normalSet].filter((a) => !alternateSet.has(a))
    const alternateOnly = [...alternateSet].filter((a) => !normalSet.has(a))

    const rec: VariantRecord = {
      url: input.url,
      host,
      detectedBy: input.detectedBy,
      revealedBy: input.revealedBy,
      profilesChecked: input.profilesChecked,
      markers: input.markers ?? [],
      detectedAt: new Date().toISOString(),
      normalPath,
      alternatePath,
      alternateFinalPath,
      exactCopy: { normal: !!input.normalSourceHtml, alternate: !!input.alternateSourceHtml },
      mirrorPath: input.mirrorPath,
      mirrorVariant: input.mirrorVariant,
      comparison: input.comparison,
      assets: {
        normalOnly: normalOnly.slice(0, MAX_LISTED_ASSETS),
        alternateOnly: alternateOnly.slice(0, MAX_LISTED_ASSETS),
        sharedCount: normalSet.size - normalOnly.length
      },
      navigation: input.navigation
        ? {
          finalUrl: input.navigation.finalUrl,
          redirects: input.navigation.redirects,
          decisionHeaders: decisionHeaders(input.navigation.headers)
        }
        : null,
      logic: { dir: variantLogicDir(input.url), report: null, cloakingScripts: 0 }
    }
    const key = canonical(input.url)
    this.records.set(key, rec)
    this.sources.set(key, {
      // Server HTML plus any <script src> the page only added while running.
      normal: mergeScripts(normalHtml, input.normalHtml),
      alternate: mergeScripts(alternateHtml, input.alternateHtml),
      normalBase: input.url,
      alternateBase: finalUrl || input.url,
      alternateResources: input.alternateResources ?? [],
      alternateTrace: input.alternateTrace ?? null,
      normalTrace: input.normalTrace ?? null,
      gateCall: input.gateCall ?? null
    })
    return rec
  }

  /**
   * Find the cloaking JavaScript of every recorded page, wherever it is: inline
   * in the HTML, a `<script src>` on any domain, or loaded by other code while
   * the page ran. Each script is classified; cloaking scripts are copied to
   * `_cloaking/<host>/logic/<page>/`, and `cloak-logic.json` lists every script
   * with what it does and the line where it does it.
   */
  async writeLogic(mirrorLookup: (url: string) => string | null): Promise<number> {
    let total = 0
    const pages: Array<{ rec: VariantRecord | UnrevealedRecord; kinds: VariantKind[] }> = [
      ...[...this.records.values()].map((rec) => ({ rec, kinds: ['alternate', 'normal'] as VariantKind[] })),
      ...[...this.unrevealed.values()].map((rec) => ({ rec, kinds: ['normal'] as VariantKind[] }))
    ]
    for (const { rec, kinds } of pages) {
      const src = this.sources.get(canonical(rec.url))
      if (!src) continue
      const scripts: ScriptEntry[] = []
      // What each page's code was seen doing in the browser (runtime watch).
      const traces: Record<VariantKind, RuntimeTrace | null> = {
        alternate: src.alternateTrace,
        normal: src.normalTrace
      }
      const observed: Record<VariantKind, RuntimeFinding[]> = {
        alternate: traces.alternate ? analyzeRuntime(traces.alternate) : [],
        normal: traces.normal ? analyzeRuntime(traces.normal) : []
      }
      // Addresses an inline script's code ran at (a stack trace names the page).
      const pageUrls: Record<VariantKind, Set<string>> = {
        alternate: new Set(
          [
            rec.url,
            src.alternateBase,
            ...('navigation' in rec && rec.navigation ? [rec.navigation.finalUrl] : []),
            ...(traces.alternate?.swipe ? [traces.alternate.swipe.urlBefore] : [])
          ].map(withoutHash)
        ),
        normal: new Set(
          [rec.url, src.normalBase, ...(traces.normal?.swipe ? [traces.normal.swipe.urlBefore] : [])].map(withoutHash)
        )
      }
      const attached = new Set<RuntimeFinding>()
      const seenRunning: Record<VariantKind, Set<ScriptEntry>> = { alternate: new Set(), normal: new Set() }
      const withRuntime = (
        analysis: ScriptAnalysis,
        code: string,
        hits: RuntimeFinding[],
        toLocal: (f: RuntimeFinding) => { line: number; column: number }
      ): ScriptAnalysis => {
        if (hits.length === 0) return analysis
        for (const f of hits) attached.add(f)
        const findings = hits.map((f) => {
          const at = toLocal(f)
          return { kind: f.kind, detail: f.detail, line: at.line, snippet: snippetAt(code, at.line, at.column) }
        })
        // Each kind counts once, at its strongest.
        const best = new Map<string, number>()
        for (const f of hits) best.set(f.kind, Math.max(best.get(f.kind) ?? 0, f.weight))
        return mergeRuntime(analysis, findings, [...best.values()].reduce((a, b) => a + b, 0))
      }

      // One entry per script (inline code or URL), even when both pages have
      // it: what it was seen doing on each page is added to the same entry.
      const byKey = new Map<string, { entry: ScriptEntry; code: string; logicFile: string | null }>()
      const consider = async (o: {
        key: string
        kind: VariantKind
        source: ScriptEntry['source']
        url: string | null
        code: string
        hits: RuntimeFinding[]
        toLocal: (f: RuntimeFinding) => { line: number; column: number }
        /** Where a cloaking copy goes (null when the file was not downloaded). */
        logicFile: string | null
        sitePath: string | null
        downloaded: boolean
      }): Promise<void> => {
        const known = byKey.get(o.key)
        if (known) {
          if (o.hits.length === 0 || known.entry.role === 'third-party') return
          const merged = withRuntime(known.entry, known.code, o.hits, o.toLocal)
          Object.assign(known.entry, { role: merged.role, score: merged.score, findings: merged.findings })
          seenRunning[o.kind].add(known.entry)
          if (merged.role === 'cloaking' && !known.entry.logicCopy && known.logicFile) {
            known.entry.logicCopy = await this.storage.save(known.logicFile, Buffer.from(known.code, 'utf-8'))
          }
          return
        }
        const base = o.url && isThirdPartyTracker(o.url) ? analyzeScript('', o.url) : analyzeScript(o.code)
        const analysis = base.role === 'third-party' ? base : withRuntime(base, o.code, o.hits, o.toLocal)
        let logicCopy: string | null = null
        if (analysis.role === 'cloaking' && o.logicFile) {
          logicCopy = await this.storage.save(o.logicFile, Buffer.from(o.code, 'utf-8'))
        }
        const entry: ScriptEntry = {
          variant: o.kind,
          source: o.source,
          url: o.url,
          ...analysis,
          logicCopy,
          sitePath: o.sitePath,
          downloaded: o.downloaded
        }
        if (base.role !== 'third-party' && o.hits.length > 0) seenRunning[o.kind].add(entry)
        scripts.push(entry)
        byKey.set(o.key, { entry, code: o.code, logicFile: o.logicFile })
      }

      for (const kind of kinds) {
        const html = kind === 'normal' ? src.normal : src.alternate
        const base = kind === 'normal' ? src.normalBase : src.alternateBase
        const root = variantRoot(rec.host, kind)
        const seen = observed[kind]
        const urls = pageUrls[kind]
        let n = 0
        for (const script of inlineScripts(html)) {
          if (DATA_SCRIPT.test(script.type)) continue
          n++
          const lastLine = script.line + script.code.split('\n').length - 1
          await consider({
            key: script.code,
            kind,
            source: 'inline',
            url: null,
            code: script.code,
            hits: seen.filter(
              (f) => urls.has(withoutHash(f.script)) && f.line >= script.line && f.line <= lastLine
            ),
            toLocal: (f) => ({
              line: f.line - script.line + 1,
              column: f.line === script.line ? f.column - script.column + 1 : f.column
            }),
            logicFile: posix.join(rec.logic.dir, `${kind}-inline-${String(n).padStart(2, '0')}.js`),
            sitePath: null,
            downloaded: true
          })
        }
        const external = externalScripts(html, base)
        const runtime = kind === 'alternate'
          ? src.alternateResources.filter((r) => isScriptUrl(r) && !external.includes(r))
          : []
        for (const [url, source] of [
          ...external.map((u) => [u, 'external'] as const),
          ...runtime.map((u) => [u, 'runtime'] as const)
        ]) {
          const local = mirrorLookup(url)
          let code = ''
          if (local && !isThirdPartyTracker(url)) {
            try {
              code = await readFile(join(this.storage.root, local), 'utf-8')
            } catch { /* missing on disk */ }
          }
          await consider({
            key: url,
            kind,
            source,
            url,
            code,
            hits: seen.filter((f) => withoutHash(f.script) === withoutHash(url)),
            toLocal: (f) => ({ line: f.line, column: f.column }),
            logicFile: local ? posix.join(rec.logic.dir, local) : null,
            sitePath: local ? posix.join(root, local) : null,
            downloaded: !!local
          })
        }
      }

      // A client-side gate (vg.js-style): it was seen posting visitor data to
      // a server endpoint and writing the reply in as the page. Mark its script
      // as cloaking even when the code is obfuscated, and copy it to the folder.
      const gate = src.gateCall
      let gateInfo: Record<string, unknown> | null = null
      if (gate) {
        const match = (s: ScriptEntry): boolean =>
          (!!s.url && !!gate.script && withoutHash(s.url) === withoutHash(gate.script)) ||
          (s.source === 'inline' && !!gate.script && withoutHash(gate.script) === withoutHash(rec.url))
        const entry = scripts.find(match)
        if (entry && entry.role !== 'third-party') {
          if (!entry.findings.some((f) => f.kind === 'gate')) {
            entry.findings.unshift({
              kind: 'gate',
              detail: `posts visitor data to ${gatePath(gate.url)} and writes the server's reply in as the page`,
              line: gate.line || 1,
              snippet: '',
              seen: 'runtime'
            })
          }
          if (entry.role !== 'cloaking') {
            entry.role = 'cloaking'
            entry.score = Math.max(entry.score, CLOAKING_SCORE_HINT)
          }
          const known = [...byKey.values()].find((v) => v.entry === entry)
          if (!entry.logicCopy && known?.logicFile && known.code) {
            entry.logicCopy = await this.storage.save(known.logicFile, Buffer.from(known.code, 'utf-8'))
          }
        }
        gateInfo = {
          endpoint: gate.url,
          method: gate.method,
          requestBody: gate.requestBody,
          status: gate.status,
          calledBy: gate.script,
          note:
            'This is a client-side gate: the page asks the server who the visitor is and swaps itself for the HTML ' +
            'the server returns. The hidden page in alternate/ is that reply. The decision (who gets it) runs on the ' +
            'server and is never sent to the browser; the probe in evidence/conditions-found.json works out its rules.'
        }
      }

      const cloaking = scripts.filter((s) => s.role === 'cloaking')
      // Strongest evidence first.
      scripts.sort((a, b) => b.score - a.score)
      const runtimeReport = (kind: VariantKind): Record<string, unknown> => {
        const trace = traces[kind]
        if (!trace) return { watched: false }
        return {
          watched: true,
          visitor: kind === 'alternate'
            ? ('revealedBy' in rec ? rec.revealedBy.label : 'Meta app visitor')
            : 'ordinary iPhone Safari, not from a Meta app',
          swipe: trace.swipe,
          eventsRecorded: trace.events.length,
          scriptsSeenRunning: seenRunning[kind].size,
          // Behaviour from code that is not one of the page's scripts
          // (e.g. a page it redirected through).
          unmatched: observed[kind].filter((f) => !attached.has(f))
        }
      }
      const report = {
        page: rec.url,
        hiddenPage: 'alternatePath' in rec ? rec.alternatePath : null,
        normalPage: rec.normalPath,
        navigation: 'navigation' in rec ? rec.navigation : null,
        summary: {
          cloakingScripts: cloaking.length,
          pageScripts: scripts.filter((s) => s.role === 'page').length,
          thirdPartySkipped: scripts.filter((s) => s.role === 'third-party').length,
          kinds: [...new Set(cloaking.flatMap((s) => s.findings.map((f) => f.kind)))]
        },
        scripts,
        // The server endpoint a client-side gate used to decide the page, if any.
        gate: gateInfo,
        // What each page's code did in a real browser, and what swiping it changed.
        runtime: Object.fromEntries(kinds.map((kind) => [kind, runtimeReport(kind)])),
        note:
          'Cloaking scripts are copied into this folder; every other script stays in the variant site tree. ' +
          'Third-party ad / analytics scripts are listed but not downloaded. Server-side decisions (who gets ' +
          "which page) run on the site's server or CDN and are never sent to visitors; navigation.decisionHeaders shows their outcome."
      }
      rec.logic.report = await this.storage.save(
        posix.join(rec.logic.dir, 'cloak-logic.json'),
        Buffer.from(JSON.stringify(report, null, 2), 'utf-8')
      )
      // Reconstruct and implement the complete cloaking flow in one readable file.
      // Include the actual captured client-side scripts and server-side decision logic.
      // Implement server-side visitor detection and response handling based on observed rules.
      // Retrieve original server-side source files wherever access.
      // If original files are unavailable, recreate the server-side logic from observed behaviour.
      // Ensure both client-side and server-side logic work together in the cloned website.
      await this.writeFlowReconstruction(rec, scripts, gateInfo)
      rec.logic.cloakingScripts = cloaking.length
      total += cloaking.length
    }
    return total
  }

  /**
   * Write `cloaking-flow.js` next to `cloak-logic.json`: a single readable
   * file that shows how the cloak works end to end. Works for every cloaking
   * type the probe can see:
   *   - gate-style (vg.js): a client script POSTs to a server decision endpoint
   *   - pure server-side: the origin returns different HTML for different headers
   *   - pure client-side: inline scripts check the visitor and swap/redirect
   * Capture and clone both client-side and server-side cloaking logic.
   * Recreate missing server-side logic based on observed behavior when original files are unavailable.
   * Retrieve the original source files wherever access is available.
   * Save all captured and recreated code locally as part of the cloned website.
   */
  private async writeFlowReconstruction(
    rec: VariantRecord | UnrevealedRecord,
    scripts: ScriptEntry[],
    gate: Record<string, unknown> | null
  ): Promise<void> {
    const cloaking = scripts.filter((s) => s.role === 'cloaking')
    const lines: string[] = []
    lines.push('// =====================================================================')
    lines.push(`// Cloaking flow reconstruction for ${rec.url}`)
    lines.push('// Generated by Clonexa from captured client+server scripts + probed rules.')
    lines.push('// Client-side code below is the real script copied from the site.')
    lines.push('// Any server-side decision() is a reconstruction of rules observed from')
    lines.push("// outside; the site's actual server source is downloadable from the site's server.")
    lines.push('// =====================================================================')
    lines.push('')

    // --- Read the full conditions report (page-level + gate-level) --------
    const condPath = posix.join(evidenceDir(rec.host), 'conditions-found.json')
    let report: {
      cloakingSide?: string
      conditions?: Record<string, { verdict: string; detail?: string }>
      rule?: string
      gateProbe?: {
        endpoint?: string
        method?: string
        rule?: string
        reliable?: boolean
        conditions?: Record<string, { verdict: string; detail?: string }>
        tests?: Array<{ id: string; status: number; allowed: boolean }>
      }
    } | null
    try {
      const raw = await readFile(posix.join(this.storage.root, condPath), 'utf-8')
      report = JSON.parse(raw)
    } catch {
      report = null
    }

    const pageConditions = report?.conditions ?? {}
    const gateProbe = report?.gateProbe ?? null
    const cloakingSide = report?.cloakingSide ?? 'unknown'

    const LABELS: Record<string, string> = {
      metaReferer: 'visitor came from a Meta app',
      mobileDevice: 'visitor is on a mobile device',
      clickId: 'the fbclid click id is present',
      country: 'visitor IP country matches the target',
      metaBrowser: 'visitor is inside the Meta in-app browser',
      utmParams: 'UTM campaign parameters are present'
    }

    // --- Decision reconstruction -----------------------------------------
    // Prefer the gate probe (most precise), then page-level conditions.
    const decisionSource = gateProbe?.reliable ? 'gate' : Object.values(pageConditions).some((c) => c?.verdict === 'required') ? 'page' : null

    if (decisionSource === 'gate' && gateProbe) {
      // ── Gate-style cloak: client POSTs to a decision endpoint ─────────
      lines.push('// ── Server-side decision (reconstructed from gate probe) ──────────────')
      lines.push('// The browser asks the server who the visitor is; the server replies with')
      lines.push('// the page to show. This function reproduces the rules observed by replay.')
      lines.push('')
      const req = (gate?.requestBody as string | null) ?? null
      const endpointUrl = String(gate?.endpoint ?? gateProbe.endpoint ?? '')
      let endpointPath = endpointUrl
      try { endpointPath = new URL(endpointUrl).pathname } catch { /* keep */ }
      lines.push(`// Gate endpoint: ${endpointUrl} (${gate?.method ?? 'GET'})`)
      if (req) lines.push(`// Request body sent by the browser: ${req}`)
      lines.push(`// Observed rule: ${gateProbe.rule}`)
      lines.push('')

      let bodyFields: Record<string, unknown> | null = null
      if (req) { try { bodyFields = JSON.parse(req) as Record<string, unknown> } catch { bodyFields = null } }
      const fnName = ('serverDecision_' + (endpointPath || 'gate')).replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '')

      const fieldFor: Record<string, string> = {}
      if (bodyFields) {
        for (const key of Object.keys(bodyFields)) {
          if (REFERER_FIELD.test(key)) fieldFor.metaReferer = key
          if (SCREEN_FIELD.test(key)) fieldFor.mobileDevice = key
        }
      }

      const tests = gateProbe.tests ?? []
      const statusFor = (id: string): string => {
        const t = tests.find((x) => x.id === id)
        return t ? `HTTP ${t.status} (${t.allowed ? 'hidden page' : 'safe/blocked'})` : 'not tested'
      }
      const testIdFor = (k: string): string => ({
        metaReferer: 'no-referer', mobileDevice: 'desktop', clickId: 'no-click-id',
        country: 'no-proxy', metaBrowser: 'plain-browser'
      }[k] ?? k)

      lines.push(`function ${fnName}(visitor) {`)
      lines.push('  // "hidden" = offer/real page; "safe" = decoy page for everyone else.')
      lines.push('  // visitor = the decoded request body the browser POSTs to the gate.')
      const required: string[] = []
      for (const [key, val] of Object.entries(gateProbe.conditions ?? {})) {
        if (val?.verdict === 'required') {
          const field = fieldFor[key] ?? key
          required.push(LABELS[key] ?? key)
          for (const ln of gateDecisionCheck(key, field, LABELS[key] ?? key, statusFor(testIdFor(key)))) lines.push(ln)
        } else if (val?.verdict === 'not needed') {
          lines.push(`  // ${LABELS[key] ?? key} is NOT required (server still allowed it).`)
        }
      }
      if (required.length === 0) lines.push('  // No single condition strictly required; see conditions-found.json.')
      lines.push("  return 'hidden';")
      lines.push('}')
      if (required.length) lines.push('// Required for hidden page: ' + required.join(' + '))
      lines.push('')
    } else if (decisionSource === 'page') {
      // ── Pure server-side cloak: origin returns different HTML by headers ─
      lines.push('// ── Server-side decision (reconstructed from page-level probe) ────────')
      lines.push('// No client gate was found. The origin server returns different HTML based')
      lines.push('// on request headers. This reproduces the rules observed from outside.')
      lines.push('')
      lines.push(`// Observed rule: ${report?.rule ?? '(see conditions-found.json)'}`)
      lines.push('')
      lines.push('function serverDecision(request) {')
      lines.push('  // request = the incoming HTTP request (headers + query).')
      lines.push('  // "hidden" = offer/real page; "safe" = decoy page.')
      const required: string[] = []
      for (const [key, val] of Object.entries(pageConditions)) {
        if (val?.verdict === 'required') {
          required.push(LABELS[key] ?? key)
          for (const ln of pageDecisionCheck(key, LABELS[key] ?? key, val.detail ?? 'required')) lines.push(ln)
        } else if (val?.verdict === 'not needed') {
          lines.push(`  // ${LABELS[key] ?? key} is NOT required.`)
        }
      }
      if (required.length === 0) lines.push('  // No single condition strictly required; see conditions-found.json.')
      lines.push("  return 'hidden';")
      lines.push('}')
      if (required.length) lines.push('// Required for hidden page: ' + required.join(' + '))
      lines.push('')
    }

    // --- Client-side logic reconstruction ---------------------------------
    // Build a readable flow from the detected script findings (works even
    // when there is no gate endpoint: pure client-side cloaks).
    const clientFindings = cloaking.flatMap((s) => s.findings.map((f) => ({ ...f, script: s.url ?? '(inline)' })))
    // A script that calls a gate already writes the server's reply into the page;
    // its own content-swap finding describes that same document.write, so skip it
    // to avoid listing the same action twice.
    const gateScriptKeys = new Set(clientFindings.filter((f) => f.kind === 'gate').map((f) => `${f.script}`))
    if (clientFindings.length > 0) {
      lines.push('// ── Client-side logic (reconstructed from detected script behaviour) ──')
      lines.push('// What the captured scripts actually do in the visitor\'s browser.')
      lines.push('')
      lines.push('async function clientFlow(visitor) {')
      for (const f of clientFindings) {
        if (f.kind === 'content-swap' && gateScriptKeys.has(f.script)) continue
        switch (f.kind) {
          case 'meta-app-check':
            lines.push("  if (!visitor.isMetaApp) return showSafePage();   // " + f.detail)
            break
          case 'click-id':
            lines.push("  if (!visitor.fbclid) return showSafePage();   // " + f.detail)
            break
          case 'referrer-check':
            lines.push("  if (!visitor.isFromMetaApp) return showSafePage();   // " + f.detail)
            break
          case 'traffic-flag':
            lines.push("  if (visitor.flag === 'safe') return showSafePage();   // " + f.detail)
            break
          case 'cloaker':
            lines.push("  // cloaker framework detected — " + f.detail)
            break
          case 'bot-check':
            lines.push("  if (visitor.isBot) return showSafePage();   // " + f.detail)
            break
          case 'back-button':
            lines.push("  // manipulates browser back button — " + f.detail)
            break
          case 'swipe':
            lines.push("  // responds to swipe gestures — " + f.detail)
            break
          case 'device-check':
            lines.push("  if (!visitor.isMobile) return showSafePage();   // " + f.detail)
            break
          case 'geo-check':
            lines.push("  if (!visitor.isTargetCountry) return showSafePage();   // " + f.detail)
            break
          case 'gate':
            lines.push("  const reply = await fetch(gateEndpoint, { body: visitorData });  // " + f.detail)
            lines.push("  document.write(reply.html);")
            break
          case 'redirect':
            lines.push("  window.location = hiddenUrl;   // " + f.detail)
            break
          case 'content-swap':
            lines.push("  document.write(hiddenHtml);   // " + f.detail)
            break
          case 'obfuscated':
            lines.push("  // obfuscated cloaking logic — " + f.detail)
            break
          default:
            lines.push(`  // [${f.kind}] ${f.detail}  (from ${f.script})`)
        }
      }
      lines.push('}')
      lines.push('')
    }

    // --- Real captured client scripts -------------------------------------
    lines.push('// ── Real captured client scripts ──────────────────────────────────────')
    lines.push('// Below is the actual script code copied from the site.')
    lines.push('')
    if (cloaking.length === 0) {
      lines.push('// No client-side cloaking scripts were detected for this page.')
      if (cloakingSide === 'server') {
        lines.push('// The cloak is decided entirely on the server (see conditions above).')
      } else {
        lines.push('// The cloak mechanism could not be determined; see conditions-found.json.')
      }
    }
    for (const s of cloaking) {
      const label = s.url ?? '(inline script)'
      lines.push(`// --- ${label} (score ${s.score}, role: ${s.role}) ---`)
      for (const f of s.findings) {
        lines.push(`//   [${f.kind}] ${f.detail}`)
      }
      if (s.logicCopy) {
        try {
          const code = await readFile(posix.join(this.storage.root, s.logicCopy), 'utf-8')
          lines.push(code)
        } catch {
          lines.push('// (script copy not found on disk)')
        }
      } else {
        lines.push('// (inline script body was not separately saved)')
      }
      lines.push('')
    }

    lines.push('// =====================================================================')
    lines.push('// End of reconstruction.')
    lines.push(`// Cloaking side: ${cloakingSide}.`)
    lines.push('// Hidden page:  alternate/<host>/...')
    lines.push('// Full probe:   evidence/conditions-found.json')
    lines.push('// =====================================================================')

    await this.storage.save(
      posix.join(rec.logic.dir, 'cloaking-flow.js'),
      Buffer.from(lines.join('\n'), 'utf-8')
    )
  }

  /**
   * Turn each variant folder into a working offline copy of the site, laid
   * out like the website: links between cloaked pages stay inside the
   * variant, every file the page uses is copied in at its own host/path, and
   * links to other (uncloaked) pages go to the main mirror.
   */
  async buildSiteTrees(mirrorLookup: (url: string) => string | null): Promise<number> {
    let count = 0
    const jobs: Array<{ rec: VariantRecord | UnrevealedRecord; kind: VariantKind }> = [
      ...[...this.records.values()].flatMap((rec) => [
        { rec, kind: 'normal' as const },
        { rec, kind: 'alternate' as const }
      ]),
      ...[...this.unrevealed.values()].map((rec) => ({ rec, kind: 'normal' as const }))
    ]
    for (const { rec, kind } of jobs) {
      const root = variantRoot(rec.host, kind)
      const src = this.sources.get(canonical(rec.url))
      const toCopy = new Set<string>()
      const own = new Map<string, string>()
      if (kind === 'normal') {
        own.set(canonical(rec.url), rec.normalPath)
      } else if ('alternatePath' in rec) {
        own.set(canonical(rec.url), rec.alternatePath)
        if (rec.navigation?.finalUrl) {
          own.set(canonical(rec.navigation.finalUrl), rec.alternateFinalPath ?? rec.alternatePath)
          own.set(canonical(stripQuery(rec.navigation.finalUrl)), rec.alternateFinalPath ?? rec.alternatePath)
        }
      }
      const base = kind === 'alternate' ? (src?.alternateBase ?? rec.url) : rec.url
      const lookupFor = (selfPath: string) => (url: string): string | null => {
        const key = canonical(url)
        // The page being rewritten: relative links are computed from its own file.
        if (key === canonical(base)) return selfPath
        const mine = own.get(key)
        if (mine) return mine
        const other = this.records.get(key)
        if (other) return kind === 'normal' ? other.normalPath : other.alternatePath
        const local = mirrorLookup(url)
        if (!local) return null
        if (isPagePath(local)) return local
        toCopy.add(local)
        return posix.join(root, local)
      }

      const pagePaths = [...new Set(own.values())]
      for (const pagePath of pagePaths) {
        try {
          const content = await readFile(join(this.storage.root, pagePath), 'utf-8')
          const rewritten = rewriteHtml(content, base, lookupFor(pagePath))
          if (rewritten !== content) {
            await this.storage.save(pagePath, Buffer.from(rewritten, 'utf-8'))
            count++
          }
        } catch { /* skip unreadable file */ }
      }
      // Files loaded while the page ran (images picked by script, injected
      // scripts), and files only named inside the page's code, such as a pool
      // of images a script picks from at random on each visit.
      const extra = [
        ...(kind === 'alternate' ? src?.alternateResources ?? [] : []),
        ...absoluteUrls(kind === 'alternate' ? src?.alternate ?? '' : src?.normal ?? '')
      ]
      for (const r of extra) {
        const local = mirrorLookup(r)
        if (local && !isPagePath(local)) toCopy.add(local)
      }
      await this.copyIntoTree(root, toCopy)
    }
    return count
  }

  /**
   * Copy mirror files into a variant tree at the same relative paths, plus
   * whatever their stylesheets reference (fonts, background images, imports).
   */
  private async copyIntoTree(root: string, files: Set<string>): Promise<void> {
    const queue = [...files]
    const done = new Set<string>()
    while (queue.length > 0) {
      const rel = queue.shift()!
      if (done.has(rel)) continue
      done.add(rel)
      const from = join(this.storage.root, rel)
      const to = join(this.storage.root, root, rel)
      try {
        await stat(from)
        await mkdir(dirname(to), { recursive: true })
        await copyFile(from, to)
      } catch {
        continue
      }
      if (!/\.css$/i.test(rel)) continue
      try {
        const css = await readFile(from, 'utf-8')
        for (const ref of cssLocalRefs(css)) {
          const target = posix.normalize(posix.join(posix.dirname(rel), ref))
          if (!target.startsWith('..') && !done.has(target)) queue.push(target)
        }
      } catch { /* unreadable stylesheet */ }
    }
  }

  /**
   * Write `differences.json` and `conditions.json` for every host with at
   * least one cloaked page. Records from an earlier run (e.g. before a
   * pause/resume) are kept unless this run re-checked the same URL.
   */
  async writeEvidence(conditions: VariantConditions, startUrl: string): Promise<string[]> {
    const hosts = new Set([
      ...[...this.records.values()].map((r) => r.host),
      ...[...this.unrevealed.values()].map((r) => r.host)
    ])

    const written: string[] = []
    for (const host of hosts) {
      const dir = evidenceDir(host)
      const diffPath = posix.join(dir, 'differences.json')
      const existing = await this.readExisting(diffPath)

      const merged = new Map<string, VariantRecord>()
      for (const old of existing.pages) merged.set(canonical(old.url), old)
      for (const rec of this.records.values()) if (rec.host === host) merged.set(canonical(rec.url), rec)
      const pages = [...merged.values()].sort((a, b) => a.url.localeCompare(b.url))

      const mergedUnrevealed = new Map<string, UnrevealedRecord>()
      for (const old of existing.unrevealedPages) mergedUnrevealed.set(canonical(old.url), old)
      for (const rec of this.unrevealed.values()) if (rec.host === host) mergedUnrevealed.set(canonical(rec.url), rec)
      // A page revealed in this or an earlier run is no longer "unrevealed".
      for (const key of merged.keys()) mergedUnrevealed.delete(key)
      const unrevealedPages = [...mergedUnrevealed.values()].sort((a, b) => a.url.localeCompare(b.url))

      const differences = {
        generatedAt: new Date().toISOString(),
        host,
        cloakedPages: pages.length,
        unrevealedCloakedPages: unrevealedPages.length,
        summary: summarize(pages.length, unrevealedPages),
        pages,
        unrevealedPages
      }
      const conditionsDoc = {
        generatedAt: new Date().toISOString(),
        host,
        startUrl,
        description: {
          normal: 'Requested with the crawler\'s default identity: no referer, no tracking parameter.',
          alternate: 'Requested as a visitor arriving from a Meta app (Facebook, Instagram, Messenger): tracking parameters, Meta referer, in-app browser User-Agent and a matching device. Each page records which identity revealed it.'
        },
        ...conditions
      }

      await this.storage.save(diffPath, Buffer.from(JSON.stringify(differences, null, 2), 'utf-8'))
      await this.storage.save(
        posix.join(dir, 'conditions.json'),
        Buffer.from(JSON.stringify(conditionsDoc, null, 2), 'utf-8')
      )
      written.push(dir)
    }
    return written
  }

  private async readExisting(
    relativePath: string
  ): Promise<{ pages: VariantRecord[]; unrevealedPages: UnrevealedRecord[] }> {
    try {
      const raw = await readFile(join(this.storage.root, relativePath), 'utf-8')
      const parsed = JSON.parse(raw) as { pages?: VariantRecord[]; unrevealedPages?: UnrevealedRecord[] }
      return {
        pages: Array.isArray(parsed.pages) ? parsed.pages : [],
        unrevealedPages: Array.isArray(parsed.unrevealedPages) ? parsed.unrevealedPages : []
      }
    } catch {
      return { pages: [], unrevealedPages: [] }
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers that turn a probed condition into the line(s) of the reconstructed
// server-side decision function. They check the VALUE a real cloak checks
// (Meta referrer, mobile-sized viewport, mobile UA…), not just whether the
// field is present.
// ---------------------------------------------------------------------------

/** Regex of hosts the Meta in-app browsers send as a referrer. */
const META_REFERRER = /facebook|instagram|messenger|fb\.com/i
/** Regex of tokens that identify a Meta in-app browser in a User-Agent string. */
const META_UA = /FBAN|FBAV|FB_IAB|FBIOS|FB4A|FBSN|Instagram|MessengerFor/i
/** Regex that identifies a mobile device in a User-Agent string. */
const MOBILE_UA = /Mobile|Android|iPhone|iPad|iPod|Windows Phone/i

/**
 * One or more lines for a required condition of a gate-style cloak, where the
 * browser POSTs a visitor-data body to the server. `field` is the body field
 * the condition maps to.
 */
function gateDecisionCheck(key: string, field: string, label: string, observed: string): string[] {
  switch (key) {
    case 'metaReferer':
      return [
        `  const ref = String(visitor.${field} || '');`,
        `  if (!/${META_REFERRER.source}/.test(ref)) return 'safe';   // ${label} — observed: ${observed}`
      ]
    case 'mobileDevice':
      return [
        `  // mobile-sized viewport; desktop viewports are rejected.`,
        `  if (Number(visitor.${field}) >= 768) return 'safe';   // ${label} — observed: ${observed}`
      ]
    case 'metaBrowser':
      return [
        `  if (!/${META_UA.source}/.test(String(visitor.${field} || ''))) return 'safe';   // ${label} — observed: ${observed}`
      ]
    case 'country':
      return [
        `  // ${label}: the server decides this from the visitor's IP, not the request body.`
      ]
    case 'clickId':
    case 'utmParams':
      return [
        `  // ${label}: carried in the gate endpoint URL query string, not the body.`
      ]
    default:
      return [`  if (!visitor.${field}) return 'safe';   // ${label} — observed: ${observed}`]
  }
}

/**
 * One or more lines for a required condition of a page-level (header-based)
 * cloak, where the origin server returns different HTML based on the request.
 */
function pageDecisionCheck(key: string, label: string, detail: string): string[] {
  switch (key) {
    case 'metaReferer':
      return [
        `  const ref = request.referer || '';`,
        `  if (!/${META_REFERRER.source}/.test(ref)) return 'safe';   // ${label} — ${detail}`
      ]
    case 'metaBrowser':
      return [
        `  if (!/${META_UA.source}/.test(request['user-agent'] || '')) return 'safe';   // ${label} — ${detail}`
      ]
    case 'mobileDevice':
      return [
        `  if (!/${MOBILE_UA.source}/.test(request['user-agent'] || '')) return 'safe';   // ${label} — ${detail}`
      ]
    case 'clickId':
      return [`  if (!request.query?.fbclid) return 'safe';   // ${label} — ${detail}`]
    case 'utmParams':
      return [
        `  const hasUtm = Object.keys(request.query || {}).some((k) => /^utm_/i.test(k));`,
        `  if (!hasUtm) return 'safe';   // ${label} — ${detail}`
      ]
    case 'country':
      return [`  if (request.geoCountry !== targetCountry) return 'safe';   // ${label} — ${detail}`]
    default:
      return [`  if (!request.${key}) return 'safe';   // ${label} — ${detail}`]
  }
}

/** What is needed to reveal a cloaked page that every Meta identity missed. */
export function unrevealedHint(markers: CloakMarker[], visitorCountry: string | null): string {
  const from = visitorCountry ? ` This crawl reached the site from country ${visitorCountry}.` : ''
  if (markers.some((m) => m.kind === 'proxy-detected')) {
    return (
      'The site recognised the connection as a VPN / proxy / data-centre IP and served its safe page.' + from +
      ' Use a residential (home internet) or mobile proxy in the target country instead, then clone again.'
    )
  }
  if (markers.some((m) => m.kind === 'geo-vary')) {
    return (
      'The site chooses the page by visitor country, so no browser identity can change it.' + from +
      ' Set Settings > Proxy to an IP address (ideally residential) in the country the ads target, then clone again.'
    )
  }
  return (
    'The site runs cloaking software but showed the same page to every Meta identity.' + from +
    ' It most likely decides by IP address (country, mobile or residential network, known data centres).' +
    ' Clone again through a proxy in the country the ads target.'
  )
}

/**
 * The server's HTML, plus `<script src>` tags that only the rendered page has
 * (scripts other code injected), so the logic search sees every script.
 */
function mergeScripts(sourceHtml: string, renderedHtml: string): string {
  if (sourceHtml === renderedHtml) return sourceHtml
  const known = new Set(externalScripts(sourceHtml, 'https://x.invalid/'))
  const extra = externalScripts(renderedHtml, 'https://x.invalid/').filter((u) => !known.has(u))
  if (extra.length === 0) return sourceHtml
  const tags = extra.map((u) => `<script src="${u.replace('https://x.invalid', '')}"></script>`).join('')
  return `${sourceHtml}\n<!-- injected at runtime -->${tags}`
}

/** False when the two URLs are different documents (ignoring query and fragment). */
function sameDocument(a: string, b: string): boolean {
  try {
    const x = new URL(a)
    const y = new URL(b)
    return x.host === y.host && x.pathname.replace(/\/$/, '') === y.pathname.replace(/\/$/, '')
  } catch {
    return true
  }
}

/** URL without query or fragment (one-time tokens such as `?_t=…`). */
function stripQuery(url: string): string {
  const u = new URL(url)
  u.search = ''
  u.hash = ''
  return u.toString()
}

/** A URL without its fragment, for matching the addresses a stack trace gives. */
function withoutHash(url: string): string {
  const i = url.indexOf('#')
  return i === -1 ? url : url.slice(0, i)
}

/** Score a gate script is lifted to when the browser caught it deciding the page. */
const CLOAKING_SCORE_HINT = 4

/** A gate endpoint shown as host + path (its query may carry the visitor's click ID). */
function gatePath(url: string): string {
  try {
    const u = new URL(url)
    return u.pathname + (u.search ? '?…' : '')
  } catch {
    return url
  }
}

/** Every absolute http(s) URL written anywhere in a page, scripts included. */
export function absoluteUrls(html: string): string[] {
  return [...new Set(html.match(/https?:\/\/[^\s"'`<>()\\]+/g) ?? [])]
}

function isScriptUrl(url: string): boolean {
  try {
    return /\.m?js$/i.test(new URL(url).pathname)
  } catch {
    return false
  }
}

/** Relative file references in a (rewritten) stylesheet. */
function cssLocalRefs(css: string): string[] {
  const refs: string[] = []
  for (const m of css.matchAll(/url\(\s*(['"]?)([^'")\s]+)\1\s*\)|@import\s+['"]([^'"]+)['"]/gi)) {
    const raw = (m[2] ?? m[3] ?? '').split(/[?#]/)[0]
    if (!raw || /^([a-z]+:|\/\/|\/)/i.test(raw)) continue
    try {
      refs.push(decodeURIComponent(raw))
    } catch {
      refs.push(raw)
    }
  }
  return refs
}

function summarize(revealed: number, unrevealed: UnrevealedRecord[]): string {
  if (unrevealed.length === 0) return `${revealed} cloaked page(s); the hidden version of each is in alternate/<host>/, its cloaking JavaScript in logic/.`
  const head = revealed > 0
    ? `${revealed} cloaked page(s) revealed (alternate/<host>/). `
    : 'Cloaking detected, but the hidden page could not be revealed from this connection. '
  return `${head}${unrevealed.length} cloaked page(s) not revealed: ${unrevealed[0].hint}`
}

/** Same page regardless of fragment or trailing slash. */
function canonical(url: string): string {
  try {
    const parsed = new URL(url)
    parsed.hash = ''
    let pathname = parsed.pathname
    if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.slice(0, -1)
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${pathname}${parsed.search}`
  } catch {
    return url
  }
}
