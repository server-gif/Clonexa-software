# Clonexa — Normal mode vs Cloaking mode (A to Z)

Aa file batave chhe ke Clonexa na **be mode** — **Normal Full Site** ane **Cloaking Full Site** — ma shu chale chhe, kaya files vaparay chhe, shu save thay chhe, ane **shu haju kaam nathi kartu** (section 5).

> Chhelle code sathe check karyu: **2026-12-12**. App nu varnan sections 0, 1, 2 ma chhe. CLI alag engine vapre chhe, te section 3 ma chhe.

**Sauthi mahatva no badlav:** app ma have **banne mode Python engine** par chale chhe ([python-engine/normal](python-engine/normal/engine.py) ane [python-engine/cloaking](python-engine/cloaking/engine.py)). Juno TypeScript `Crawler` ([crawler.ts](src/core/crawler.ts)) fakt **CLI** vapre chhe.

---

## 0. Banne mode ma common

### 0.1 Mode kya thi nakki thay

Project par `mode: 'normal' | 'cloaking'` hoy chhe (DB column `projects.mode`). Juna projects `normal` ganay.

| Jagya | Shu kare |
|---|---|
| [AppLayout.vue](src/renderer/src/components/AppLayout.vue) | Sidebar na be button: **Normal Full Site** ane **Cloaking Full Site**. Khali "New Project" pehle thi hoy to tene j fari vapre |
| [HomeView.vue](src/renderer/src/views/HomeView.vue) | URL nakhi ne banne button; project bane ane download **turant chalu** thay. Enter = Normal |
| [Sidebar.vue](src/renderer/src/components/Sidebar.vue) | "Normal sites" ane "Cloaking sites" na alag section, search, right-click menu |
| [DownloadForm.vue](src/renderer/src/components/DownloadForm.vue) | Mode pramane upar banner; cloaking ma Proxy settings ni link |
| [project-handlers.ts](src/main/ipc/project-handlers.ts) | Create vakhte mode save kare |
| [crawl-handlers.ts](src/main/ipc/crawl-handlers.ts) `launchCrawl` | Mode pramane cloaking ane proxy config set kare, pachhi Python engine chalu kare |

Banne button `maxDepth: 0, maxPages: 0` mukay chhe, etle **aakhi site, koi limit vagar**.

### 0.2 Start dabavo tyare shu thay

```
Start button / cron schedule / auto-resume
  → IPC crawl:start → launchCrawl()
      1. URL check (fakt http/https), project pehle thi chalu to nathi ne
      2. outputDir khali hoy to Downloads\<project-name>
      3. Settings mathi Chrome no path; mode pramane cloaking + proxy
      4. new PythonCrawler(project).start()          ← src/main/python-bridge.ts
            → config temp file ma lakhe (pati jay etle delete)
            → python engine.py --config <file>       ← alag process
            → engine stdout par JSON line mokle → UI, SQLite, log, taskbar
            → Pause / Resume / Cancel stdin thi jaay
```

### 0.3 Node ↔ Python bridge ([python-bridge.ts](src/main/python-bridge.ts))

**Kayu Python vaparay** (aa kram ma): bundle kareli `clonexa-normal.exe` / `clonexa-cloaking.exe` → engine folder nu `.venv` → system `python`.

| Engine mokle (stdout) | App shu kare |
|---|---|
| `log` | Log tab + `logs` table |
| `url-status` (completed / failed / skipped) | `urls` table, count, HTML/CSS/JS/image pramane ganatri |
| `stats` (`total` = atyar sudhi malela badha URL) | Progress bar 0 → 100 |
| `done` | Status `completed`, notification |
| `error`, athva process crash | Status `error` |

Python na traceback (stderr) Log tab ma `debug` level par `[engine] …` tarike aave chhe.

**Engine ne malta config:** url, outputDir, maxDepth, maxPages, concurrency, requestDelay, timeout, userAgent, domainRestriction, maxFileSize, JS rendering on/off, JS wait time, Chrome path, probeConditions, proxy. `respectRobotsTxt` ane include/exclude extensions pan mokalay chhe, pan engine te **vaparto nathi** (section 5).

### 0.4 Banne engine ma sarkhi vastuo

