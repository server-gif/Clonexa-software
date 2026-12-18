# Clonexa — A to Z (Cloning + Cloaking sathe)

Aa file samjave chhe ke Clonexa software **shuru thi ant sudhi kevi rite kaam kare chhe**: app kevi rite khule chhe, website kevi rite clone thay chhe, ane **cloaking** shu kare chhe.

> **Pehla aa vancho (2026-12-12):** crawl na have **be engine** chhe.
>
> | Kyathi chalavo | Engine | Varnan |
> |---|---|---|
> | **Desktop app** (Normal ane Cloaking banne) | **Python**: `python-engine/normal`, `python-engine/cloaking` | [NORMAL-vs-CLOAKING.md](NORMAL-vs-CLOAKING.md) |
> | **CLI** | **TypeScript**: `src/core/` | Aa file na section E, F, G, H |
>
> Etle E thi H ma lakheli badhi vastu app ma chale j evu nathi. App ma shu haju baki chhe teni yadi: NORMAL-vs-CLOAKING.md section 5.

> Note: Aa file current working tree (uncommitted changes sathe) par aadharit chhe — `cloaking.ts`, `cloak-logic.ts`, `cloak-probe.ts`, `cloak-variants.ts`, `renderer.ts` runtime-watch + stealth layer, `html-parser.ts` lazy/inline-script parsing, `python-engine/`, `python-bridge.ts`, etc. hju commit thaya nathi.

---

## A. Clonexa shu chhe?

Clonexa ek **desktop app** chhe (Windows / macOS / Linux) je koi pan website ne **puri download** kari ne tamara computer par **offline** chalavi shake evi copy banave chhe — HTML, CSS, JS, images, fonts, video, SVG badhu. Download pachhi badha links **local path** ma rewrite thay chhe, etle internet vagar pan site chale.

Be rite vaparay:

| Rit | Kevi rite | Kone mate |
|---|---|---|
| Desktop app | Window, buttons, progress | Normal user |
| CLI | `npm run cli -- https://example.com` | Script / automation |

App **Python engine** vapre chhe, CLI **TypeScript engine** (`src/core/`).

---

## B. Technology stack (tuku ma)

| Bhaag | Technology | Kaam |
|---|---|---|
| App shell | Electron 45 | Chromium + Node.js = desktop app |
| UI | Vue 3 + Vuetify 4 + Pinia + Vue Router + vue-i18n | Screens, buttons, state |
| Build | electron-vite / Vite, electron-builder | Compile + installer |
| Crawl engine (app) | Python + Playwright + httpx + BeautifulSoup | Page render, files download, links shodhva |
| HTTP (CLI) | undici | Files download |
| Parsing (CLI) | cheerio (HTML), postcss (CSS), regex (JS/SVG) | Links shodhva |
| JS render (CLI) | puppeteer-core + tamaro installed Chrome/Edge | React/Vue/SPA sites render karva |
| Database | better-sqlite3 | Projects, URL queue, logs, settings |
| Other | p-queue, robots-parser, tough-cookie, node-cron, uuid | Parallel, robots, cookies, schedule |

---

## C. Electron na 3 bhaag — app kevi rite khule chhe

```
┌──────────────────────────────┐
│ RENDERER (src/renderer)      │  Vue UI — je tame screen par juo chho
│  window.api.startCrawl()     │
└──────────────┬───────────────┘
               │ (preload bridge — src/preload, window.api)
               ▼ IPC: 'crawl:start'
┌──────────────────────────────┐
│ MAIN (src/main)              │  Node.js — window, tray, DB, IPC handlers
│  new PythonCrawler().start() │
└──────────────┬───────────────┘
               │ python-bridge.ts: alag process, stdin/stdout par JSON lines
               ▼
┌──────────────────────────────┐
│ PYTHON ENGINE (python-engine)│  Crawl — render, download, parse, save
└──────────────────────────────┘
        │            │
     Internet      Disk        (SQLite ma Main process lakhe: clonexa.db)
```

- **Renderer** ne files/network no direct access nathi (`contextIsolation: true`, `nodeIntegration: false`). Ae fakt `window.api` na functions j vapri shake.
- **Preload** (`src/preload/index.ts`) safe bridge chhe.
- **Main** (`src/main/index.ts`) startup ma: DB khole → "crawling" status vala projects ne "idle" kare (crash recovery) → IPC handlers register kare → window + tray banave → auto-update + cron schedules restore kare.

Dev mode (`npm run dev`) ma window `http://localhost:5173` load kare chhe (hot reload). Installed app ma `out/renderer/index.html` file thi load thay chhe.

### Mukhya IPC channels
| File | Channels |
|---|---|
| `src/main/ipc/project-handlers.ts` | `project:create/get/get-all/update/delete`, `settings:get/update/test-proxy` |
| `src/main/ipc/crawl-handlers.ts` | `crawl:start/pause/resume/cancel/retry-failed`, `crawl:set-concurrency`, `crawl:set-request-delay`, `crawl:set-download-speed-limit`, `crawl:get-stats`, `crawl:is-running`, `crawl:get-active`, `log:get/clear`, `auth:capture-cookies` |
| `src/main/ipc/schedule-handlers.ts` | `schedule:set/remove/get-all/is-scheduled` |
| `src/main/index.ts` | `dialog:*`, `shell:*`, `project:get-files`, `fs:dir-has-files`, `chromium:detect`, `update:*`, `app:*` |

