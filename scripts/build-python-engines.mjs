#!/usr/bin/env node
/*
 * Builds each Python crawl engine (python-engine/normal, python-engine/cloaking)
 * into a standalone PyInstaller bundle, so the packaged app needs no Python on
 * the user's machine.
 *
 * Output (one folder per CPU arch, picked up by electron-builder's
 * `extraResources` via ${arch}):
 *
 *   build/python-engine/<arch>/normal/clonexa-normal[.exe]     (+ _internal/)
 *   build/python-engine/<arch>/cloaking/clonexa-cloaking[.exe] (+ _internal/)
 *
 * which ships as resources/python-engine/<engine>/clonexa-<engine>[.exe], the
 * path src/main/python-bridge.ts looks for first.
 *
 * Each engine gets its own build virtualenv (build/pyvenv/<arch>/<engine>) so
 * the two engines' dependencies stay independent.
 *
 * Usage:
 *   node scripts/build-python-engines.mjs [--arch x64|arm64] [--python <exe>]
 *
 * --arch defaults to the host arch; --python defaults to $PYTHON, then
 * `python` (Windows) / `python3`. The interpreter's own arch decides the
 * bundle's arch, so on macOS pass an x64 Python for --arch x64.
 */
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ENGINES = ['normal', 'cloaking']
const isWin = process.platform === 'win32'

function argValue(name) {
  const i = process.argv.indexOf(name)
  return i !== -1 ? process.argv[i + 1] : undefined
}

const arch = argValue('--arch') || process.arch
const python = argValue('--python') || process.env.PYTHON || (isWin ? 'python' : 'python3')

// On an Apple Silicon Mac, build the Intel bundle under Rosetta: running pip
// and PyInstaller as x86_64 makes them pick x86_64 wheels and bootloader.
const viaRosetta = process.platform === 'darwin' && arch === 'x64' && process.arch !== 'x64'

function run(cmd, args, opts = {}) {
  if (viaRosetta) {
    args = ['-x86_64', cmd, ...args]
    cmd = 'arch'
  }
  console.log(`> ${cmd} ${args.join(' ')}`)
  const r = spawnSync(cmd, args, { stdio: 'inherit', cwd: ROOT, ...opts })
  if (r.error) throw r.error
  if (r.status !== 0) throw new Error(`${cmd} exited with code ${r.status}`)
}

const outRoot = join(ROOT, 'build', 'python-engine', arch)
const workRoot = join(ROOT, 'build', 'pyinstaller', arch)

for (const engine of ENGINES) {
  const srcDir = join(ROOT, 'python-engine', engine)
  const name = `clonexa-${engine}`
  console.log(`\n=== ${engine} engine (${arch}) ===`)

  // 1. Build virtualenv with the engine's own requirements + PyInstaller.
  const venv = join(ROOT, 'build', 'pyvenv', arch, engine)
  const vpy = isWin ? join(venv, 'Scripts', 'python.exe') : join(venv, 'bin', 'python')
  if (!existsSync(vpy)) run(python, ['-m', 'venv', venv])
  run(vpy, [
    '-m', 'pip', 'install', '--disable-pip-version-check', '--quiet',
    '-r', join(srcDir, 'requirements.txt'),
    '-r', join(ROOT, 'python-engine', 'requirements-build.txt')
  ])

  // 2. PyInstaller one-folder bundle (starts fast; no per-launch unpacking).
  const distDir = join(workRoot, 'dist')
  run(vpy, [
    '-m', 'PyInstaller',
    '--noconfirm', '--clean', '--onedir', '--console',
    '--name', name,
    '--distpath', distDir,
    '--workpath', join(workRoot, 'work', engine),
    '--specpath', join(workRoot, 'spec'),
    '--paths', srcDir,
    join(srcDir, 'engine.py')
  ])

  // 3. Move into the layout the app expects: <arch>/<engine>/<name>[.exe].
  const target = join(outRoot, engine)
  // Copy rather than rename: on Windows, antivirus scanning the fresh exe can
  // briefly lock it and make a rename fail with EPERM.
  rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
  mkdirSync(outRoot, { recursive: true })
  cpSync(join(distDir, name), target, { recursive: true, verbatimSymlinks: true })

  // 4. Smoke test: the frozen exe must start and parse its arguments.
  const exe = join(target, isWin ? `${name}.exe` : name)
  run(exe, ['--help'], { stdio: 'ignore' })
  console.log(`OK  ${exe}`)
}

console.log(`\nPython engines built into ${outRoot}`)