| Vastu | Kevi rite |
|---|---|
| Page kholvu | Playwright thi headless Chrome, 1366×900. Pehla Settings no path, nahi to installed Chrome, nahi to Playwright nu Chromium. Ek sathe vadhu ma vadhu 3 page |
| Page ready | DOM load → network shant → JS wait (default 3000 ms) → niche sudhi scroll (lazy images mate, max 8 s) |
| Bija files | `httpx` (HTTP/2) thi CSS, JS, image, font, media, PDF |
| Links shodhva | `<a>`, `<iframe>`, `img/script/source/video/audio/track/embed` na `src`, `srcset`, `poster`, `<link href>`, CSS `url()` ane `@import`, ane page khulti vakhte browser e load karela badha files |
| Parallel | `concurrency` jetla worker; ek URL fail thay to baki chalu rahe |
| Scope | Pages **ane assets banne** par `same-host` (default) / `same-domain` / `any` lage |
| URL clean | `#…`, `fbclid`, `gclid`, `msclkid`, `dclid`, `_ga`, `mc_*`, `utm_*` kadhi nakhe, etle ek page be vaar na aave |
| File naam | `/about` → `host/about/index.html`; query hoy to naam ma 8 akshar no hash |
| SPA fallback | `.png/.css/.js` mangyu ane server e HTML aapyu to te file skip (`spa-fallback`) |
| Moti file | `maxFileSize` thi moti hoy to skip (`too-large`). Pehla puri download thay, pachhi check thay |
| Offline links | Chhelle HTML/CSS na links relative path ma; `crossorigin` / `integrity` kadhi nakhe, nahi to `file://` par CSS/JS block thay |

---

## T. Technology stack

### T.1 App shell (Electron / desktop)
| Technology | Version | Shu mate | Mode |
|---|---|---|---|
| **electron** | ^45.4.1 | Chromium + Node.js = cross-platform desktop app | Shared |
| **@electron-toolkit/utils** | ^4.0.0 | Electron helpers (`is`, `optimizer`, `electronApp`) | Shared |
| **@electron-toolkit/preload** | ^3.0.2 | Safe preload bridge helpers | Shared |
| **electron-updater** | ^6.8.11 | Auto-update (notify → download → install) | Shared |
| **electron-builder** | ^26.18.0 | Installers banavva (`build:win/mac/linux`), native rebuild | Shared |

### T.2 UI (renderer)
| Technology | Version | Shu mate | Mode |
|---|---|---|---|
| **vue** | ^3.5.46 | UI framework (Composition API) | Shared |
| **vuetify** | ^4.3.4 | Material UI components (buttons, cards, dialogs) | Shared |
| **@mdi/font** | ^7.4.47 | Material Design Icons (`mdi-*`) | Shared |
| **pinia** | ^4.1.0 | State stores (project, download, settings) | Shared |
| **vue-router** | ^5.5.1 | Screens / navigation (Home, Project, Settings) | Shared |
| **vue-i18n** | ^11.4.23 | Translations (`en.json`, `t()`) | Shared |
| **sass** | ^1.108.2 | Vuetify styles compile | Shared |

### T.3 Build / tooling
| Technology | Version | Shu mate | Mode |
|---|---|---|---|
| **electron-vite** | ^6.0.0 | Main + preload + renderer build/dev (`npm run dev`) | Shared |
| **vite** | ^8.3.8 | Bundler (HMR, modules) | Shared |
| **@vitejs/plugin-vue** | ^6.0.11 | `.vue` SFC compile | Shared |
| **vite-plugin-vuetify** | ^2.1.3 | Vuetify auto-import / treeshake | Shared |
| **typescript** | ^6.0.3 | Type-safe code (strict) | Shared |
| **vue-tsc** | ^3.3.14 | `.vue` typecheck (`npm run typecheck`) | Shared |
| **tsx** | ^4.23.15 | CLI ane scripts TS-run | Shared |
| **eslint** + **@eslint/js** + **eslint-plugin-vue** + **typescript-eslint** + **globals** | ^10 / ^8 / … | Lint (flat config) | Shared |
| **vitest** | ^5.1.1 | Unit tests (`npm test`, 103 tests) | Shared |
| **@types/node**, **@types/better-sqlite3**, **@types/tough-cookie** | — | Type definitions | Shared |