---

## D. Project create thay tyare shu thay?

1. Home screen par URL nakho → **Normal Full Site** athva **Cloaking Full Site** (Enter = Normal). Project ma `mode` save thay. Sidebar ma pan aa j be button chhe.
2. `project:create` → `defaultCrawlConfig()` (`src/core/types.ts`) + Settings na defaults + form ni values merge thay.
3. Project SQLite na `projects` table ma save thay.
4. `crawl:start` → Main process mode pramane cloaking/proxy config set kare, pachhi `PythonCrawler` banave je `python-engine/<mode>/engine.py` chalu kare.

### Default config (mahatva na)
| Setting | Default |
|---|---|
| maxDepth | 5 (Normal / Cloaking Full Site button = 0 = unlimited) |
| concurrency | 4 parallel |
| requestDelay | 100 ms |
| timeout | 30 s |
| retries | 3 |
| enableJsRendering | **true** (DownloadForm ma pan have true) |
| respectRobotsTxt | true |
| useSitemaps | true |
| domainRestriction | same-host |
| userAgent | Desktop Chrome 131 UA (CLI ma `Clonexa-CLI/1.0`) |
| **cloaking** | `enabled: true, strategy: 'auto'`, pan app ma start vakhte **mode** nakki kare: Normal = bandh, Cloaking = chalu |

---

## E. CLONING — step by step (`src/core/crawler.ts`)

> **Fakt CLI.** App no flow: NORMAL-vs-CLOAKING.md section 1.3 ane 2.3.

```
start()
 ├─ 1. JS renderer launch (headless Chrome)         [enableJsRendering]
 ├─ 2. robots.txt fetch + crawl-delay               [respectRobotsTxt]
 ├─ 3. Queue seed:
 │     • resume?      → pending URLs DB mathi
 │     • incremental? → badha junaa URLs (ETag/304 check)
 │     • fresh        → start URL + sitemap.xml na URLs
 ├─ 4. Auth cookies set
 ├─ 5. (mode = cloaking hoy to entry page ni pre-check; CLI ma mode normal chhe etle chalti nathi)
 ├─ 6. processQueue()  — N URLs parallel
 │     └─ processUrl() darek URL mate (niche)
 ├─ 7. rewriteAllUrls() — badha links local path ma
 └─ 8. renderer close, stats, status = completed
```

### `processUrl()` — ek URL nu jeevan
1. **Canonicalize** — `fbclid/gclid/msclkid` jeva params URL mathi kadhi nakhe (`stripMetaParams`).
2. **Page limit** check (`maxPages`).
3. **robots.txt** check → blocked hoy to `skipped`.
4. **Filters** (`filters.ts`) — domain, depth, regex include/exclude.
5. **Incremental** hoy to `If-None-Match` / `If-Modified-Since` header.
6. **Cloaking identity nakki karo** — HTML page chhe ane `shouldUseMeta(url)` true chhe? To URL ma `fbclid` umero, Facebook Referer + Facebook in-app UA vapro.
7. **Fetch**:
   - HTML + renderer chalu → `renderer.render()` (headless Chrome). Fail thay to static download fallback.
   - Baki badhu → `downloader.download()` (undici). Moti files direct disk par stream thay.
8. **Cloaking safety net** — normal fetch nu HTML "placeholder" jevu laage athva temaa cloaking JS signals hoy, to ek vaar social identity sathe re-fetch.
9. **MIME filter** → allowed nathi to skip.
10. **Extension filter** — file save na karvi hoy to pan parse kari ne links shodhe.
11. **Save** — `urlToFilePath(url)` → `storage.save()`. Udaharan:
    - `https://site.com/about` → `site.com/about/index.html`
    - `https://site.com/a.css?v=2` → `site.com/a_<hash>.css`
12. **DB update** — `urls` table ma `completed`, local path, size, ETag, Last-Modified.
13. **Parse** → nava URLs shodhi ne `enqueueUrl()` (depth +1 fakt HTML mate).

### Parsers (`src/core/parser/`) — links kya thi male chhe
| Parser | Shu shodhe |
|---|---|
| `html-parser.ts` | `<a>`, `<img>`, `<link>`, `<script src>`, `srcset`, `<source srcset>` (have standalone pan), `<video>/<audio>`, `<track>` **(navu)**, **lazy attributes** `data-src`, `data-lazy-src`, `data-srcset`, `data-bg`... **(navu)**, `<iframe>`, inline `style`, **inline `<script>` blocks ne JS parser thi scan (navu)**, favicon |
| `css-parser.ts` | `url(...)`, `@import` |
| `js-parser.ts` | `import()`, `fetch()`, asset strings, **SPA routes `path: '/x'`, `to: '/y'` (navu)** — extension vagar na `/path` ne HTML maane |
| `svg-parser.ts` | `href`, `xlink:href`, `url()` |
| `srcset-parser.ts` | `srcset` value tod-vu |
| `sitemap-parser.ts` | `<loc>` (sitemap index + `.xml.gz` pan) |

### JS Renderer (`src/core/renderer.ts`)
Tamaro installed Chrome/Edge shodhe (`findChromium()`), puppeteer-core thi headless chalave. Ek page render karvanu flow:

