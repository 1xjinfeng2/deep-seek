#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Refresh catalog.json from public sources. No third-party deps.

Fetches the DSH plugin set from npm, ranks by weekly downloads, and writes
a catalog consumed by the DSH client. Runs on a cron timer. The client keeps
its own hardcoded fallback, so a failed refresh never breaks the plugin.

The catalog uses a two-level taxonomy: `groups` (4 big groups) aggregate the
`categories` (11 small categories) declared in categories.json. Every fetched
DSH plugin is classified into a small category, with `other` as the explicit
fallback so nothing is ever dropped. Pagination (MARKET_MAX_PAGES, default 4
pages x 250 = 1000) covers all searchable plugins instead of a single page.

Resilience:
  * A failing section falls back to the corresponding section of the previous
    catalog.json (marked stale) instead of poisoning the whole file.
  * A single round is bounded by REFRESH_TIMEOUT (default 180s).
  * Mirrors are configurable via NPM_SEARCH_MIRRORS (comma-separated URLs).
  * A failing pagination page keeps the pages already fetched and continues
    the refresh round.
  * Before every successful write the previous catalog is rotated into
    catalog.snapshot-<N>.json (last 3 kept); a valid snapshot can restore
    the catalog if the current file is lost or corrupted.
  * Upsert-only by default: existing entries and manual/community fields
    (verified / curated / rating ...) are never deleted, unless --full.
  * verified.json (if present) sets the `verified` boolean on every item.
"""
import argparse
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
CATALOG = Path(os.environ.get("MARKET_CATALOG", "").strip() or str(ROOT / "catalog.json"))
VERIFIED = Path(os.environ.get("MARKET_VERIFIED", "").strip() or str(CATALOG.parent / "verified.json"))
SNAPSHOT_KEEP = 3
INCREMENTAL_MIN_AGE = 3600  # seconds; --incremental skips upstream fetch below this age
PAGE_SIZE = 250             # npm search `size` per page
DEFAULT_MAX_PAGES = 4       # 4 x 250 = 1000 searchable plugins by default
MANUAL_FIELDS = ("verified", "curated", "rating", "pinned", "featured",
                 "notes", "tags", "manual", "community")
# Fallback mirrors: override with NPM_SEARCH_MIRRORS="url1,url2" (no code edit).
DEFAULT_MIRRORS = [
    "https://registry.npmjs.org/-/v1/search",
    "https://registry.npmmirror.com/-/v1/search",
]
UA = {"Accept": "application/json", "User-Agent": "dsh-my-market-catalog/1.0"}

# Category taxonomy + semantic classification rules, shared with the client
# via deploy-server/categories.json (single source of truth).
CATEGORY_RULES_PATH = Path(
    os.environ.get("MARKET_CATEGORIES", "").strip()
    or str(CATALOG.parent / "categories.json")
)
_DEFAULT_CATEGORIES = [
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
    {"key": "other", "zh": "其他插件", "en": "Other plugins", "q": "dsh-plugin"},
]
_DEFAULT_GROUPS = [
    {"key": "ai", "zh": "AI 与模型", "en": "AI & Models", "q": "model mcp skill",
     "subcategories": ["model", "mcp", "skill"]},
    {"key": "workspace", "zh": "工作区与会话", "en": "Workspace & Sessions",
     "q": "context session git", "subcategories": ["context", "session", "git"]},
    {"key": "experience", "zh": "界面与效率", "en": "UI & Productivity",
     "q": "ui productivity chart", "subcategories": ["ui", "productivity", "chart"]},
    {"key": "automation", "zh": "自动化与浏览", "en": "Automation & Browser",
     "q": "browser automation", "subcategories": ["browser", "other"]},
]
_DEFAULT_OTHER = {"key": "other", "zh": "其他插件", "en": "Other plugins", "q": "dsh-plugin"}


def _load_category_rules():
    """Load taxonomy + scoring rules from categories.json, falling back safely."""
    try:
        doc = json.loads(CATEGORY_RULES_PATH.read_text(encoding="utf-8"))
        cats = doc.get("categories")
        if isinstance(cats, list) and cats:
            cat_list = [c for c in cats if isinstance(c, dict) and c.get("key")]
            if not any(c.get("key") == "other" for c in cat_list):
                cat_list.append(dict(_DEFAULT_OTHER))
            groups = doc.get("groups")
            return {
                "categories": cat_list,
                "groups": [g for g in groups if isinstance(g, dict) and g.get("key")]
                if isinstance(groups, list) and groups else list(_DEFAULT_GROUPS),
                "threshold": float(doc.get("threshold", 5)),
                "weights": doc.get("weights") or {},
            }
    except Exception as ex:
        print("category rules unavailable, using built-in taxonomy:", ex, file=sys.stderr)
    return {"categories": list(_DEFAULT_CATEGORIES), "groups": list(_DEFAULT_GROUPS),
            "threshold": 5.0, "weights": {}}


CATEGORY_RULES = _load_category_rules()
CATEGORIES = CATEGORY_RULES["categories"]
GROUPS = CATEGORY_RULES["groups"]

FETCH_TIMEOUT = 10    # per-request timeout (seconds)
FETCH_RETRIES = 1     # bounded retries per mirror
QUERY_GAP = 0.6       # minimum spacing between npm queries, plus jitter
_OWNER_RE = re.compile(r"github\.com[:/]([A-Za-z0-9_.-]+)(?:/|$)", re.I)
_LAST_QUERY_AT = 0.0


HOSTNAME_RE = re.compile(
    r"^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)*"
    r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$"
)


def _valid_mirror(url):
    """Accept only credential-free https:// URLs with a valid hostname and no control chars."""
    if not url or any(ord(ch) < 32 or ord(ch) == 127 for ch in url):
        return False
    try:
        parts = urllib.parse.urlsplit(url)
        return (parts.scheme == "https"
                and parts.username is None
                and parts.password is None
                and bool(parts.hostname)
                and bool(HOSTNAME_RE.match(parts.hostname)))
    except ValueError:
        return False


