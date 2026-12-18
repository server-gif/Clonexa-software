"""Clonexa — normal (no-cloaking) crawl engine.

A standalone offline-mirror crawler driven by the Electron host over stdio
(see ../README.md). It fetches a site, saves every reachable page and its assets
mirroring the URL structure, and rewrites links so the copy works offline.

Run: python engine.py --config config.json
"""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import re
import sys
from urllib.parse import urljoin, urlparse, urldefrag, urlsplit, urlunsplit

import httpx
from bs4 import BeautifulSoup

try:
    from playwright.async_api import async_playwright
except ImportError:  # engine still works static-only without Playwright
    async_playwright = None

import ipc

# --- tracking params stripped for clean offline paths (match the TS engine) ---
_STRIP_PARAMS = re.compile(r"^(fbclid|gclid|msclkid|dclid|_ga|mc_cid|mc_eid|utm_[a-z]+)$", re.I)

_HTML_TYPES = ("text/html", "application/xhtml")
_PAGE_EXT = {"", ".html", ".htm", ".php", ".asp", ".aspx", ".jsp"}
# Binary/asset extensions: if the server answers one of these with HTML it is a
# single-page-app 404 fallback, not the real file.
_ASSET_EXT = {
    ".css", ".js", ".mjs", ".json", ".png", ".jpg", ".jpeg", ".gif", ".webp",
    ".avif", ".svg", ".ico", ".bmp", ".woff", ".woff2", ".ttf", ".otf", ".eot",
    ".mp4", ".webm", ".mp3", ".ogg", ".wav", ".pdf", ".zip", ".map",
}


def canonical(url: str) -> str:
    """Drop the fragment and tracking params so a page is not saved twice."""
    url, _ = urldefrag(url)
    parts = urlsplit(url)
    if parts.query:
        kept = [
            kv for kv in parts.query.split("&")
            if kv and not _STRIP_PARAMS.match(kv.split("=", 1)[0])
        ]
        parts = parts._replace(query="&".join(kept))
    return urlunsplit(parts)


def _hash8(s: str) -> str:
    return hashlib.sha1(s.encode("utf-8", "ignore")).hexdigest()[:8]


def local_path_for(url: str, content_type: str) -> str:
    """URL -> relative path under the output dir, mirroring the URL structure."""
    parts = urlsplit(url)
    host = parts.netloc or "site"
    path = parts.path or "/"
    is_html = any(t in content_type for t in _HTML_TYPES)

    # Directory-style or extensionless HTML -> <path>/index.html
    seg = path.rsplit("/", 1)[-1]
    ext = os.path.splitext(seg)[1].lower()
    if path.endswith("/") or seg == "":
        path = path + "index.html"
    elif ext in _PAGE_EXT and is_html:
        path = path + "/index.html"

    # Query -> fold a short hash into the file name so variants stay distinct.
    if parts.query:
        d, base = os.path.split(path)
        name, e = os.path.splitext(base)
        path = f"{d}/{name}_{_hash8(parts.query)}{e or ('.html' if is_html else '')}"

    rel = f"{host}{path}"
    rel = rel.lstrip("/")
    # Keep the path safe on disk.
    rel = re.sub(r'[<>:"|?*]', "_", rel)
    return rel


def extract_links(html: str, base_url: str):
    """Return (pages, assets) absolute-URL sets found in a page."""
    pages: set[str] = set()
    assets: set[str] = set()
    soup = BeautifulSoup(html, "html.parser")

    def add(target: set[str], raw: str | None):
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
    for tag in soup.find_all("source"):
        for part in (tag.get("srcset") or "").split(","):
            add(assets, part.strip().split(" ")[0])
    for img in soup.find_all("img", srcset=True):
        for part in img["srcset"].split(","):
            add(assets, part.strip().split(" ")[0])
    for link in soup.find_all("link", href=True):
        # stylesheet, icon, preload, manifest… all treated as assets to fetch.
        add(assets, link["href"])
    for tag in soup.find_all(attrs={"poster": True}):
        add(assets, tag.get("poster"))
    for iframe in soup.find_all("iframe", src=True):
        add(pages, iframe["src"])
    for m in re.finditer(r"url\(\s*['\"]?([^'\")]+)['\"]?\s*\)", html):
        add(assets, m.group(1))
    return pages, assets


def extract_css(css: str, base_url: str):
    assets: set[str] = set()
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


