"""Clonexa — cloaking capture engine.

A standalone offline-mirror crawler that reveals and records server/client
cloaking. It mirrors the WHOLE site (every reachable page + assets) and, on
EVERY HTML page, also opens the page as each Meta-app visitor (Facebook /
Instagram / Messenger). When a page differs, the hidden ("real") page becomes
the main clone and both versions are stored side by side under:

    _cloaking/<host>/normal/     the page an ordinary visitor sees
    _cloaking/<host>/alternate/  the page a Meta-app visitor sees
    _cloaking/<host>/logic/      the cloaking JavaScript + cloak-logic.json + cloaking-flow.js
    _cloaking/<host>/evidence/   differences.json, conditions.json, conditions-found.json

Driven by the Electron host over stdio (see ../README.md).
Run: python engine.py --config config.json
"""
from __future__ import annotations

import argparse
import asyncio
import datetime
import hashlib
import json
import os
import re
import sys
from urllib.parse import urljoin, urlparse, urldefrag, urlsplit, urlunsplit, parse_qsl, urlencode

import httpx
from bs4 import BeautifulSoup

try:
    from playwright.async_api import async_playwright
except ImportError:
    async_playwright = None

import ipc
import cloak_detect
import cloak_logic
import cloak_probe
from profiles import meta_profiles, make_fbclid, DEFAULT_USER_AGENT

_STRIP_PARAMS = re.compile(r"^(fbclid|gclid|msclkid|dclid|_ga|mc_cid|mc_eid|utm_[a-z]+)$", re.I)
_HTML_TYPES = ("text/html", "application/xhtml")
_PAGE_EXT = {"", ".html", ".htm", ".php", ".asp", ".aspx", ".jsp"}
_ASSET_EXT = {
    ".css", ".js", ".mjs", ".json", ".png", ".jpg", ".jpeg", ".gif", ".webp",
    ".avif", ".svg", ".ico", ".bmp", ".woff", ".woff2", ".ttf", ".otf", ".eot",
    ".mp4", ".webm", ".mp3", ".ogg", ".wav", ".pdf", ".zip", ".map",
}

VARIANTS_ROOT = "_cloaking"
# Cap on files fetched from outside the crawl's domain scope for one hidden page.
MAX_HIDDEN_ASSETS = 400
# What the browser must have loaded a URL as for it to count as a page's file
# (leaves out documents and fetch/XHR calls, which are APIs or gates).
_FILE_RESOURCE_TYPES = {"stylesheet", "script", "image", "font", "media"}
_FILE_LINK_RELS = {"stylesheet", "icon", "apple-touch-icon", "preload", "modulepreload", "manifest", "mask-icon"}


def _now() -> str:
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def _safe_dir_host(url: str) -> str:
    """A hostname usable as a folder name (no port, no invalid characters)."""
    try:
        host = urlparse(url).hostname or "site"
    except ValueError:
        host = "site"
    return re.sub(r'[<>:"|?*]', "_", host)

# Runtime watch injected before any site code runs: records what the page's
# code does (listeners, history, navigation, document.write) and any fetch/XHR
# whose reply is written in as the page (a client-side gate).
_WATCH_SCRIPT = r"""
(() => {
  const E = [];               // runtime events
  let gate = null;            // the last request whose reply was written in
  let lastReq = null;         // most recent fetch/XHR {url,method,body,status}
  window.__clonexa = { events: E, getGate: () => gate };
  const stack = () => { try { throw new Error(); } catch (e) { return (e.stack||'').split('\n')[3]||''; } };
  const loc = () => {
    const s = stack();
    const m = s.match(/((https?:[^\s):]+)):(\d+):(\d+)/);
    return m ? { script: m[1], line: +m[3], column: +m[4] } : { script: location.href, line: 1, column: 1 };
  };
  const push = (action, detail) => { const l = loc(); E.push({ action, detail, phase: 'load', script: l.script, line: l.line, column: l.column }); };
  const ael = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function (t) { try { push('listen', String(t)); } catch(_){} return ael.apply(this, arguments); };
  const ps = history.pushState, rs = history.replaceState;
  history.pushState = function () { try { push('history', 'pushState ' + (arguments[2]||'')); } catch(_){} return ps.apply(this, arguments); };
  history.replaceState = function () { try { push('history', 'replaceState ' + (arguments[2]||'')); } catch(_){} return rs.apply(this, arguments); };
  const wo = window.open;
  window.open = function (u) { try { push('open', String(u||'')); } catch(_){} return wo.apply(this, arguments); };
  const dw = document.write;
  document.write = function () { try { push('write', 'document.write'); if (lastReq) gate = lastReq; } catch(_){} return dw.apply(this, arguments); };
  const markSwap = () => { if (lastReq) gate = lastReq; };
  try {
    const ih = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
    Object.defineProperty(Element.prototype, 'innerHTML', {
      configurable: true, enumerable: ih.enumerable, get: ih.get,
      set(v) { try { if ((this===document.body||this===document.documentElement)) markSwap(); } catch(_){} return ih.set.call(this, v); }
    });
  } catch(_){}
  const of = window.fetch;
  if (of) window.fetch = function (u, opt) {
    const url = (u && u.url) || String(u||''); const method = (opt && opt.method) || 'GET';
    const body = (opt && typeof opt.body === 'string') ? opt.body.slice(0, 2000) : null;
    const l = loc();
    return of.apply(this, arguments).then((r) => { lastReq = { url, method, body, status: r.status, script: l.script, line: l.line, column: l.column }; return r; });
  };
  const oo = XMLHttpRequest.prototype.open, osend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (m, u) { this.__m = m; this.__u = u; return oo.apply(this, arguments); };
  XMLHttpRequest.prototype.send = function (b) {
    const l = loc();
    this.addEventListener('load', () => { lastReq = { url: this.__u, method: this.__m, body: (typeof b==='string'?b.slice(0,2000):null), status: this.status, script: l.script, line: l.line, column: l.column }; });
    return osend.apply(this, arguments);
  };
})();
"""


def canonical(url: str) -> str:
    url, _ = urldefrag(url)
    parts = urlsplit(url)
    if parts.query:
        kept = [kv for kv in parts.query.split("&") if kv and not _STRIP_PARAMS.match(kv.split("=", 1)[0])]
        parts = parts._replace(query="&".join(kept))
    return urlunsplit(parts)


def _hash8(s: str) -> str:
    return hashlib.sha1(s.encode("utf-8", "ignore")).hexdigest()[:8]


def local_path_for(url: str, content_type: str) -> str:
    parts = urlsplit(url)
    host = parts.netloc or "site"
    path = parts.path or "/"
    is_html = any(t in content_type for t in _HTML_TYPES)
    seg = path.rsplit("/", 1)[-1]
    ext = os.path.splitext(seg)[1].lower()
    if path.endswith("/") or seg == "":
        path = path + "index.html"
    elif ext in _PAGE_EXT and is_html:
        path = path + "/index.html"
    if parts.query:
        d, base = os.path.split(path)
        name, e = os.path.splitext(base)
        path = f"{d.rstrip('/')}/{name}_{_hash8(parts.query)}{e or ('.html' if is_html else '')}"
    rel = f"{host}{path}".lstrip("/")
    rel = re.sub(r'[<>:"|?*\\]', "_", rel)
    # A URL may carry literal ".." segments; never let one leave the output folder.
    return "/".join("_" if seg == ".." else seg for seg in rel.split("/"))


