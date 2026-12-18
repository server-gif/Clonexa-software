"""Cloaking detection: compare a normal page with a Meta-visitor page and spot
traces of cloaking software. Ported from src/core/cloaking.ts.

Two fetches count as "cloaked" when any one signal fires: stripped-text length
differs by >15%, <title>/canonical/og differ, visible-word Jaccard similarity is
below 0.55, or the structural footprint (links/images/headings) differs sharply.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from urllib.parse import urlsplit, urlunsplit, parse_qsl, urlencode, urljoin

CLOAK_SIZE_THRESHOLD = 0.15
CLOAK_TEXT_SIMILARITY_THRESHOLD = 0.55
SUSPICIOUSLY_SHORT = 400

_CLOAK_HEADER_WORDS = re.compile(r"cloak|white[-_ ]?page|safe[-_ ]?page|money[-_ ]?page|black[-_ ]?page|offer[-_ ]?page", re.I)
_PROXY_DETECTED = re.compile(r"(vpn|proxy|datacenter|data[-_]?center|hosting)", re.I)
_SAFE_DECISION = re.compile(r"(white|safe|block|deny|denied|bot|fallback)", re.I)
_IGNORED_HEADERS = {"content-security-policy", "content-security-policy-report-only", "report-to", "nel", "link"}
_GEO_VARY = re.compile(r"cf-ipcountry|cloudfront-viewer-country|x-vercel-ip-country|x-appengine-country|x-country|x-geo", re.I)
_CLOAK_SCRIPT = re.compile(r"\b(keitaro|binom|adspect|trafficarmor|cloakit|hideclick|magicchecker|palladium|noipfraud|trafficshield|cloakerly|ad-?cloak)\b", re.I)


@dataclass
class Fingerprint:
    title: str = ""
    canonical: str = ""
    og_url: str = ""
    og_title: str = ""
    text_length: int = 0
    links: int = 0
    images: int = 0
    headings: int = 0

    def to_dict(self) -> dict:
        return {
            "title": self.title, "canonical": self.canonical, "ogUrl": self.og_url,
            "ogTitle": self.og_title, "textLength": self.text_length,
            "links": self.links, "images": self.images, "headings": self.headings,
        }


@dataclass
class Signal:
    kind: str
    detail: str


@dataclass
class Comparison:
    cloaked: bool
    signals: list = field(default_factory=list)
    similarity: float | None = None
    normal: Fingerprint = field(default_factory=Fingerprint)
    alternate: Fingerprint = field(default_factory=Fingerprint)

    def to_dict(self) -> dict:
        return {
            "cloaked": self.cloaked,
            "signals": [{"kind": s.kind, "detail": s.detail} for s in self.signals],
            "similarity": self.similarity,
            "normal": self.normal.to_dict(),
            "alternate": self.alternate.to_dict(),
        }


@dataclass
class Marker:
    kind: str
    strength: str  # 'strong' | 'weak'
    detail: str

    def to_dict(self) -> dict:
        return {"kind": self.kind, "strength": self.strength, "detail": self.detail}


# --- HTML helpers (regex, matching the TS engine's choices) ------------------
def _strip_scripts_styles(html: str) -> str:
    html = re.sub(r"<script[\s\S]*?</script>", "", html, flags=re.I)
    html = re.sub(r"<style[\s\S]*?</style>", "", html, flags=re.I)
    html = re.sub(r"<!--[\s\S]*?-->", "", html)
    return html


def _extract_title(html: str) -> str:
    m = re.search(r"<title[^>]*>([\s\S]*?)</title>", html, re.I)
    return m.group(1).strip() if m else ""


def _extract_link(html: str, rel: str) -> str:
    m = re.search(rf'<link[^>]+rel=["\']{rel}["\'][^>]+href=["\']([^"\']+)["\']', html, re.I)
    return m.group(1).strip() if m else ""


def _extract_og(html: str, prop: str) -> str:
    m = re.search(rf'<meta[^>]+property=["\']{re.escape(prop)}["\'][^>]+content=["\']([^"\']+)["\']', html, re.I)
    if m:
        return m.group(1).strip()
    m = re.search(rf'<meta[^>]+name=["\']{re.escape(prop)}["\'][^>]+content=["\']([^"\']+)["\']', html, re.I)
    return m.group(1).strip() if m else ""


def _visible_text(html: str) -> str:
    t = _strip_scripts_styles(html)
    t = re.sub(r"<[^>]+>", " ", t)
    t = t.replace("&nbsp;", " ")
    return re.sub(r"\s+", " ", t).strip()


def _tokenize(text: str) -> set:
    return {w for w in re.findall(r"[a-z0-9]+", text.lower()) if len(w) > 1}


def _jaccard(a: set, b: set) -> float:
    if not a or not b:
        return 0.0
    inter = len(a & b)
    union = len(a) + len(b) - inter
    return 0.0 if union == 0 else inter / union


def fingerprint(html: str) -> Fingerprint:
    stripped = re.sub(r"\s+", " ", _strip_scripts_styles(html)).strip()
    return Fingerprint(
        title=_extract_title(html),
        canonical=_extract_link(html, "canonical"),
        og_url=_extract_og(html, "og:url"),
        og_title=_extract_og(html, "og:title"),
        text_length=len(stripped),
        links=len(re.findall(r"<a\s", html, re.I)),
        images=len(re.findall(r"<img\s", html, re.I)),
        headings=len(re.findall(r"<h[1-6]\s", html, re.I)),
    )


def _structural_differs(a: Fingerprint, b: Fingerprint) -> bool:
    max_count = max(a.links, b.links, a.images, b.images, a.headings, b.headings)
    if max_count <= 4:
        return False
    def rel(x, y):
        return abs(x - y) / max(x, y, 1)
    return rel(a.links, b.links) > 0.6 or rel(a.images, b.images) > 0.6 or rel(a.headings, b.headings) > 0.6


def compare(normal_html: str, meta_html: str) -> Comparison:
    normal = fingerprint(normal_html)
    alternate = fingerprint(meta_html)
    signals: list = []
    similarity = None

    if normal.text_length == 0 or alternate.text_length == 0:
        return Comparison(False, signals, similarity, normal, alternate)

    max_len = max(normal.text_length, alternate.text_length)
    diff = abs(normal.text_length - alternate.text_length) / max_len
    if diff > CLOAK_SIZE_THRESHOLD:
        signals.append(Signal("text-length", f"text length differs by {round(diff * 100)}%"))

    for kind, a, b in (
        ("title", normal.title, alternate.title),
        ("canonical", normal.canonical, alternate.canonical),
        ("og:url", normal.og_url, alternate.og_url),
        ("og:title", normal.og_title, alternate.og_title),
    ):
        if a and b and a != b:
            signals.append(Signal(kind, f'"{a}" vs "{b}"'))

    words_a = _tokenize(_visible_text(normal_html))
    words_b = _tokenize(_visible_text(meta_html))
    if len(words_a) > 8 and len(words_b) > 8:
        similarity = round(_jaccard(words_a, words_b) * 1000) / 1000
        if similarity < CLOAK_TEXT_SIMILARITY_THRESHOLD:
            signals.append(Signal("text-similarity", f"visible-word similarity {similarity}"))

    if _structural_differs(normal, alternate):
        signals.append(Signal(
            "structure",
            f"links {normal.links}/{alternate.links}, images {normal.images}/{alternate.images}, "
            f"headings {normal.headings}/{alternate.headings}",
        ))

    return Comparison(len(signals) > 0, signals, similarity, normal, alternate)


def is_cloaked(normal_html: str, meta_html: str) -> bool:
    return compare(normal_html, meta_html).cloaked


def find_markers(headers: dict, html: str) -> list:
    markers: list = []
    for raw_name, raw_value in headers.items():
        name = raw_name.lower()
        value = str(raw_value)
        if name in _IGNORED_HEADERS:
            continue
        if name.startswith("x-") and _PROXY_DETECTED.search(value) and _SAFE_DECISION.search(value):
            markers.append(Marker("proxy-detected", "strong", f"{name}: {value[:120]}"))
        elif _CLOAK_HEADER_WORDS.search(name) or _CLOAK_HEADER_WORDS.search(value):
            markers.append(Marker("cloak-header", "strong", f"{name}: {value[:120]}"))

    vary = headers.get("vary") or headers.get("Vary") or ""
    geo = _GEO_VARY.search(vary)
    if geo:
        markers.append(Marker("geo-vary", "weak", f"page varies by visitor country (Vary: {geo.group(0)})"))
    if re.search(r"\breferer\b", vary, re.I):
        markers.append(Marker("referer-vary", "weak", "page varies by where the visitor came from (Vary: Referer)"))

    for tag in re.findall(r"<script\b[^>]*>[\s\S]*?</script>", html, re.I):
        m = _CLOAK_SCRIPT.search(tag)
        if m:
            markers.append(Marker("cloak-script", "strong", f"script references {m.group(1)}"))
            break
    return markers


def markers_confirm_cloaking(markers: list) -> bool:
    return any(m.strength == "strong" for m in markers) or \
        len([m for m in markers if m.strength == "weak"]) >= 2


def is_suspicious_placeholder(html: str) -> bool:
    text = re.sub(r"\s+", " ", _strip_scripts_styles(html)).strip()
    if len(text) < SUSPICIOUSLY_SHORT:
        return True
    return bool(re.search(r"checking your browser|just a moment|cf-chl|attention required|access denied", text, re.I))


def has_cloaking_signals(html: str) -> bool:
    scripts = re.findall(r"<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)</script>", html, re.I)
    if not scripts:
        return False
    code = "\n".join(scripts)
    return bool(
        re.search(r"document\.referrer[\s\S]{0,200}?(facebook|fb\.com|instagram|t\.co\b|tiktok)", code, re.I)
        or re.search(r"(facebook|instagram|tiktok)[\s\S]{0,200}?document\.referrer", code, re.I)
        or re.search(r"facebookexternalhit|[?&\"']fbclid\b", code, re.I)
    )


# --- URL helpers for Meta identities -----------------------------------------
def build_meta_url(url: str, profile, fbclid: str) -> str:
    try:
        parts = urlsplit(url)
        q = dict(parse_qsl(parts.query, keep_blank_values=True))
        for name, value in profile.params.items():
            if name not in q:
                q[name] = fbclid if value == "{fbclid}" else value
        return urlunsplit(parts._replace(query=urlencode(q)))
    except ValueError:
        return url


def strip_meta_params(url: str, tracking_params: list) -> str:
    try:
        parts = urlsplit(url)
        if not parts.query:
            return url
        pairs = parse_qsl(parts.query, keep_blank_values=True)
        kept = [(k, v) for k, v in pairs if k not in tracking_params]
        if len(kept) == len(pairs):
            return url
        return urlunsplit(parts._replace(query=urlencode(kept)))
    except ValueError:
        return url


def tracking_param_names(profiles: list) -> list:
    names = {"fbclid", "gclid", "msclkid"}
    for p in profiles:
        names.update(p.params.keys())
    return list(names)
