#!/usr/bin/env node
/*
 * End-to-end smoke test for the PyInstaller-built crawl engines, run in CI on
 * every OS before installers are packaged (and usable locally).
 *
 * Serves a tiny local site, then launches each bundled engine exactly the way
 * src/main/python-bridge.ts does (`<exe> --config <file>`, piped stdio) and
 * requires a full, clean crawl:
 *   - the engine starts and reports `done` with no `error` event;
 *   - every page and asset is downloaded, including a page that is only
 *     linked from JavaScript (proves the Playwright/Chrome JS render works);
 *   - non-ASCII text survives the stdout pipe (UTF-8).
 *
 * Usage: node scripts/smoke-python-engines.mjs [--arch x64|arm64] [--dir <path>] [--no-js]
 *   --dir    engines root to test instead of build/python-engine/<arch>, e.g.
 *            a packaged app's resources/python-engine (checks what ships).
 *   --no-js  skip the JS-render checks (machine without Google Chrome).
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
function argValue(name) {
  const i = process.argv.indexOf(name)
  return i !== -1 ? process.argv[i + 1] : undefined
}
const arch = argValue('--arch') || process.arch
const enginesRoot = resolve(argValue('--dir') || join(ROOT, 'build', 'python-engine', arch))
const checkJs = !process.argv.includes('--no-js')
const isWin = process.platform === 'win32'

const TITLE = 'ગુજરાતી ✓'
const SITE = {
  '/': `<!doctype html><html><head><meta charset="utf-8"><title>${TITLE}</title>
<link rel="stylesheet" href="/style.css"></head><body>
<a href="/sub/page.html">Sub</a><div id="js"></div>
<script>document.getElementById('js').innerHTML = '<a href="/sub/jsonly.html">JS link</a>'</script>
</body></html>`,
  '/style.css': 'body { background: url(/bg.png) }',
  '/bg.png': 'PNG',
  '/sub/page.html': '<!doctype html><html><body><a href="/">home</a></body></html>',
  '/sub/jsonly.html': '<!doctype html><html><body>only reachable via JS</body></html>'
}
const TYPES = { css: 'text/css', png: 'image/png' }

const server = createServer((req, res) => {
  const path = (req.url || '/').split('?')[0]
  const body = SITE[path]
  if (body === undefined) {
    res.writeHead(404).end()
    return
  }
  const ext = path.split('.').pop()
  res.writeHead(200, { 'Content-Type': `${TYPES[ext] || 'text/html'}; charset=utf-8` })
  res.end(body)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}/`

function runEngine(engine, workDir) {
  const dir = join(enginesRoot, engine)
  const exe = join(dir, isWin ? `clonexa-${engine}.exe` : `clonexa-${engine}`)
  if (!existsSync(exe)) throw new Error(`missing engine: ${exe}`)
  const cfgPath = join(workDir, `${engine}.json`)
  writeFileSync(
    cfgPath,
    JSON.stringify({
      url: base,
      outputDir: join(workDir, engine),
      maxDepth: 0,
      maxPages: 0,
      concurrency: 2,
      requestDelayMs: 0,
      timeoutMs: 30000,
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36',
      respectRobotsTxt: false,
      domainRestriction: 'same-host',
      maxFileSize: 104857600,
      includeExtensions: [],
      excludeExtensions: [],
      enableJsRendering: checkJs,
      jsRenderWaitTimeMs: 1000,
      probeConditions: false
    })
  )
  return new Promise((done, fail) => {
    const events = []
    const child = spawn(exe, ['--config', cfgPath], { cwd: dir, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    const timer = setTimeout(() => {
      child.kill()
      fail(new Error(`${engine}: timed out`))
    }, 5 * 60_000)
    createInterface({ input: child.stdout }).on('line', (l) => {
      try {
        events.push(JSON.parse(l))
      } catch {
        /* non-JSON noise */
      }
    })
    let stderr = ''
    child.stderr.on('data', (d) => (stderr += d))
    child.on('error', fail)
    child.on('close', (code) => {
      clearTimeout(timer)
      done({ code, events, stderr, out: join(workDir, engine) })
    })
  })
}

const workDir = mkdtempSync(join(tmpdir(), 'clonexa-smoke-'))
let failed = false
try {
  for (const engine of ['normal', 'cloaking']) {
    const { code, events, stderr, out } = await runEngine(engine, workDir)
    const problems = []
    const done = events.find((e) => e.type === 'done')
    const err = events.find((e) => e.type === 'error')
    const logs = events.filter((e) => e.type === 'log').map((e) => e.message)
    const saved = events
      .filter((e) => e.type === 'url-status' && e.status === 'completed')
      .map((e) => new URL(e.url).pathname)

    if (code !== 0) problems.push(`exit code ${code}`)
    if (err) problems.push(`engine error: ${err.message}`)
    if (!done) problems.push('no "done" event')
    const want = ['/', '/style.css', '/bg.png', '/sub/page.html', ...(checkJs ? ['/sub/jsonly.html'] : [])]
    for (const p of want) if (!saved.includes(p)) problems.push(`not downloaded: ${p}`)
    if (checkJs && !logs.some((m) => m.includes('JS renderer (Playwright) ready')))
      problems.push('Playwright/Chrome JS renderer did not start')

    // The saved home page must keep its non-ASCII title intact on disk.
    const host = new URL(base).host.replace(':', '_')
    const index = join(out, host, 'index.html')
    if (!existsSync(index) || !readFileSync(index, 'utf-8').includes(TITLE))
      problems.push(`home page missing or title mangled: ${index}`)

    if (problems.length) {
      failed = true
      console.error(`FAIL ${engine} (${enginesRoot})\n  - ${problems.join('\n  - ')}`)
      console.error('  log:\n    ' + logs.join('\n    '))
      if (stderr.trim()) console.error('  stderr:\n' + stderr)
      // Also as a GitHub annotation, readable from the API without job logs.
      if (process.env.GITHUB_ACTIONS) {
        const text = [...problems, '--- log:', ...logs.slice(-15), '--- stderr:', stderr.trim().slice(-1500)]
          .join('\n')
          .replace(/%/g, '%25')
          .replace(/\r/g, '')
          .replace(/\n/g, '%0A')
        console.log(`::error title=Smoke test ${engine} (${arch})::${text}`)
      }
    } else {
      console.log(`OK   ${engine} (${enginesRoot}): ${saved.length} files, JS render ${checkJs ? 'on' : 'skipped'}`)
    }
  }
} finally {
  server.close()
  rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
}
if (failed) process.exit(1)