1. Navu tab, UA + cookies set (`applySession`).
2. **Stealth layer** (section H) inject.
3. **History API hook** — `pushState/replaceState` thi je SPA routes khule te `__clonexaRoutes` ma bhega kare.
4. Viewport 1366×900, browser jeva headers (`Accept-Language`, `Sec-Fetch-*`), jarur hoy to `Referer`.
5. Request interception — image/css/script/font/media + **xhr/fetch** URLs bhega kare.
6. `goto(..., 'domcontentloaded', 45s)` → network idle (max 8s) → user `jsRenderWaitTime`.
7. **DOM settle** — MutationObserver thi 1.2s sudhi koi badlav na thay tyare (max 12s).
8. **revealInteractiveContent** — "Load more / Show more / Next / Play / Start", tabs, accordions, `<summary>` vagere par max 12 click.
9. **autoScroll** — niche sudhi scroll (lazy images load thay).
10. SPA routes + intercepted resources + final `page.content()` return. Error aave to pan je DOM bani gayu hoy te bachave.

### Offline link rewrite (`src/core/url-rewriter.ts`)
Crawl puru thaya pachhi badha HTML/CSS files vanchi ne darek URL ne **relative local path** ma badle (`rewriteHtml`, `rewriteCss`, `srcset` pan). Lookup karta pehla `fbclid` jeva params kadhi nakhe, etle `?fbclid=...` vala links pan sacha local file par jaay.

### Storage + State
- **Files**: default `Downloads\<project>\<host>\...` (`storage.ts` — safe filenames, sacho extension, duplicate path mate unique naam).
- **SQLite** (`%APPDATA%\Clonexa\clonexa.db`): `projects`, `urls`, `settings`, `logs`.
- `urls` table ne lidhe **Pause / Resume / crash pachhi resume / Retry failed / Incremental update** shakya bane chhe.

---

## F. Downloader (`src/core/downloader.ts`)

> **Fakt CLI.** App ma download Python `httpx` kare chhe.

- undici HTTP client, gzip/deflate/brotli.
- Cookie jar (tough-cookie), Basic auth / cookie auth fakt origin host mate.
- Proxy, speed limit (KB/s), request delay, retries + retry delay, timeout.
- Live concurrency / delay / speed badlay shake (UI mathi crawl chalu hoy tyare).
- **Navu**: browser-jeva headers — `Upgrade-Insecure-Requests`, `Sec-Fetch-Dest/Mode/Site/User`, `Accept` ma avif/webp — jethi bot-filter real page aape.

---

## G. CLOAKING — sauthi mahatva no navo bhaag (`src/core/cloaking.ts`)

> Aa TypeScript (CLI) engine nu varnan chhe. App nu Python engine G.2, G.5, G.6, G.7 ane marker na niyam **sarkha** vapre chhe (`cloak_detect.py`, `profiles.py`), pan aa farak chhe:
> - Main mirror ma **normal** page rahe, Meta version nahi.
> - Identity ekvaar jeete pachhi na pages par **fakt te j** try thay.
> - Runtime watch no report (G.13), gate ni replay (G.14) ane gate endpoint skip (G.15) Python ma **nathi**.
> - Chhupa page na files (bija domain na pan, G.9) have Python ma pan download thay chhe, pan te fakt `alternate/` ma rahe. JS code ma lakhela asset URL (G.11) Python ma shodhata nathi.

### G.1 Cloaking etle shu?
Ketlik sites (mukhya roop thi ad landing pages) **be alag page** batave chhe:

| Kone | Shu male |
|---|---|
| Normal visitor / bot / ad reviewer / `facebookexternalhit` | **"Safe" page** (decoy, sadu page) |
| Facebook ad par click kari ne aavelo real mobile user (`fbclid` param + Facebook referer + FB in-app browser) | **"Premium" / real page** |

Site aa nakki kare chhe: **URL param** (`fbclid`, `gclid`, `msclkid`), **Referer** header, **User-Agent**, athva **JavaScript** ma `document.referrer` check kari ne.

Clonexa nu kaam: **pote Facebook-thi-aavelo user hoy evu dekhai**, jethi real page clone thay.

### G.2 Meta identities (`META_SOCIAL_PROFILES` in `types.ts`)
Darek HTML page aa **6 Meta visitor** tarike kholay chhe:

| id | App + device | Referer | URL params |
|---|---|---|---|
| `facebook-ios` | Facebook app, iPhone | `https://m.facebook.com/` | `fbclid` |
| `facebook-android` | Facebook app, Android | `https://lm.facebook.com/` | `fbclid` |
| `instagram-ios` | Instagram app, iPhone | `https://l.instagram.com/` | `fbclid`, `utm_source=ig` |
| `instagram-android` | Instagram app, Android | `https://l.instagram.com/` | `fbclid`, `utm_source=ig` |
| `messenger-ios` | Messenger app, iPhone | `https://l.messenger.com/` | `fbclid` |
| `facebook-desktop` | Facebook, desktop Chrome | `https://www.facebook.com/` | `fbclid`, `utm_source=facebook`, `utm_medium=paid` |

- `fbclid` = `IwAR<random>`, crawl dith ek vaar banave.
- Darek identity no **device fingerprint** pan te j device jevo (section H): screen size, touch, `navigator.platform`, client hints.
- `facebookexternalhit` UA **jaani joi ne nathi** — cloakers e UA ne safe page j batave chhe.
- `cloaking.profiles` thi list badli shakay.

