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
import socket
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
CATALOG = Path(os.environ.get("MARKET_CATALOG", "").strip() or str(ROOT / "catalog.json"))
MAX_TRANSLATE_INFLIGHT = 16  # hard cap on concurrent upstream translation calls
MAX_REQUEST_SLOTS = 64       # hard cap on worker threads
MAX_MCP_BODY = 1024 * 1024   # hard cap on JSON-RPC request bodies (1 MiB)
MCP_READ_TIMEOUT = 15.0      # socket read timeout while reading a POST /mcp body (seconds)
MCP_PROTOCOL_VERSION = "2025-03-26"
MCP_SUPPORTED_VERSIONS = ("2025-03-26", "2024-11-05")
MCP_SERVER_VERSION = "1.0.0"
LLM_FULL_CHUNK_CHARS = 12000  # keep each llms-full.txt section part bounded
LLM_FULL_CHUNK_ITEMS = 40
TRANSLATE_RATE_WINDOW = 60.0
TRANSLATE_TOKEN = os.environ.get("MARKET_TRANSLATE_TOKEN", "").strip()
_TRANSLATE_SLOTS = threading.BoundedSemaphore(MAX_TRANSLATE_INFLIGHT)
_REQUEST_SLOTS = threading.BoundedSemaphore(MAX_REQUEST_SLOTS)
_REDACT_TRANSLATE = re.compile(r'(/translate\?)\S*', re.I)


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


MCP_TOOLS = [
    {
        "name": "search_plugins",
        "description": "Search dsh-my-market catalog plugins by name, description, keywords or category.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Search terms; all terms must match"},
                "limit": {"type": "integer", "minimum": 1, "maximum": 100, "default": 20,
                          "description": "Maximum number of results"},
                "category": {"type": "string",
                             "description": "Small category key/label or big group key/label (e.g. mcp, ai, workspace)"},
                "verified_only": {"type": "boolean", "default": False,
                                  "description": "Only return verified plugins"},
            },
        },
    },
    {
        "name": "get_plugin",
        "description": "Get full details for one plugin by exact name (case-insensitive).",
        "inputSchema": {
            "type": "object",
            "properties": {"name": {"type": "string", "minLength": 1, "description": "Plugin package name"}},
            "required": ["name"],
        },
    },
    {
        "name": "get_stats",
        "description": "Get catalog stats: featured count, category count, group count and per-group item counts, updatedAt, verified and stale counts.",
        "inputSchema": {"type": "object", "properties": {}},
    },
]


class _McpError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


def _load_catalog():
    """Parse catalog.json on demand; raises FileNotFoundError / ValueError."""
    obj = json.loads(CATALOG.read_text("utf-8"))
    if not isinstance(obj, dict):
        raise ValueError("catalog root is not an object")
    return obj


def _safe_weekly(item):
    try:
        n = int(item.get("weekly") or 0)
        return n if n >= 0 else 0
    except (TypeError, ValueError):
        return 0


def _catalog_items(catalog):
    """Yield (item, category_meta) for featured and every category item."""
    featured = catalog.get("featured")
    if isinstance(featured, list):
        for x in featured:
            if isinstance(x, dict) and x.get("name"):
                yield x, None
    cats = catalog.get("categories")
    if isinstance(cats, list):
        for c in cats:
            if not isinstance(c, dict):
                continue
            items = c.get("items")
            if not isinstance(items, list):
                continue
            for x in items:
                if isinstance(x, dict) and x.get("name"):
                    yield x, c


def _empty_value(v):
    """Explicit emptiness check; never treats 0 as equal to False or None."""
    if v is None or v is False:
        return True
    if isinstance(v, str):
        return v == ""
    if isinstance(v, (list, tuple, dict, set)):
        return len(v) == 0
    return False


