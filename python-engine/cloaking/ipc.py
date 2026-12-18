"""JSON-lines stdio protocol shared with the Electron host.

Events go to stdout (one JSON object per line); commands are read from stdin on a
background thread. Kept tiny and dependency-free so the engine stays standalone.
"""
from __future__ import annotations

import json
import sys
import threading

# The host reads this pipe as UTF-8. Without this, Windows uses the ANSI code
# page (cp1252) for a piped stdout and any non-ASCII URL/title/message raises
# UnicodeEncodeError inside emit(), silently dropping the event.
for _stream in (sys.stdout, sys.stdin):
    try:
        _stream.reconfigure(encoding="utf-8")  # type: ignore[union-attr]
    except (AttributeError, ValueError):
        pass


def emit(obj: dict) -> None:
    """Write one event as a JSON line to stdout and flush immediately."""
    try:
        sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    except (BrokenPipeError, ValueError):
        # The host went away; nothing we can do but stop quietly.
        pass


def log(level: str, message: str, url: str | None = None) -> None:
    o: dict = {"type": "log", "level": level, "message": message}
    if url:
        o["url"] = url
    emit(o)


def url_status(url: str, status: str, **fields) -> None:
    o: dict = {"type": "url-status", "url": url, "status": status}
    o.update({k: v for k, v in fields.items() if v is not None})
    emit(o)


class Commands:
    """Reads `{"cmd": ...}` lines from stdin and exposes cancel/pause flags."""

    def __init__(self) -> None:
        self.cancelled = False
        self.paused = False
        t = threading.Thread(target=self._read, daemon=True)
        t.start()

    def _read(self) -> None:
        try:
            for line in sys.stdin:
                line = line.strip()
                if not line:
                    continue
                try:
                    msg = json.loads(line)
                except ValueError:
                    continue
                cmd = msg.get("cmd")
                if cmd == "cancel":
                    self.cancelled = True
                    self.paused = False
                elif cmd == "pause":
                    self.paused = True
                elif cmd == "resume":
                    self.paused = False
        except Exception:
            pass
