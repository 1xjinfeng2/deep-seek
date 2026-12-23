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
import os
import re
import sys
import threading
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
_TRANSLATE_SLOTS = threading.BoundedSemaphore(MAX_TRANSLATE_INFLIGHT)
_REQUEST_SLOTS = threading.BoundedSemaphore(MAX_REQUEST_SLOTS)
_REDACT_TRANSLATE = re.compile(r'(/translate\?)[^\s"\']*', re.I)

sys.path.insert(0, str(ROOT))
try:
    import translate as tr
except Exception as ex:
    print("cannot import translate.py: %s" % ex, file=sys.stderr)
    tr = None


class Handler(BaseHTTPRequestHandler):
    def _send(self, code, body, ctype="application/json; charset=utf-8"):
        data = body.encode("utf-8") if isinstance(body, str) else body
        try:
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, Accept")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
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
            if tr is None:
                print("/translate unavailable: translate module not loaded", file=sys.stderr)
                return self._send(503, json.dumps({"error": "translation temporarily unavailable"}))
            qs = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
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