def _mirrors():
    raw = os.environ.get("NPM_SEARCH_MIRRORS", "").strip()
    if raw:
        urls = []
        for part in raw.split(","):
            u = part.strip().rstrip("/")
            if not u:
                continue
            if not _valid_mirror(u):
                # Do not echo the URL: it may contain credentials or control chars.
                print("invalid NPM_SEARCH_MIRRORS entry (https:// without credentials required, skipped)",
                      file=sys.stderr)
                continue
            urls.append(u)
        if urls:
            return urls
        print("NPM_SEARCH_MIRRORS has no valid https mirror; using defaults", file=sys.stderr)
    return DEFAULT_MIRRORS


def _round_timeout():
    try:
        v = float(os.environ.get("REFRESH_TIMEOUT", "180"))
        return v if 10 <= v <= 900 else 180.0
    except (TypeError, ValueError):
        return 180.0


def _max_pages():
    """Number of npm search pages per refresh (1..20, default 4)."""
    try:
        v = int(str(os.environ.get("MARKET_MAX_PAGES", "")).strip() or DEFAULT_MAX_PAGES)
        return min(20, max(1, v))
    except (TypeError, ValueError):
        return DEFAULT_MAX_PAGES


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


def fetch(text, size, from_=0, retries=FETCH_RETRIES, deadline=None):
    """Fetch from primary registry, falling back to mirrors on failure.

    Validates the npm response envelope so one malformed payload cannot poison
    the entire catalog. `from_` maps to the npm search `from` offset for paging.
    """
    if deadline is None:
        deadline = time.monotonic() + _round_timeout()
    _rate_limit(deadline)
    qs = urllib.parse.urlencode({"text": text, "size": size, "from": _safe_int(from_)})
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


def _iso_now():
    return datetime.now(timezone.utc).isoformat()


def _parse_iso(s):
    if not isinstance(s, str) or not s.strip():
        return None
    text = s.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _snapshot_paths():
    """Return [(N, path)] sorted newest first for catalog.snapshot-<N>.json."""
    prefix = CATALOG.stem + ".snapshot-"
    pat = re.compile(r"^" + re.escape(prefix) + r"(\d+)\.json$")
    out = []
    if not CATALOG.parent.is_dir():
        return out
    for p in CATALOG.parent.glob(prefix + "*.json"):
        m = pat.match(p.name)
        if m:
            out.append((int(m.group(1)), p))
    out.sort(key=lambda t: t[0], reverse=True)
    return out