class Engine:
    def __init__(self, cfg: dict):
        self.cfg = cfg
        self.out = cfg["outputDir"]
        self.seed = canonical(cfg["url"])
        self.seed_host = urlparse(self.seed).netloc.lower()
        self.max_depth = int(cfg.get("maxDepth", 0) or 0)
        self.max_pages = int(cfg.get("maxPages", 0) or 0)
        self.concurrency = max(1, int(cfg.get("concurrency", 4) or 4))
        self.delay = max(0, int(cfg.get("requestDelayMs", 0) or 0)) / 1000
        self.timeout = max(1, int(cfg.get("timeoutMs", 30000) or 30000)) / 1000
        self.ua = cfg.get("userAgent") or "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Clonexa/1.0"
        self.restriction = cfg.get("domainRestriction", "same-host")
        self.max_size = int(cfg.get("maxFileSize", 0) or 0)
        self.js = cfg.get("enableJsRendering", True) and async_playwright is not None
        self.js_wait = max(0, int(cfg.get("jsRenderWaitTimeMs", 2500) or 0))
        self.chromium_path = cfg.get("chromiumPath") or None
        self._browser = None
        self._render_sem = asyncio.Semaphore(min(3, self.concurrency))
        self.cmds = ipc.Commands()
        self._queue = None  # set in run(); its qsize() drives the progress bar

        self.visited: set[str] = set()
        self.saved: dict[str, str] = {}   # canonical url -> relative local path
        self.html_files: dict[str, str] = {}  # relpath -> source url (for rewrite)
        self.css_files: dict[str, str] = {}
        self.pages_done = 0
        self.downloaded = 0
        self.failed = 0
        self.total_bytes = 0

    # ---- domain scope ----
    def _domain(self, host: str) -> str:
        parts = host.lower().split(".")
        return ".".join(parts[-2:]) if len(parts) >= 2 else host.lower()

    def allowed(self, url: str) -> bool:
        host = urlparse(url).netloc.lower()
        if not host:
            return False
        if self.restriction == "any":
            return True
        if self.restriction == "same-domain":
            return self._domain(host) == self._domain(self.seed_host)
        return host == self.seed_host

    def emit_stats(self, current: str | None = None):
        # queued = URLs discovered but not yet processed. `total` is the monotonic
        # count of every URL discovered so far; the bridge uses it as the progress
        # denominator so the bar only ever climbs (0→100), like the old TS crawler,
        # instead of jumping around as new URLs are found.
        queued = self._queue.qsize() if self._queue is not None else 0
        ipc.emit({
            "type": "stats", "downloaded": self.downloaded, "failed": self.failed,
            "queued": queued, "total": len(self.visited),
            "totalBytes": self.total_bytes, "currentUrl": current,
        })

    async def _launch_browser(self):
        if not self.js:
            return None
        pw = await async_playwright().start()
        kwargs = {"headless": True, "args": ["--disable-blink-features=AutomationControlled"]}
        try:
            if self.chromium_path:
                self._browser = await pw.chromium.launch(executable_path=self.chromium_path, **kwargs)
            else:
                try:
                    self._browser = await pw.chromium.launch(channel="chrome", **kwargs)
                except Exception as chrome_err:  # noqa: BLE001
                    try:
                        self._browser = await pw.chromium.launch(**kwargs)  # bundled chromium
                    except Exception:  # noqa: BLE001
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
        except Exception as e:  # noqa: BLE001
            ipc.log("warn", f"JS renderer unavailable, static only: {e}")
            self._browser = None
        return pw

    async def _autoscroll(self, page):
        try:
            # A hard time cap and null-body guard inside the promise, plus an
            # outer wait_for, so a page that never settles can never hang a worker.
            await asyncio.wait_for(page.evaluate(
                "async () => { await new Promise((res) => { let y = 0; const t0 = Date.now();"
                " const step = () => { try { window.scrollBy(0, 600); } catch (e) {} y += 600;"
                " const h = (document.body && document.body.scrollHeight) || 0;"
                " if (y < h && y < 20000 && Date.now() - t0 < 8000) setTimeout(step, 100); else res(); };"
                " step(); }); }"
            ), timeout=12)
        except Exception:  # noqa: BLE001
            pass

    async def _render(self, url):
        async with self._render_sem:
            if self.cmds.cancelled:
                return None
            try:
                ctx = await self._browser.new_context(
                    user_agent=self.ua, viewport={"width": 1366, "height": 900},
                    ignore_https_errors=True,
                )
            except Exception:  # noqa: BLE001
                return None
            page = await ctx.new_page()
            resources: set[str] = set()
            page.on("response", lambda r: resources.add(r.url))
            out = {"html": None, "ctype": "", "final": url, "resources": resources}
            try:
                resp = await page.goto(url, wait_until="domcontentloaded", timeout=self.timeout * 1000)
                if resp:
                    out["ctype"] = (resp.headers or {}).get("content-type", "").lower()
                    out["final"] = resp.url
                try:
                    await page.wait_for_load_state("networkidle", timeout=8000)
                except Exception:  # noqa: BLE001
                    pass
                if self.js_wait:
                    await page.wait_for_timeout(self.js_wait)
                await self._autoscroll(page)
                out["html"] = await page.content()
                out["final"] = page.url
            except Exception as e:  # noqa: BLE001
                ipc.log("warn", f"render failed, static fallback: {str(e)[:150]}", url)
            finally:
                try:
                    await ctx.close()
                except Exception:  # noqa: BLE001
                    pass
            return out

    async def run(self):
        os.makedirs(self.out, exist_ok=True)
        pw = await self._launch_browser()
        limits = httpx.Limits(max_connections=self.concurrency + 4)
        headers = {
            "User-Agent": self.ua,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9",
            "Upgrade-Insecure-Requests": "1",
        }
        async with httpx.AsyncClient(
            follow_redirects=True, timeout=self.timeout, headers=headers,
            limits=limits, http2=True,
        ) as client:
            # (url, depth, is_page)
            queue: asyncio.Queue = asyncio.Queue()
            self._queue = queue
            await queue.put((self.seed, 0, True))
            self.visited.add(self.seed)

            async def worker():
                # Workers never exit early on a momentarily-empty queue (that race
                # could leave later-discovered URLs with no worker to process them,
                # stalling the crawl). They block on get() and are cancelled once
                # queue.join() reports every task done.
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

        if self._browser is not None:
            try:
                await self._browser.close()
            except Exception:  # noqa: BLE001
                pass
        if pw is not None:
            try:
                await pw.stop()
            except Exception:  # noqa: BLE001
                pass

        self._rewrite_all()
        ipc.emit({"type": "done", "downloaded": self.downloaded,
                  "failed": self.failed, "totalBytes": self.total_bytes})

    async def _process(self, client, url, depth, is_page, queue):
        if self.max_pages and is_page and self.pages_done >= self.max_pages:
            ipc.url_status(url, "skipped", reason="page-limit-reached")
            return
        self.emit_stats(current=url)

        # Page URLs are rendered in a real browser (so JS sites give their full
        # DOM); assets are fetched directly. A "page" that is not HTML (a PDF,
        # say) falls through to a plain fetch.
        if is_page and self._browser is not None:
            r = await self._render(url)
            if r and r.get("html") is not None and (not r["ctype"] or any(t in r["ctype"] for t in _HTML_TYPES)):
                text = r["html"]
                body = text.encode("utf-8", "replace")
                await self._save_and_parse(
                    url, r["final"], body, "text/html; charset=utf-8",
                    is_page, depth, queue, text=text, extra=r.get("resources"),
                )
                return

        try:
            resp = await client.get(url)
        except Exception as e:  # noqa: BLE001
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

        # SPA fallback: a missing asset (.png/.css/.js…) whose server answers 200
        # with the app's index.html. Saving that HTML as the asset is garbage, so
        # skip it — the asset simply does not exist on the server.
        url_ext = os.path.splitext(urlsplit(url).path)[1].lower()
        if url_ext in _ASSET_EXT and any(t in ctype for t in _HTML_TYPES):
            ipc.url_status(url, "skipped", reason="spa-fallback")
            return

        text = None
        if any(t in ctype for t in _HTML_TYPES) or "css" in ctype:
            text = body.decode(resp.encoding or "utf-8", "replace")
        await self._save_and_parse(url, str(resp.url), body, ctype, is_page, depth, queue, text=text)

    async def _save_and_parse(self, url, final_url, body, ctype, is_page, depth, queue, text=None, extra=None):
        final_url = canonical(final_url)
        rel = local_path_for(final_url, ctype)
        self.saved[final_url] = rel
        self.saved[url] = rel
        dest = os.path.join(self.out, rel.replace("/", os.sep))
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        with open(dest, "wb") as f:
            f.write(body)
        self.downloaded += 1
        self.total_bytes += len(body)
        ipc.url_status(url, "completed", localPath=rel, size=len(body), contentType=ctype)

        is_html = any(t in ctype for t in _HTML_TYPES)
        if is_html:
            self.html_files[rel] = final_url
            if is_page:
                self.pages_done += 1
            if text is None:
                text = body.decode("utf-8", "replace")
            pages, assets = extract_links(text, final_url)
            for u in (extra or ()):   # JS-loaded resources captured while rendering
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
        elif "css" in ctype:
            self.css_files[rel] = final_url
            if text is None:
                text = body.decode("utf-8", "replace")
            for a in extract_css(text, final_url):
                self._enqueue(queue, a, depth, False)

    def _enqueue(self, queue, url, depth, is_page):
        if url in self.visited or not self.allowed(url):
            return
        self.visited.add(url)
        queue.put_nowait((url, depth, is_page))

    # ---- offline rewrite (port of url-rewriter.ts) ----
    def _rel_between(self, from_rel: str, to_rel: str) -> str:
        frm = os.path.dirname(from_rel)
        rel = os.path.relpath(to_rel, frm).replace(os.sep, "/")
        if not rel.startswith("."):
            rel = "./" + rel
        return rel

    def _rewrite_url(self, raw: str, base_url: str, from_rel: str) -> str:
        raw = raw.strip()
        if not raw or raw.startswith(("data:", "javascript:", "mailto:", "tel:", "#")):
            return raw
        try:
            absu = canonical(urljoin(base_url, raw))
        except ValueError:
            return raw
        to_rel = self.saved.get(absu)
        if not to_rel:
            return raw
        return self._rel_between(from_rel, to_rel)

    def _rewrite_all(self):
        attr_re = re.compile(r'((?:href|src|poster|data|action)\s*=\s*)(["\'])(.*?)\2', re.I)
        srcset_re = re.compile(r'(srcset\s*=\s*)(["\'])(.*?)\2', re.I)
        url_re = re.compile(r'url\(\s*([\'"]?)([^\'")]+)\1\s*\)', re.I)
        import_re = re.compile(r'@import\s+["\']([^"\']+)["\']', re.I)
        strip_re = re.compile(
            r'<(?:link|script)\b[^>]*>', re.I)
        attr_strip = re.compile(
            r'\s+(?:crossorigin|integrity)(?:\s*=\s*(?:"[^"]*"|\'[^\']*\'|[^\s>]+))?', re.I)

        for rel, src in {**self.html_files, **self.css_files}.items():
            dest = os.path.join(self.out, rel.replace("/", os.sep))
            try:
                with open(dest, "r", encoding="utf-8", errors="replace") as f:
                    text = f.read()
            except OSError:
                continue
            is_html = rel in self.html_files

            def rep_attr(m):
                return f"{m.group(1)}{m.group(2)}{self._rewrite_url(m.group(3), src, rel)}{m.group(2)}"

            def rep_srcset(m):
                out = []
                for part in m.group(3).split(","):
                    part = part.strip()
                    if not part:
                        continue
                    bits = part.split(" ", 1)
                    u = self._rewrite_url(bits[0], src, rel)
                    out.append(u + ((" " + bits[1]) if len(bits) > 1 else ""))
                return f"{m.group(1)}{m.group(2)}{', '.join(out)}{m.group(2)}"

            def rep_url(m):
                return f"url({m.group(1)}{self._rewrite_url(m.group(2), src, rel)}{m.group(1)})"

            def rep_import(m):
                return f'@import "{self._rewrite_url(m.group(1), src, rel)}"'

            if is_html:
                text = attr_re.sub(rep_attr, text)
                text = srcset_re.sub(rep_srcset, text)
                text = url_re.sub(rep_url, text)
                # file:// cannot satisfy CORS/SRI on local files; drop them.
                text = strip_re.sub(lambda t: attr_strip.sub("", t.group(0)), text)
            else:
                text = url_re.sub(rep_url, text)
                text = import_re.sub(rep_import, text)

            try:
                with open(dest, "w", encoding="utf-8") as f:
                    f.write(text)
            except OSError:
                pass


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", required=True)
    args = ap.parse_args()
    with open(args.config, "r", encoding="utf-8") as f:
        cfg = json.load(f)
    ipc.log("info", f"Normal engine starting: {cfg.get('url')}")
    try:
        asyncio.run(Engine(cfg).run())
    except KeyboardInterrupt:
        ipc.emit({"type": "done", "downloaded": 0, "failed": 0, "totalBytes": 0})
    except Exception as e:  # noqa: BLE001
        ipc.emit({"type": "error", "message": str(e)[:500]})
        sys.exit(1)


if __name__ == "__main__":
    main()
