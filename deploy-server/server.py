#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""dsh-my-market optional catalog server.

Zero third-party dependencies (Python 3 standard library only).
Serves catalog.json with CORS so the DSH Web client can fetch curated
categories / featured / aggregation data. If this server is unreachable,
the client automatically falls back to the public npm/GitHub APIs — so the
plugin stays fully usable on any machine. This server is an OPTIONAL boost,
never a hard dependency.
"""
import json
import hmac
import math
import os
import re
import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
try:
    PORT = int(os.environ.get("MARKET_PORT", "8080"))
    if not (1 <= PORT <= 65535):
        raise ValueError("out of range")
except (TypeError, ValueError):
    PORT = 8080
    print("invalid MARKET_PORT, using 8080", file=sys.stderr)
# Default listen on all interfaces because this optional server is commonly
# reached over the public internet; set MARKET_HOST=127.0.0.1 to bind locally.
HOST = os.environ.get("MARKET_HOST", "0.0.0.0").strip() or "0.0.0.0"
CATALOG = ROOT / "catalog.json"
MAX_TRANSLATE_INFLIGHT = 16  # hard cap on concurrent upstream translation calls
MAX_REQUEST_SLOTS = 64       # hard cap on worker threads
TRANSLATE_RATE_WINDOW = 60.0
TRANSLATE_TOKEN = os.environ.get("MARKET_TRANSLATE_TOKEN", "").strip()
_TRANSLATE_SLOTS = threading.BoundedSemaphore(MAX_TRANSLATE_INFLIGHT)
_REQUEST_SLOTS = threading.BoundedSemaphore(MAX_REQUEST_SLOTS)
_REDACT_TRANSLATE = re.compile(r'(/translate\?)[^\s"\']*', re.I)


def _env_translate_rate():
    raw = os.environ.get("MARKET_TRANSLATE_RATE", "30").strip()
    try:
        v = int(raw)
    except ValueError:
        v = -1
    if v < 0 or v > 100000:
        print("invalid MARKET_TRANSLATE_RATE, using 30", file=sys.stderr)
        return 30
    return v


TRANSLATE_RATE = _env_translate_rate()  # /translate requests per IP per 60s; 0 = disabled


class _RateLimiter:
    """Thread-safe per-key sliding-window limiter with bounded memory."""

    _SWEEP_INTERVAL = 10.0   # sweep at least every 10s
    _SWEEP_CHECKS = 100      # ...or every 100 checks, whichever comes first
    _MAX_BUCKETS = 10000     # hard cap even if all buckets are active

    def __init__(self, limit, window=TRANSLATE_RATE_WINDOW):
        self.limit = limit
        self.window = window
        self._buckets = {}
        self._guard = threading.Lock()
        self._last_sweep = time.monotonic()
        self._checks = 0

    def check(self, key):
        """Return (allowed, retry_after_seconds)."""
        if self.limit <= 0:
            return True, 0
        now = time.monotonic()
        cutoff = now - self.window
        with self._guard:
            self._checks += 1
            # Frequent sweep drops idle IPs so the map cannot grow without bound.
            if (now - self._last_sweep >= self._SWEEP_INTERVAL
                    or self._checks >= self._SWEEP_CHECKS
                    or len(self._buckets) >= self._MAX_BUCKETS):
                self._last_sweep = now
                self._checks = 0
                for ip in list(self._buckets):
                    hits = [t for t in self._buckets[ip] if t > cutoff]
                    if hits:
                        self._buckets[ip] = hits
                    else:
                        del self._buckets[ip]
                # Under an IP flood all buckets can stay active: evict the
                # least recently seen ones to keep memory strictly bounded.
                if len(self._buckets) >= self._MAX_BUCKETS:
                    overflow = len(self._buckets) - self._MAX_BUCKETS + 1
                    oldest = sorted(self._buckets, key=lambda k: self._buckets[k][-1])
                    for k in oldest[:overflow]:
                        del self._buckets[k]
            hits = [t for t in self._buckets.get(key, ()) if t > cutoff]
            if len(hits) >= self.limit:
                self._buckets[key] = hits
                wait = max(1, min(int(self.window), math.ceil(hits[0] + self.window - now)))
                return False, wait
            hits.append(now)
            self._buckets[key] = hits
            return True, 0


_TRANSLATE_LIMITER = _RateLimiter(TRANSLATE_RATE)


def _bytes_equal(a, b):
    """Constant-time UTF-8 bytes comparison; never raises on non-ASCII input."""
    try:
        return hmac.compare_digest(str(a).encode("utf-8"), str(b).encode("utf-8"))
    except (TypeError, UnicodeEncodeError):
        return False


def _token_ok(handler, qs):
    """Constant-time check of optional MARKET_TRANSLATE_TOKEN (never logged)."""
    if not TRANSLATE_TOKEN:
        return True
    auth = handler.headers.get("Authorization", "")
    if auth[:7].lower() == "bearer ":  # RFC 6750: scheme is case-insensitive
        if _bytes_equal(auth[7:].strip(), TRANSLATE_TOKEN):
            return True
    return _bytes_equal((qs.get("token") or [""])[0], TRANSLATE_TOKEN)

sys.path.insert(0, str(ROOT))
try:
    import translate as tr
except Exception as ex:
    print("cannot import translate.py: %s" % ex, file=sys.stderr)
    tr = None


class Handler(BaseHTTPRequestHandler):
    def _send(self, code, body, ctype="application/json; charset=utf-8", extra_headers=None):
        data = body.encode("utf-8") if isinstance(body, str) else body
        try:
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, Accept, Authorization")
            self.send_header("Cache-Control", "no-cache")
            # RFC 9110: a 204 response must not carry Content-Length or content.
            if code != 204:
                self.send_header("Content-Length", str(len(data)))
            for name, value in (extra_headers or {}).items():
                self.send_header(name, value)
            self.end_headers()
            if code != 204:
                self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError, OSError):
            # Client disconnected mid-response; nothing sensitive to log.
            pass

    def do_OPTIONS(self):
        self._send(204, "")

    def do_GET(self):
        p = self.path.split("?")[0]
        if p == "/health":
            return self._send(200, json.dumps({"ok": True, "service": "dsh-my-market", "port": PORT}))
        if p in ("/catalog.json", "/catalog"):
            try:
                return self._send(200, CATALOG.read_text("utf-8"))
            except FileNotFoundError:
                return self._send(404, json.dumps({"error": "catalog not generated yet"}))
            except Exception as ex:
                # Never echo exception text (may contain paths / upstream details).
                print("catalog read failed:", ex, file=sys.stderr)
                return self._send(503, json.dumps({"error": "catalog temporarily unavailable"}))
        if p == "/translate":
            qs = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            # Apply the per-IP sliding window first so even invalid-token floods
            # are bounded. /health and /catalog.json are intentionally unlimited.
            ip = self.client_address[0] if self.client_address else "unknown"
            allowed, retry_after = _TRANSLATE_LIMITER.check(ip)
            if not allowed:
                return self._send(
                    429,
                    json.dumps({"error": "rate limit exceeded, retry later"}),
                    extra_headers={"Retry-After": str(retry_after)},
                )
            if not _token_ok(self, qs):
                return self._send(
                    401,
                    json.dumps({"error": "unauthorized"}),
                    extra_headers={"WWW-Authenticate": "Bearer"},
                )
            if tr is None:
                print("/translate unavailable: translate module not loaded", file=sys.stderr)
                return self._send(503, json.dumps({"error": "translation temporarily unavailable"}))
            text = (qs.get("q") or [""])[0]
            # Cap input length: a cache miss triggers upstream calls; bound it so
            # arbitrarily long texts cannot pile up threads / burn quota.
            if not text or len(text) > 600:
                return self._send(200, json.dumps({"q": text, "text": text}, ensure_ascii=False))
            if not _TRANSLATE_SLOTS.acquire(blocking=False):
                return self._send(503, json.dumps({"error": "translation service busy, retry later"}))
            try:
                out = tr.translate(text)
            except Exception as ex:
                print("/translate failed:", ex, file=sys.stderr)
                return self._send(503, json.dumps({"error": "translation temporarily unavailable"}))
            finally:
                _TRANSLATE_SLOTS.release()
            return self._send(200, json.dumps({"q": text, "text": out}, ensure_ascii=False))
        if p == "/":
            html = ("<h2>dsh-my-market catalog server</h2>"
                    "<p><a href='/catalog.json'>/catalog.json</a> &middot; "
                    "<a href='/health'>/health</a></p>")
            return self._send(200, html, "text/html; charset=utf-8")
        self._send(404, json.dumps({"error": "not found"}))

    def log_message(self, fmt, *args):
        # Never log translated user text (any query parameter may carry it).
        safe = [_REDACT_TRANSLATE.sub(r"\1<redacted>", str(a)) for a in args]
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % tuple(safe)))


class BoundedThreadingHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    # Python 3.8+ ThreadingMixIn._Threads reaps finished threads and skips
    # daemon threads on append, so daemon servers never accumulate Thread refs.
    # block_on_close=False is extra insurance so server_close() does not join
    # in-flight daemon requests on shutdown.
    block_on_close = False
    request_queue_size = 64

    def process_request(self, request, client_address):
        if not _REQUEST_SLOTS.acquire(blocking=False):
            try:
                request.sendall(
                    b"HTTP/1.1 503 Service Unavailable\r\n"
                    b"Content-Type: application/json; charset=utf-8\r\n"
                    b"Access-Control-Allow-Origin: *\r\n"
                    b"Cache-Control: no-cache\r\n"
                    b"Connection: close\r\n\r\n"
                    b'{"error": "server busy, retry later"}'
                )
            except OSError:
                pass
            finally:
                try:
                    request.close()
                except OSError:
                    pass
            return
        try:
            super().process_request(request, client_address)
        except Exception:
            _REQUEST_SLOTS.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            _REQUEST_SLOTS.release()


if __name__ == "__main__":
    srv = BoundedThreadingHTTPServer((HOST, PORT), Handler)
    print("dsh-my-market catalog server on %s:%d (catalog=%s)" % (HOST, PORT, CATALOG), flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()