def _group_label_map(catalog):
    """Map small-category keys to their big-group labels (key / zh / en)."""
    mapping = {}
    groups = catalog.get("groups") if isinstance(catalog.get("groups"), list) else []
    for g in groups:
        if not isinstance(g, dict) or not g.get("key"):
            continue
        labels = [str(g.get(k) or "").strip().lower() for k in ("key", "zh", "en")]
        labels = [lbl for lbl in labels if lbl]
        for sk in (g.get("subcategories") or []):
            if not isinstance(sk, str) or not sk.strip():
                continue
            bucket = mapping.setdefault(sk.strip().lower(), [])
            for lbl in labels:
                if lbl not in bucket:
                    bucket.append(lbl)
    return mapping


def _catalog_index(catalog):
    """Deduplicate catalog entries by name, merging category labels and verified.

    `_labels` carries small-category key/zh/en plus big-group key/zh/en through
    the groups[].subcategories -> group mapping, so MCP search_plugins accepts
    both small categories (e.g. "mcp") and big groups (e.g. "ai").
    """
    index = {}
    group_by_sub = _group_label_map(catalog)
    for item, cat in _catalog_items(catalog):
        key = str(item["name"]).strip().lower()
        if not key:
            continue
        entry = index.get(key)
        if entry is None:
            entry = dict(item)
            entry["verified"] = bool(item.get("verified"))
            entry["categories"] = []
            entry["_labels"] = []
            index[key] = entry
        else:
            for k, v in item.items():
                if _empty_value(entry.get(k)) and not _empty_value(v):
                    entry[k] = v
            entry["verified"] = entry["verified"] or bool(item.get("verified"))
        labels = []
        if cat:
            labels = [str(cat.get(k) or "").strip().lower() for k in ("key", "zh", "en")]
            ck = cat.get("key")
            if ck and ck not in entry["categories"]:
                entry["categories"].append(ck)
            for lbl in list(labels):
                for gl in group_by_sub.get(lbl, ()):
                    labels.append(gl)
        display = (cat.get("zh") or cat.get("en") or cat.get("key")) if cat else (item.get("category") or "")
        if display:
            dl = str(display).strip().lower()
            if dl:
                labels.append(dl)
                if not entry.get("category"):
                    entry["category"] = display
                if cat is None and dl not in entry["categories"]:
                    # Featured items carry their category in `category`; mirror
                    # it into `categories` for consistency with category items.
                    entry["categories"].append(dl)
                for gl in group_by_sub.get(dl, ()):
                    labels.append(gl)
        for lbl in labels:
            if lbl and lbl not in entry["_labels"]:
                entry["_labels"].append(lbl)
    # Attach group labels to items listed directly in groups[].items as well,
    # covering catalogs where a small category is missing or renamed.
    groups = catalog.get("groups") if isinstance(catalog.get("groups"), list) else []
    for g in groups:
        if not isinstance(g, dict) or not g.get("key"):
            continue
        glabels = [str(g.get(k) or "").strip().lower() for k in ("key", "zh", "en")]
        for x in (g.get("items") or []):
            if not isinstance(x, dict) or not x.get("name"):
                continue
            entry = index.get(str(x["name"]).strip().lower())
            if entry is None:
                continue
            for lbl in glabels:
                if lbl and lbl not in entry["_labels"]:
                    entry["_labels"].append(lbl)
    return index


def _public_item(entry):
    return {k: v for k, v in entry.items() if not k.startswith("_")}


def _tool_int(args, name, default, lo, hi):
    v = args.get(name, default)
    if isinstance(v, bool) or not isinstance(v, int):
        raise _McpError(-32602, "%s must be an integer" % name)
    if not (lo <= v <= hi):
        raise _McpError(-32602, "%s must be between %d and %d" % (name, lo, hi))
    return v


def _tool_bool(args, name, default):
    v = args.get(name, default)
    if not isinstance(v, bool):
        raise _McpError(-32602, "%s must be a boolean" % name)
    return v