### T.4 Crawl engine — app (Python)
| Technology | Version | Shu mate | Mode |
|---|---|---|---|
| **Python** | 3.x (aa PC na `.venv` ma 3.14) | Banne engine | Shared |
| **playwright** | 1.66.0 | Headless Chrome ma page render | Shared |
| **httpx[http2]** | 0.28.1 | Assets download; cloaking ma server nu kachu HTML jova | Shared |
| **beautifulsoup4** | 4.14.2 | HTML mathi links/assets shodhva | Shared |

Banne engine ekdam alag chhe: potana `engine.py`, `ipc.py`, `requirements.txt` ane `.venv`. Nava PC par **be vaar** setup karvu pade (Windows; `cloaking` mate pan aaj):

```sh
cd python-engine/normal
python -m venv .venv
.venv/Scripts/pip install -r requirements.txt
```

Computer ma Chrome install hovu joiye. Na hoy to `.venv/Scripts/playwright install chromium`.

### T.5 Crawl engine — CLI, ane app na baki bhag (TypeScript)
| Technology | Version | Shu mate | Kya |
|---|---|---|---|
| **undici** | ^8.13.1 | Download; app ma fakt **Test Proxy** button | CLI + app |
| **puppeteer-core** | ^26.0.0 | Headless Chrome render | CLI |
| **cheerio**, **postcss**, **postcss-value-parser** | ^1.2.0 / ^8.5.33 / ^4.2.0 | HTML / CSS parse | CLI |
| **tough-cookie**, **p-queue**, **robots-parser** | ^6.1.0 / ^10.0.0 / ^3.1.1 | Cookies, parallel queue, robots.txt | CLI |
| **better-sqlite3** | ^13.2.0 | Projects, urls, settings, logs | App |
| **node-cron** | ^4.6.0 | Schedule | App |
| **uuid** | ^14.0.3 | Project ID | App |

### T.6 Runtime
| Vastu | Value |
|---|---|
| **Node.js** | `>= 26` (`engines`) |
| **Database** | `%APPDATA%/Clonexa/clonexa.db` (SQLite WAL) |
| **Path aliases** | `@core/*` → `src/core/*`, `@/*` → `src/renderer/src/*` |

ESLint ane Vitest `python-engine/**` ne ignore kare chhe. **Python engine mate koi automatic test nathi**; 103 tests fakt TypeScript na chhe.

---

## 1. NORMAL mode — "Normal Full Site"

**Maksad:** site normal visitor ne jevi dekhay tevi **sadi offline copy**. Cloaking no koi code chalto nathi; cloaking vali site hoy to pan safe page j save thay.

### 1.1 Config
`launchCrawl` aa set kare: `cloaking.enabled = false`, `strategy = 'normal'`, `saveVariants = false`, `probeConditions = false`, `proxy = undefined`. Etle Settings ma proxy chalu hoy to pan **normal mode proxy vaparto nathi**.

### 1.2 Files
| File | Kaam |
|---|---|
| [normal/engine.py](python-engine/normal/engine.py) | Aakho crawl: queue, render, download, links, save, offline rewrite |
| [normal/ipc.py](python-engine/normal/ipc.py) | App sathe JSON-line vaat, pause/cancel |

### 1.3 Flow
```
engine start → Chrome launch (na male to fakt static download)
  → queue ma start URL
  → darek URL (concurrency jetla parallel):
       page?   → Chrome ma render → save → nava links + assets queue ma
       asset?  → httpx download → save → CSS hoy to url()/@import queue ma
  → queue khali → badha HTML/CSS na links local → done
```
JS rendering bandh hoy to pages pan `httpx` thi aave, ane links tyare pan follow thay.

### 1.4 Output
```
<output>/<host>/...        ← fakt aa mirror; _cloaking folder banto nathi
```

---

## 2. CLOAKING mode — "Cloaking Full Site"

**Maksad:** aakhi site clone karvi, **ane darek page par** tapasvu ke Facebook / Instagram / Messenger thi aavnar ne alag (chhupu) page male chhe ke nahi. Male to banne page, cloaking JavaScript ane sharato save karvi.