def _write_bytes_atomic(path, text):
    """Write UTF-8 text via fsync + atomic replace (no partial catalog files)."""
    fd, tmpname = tempfile.mkstemp(prefix=path.stem + "-", suffix=".tmp", dir=str(path.parent))
    try:
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                fd = -1  # fd ownership transferred to the file object
                f.write(text)
                f.flush()
                os.fsync(f.fileno())
        except Exception:
            if fd >= 0:
                os.close(fd)
            raise
        os.chmod(tmpname, 0o644)  # readable by a service running as another user
        Path(tmpname).replace(path)
    finally:
        if os.path.exists(tmpname):
            os.unlink(tmpname)


def _atomically_write(catalog):
    _write_bytes_atomic(CATALOG, json.dumps(catalog, ensure_ascii=False, separators=(",", ":")))


def _rotate_snapshot():
    """Copy current catalog to catalog.snapshot-<N>.json and keep the last 3."""
    snaps = _snapshot_paths()
    try:
        text = CATALOG.read_text("utf-8")
        json.loads(text)  # never snapshot a corrupt catalog
    except FileNotFoundError:
        return None
    except Exception as ex:
        print("skip snapshot of unreadable catalog:", ex, file=sys.stderr)
        return None
    n = (snaps[0][0] if snaps else 0) + 1
    target = CATALOG.parent / ("%s.snapshot-%d.json" % (CATALOG.stem, n))
    _write_bytes_atomic(target, text)
    snaps = _snapshot_paths()
    for _, old in snaps[SNAPSHOT_KEEP:]:
        try:
            old.unlink()
        except OSError as ex:
            print("snapshot prune failed:", ex, file=sys.stderr)
    return target


def _load_baseline():
    """Read previous catalog.json, falling back to the newest valid snapshot.

    Returns (catalog_dict, source_label).
    """
    candidates = [(CATALOG, "catalog.json")] + [
        (p, "snapshot:%s" % p.name) for _, p in _snapshot_paths()
    ]
    for path, label in candidates:
        try:
            obj = json.loads(path.read_text("utf-8"))
            if isinstance(obj, dict):
                return obj, label
        except FileNotFoundError:
            continue
        except Exception as ex:
            print("no usable %s:" % label, ex, file=sys.stderr)
    return {}, None


def _last_push_time(baseline):
    """Return (UTC datetime, source) of the most recent pushed_at / snapshot."""
    candidates = []
    dt = _parse_iso(baseline.get("pushed_at") or baseline.get("updatedAt"))
    if dt:
        candidates.append((dt, "catalog.json"))
    for _, p in _snapshot_paths():
        try:
            obj = json.loads(p.read_text("utf-8"))
            dt = (_parse_iso(obj.get("pushed_at") or obj.get("updatedAt"))
                  if isinstance(obj, dict) else None)
            if dt is None:
                dt = datetime.fromtimestamp(p.stat().st_mtime, timezone.utc)
            candidates.append((dt, p.name))
        except Exception:
            continue
    if candidates:
        return max(candidates, key=lambda t: t[0])
    try:
        return datetime.fromtimestamp(CATALOG.stat().st_mtime, timezone.utc), "catalog.json mtime"
    except OSError:
        return None, None


def classify_item(item):
    """Assign an item to its single best-matching category using weighted rules.

    Returns the category key or None when no category scores above threshold.
    Name matches weigh most, then keywords, then description; this avoids the
    old broad `keywords:dsh-plugin <q>` search that put the same hot plugins in
    every category regardless of what they actually do.
    """
    if not isinstance(item, dict):
        return None
    name = str(item.get("name") or "").lower()
    desc = str(item.get("description") or "").lower()
    kws = item.get("keywords")
    kw_text = " ".join(str(k) for k in kws if isinstance(k, str)).lower() if isinstance(kws, list) else ""
    w = CATEGORY_RULES.get("weights") or {}
    sw = w.get("strong") or {"name": 10, "keywords": 6, "description": 4}
    mw = w.get("mid") or {"name": 5, "keywords": 3, "description": 2}
    threshold = CATEGORY_RULES.get("threshold", 5.0)
    best_key, best_score = None, 0.0
    for c in CATEGORIES:
        score = 0.0
        for tier, weights in (("strong", sw), ("mid", mw)):
            for word in c.get(tier) or []:
                if not isinstance(word, str) or not word:
                    continue
                needle = word.lower()
                if needle in name:
                    score += weights.get("name", 0)
                elif needle in kw_text:
                    score += weights.get("keywords", 0)
                elif needle in desc:
                    score += weights.get("description", 0)
        if score >= threshold and score > best_score:
            best_key, best_score = c["key"], score
    return best_key


