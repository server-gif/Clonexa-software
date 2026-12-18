"""Works out a site's cloaking conditions from the outside by changing one thing
at a time (drop fbclid, drop the Meta referer, normal browser, desktop, no JS,
no proxy) and checking whether the hidden page still comes back.

Ported (core logic) from src/core/cloak-probe.ts. The engine performs the actual
fetches; this module plans the tests and interprets the results.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from urllib.parse import urlparse

import cloak_detect
from profiles import PLAIN_UA, SocialProfile

_CLICK_ID = re.compile(r"^(fbclid|gclid|msclkid|ttclid|wbraid|gbraid)$", re.I)
_UTM = re.compile(r"^utm_", re.I)

CONDITION_LABELS = {
    "clickId": "click ID (fbclid) present",
    "utmParams": "utm parameters present",
    "metaReferer": "Meta referer",
    "metaBrowser": "Meta in-app browser",
    "mobileDevice": "mobile device",
    "country": "visitor country",
}


@dataclass
class ProbeSpec:
    id: str
    label: str
    condition: str | None
    profile: SocialProfile | None
    channel: str  # 'browser' | 'http'
    javascript: bool = True
    proxy: bool = True


def plan_probe(profile: SocialProfile, proxy_active: bool, has_browser: bool) -> list:
    channel = "browser" if has_browser else "http"
    tests: list = []

    def add(id, label, condition, p, **extra):
        tests.append(ProbeSpec(id, label, condition, p, extra.get("channel", channel),
                               extra.get("javascript", True), extra.get("proxy", True)))

    def with_params(keep):
        return SocialProfile(profile.id, profile.label, profile.user_agent, profile.referer,
                             profile.device, {k: v for k, v in profile.params.items() if keep(k)})

    add("baseline", f"baseline (full {profile.label} visitor)", None, profile)
    if any(_CLICK_ID.match(k) for k in profile.params):
        add("no-click-id", "without fbclid", "clickId", with_params(lambda k: not _CLICK_ID.match(k)))
    if any(_UTM.match(k) for k in profile.params):
        add("no-utm", "without utm parameters", "utmParams", with_params(lambda k: not _UTM.match(k)))
    if profile.referer:
        add("no-referer", "without Meta referer", "metaReferer",
            SocialProfile(profile.id, profile.label, profile.user_agent, "", profile.device, dict(profile.params)))
    if profile.user_agent != PLAIN_UA[profile.device]:
        add("plain-browser", f"normal {profile.device} browser instead of the app", "metaBrowser",
            SocialProfile(profile.id, profile.label, PLAIN_UA[profile.device], profile.referer, profile.device, dict(profile.params)))
    if profile.device != "desktop":
        add("desktop", "desktop computer instead of a phone", "mobileDevice",
            SocialProfile(profile.id, profile.label, PLAIN_UA["desktop"], profile.referer, "desktop", dict(profile.params)))
    if has_browser:
        add("no-javascript", "JavaScript turned off", None, profile, javascript=False)
    add("http-normal", "raw server response, normal visitor", None, None, channel="http")
    add("http-baseline", "raw server response, Meta visitor", None, profile, channel="http")
    if proxy_active:
        add("http-no-proxy", "without proxy (this computer's own IP)", "country", profile, channel="http", proxy=False)
    add("baseline-again", "baseline again (does the site still accept this IP?)", None, profile)
    return tests


def classify(html, normal_ref, hidden_ref) -> dict:
    if not html or not normal_ref or not hidden_ref:
        return {"outcome": "error", "simHidden": None, "simNormal": None}
    if not cloak_detect.compare(normal_ref, hidden_ref).cloaked:
        return {"outcome": "error", "simHidden": None, "simNormal": None}
    to_hidden = cloak_detect.compare(hidden_ref, html)
    to_normal = cloak_detect.compare(normal_ref, html)
    sh, sn = to_hidden.similarity, to_normal.similarity
    if sh is not None and sn is not None and sh != sn:
        return {"outcome": "hidden" if sh > sn else "safe", "simHidden": sh, "simNormal": sn}
    if not to_hidden.cloaked and to_normal.cloaked:
        return {"outcome": "hidden", "simHidden": sh, "simNormal": sn}
    if to_hidden.cloaked and not to_normal.cloaked:
        return {"outcome": "safe", "simHidden": sh, "simNormal": sn}
    return {"outcome": "error", "simHidden": sh, "simNormal": sn}


def _safe_host(u: str) -> str:
    try:
        return urlparse(u).hostname or ""
    except ValueError:
        return ""


def server_stack(header_sets: list) -> list:
    out = []
    seen = set()
    def put(v):
        if v not in seen:
            seen.add(v)
            out.append(v)
    for raw in header_sets:
        h = {k.lower(): str(v) for k, v in raw.items()}
        server = h.get("server", "")
        powered = h.get("x-powered-by", "")
        cookies = h.get("set-cookie", "")
        if h.get("cf-ray") or re.search(r"cloudflare", server, re.I):
            put("Cloudflare")
        if re.search(r"nginx|openresty", server, re.I):
            put(f"Nginx ({server})")
        if re.search(r"apache", server, re.I):
            put(f"Apache ({server})")
        if re.search(r"litespeed", server, re.I):
            put(f"LiteSpeed ({server})")
        if re.search(r"microsoft-iis", server, re.I):
            put(f"IIS ({server})")
        if re.search(r"php", powered, re.I) or "PHPSESSID" in cookies:
            put(f"PHP ({powered})" if powered else "PHP")
        if re.search(r"express|next\.js|nuxt|node", powered, re.I) or "connect.sid" in cookies:
            put(f"Node.js ({powered or 'connect.sid cookie'})")
        if h.get("x-pingback") or "wp-json" in h.get("link", ""):
            put("WordPress")
        if h.get("x-vercel-id"):
            put("Vercel")
        if h.get("x-nf-request-id"):
            put("Netlify")
    return out


def _pick_decision_headers(headers: dict) -> dict:
    out = {}
    for k, v in headers.items():
        name = k.lower()
        if name.startswith("x-") or name in ("vary", "location"):
            out[name] = str(v)
    return out


# Response headers by which a CDN/server declares it varies by visitor country.
_COUNTRY_VARY_TOKENS = ("ipcountry", "cf-ipcountry", "x-vercel-ip-country",
                        "cloudfront-viewer-country", "x-geo-country", "x-country")
_COUNTRY_HEADERS = ("cf-ipcountry", "x-vercel-ip-country", "cloudfront-viewer-country",
                    "x-country-code", "x-geo-country")


def _server_varies_by_country(headers_list) -> bool:
    """True when the server itself says its response depends on the visitor's
    country (e.g. `Vary: CF-IPCountry`, or it echoes a geo header). This lets the
    probe flag country as a factor even with a VPN, where it cannot A/B two
    countries the way an app-level proxy can."""
    for h in headers_list or ():
        if not h:
            continue
        vary = str(h.get("vary", "")).lower()
        if any(tok in vary for tok in _COUNTRY_VARY_TOKENS):
            return True
        if any(k.lower() in _COUNTRY_HEADERS for k in h):
            return True
    return False


def decision_point(url, nav, side) -> str:
    host = _safe_host(url)
    if nav and nav.get("redirects"):
        chain = list(nav["redirects"]) + [nav.get("finalUrl", "")]
        outside = [h for h in dict.fromkeys(_safe_host(c) for c in chain) if h and h != host]
        if outside:
            return f"HTTP redirect through {', '.join(outside)} (a tracker / TDS domain): {' → '.join(chain)}"
        return "HTTP redirect by the site's server: " + " → ".join(chain)
    if side == "client":
        return "Same address; JavaScript changes the content in the browser."
    if side in ("server", "hybrid"):
        return "Same address; the server sends different HTML."
    return "Same address; different content."


@dataclass
class ProbeInput:
    url: str
    profile: SocialProfile
    normal_html: str
    hidden_html: str
    normal_headers: dict
    hidden_headers: dict
    results: list = field(default_factory=list)  # [(spec, {html, headers, finalUrl})]
    proxy_country: str | None = None
    direct_country: str | None = None


def interpret_probe(inp: ProbeInput) -> dict:
    import datetime

    def get(tid):
        return next((r for r in inp.results if r[0].id == tid), None)

    baseline = get("baseline")
    browser_hidden = (baseline[1].get("html") if baseline else None) or inp.hidden_html
    http_normal = (get("http-normal")[1].get("html") if get("http-normal") else None)
    http_baseline = (get("http-baseline")[1].get("html") if get("http-baseline") else None)
    http_cloaked = bool(http_normal and http_baseline and cloak_detect.compare(http_normal, http_baseline).cloaked)

    tests = []
    for spec, fetch in inp.results:
        html = fetch.get("html")
        if spec.id == "http-normal":
            c = {"outcome": "reference", "simHidden": None, "simNormal": None}
        elif spec.channel == "http":
            if spec.id == "http-baseline":
                c = {"outcome": ("hidden" if http_cloaked else "safe") if html else "error", "simHidden": None, "simNormal": None}
            else:
                c = classify(html, http_normal, http_baseline) if http_cloaked else {"outcome": "error", "simHidden": None, "simNormal": None}
        else:
            ref_hidden = inp.hidden_html if spec.id == "baseline" else browser_hidden
            c = classify(html, inp.normal_html, ref_hidden)
        tests.append({
            "id": spec.id, "test": spec.label, "outcome": c["outcome"],
            "hiddenPage": True if c["outcome"] == "hidden" else False if c["outcome"] == "safe" else None,
            "similarityToHidden": c["simHidden"], "similarityToNormal": c["simNormal"],
            "finalUrl": fetch.get("finalUrl") or None,
        })

    def outcome(tid):
        return next((t["outcome"] for t in tests if t["id"] == tid), None)

    notes = []
    baseline_ok = outcome("baseline") == "hidden"
    again = outcome("baseline-again")
    reliable = baseline_ok and again != "safe"
    if not baseline_ok:
        notes.append("The hidden page could not be reproduced on a fresh visit, so no condition can be told. "
                     "The site may show it only once per visitor/IP, at random, or at certain times.")
    elif again == "safe":
        notes.append("The site stopped showing the hidden page to this IP during the tests. "
                     "Results of the later tests may be wrong.")

    conditions = {k: {"verdict": "not tested", "detail": "No test for this identity."} for k in CONDITION_LABELS}
    for spec, _ in inp.results:
        key = spec.condition
        if not key:
            continue
        o = outcome(spec.id)
        if not baseline_ok or o == "error" or o is None:
            conditions[key] = {"verdict": "unknown", "detail": f'Test "{spec.label}" gave no usable answer.'}
        elif o == "hidden":
            conditions[key] = {"verdict": "not needed", "detail": f'Test "{spec.label}": the hidden page was still shown.'}
        else:
            conditions[key] = {"verdict": "required", "detail": f'Test "{spec.label}": the safe page was shown instead.'}

    if inp.profile.device == "desktop" and baseline_ok:
        conditions["mobileDevice"] = {"verdict": "not needed", "detail": "Revealed on a desktop browser."}
    if conditions["metaBrowser"]["verdict"] == "required" and conditions["mobileDevice"]["verdict"] == "required":
        conditions["mobileDevice"] = {"verdict": "unknown",
            "detail": "The Meta in-app browser is required, which only exists on phones, so the device alone could not be tested."}
    if not get("http-no-proxy"):
        if _server_varies_by_country([inp.normal_headers, inp.hidden_headers]):
            # No second country to A/B (e.g. a system-wide VPN), but the server
            # itself declares it varies by country, so country is a real factor.
            conditions["country"] = {"verdict": "likely required",
                "detail": "The server says its response varies by visitor country (e.g. Vary: CF-IPCountry). "
                          "Country is a factor; set a proxy in a specific country to pin down which one."}
        else:
            conditions["country"] = {"verdict": "not tested",
                "detail": "No proxy is set, so only one country was seen. Enable a proxy in Settings to compare countries."}
    elif not http_cloaked:
        conditions["country"] = {"verdict": "unknown",
            "detail": "Tested only on raw server responses, and the server sends the same page to both; the choice is made in the browser."}

    required = [k for k in conditions if conditions[k]["verdict"] == "required"]
    likely = [k for k in conditions if conditions[k]["verdict"] == "likely required"]
    if not baseline_ok:
        rule = "Not determined: the hidden page could not be reproduced."
    elif required or likely:
        parts = []
        for k in required:
            if k == "country":
                parts.append(f"country {inp.proxy_country or '(proxy)'}" + (f" (not {inp.direct_country})" if inp.direct_country else ""))
            else:
                parts.append(CONDITION_LABELS[k])
        for k in likely:
            parts.append(CONDITION_LABELS[k] + " (likely)")
        rule = "Hidden page shown when: " + " AND ".join(parts)
    else:
        rule = f"Hidden page shown to {inp.profile.label}; no single tested factor was required on its own (a combination, or the IP address, decides)."

    side_reasons = []
    no_js = outcome("no-javascript")
    if http_cloaked:
        side_reasons.append("The raw server responses differ for a normal visitor vs a Meta visitor.")
    if no_js == "hidden":
        side_reasons.append("The hidden page is shown with JavaScript turned off.")
    if no_js == "safe":
        side_reasons.append("With JavaScript turned off the safe page is shown.")
    server_decides = http_cloaked or no_js == "hidden"
    cloaking_side = "unknown"
    if baseline_ok or http_cloaked or server_decides:
        if server_decides:
            cloaking_side = "server"
        elif no_js == "safe" or (http_normal and http_baseline and not http_cloaked):
            cloaking_side = "client"
            side_reasons.append("The server sends the same page to both visitors; JavaScript changes it in the browser.")

    return {
        "host": _safe_host(inp.url),
        "testedPage": inp.url,
        "testedAt": datetime.datetime.utcnow().isoformat() + "Z",
        "startIdentity": {"id": inp.profile.id, "label": inp.profile.label},
        "proxyCountry": inp.proxy_country,
        "directCountry": inp.direct_country,
        "rule": rule,
        "conditions": conditions,
        "cloakingSide": cloaking_side,
        "sideReasons": side_reasons,
        "decisionPoint": decision_point(inp.url, None, cloaking_side),
        "serverStack": server_stack([inp.normal_headers, inp.hidden_headers]),
        "decisionHeaders": _pick_decision_headers(inp.hidden_headers),
        "tests": tests,
        "reliable": reliable,
        "notes": notes + ["Found by visiting the page in different ways from outside. "
                           "The site's server code itself cab be downloaded."],
    }
