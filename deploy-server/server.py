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
import sys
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
CATALOG = ROOT / "catalog.json"
sys.path.insert(0, str(ROOT))
try:
    import translate as tr
except Exception:
    tr = None


class Handler(BaseHTTPRequestHandler):
    def _send(self, code, body, ctype="application/json; charset=utf-8"):
        data = body.encode("utf-8") if isinstance(body, str) else body
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Accept")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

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
                return self._send(503, json.dumps({"error": "catalog unavailable: %s" % ex}))
        if p == "/translate" and tr:
            qs = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            text = (qs.get("q") or [""])[0]
            # Cap input length: a cache miss triggers up to 16s of upstream calls;
            # bound it so arbitrary long texts cannot pile up threads / burn quota.
            out = tr.translate(text) if (text and len(text) <= 600) else text
            return self._send(200, json.dumps({"q": text, "text": out}, ensure_ascii=False))
        if p == "/":
            html = ("<h2>dsh-my-market catalog server</h2>"
                    "<p><a href='/catalog.json'>/catalog.json</a> &middot; "
                    "<a href='/health'>/health</a></p>")
            return self._send(200, html, "text/html; charset=utf-8")
        self._send(404, json.dumps({"error": "not found"}))

    def log_message(self, fmt, *args):
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))


if __name__ == "__main__":
    srv = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    print("dsh-my-market catalog server on 0.0.0.0:%d (catalog=%s)" % (PORT, CATALOG), flush=True)
    srv.serve_forever()