### G.3 Strategy (`CloakingConfig.strategy`)
| Strategy | Vartan |
|---|---|
| `auto` (default) | Darek HTML page normal kholo, pachhi ek pachhi ek Meta identity thi kholo jya sudhi koi alag page na batave |
| `meta` | Badha HTML pages seedha pehli Meta identity thi |
| `normal` | Cloaking bandh |

> App ma project no **mode** nakki kare: Normal = `normal`, Cloaking = `auto`. CLI ma setting nathi, hamesha `auto`.

### G.4 Darek page nu flow (`auto`)

```
 HTML page ──► 1. Normal fetch (crawler no UA, referer nahi, params nahi)
                         │
               2. Meta identities ek pachhi ek (je identity e aa site par pehla cloak pakdyu te pehli):
                    facebook-ios → facebook-android → instagram-ios → instagram-android → messenger-ios → facebook-desktop
                    darek vakhte isCloaked(normal, meta)?  ha → STOP, aa identity "revealedBy"
                         │
               3. Koi alag na male, pan normal page khaali/placeholder ke cloaking JS vadu hoy
                    → pehli identity nu version vaparo ("safety-net")
                         │
               4. Alag malyu → main mirror ma Meta version + _cloaking ma banne versions + evidence
                  Alag na malyu → main mirror ma normal version, _cloaking ma kai nahi
```

Kharch: cloaked nathi te page mate **1 + 6 = 7 fetch**. Cloaked site par jeetnari identity pehli try thay, etle ghana pages par 2 fetch.

### G.5 `isCloaked(normalHtml, metaHtml)` — be page alag chhe ke nahi
Koi pan **ek** signal male to "cloaked":

1. Scripts/styles kadhya pachhi text length ma **15% thi vadhu** farak.
2. `<title>` alag.
3. `<link rel="canonical">` alag.
4. `og:url` ke `og:title` alag.
5. Visible words no **Jaccard similarity < 0.55** (banne ma 8+ words hoy tyare).
6. Structure — links / images / headings count ma **60% thi vadhu** farak (max count > 4 hoy tyare).

### G.6 `isSuspiciousPlaceholder(html)` — page "khaali" laage chhe?
- Scripts/styles vagar text **400 characters thi ochho**, athva
- "checking your browser", "just a moment", "cf-chl", "attention required", "access denied" jeva shabdo.

### G.7 `hasCloakingSignals(html)` — JS-based cloaking
Fakt **inline** `<script>` (src vagar na) check kare:
- `document.referrer` ni aaspaas (200 chars) `facebook / fb.com / instagram / t.co / tiktok`.
- `facebookexternalhit` athva `fbclid` shabd.

(General `navigator.userAgent` ke `utm_*` check jaani joi ne nathi — false positive aavta hata.)

### G.8 URL cleaning
- `stripMetaParams()` — queue, storage, rewrite badhe `fbclid/gclid/msclkid` ane identities na params (`utm_source`, `utm_medium`) kadhi nakhe. Etle ek j page be vaar crawl na thay ane offline copy ma clean filenames rahe.
- Fetch vakhte j `buildMetaUrl()` fari param umere.
- Static assets (CSS/JS/images) hamesha normal identity thi j fetch thay — fakt HTML (ane `other` type) par social identity lage.

### G.9 Cloaked pages nu alag storage (`src/core/cloak-variants.ts`)
Je page **confirm cloaked** thay (banne variant fetch kari ne `CloakingManager.compare()` farak batave), teni banne copy alag rakhay chhe:

```
<output>/
├── site.com/                         ← main offline mirror (pehla jevu j; cloaked page nu alternate version)
└── _cloaking/site.com/
    ├── normal/site.com/...           ← normal visitor ne dekhati site (safe/decoy), website jevi j structure
    ├── alternate/site.com/...        ← Facebook-visitor ne dekhati site, website jevi j structure
    ├── alternate/<cdn-host>/...      ← chhupa page e bija domain thi vaparela files
    ├── logic/<page>/...              ← fakt cloaking JavaScript + cloak-logic.json (G.11)
    └── evidence/
        ├── differences.json          ← darek page: kya signals alag, fingerprints, `revealedBy` (kai Meta identity), `profilesChecked`, kaya assets fakt ek variant ma
        └── conditions.json           ← normal identity + badhi 6 Meta identities (UA, referer, params, device), ane site dith kai identity e cloak pakdyu
```

- `_` prefix etle site no potano `/normal` path kyarey takrai nahi.
- Darek variant folder **website nu exact clone** chhe: ek folder per host, site na potana paths, page server e mokalyu te j HTML (`page.content()` nu badlayelu DOM nahi — `exactCopy` batave), ane page ni darek file ni potani copy (CSS ni andar na fonts/images pan). Etle variant folder ekalu offline khule.
- Redirect pachhi nu page (jem ke `/r-2e41za4yn5.html`) pan potana path par save thay.
- Bija (uncloaked) pages na links main mirror par jay.
- Je pages cloaked nathi te fakt main mirror ma j rahe (`_cloaking` ma kai nahi).
- Alag storage bandh karvu hoy to `cloaking.saveVariants: false` (detection pachhi pan chale).

