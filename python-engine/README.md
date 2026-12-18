# Clonexa Python engines

Two **independent** Python crawl engines, one per project mode. They are driven by
the Electron app as sidecar subprocesses; the Electron + Vue UI, SQLite DB, logs
and status stay in the existing TypeScript app — only the crawl engine is Python.

```
python-engine/
├── normal/      # plain offline mirror (no cloaking)
│   ├── engine.py
│   ├── ipc.py
│   └── requirements.txt
└── cloaking/    # full crawl + cloaking on every page  (stage 3)
    └── ...
```

The two engines are fully separate (their own files and dependencies) so each can
be bundled on its own with PyInstaller.

## Run (dev)

```sh
cd python-engine/normal
python -m venv .venv
.venv/Scripts/pip install -r requirements.txt   # Windows
python engine.py --config path/to/config.json
```

## Build (packaged app)

The installers ship each engine as a standalone PyInstaller bundle, so users
need no Python. `npm run build:win|mac|linux|unpack` builds them automatically;
to build them alone (needs Python 3 on PATH, or `--python <exe>`):

```sh
npm run build:engines            # host arch
node scripts/build-python-engines.mjs --arch x64 --python <python>
```

Output: `build/python-engine/<arch>/<engine>/clonexa-<engine>[.exe]`, shipped by
electron-builder (`extraResources`) as `resources/python-engine/<engine>/`, where
`src/main/python-bridge.ts` looks first. Engines must be built on the OS they
run on; the release workflow does this per platform (and both arches on macOS).
JS rendering uses the user's installed Google Chrome (`channel="chrome"`);
without it the engine falls back to static-only crawling.

## IPC protocol (stdio, JSON lines)

The engine is started with `--config <file.json>`. It writes **one JSON object
per line to stdout** (events) and reads **one JSON command per line from stdin**.

### Config (input JSON)
```jsonc
{
  "url": "https://example.com/",
  "outputDir": "C:/out/example.com",
  "maxDepth": 0,            // 0 = unlimited
  "maxPages": 0,            // 0 = unlimited
  "concurrency": 4,
  "requestDelayMs": 100,
  "timeoutMs": 30000,
  "userAgent": "Mozilla/5.0 ...",
  "respectRobotsTxt": true,
  "domainRestriction": "same-host",   // same-host | same-domain | any
  "includeExtensions": [],
  "excludeExtensions": [],
  "maxFileSize": 104857600
}
```

### Events (stdout)
| type | fields |
|---|---|
| `log` | `level` (info/warn/error/debug), `message`, `url?` |
| `url-status` | `url`, `status` (completed/failed/skipped), `localPath?`, `size?`, `contentType?`, `error?`, `reason?` |
| `stats` | `downloaded`, `failed`, `queued`, `totalBytes`, `currentUrl?` |
| `done` | `downloaded`, `failed`, `totalBytes` |
| `error` | `message` (fatal) |

### Commands (stdin)
| cmd | effect |
|---|---|
| `{"cmd":"cancel"}` | stop as soon as possible, then emit `done` |
| `{"cmd":"pause"}` | stop dequeuing new URLs |
| `{"cmd":"resume"}` | continue |