def extract_links(html: str, base_url: str):
    pages, assets = set(), set()
    soup = BeautifulSoup(html, "html.parser")

    def add(target, raw):
        if not raw:
            return
        raw = raw.strip()
        if not raw or raw.startswith(("data:", "javascript:", "mailto:", "tel:", "#")):
            return
        try:
            target.add(canonical(urljoin(base_url, raw)))
        except ValueError:
            pass

    for a in soup.find_all("a", href=True):
        add(pages, a["href"])
    for tag in soup.find_all(["img", "script", "source", "video", "audio", "track", "embed"]):
        add(assets, tag.get("src"))
    for img in soup.find_all(["img", "source"], srcset=True):
        for part in img["srcset"].split(","):
            add(assets, part.strip().split(" ")[0])
    for link in soup.find_all("link", href=True):
        add(assets, link["href"])
    for tag in soup.find_all(attrs={"poster": True}):
        add(assets, tag.get("poster"))
    for iframe in soup.find_all("iframe", src=True):
        add(pages, iframe["src"])
    for m in re.finditer(r"url\(\s*['\"]?([^'\")]+)['\"]?\s*\)", html):
        add(assets, m.group(1))
    return pages, assets


def hidden_page_assets(html: str, base_url: str) -> set:
    """Files a hidden page needs. Unlike extract_links, skips <link>s that are
    not files (canonical, alternate, preconnect…), because these are fetched
    from any domain."""
    soup = BeautifulSoup(html, "html.parser")
    for link in soup.find_all("link"):
        rels = {str(v).lower() for v in (link.get("rel") or [])}
        if not rels & _FILE_LINK_RELS:
            link.decompose()
    return extract_links(str(soup), base_url)[1]


def extract_css(css: str, base_url: str):
    assets = set()
    for m in re.finditer(r"url\(\s*['\"]?([^'\")]+)['\"]?\s*\)", css):
        raw = m.group(1).strip()
        if raw and not raw.startswith("data:"):
            try:
                assets.add(canonical(urljoin(base_url, raw)))
            except ValueError:
                pass
    for m in re.finditer(r"@import\s+['\"]([^'\"]+)['\"]", css):
        try:
            assets.add(canonical(urljoin(base_url, m.group(1))))
        except ValueError:
            pass
    return assets


def external_scripts(html: str, base_url: str) -> list:
    urls = []
    for m in re.finditer(r"""<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']""", html, re.I):
        try:
            urls.append(urljoin(base_url, m.group(1)))
        except ValueError:
            pass
    return list(dict.fromkeys(urls))


def inline_scripts(html: str) -> list:
    """(type, code) for each inline <script> with a body."""
    out = []
    for m in re.finditer(r"<script\b([^>]*)>([\s\S]*?)</script>", html, re.I):
        attrs, raw = m.group(1), m.group(2)
        if re.search(r"\bsrc\s*=", attrs, re.I):
            continue
        code = raw.strip()
        if not code:
            continue
        tm = re.search(r"""\btype\s*=\s*["']?([^"'\s>]+)""", attrs, re.I)
        out.append(((tm.group(1).lower() if tm else "text/javascript"), code))
    return out


