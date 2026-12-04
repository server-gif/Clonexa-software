# Clonexa — Complete Project Guide

This document explains what Clonexa is, which technologies it uses, every feature, how the code is organised, and how it runs both as a desktop app and inside a browser engine.

---

## 1. What is Clonexa?

Clonexa is a **desktop application** (Windows, macOS, Linux) that **downloads a complete website to your computer** so you can open it **offline**: HTML pages, CSS, JavaScript, images, fonts, SVGs and so on. After downloading, it rewrites every link so the copy works from your hard disk without the internet.

It can be used two ways:

| Way | How | Who uses it |
|---|---|---|
| **Desktop app** | Window with buttons, project list, live progress | Normal users |
| **CLI (terminal)** | `npm run cli -- https://example.com` | Scripts / automation |

Both use **the same crawl engine** (`src/core/`).

---

## 2. Technologies used

### App framework
| Technology | What it does in Clonexa |
|---|---|
| **Electron 45** | Turns a web app into a desktop app. Bundles **Chromium** (to draw the window) + **Node.js** (to access files, network, database). |
| **TypeScript 6** | All code is TypeScript (JavaScript with types), strict mode. |
| **electron-vite + Vite 8** | Build tool. Compiles main, preload and renderer; runs a hot-reload dev server. |
| **electron-builder** | Packages the app into installers (`.exe`, `.dmg`, `.AppImage`, `.deb`). |
| **electron-updater** | In-app auto-update from GitHub Releases. |

### User interface (what you see)
| Technology | What it does |
|---|---|
| **Vue 3** (Composition API, `<script setup>`) | UI framework — screens and components. |
| **Vuetify 4** | Material Design component library (buttons, cards, tabs, dialogs, theme). |
| **Pinia** | State stores (projects, downloads, settings). |
| **Vue Router** (hash mode) | Moves between Home / Project / Settings / About screens. |
| **vue-i18n** | All UI text lives in `en.json` (English only). |
| **Material Design Icons** (`@mdi/font`) | Icons. |
| **Sass** | Global styles. |

### Crawl engine (the cloning part)
| Library | Job |
|---|---|
| **undici** | Fast HTTP client — downloads every file (gzip/brotli, proxy, retries). |
| **p-queue** | Runs several downloads in parallel with a limit. |
| **cheerio** | Parses HTML and finds links (`<a>`, `<img>`, `<link>`, `<script>`, `srcset`…). |
| **postcss / postcss-value-parser** | Parses CSS and finds `url(...)` and `@import`. |
| **robots-parser** | Reads `robots.txt` (what the site allows crawlers to fetch). |
| **tough-cookie** | Cookie jar (keeps login sessions while crawling). |
| **puppeteer-core** | Drives your installed Chrome/Edge headlessly to render JavaScript-heavy sites. |
| **better-sqlite3** | Local SQLite database (projects, URL queue, settings, logs). |
| **node-cron** | Scheduled (recurring) downloads. |
| **uuid** | Unique project IDs. |

### Quality tools
| Tool | Use |
|---|---|
| **Vitest** | Unit tests (`src/core/__tests__/`). |
| **ESLint** (flat config) + typescript-eslint + eslint-plugin-vue | Code linting. |
| **vue-tsc / tsc** | Type checking. |
| **tsx** | Runs TypeScript scripts directly (CLI, changelog). |

---

## 3. Features

### Downloading
- **Clone full site** — one click on Home; follows every link with unlimited depth and pages.
- **Grab** — downloads just one page with all its assets.
- **Sitemap discovery** — reads `/sitemap.xml` (and sitemaps listed in `robots.txt`, including sitemap indexes and `.xml.gz`) so pages that no other page links to are also cloned.
- **Hidden resources** — finds URLs inside CSS (`url()`, `@import`), JavaScript (`import()`, `fetch()`…), SVG, `srcset`, inline styles.
- **JavaScript rendering** — for React/Angular/Vue sites, renders pages in headless Chrome before saving.
- **Offline link rewriting** — after the crawl, every link in HTML/CSS is turned into a relative local path.