def _load_verified():
    """Read verified.json into a lowercase name set, or None when absent/corrupt/empty.

    None means "no usable whitelist": callers must keep existing item.verified
    values instead of resetting them to False.
    """
    try:
        raw = VERIFIED.read_text("utf-8")
    except FileNotFoundError:
        return None
    except Exception as ex:
        print("verified.json unreadable (ignored):", ex, file=sys.stderr)
        return None
    try:
        obj = json.loads(raw)
    except Exception as ex:
        print("verified.json invalid JSON (ignored):", ex, file=sys.stderr)
        return None
    names = obj.get("verified") if isinstance(obj, dict) else None
    if not isinstance(names, list):
        print("verified.json has no verified array (ignored)", file=sys.stderr)
        return None
    result = {str(n).strip().lower() for n in names if isinstance(n, str) and n.strip()}
    return result or None


def _iter_items(catalog):
    featured = catalog.get("featured")
    if isinstance(featured, list):
        for x in featured:
            if isinstance(x, dict) and x.get("name"):
                yield x
    cats = catalog.get("categories")
    if isinstance(cats, list):
        for c in cats:
            if not isinstance(c, dict):
                continue
            items = c.get("items")
            if isinstance(items, list):
                for x in items:
                    if isinstance(x, dict) and x.get("name"):
                        yield x


def _build_groups(categories, groups_def):
    """Aggregate small-category items into big groups (deduped, weekly descending).

    Works from the final `categories` list so manual fields, verified flags and
    upserted/stale entries all flow into `groups` without truncation.
    """
    by_key = {}
    if isinstance(categories, list):
        for c in categories:
            if isinstance(c, dict) and isinstance(c.get("key"), str):
                by_key[c["key"]] = c
    out = []
    raw = groups_def if isinstance(groups_def, list) else _DEFAULT_GROUPS
    for g in raw:
        if not isinstance(g, dict) or not g.get("key"):
            continue
        subs = [s for s in (g.get("subcategories") or []) if isinstance(s, str)]
        merged = {}
        for sk in subs:
            c = by_key.get(sk)
            if not isinstance(c, dict):
                continue
            items = c.get("items")
            if not isinstance(items, list):
                continue
            for x in items:
                if not isinstance(x, dict) or not x.get("name"):
                    continue
                k = str(x["name"]).strip().lower()
                prev = merged.get(k)
                if prev is None or _safe_int(x.get("weekly")) > _safe_int(prev.get("weekly")):
                    merged[k] = dict(x)
        out.append({
            "key": g["key"],
            "zh": g.get("zh", ""),
            "en": g.get("en", ""),
            "q": g.get("q", ""),
            "subcategories": subs,
            "items": sorted(merged.values(),
                            key=lambda x: (-_safe_int(x.get("weekly")),
                                           str(x.get("name") or "").lower())),
        })
    return out


def _apply_verified(catalog, verified_set):
    """Set verified on every item only when a non-empty whitelist was loaded.

    Missing/corrupt/empty verified.json returns None from _load_verified() and
    preserves item.verified (manual/community registration) untouched.
    """
    if verified_set is None:
        return 0
    count = 0
    for item in _iter_items(catalog):
        hit = str(item.get("name") or "").strip().lower() in verified_set
        item["verified"] = hit
        if hit:
            count += 1
    return count