def _tool_search(catalog, args):
    query = args.get("query", "")
    if not isinstance(query, str):
        raise _McpError(-32602, "query must be a string")
    limit = _tool_int(args, "limit", 20, 1, 100)
    category = args.get("category")
    if category is not None and not isinstance(category, str):
        raise _McpError(-32602, "category must be a string")
    verified_only = _tool_bool(args, "verified_only", False)
    terms = [t for t in query.lower().split() if t]
    cat_filter = category.strip().lower() if category else ""
    matches = []
    for entry in _catalog_index(catalog).values():
        if cat_filter and cat_filter not in entry["_labels"]:
            continue
        if verified_only and not entry["verified"]:
            continue
        haystack = " ".join([
            str(entry.get("name") or ""),
            str(entry.get("description") or ""),
            str(entry.get("category") or ""),
            " ".join(entry["_labels"]),
            " ".join(str(k) for k in (entry.get("keywords") or []) if isinstance(k, str)),
        ]).lower()
        if terms and not all(t in haystack for t in terms):
            continue
        matches.append(entry)
    matches.sort(key=lambda x: (-_safe_weekly(x), str(x.get("name") or "").lower()))
    return {
        "query": query,
        "total": len(matches),
        "count": min(limit, len(matches)),
        "plugins": [_public_item(x) for x in matches[:limit]],
    }


def _tool_get_plugin(catalog, args):
    name = args.get("name")
    if not isinstance(name, str) or not name.strip():
        raise _McpError(-32602, "name must be a non-empty string")
    entry = _catalog_index(catalog).get(name.strip().lower())
    if entry is None:
        raise _McpError(-32602, "plugin not found: %s" % name)
    return _public_item(entry)


def _tool_get_stats(catalog):
    idx = _catalog_index(catalog)
    cats = catalog.get("categories") if isinstance(catalog.get("categories"), list) else []
    groups = catalog.get("groups") if isinstance(catalog.get("groups"), list) else []
    stale_sections = sum(1 for c in cats if isinstance(c, dict) and c.get("stale"))
    if catalog.get("stale") and not stale_sections:
        stale_sections = 1
    featured = [x for x in (catalog.get("featured") or []) if isinstance(x, dict) and x.get("name")]
    return {
        "featured": len(featured),
        "categories": len(cats),
        "groups": len(groups),
        "groupItems": {str(g.get("key")): len(g.get("items") or [])
                       for g in groups if isinstance(g, dict) and g.get("key")},
        "updatedAt": catalog.get("updatedAt", ""),
        "pushed_at": catalog.get("pushed_at", ""),
        "verified": sum(1 for e in idx.values() if e["verified"]),
        "stale": stale_sections,
        "staleItems": sum(1 for e in idx.values() if e.get("stale")),
        "catalogStale": bool(catalog.get("stale")),
        "sources": catalog.get("sources", {}),
    }


def _rpc_result(rid, result):
    return {"jsonrpc": "2.0", "id": rid, "result": result}


def _rpc_error(rid, code, message, data=None):
    err = {"code": code, "message": message}
    if data is not None:
        err["data"] = data
    return {"jsonrpc": "2.0", "id": rid, "error": err}


def _valid_rpc_id(v):
    """JSON-RPC 2.0 id must be a String, Number (finite, not bool), or NULL."""
    if v is None or isinstance(v, str):
        return True
    if isinstance(v, bool):
        return False
    if isinstance(v, int):
        return True  # JSON ints are arbitrarily large; math.isfinite overflows on >1e308
    if isinstance(v, float):
        return math.isfinite(v)
    return False