### Control
- **Pause / Resume / Cancel**, survives app restarts and crashes (progress saved per file).
- **Retry failed URLs** with one click.
- **Live controls** — change parallel downloads, request delay and speed limit *during* a crawl.
- **Filters** — include/exclude by file extension, URL regex pattern, MIME type, max depth, max pages, max file size.
- **Domain scope** — same host / same domain / any.
- **robots.txt respect** (can be turned off).

### Advanced
- **Authentication** — Basic auth, cookie import, or **interactive login**: a real browser window opens, you log in (2FA/captcha/Google all work), Clonexa captures the cookies.
- **Proxy** — HTTP proxy for downloads and headless browser.
- **Scheduled downloads** — cron expressions (e.g. every night), with **incremental mode**: only changed files are re-downloaded (ETag / Last-Modified, HTTP 304).
- **Custom User-Agent.**

### App comfort
- Live progress, stats by file type, file tree of downloaded files, per-project logs (export to `.txt`).
- Taskbar/dock progress bar, desktop notification when a download completes.
- System tray, optional minimize-to-tray.
- Light / Dark / System theme.
- Auto-update.
- Command-line interface (CLI).

---

## 4. Code structure

```
<project folder>
├── src/
│   ├── main/                  ← Electron MAIN process (Node.js, "backend")
│   │   ├── index.ts           ← app start, window, tray, auto-update, global IPC
│   │   └── ipc/
│   │       ├── project-handlers.ts   ← create/update/delete projects, settings
│   │       ├── crawl-handlers.ts     ← start/pause/resume/cancel crawls, live events
│   │       └── schedule-handlers.ts  ← cron schedules
│   │
│   ├── preload/               ← secure BRIDGE between UI and main
│   │   ├── index.ts           ← exposes window.api (41 functions)
│   │   └── index.d.ts         ← TypeScript types for window.api
│   │
│   ├── renderer/              ← the UI (a Vue web app shown in the window)
│   │   ├── index.html
│   │   └── src/
│   │       ├── main.ts        ← boots Vue + Pinia + Router + Vuetify + i18n
│   │       ├── App.vue        ← root: theme, update banner, event listeners
│   │       ├── router.ts      ← routes: /, /project/:id, /settings, /about
│   │       ├── views/         ← full screens
│   │       │   ├── HomeView.vue      ← Quick Start (Grab / Clone full site), stats, recent
│   │       │   ├── ProjectView.vue   ← tabs: Config · Progress · Files · Log
│   │       │   ├── SettingsView.vue  ← theme, defaults, Chromium, proxy, updates
│   │       │   └── AboutView.vue
│   │       ├── components/    ← reusable pieces
│   │       │   ├── AppLayout.vue     ← sidebar + main area frame
│   │       │   ├── Sidebar.vue       ← project list + search + context menu
│   │       │   ├── DownloadForm.vue  ← tabs: General · Filters · JS · Auth · Schedule
│   │       │   ├── ProgressView.vue  ← live stats, speed, per-type counters
│   │       │   ├── FileTree.vue      ← downloaded files tree
│   │       │   ├── LogViewer.vue     ← crawl log, export
│   │       │   └── ScheduleManager.vue
│   │       ├── stores/        ← Pinia state
│   │       │   ├── project-store.ts  ← project list / CRUD
│   │       │   ├── download-store.ts ← running crawls, stats, timers, logs
│   │       │   └── settings-store.ts ← app settings (auto-saved)
│   │       ├── i18n/en.json   ← all UI text
│   │       ├── plugins/vuetify.ts, styles/global.scss, assets/clonexa.png
│   │
│   └── core/                  ← the CRAWL ENGINE (pure Node/TypeScript, no UI)
│       ├── crawler.ts         ← orchestrator: queue → download → parse → save → rewrite
│       ├── downloader.ts      ← HTTP (undici), cookies, proxy, speed limit, retries
│       ├── queue.ts           ← URL queue + de-duplication
│       ├── filters.ts         ← depth / domain / extension / regex / MIME rules
│       ├── robots.ts          ← robots.txt rules + crawl-delay + sitemap list
│       ├── renderer.ts        ← headless Chrome (puppeteer-core) for JS sites
│       ├── storage.ts         ← writes files to disk with safe paths
│       ├── url-rewriter.ts    ← URL → local file path, rewrites HTML/CSS links
│       ├── state-manager.ts   ← SQLite database
│       ├── scheduler.ts       ← cron jobs
│       ├── auth-manager.ts    ← interactive login window, cookie capture
│       ├── types.ts           ← shared types + default config
│       ├── parser/            ← html, css, js, svg, srcset, sitemap parsers
│       └── __tests__/         ← Vitest unit tests
│
├── scripts/
│   ├── cli.ts                 ← command-line version (no window needed)
│   ├── cli-types.ts
│   └── changelog.ts
├── resources/                 ← icon.png, icon.ico, clonexa.png (logo), clonexa-nt.png (tray)
├── out/                       ← compiled code (generated by build — do not edit)
├── electron.vite.config.ts    ← build config for main / preload / renderer
├── electron-builder.yml       ← installer config (name, icons, targets)
├── package.json               ← dependencies + npm scripts
├── tsconfig*.json             ← TypeScript configs (node side / web side)
├── eslint.config.mjs
├── .github/workflows/         ← CI, build and release automation (GitHub Actions)
└── .githooks/                 ← optional git hooks (secret scanning, commit message check)
```