### 2.1 Config
`cloaking.enabled = true`, `strategy = 'auto'`, `probeConditions` = Settings no switch, ane Settings ma proxy chalu hoy to proxy (hamesha `http` protocol).

### 2.2 Files
| File | Kaam |
|---|---|
| [cloaking/engine.py](python-engine/cloaking/engine.py) | Crawl + darek page ni cloaking tapas + `_cloaking/` folder lakhvu |
| [cloaking/profiles.py](python-engine/cloaking/profiles.py) | 6 Meta identities (UA, referer, device, params) ane nakli `fbclid` |
| [cloaking/cloak_detect.py](python-engine/cloaking/cloak_detect.py) | Be page ni sarkhamani, cloaking na nishan (markers), khali/placeholder page |
| [cloaking/cloak_logic.py](python-engine/cloaking/cloak_logic.py) | Script ne score aape; 3 ke vadhu = cloaking script |
| [cloaking/cloak_probe.py](python-engine/cloaking/cloak_probe.py) | Ek ek vastu badli ne sharat shodhe |
| [cloaking/ipc.py](python-engine/cloaking/ipc.py) | App sathe vaat |

### 2.3 Flow
```
engine start → log: "Proxy ON: http://host:port (user …)" ke "Proxy OFF"
  → Chrome launch (proxy sathe) → queue ma start URL
  → darek PAGE:
       1. Normal visitor tarike render
       2. Markers shodhe (headers, Vary, jaanita cloaker scripts)
       3. Meta identity tarike render, jya sudhi alag page na male
            • pehla page par 6 identity sudhi
            • je identity jeete te yaad rahe; pachhi na pages par fakt te j (1 vadharani render)
       4. NORMAL page main mirror ma save; tena links thi aakhi site aagal vadhe
       5. Alag page malyu → banne version yaad rakhe
  → assets download (normal mode jevu j)
  → queue khali → main mirror na links local
  → _cloaking/ lakhe: variants → logic → probe (host dith ek vaar) → evidence
  → done
```

### 2.4 6 Meta identities
`facebook-ios`, `facebook-android`, `instagram-ios`, `instagram-android`, `messenger-ios`, `facebook-desktop`. Darek no potano User-Agent, referer ane `fbclid` (Instagram/desktop ma `utm_*` pan); phone identity mate 390×844 mobile screen.

### 2.5 "Cloaked" kyare ganay
**Be page alag chhe** jo aama thi **ek pan** sachu hoy: text length ma 15% thi vadhu farak; title / canonical / og:url / og:title alag; shabdo ni similarity 0.55 thi ochhi; links, images ke headings ma 60% thi vadhu farak.

| Parinam | Kyare | Shu save thay |
|---|---|---|
| `per-page` | Meta visitor ne alag page malyu | normal + alternate + logic + evidence |
| `safety-net` | Page alag nathi, pan normal page 400 akshar thi nanu chhe, "just a moment" jevu chhe, athva inline JS Facebook referrer / `fbclid` check kare chhe | te j. **Dhyan:** nanu ke error page pan ahi aavi jay, etle "cloaked pages" ni sankhya vadhu dekhai shake |
| `unrevealed` | Markers cloaking sabit kare (1 strong ke 2 weak), pan koi identity ne chhupu page na malyu | normal + logic + `unrevealedPages`. Ghani vaar desh (IP) thi cloak hoy chhe: te desh no proxy joiye |

### 2.6 Probe — chhupu page kai sharat e khule chhe
Host dith **ek vaar**, pehla cloaked page par. Darek test ma ek j vastu badlay: `baseline`, `no-click-id`, `no-utm`, `no-referer`, `plain-browser`, `desktop`, `no-javascript`, `http-normal`, `http-baseline`, `http-no-proxy` (fakt proxy hoy to), `baseline-again`.

Parinam `conditions-found.json` ma: `rule`, `conditions` (required / not needed / unknown / not tested), `cloakingSide` (`server` / `client` / `unknown`), `sideReasons`, `decisionPoint`, `serverStack`, `decisionHeaders`, `tests`, `reliable`, `notes`.