def _handle_mcp(msg):
    """Handle one JSON-RPC 2.0 message; return (http_status, body_or_None)."""
    if isinstance(msg, list):
        return 200, _rpc_error(None, -32600, "JSON-RPC batch requests are not supported; send a single request object")
    if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0" or not isinstance(msg.get("method"), str):
        return 200, _rpc_error(None, -32600, "Invalid Request")
    rid = msg.get("id")
    if "id" in msg and not _valid_rpc_id(rid):
        return 200, _rpc_error(None, -32600, "Invalid Request: id must be a string, number or null")
    method = msg["method"]
    params = msg.get("params")
    if params is not None and not isinstance(params, dict):
        return 200, _rpc_error(rid, -32602, "Invalid params")
    if "id" not in msg:
        # MCP 2025-03-26 Streamable HTTP: pure notifications MUST get 202 Accepted, no body.
        return 202, ""
    if method == "initialize":
        req_ver = (params or {}).get("protocolVersion")
        ver = req_ver if req_ver in MCP_SUPPORTED_VERSIONS else MCP_PROTOCOL_VERSION
        return 200, _rpc_result(rid, {
            "protocolVersion": ver,
            "capabilities": {"tools": {"listChanged": False}},
            "serverInfo": {"name": "dsh-my-market", "version": MCP_SERVER_VERSION},
        })
    if method == "ping":
        return 200, _rpc_result(rid, {})
    if method == "tools/list":
        return 200, _rpc_result(rid, {"tools": MCP_TOOLS})
    if method == "tools/call":
        p = params or {}
        tool_name = p.get("name")
        if not isinstance(tool_name, str):
            return 200, _rpc_error(rid, -32602, "Invalid params: name must be a string")
        if tool_name not in ("search_plugins", "get_plugin", "get_stats"):
            return 200, _rpc_error(rid, -32602, "unknown tool: %s" % tool_name)
        arguments = p.get("arguments", {})
        if arguments is None:
            arguments = {}
        if not isinstance(arguments, dict):
            return 200, _rpc_error(rid, -32602, "Invalid params: arguments must be an object")
        try:
            catalog = _load_catalog()
        except FileNotFoundError:
            return 200, _rpc_error(rid, -32603, "catalog not generated yet")
        except Exception as ex:
            print("catalog read failed:", ex, file=sys.stderr)
            return 200, _rpc_error(rid, -32603, "catalog temporarily unavailable")
        try:
            if tool_name == "search_plugins":
                data = _tool_search(catalog, arguments)
            elif tool_name == "get_plugin":
                data = _tool_get_plugin(catalog, arguments)
            else:
                data = _tool_get_stats(catalog)
        except _McpError as ex:
            return 200, _rpc_error(rid, ex.code, ex.message)
        except Exception as ex:
            print("mcp tool %s failed:" % tool_name, ex, file=sys.stderr)
            return 200, _rpc_error(rid, -32603, "internal error")
        text = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
        return 200, _rpc_result(rid, {"content": [{"type": "text", "text": text}], "isError": False})
    return 200, _rpc_error(rid, -32601, "Method not found: %s" % method)


def _one_line(text, limit=160):
    s = " ".join(str(text or "").split())
    return s if len(s) <= limit else s[:limit - 1].rstrip() + "…"


def _chunk_lines(lines, max_chars, max_items):
    """Split lines into chunks; accumulate the new size before appending."""
    chunks = []
    cur, size = [], 0
    for line in lines:
        n = len(line) + 1
        new_size = size + n
        if cur and (len(cur) >= max_items or new_size > max_chars):
            chunks.append(cur)
            cur, size = [], 0
            new_size = n
        if new_size > max_chars:
            # A single oversized line must not push a chunk past the threshold.
            line = line[:max(0, max_chars - 1)].rstrip()
            new_size = len(line) + 1
        cur.append(line)
        size = new_size
    if cur:
        chunks.append(cur)
    return chunks


