"""Finds the JavaScript that does the cloaking and tells it apart from
third-party ad / analytics scripts. Ported from src/core/cloak-logic.ts.

A script scoring 3 or more (summed rule weights) is classified as cloaking logic.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from urllib.parse import urlparse

CLOAKING_SCORE = 3


@dataclass
class Finding:
    kind: str
    detail: str
    line: int
    snippet: str
    seen: str | None = None

    def to_dict(self) -> dict:
        d = {"kind": self.kind, "detail": self.detail, "line": self.line, "snippet": self.snippet}
        if self.seen:
            d["seen"] = self.seen
        return d


@dataclass
class Analysis:
    role: str  # 'cloaking' | 'page' | 'third-party'
    score: int
    findings: list = field(default_factory=list)


# (kind, detail, pattern, weight, requires-or-None)
_RULES = [
    ("meta-app-check", "checks for a Facebook / Instagram / Messenger in-app browser",
     re.compile(r"FBAN|FBAV|FB_IAB|FBIOS|FB4A|FBSN|Instagram|MessengerFor|\bfb_iab\b"),
     4, re.compile(r"userAgent|navigator\.vendor")),
    ("click-id", "reads an ad click ID (fbclid / gclid / ttclid …)",
     re.compile(r"\b(fbclid|gclid|ttclid|msclkid|wbraid|gbraid|twclid)\b"), 2, None),
    ("referrer-check", "checks which site the visitor came from",
     re.compile(r"document\.referrer"), 1, None),
    ("referrer-check", "checks for a Meta referrer",
     re.compile(r"(facebook|instagram|fb)\.com", re.I), 2, re.compile(r"document\.referrer")),
    ("traffic-flag", "reads a per-visitor flag set by the cloaker (offer / safe page, tier, overlay)",
     re.compile(r"__overlayActive|TRAFFIC_PAGE_TYPE|__adTier|\b__?td_[a-z]|traffic[_-]?director|\b(white|black|money|safe|offer)[_-]?page\b|\bis_?(bot|human|moderator|reviewer)\b", re.I),
     3, None),
    ("cloaker", "names known cloaking / traffic-distribution software",
     re.compile(r"\b(keitaro|binom|adspect|cloakit|trafficarmor|magicchecker|noipfraud|hideclick|palladium|ipcloak|leadcloak|justcloakit|cloakerly)\b", re.I),
     4, None),
    ("bot-check", "detects bots, headless browsers or ad reviewers",
     re.compile(r"navigator\.webdriver|HeadlessChrome|callPhantom|_phantom|__nightmare|__selenium|domAutomation|facebookexternalhit|Googlebot|AdsBot"),
     2, None),
    ("back-button", "takes over the back button (history push + popstate)",
     re.compile(r"['\"]popstate['\"]|onpopstate"), 3, re.compile(r"history\.(pushState|replaceState)")),
    ("swipe", "handles swipe / touch gestures",
     re.compile(r"\bswipe|touchstart|touchmove|touchend|pointermove", re.I), 1, None),
    ("redirect", "sends the visitor to another URL",
     re.compile(r"location\.(replace|assign)\s*\(|\blocation(\.href)?\s*=(?!=)|window\.open\s*\(|http-equiv=[\"']?refresh", re.I),
     1, None),
    ("content-swap", "replaces the page content from script",
     re.compile(r"document\.write\s*\(|(body|documentElement)\.innerHTML\s*=(?!=)|\.outerHTML\s*=(?!=)|replaceChildren\s*\("),
     1, None),
    ("device-check", "checks the device (touch, platform, screen, memory)",
     re.compile(r"maxTouchPoints|'ontouchstart'\s+in|navigator\.platform|deviceMemory|userAgentData|matchMedia\(\s*['\"]\((pointer|hover)"),
     1, None),
    ("geo-check", "looks up the visitor country, IP address or time zone",
     re.compile(r"ipapi|ipinfo\.io|ip-api\.com|ipify|geoip|cdn-cgi/trace|freegeoip|resolvedOptions\(\)\.timeZone", re.I),
     2, None),
    ("gate", "asks a server endpoint who the visitor is, then swaps the page for the reply (server-decided cloak)",
     re.compile(r"fetch\s*\(|XMLHttpRequest|navigator\.sendBeacon"),
     4, re.compile(r"document\.write|document\.open|(body|documentElement)\.innerHTML\s*=(?!=)|\.outerHTML\s*=(?!=)")),
    ("obfuscated", "runs hidden (encoded) code",
     re.compile(r"eval\s*\(\s*(atob|unescape|decodeURIComponent)\s*\(|new\s+Function\s*\(\s*atob|(\\x[0-9a-f]{2}){24}", re.I),
     2, None),
]

_AD_NETWORK = re.compile(r"googletag|pubads|adsbygoogle|googlesyndication|doubleclick|adservice|googleads|gpt\.js|adsense", re.I)

_THIRD_PARTY_HOSTS = [
    "doubleclick.net", "2mdn.net", "googlesyndication.com", "googletagservices.com",
    "googletagmanager.com", "google-analytics.com", "analytics.google.com",
    "googleadservices.com", "adservice.google.com", "imasdk.googleapis.com",
    "fundingchoicesmessages.google.com", "pagead2.googlesyndication.com",
    "connect.facebook.net", "static.cloudflareinsights.com", "clarity.ms",
    "hotjar.com", "hotjar.io", "analytics.tiktok.com", "snap.licdn.com",
    "bat.bing.com", "mc.yandex.ru", "cdn.segment.com", "cdn.mxpnl.com",
    "js-agent.newrelic.com", "nr-data.net", "browser.sentry-cdn.com", "adnxs.com",
    "amazon-adsystem.com", "criteo.com", "criteo.net", "taboola.com", "outbrain.com",
    "mgid.com", "pubmatic.com", "rubiconproject.com", "openx.net", "adsrvr.org",
    "quantserve.com", "scorecardresearch.com", "moatads.com", "cdn.onesignal.com",
    "cookielaw.org", "cookiebot.com",
]


def is_third_party_tracker(url: str) -> bool:
    try:
        host = urlparse(url).hostname
    except ValueError:
        return False
    if not host:
        return False
    host = host.lower()
    return any(host == h or host.endswith("." + h) for h in _THIRD_PARTY_HOSTS)


def _locate(code: str, index: int) -> tuple:
    before = code[:index]
    line = before.count("\n") + 1
    start = before.rfind("\n") + 1
    end_at = code.find("\n", index)
    snippet = (code[start:] if end_at == -1 else code[start:end_at]).strip()
    if len(snippet) > 200:
        at = index - start
        snippet = code[start + max(0, at - 80):start + at + 120].strip()
    return line, snippet


def analyze_script(code: str, url: str | None = None) -> Analysis:
    if url and is_third_party_tracker(url):
        return Analysis("third-party", 0, [])

    findings: list = []
    seen = set()
    score = 0
    for kind, detail, pattern, weight, requires in _RULES:
        if requires is not None and not requires.search(code):
            continue
        m = pattern.search(code)
        if not m:
            continue
        if kind == "traffic-flag" and re.match(r"^(__overlayActive|__adTier)$", m.group(0)) and _AD_NETWORK.search(code):
            continue
        key = f"{kind}:{detail}"
        if key in seen:
            continue
        seen.add(key)
        score += weight
        line, snippet = _locate(code, m.start())
        findings.append(Finding(kind, detail, line, snippet))
    role = "cloaking" if score >= CLOAKING_SCORE else "page"
    return Analysis(role, score, findings)