### G.10 Cloaking pakdayu pan "reveal" na thayu (`findMarkers()`)
Ketlik sites **visitor na desh (IP)** thi nakki kare chhe — tya koi User-Agent / referer kaam nathi aavtu. Chhata cloaking software potana nishan chhodi jaay chhe, te Clonexa darek page par shodhe chhe:

| Marker | Taakat | Udaharan |
|---|---|---|
| Header naam/value ma `cloak`, `safe page`, `money page`... | strong | `x-td-reason: cloak_fallback` |
| Script ma jaanita cloaker / TDS | strong | `keitaro`, `binom`, `adspect`, `trafficarmor`, `cloakit`, `hideclick`, `magicchecker`, `palladium`... |
| `Vary` ma desh header | weak | `Vary: CF-IPCountry` |
| `Vary` ma `Referer` | weak | `Vary: Referer` |

1 strong athva 2 weak = **cloaking confirm**. Jo 6 Meta identities mathi koi alag page na batave:
- Page `_cloaking/<host>/normal/<host>/` ma save thay (alternate nathi, kem ke chhupu page malyu j nathi).
- `differences.json` ma `unrevealedPages`: markers, `visitorCountry` (Cloudflare `/cdn-cgi/trace` thi, jem ke `IN`), ane `hint` — shu karvu (target desh no proxy). (`visitorCountry` ane `hint` fakt CLI engine ma.)
- Log ma ek vaar warning: "Cloaking detected ... but the hidden page was not revealed ...".

**Udaharan — capitalsyncpro.com:** Cloudflare Worker `x-td-tier: tier3` → `cloak_fallback`; India (`IN`) mathi badhi 6 identity ne safe page. Reveal karva mate Settings → Proxy ma target desh (US/UK/CA/AU) no **residential** proxy.

Proxy: downloader ane browser banne vapre chhe; browser have proxy username/password pan aape chhe (`page.authenticate`). CLI ma: `--proxy http://user:pass@host:port`.

**Proxy chale chhe ke nahi (`src/core/proxy-check.ts`):**
- Settings → Proxy → **Test Proxy** button: form ma lakhelo proxy (Save pehla pan) `https://www.cloudflare.com/cdn-cgi/trace` par proxy thi jay chhe ane batave: ✅ IP, desh, ms — athva ❌ karan (khotu username/password `407`, port band, host malyo nahi, timeout).
- CLI ma darek clone ni sharuat ma log ma ek line (app ma fakt `Proxy ON: …` / `Proxy OFF`, proxy chale chhe ke nahi te check thatu nathi): `Proxy: off, using the direct internet connection` athva `Proxy host:port is working (websites see IP, GB), N ms` / `… is NOT working: …` (warn).

### G.11 Cloaking JavaScript: game tya thi shodhi ne clone (`src/core/cloak-logic.ts`)
Cloaked page na **badha scripts** tapasay chhe — chhupa page na ane normal (safe) page na banne, kem ke client-side cloak (jem ke Meta browser check kari ne swipe/redirect) ghani vaar safe page ma j hoy chhe:

| Kyathi | Kevi rite |
|---|---|
| Inline `<script>` | page na HTML mathi |
| `<script src>` | **koi pan domain** (site, CDN, TDS server) |
| Runtime ma load thayela | bija JS e chalti vakhte umerela scripts (browser na network mathi) |

Darek script ne `analyzeScript()` score aape:

| Kind | Shu kare | Weight |
|---|---|---|
| `meta-app-check` | `navigator.userAgent` ma `FBAN/FBAV/FB_IAB/Instagram/Messenger` | 4 |
| `cloaker` | keitaro, binom, adspect, … | 4 |
| `traffic-flag` | `__overlayActive`, `TRAFFIC_PAGE_TYPE`, `_td_…`, white/money/safe page | 3 |
| `back-button` | `history.pushState` + `popstate` (back dabavo to bije mokle) | 3 |
| `click-id` | `fbclid`, `gclid`, `ttclid`… | 2 |
| `referrer-check` | `document.referrer` (+ facebook/instagram hoy to +2) | 1–3 |
| `bot-check` | `navigator.webdriver`, HeadlessChrome, facebookexternalhit… | 2 |
| `geo-check` | ipapi / ipinfo / `cdn-cgi/trace` / timezone | 2 |
| `obfuscated` | `eval(atob(…))`, encoded code | 2 |
| `swipe`, `redirect`, `content-swap`, `device-check` | touch/swipe, `location.replace`, `document.write`, `maxTouchPoints` | 1 |

Score **3 ke vadhu = cloaking logic**. Ekla swipe/slider (score 1–2) ne page code ganay, pan Meta check athva cloaker flag sathe hoy to cloaking.

```
_cloaking/<host>/logic/<page>/
├── alternate-inline-04.js        ← chhupa page na cloaking inline scripts (asal kram number)
├── normal-inline-09.js           ← safe page na cloaking inline scripts
├── <host>/<path>.js              ← cloaking external scripts (site ni j path par)
└── cloak-logic.json              ← badha scripts: role (cloaking/page/third-party), score,
                                    findings (kind, line, snippet), navigation, decisionHeaders
```

**Vadharana scripts download thata nathi:** ad / analytics / tracker hosts (doubleclick, googlesyndication, googletagmanager, google-analytics, imasdk, fundingchoices, connect.facebook.net, clarity, hotjar, taboola, outbrain, …) `isThirdPartyTracker()` thi chhodi devay. Page na HTML ma temno `<script>` tag asal jem j rahe (exact copy), fakt file nathi aavti; `cloak-logic.json` ma `third-party` tarike yadi chhe.