def _llms_short(catalog):
    idx = _catalog_index(catalog)
    cats = [c for c in (catalog.get("categories") or []) if isinstance(c, dict)]
    groups = [g for g in (catalog.get("groups") or []) if isinstance(g, dict)]
    lines = [
        "# dsh-my-market catalog",
        "",
        "> Updated: %s | %d plugins | %d categories | %d groups" % (
            catalog.get("updatedAt") or "unknown", len(idx), len(cats), len(groups)),
        "> JSON: /catalog.json | Full: /llms-full.txt | MCP: POST /mcp | OpenAPI: /openapi.json",
        "",
    ]
    if groups:
        lines.extend(["## Groups", ""])
        for g in groups:
            label = g.get("zh") or g.get("en") or g.get("key") or "Group"
            lines.append("- `%s` (%s): %d plugins" %
                         (g.get("key") or "", label, len(g.get("items") or [])))
        lines.append("")
    lines.extend(["## Plugins", ""])
    for e in sorted(idx.values(), key=lambda x: (-_safe_weekly(x), str(x.get("name") or "").lower())):
        desc = _one_line(e.get("description")) or "(no description)"
        cat = e.get("category") or ""
        lines.append("- `%s`: %s%s" % (e["name"], desc, (" (%s)" % cat) if cat else ""))
    return "\n".join(lines) + "\n"