`http-no-proxy` test **tamara potana IP** thi site par jay chhe. Probe bandh karvu hoy to Settings → Cloaking.

### 2.7 Output
```
<output>/<host>/...                        ← main mirror: NORMAL page (chalu, sadi site)
<output>/_cloaking/<host>/
  ├── normal/<host>/...                    ← cloaked page nu normal version + tena assets
  ├── alternate/<host>/...                 ← chhupu page + tena badha CSS/JS/images/fonts
  ├── alternate/<cdn-host>/...             ← chhupa page e bija domain thi vaparela files
  ├── logic/<page>/
  │     ├── cloak-logic.json               ← badha scripts: role, score, findings, gate
  │     ├── cloaking-flow.js               ← cloak kevi rite chale chhe teni samjuti + asal client scripts
  │     └── normal-inline-01.js, …         ← cloaking scripts ni asal copy
  └── evidence/
        ├── differences.json               ← darek page: shu alag, kai identity e pakdyu
        ├── conditions.json                ← kai identities thi try karyu, kai jeeti
        └── conditions-found.json          ← probe nu parinam
```

- Main mirror ma **hamesha normal page** chhe. (Juni version ma cloaked page nu Meta version mukatu hatu; have nahi.)
- Chhupa page na files **koi pan domain** thi aave (Domain Restriction lagtu nathi), chhupa visitor na User-Agent ane referer sathe. Ad / analytics files chhodi devay. Scope bahar ni files ek page dith vadhu ma vadhu 400.
- Fakt chhupu page vapre te files `alternate/` ma j rahe; main mirror ma mukati nathi.
- Page na file nu naam **mangela URL** par thi bane chhe, redirect pachhi na URL par thi nahi. Etle badha pages ek offer page par redirect thay to pan darek ni alag file rahe.
- `cloaking-flow.js` ma server vado bhag **andaaj (reconstruction)** chhe, asal server code nahi. Server no code (PHP, Cloudflare Worker) browser ne kyarey mokalato nathi, etle bahar thi download thai shakto nathi.

---

## 3. CLI — alag (TypeScript) engine

[scripts/cli.ts](scripts/cli.ts) juno `Crawler` ([src/core/](src/core/)) vapre chhe, Python nahi. Project `mode: 'normal'` hoy chhe, pan cloaking default thi **chalu (`auto`)** rahe chhe, etle `_cloaking` folder bani shake. Cloaking bandh karvano flag nathi.

```sh
npm run cli -- https://example.com -d 0 --js --proxy http://user:pass@host:port
```

- Default depth 3; `--js` na lakho to JavaScript render thatu nathi.
- Resume chale chhe: `<out>/.clonexa-state.json`.
- Cloaked page hoy to main mirror ma **Meta version** jay chhe (app thi ulatu).
- Aa engine ma evu ghanu chhe je Python ma haju nathi: section 5.

---

## 4. Ek najar ma

| Vastu | Normal (app) | Cloaking (app) | CLI |
|---|---|---|---|
| Engine | `python-engine/normal` | `python-engine/cloaking` | `src/core` (TypeScript) |
| Meta identities, markers, sarkhamani | ❌ | ✅ darek page par | ✅ |
| Darek page na render | 1 | 2 (cloak na pakday tya sudhi 7) | 2 thi 7 |
| Main mirror ma | Normal page | Normal page | Cloaked hoy to Meta page |
| `_cloaking/` folder | ❌ | ✅ cloaking male to | ✅ cloaking male to |
| Sharat no probe | ❌ | ✅ | ✅ |
| Proxy | ❌ | ✅ Settings mathi | ✅ `--proxy` |
| robots.txt, sitemap, retries, resume | ❌ | ❌ | ✅ |

---

## 5. Haju shu kaam nathi kartu (app / Python engine)

UI ma option dekhay chhe pan Python engine ma haju lakhayu nathi. TypeScript engine ma aa hatu, etle juna app ni sarkhamani ma aa **ghatyu** chhe.

