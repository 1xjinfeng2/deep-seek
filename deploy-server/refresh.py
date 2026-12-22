#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Refresh catalog.json from public sources. No third-party deps.

Fetches the DSH plugin set from npm, ranks by weekly downloads, and writes
a catalog consumed by the DSH client. Runs on a cron timer. The client keeps
its own hardcoded fallback, so a failed refresh never breaks the plugin.
"""
import json
import sys
import time
import urllib.parse
import urllib.request
import urllib.error
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent
CATALOG = ROOT / "catalog.json"
SEARCH = "https://registry.npmjs.org/-/v1/search"
# Fallback mirror: used automatically when the primary registry keeps failing.
# Both are public and configurable by editing these constants.
SEARCH_MIRRORS = [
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


def _retry_after(ex):
    """Parse Retry-After (seconds or HTTP-date) into seconds, bounded."""
    try:
        h = ex.headers.get("Retry-After", "") if isinstance(ex, urllib.error.HTTPError) else ""
        try:
            return min(60, max(0, float(h)))
        except (TypeError, ValueError):
            pass
        from email.utils import parsedate_to_datetime
        dt = parsedate_to_datetime(h)
        if dt:
            from datetime import datetime as _dt, timezone as _tz
            now = _dt.now(_tz.utc)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=_tz.utc)
            return min(60, max(0, (dt - now).total_seconds()))
    except Exception:
        pass
    return 0


def fetch(text, size, retries=2):
    """Fetch from primary registry, falling back to mirrors on repeated failure."""
    qs = urllib.parse.urlencode({"text": text, "size": size})
    last = None
    for base in SEARCH_MIRRORS:
        req = urllib.request.Request(base + "?" + qs, headers=UA)
        for attempt in range(retries + 1):
            try:
                with urllib.request.urlopen(req, timeout=25) as r:
                    data = json.loads(r.read().decode("utf-8"))
                return data.get("objects", [])
            except urllib.error.HTTPError as ex:
                last = ex
                # Only 429 / 5xx are worth retrying; 4xx like 400/404 won't improve.
                retryable = ex.code == 429 or ex.code >= 500
                if retryable and attempt < retries:
                    wait = _retry_after(ex) or (2 ** (attempt + 1))
                    wait += __import__("random").uniform(0, 0.5)
                    print("fetch retry %d/%d for %r: HTTP %d (wait %.1fs)" % (attempt + 1, retries, text, ex.code, wait), file=sys.stderr)
                    time.sleep(wait)
                else:
                    break  # try next mirror
            except Exception as ex:
                last = ex
                if attempt < retries:
                    wait = min(60, 2 ** (attempt + 1)) + __import__("random").uniform(0, 0.5)
                    print("fetch retry %d/%d for %r: %s (wait %.1fs)" % (attempt + 1, retries, text, ex, wait), file=sys.stderr)
                    time.sleep(wait)
        print("mirror %s exhausted for %r, trying next" % (base, text), file=sys.stderr)
    raise last


def pack(o, category=""):
    p = o.get("package", {})
    links = p.get("links", {})
    # npm search puts the repo URL in package.links.repository, not package.repository.
    repo = links.get("repository") or p.get("repository", "")
    if isinstance(repo, dict):
        repo = repo.get("url", "")
    m = __import__("re").search(r"github\.com[:/]([^/]+)(?:/|$)", str(repo), __import__("re").I)
    avatar = ("https://github.com/%s.png?size=80" % m.group(1)) if m else ""
    return {
        "name": p.get("name", ""),
        "version": p.get("version", ""),
        "description": (p.get("description") or "")[:300],
        "weekly": (o.get("downloads") or {}).get("weekly", 0),
        "npmUrl": links.get("npm") or ("https://www.npmjs.com/package/" + p.get("name", "")),
        "category": category,
        "avatar": avatar,
        "updated": p.get("date", ""),
        "keywords": [k for k in (p.get("keywords") or []) if isinstance(k, str)][:12],
    }


def main():
    npm_ok = False
    catalog = {
        "v": 1,
        "updatedAt": datetime.now(timezone.utc).isoformat(),
        "featured": [],
        "categories": [],
        "sources": {"npm": True, "github": False, "gitee": False},
    }
    try:
        objs = fetch("keywords:dsh-plugin", 250)
        items = [pack(o) for o in objs]
        items = [x for x in items if x["name"]]
        items.sort(key=lambda x: x["weekly"], reverse=True)
        catalog["featured"] = items[:100]
        npm_ok = bool(catalog["featured"])
    except Exception as ex:
        print("npm fetch failed:", ex, file=sys.stderr)

    for ci, c in enumerate(CATEGORIES):
        entry = {k: c[k] for k in ("key", "zh", "en", "q")}
        if ci > 0:
            time.sleep(0.6)  # be gentle with npm's search rate limit
        try:
            objs = fetch("keywords:dsh-plugin " + c["q"], 60)
            xs = [pack(o, c.get("zh", "")) for o in objs]
            xs = [x for x in xs if "dsh" in x["name"].lower() or "deepseek" in x["name"].lower()]
            xs.sort(key=lambda x: x["weekly"], reverse=True)
            entry["items"] = xs[:30]
        except Exception as ex:
            print("category %s failed: %s" % (c["key"], ex), file=sys.stderr)
            entry["items"] = []
        catalog["categories"].append(entry)

    # Schema self-check: warn (don't block) when critical fields are missing,
    # so a silent field regression (q/avatar/keywords) is visible in the log.
    problems = []
    if not isinstance(catalog.get("featured"), list): problems.append("featured missing")
    if not isinstance(catalog.get("categories"), list): problems.append("categories missing")
    no_q = [c.get("key") for c in catalog.get("categories", []) if not c.get("q")]
    if no_q: problems.append("categories missing q: " + ",".join(str(x) for x in no_q))
    no_avatar = sum(1 for x in catalog.get("featured", []) if not x.get("avatar"))
    if no_avatar: problems.append("featured without avatar: %d" % no_avatar)
    if problems:
        print("catalog schema warnings: " + "; ".join(problems), file=sys.stderr)

    # H1: never overwrite a good catalog with an empty one. If every fetch failed,
    # keep the previous file (cron will retry next hour) instead of poisoning the cache.
    any_data = bool(catalog["featured"]) or any(c.get("items") for c in catalog["categories"])
    if not any_data:
        if CATALOG.exists():
            print("all sources failed; keeping previous catalog.json (no data written)", file=sys.stderr)
        else:
            print("all sources failed and no previous catalog.json; writing empty catalog", file=sys.stderr)
        catalog["sources"] = {"npm": npm_ok, "github": False, "gitee": False}
        return
    catalog["sources"] = {"npm": npm_ok, "github": False, "gitee": False}

    # Unique temp file so overlapping cron runs can't clobber each other.
    import tempfile
    import os
    fd, tmpname = tempfile.mkstemp(prefix="catalog-", suffix=".tmp", dir=str(ROOT))
    try:
        with __import__("os").fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(catalog, f, ensure_ascii=False, separators=(",", ":"))
        # mkstemp is 0600; a service running as a different user must still read it.
        os.chmod(tmpname, 0o644)
        Path(tmpname).replace(CATALOG)
    finally:
        if Path(tmpname).exists():
            Path(tmpname).unlink()
    print("catalog refreshed: featured=%d categories=%d" %
          (len(catalog["featured"]), len(catalog["categories"])))


if __name__ == "__main__":
    main()
