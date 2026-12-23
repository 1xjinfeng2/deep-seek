#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Refresh catalog.json from public sources. No third-party deps.

Fetches the DSH plugin set from npm, ranks by weekly downloads, and writes
a catalog consumed by the DSH client. Runs on a cron timer. The client keeps
its own hardcoded fallback, so a failed refresh never breaks the plugin.

Resilience:
  * A failing section falls back to the corresponding section of the previous
    catalog.json (marked stale) instead of poisoning the whole file.
  * A single round is bounded by REFRESH_TIMEOUT (default 180s).
  * Mirrors are configurable via NPM_SEARCH_MIRRORS (comma-separated URLs).
"""
import json
import os
import random
import re
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent
CATALOG = ROOT / "catalog.json"
# Fallback mirrors: override with NPM_SEARCH_MIRRORS="url1,url2" (no code edit).
DEFAULT_MIRRORS = [
    "https://registry.npmjs.org/-/v1/search",
    "https://registry.npmmirror.com/-/v1/search",
]
UA = {"Accept": "application/json", "User-Agent": "dsh-my-market-catalog/1.0"}

CATEGORIES = [
    {"key": "context", "zh": "上下文与记忆", "en": "Context & memory", "q": "context memory"},
    {"key": "productivity", "zh": "效率工具", "en": "Productivity", "q": "session todo task"},
    {"key": "mcp", "zh": "MCP 与连接", "en": "MCP & connectors", "q": "mcp server connector"},
    {"key": "ui", "zh": "界面与体验", "en": "UI & experience", "q": "sidebar panel ui"},
    {"key": "skill", "zh": "技能管理", "en": "Skill management", "q": "skill manager"},
    {"key": "model", "zh": "模型与 token", "en": "Models & tokens", "q": "model token"},
    {"key": "git", "zh": "Git 与工作区", "en": "Git & workspace", "q": "git worktree"},
    {"key": "browser", "zh": "浏览器自动化", "en": "Browser automation", "q": "browser playwright"},
    {"key": "chart", "zh": "图表与可视化", "en": "Charts", "q": "chart visualize"},
    {"key": "session", "zh": "会话管理", "en": "Session management", "q": "session export"},
]

FETCH_TIMEOUT = 10    # per-request timeout (seconds)
FETCH_RETRIES = 1     # bounded retries per mirror
QUERY_GAP = 0.6       # minimum spacing between npm queries, plus jitter
_OWNER_RE = re.compile(r"github\.com[:/]([A-Za-z0-9_.-]+)(?:/|$)", re.I)
_LAST_QUERY_AT = 0.0


def _mirrors():
    raw = os.environ.get("NPM_SEARCH_MIRRORS", "").strip()
    if raw:
        urls = [u.strip().rstrip("/") for u in raw.split(",") if u.strip()]
        if urls:
            return urls
    return DEFAULT_MIRRORS


def _round_timeout():
    try:
        v = float(os.environ.get("REFRESH_TIMEOUT", "180"))
        return v if 10 <= v <= 900 else 180.0
    except (TypeError, ValueError):
        return 180.0


def _remaining(deadline):
    return deadline - time.monotonic()


def _sleep(seconds, deadline):
    """Sleep at most `seconds`, never past the overall round deadline."""
    left = _remaining(deadline)
    if left <= 0:
        raise TimeoutError("refresh round deadline exceeded")
    time.sleep(min(seconds, left))
    if _remaining(deadline) <= 0:
        raise TimeoutError("refresh round deadline exceeded")


def _rate_limit(deadline):
    """Uniform spacing between every query (including the first category)."""
    global _LAST_QUERY_AT
    if _LAST_QUERY_AT:
        gap = QUERY_GAP + random.uniform(0, 0.4)
        wait = gap - (time.monotonic() - _LAST_QUERY_AT)
        if wait > 0:
            _sleep(wait, deadline)
    _LAST_QUERY_AT = time.monotonic()


def _retry_after(ex):
    """Parse Retry-After (seconds or HTTP-date) into seconds, bounded."""
    try:
        h = ex.headers.get("Retry-After", "") if isinstance(ex, urllib.error.HTTPError) else ""
        try:
            return min(4.0, max(0.0, float(h)))
        except (TypeError, ValueError):
            pass
        from email.utils import parsedate_to_datetime
        dt = parsedate_to_datetime(h)
        if dt:
            from datetime import datetime as _dt, timezone as _tz
            now = _dt.now(_tz.utc)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=_tz.utc)
            return min(4.0, max(0.0, (dt - now).total_seconds()))
    except Exception:
        pass
    return 0.0


def fetch(text, size, retries=FETCH_RETRIES, deadline=None):
    """Fetch from primary registry, falling back to mirrors on failure.

    Validates the npm response envelope so one malformed payload cannot poison
    the entire catalog.
    """
    if deadline is None:
        deadline = time.monotonic() + _round_timeout()
    _rate_limit(deadline)
    qs = urllib.parse.urlencode({"text": text, "size": size})
    last = None
    for base in _mirrors():
        req = urllib.request.Request(base + "?" + qs, headers=UA)
        for attempt in range(retries + 1):
            if _remaining(deadline) <= 0:
                raise TimeoutError("refresh round deadline exceeded")
            timeout = min(FETCH_TIMEOUT, max(1.0, _remaining(deadline)))
            try:
                with urllib.request.urlopen(req, timeout=timeout) as r:
                    data = json.loads(r.read().decode("utf-8"))
                if not isinstance(data, dict):
                    raise ValueError("npm search response is not an object")
                objects = data.get("objects")
                if not isinstance(objects, list):
                    raise ValueError("npm search objects is not a list")
                return objects
            except urllib.error.HTTPError as ex:
                last = ex
                # Only 429 / 5xx are worth retrying; 4xx like 400/404 won't improve.
                retryable = ex.code == 429 or ex.code >= 500
                if retryable and attempt < retries:
                    wait = _retry_after(ex) or (2 ** (attempt + 1))
                    wait += random.uniform(0, 0.4)
                    print("fetch retry %d/%d for %r: HTTP %d (wait %.1fs)" % (attempt + 1, retries, text, ex.code, wait), file=sys.stderr)
                    _sleep(wait, deadline)
                else:
                    break  # try next mirror
            except Exception as ex:
                last = ex
                if attempt < retries:
                    wait = min(4.0, 2 ** (attempt + 1)) + random.uniform(0, 0.4)
                    print("fetch retry %d/%d for %r: %s (wait %.1fs)" % (attempt + 1, retries, text, ex, wait), file=sys.stderr)
                    _sleep(wait, deadline)
        print("mirror %s exhausted for %r, trying next" % (base, text), file=sys.stderr)
    raise last


def _safe_int(v):
    try:
        n = int(v)
        return n if n >= 0 else 0
    except (TypeError, ValueError):
        return 0


def _safe_str(v):
    return v if isinstance(v, str) else ""


def pack(o, category=""):
    if not isinstance(o, dict):
        return None
    p = o.get("package")
    if not isinstance(p, dict):
        p = {}
    links = p.get("links")
    if not isinstance(links, dict):
        links = {}
    # npm search puts the repo URL in package.links.repository, not package.repository.
    repo = links.get("repository") or p.get("repository", "")
    if isinstance(repo, dict):
        repo = repo.get("url", "")
    m = _OWNER_RE.search(str(repo))
    avatar = ("https://github.com/%s.png?size=80" % m.group(1)) if m else ""
    name = _safe_str(p.get("name"))
    npm_url = _safe_str(links.get("npm")) or ("https://www.npmjs.com/package/" + name)
    dl = o.get("downloads")
    weekly = dl.get("weekly", 0) if isinstance(dl, dict) else 0
    kws = p.get("keywords")
    return {
        "name": name,
        "version": _safe_str(p.get("version")),
        "description": _safe_str(p.get("description"))[:300],
        "weekly": _safe_int(weekly),
        "npmUrl": npm_url,
        "category": category,
        "avatar": avatar,
        "updated": _safe_str(p.get("date")),
        "keywords": [k for k in kws if isinstance(k, str)][:12] if isinstance(kws, list) else [],
    }


def _load_baseline():
    """Read the previous catalog.json as the fallback baseline."""
    try:
        obj = json.loads(CATALOG.read_text("utf-8"))
        return obj if isinstance(obj, dict) else {}
    except Exception as ex:
        print("no usable baseline catalog:", ex, file=sys.stderr)
        return {}


def _atomically_write(catalog):
    fd, tmpname = tempfile.mkstemp(prefix="catalog-", suffix=".tmp", dir=str(ROOT))
    try:
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                fd = -1  # fd ownership transferred to the file object
                json.dump(catalog, f, ensure_ascii=False, separators=(",", ":"))
                f.flush()
                os.fsync(f.fileno())
        except Exception:
            if fd >= 0:
                os.close(fd)
            raise
        os.chmod(tmpname, 0o644)  # readable by a service running as another user
        Path(tmpname).replace(CATALOG)
    finally:
        if os.path.exists(tmpname):
            os.unlink(tmpname)


def main():
    deadline = time.monotonic() + _round_timeout()
    baseline = _load_baseline()
    old_updated = _safe_str(baseline.get("updatedAt"))
    old_featured = [x for x in baseline.get("featured", [])
                    if isinstance(x, dict) and x.get("name")] if isinstance(baseline.get("featured"), list) else []
    old_cats = {}
    if isinstance(baseline.get("categories"), list):
        for c in baseline["categories"]:
            if isinstance(c, dict) and isinstance(c.get("key"), str):
                old_cats[c["key"]] = c

    catalog = {
        "v": 1,
        "updatedAt": old_updated or datetime.now(timezone.utc).isoformat(),
        "featured": [],
        "categories": [],
        "stale": False,
        "sources": {"npm": False, "github": False, "gitee": False},
    }
    refreshed_sections = 0
    stale_sections = 0
    npm_ok = False

    try:
        objs = fetch("keywords:dsh-plugin", 250, deadline=deadline)
        items = [pack(o) for o in objs]
        items = [x for x in items if x and x["name"]]
        items.sort(key=lambda x: x["weekly"], reverse=True)
        if items:
            catalog["featured"] = items[:100]
            npm_ok = True
            refreshed_sections += 1
    except Exception as ex:
        print("npm fetch failed:", ex, file=sys.stderr)

    if not catalog["featured"] and old_featured:
        catalog["featured"] = old_featured
        stale_sections += 1
        print("featured: reusing %d old entries (stale)" % len(old_featured), file=sys.stderr)

    for c in CATEGORIES:
        entry = {k: c[k] for k in ("key", "zh", "en", "q")}
        fresh = []
        try:
            objs = fetch("keywords:dsh-plugin " + c["q"], 60, deadline=deadline)
            xs = [pack(o, c.get("zh", "")) for o in objs]
            xs = [x for x in xs if x and ("dsh" in x["name"].lower() or "deepseek" in x["name"].lower())]
            xs.sort(key=lambda x: x["weekly"], reverse=True)
            fresh = xs[:30]
        except Exception as ex:
            print("category %s failed: %s" % (c["key"], ex), file=sys.stderr)
        if fresh:
            entry["items"] = fresh
            refreshed_sections += 1
        else:
            old_items = old_cats.get(c["key"], {}).get("items")
            if isinstance(old_items, list) and old_items:
                entry["items"] = old_items
                entry["stale"] = True
                stale_sections += 1
            else:
                entry["items"] = []
        catalog["categories"].append(entry)

    # Schema self-check: warn (don't block) when critical fields are missing,
    # so a silent field regression (q/avatar/keywords/updated) is visible in logs.
    problems = []
    if not isinstance(catalog.get("featured"), list): problems.append("featured missing")
    if not isinstance(catalog.get("categories"), list): problems.append("categories missing")
    no_q = [c.get("key") for c in catalog.get("categories", []) if not c.get("q")]
    if no_q: problems.append("categories missing q: " + ",".join(str(x) for x in no_q))
    no_avatar = sum(1 for x in catalog.get("featured", []) if not isinstance(x, dict) or not x.get("avatar"))
    if no_avatar: problems.append("featured without avatar: %d" % no_avatar)
    no_kw = sum(1 for x in catalog.get("featured", []) if not isinstance(x, dict) or not isinstance(x.get("keywords"), list))
    if no_kw: problems.append("featured without keywords: %d" % no_kw)
    no_upd = sum(1 for x in catalog.get("featured", []) if not isinstance(x, dict) or not isinstance(x.get("updated"), str))
    if no_upd: problems.append("featured without updated: %d" % no_upd)
    if problems:
        print("catalog schema warnings: " + "; ".join(problems), file=sys.stderr)

    # Never overwrite a good catalog with an empty one. Only when every section
    # is empty (no fresh data AND no baseline) do we skip writing entirely.
    any_data = bool(catalog["featured"]) or any(c.get("items") for c in catalog["categories"])
    if not any_data:
        print("all sources failed; keeping previous catalog.json (no data written)", file=sys.stderr)
        return
    # Only advance updatedAt when EVERY section was refreshed; reusing stale
    # sections must not make old data look freshly fetched to the client.
    if refreshed_sections and not stale_sections:
        catalog["updatedAt"] = datetime.now(timezone.utc).isoformat()
    if stale_sections:
        catalog["stale"] = True
    catalog["sources"] = {"npm": npm_ok, "github": False, "gitee": False}

    _atomically_write(catalog)
    print("catalog refreshed: featured=%d categories=%d updatedAt=%s stale=%s" %
          (len(catalog["featured"]), len(catalog["categories"]), catalog["updatedAt"], catalog["stale"]))


if __name__ == "__main__":
    main()