**Code ni andar lakhela files pan:** chhupa page na JS ma lakhela asset URL (jem ke random image pool) pan download thay ane variant folder ma copy thay.

- `navigation.redirects`: jem ke `/?fbclid=…` → `/r-2e41za4yn5.html?_t=…`. `decisionHeaders`: jem ke `x-td-reason: direct_offer`.
- **Server-side logic** (kone kayu page aapvu — Cloudflare Worker vagere) server par j chale chhe ane visitor ne kyarey mokalati nathi. Joiye to chhe ke te pan `_cloaking` folder ma as-it-is aave, **pan bahar thi te shakya nathi**. Teni jagya e G.12 no probe bahar thi niyam shodhe chhe ane `logic/<page>/cloaking-flow.js` ma te cloak nu reconstruction lakhay chhe (asal server code nahi).

### G.12 Cloaking ni conditions shodhvi (`src/core/cloak-probe.ts`)
Site nu **pehlu cloaked page** male etle Clonexa te page fari khole chhe, **darek vakhte ek j vastu badli ne**, ane jove chhe ke chhupu page aave chhe ke safe page:

| Test | Shu badlay | Shu shodhe |
|---|---|---|
| `baseline` | kai nahi (pura Meta visitor) | sharuat |
| `no-click-id` | `fbclid` kadhi nakhe | fbclid jaruri? |
| `no-utm` | `utm_*` kadhe (Instagram/desktop identity) | utm jaruri? |
| `no-referer` | Facebook referer kadhe | referer jaruri? |
| `plain-browser` | Meta app ni jagya e normal Safari/Chrome | in-app browser jaruri? |
| `desktop` | phone ni jagya e desktop | mobile jaruri? |
| `no-javascript` | JavaScript bandh | server ke client? |
| `http-normal` / `http-baseline` | browser vagar, server nu kachu HTML | server ke client? |
| `http-no-proxy` | proxy vagar (fakt proxy chalu hoy to) | desh jaruri? |
| `baseline-again` | fari pehlu test | site e IP blacklist karyo? |

- Darek browser test **navi, cookie vagar ni** browser profile ma chale chhe, ane darek HTTP test navi cookie jar sathe, etle ek test bija par asar na kare.
- Chhupu page chhe ke nahi: test page ne chhupa ane safe page sathe sarkhavi ne (je vadhu mile te).
- Parinam: `_cloaking/<host>/evidence/conditions-found.json`: `rule` (ek line ma niyam), `conditions` (darek mate `required` / `not needed` / `unknown` / `not tested`), `cloakingSide` (`server` / `client` / `hybrid`) ane `sideReasons`, `decisionPoint` (HTTP redirect, tracker/TDS domain, JS redirect), `serverStack` (Cloudflare, Worker, Nginx, Apache, PHP, Node, WordPress…), `decisionHeaders`, `tests`, `reliable`, `notes`.
- Log ma ek line: `Cloaking conditions for <host>: <rule> | side: … | …`.
- Site dith ek j vaar (lagbhag 10 page load). Bandh karvu hoy to app ma Settings → Cloaking → **Work out cloaking conditions** (config ma `cloaking.probeConditions: false`).
- `http-no-proxy` test tamara **potana IP** thi site par jay chhe.

**Udaharan, capitalsyncpro.com (UK proxy):** `Hidden page shown when: Meta in-app browser` · side `hybrid` (server HTML 102 KB vs 53 KB, JS bandh hoy to pan chhupu page, ane page scripts `__overlayActive` vapre) · `HTTP redirect by the site's server: /?fbclid=… → /r-2e41za4yn5.html` · stack `Cloudflare`, `Cloudflare Worker (x-td-worker: csp-ownhouse-2.0.0)`.

### G.13 Runtime watch — regex ne badle real browser ma joi ne (`renderer.ts` + `cloak-logic.ts`)

Minified ke obfuscated cloak/swipe logic regex thi pakadvi aghari chhe. Etle Clonexa page ne **real browser ma chalavi ne**, andar thi joi ne pakde chhe: code **shu kare** chhe te — kaya file/line e — browser ne khabar chhe, bhale naam gum hoy.

- `installLogicHooks` (`renderer.ts`) page ma `evaluateOnNewDocument` thi inject thay. Ae hook kare:
  - `addEventListener` / `on*` handlers (touch/pointer/mouse/wheel/popstate…), `history.pushState/replaceState`, `window.open`, `document.write/writeln`, `Element.innerHTML`, `fetch`, `XMLHttpRequest`.
  - Darek event `__clonexaTrace` (TRACE_BINDING) thi report thay: `action` (listen/fired/history/open/write), `script`, `line`, `column`, ane `phase` (`load` ke `swipe`).
- `swipePage()` — page load pachhi browser ma khari swipe (up pachhi left, touch ke mouse) kare, jethi "swipe pachhi j redirect" vali logic fire thay ane `phase: 'swipe'` ma record thay.
- `analyzeRuntime(trace)` (`cloak-logic.ts`) events ne score aape (navigate swipe=4, load=3, history/open/write 1–3, swipe-gesture fire 3 jo effect hoy). `mergeRuntime()` aa runtime findings ne regex findings sathe bhege kare. `cloak-logic.json` na finding par `seen: 'runtime'` lagay.
- **Hidden page + normal page banne** par watch thay: cloaked page nu normal (safe) version pan `watchNormalPage()` thi watch thay, kem ke client-side cloak ghani vaar safe page na JS ma j hoy.