def _upsert_items(old_items, fresh_items):
    """Merge fresh upstream entries into old ones by name; never delete."""
    old_map = {}
    for x in old_items:
        if isinstance(x, dict) and x.get("name"):
            old_map[str(x["name"]).strip().lower()] = x
    out = []
    seen = set()
    for x in fresh_items:
        if not isinstance(x, dict) or not x.get("name"):
            continue
        k = str(x["name"]).strip().lower()
        prev = old_map.get(k)
        if prev is not None:
            merged = dict(prev)
            for field, value in x.items():
                # Manual/community fields survive even when upstream is empty.
                if field in MANUAL_FIELDS and not value and prev.get(field):
                    continue
                merged[field] = value
            merged.pop("stale", None)
            out.append(merged)
        else:
            out.append(dict(x))
        seen.add(k)
    for k, prev in old_map.items():
        if k not in seen:
            kept = dict(prev)
            kept["stale"] = True
            out.append(kept)
    # Pinned / manual entries keep their previous relative order at the front;
    # only remaining entries are ranked by weekly downloads.
    old_order = {k: i for i, k in enumerate(old_map)}

    def _order_key(x):
        k = str(x.get("name") or "").strip().lower()
        return (old_order.get(k, len(old_order)), k)

    pinned = [x for x in out if x.get("pinned") or x.get("manual")]
    normal = [x for x in out if not (x.get("pinned") or x.get("manual"))]
    pinned.sort(key=_order_key)
    normal.sort(key=lambda x: (-_safe_int(x.get("weekly")), str(x.get("name") or "").lower()))
    return pinned + normal