def _llms_full(catalog):
    stats = _tool_get_stats(catalog)
    groups = [g for g in (catalog.get("groups") or []) if isinstance(g, dict) and g.get("key")]
    lines = [
        "# dsh-my-market full catalog",
        "",
        "> Updated: %s | Featured: %d | Categories: %d | Groups: %d | Verified: %d | Stale: %d" % (
            stats["updatedAt"] or "unknown", stats["featured"], stats["categories"],
            stats["groups"], stats["verified"], stats["stale"]),
        "> JSON: /catalog.json | Short: /llms.txt | MCP: POST /mcp | OpenAPI: /openapi.json",
        "",
    ]
    if groups:
        lines.append("## Groups")
        lines.append("")
        for g in groups:
            label = g.get("zh") or g.get("en") or "-"
            subs = ", ".join(str(s) for s in (g.get("subcategories") or []) if isinstance(s, str))
            lines.append("- `%s` | %s | subcategories=%s | items=%d" %
                         (g.get("key"), label, subs or "-", len(g.get("items") or [])))
        lines.append("")
    sections = []
    featured = [x for x in (catalog.get("featured") or []) if isinstance(x, dict) and x.get("name")]
    if featured:
        sections.append(("Featured", featured))
    for c in (catalog.get("categories") or []):
        if not isinstance(c, dict):
            continue
        title = "%s (%s)" % (c.get("zh") or c.get("en") or "Category", c.get("key") or "")
        items = [x for x in (c.get("items") or []) if isinstance(x, dict) and x.get("name")]
        sections.append((title, items))
    seen = set()
    for title, items in sections:
        item_lines = []
        for x in items:
            key = str(x.get("name") or "").strip().lower()
            if not key or key in seen:
                continue
            seen.add(key)
            kws = ", ".join(str(k) for k in (x.get("keywords") or []) if isinstance(k, str)) or "-"
            line = (
                "- `%s` | weekly=%d | updated=%s | verified=%s | category=%s | keywords=%s | %s | %s"
                % (x.get("name"), _safe_weekly(x), x.get("updated") or "-",
                   "true" if bool(x.get("verified")) else "false",
                   x.get("category") or "-", kws,
                   _one_line(x.get("description"), 300) or "(no description)",
                   x.get("npmUrl") or "-")
            )
            item_lines.append(line)
        chunks = _chunk_lines(item_lines, LLM_FULL_CHUNK_CHARS, LLM_FULL_CHUNK_ITEMS)
        lines.append("## %s" % title)
        lines.append("")
        if len(chunks) > 1:
            for i, chunk in enumerate(chunks, 1):
                lines.append("### Part %d/%d" % (i, len(chunks)))
                lines.append("")
                lines.extend(chunk)
                lines.append("")
        else:
            lines.extend(chunks[0] if chunks else [])
            lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def _openapi_doc(catalog=None):
    error = {"type": "object", "properties": {"error": {"type": "string"}}}
    doc = {
        "openapi": "3.0.3",
        "info": {
            "title": "dsh-my-market catalog server",
            "version": MCP_SERVER_VERSION,
            "description": "Optional zero-dependency catalog server for dsh-my-market. "
                           "Serves catalog.json, Agent-friendly text catalogs and a streamable-HTTP MCP endpoint. "
                           "Verified flags come from verified.json merged by refresh.py.",
        },
        "paths": {
            "/health": {"get": {"summary": "Health check", "responses": {
                "200": {"description": "Service is up",
                        "content": {"application/json": {"schema": {"type": "object"}}}}}}},
            "/catalog.json": {"get": {"summary": "Full catalog JSON", "responses": {
                "200": {"description": "Catalog",
                        "content": {"application/json": {"schema": {"$ref": "#/components/schemas/Catalog"}}}},
                "404": {"description": "Catalog not generated yet",
                        "content": {"application/json": {"schema": error}}},
                "503": {"description": "Catalog temporarily unavailable",
                        "content": {"application/json": {"schema": error}}}}}},
            "/translate": {"get": {
                "summary": "Translate a short English description (rate-limited)",
                "parameters": [
                    {"name": "q", "in": "query", "required": True, "schema": {"type": "string", "maxLength": 600}},
                    {"name": "token", "in": "query", "required": False,
                     "description": "Optional MARKET_TRANSLATE_TOKEN alternative", "schema": {"type": "string"}},
                    {"name": "Authorization", "in": "header", "required": False,
                     "description": "Bearer <MARKET_TRANSLATE_TOKEN>", "schema": {"type": "string"}},
                ],
                "responses": {
                    "200": {"description": "Translation result",
                            "content": {"application/json": {"schema": {"type": "object",
                                                                         "properties": {"q": {"type": "string"},
                                                                                        "text": {"type": "string"}}}}}},
                    "401": {"description": "Unauthorized"},
                    "429": {"description": "Rate limit exceeded (Retry-After)"},
                    "503": {"description": "Translation temporarily unavailable"},
                }}},
            "/mcp": {
                "get": {"summary": "Method not allowed", "responses": {
                    "405": {"description": "Use POST /mcp; Allow: POST, OPTIONS",
                            "content": {"application/json": {"schema": error}}}}},
                "post": {
                "summary": "Streamable-HTTP MCP endpoint (JSON-RPC 2.0, protocol 2025-03-26)",
                "description": "Supports initialize, notifications/initialized, ping, tools/list and tools/call. "
                               "Tools: search_plugins(query, limit, category, verified_only), get_plugin(name), get_stats(). "
                               "JSON-RPC batch requests are NOT supported (return -32600 with explanation). "
                               "Pure notifications return HTTP 202 Accepted with no body. "
                               "CORS allows Content-Type, Accept, Authorization, MCP-Protocol-Version, Mcp-Session-Id, Last-Event-ID. "
                               "Reading the request body has a 15s socket timeout (408 on timeout).",
                "requestBody": {"required": True, "content": {
                    "application/json": {"schema": {"$ref": "#/components/schemas/JsonRpcRequest"}}}},
                "responses": {
                    "200": {"description": "JSON-RPC response (or JSON-RPC error object)",
                            "content": {"application/json": {"schema": {"$ref": "#/components/schemas/JsonRpcResponse"}}}},
                    "202": {"description": "Notification accepted (HTTP 202 Accepted, no body)"},
                    "400": {"description": "Invalid request framing (e.g. missing/empty JSON body)"},
                    "408": {"description": "Request body read timeout (15s)"},
                    "405": {"description": "Method not allowed (GET); Allow: POST, OPTIONS"},
                    "413": {"description": "Request body exceeds 1 MiB"},
                }}},
            "/llms.txt": {"get": {"summary": "Concise catalog in Markdown for Agent readers", "responses": {
                "200": {"description": "Markdown text",
                        "content": {"text/plain": {"schema": {"type": "string"}}}}}}},
            "/llms-full.txt": {"get": {"summary": "Full catalog in chunked Markdown with weekly/updated/verified", "responses": {
                "200": {"description": "Markdown text",
                        "content": {"text/plain": {"schema": {"type": "string"}}}}}}},
            "/openapi.json": {"get": {"summary": "This OpenAPI 3.0 document", "responses": {
                "200": {"description": "OpenAPI document",
                        "content": {"application/json": {"schema": {"type": "object"}}}}}}},
        },
        "components": {"schemas": {
            "Plugin": {"type": "object", "properties": {
                "name": {"type": "string"}, "version": {"type": "string"},
                "description": {"type": "string"}, "weekly": {"type": "integer"},
                "npmUrl": {"type": "string"}, "category": {"type": "string"},
                "avatar": {"type": "string"}, "updated": {"type": "string"},
                "keywords": {"type": "array", "items": {"type": "string"}},
                "categories": {"type": "array", "items": {"type": "string"},
                               "description": "Category keys this plugin appears in"},
                "verified": {"type": "boolean"}, "curated": {"type": "boolean"},
                "rating": {"type": "number"}, "stale": {"type": "boolean"}}},
            "Category": {"type": "object", "properties": {
                "key": {"type": "string"}, "zh": {"type": "string"}, "en": {"type": "string"},
                "q": {"type": "string"}, "stale": {"type": "boolean"},
                "items": {"type": "array", "items": {"$ref": "#/components/schemas/Plugin"}}}},
            "Group": {"type": "object", "properties": {
                "key": {"type": "string"}, "zh": {"type": "string"}, "en": {"type": "string"},
                "q": {"type": "string"},
                "subcategories": {"type": "array", "items": {"type": "string"}},
                "items": {"type": "array", "items": {"$ref": "#/components/schemas/Plugin"}}}},
            "Catalog": {"type": "object", "properties": {
                "v": {"type": "integer"}, "updatedAt": {"type": "string"},
                "pushed_at": {"type": "string"}, "stale": {"type": "boolean"},
                "sources": {"type": "object"},
                "featured": {"type": "array", "items": {"$ref": "#/components/schemas/Plugin"}},
                "categories": {"type": "array", "items": {"$ref": "#/components/schemas/Category"}},
                "groups": {"type": "array", "items": {"$ref": "#/components/schemas/Group"}}}},
            "JsonRpcRequest": {"type": "object", "properties": {
                "jsonrpc": {"type": "string", "enum": ["2.0"]},
                "id": {"description": "Omit for notifications; otherwise string, finite number or null"},
                "method": {"type": "string", "enum": ["initialize", "notifications/initialized",
                                                      "ping", "tools/list", "tools/call"]},
                "params": {"type": "object"}}, "required": ["jsonrpc", "method"]},
            "JsonRpcResponse": {"type": "object", "properties": {
                "jsonrpc": {"type": "string", "enum": ["2.0"]}, "id": {},
                "result": {"type": "object"},
                "error": {"type": "object", "properties": {
                    "code": {"type": "integer"}, "message": {"type": "string"}}}}},
        }},
    }
    if catalog is not None:
        doc["x-catalog"] = _tool_get_stats(catalog)
    return doc