> Gate capture (G.14) alag chhe: te **darek scripted render** par chale (fakt watch time nahi), event-watch (`events` flag) fakt `watchLogic` time.

### G.14 Gate cloaking — "dimag" nu copy-to-copy clone (`renderer.ts`, `cloak-logic.ts`, `cloak-probe.ts`, `crawler.ts`)

Ketlik sites (jem ke **crmaverix.com**) client-side **gate** vapre: safe page badha ne ek j male chhe, pan temaa ek nano script (jem ke `vg.js`) visitor-data (referrer, screen) ek **server endpoint** (jem ke `/visitor-check`) par POST kare. Server `{allowed, html}` pachho aape — chhupu page athva 403 — ane script te reply `document.write` / `innerHTML` thi page ma lakhe. **Nirnay server par chale chhe, kyarey download thato nathi.** Clonexa aa 3 rite "dimag" pakde chhe:

1. **Gate script detect** — `cloak-logic.ts` ma navu kind `gate`: `fetch`/XHR/`sendBeacon` + `document.write`/`innerHTML` thi page swap = "server ne puchhi ne page badle chhe". Weight 4 → cloaking. `logic/` folder ma te script 'gate' tarike markay.
2. **Chhupu HTML save** — runtime hooks gate no reply (`gateDocument`) pakde: same-origin reply ke `document.write`-ma lakhayelu HTML (sauthi motu rakhe). Ae `_cloaking/<host>/alternate/` ma chhupa page tarike save thay.
3. **Gate ne seedhu probe** — `cloak-probe.ts` ma `planGateProbe`/`runGateCase`/`interpretGateProbe`: pakdelo gate POST (undici thi, proxy sathe) **fari fari replay** thay, darek vakhte ek factor badli ne (no-referer, other-referer, plain-browser, desktop, no-click-id, no-proxy). Server kai condition e chhupu page aape te `conditions-found.json` ma `gateProbe` ma lakhay.

`GateCall` (url, method, requestBody, status, script/line) probe ne replay karva mate rakhay. Request interception vakhte navigation headers fakt **pehla document request** par j lagay (badha request par nahi, nahi to external scripts break thata hata).

**Udaharan, crmaverix.com:** safe page badha ne same; `vg.js` → `/visitor-check` POST; server chhupu XStream page (≈128 KB) ke 403. Rule: *Meta referer AND mobile device hoy tyare chhupu page* (`reliable: true`).

### G.15 Gate endpoint ne page na ganvu (`crawler.ts`)

`/visitor-check` jevo gate endpoint ek **API** chhe, page nahi — tene crawl kariye to khotu folder/page bane. Etle:

- `registerGateEndpoint(url)` — render dith male te gate endpoints (`rendered.gateEndpoints`, `gateCall`, variant na `gateCall`) set ma nondhay.
- `isGateEndpoint(url)` — `processUrl` ni sharuaat ma check; male to skip reason `gate-endpoint`.
- Gate capture have **darek scripted render** par chale chhe (G.14), etle normal crawl render vakhte j endpoint register thai jaay chhe — queue ma `visitor-check` dequeue thay te **pehla**. (Pehla normal render par `watchLogic` false hato → hooks install na thata → race ma `visitor-check` page tarike crawl thato hato; have fixed.)

---

## H. Anti-bot "Stealth" layer + device emulation (`renderer.ts`)

> **Fakt CLI.** Python engine fakt User-Agent, screen size ane mobile flag badle chhe; niche nu table tema lagu padtu nathi.

Headless Chrome ne te j device jevo dekhadva mate, je identity vapray chhe (`DEVICES` table):

| Vastu | Desktop | iPhone | Android |
|---|---|---|---|
| Screen | 1366×900, scale 1 | 390×844, scale 3, touch | 412×915, scale 2.625, touch |
| `navigator.platform` | `Win32` | `iPhone` | `Linux armv81` |
| `maxTouchPoints` | 0 | 5 | 5 |
| `window.chrome` | hoy | **nathi** (Safari) | hoy |
| `navigator.userAgentData` / client hints | Chrome | **nathi** (Safari) | Android WebView |
| `deviceMemory` | 8 | **nathi** (Safari) | 8 |
| PDF plugins | 5 | 0 | 0 |
| WebGL | Intel | Apple GPU | Adreno 740 |

Badha devices mate: `navigator.webdriver` → `undefined`, `languages` → `['en-US','en']`, notifications permission fix.

- Referer fakt `page.goto({ referer })` thi jaay chhe — te header ane `document.referrer` banne set kare. Extra header ma pan mukvathi Chrome navigation block karto hato (`ERR_BLOCKED_BY_CLIENT`).
- Referer hoy tyare `Sec-Fetch-Site: cross-site` (Meta app mathi click jevu).
- Navigation fail thay ane tab ma Chrome nu error page hoy, to te page tarike **nathi** vaparatu (pehla te "alag page" ganai ne khotu cloaking batavtu).
- `tsx` (CLI) functions ne `__name()` ma wrap kare chhe; page ma te na hoy to stealth script crash thatu. Have page ma no-op `__name` pehla mukay chhe.