def _content_fingerprint(obj):
    """Compare catalog content ignoring the write timestamp pushed_at."""
    copy = dict(obj)
    copy.pop("pushed_at", None)
    return json.dumps(copy, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _strip_verified(obj):
    """Recursively drop per-item verified flags to detect whitelist-only changes."""
    if isinstance(obj, dict):
        return {k: _strip_verified(v) for k, v in obj.items() if k != "verified"}
    if isinstance(obj, list):
        return [_strip_verified(v) for v in obj]
    return obj


def _parse_args(argv=None):
    ap = argparse.ArgumentParser(description="Refresh dsh-my-market catalog.json")
    ap.add_argument("--incremental", action="store_true",
                    help="reuse catalog entries when last pushed_at is <1h ago (reduces 429)")
    ap.add_argument("--full", action="store_true",
                    help="force full upstream fetch and rebuild (may remove entries)")
    ap.add_argument("--dry-run", action="store_true",
                    help="validate and print plan without writing any files")
    return ap.parse_args(argv)


def main(argv=None):
    args = _parse_args(argv)
    deadline = time.monotonic() + _round_timeout()
    baseline, baseline_source = _load_baseline()
    # If catalog.json was lost/corrupt, start from the latest valid snapshot.
    if baseline_source and baseline_source.startswith("snapshot:") and not args.dry_run:
        print("catalog unreadable; restoring %s" % baseline_source, file=sys.stderr)
        _write_bytes_atomic(CATALOG, json.dumps(baseline, ensure_ascii=False, separators=(",", ":")))
    old_updated = _safe_str(baseline.get("updatedAt"))
    old_featured = [x for x in baseline.get("featured", [])
                    if isinstance(x, dict) and x.get("name")] if isinstance(baseline.get("featured"), list) else []
    old_cats = {}
    if isinstance(baseline.get("categories"), list):
        for c in baseline["categories"]:
            if isinstance(c, dict) and isinstance(c.get("key"), str):
                old_cats[c["key"]] = c

    verified_set = _load_verified()
    catalog = {
        "v": 1,
        "updatedAt": old_updated or _iso_now(),
        "featured": [],
        "categories": [],
        "groups": [],
        "stale": False,
        "sources": {"npm": False, "github": False, "gitee": False},
    }
    refreshed_sections = 0
    stale_sections = 0
    npm_ok = False
    skip_fetch = False

    if args.incremental and not args.full:
        last_dt, last_src = _last_push_time(baseline)
        age = (datetime.now(timezone.utc) - last_dt).total_seconds() if last_dt else None
        if age is not None and 0 <= age < INCREMENTAL_MIN_AGE:
            skip_fetch = True
            print("incremental skip: pushed_at %s (%s) is %ds ago (<%ds); reusing old entries" %
                  (last_dt.isoformat(), last_src, int(age), INCREMENTAL_MIN_AGE))
            catalog["featured"] = [dict(x) for x in old_featured]
            catalog["categories"] = []
            for c in CATEGORIES:
                prev = old_cats.get(c["key"], {})
                entry = {k: c[k] for k in ("key", "zh", "en", "q")}
                old_items = prev.get("items") if isinstance(prev.get("items"), list) else []
                entry["items"] = [dict(x) for x in old_items if isinstance(x, dict) and x.get("name")]
                if prev.get("stale"):
                    entry["stale"] = True
                    stale_sections += 1
                catalog["categories"].append(entry)
            if baseline.get("stale"):
                catalog["stale"] = True
            src = baseline.get("sources")
            catalog["sources"] = (src if isinstance(src, dict)
                                  else {"npm": False, "github": False, "gitee": False})
            npm_ok = bool(catalog["sources"].get("npm"))
        else:
            print("incremental: last push older than %ds (%s), fetching" %
                  (INCREMENTAL_MIN_AGE, last_src or "none"))

    if not skip_fetch:
        fetched_all = []
        max_pages = _max_pages()
        seen_names = {}
        for page in range(max_pages):
            if _remaining(deadline) <= 0:
                print("npm multi-page fetch stopped: round deadline exceeded", file=sys.stderr)
                break
            offset = page * PAGE_SIZE
            try:
                objs = fetch("keywords:dsh-plugin", PAGE_SIZE, from_=offset, deadline=deadline)
                items = [pack(o) for o in objs]
                items = [x for x in items if x and x["name"]]
            except Exception as ex:
                # Keep pages already fetched; a single bad page must not abort the round.
                print("npm fetch failed on page %d/%d (from=%d): %s" %
                      (page + 1, max_pages, offset, ex), file=sys.stderr)
                break
            for x in items:
                k = str(x["name"]).strip().lower()
                prev = seen_names.get(k)
                if prev is None or x["weekly"] > prev["weekly"]:
                    seen_names[k] = x
            print("npm page %d/%d (from=%d): %d items" %
                  (page + 1, max_pages, offset, len(items)), file=sys.stderr)
            if len(items) < PAGE_SIZE:
                # Last page: upstream has no more results.
                break
        fetched_all = sorted(seen_names.values(),
                             key=lambda x: (-_safe_int(x.get("weekly")),
                                            str(x.get("name") or "").lower()))
        fresh_featured = fetched_all[:100]
        if fresh_featured:
            catalog["featured"] = (fresh_featured if args.full
                                   else _upsert_items(old_featured, fresh_featured))
            npm_ok = True
            refreshed_sections += 1

        if not catalog["featured"] and old_featured:
            # Section-level stale only: keep old entries verbatim (order, fields,
            # no per-item stale flags and no weekly re-sort).
            catalog["featured"] = [dict(x) for x in old_featured]
            stale_sections += 1
            print("featured: reusing %d old entries (stale)" % len(old_featured), file=sys.stderr)

        # Semantic single-category assignment from the full multi-page fetch.
        # No [:30] truncation: every scanned plugin gets a category, and unmatched
        # plugins fall into `other` (whose strong/mid rules are empty, so it is
        # never returned by classify_item and must be assigned explicitly here).
        buckets = {c["key"]: [] for c in CATEGORIES}
        buckets.setdefault("other", [])
        for x in fetched_all:
            key = classify_item(x)
            if key not in buckets:
                key = "other"
            entry = dict(x)
            entry["category"] = key
            buckets[key].append(entry)
        for c in CATEGORIES:
            key = c["key"]
            entry = {k: c[k] for k in ("key", "zh", "en", "q")}
            prev = old_cats.get(key, {})
            old_items = prev.get("items") if isinstance(prev.get("items"), list) else []
            fresh = buckets[key]
            if fresh:
                entry["items"] = fresh if args.full else _upsert_items(old_items, fresh)
                refreshed_sections += 1
            else:
                if old_items:
                    # Section-level stale only: preserve old entries verbatim.
                    entry["items"] = [dict(x) for x in old_items if isinstance(x, dict) and x.get("name")]
                    entry["stale"] = True
                    stale_sections += 1
                else:
                    entry["items"] = []
            catalog["categories"].append(entry)

    verified_count = _apply_verified(catalog, verified_set)
    # Rebuild big groups for both fresh and --incremental skip branches, from the
    # final categories (so manual fields / verified / stale entries are preserved).
    catalog["groups"] = _build_groups(catalog["categories"], CATEGORY_RULES["groups"])

    # Schema self-check: warn (don't block) when critical fields are missing,
    # so a silent field regression (q/avatar/keywords/updated) is visible in logs.
    problems = []
    if not isinstance(catalog.get("featured"), list): problems.append("featured missing")
    if not isinstance(catalog.get("categories"), list): problems.append("categories missing")
    if not isinstance(catalog.get("groups"), list) or not catalog["groups"]:
        problems.append("groups missing or empty")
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

    # Per-group and per-category counts for quick verification of full coverage.
    for g in (catalog.get("groups") if isinstance(catalog.get("groups"), list) else []):
        print("group %s: %d items" % (g.get("key"), len(g.get("items", []))))
    for c in (catalog.get("categories") if isinstance(catalog.get("categories"), list) else []):
        print("category %s: %d items" % (c.get("key"), len(c.get("items", []))))

    # Never overwrite a good catalog with an empty one. Only when every section
    # is empty (no fresh data AND no baseline) do we skip writing entirely.
    any_data = bool(catalog["featured"]) or any(c.get("items") for c in catalog["categories"])
    if not any_data:
        print("all sources failed; keeping previous catalog.json (no data written)", file=sys.stderr)
        return 1
    only_verified_or_format = False
    if skip_fetch:
        if _content_fingerprint(catalog) == _content_fingerprint(baseline):
            print("incremental skip: catalog unchanged (no data written)", file=sys.stderr)
            return 0
        # A verified.json update (or equivalent formatting) must not refresh
        # pushed_at, otherwise the 1h --incremental skip window resets.
        base_cmp = dict(baseline)
        if not isinstance(base_cmp.get("sources"), dict):
            # Non-dict sources in an old catalog are normalized into the
            # default shape above; that is a format-only difference.
            base_cmp["sources"] = catalog["sources"]
        if not base_cmp.get("groups"):
            # Old catalog with missing/empty groups: they are a deterministic
            # projection of categories, so rebuilding them is format-only too.
            base_cmp["groups"] = catalog["groups"]
        if (_content_fingerprint(_strip_verified(catalog))
                == _content_fingerprint(_strip_verified(base_cmp))):
            only_verified_or_format = True
    # Only advance updatedAt when EVERY section was refreshed; reusing stale
    # sections must not make old data look freshly fetched to the client.
    if refreshed_sections and not stale_sections:
        catalog["updatedAt"] = _iso_now()
    if stale_sections:
        catalog["stale"] = True
    catalog["sources"] = {"npm": npm_ok, "github": False, "gitee": False}
    if only_verified_or_format:
        pushed = baseline.get("pushed_at")
        if isinstance(pushed, str) and pushed:
            catalog["pushed_at"] = pushed
        else:
            catalog.pop("pushed_at", None)
        print("incremental: only verified/format differences; keeping pushed_at", file=sys.stderr)
    else:
        catalog["pushed_at"] = _iso_now()

    if args.dry_run:
        print("[dry-run] validated: featured=%d categories=%d groups=%d verified=%d stale=%s "
              "snapshot_next=%s (no files written)" %
              (len(catalog["featured"]), len(catalog["categories"]),
               len(catalog["groups"]), verified_count,
               catalog["stale"], "%s.snapshot-%d.json" %
               (CATALOG.stem, (_snapshot_paths()[0][0] if _snapshot_paths() else 0) + 1)))
        return 0

    _rotate_snapshot()
    try:
        _atomically_write(catalog)
    except Exception as ex:
        print("catalog write failed:", ex, file=sys.stderr)
        snaps = _snapshot_paths()
        if snaps:
            try:
                _write_bytes_atomic(CATALOG, snaps[0][1].read_text("utf-8"))
                print("rolled back catalog from %s" % snaps[0][1].name, file=sys.stderr)
            except Exception as ex2:
                print("snapshot rollback failed:", ex2, file=sys.stderr)
        raise
    print("catalog refreshed: featured=%d categories=%d groups=%d verified=%d updatedAt=%s stale=%s pushed_at=%s" %
          (len(catalog["featured"]), len(catalog["categories"]), len(catalog["groups"]), verified_count,
           catalog["updatedAt"], catalog["stale"], catalog["pushed_at"]))
    return 0


if __name__ == "__main__":
    main()