class Handler(BaseHTTPRequestHandler):
    def _send(self, code, body, ctype="application/json; charset=utf-8", extra_headers=None):
        if not isinstance(body, (str, bytes)):
            body = json.dumps(body, ensure_ascii=False)
        data = body.encode("utf-8") if isinstance(body, str) else body
        try:
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers",
                             "Content-Type, Accept, Authorization, "
                             "MCP-Protocol-Version, Mcp-Session-Id, Last-Event-ID")
            self.send_header("Cache-Control", "no-cache")
            # RFC 9110: a 204 response must not carry Content-Length or content.
            if code != 204:
                self.send_header("Content-Length", str(len(data)))
            for name, value in (extra_headers or {}).items():
                self.send_header(name, value)
            self.end_headers()
            if code != 204 and data:
                self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError, OSError):
            # Client disconnected mid-response; nothing sensitive to log.
            pass

    def do_OPTIONS(self):
        self._send(204, "")

    def _with_catalog(self, fn):
        try:
            catalog = _load_catalog()
        except FileNotFoundError:
            return self._send(404, json.dumps({"error": "catalog not generated yet"}))
        except Exception as ex:
            # Never echo exception text (may contain paths / upstream details).
            print("catalog read failed:", ex, file=sys.stderr)
            return self._send(503, json.dumps({"error": "catalog temporarily unavailable"}))
        try:
            return fn(catalog)
        except Exception as ex:
            print("catalog render failed:", ex, file=sys.stderr)
            return self._send(503, json.dumps({"error": "catalog temporarily unavailable"}))

    def do_GET(self):
        p = self.path.split("?")[0]
        if p == "/mcp":
            # MCP Streamable HTTP is POST-only; do not masquerade as a missing route.
            return self._send(405, json.dumps({"error": "method not allowed; use POST /mcp"}),
                              extra_headers={"Allow": "POST, OPTIONS"})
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
        if p == "/llms.txt":
            return self._with_catalog(lambda c: self._send(
                200, _llms_short(c), "text/plain; charset=utf-8"))
        if p == "/llms-full.txt":
            return self._with_catalog(lambda c: self._send(
                200, _llms_full(c), "text/plain; charset=utf-8"))
        if p == "/openapi.json":
            try:
                catalog = _load_catalog()
            except Exception:
                catalog = None
            return self._send(200, json.dumps(_openapi_doc(catalog), ensure_ascii=False, indent=2))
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
                    "<a href='/health'>/health</a> &middot; "
                    "<a href='/llms.txt'>/llms.txt</a> &middot; "
                    "<a href='/llms-full.txt'>/llms-full.txt</a> &middot; "
                    "<a href='/openapi.json'>/openapi.json</a> &middot; "
                    "<code>POST /mcp</code></p>")
            return self._send(200, html, "text/html; charset=utf-8")
        self._send(404, json.dumps({"error": "not found"}))

    def setup(self):
        super().setup()
        # Bound the time a slow client can hold a worker thread/slot while sending
        # headers or a POST body; on timeout do_POST returns 408 and the bounded
        # server's process_request_thread finally releases _REQUEST_SLOTS.
        self.connection.settimeout(MCP_READ_TIMEOUT)

    def do_POST(self):
        p = self.path.split("?")[0]
        if p != "/mcp":
            return self._send(404, json.dumps({"error": "not found"}))
        raw_len = self.headers.get("Content-Length")
        try:
            length = int(raw_len)
        except (TypeError, ValueError):
            return self._send(400, json.dumps(_rpc_error(None, -32600, "Invalid Content-Length")))
        if length <= 0 or length > MAX_MCP_BODY:
            return self._send(
                413 if length > MAX_MCP_BODY else 400,
                json.dumps(_rpc_error(None, -32600, "Invalid or oversized request body")))
        try:
            raw = self.rfile.read(length)
        except socket.timeout:
            self.close_connection = True
            return self._send(408, json.dumps(_rpc_error(None, -32600, "Request body read timeout")))
        except (OSError, ValueError):
            return self._send(400, json.dumps(_rpc_error(None, -32600, "Failed to read request body")))
        if len(raw) != length:
            return self._send(400, json.dumps(_rpc_error(None, -32600, "Truncated request body")))
        try:
            msg = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            return self._send(200, json.dumps(_rpc_error(None, -32700, "Parse error")))
        code, body = _handle_mcp(msg)
        return self._send(code, body if isinstance(body, str) else json.dumps(body, ensure_ascii=False))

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
                    b"Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n"
                    b"Access-Control-Allow-Headers: Content-Type, Accept, Authorization, MCP-Protocol-Version, Mcp-Session-Id, Last-Event-ID\r\n"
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