class Engine:
    def __init__(self, cfg: dict):
        self.cfg = cfg
        self.out = cfg["outputDir"]
        # The URL may be the real Facebook/Instagram ad link, carrying the real
        # fbclid + utm/campaign params. canonical() drops the query, so keep the
        # raw form: it is used ONLY for the ENTRY page's Meta render, to match the
        # exact ad click the server expects (best chance it serves the real hidden
        # page). The crawl/mirror still use the clean canonical URL.
        self.entry_url_raw = cfg["url"]
        self.seed = canonical(cfg["url"])
        self.seed_host = urlparse(self.seed).netloc.lower()
        self.max_depth = int(cfg.get("maxDepth", 0) or 0)
        self.max_pages = int(cfg.get("maxPages", 0) or 0)
        self.concurrency = max(1, int(cfg.get("concurrency", 4) or 4))
        self.delay = max(0, int(cfg.get("requestDelayMs", 0) or 0)) / 1000
        self.timeout = max(1, int(cfg.get("timeoutMs", 30000) or 30000)) / 1000
        self.ua = cfg.get("userAgent") or DEFAULT_USER_AGENT
        self.restriction = cfg.get("domainRestriction", "same-host")
        self.max_size = int(cfg.get("maxFileSize", 0) or 0)
        self.js = cfg.get("enableJsRendering", True) and async_playwright is not None
        self.js_wait = max(0, int(cfg.get("jsRenderWaitTimeMs", 2500) or 0))
        self.chromium_path = cfg.get("chromiumPath") or None
        self.probe_enabled = cfg.get("probeConditions", True) is not False
        self.proxy = cfg.get("proxy") or None
        self._browser = None
        self._render_sem = asyncio.Semaphore(min(3, self.concurrency))
        self.cmds = ipc.Commands()
        self._queue = None          # set in run(); qsize() drives progress
        self._finalize_units = 0    # remaining post-crawl work (probe + evidence)

        self.profiles = meta_profiles()
        self.fbclid = make_fbclid()
        self.tracking = cloak_detect.tracking_param_names(self.profiles)
        self.winner = {}  # origin -> profile id that revealed a cloak

        self.visited = set()
        self.saved = {}        # canonical url -> mirror relative path
        self.html_files = {}   # relpath -> source url (mirror, for rewrite)
        self.css_files = {}
        self.css_source = {}   # relpath -> stylesheet as served (variant trees link it themselves)
        self.records = {}      # canonical url -> variant record dict (+ _sources)
        self.unrevealed = {}   # canonical url -> unrevealed record dict (+ _sources)
        self.hidden_assets = {}   # url -> (profile, page url): files of a hidden page
        self.hidden_only = set()  # those the normal site does not use
        self.hidden_count = {}    # page url -> out-of-scope files queued for it
        self.probed_hosts = set()
        self.pages_done = 0
        self.downloaded = 0
        self.failed = 0
        self.total_bytes = 0

    # ---- scope ----
    def _domain(self, host):
        p = host.lower().split(".")
        return ".".join(p[-2:]) if len(p) >= 2 else host.lower()

    @staticmethod
    def _bare_host(host):
        # Treat www.example.com and example.com as the same site, so a page that
        # links to the www (or non-www) form of its own host is still crawled.
        host = (host or "").lower()
        return host[4:] if host.startswith("www.") else host

    def allowed(self, url):
        host = urlparse(url).netloc.lower()
        if not host:
            return False
        if self.restriction == "any":
            return True
        if self.restriction == "same-domain":
            return self._domain(host) == self._domain(self.seed_host)
        return self._bare_host(host) == self._bare_host(self.seed_host)

    def emit_stats(self, current=None):
        # queued = URLs still to crawl + remaining finalize work, so the progress
        # bar does not jump to 100% while per-page cloaking/probe is still running.
        # `total` is the monotonic denominator the bridge uses so the bar only ever
        # climbs (0→100) like the old TS crawler: every discovered URL plus the
        # finalize units (probe + evidence) that still have to run at the end.
        queued = (self._queue.qsize() if self._queue is not None else 0) + self._finalize_units
        total = len(self.visited) + self._finalize_units
        ipc.emit({"type": "stats", "downloaded": self.downloaded, "failed": self.failed,
                  "queued": queued, "total": total,
                  "totalBytes": self.total_bytes, "currentUrl": current})

    def profiles_for(self, url):
        # The entry page tries every Meta identity to find which one the site
        # cloaks for ("the winner"). Once found, a site serves its hidden page to
        # that same identity everywhere, so every later page only needs that one
        # identity — 1 extra render instead of 6, which is what makes a full-site
        # cloaking crawl finish in reasonable time instead of 7 renders per page.
        origin = self._origin(url)
        wid = self.winner.get(origin)
        if not wid:
            return self.profiles
        first = next((p for p in self.profiles if p.id == wid), None)
        return [first] if first else self.profiles

    @staticmethod
    def _origin(url):
        try:
            p = urlparse(url)
            return f"{p.scheme}://{p.netloc}"
        except ValueError:
            return ""

    def strip_meta(self, url):
        return cloak_detect.strip_meta_params(url, self.tracking)

    # ---- browser ----
    async def _launch_browser(self):
        if not self.js:
            return None
        pw = await async_playwright().start()
        kwargs = {"headless": True, "args": ["--disable-blink-features=AutomationControlled"]}
        if self.proxy and self.proxy.get("host") and self.proxy.get("protocol") != "socks5":
            proto = self.proxy.get("protocol") or "http"
            kwargs["proxy"] = {"server": f"{proto}://{self.proxy['host']}:{self.proxy['port']}"}
            if self.proxy.get("username"):
                kwargs["proxy"]["username"] = self.proxy["username"]
                kwargs["proxy"]["password"] = self.proxy.get("password") or ""
        try:
            if self.chromium_path:
                self._browser = await pw.chromium.launch(executable_path=self.chromium_path, **kwargs)
            else:
                try:
                    self._browser = await pw.chromium.launch(channel="chrome", **kwargs)
                except Exception as chrome_err:
                    try:
                        self._browser = await pw.chromium.launch(**kwargs)  # bundled chromium
                    except Exception:
                        # The packaged app ships no Chromium of its own, so the
                        # fallback's "run playwright install" advice is misleading:
                        # report why the user's Google Chrome could not be used.
                        first = (str(chrome_err).strip().splitlines() or [""])[0]
                        raise RuntimeError(
                            "Google Chrome is required for JS rendering but could "
                            f"not be started ({first}). Install Google Chrome, or "
                            "set a Chromium path in Settings."
                        ) from None
            ipc.log("info", "JS renderer (Playwright) ready")
        except Exception as e:
            ipc.log("warn", f"JS renderer unavailable, static only: {e}")
            self._browser = None
        return pw

    async def _autoscroll(self, page):
        try:
            # Hard time cap + null-body guard inside, plus an outer wait_for, so a
            # page that never settles can never hang a worker.
            await asyncio.wait_for(page.evaluate(
                "async () => { await new Promise((res) => { let y = 0; const t0 = Date.now();"
                " const step = () => { try { window.scrollBy(0, 600); } catch (e) {} y += 600;"
                " const h = (document.body && document.body.scrollHeight) || 0;"
                " if (y < h && y < 20000 && Date.now() - t0 < 8000) setTimeout(step, 100); else res(); };"
                " step(); }); }"), timeout=12)
        except Exception:
            pass

    async def _render(self, url, ua=None, referer=None, device=None, javascript=True, watch=False):
        """Render a page as one identity. Returns dict or None."""
        async with self._render_sem:
            if self.cmds.cancelled or not self._browser:
                return None
            vp = {"width": 390, "height": 844} if device in ("ios", "android") else {"width": 1366, "height": 900}
            try:
                ctx = await self._browser.new_context(
                    user_agent=ua or self.ua, viewport=vp, ignore_https_errors=True,
                    java_script_enabled=javascript, is_mobile=device in ("ios", "android"))
            except Exception:
                try:
                    ctx = await self._browser.new_context(
                        user_agent=ua or self.ua, viewport=vp, ignore_https_errors=True,
                        java_script_enabled=javascript)
                except Exception:
                    return None
            page = await ctx.new_page()
            resources, files, redirects = set(), set(), []

            def on_response(r):
                resources.add(r.url)
                if r.request.resource_type in _FILE_RESOURCE_TYPES:
                    files.add(r.url)

            page.on("response", on_response)
            if watch:
                try:
                    await page.add_init_script(_WATCH_SCRIPT)
                except Exception:
                    pass
            out = {"html": None, "ctype": "", "final": url, "resources": resources, "files": files,
                   "headers": {}, "redirects": redirects, "trace": None, "gate": None}
            try:
                # Navigate with wait_until="commit": goto returns as soon as the
                # server's response arrives, instead of blocking until the whole
                # DOM + subresources parse. Through a slow proxy/VPN a full
                # "domcontentloaded" wait often blew the 30s timeout and lost the
                # page; "commit" confirms we got the page, then the DOM/idle waits
                # below are best-effort. The referer goes through goto so it sets
                # both the HTTP Referer header AND document.referrer (what
                # client-side cloaks read); set_extra_http_headers does not.
                goto_kwargs = {"wait_until": "commit", "timeout": self.timeout * 1000}
                if referer:
                    goto_kwargs["referer"] = referer
                resp = None
                for attempt in range(2):  # one retry: proxy/VPN hiccups are common
                    try:
                        resp = await page.goto(url, **goto_kwargs)
                        break
                    except Exception as e:
                        if attempt == 0 and not self.cmds.cancelled:
                            continue  # retry once before giving up
                        ipc.log("warn", f"navigation slow/failed, keeping whatever loaded: {str(e)[:120]}", url)
                if resp:
                    out["ctype"] = (resp.headers or {}).get("content-type", "").lower()
                    out["headers"] = {k.lower(): v for k, v in (resp.headers or {}).items()}
                    out["final"] = resp.url
                # Best-effort settle: let the DOM parse, then give client-side JS a
                # moment. None of these may fail the render — commit already got us
                # the page, so a timeout here just means "take what has loaded".
                for state, t in (("domcontentloaded", min(self.timeout * 1000, 15000)), ("networkidle", 3500)):
                    try:
                        await page.wait_for_load_state(state, timeout=t)
                    except Exception:
                        pass
                if javascript and self.js_wait:
                    await page.wait_for_timeout(self.js_wait)
                await self._autoscroll(page)
                try:
                    html = await page.content()
                except Exception:
                    html = None
                # If navigation never returned a response (both attempts failed),
                # don't trust a blank/error page — leave html None so the caller
                # falls back to a plain HTTP fetch, which can succeed where the
                # browser could not.
                out["html"] = html if resp is not None else None
                final = page.url
                # A failed navigation leaves the tab on a chrome error page; keep
                # the requested URL so paths/links stay sane.
                out["final"] = url if final.startswith(("chrome-error:", "chrome://", "about:")) else final
                if watch:
                    try:
                        data = await page.evaluate("() => ({ events: (window.__clonexa && window.__clonexa.events) || [], gate: (window.__clonexa && window.__clonexa.getGate && window.__clonexa.getGate()) || null })")
                        out["trace"] = {"events": data.get("events", []), "swipe": None}
                        out["gate"] = data.get("gate")
                    except Exception:
                        pass
            except Exception as e:
                ipc.log("warn", f"render failed: {str(e)[:150]}", url)
            finally:
                try:
                    await ctx.close()
                except Exception:
                    pass
            return out

    async def _http_get(self, client, url, ua=None, referer=None, use_proxy=True):
        headers = {"User-Agent": ua or self.ua,
                   "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                   "Accept-Language": "en-US,en;q=0.9"}
        if referer:
            headers["Referer"] = referer
        try:
            use_client = client
            if not use_proxy and self._direct_client is not None:
                use_client = self._direct_client
            resp = await use_client.get(url, headers=headers)
            return {"html": resp.text, "headers": {k.lower(): v for k, v in resp.headers.items()},
                    "status": resp.status_code, "finalUrl": str(resp.url)}
        except Exception:
            return {"html": None, "headers": {}, "status": 0, "finalUrl": url}

    # ---- main run ----
    async def run(self):
        os.makedirs(self.out, exist_ok=True)
        # Tell the user, in the Log, whether a proxy is in use (host:port only —
        # never the password) so "is the proxy on?" is answerable at a glance.
        if self.proxy and self.proxy.get("host"):
            proto = self.proxy.get("protocol") or "http"
            who = f" (user {self.proxy['username']})" if self.proxy.get("username") else ""
            ipc.log("info", f"Proxy ON: {proto}://{self.proxy['host']}:{self.proxy.get('port')}{who}")
        else:
            ipc.log("info", "Proxy OFF (direct connection)")
        pw = await self._launch_browser()
        limits = httpx.Limits(max_connections=self.concurrency + 4)
        proxies = None
        if self.proxy and self.proxy.get("host"):
            auth = ""
            if self.proxy.get("username"):
                auth = f"{self.proxy['username']}:{self.proxy.get('password','')}@"
            proto = self.proxy.get("protocol") or "http"
            proxies = f"{proto}://{auth}{self.proxy['host']}:{self.proxy['port']}"
        self._direct_client = httpx.AsyncClient(follow_redirects=True, timeout=self.timeout, limits=limits, http2=True)
        client_kwargs = dict(follow_redirects=True, timeout=self.timeout, limits=limits, http2=True)
        if proxies:
            client_kwargs["proxy"] = proxies
        async with httpx.AsyncClient(**client_kwargs) as client:
            self._client = client
            queue = asyncio.Queue()
            self._queue = queue
            await queue.put((self.seed, 0, True))
            self.visited.add(self.seed)

            async def worker():
                # Workers block on get() and are cancelled once queue.join() is
                # done; they never exit early on a momentarily-empty queue, which
                # could otherwise leave later-discovered URLs unprocessed and stall.
                while True:
                    url, depth, is_page = await queue.get()
                    try:
                        if not self.cmds.cancelled:
                            while self.cmds.paused and not self.cmds.cancelled:
                                await asyncio.sleep(0.2)
                            if not self.cmds.cancelled:
                                await self._process(client, url, depth, is_page, queue)
                                if self.delay:
                                    await asyncio.sleep(self.delay)
                    except Exception as e:  # noqa: BLE001 — one bad URL must not stall the pool
                        self.failed += 1
                        ipc.url_status(url, "failed", error=str(e)[:300])
                    finally:
                        queue.task_done()

            workers = [asyncio.create_task(worker()) for _ in range(self.concurrency)]
            join = asyncio.ensure_future(queue.join())
            while not join.done():
                if self.cmds.cancelled:
                    break
                await asyncio.sleep(0.2)
            for w in workers:
                w.cancel()

            # Finalise while the browser and HTTP clients are still open: the
            # probe needs them to replay each page as different visitors.
            self._rewrite_all()
            try:
                await self._finalize_cloaking()
            except Exception as e:
                ipc.log("warn", f"cloaking finalize failed: {str(e)[:200]}")

        if self._browser is not None:
            try:
                await self._browser.close()
            except Exception:
                pass
        if pw is not None:
            try:
                await pw.stop()
            except Exception:
                pass
        await self._direct_client.aclose()

        ipc.emit({"type": "done", "downloaded": self.downloaded, "failed": self.failed,
                  "totalBytes": self.total_bytes,
                  "cloakedPages": len(self.records), "unrevealedPages": len(self.unrevealed)})

    def _enqueue(self, queue, url, depth, is_page):
        url = self.strip_meta(url)
        if is_page:
            # Pages: stay inside the site, per the domain restriction.
            if not self.allowed(url):
                return
        else:
            # Assets (CSS/JS/images/fonts/media): download from ANY host so the
            # offline copy is complete and renders the same — a page's stylesheet
            # or script often sits on a CDN or a subdomain. Trackers/ads are kept
            # too — the goal is an exact copy, so whatever the site loads is saved
            # (they are still labelled as trackers in the cloaking logic report).
            try:
                if urlsplit(url).scheme not in ("http", "https"):
                    return
            except ValueError:
                return
        self.hidden_only.discard(url)  # the normal site uses it too
        if url in self.visited:
            return
        self.visited.add(url)
        queue.put_nowait((url, depth, is_page))

    def _enqueue_hidden(self, queue, urls, profile, page_url, depth):
        """Queue files a hidden page loads, from any domain, so the copy under
        alternate/ works offline — trackers/ads included, for an exact copy."""
        for raw in sorted(urls):
            try:
                url = self.strip_meta(canonical(raw))
                if urlsplit(url).scheme not in ("http", "https"):
                    continue
            except ValueError:
                continue
            if url in self.visited:
                continue
            if not self.allowed(url):
                if self.hidden_count.get(page_url, 0) >= MAX_HIDDEN_ASSETS:
                    continue
                self.hidden_count[page_url] = self.hidden_count.get(page_url, 0) + 1
            self.visited.add(url)
            self.hidden_assets[url] = (profile, page_url)
            self.hidden_only.add(url)
            queue.put_nowait((url, depth, False))

    async def _process(self, client, url, depth, is_page, queue):
        if self.max_pages and is_page and self.pages_done >= self.max_pages:
            ipc.url_status(url, "skipped", reason="page-limit-reached")
            return
        self.emit_stats(current=url)

        # Pages always go through _process_page, even with no browser (Chrome
        # missing / JS rendering off): its render then returns None and it falls
        # back to a plain HTTP fetch that still saves the page AND follows its
        # links. Treating pages as assets here would stop the crawl at the entry page.
        if is_page:
            await self._process_page(client, url, depth, queue)
            return

        # Asset: plain fetch. A hidden page's file is requested the way that
        # page's visitor would, since the site may cloak the file as well.
        hidden = self.hidden_assets.get(url)
        headers = {"User-Agent": self.ua}
        if hidden:
            headers = {"User-Agent": hidden[0].user_agent, "Referer": hidden[1]}
        try:
            resp = await client.get(url, headers=headers)
        except Exception as e:
            self.failed += 1
            ipc.url_status(url, "failed", error=str(e)[:300])
            return
        if resp.status_code >= 400:
            self.failed += 1
            ipc.url_status(url, "failed", error=f"HTTP {resp.status_code}")
            return
        ctype = resp.headers.get("content-type", "").lower()
        body = resp.content
        if self.max_size and len(body) > self.max_size:
            ipc.url_status(url, "skipped", reason="too-large")
            return
        url_ext = os.path.splitext(urlsplit(url).path)[1].lower()
        if (hidden or url_ext in _ASSET_EXT) and any(t in ctype for t in _HTML_TYPES):
            ipc.url_status(url, "skipped", reason="spa-fallback")
            return
        text = None
        if "css" in ctype:
            text = body.decode(resp.encoding or "utf-8", "replace")
        self._save_asset(url, str(resp.url), body, ctype, depth, queue, text)

    def _save_asset(self, url, final_url, body, ctype, depth, queue, text=None):
        final_url = canonical(final_url)
        rel = local_path_for(final_url, ctype)
        hidden = self.hidden_assets.get(url)
        if hidden and "css" in ctype and not rel.lower().endswith(".css"):
            rel += ".css"  # e.g. fonts.googleapis.com/css2?…: file:// needs the extension
        if not hidden:
            self.saved[final_url] = rel
        self.saved[url] = rel
        dest = os.path.join(self.out, rel.replace("/", os.sep))
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        with open(dest, "wb") as f:
            f.write(body)
        self.downloaded += 1
        self.total_bytes += len(body)
        ipc.url_status(url, "completed", localPath=rel, size=len(body), contentType=ctype)
        if "css" in ctype:
            self.css_files[rel] = final_url
            if text is None:
                text = body.decode("utf-8", "replace")
            self.css_source[rel] = text
            found = extract_css(text, final_url)
            if url not in self.hidden_only:
                for a in found:
                    self._enqueue(queue, a, depth, False)
            if hidden:
                self._enqueue_hidden(queue, found, *hidden, depth)

    async def _process_page(self, client, url, depth, queue):
        # 1. The page as an ordinary visitor.
        normal = await self._render(url, watch=False)
        if not normal or normal.get("html") is None:
            # Browser render failed (timeout/network). Before giving up, try a
            # plain HTTP fetch: if it's HTML, keep the page AND follow its links,
            # so a single slow render never drops a page or the pages it links to.
            fetched = await self._http_get(client, url)
            ctype = (fetched.get("headers") or {}).get("content-type", "").lower()
            if fetched.get("html") and any(t in ctype for t in _HTML_TYPES):
                normal = {"html": fetched["html"], "final": fetched.get("finalUrl", url),
                          "headers": fetched.get("headers", {}), "resources": [], "files": []}
            else:
                # Genuinely non-HTML (PDF, image, etc.): save as an asset.
                await self._process_asset_fallback(client, url, depth, queue)
                return
        normal_html = normal["html"]
        normal_headers = normal.get("headers", {})

        markers = cloak_detect.find_markers(normal_headers, normal_html)

        # 2. Look for a Meta identity that gets a different page. For the entry
        #    page, feed in the real ad link (with its real fbclid/utm) so the Meta
        #    request matches the exact ad click the server gates on.
        is_entry = canonical(url) == self.seed and urlsplit(self.entry_url_raw).query
        hit, checked = await self._find_meta_variant(
            url, normal_html, base_url=self.entry_url_raw if is_entry else None)

        # The MAIN mirror always holds the NORMAL page — the real, working site a
        # plain visitor sees. The hidden/cloaked page is captured separately under
        # _cloaking/<host>/alternate (plus logic + evidence), so the main folder is
        # a clean, runnable site and the cloaking reveal lives alongside it.
        record = None
        if hit and hit["differs"]:
            ipc.log("info", f"Cloaking detected ({hit['profile'].label}), hidden page saved under _cloaking: {url}", url)
            record = ("per-page", hit, normal, markers, checked)
        elif hit:  # suspicious placeholder / client signals, but no clear reveal
            ipc.log("info", f"Cloaking signals ({hit['profile'].label}), alternate saved under _cloaking: {url}", url)
            record = ("safety-net", hit, normal, markers, checked)
        elif cloak_detect.markers_confirm_cloaking(markers):
            self._record_unrevealed(url, normal, markers, checked)

        # 3. Save the normal page to the main mirror, and discover the rest of the
        #    site from it (the hidden page is usually a linkless landing page, so
        #    crawling its links alone would stop after the entry page).
        body = normal_html.encode("utf-8", "replace")
        # Hand the browser's real file resources (CSS/JS/images/fonts/media it
        # actually loaded, from any host) to be saved, so nothing the page needs
        # offline is missed — not just what static HTML parsing finds.
        self._save_page(url, normal.get("final", url), body, "text/html; charset=utf-8", depth, queue,
                        text=normal_html, extra=list(normal.get("files") or []),
                        crawl_html=normal_html, crawl_base=normal.get("final", url))

        # 4. Record both variants for later evidence/logic writing.
        if record:
            self._record_variant(url, *record)
            # 5. Fetch the files only the hidden page uses (after step 3, so a
            #    file both pages share counts as the normal site's).
            variant = hit["variant"]
            page_url = variant.get("final") or url
            files = hidden_page_assets(variant["html"], page_url) | set(variant.get("files") or ())
            self._enqueue_hidden(queue, files, hit["profile"], page_url, depth)

    async def _process_asset_fallback(self, client, url, depth, queue):
        try:
            resp = await client.get(url, headers={"User-Agent": self.ua})
        except Exception as e:
            self.failed += 1
            ipc.url_status(url, "failed", error=str(e)[:300])
            return
        if resp.status_code >= 400:
            self.failed += 1
            ipc.url_status(url, "failed", error=f"HTTP {resp.status_code}")
            return
        ctype = resp.headers.get("content-type", "").lower()
        self._save_asset(url, str(resp.url), resp.content, ctype, depth, queue)

    def _save_page(self, url, final_url, body, ctype, depth, queue, text=None, extra=None,
                   crawl_html=None, crawl_base=None):
        final_url = canonical(final_url)
        # Save the page under the URL that was REQUESTED, not the final URL. A
        # cloak often redirects many different pages to one offer/fallback URL
        # (e.g. /about/, /news/ -> /some-article/); keying the file on the final
        # URL would collapse the whole site into a single overwritten file. The
        # final URL is still mapped to the same file so links to it resolve, and
        # it stays the base for resolving the page's own relative links.
        canon_url = canonical(url)
        rel = local_path_for(canon_url, ctype)
        self.saved[canon_url] = rel
        self.saved[final_url] = rel
        self.saved[url] = rel
        dest = os.path.join(self.out, rel.replace("/", os.sep))
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        with open(dest, "wb") as f:
            f.write(body)
        self.downloaded += 1
        self.total_bytes += len(body)
        self.pages_done += 1
        ipc.url_status(url, "completed", localPath=rel, size=len(body), contentType=ctype)
        self.html_files[rel] = final_url
        if text is None:
            text = body.decode("utf-8", "replace")
        # Links from the saved page (assets it needs offline).
        pages, assets = extract_links(text, final_url)
        # Links from the normal page too, so the real site structure (its nav) is
        # discovered even when the saved page is a linkless cloaked landing page.
        if crawl_html is not None:
            nav_pages, nav_assets = extract_links(crawl_html, crawl_base or final_url)
            pages = pages | nav_pages
            assets = assets | nav_assets
        for u in (extra or ()):
            try:
                assets.add(canonical(u))
            except ValueError:
                pass
        if self.max_depth == 0 or depth < self.max_depth:
            for p in pages:
                self._enqueue(queue, p, depth + 1, True)
        for a in assets:
            self._enqueue(queue, a, depth, False)
        self.emit_stats()  # newly discovered URLs grow the known total

    async def _find_meta_variant(self, url, normal_html, base_url=None):
        suspicious = cloak_detect.is_suspicious_placeholder(normal_html) or cloak_detect.has_cloaking_signals(normal_html)
        checked = []
        fallback = None
        # base_url, when given, is the real ad link (with its real fbclid/utm) for
        # the entry page; build_meta_url keeps those exact params so the request
        # matches the ad click the server is gating on.
        meta_base = base_url or url
        for profile in self.profiles_for(url):
            if self.cmds.cancelled:
                break
            meta_url = cloak_detect.build_meta_url(meta_base, profile, self.fbclid)
            variant = await self._render(meta_url, ua=profile.user_agent, referer=profile.referer,
                                         device=profile.device, watch=True)
            checked.append(profile.id)
            if not variant or not variant.get("html"):
                continue
            if fallback is None:
                fallback = {"profile": profile, "variant": variant}
            if cloak_detect.is_cloaked(normal_html, variant["html"]):
                self.winner[self._origin(url)] = profile.id
                return {"profile": profile, "variant": variant, "differs": True}, checked
        if suspicious and fallback:
            return {"profile": fallback["profile"], "variant": fallback["variant"], "differs": False}, checked
        return None, checked

    def _record_variant(self, url, detected_by, hit, normal, markers, checked):
        host = _safe_dir_host(url)
        variant = hit["variant"]
        profile = hit["profile"]
        comp = cloak_detect.compare(normal["html"], variant["html"])
        key = canonical(url)
        self.records[key] = {
            "url": url, "host": host, "detectedBy": detected_by,
            "revealedBy": {"id": profile.id, "label": profile.label},
            "profilesChecked": checked,
            "markers": [m.to_dict() for m in markers],
            "detectedAt": _now(),
            "comparison": comp.to_dict(),
            "navigation": {"finalUrl": variant.get("final", url),
                           "redirects": variant.get("redirects", []),
                           "decisionHeaders": {k: v for k, v in variant.get("headers", {}).items()
                                               if k.startswith("x-") or k in ("vary", "location")}},
            "_sources": {
                "normal": normal["html"], "alternate": variant["html"],
                "normalBase": url, "alternateBase": variant.get("final", url),
                "normalHeaders": normal.get("headers", {}), "alternateHeaders": variant.get("headers", {}),
                "alternateResources": [self.strip_meta(r) for r in variant.get("resources", [])],
                "alternateTrace": variant.get("trace"), "gate": variant.get("gate"),
                "profile": profile,
            },
        }

    def _record_unrevealed(self, url, normal, markers, checked):
        host = _safe_dir_host(url)
        key = canonical(url)
        origin = self._origin(url)
        if not any(r.get("_origin") == origin for r in self.unrevealed.values()):
            ipc.log("warn", f"Cloaking detected on {origin} but hidden page not revealed "
                    f"({'; '.join(m.detail for m in markers)}).")
        self.unrevealed[key] = {
            "url": url, "host": host, "_origin": origin,
            "detectedAt": _now(),
            "markers": [m.to_dict() for m in markers],
            "profilesChecked": checked,
            "_sources": {"normal": normal["html"], "normalHeaders": normal.get("headers", {})},
        }

    # ---- finalize: variants, logic, evidence, probe ----
    def _write(self, rel, data: bytes):
        dest = os.path.join(self.out, rel.replace("/", os.sep))
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        with open(dest, "wb") as f:
            f.write(data)
        return rel

    def _variant_path(self, url, kind):
        host = _safe_dir_host(url)
        return f"{VARIANTS_ROOT}/{host}/{kind}/" + local_path_for(url, "text/html")

    def _logic_dir(self, url):
        host = _safe_dir_host(url)
        mp = local_path_for(url, "text/html")
        slash = mp.find("/")
        page = ("index" if slash == -1 else mp[slash + 1:])
        page = re.sub(r"\.[a-z0-9]+$", "", page, flags=re.I) or "index"
        return f"{VARIANTS_ROOT}/{host}/logic/{page}"

    def _evidence_dir(self, host):
        return f"{VARIANTS_ROOT}/{host}/evidence"

    async def _finalize_cloaking(self):
        if not self.records and not self.unrevealed:
            return
        # Keep the progress bar below 100% while the post-crawl analysis runs:
        # one unit per host to probe, plus one for writing the evidence.
        hosts_to_probe = {r["host"] for r in self.records.values()} if self.probe_enabled else set()
        self._finalize_units = len(hosts_to_probe) + 1
        ipc.log("info", "Analysing cloaking (building variants, logic and evidence)…")
        self.emit_stats()
        # Variant site trees + logic.
        for key, rec in self.records.items():
            self._save_variant_trees(rec)
            self._write_logic(rec)
        for key, rec in self.unrevealed.items():
            self._write(self._variant_path(rec["url"], "normal"),
                        rec["_sources"]["normal"].encode("utf-8", "replace"))
            self._write_logic(rec, kinds=["normal"])
        # Probe once per host (on its first cloaked page).
        if self.probe_enabled:
            for key, rec in list(self.records.items()):
                if rec["host"] in self.probed_hosts:
                    continue
                self.probed_hosts.add(rec["host"])
                ipc.log("info", f"Working out cloaking conditions for {rec['host']}…")
                try:
                    # Cap the whole probe per host: on a slow proxy/VPN one stuck
                    # request must not hang finalize forever, or the evidence
                    # (conditions-found.json) would never get written.
                    await asyncio.wait_for(self._probe(rec), timeout=max(90, self.timeout * 10))
                except asyncio.TimeoutError:
                    ipc.log("warn", f"conditions probe timed out for {rec['host']} — writing evidence without it")
                except Exception as e:
                    ipc.log("warn", f"probe failed for {rec['url']}: {str(e)[:150]}")
                self._finalize_units = max(1, self._finalize_units - 1)
                self.emit_stats()
        # Evidence per host.
        self._write_evidence()
        self._drop_hidden_only_files()
        self._finalize_units = 0
        self.emit_stats()
        dirs = sorted({f"{VARIANTS_ROOT}/{h}" for h in
                       {r["host"] for r in self.records.values()} | {r["host"] for r in self.unrevealed.values()}})
        ipc.log("info", f"Cloaking evidence written: {len(self.records)} revealed, "
                f"{len(self.unrevealed)} unrevealed -> {', '.join(dirs)}")

    def _save_variant_trees(self, rec):
        """Save normal + alternate HTML into their variant folders, rewritten to
        the main mirror for assets, and copy referenced mirror assets in."""
        for kind in ("normal", "alternate"):
            src = rec["_sources"]
            html = src[kind]
            base = src["normalBase"] if kind == "normal" else src["alternateBase"]
            rel = self._variant_path(rec["url"], kind)
            root = f"{VARIANTS_ROOT}/{rec['host']}/{kind}"
            copied = set()
            # Only the alternate tree may link files that just the hidden page uses.
            find = self.saved.get if kind == "alternate" else self._main_lookup

            def lookup(u, _rel=rel, _root=root, _copied=copied):
                key = canonical(u)
                to = find(key)
                if not to:
                    return None
                if re.search(r"\.x?html?$", to, re.I):
                    return to  # link to main mirror page
                _copied.add(to)
                return f"{_root}/{to}"

            rewritten = self._rewrite_html(html, base, rel, lookup)
            self._write(rel, rewritten.encode("utf-8"))
            # copy assets into the variant tree
            extra = list(src.get("alternateResources", []) if kind == "alternate" else [])
            for u in extra:
                to = self.saved.get(canonical(u))
                if to and not re.search(r"\.x?html?$", to, re.I):
                    copied.add(to)
            self._copy_into_tree(root, copied, find)

    def _drop_hidden_only_files(self):
        """Files only a hidden page uses now sit in its alternate/ tree; take the
        working copies out of the main mirror, which holds just the normal site."""
        keep = {rel for u, rel in self.saved.items() if u not in self.hidden_assets}
        keep |= {self.saved[u] for u in self.hidden_assets if u not in self.hidden_only and u in self.saved}
        for rel in {self.saved[u] for u in self.hidden_only if u in self.saved} - keep:
            path = os.path.join(self.out, rel.replace("/", os.sep))
            try:
                os.remove(path)
                parent = os.path.dirname(rel)
                while parent:
                    os.rmdir(os.path.join(self.out, parent.replace("/", os.sep)))
                    parent = os.path.dirname(parent)
            except OSError:
                pass  # already gone, or the folder still holds other files

    def _copy_into_tree(self, root, files, find):
        import shutil
        queue = list(files)
        done = set()
        while queue:
            relp = queue.pop(0)
            if relp in done:
                continue
            done.add(relp)
            frm = os.path.join(self.out, relp.replace("/", os.sep))
            to = os.path.join(self.out, root.replace("/", os.sep), relp.replace("/", os.sep))
            try:
                os.makedirs(os.path.dirname(to), exist_ok=True)
                shutil.copyfile(frm, to)
            except OSError:
                continue
            if relp not in self.css_source:
                continue
            try:
                css = self._rewrite_css(self.css_source[relp], self.css_files[relp], relp, find)
                with open(to, "w", encoding="utf-8") as f:
                    f.write(css)
                refs = re.findall(r"url\(\s*['\"]?([^'\")]+)['\"]?\s*\)", css)
                refs += re.findall(r"@import\s+['\"]([^'\"]+)['\"]", css, re.I)
                for ref in refs:
                    raw = ref.split("?")[0].split("#")[0]
                    if not raw or re.match(r"^([a-z]+:|//|/)", raw, re.I):
                        continue
                    tgt = os.path.normpath(os.path.join(os.path.dirname(relp), raw)).replace(os.sep, "/")
                    if not tgt.startswith("..") and tgt not in done:
                        queue.append(tgt)
            except OSError:
                pass

    def _write_logic(self, rec, kinds=("alternate", "normal")):
        """Classify every script of the page; copy cloaking scripts into the
        logic folder and write cloak-logic.json + cloaking-flow.js."""
        src = rec["_sources"]
        logic_dir = self._logic_dir(rec["url"])
        scripts = []
        cloaking = []
        seen = set()  # dedupe scripts shared by the normal + alternate variants
        for kind in kinds:
            html = src.get(kind)
            if not html:
                continue
            base = src.get(f"{kind}Base", rec["url"])
            n = 0
            for stype, code in inline_scripts(html):
                if re.search(r"json|template|html|text/x-", stype, re.I):
                    continue
                key = ("inline", code.strip())
                if key in seen:
                    continue
                seen.add(key)
                n += 1
                a = cloak_logic.analyze_script(code)
                entry = {"variant": kind, "source": "inline", "url": None,
                         "role": a.role, "score": a.score,
                         "findings": [f.to_dict() for f in a.findings],
                         "logicCopy": None, "downloaded": True}
                if a.role == "cloaking":
                    entry["logicCopy"] = self._write(
                        f"{logic_dir}/{kind}-inline-{n:02d}.js", code.encode("utf-8"))
                    cloaking.append((entry, code))
                scripts.append(entry)
            for u in external_scripts(html, base):
                if ("external", u) in seen:
                    continue
                seen.add(("external", u))
                a = cloak_logic.analyze_script("", u) if cloak_logic.is_third_party_tracker(u) else None
                local = self.saved.get(canonical(self.strip_meta(u)))
                code = ""
                if local and not cloak_logic.is_third_party_tracker(u):
                    try:
                        with open(os.path.join(self.out, local.replace("/", os.sep)), "r",
                                  encoding="utf-8", errors="replace") as f:
                            code = f.read()
                    except OSError:
                        pass
                if a is None:
                    a = cloak_logic.analyze_script(code, u)
                entry = {"variant": kind, "source": "external", "url": u,
                         "role": a.role, "score": a.score,
                         "findings": [f.to_dict() for f in a.findings],
                         "logicCopy": None, "downloaded": bool(local)}
                if a.role == "cloaking" and local:
                    entry["logicCopy"] = self._write(f"{logic_dir}/{local}", code.encode("utf-8"))
                    cloaking.append((entry, code))
                scripts.append(entry)

        # Gate detected at runtime -> mark its script cloaking.
        gate = src.get("gate")
        gate_info = None
        if gate:
            gate_info = {"endpoint": gate.get("url"), "method": gate.get("method"),
                         "requestBody": gate.get("body"), "status": gate.get("status"),
                         "calledBy": gate.get("script"),
                         "note": "Client-side gate: the page asks the server who the visitor is and "
                                 "swaps itself for the returned HTML. The hidden page in alternate/ is that reply."}

        scripts.sort(key=lambda s: s["score"], reverse=True)
        report = {
            "page": rec["url"],
            "hiddenPage": self._variant_path(rec["url"], "alternate") if "comparison" in rec else None,
            "normalPage": self._variant_path(rec["url"], "normal"),
            "navigation": rec.get("navigation"),
            "summary": {
                "cloakingScripts": len(cloaking),
                "pageScripts": len([s for s in scripts if s["role"] == "page"]),
                "thirdPartySkipped": len([s for s in scripts if s["role"] == "third-party"]),
                "kinds": sorted({f["kind"] for e, _ in cloaking for f in e["findings"]}),
            },
            "scripts": scripts,
            "gate": gate_info,
            "note": "Cloaking scripts are copied into this folder; every other script stays in the variant "
                    "site tree. Third-party ad / analytics scripts are listed but not downloaded.",
        }
        rec.setdefault("logic", {})["report"] = self._write(
            f"{logic_dir}/cloak-logic.json",
            json.dumps(report, indent=2, ensure_ascii=False).encode("utf-8"))
        rec["logic"]["cloakingScripts"] = len(cloaking)
        rec["logic"]["dir"] = logic_dir
        self._write_flow(rec, logic_dir, cloaking, gate_info)

    def _write_flow(self, rec, logic_dir, cloaking, gate_info):
        lines = [
            "// =====================================================================",
            f"// Cloaking flow reconstruction for {rec['url']}",
            "// Generated by Clonexa from captured client scripts + detected behaviour.",
            "// Client-side code below is the real script copied from the site.",
            "// =====================================================================",
            "",
        ]
        if gate_info:
            lines += [
                "// -- Client-side gate --------------------------------------------------",
                f"// Gate endpoint: {gate_info.get('endpoint')} ({gate_info.get('method')})",
                f"// Request body: {gate_info.get('requestBody')}",
                "// The browser POSTs visitor data; the server replies with the page to show.",
                "",
            ]
        client_findings = [(e["url"] or "(inline)", f) for e, _ in cloaking for f in e["findings"]]
        if client_findings:
            lines += ["// -- Client-side logic (from detected script behaviour) ----------------",
                      "async function clientFlow(visitor) {"]
            tmpl = {
                "meta-app-check": "  if (!visitor.isMetaApp) return showSafePage();",
                "click-id": "  if (!visitor.fbclid) return showSafePage();",
                "referrer-check": "  if (!visitor.isFromMetaApp) return showSafePage();",
                "traffic-flag": "  if (visitor.flag === 'safe') return showSafePage();",
                "bot-check": "  if (visitor.isBot) return showSafePage();",
                "device-check": "  if (!visitor.isMobile) return showSafePage();",
                "geo-check": "  if (!visitor.isTargetCountry) return showSafePage();",
                "redirect": "  window.location = hiddenUrl;",
                "content-swap": "  document.write(hiddenHtml);",
                "gate": "  const reply = await fetch(gateEndpoint, { body: visitorData }); document.write(reply.html);",
            }
            for script, f in client_findings:
                line = tmpl.get(f["kind"], f"  // [{f['kind']}] {f['detail']}  (from {script})")
                lines.append(f"{line}   // {f['detail']}")
            lines += ["}", ""]
        lines += ["// -- Real captured client scripts --------------------------------------"]
        if not cloaking:
            lines.append("// No client-side cloaking scripts detected; the cloak is likely server-side.")
        for entry, code in cloaking:
            lines.append(f"// --- {entry['url'] or '(inline script)'} (score {entry['score']}) ---")
            for f in entry["findings"]:
                lines.append(f"//   [{f['kind']}] {f['detail']}")
            lines.append(code)
            lines.append("")
        lines += ["// =====================================================================",
                   "// Hidden page: alternate/<host>/...   Full probe: evidence/conditions-found.json",
                   "// ====================================================================="]
        self._write(f"{logic_dir}/cloaking-flow.js", "\n".join(lines).encode("utf-8"))

    async def _probe(self, rec):
        src = rec["_sources"]
        profile = src["profile"]
        has_browser = self._browser is not None
        # Each test changes one thing (no fbclid, no referer, normal browser,
        # desktop, no JS, no proxy). Browser-channel tests run in a real browser
        # so client-side cloaks are exercised; http-channel tests use the raw
        # server response to tell server-side from client-side cloaking.
        specs = cloak_probe.plan_probe(profile, proxy_active=bool(self.proxy), has_browser=has_browser)
        results = []
        for spec in specs:
            p = spec.profile
            ua = p.user_agent if p else self.ua
            ref = p.referer if p else None
            target = cloak_detect.build_meta_url(rec["url"], p, self.fbclid) if (p and p.params) else rec["url"]
            if spec.channel == "http":
                fetch = await self._http_get(self._client, target, ua=ua, referer=ref, use_proxy=spec.proxy)
            elif has_browser:
                r = await self._render(target, ua=ua, referer=ref,
                                       device=(p.device if p else "desktop"),
                                       javascript=spec.javascript, watch=False)
                fetch = {"html": (r or {}).get("html"), "headers": (r or {}).get("headers", {}),
                         "finalUrl": (r or {}).get("final")}
            else:
                fetch = {"html": None, "headers": {}, "finalUrl": None}
            results.append((spec, fetch))
        inp = cloak_probe.ProbeInput(
            url=rec["url"], profile=profile,
            normal_html=src["normal"], hidden_html=src["alternate"],
            normal_headers=src.get("normalHeaders", {}), hidden_headers=src.get("alternateHeaders", {}),
            results=results, proxy_country=None, direct_country=None)
        report = cloak_probe.interpret_probe(inp)
        # add gate info if present
        gate = src.get("gate")
        if gate:
            report["gateProbe"] = {"endpoint": gate.get("url"), "method": gate.get("method"),
                                   "rule": "Replay the gate request to read server rules (not run in this engine).",
                                   "reliable": False}
        self._write(f"{self._evidence_dir(rec['host'])}/conditions-found.json",
                    json.dumps(report, indent=2, ensure_ascii=False).encode("utf-8"))

    def _write_evidence(self):
        hosts = {r["host"] for r in self.records.values()} | {r["host"] for r in self.unrevealed.values()}
        now = _now()
        for host in hosts:
            pages = [self._public_record(r) for r in self.records.values() if r["host"] == host]
            unrev = [self._public_unrevealed(r) for r in self.unrevealed.values() if r["host"] == host]
            differences = {
                "generatedAt": now, "host": host,
                "cloakedPages": len(pages), "unrevealedCloakedPages": len(unrev),
                "summary": (f"{len(pages)} cloaked page(s); the hidden version of each is in alternate/<host>/, "
                            "its cloaking JavaScript in logic/."
                            if not unrev else
                            f"{len(pages)} cloaked page(s) revealed; {len(unrev)} not revealed."),
                "pages": pages, "unrevealedPages": unrev,
            }
            conditions = {
                "generatedAt": now, "host": host, "startUrl": self.seed,
                "description": {
                    "normal": "Requested with the crawler's default identity: no referer, no tracking parameter.",
                    "alternate": "Requested as a visitor arriving from a Meta app (Facebook, Instagram, Messenger): "
                                 "tracking parameters, Meta referer, in-app browser User-Agent and matching device.",
                },
                "strategy": "auto",
                "alternates": [{"id": p.id, "label": p.label, "device": p.device,
                                "userAgent": p.user_agent, "referer": p.referer,
                                "params": {k: (self.fbclid if v == "{fbclid}" else v) for k, v in p.params.items()}}
                               for p in self.profiles],
                "revealingProfiles": {self._origin_host(o): pid for o, pid in self.winner.items()},
            }
            self._write(f"{self._evidence_dir(host)}/differences.json",
                        json.dumps(differences, indent=2, ensure_ascii=False).encode("utf-8"))
            self._write(f"{self._evidence_dir(host)}/conditions.json",
                        json.dumps(conditions, indent=2, ensure_ascii=False).encode("utf-8"))

    @staticmethod
    def _origin_host(origin):
        try:
            return urlparse(origin).netloc
        except ValueError:
            return origin

    def _public_record(self, r):
        return {k: v for k, v in r.items() if not k.startswith("_")} | {
            "normalPath": self._variant_path(r["url"], "normal"),
            "alternatePath": self._variant_path(r["url"], "alternate"),
        }

    def _public_unrevealed(self, r):
        return {k: v for k, v in r.items() if not k.startswith("_")} | {
            "normalPath": self._variant_path(r["url"], "normal"),
        }

    # ---- offline rewrite (main mirror) ----
    def _rel_between(self, from_rel, to_rel):
        frm = os.path.dirname(from_rel)
        rel = os.path.relpath(to_rel, frm).replace(os.sep, "/")
        return rel if rel.startswith(".") else "./" + rel

    def _rewrite_url(self, raw, base_url, from_rel, lookup=None):
        raw = raw.strip()
        if not raw or raw.startswith(("data:", "javascript:", "mailto:", "tel:", "#")):
            return raw
        try:
            absu = canonical(urljoin(base_url, raw))
        except ValueError:
            return raw
        to_rel = (lookup or self._main_lookup)(absu)
        if not to_rel:
            return raw
        return self._rel_between(from_rel, to_rel)

    def _main_lookup(self, url):
        """Saved path of a URL, unless only a hidden page uses it: those files
        do not stay in the main mirror, so nothing there may link to them."""
        return None if url in self.hidden_only else self.saved.get(url)

    def _rewrite_css(self, text, base, from_rel, lookup=None):
        text = re.sub(r"url\(\s*(['\"]?)([^'\")]+)\1\s*\)",
                      lambda m: f"url({m.group(1)}{self._rewrite_url(m.group(2), base, from_rel, lookup)}{m.group(1)})",
                      text, flags=re.I)
        return re.sub(r'@import\s+["\']([^"\']+)["\']',
                      lambda m: f'@import "{self._rewrite_url(m.group(1), base, from_rel, lookup)}"',
                      text, flags=re.I)

    def _rewrite_html(self, text, base, from_rel, lookup=None):
        attr_re = re.compile(r'((?:href|src|poster|data|action)\s*=\s*)(["\'])(.*?)\2', re.I)
        srcset_re = re.compile(r'(srcset\s*=\s*)(["\'])(.*?)\2', re.I)
        url_re = re.compile(r"url\(\s*(['\"]?)([^'\")]+)\1\s*\)", re.I)
        strip_re = re.compile(r"<(?:link|script)\b[^>]*>", re.I)
        attr_strip = re.compile(r'\s+(?:crossorigin|integrity)(?:\s*=\s*(?:"[^"]*"|\'[^\']*\'|[^\s>]+))?', re.I)

        def rep_attr(m):
            return f"{m.group(1)}{m.group(2)}{self._rewrite_url(m.group(3), base, from_rel, lookup)}{m.group(2)}"

        def rep_srcset(m):
            out = []
            for part in m.group(3).split(","):
                part = part.strip()
                if not part:
                    continue
                bits = part.split(" ", 1)
                u = self._rewrite_url(bits[0], base, from_rel, lookup)
                out.append(u + ((" " + bits[1]) if len(bits) > 1 else ""))
            return f"{m.group(1)}{m.group(2)}{', '.join(out)}{m.group(2)}"

        def rep_url(m):
            return f"url({m.group(1)}{self._rewrite_url(m.group(2), base, from_rel, lookup)}{m.group(1)})"

        text = attr_re.sub(rep_attr, text)
        text = srcset_re.sub(rep_srcset, text)
        text = url_re.sub(rep_url, text)
        text = strip_re.sub(lambda t: attr_strip.sub("", t.group(0)), text)
        return text

    def _rewrite_all(self):
        for rel, src in self.html_files.items():
            dest = os.path.join(self.out, rel.replace("/", os.sep))
            try:
                with open(dest, "r", encoding="utf-8", errors="replace") as f:
                    text = f.read()
            except OSError:
                continue
            text = self._rewrite_html(text, src, rel)
            with open(dest, "w", encoding="utf-8") as f:
                f.write(text)
        for rel, src in self.css_files.items():
            dest = os.path.join(self.out, rel.replace("/", os.sep))
            try:
                with open(dest, "r", encoding="utf-8", errors="replace") as f:
                    text = f.read()
            except OSError:
                continue
            text = self._rewrite_css(text, src, rel)
            with open(dest, "w", encoding="utf-8") as f:
                f.write(text)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", required=True)
    args = ap.parse_args()
    with open(args.config, "r", encoding="utf-8") as f:
        cfg = json.load(f)
    ipc.log("info", f"Cloaking engine starting: {cfg.get('url')}")
    try:
        asyncio.run(Engine(cfg).run())
    except KeyboardInterrupt:
        ipc.emit({"type": "done", "downloaded": 0, "failed": 0, "totalBytes": 0})
    except Exception as e:
        ipc.emit({"type": "error", "message": str(e)[:500]})
        sys.exit(1)


if __name__ == "__main__":
    main()