**Path aliases:** `@core/*` → `src/core/*`, `@/*` → `src/renderer/src/*`.

---

## 5. How it opens as a software (Electron explained)

An Electron app is **a Chromium browser + Node.js packed together**. It has **three parts** that run separately:

```mermaid
flowchart LR
    subgraph Window["Clonexa window (Chromium)"]
        R["RENDERER<br/>Vue + Vuetify UI<br/>(src/renderer)"]
    end
    P["PRELOAD bridge<br/>window.api<br/>(src/preload)"]
    M["MAIN process (Node.js)<br/>(src/main)<br/>window · tray · IPC"]
    C["CORE engine<br/>(src/core)<br/>crawler · downloader · parsers"]
    D[("SQLite<br/>clonexa.db")]
    F[("Downloaded site<br/>on disk")]
    I(("Internet"))

    R -- "window.api.startCrawl()" --> P
    P -- "IPC invoke 'crawl:start'" --> M
    M --> C
    C --> I
    C --> F
    C --> D
    M -- "IPC events 'crawl:event' / 'crawl:log'" --> R
```

| Part | Runs in | Can do | Can't do |
|---|---|---|---|
| **Main** (`src/main`) | Node.js | Files, network, database, windows, tray, notifications | Draw UI |
| **Renderer** (`src/renderer`) | Chromium page | Draw the UI (HTML/CSS/Vue) | Touch files or Node directly (security) |
| **Preload** (`src/preload`) | Between both | Exposes a **safe, limited** `window.api` to the UI | — |

Security settings: `contextIsolation: true`, `nodeIntegration: false` — the UI can only use the 41 functions in `window.api`, nothing else.

### Startup sequence (`src/main/index.ts`)
1. Electron starts → `app.whenReady()`.
2. Opens the SQLite database (`clonexa.db` in the user-data folder).
3. Crash recovery: any project left as "crawling" is reset to "idle".
4. Registers all **IPC handlers** (37 channels like `project:create`, `crawl:start`).
5. Creates the **window** (1280×800) and the **tray icon**.
6. Optionally auto-resumes paused crawls, sets up auto-update, restores cron schedules.
7. The window loads the UI:
   - **Development:** `loadURL('http://localhost:5173…')` → the Vite dev server (hot reload).
   - **Production (installed app):** `loadFile('out/renderer/index.html')` → local files, no server.

---

## 6. How it works "in the browser" (dev mode)

When you run `npm run dev`:

1. **electron-vite** builds `main` and `preload` into `out/`.
2. It starts a **Vite dev server** at `http://localhost:5173` (or 5174 if busy) serving the Vue UI.
3. It launches Electron, and the window **loads that localhost URL** — so the window is literally a Chromium browser tab showing a local web page.
4. When you edit a `.vue` file, Vite **hot-reloads** the window instantly. Changes to `src/main` or `src/core` need an app restart.

> ⚠️ If you open `http://localhost:5174` in normal Chrome, the page loads but **nothing works**: `window.api` only exists inside the Electron window (it comes from the preload script). The UI needs the main process for everything.

In the **installed app** there is no localhost at all — the UI is loaded from files inside the app package.

### Opening a cloned website
The cloned site is plain files (e.g. `C:\Users\<you>\Downloads\example.com\example.com\index.html`). "Open in browser" calls `shell.openPath()`, which opens that `index.html` in your **default browser** (Chrome/Edge) from disk — because all links were rewritten to relative paths, navigation works offline.

---

## 7. How a clone works, step by step

What happens when you click **Clone full site**:

```mermaid
sequenceDiagram
    participant UI as Home screen (Vue)
    participant API as window.api (preload)
    participant Main as Main process
    participant Crawler as core/crawler.ts
    participant Web as Website

    UI->>API: createProject({url, config: maxDepth 0, maxPages 0})
    API->>Main: IPC project:create → saved in SQLite
    UI->>API: startCrawl(projectId)
    API->>Main: IPC crawl:start
    Main->>Crawler: new Crawler(project).start()
    Crawler->>Web: GET robots.txt, sitemap.xml
    loop until queue is empty
        Crawler->>Web: download URL (undici, N in parallel)
        Crawler->>Crawler: parse HTML/CSS/JS/SVG → new URLs → filters → queue
        Crawler->>Crawler: save file to disk, mark URL done in SQLite
        Crawler-->>UI: crawl:event (stats) / crawl:log
    end
    Crawler->>Crawler: rewrite all links to local paths
    Crawler-->>UI: crawl-complete → notification
```

1. **Seed** — start URL goes into the queue; sitemap URLs are added too.
2. **robots.txt** — fetched first; blocked URLs are skipped (unless disabled); `Crawl-delay` is honoured.
3. **Download** — `downloader.ts` fetches with undici: decompression, cookies, proxy, speed limit, retries, timeouts. Large files stream to disk.
4. **(Optional) JS render** — `renderer.ts` opens the page in headless Chrome, waits for the network to be idle, takes the final HTML.
5. **Parse** — `parser/` extracts every referenced URL (links, images, CSS, scripts, fonts, srcset, CSS `url()`, JS imports…).
6. **Filter** — `filters.ts` decides: same domain? depth OK? extension allowed? page limit reached?
7. **Save** — `storage.ts` writes the file at a safe path (`url-rewriter.ts` maps URL → file path, e.g. `/about` → `about/index.html`).
8. **Persist progress** — each URL's status is stored in SQLite → pause/resume/crash recovery.
9. **Rewrite** — after the crawl, all HTML and CSS files are rewritten so links point to local files.
10. **Finish** — stats saved, taskbar progress cleared, desktop notification shown.

---

## 8. Data storage

**Database:** SQLite file `clonexa.db` in the Electron user-data folder:

| OS | Path |
|---|---|
| Windows | `%APPDATA%\Clonexa\clonexa.db` |
| macOS | `~/Library/Application Support/Clonexa/clonexa.db` |
| Linux | `~/.config/Clonexa/clonexa.db` |

The same folder also holds Chromium's own data (cache, and the `persist:auth-session` browser session used by the interactive login window).

| Table | Holds |
|---|---|
| `projects` | id, name, URL, output folder, status, config (JSON), stats (JSON), schedule |
| `urls` | every discovered URL per project: depth, status (pending/done/failed/skipped), local path, size, error, retries |
| `settings` | app settings (one JSON blob: theme, defaults, Chromium path, proxy, tray, updates…) |
| `logs` | crawl log lines per project |

**Downloaded websites:** by default `Downloads\<project-name>\<host>\…`.