Chrome launch flags: `--disable-blink-features=AutomationControlled`, `--window-size=1366,900`, `--lang=en-US`, `--disable-infobars` vagere.

---

## I. Baaki features (tuku ma)

> ⚠️ Login/cookies, incremental update, extension/regex/MIME filters, robots.txt ane sitemap **app na Python engine ma haju chalta nathi** (UI ma option dekhay chhe). CLI ma filters, robots.txt ane sitemap chale chhe.

| Feature | Kya |
|---|---|
| Interactive login (browser window, 2FA/captcha chale) → cookies capture | `auth-manager.ts`, `auth:capture-cookies` |
| Cron schedule + incremental (304) update | `scheduler.ts`, `schedule-handlers.ts` |
| Filters — extension, regex, MIME, depth, max pages, max size, domain scope | `filters.ts` |
| robots.txt + crawl-delay + sitemaps | `robots.ts` |
| Live progress, speed, per-type stats, file tree, logs export | `ProgressView.vue`, `FileTree.vue`, `LogViewer.vue` |
| Taskbar progress, desktop notification, tray, theme, auto-update | `src/main/` |
| FileTree: navo `loadSeq` — juna project no slow response nava project nu tree overwrite na kare; `outputDir` set thay tyare reload | `FileTree.vue` (current change) |
| Output folder disambiguation — be project (ke juna leftovers) ek j folder ma files na bhega kare | `DownloadForm.vue` (current change) |

**Folder disambiguation (current change):** navo project no folder `<base>/<name>` hoy; pan e naam **biju project vapre chhe** athva **disk par pehlathी files chhe** (juno CLI clone / delete thayelo project), to `<name>-2`, `<name>-3`… fresh folder pasand thay — jethi Start pehla Files tab ma bija ni files na dekhay. Disk check navu IPC `fs:dir-has-files` thi (`DownloadForm.refreshDiskTaken`). Je project kyarey run na thayu hoy (status `idle`, 0 files) teno saved folder leftovers thi bharelo hoy to onMounted ma fresh folder par retarget thay. Pehla thi download karela project no potano folder (files sathe) exempt rahe.

---

## J. Commands

```sh
npm install                 # deps + better-sqlite3 rebuild
npm run dev                 # app hot-reload sathe
npm run cli -- https://example.com -d 0      # CLI full site
npm run cli -- https://example.com --js      # JS render sathe
npm run lint && npm run typecheck && npm test
npm run build               # out/ ma build
npm run build:win           # Windows installer (dist/) — Python engine haju bundle thatu nathi

# App ma clone karva pehla, ek vaar (normal ane cloaking banne folder ma):
cd python-engine/normal
python -m venv .venv
.venv/Scripts/pip install -r requirements.txt
```

---

## K. Code vanchta dhyan ma aaveli vastuo (possible issues)

Aa vastuo meh code vanchta joi — haju fix nathi kari:

1. **`--disable-features` be vaar** (`renderer.ts` launch args). Chromium ma chhello flag j lage chhe, etle pehlo (`IsolateOrigins,site-per-process`) ignore thay. Ane `AutomationControlled` e *blink feature* chhe, `--disable-features` nu nahi; `--disable-automation` pan Chrome no maanya flag nathi.
2. ~~**Fingerprint mismatch**~~ — sudhari didhu: have darek identity no device fingerprint (screen, touch, platform, client hints) UA sathe match thay chhe (section H).
3. ~~**DownloadForm userAgent `Clonexa/1.0`**~~ — have asar nathi: form khule tyare project no saved config (Settings no Chrome UA) te default ni upar lakhay jay chhe.
4. **`revealInteractiveContent` relative `<a href>` par click kare chhe** (text "Next", "More"...). Ae page ne bija URL par navigate kari shake, pachhi `page.content()` biju j page aape.
5. ~~**Probe fakt entry origin mate**~~ — have darek HTML page Meta identity sathe sarkhavay chhe.
6. ~~**Cloaking nu UI toggle nathi**~~ — app ma Normal / Cloaking mode thi nakki thay. CLI ma haju bandh karvano flag nathi.
7. **Tests** — have `cloak-variants.test.ts` (compare, variant storage, `analyzeRuntime`/`mergeRuntime`/`snippetAt`, obfuscated-swipe runtime, gate detection), `cloak-probe.test.ts` (page probe + gate probe: `gateBodyFor`/`gateUrlFor`/`gateAllowed`/`planGateProbe`), ane `proxy-check.test.ts` chhe (kul 103 pass). Pan `stripMetaParams`, `hasCloakingSignals`, `isSuspiciousPlaceholder` mate haju direct test nathi. Python engine mate **ek pan** automatic test nathi.
8. **Duplicate karta mode khovay chhe** — cloaking project nu duplicate Normal bane chhe (`ProjectView.vue`, `Sidebar.vue` `mode` mokalta nathi).
9. **Python engine na baki kaam** — puri yadi NORMAL-vs-CLOAKING.md section 5 ma.

---

## L. Ek line ma

**URL → mode (Normal / Cloaking) → Python engine → queue → render/download → nava URLs → save → SQLite ma progress → badha links local → offline website taiyaar; cloaking mode ma sathe `_cloaking/` folder pan.**
