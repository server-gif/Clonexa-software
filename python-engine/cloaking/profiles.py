"""Meta (Facebook / Instagram / Messenger) visitor identities.

Ported from src/core/types.ts. A cloak that only reveals its real page to Meta
ad traffic will show it to at least one of these identities. Order matters: the
first profile that reveals a cloak on a site is tried first on later pages.
"""
from __future__ import annotations

import base64
import os
from dataclasses import dataclass, field


DEFAULT_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

FACEBOOK_IN_APP_UA = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 "
    "(KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/470.0.0.40.97;FBBV/620000000;"
    "FBDV/iPhone15,2;FBMD/iPhone;FBSN/iOS;FBSV/17.5;FBSS/3;FBLC/en_US;FBOP/5]"
)

_ANDROID_WEBVIEW = (
    "Mozilla/5.0 (Linux; Android 14; SM-S918B Build/UP1A.231005.007; wv) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.135 "
    "Mobile Safari/537.36"
)

# Ordinary (not in-app) browsers for each device, for the "normal browser" probe.
PLAIN_UA = {
    "ios": (
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 "
        "(KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1"
    ),
    "android": (
        "Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"
    ),
    "desktop": DEFAULT_USER_AGENT,
}


@dataclass(eq=False)
class SocialProfile:
    id: str
    label: str
    user_agent: str
    referer: str
    device: str  # 'ios' | 'android' | 'desktop'
    params: dict = field(default_factory=dict)


def meta_profiles() -> list[SocialProfile]:
    return [
        SocialProfile("facebook-ios", "Facebook app (iPhone)", FACEBOOK_IN_APP_UA,
                      "https://m.facebook.com/", "ios", {"fbclid": "{fbclid}"}),
        SocialProfile("facebook-android", "Facebook app (Android)",
                      f"{_ANDROID_WEBVIEW} [FB_IAB/FB4A;FBAV/490.0.0.52.79;]",
                      "https://lm.facebook.com/", "android", {"fbclid": "{fbclid}"}),
        SocialProfile("instagram-ios", "Instagram app (iPhone)",
                      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) "
                      "AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 "
                      "Instagram 350.0.0.25.101 (iPhone15,2; iOS 17_5; en_US; en; "
                      "scale=3.00; 1179x2556; 640000000)",
                      "https://l.instagram.com/", "ios",
                      {"fbclid": "{fbclid}", "utm_source": "ig"}),
        SocialProfile("instagram-android", "Instagram app (Android)",
                      f"{_ANDROID_WEBVIEW} Instagram 350.0.0.42.89 Android "
                      "(34/14; 480dpi; 1080x2340; samsung; SM-S918B; dm3q; qcom; "
                      "en_US; 640000000)",
                      "https://l.instagram.com/", "android",
                      {"fbclid": "{fbclid}", "utm_source": "ig"}),
        SocialProfile("messenger-ios", "Messenger app (iPhone)",
                      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) "
                      "AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 "
                      "[FBAN/MessengerForiOS;FBAV/470.0.0.40.97;FBBV/620000000;"
                      "FBDV/iPhone15,2;FBMD/iPhone;FBSN/iOS;FBSV/17.5;FBSS/3;"
                      "FBLC/en_US;FBOP/5]",
                      "https://l.messenger.com/", "ios", {"fbclid": "{fbclid}"}),
        SocialProfile("facebook-desktop", "Facebook (desktop browser)",
                      DEFAULT_USER_AGENT, "https://www.facebook.com/", "desktop",
                      {"fbclid": "{fbclid}", "utm_source": "facebook", "utm_medium": "paid"}),
    ]


def make_fbclid() -> str:
    """A random token shaped like a real Facebook fbclid (IwAR + base64url)."""
    return "IwAR" + base64.urlsafe_b64encode(os.urandom(24)).decode("ascii").rstrip("=")