### 5.1 Banne mode ma
| Vastu | Atyare shu thay chhe |
|---|---|
| **robots.txt** ✔ | Switch chalu hoy to pan vanchay nahi; `Disallow` vala pages pan download thay |
| **sitemap.xml** ✔ | Vanchay nahi; je page par koi link nathi te chhuti jay |
| **Filters tab** ✔ | Include/exclude extension ane regex ni koi asar nahi ("Images Only", "Documents Only" preset pan) |
| **Error pages** ✔ | JS rendering chalu hoy to 404 / 503 page pan `completed` tarike save thay |
| **Auth tab** | Basic auth, cookies ane login window na cookies engine ne mokalata nathi; login pachhal na pages na aave |
| **Retries, Retry Delay** | Fail thayeli file fari try thati nathi |
| **Download speed limit** | Koi asar nahi; UI ma speed 0 ane "Active Downloads" ni yadi khali dekhay |
| **Live controls** | Chalu download ma concurrency / delay badlo to asar nahi; biji vaar Start karo tyare lage |
| **Resume after restart, Retry failed, incremental schedule** | Trane ma crawl **sharuat thi** fari chale chhe. (Chalu crawl nu Pause / Resume barabar chale chhe) |
| **Cancel** | Status `completed` lakhay chhe, `idle` nahi. Badhu fail thay to pan `completed` |
| **Bija domain na files (main mirror)** | Default `same-host` ma CDN na CSS/images download thata nathi; link online j rahe. Joiye to Domain Restriction = `any` (pan tyare bahar na **pages** pan crawl thay) |
| **JS code ni andar na links** | SPA routes ane `import()` shodhata nathi; fakt browser e kharekhar load karelu j male |
| **Installer** | `electron-builder.yml` ma Python engine ne `resources` ma mukvanu setup nathi. Installed app ma clone **chalu nahi thay**; fakt `npm run dev` ma chale. PyInstaller bundle baki chhe |

### 5.2 Fakt cloaking mode ma
| Vastu | Atyare shu thay chhe |
|---|---|
| **Cloaking vagar ni site rokvi** ✔ | UI lakhe chhe ke plain site refuse thashe, pan Python engine ma aa check **nathi**. Site normal jem clone thay, `_cloaking` vagar |
| **JS rendering bandh / Chrome na male** ✔ | Fakt **pehlu page** save thay; nathi links follow thata, nathi cloaking tapasatu. Cloaking mode ma JS rendering chalu j rakho |
| **JS thi pachhi load thati files** | Chhupa page ni je file browser e load na kari hoy ane HTML/CSS ma pan na hoy (jem ke JS ma lakheli random image yadi) te download thati nathi |
| **Gate endpoint** ✔ | `/visitor-check` jevo API URL file tarike fari mangay chhe, ghani vaar `failed` dekhay |
| **Gate probe** | Gate ni request fari chalavi ne server na niyam shodhvanu Python ma nathi (`"not run in this engine"`) |
| **Runtime watch** | Page na JS events record thay chhe, pan gate sivay nu report ma vaparatu nathi. Swipe test nathi |
| **Redirect chain** ✔ | `navigation.redirects` hamesha khali; fakt `finalUrl` male. `cloakingSide` ma `hybrid` pan nathi |
| **Device fingerprint** | Fakt UA, screen ane mobile flag badlay. TypeScript engine ma `navigator.platform`, WebGL, touch points vagere pan badlata hata |
| **Proxy check** | Crawl ni sharuat ma proxy chalu chhe ke nahi te j log thay, **kaam kare chhe ke nahi** te nahi. Te mate Settings → Test Proxy |

✔ = 2026-12-12 e local test server par engine chalavi ne joyelu. Baki code vanchi ne.

### 5.3 UI ni bhul
- **Duplicate:** cloaking project duplicate karo to navo project **Normal** bane chhe, kem ke `mode` copy thato nathi ([ProjectView.vue](src/renderer/src/views/ProjectView.vue), [Sidebar.vue](src/renderer/src/components/Sidebar.vue)).

---

## 6. Ek line ma
- **Normal** = sadi offline copy, proxy ane cloaking vagar.
- **Cloaking** = te j sadi copy **+** darek page par Meta visitor sathe sarkhamani, ane farak male to `_cloaking/` ma chhupu page, logic ane sharato.