**CLI** keeps its own resume state in `<output>/.clonexa-state.json` (no database).

---

## 9. Screens (UI)

| Screen | What's on it |
|---|---|
| **Home** | URL box, **Grab** and **Clone full site** buttons, totals (projects, completed, active, size), recent projects |
| **Project** | **Config** (DownloadForm: General · Filters · JS · Auth · Schedule), **Progress** (live stats, speed, by-type counts), **Files** (tree of downloaded files), **Log** |
| **Settings** | Theme, download defaults (folder, parallel, delay, speed limit, user agent, robots), Chromium path + auto-detect, proxy, logs limit, tray, auto-resume, updates |
| **About** | Logo, version |
| **Sidebar** | New Download, project search, project list with status icons, right-click menu (duplicate, delete…) |

---

## 10. Commands

```sh
npm install            # install deps (also rebuilds better-sqlite3 for Electron)
npm run dev            # run app with hot reload
npm run build          # compile into out/
npm run preview        # run the compiled build
npm run cli -- <url> [options]   # command-line clone
npm run lint           # ESLint
npm run typecheck      # TypeScript checks (node + web)
npm test               # unit tests
npm run build:win      # Windows installer   (build:mac / build:linux / build:unpack)
```

**CLI examples**
```sh
npm run cli -- https://example.com -d 0            # full site, unlimited depth
npm run cli -- https://example.com --single        # single page + assets
npm run cli -- https://example.com --js            # render JavaScript with Chrome
npm run cli -- https://example.com -o D:\sites\ex  # custom output folder
```
Run `npm run cli -- --help` for all options (concurrency, delay, speed limit, timeout, retries, domain scope, extension filters, ignore robots).

**Verify before finishing a change:** `npm run lint && npm run typecheck && npm test` (+ `npm run build` for UI changes).

---

## 11. Build & release

- `electron-builder.yml` defines product name **Clonexa**, app ID `com.clonexa.app`, executable `clonexa`, icons from `resources/`, and targets: Windows NSIS installer, macOS DMG (x64 + arm64), Linux AppImage/deb.
- Installer files are named from the npm package name `clonexa` and land in `dist/`:

  | Platform | File |
  |---|---|
  | Windows | `clonexa-<version>-setup.exe` |
  | macOS | `clonexa-<version>-x64.dmg`, `clonexa-<version>-arm64.dmg` |
  | Linux | `clonexa-<version>.AppImage`, `.deb` |

- `asarUnpack: resources/**` keeps icons readable at runtime.
- `.github/workflows/`: `ci.yml` (lint/typecheck/test on push), `build.yml` (build installers), `release.yml` (manual release: bumps the version, builds all platforms, uploads `dist/*` to a GitHub Release of the repo the workflow runs in).
- Auto-update has two parts, both pointing at the same GitHub repo:
  - **"Check for updates"** (Settings button + startup check) calls the GitHub API using `UPDATE_REPO` in `src/main/index.ts`.
  - **Download & install** uses `electron-updater`, which reads `publish.owner` / `publish.repo` from `electron-builder.yml` (baked into the installed app as `app-update.yml`).

---

## 12. Notes & known limits

- **Auto-update repo (to do)**: set your GitHub `owner/repo` in two places, `UPDATE_REPO` in `src/main/index.ts` and `publish.owner` / `publish.repo` in `electron-builder.yml` (currently the placeholder `your-github-username/clonexa`). Until then, **Settings → Check for updates shows an error (HTTP 404)**; the startup check fails silently. Updates start working once the repo exists and has a published release.
- **Network access**: the app only connects to (1) the website being cloned and (2) `api.github.com` / GitHub Releases for updates. No analytics, tracking or other servers.
- **LICENSE** must keep the original MIT copyright line (license requirement).
- Pages behind login need the Auth tab; JS-only sites need JS rendering (Chrome/Edge installed).
- A page that no link, sitemap or script refers to cannot be discovered by any crawler.
- Some sites randomise file names on every request — each clone captures what the site served at that moment.
- Requires Node **26+** for development (`engines` in package.json).
