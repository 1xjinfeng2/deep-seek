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
  * categories.json is validated strictly: a missing/corrupt/incomplete rules
    file falls back to the built-in FULL strong/mid taxonomy with a loud
    warning; a collapse to `other` reuses previous catalog categories.
  * Manual/community fields are indexed globally by name before bucketing so
    first-time migration or cross-category reclassification never loses them.
  * A non-blocking cross-process lock (.refresh.lock) prevents overlapping cron
    rounds from racing on catalog.json and its rotated snapshots.
"""
import argparse
import json
import math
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
LOCK_FILE = ROOT / ".refresh.lock"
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

def _default_rules_path():
    """Default to ROOT/categories.json; fall back to catalog dir with loud warning."""
    override = os.environ.get("MARKET_CATEGORIES", "").strip()
    if override:
        return Path(override)
    root_rules = ROOT / "categories.json"
    if root_rules.is_file():
        return root_rules
    sibling = CATALOG.parent / "categories.json"
    if sibling.is_file():
        print("STRONG WARNING: %s missing; falling back to %s" % (root_rules, sibling),
              file=sys.stderr)
        return sibling
    print("STRONG WARNING: categories.json missing in both %s and %s; "
          "using built-in full strong/mid taxonomy" % (ROOT, CATALOG.parent),
          file=sys.stderr)
    return root_rules


CATEGORY_RULES_PATH = _default_rules_path()
# Built-in full copy of categories.json (generated from the same source of truth):
# strong/mid word lists are included so a missing/corrupt rules file never
# collapses every plugin into `other`.
_DEFAULT_CATEGORIES = [
    {"key": "model", "zh": "模型与 token", "en": "Models & tokens", "q": "model token",
     "strong": ["模型接入", "model provider", "免费模型", "tokenbank", "api key", "apikey",
                "模型选择", "模型管理", "llm provider", "模型切换", "provider", "token 消耗",
                "额度", "计费", "模型能力", "qwen", "dashscope", "模型价格"],
     "mid": ["model", "token", "模型"]},
    {"key": "context", "zh": "上下文与记忆", "en": "Context & memory", "q": "context memory",
     "strong": ["记忆", "memory", "上下文", "context window", "recall", "mnemon", "知识库",
                "笔记", "编年", "timeline", "长期记忆", "docs index", "文档索引"],
     "mid": ["context", "摘要", "压缩", "rag", "embedding"]},
    {"key": "git", "zh": "Git 与工作区", "en": "Git & workspace", "q": "git worktree",
     "strong": ["git worktree", "worktree", "git 分支", "git branch", "git commit",
                "git-panel", "git status", "版本控制", "git仓库", "git 仓库", "git diff", "git log"],
     "mid": ["git"]},
    {"key": "ui", "zh": "界面与体验", "en": "UI & experience", "q": "sidebar panel ui",
     "strong": ["sidebar", "侧栏", "主题", "theme", "skin", "界面", "panel dock",
                "reading view", "阅读视图", "显示优化", "better-sidebar", "statusbar",
                "状态栏", "ui 皮肤", "壁纸", "wallpaper", "美化"],
     "mid": ["panel", "layout", "display", "外观", "样式", "css", "字体"]},
    {"key": "browser", "zh": "浏览器自动化", "en": "Browser automation", "q": "browser playwright",
     "strong": ["playwright", "browser-use", "浏览器自动化", "browser automation",
                "puppeteer", "chrome devtools", "网页自动化", "web automation",
                "selenium", "agent-browser"],
     "mid": ["browser", "浏览器", "browse", "网页浏览"]},
    {"key": "mcp", "zh": "MCP 与连接", "en": "MCP & connectors", "q": "mcp server connector",
     "strong": ["mcp server", "mcp 服务", "mcp 连接器", "mcp connector", "mcp 市场",
                "mcp 工具", "mcp adapter", "mcp 适配", "mcp 面板", "stdio mcp",
                "streamable-http"],
     "mid": ["mcp"]},
    {"key": "session", "zh": "会话管理", "en": "Session management", "q": "session export",
     "strong": ["会话管理", "session console", "session manager", "session export",
                "会话归档", "会话控制台", "对话历史", "归档", "archive", "会话压缩",
                "session collector", "session recall"],
     "mid": ["session", "conversation", "会话"]},
    {"key": "productivity", "zh": "效率工具", "en": "Productivity", "q": "session todo task",
     "strong": ["todo", "taskboard", "待办", "任务管理", "效率", "office", "ppt", "excel",
                "word", "poster", "海报", "progress", "进度", "计时", "快捷键", "日程",
                "工作流", "kanban", "看板", "design", "设计"],
     "mid": ["task", "productivity", "办公", "视频", "图片生成", "image gen",
             "automation", "自动化"]},
    {"key": "skill", "zh": "技能管理", "en": "Skill management", "q": "skill manager",
     "strong": ["skill manager", "skillpie", "技能管理", "技能库", "skills tab",
                "agent skill", "技能市场", "skill.md", "skill 安装", "技能工作台"],
     "mid": ["skill", "技能"]},
    {"key": "chart", "zh": "图表与可视化", "en": "Charts", "q": "chart visualize",
     "strong": ["chart", "可视化", "图表", "drawio", "antv", "mermaid", "graphviz",
                "echarts", "流程图", "思维导图", "plotly", "whiteboard", "白板", "ggplot"],
     "mid": ["visualize", "visualisation", "charting", "绘图", "画图", "图形"]},
    {"key": "other", "zh": "其他插件", "en": "Other plugins", "q": "dsh-plugin",
     "strong": [], "mid": []},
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
_DEFAULT_THRESHOLD = 5
_DEFAULT_WEIGHTS = {
    "strong": {"name": 10, "keywords": 6, "description": 4},
    "mid": {"name": 5, "keywords": 3, "description": 2},
}
_EXPECTED_CATEGORY_KEYS = frozenset(c["key"] for c in _DEFAULT_CATEGORIES)


def _is_number(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def _validate_category_rules(doc):
    """Return (True, '') or (False, reason); guards against taxonomy collapse."""
    if not isinstance(doc, dict):
        return False, "root is not an object"
    cats = doc.get("categories")
    if not isinstance(cats, list):
        return False, "categories is not a list"
    cat_map = {}
    for c in cats:
        if not isinstance(c, dict) or not isinstance(c.get("key"), str) or not c["key"]:
            return False, "category entry missing key"
        cat_map[c["key"]] = c
    missing = sorted(_EXPECTED_CATEGORY_KEYS - set(cat_map))
    if missing:
        return False, "categories missing keys: " + ",".join(missing)
    for key, c in cat_map.items():
        for f in ("zh", "en", "q"):
            if not isinstance(c.get(f), str) or not c[f].strip():
                return False, "category %s missing %s" % (key, f)
        for tier in ("strong", "mid"):
            v = c.get(tier)
            if not isinstance(v, list) or not all(isinstance(w, str) for w in v):
                return False, "category %s has invalid %s word list" % (key, tier)
        if key != "other" and not (c.get("strong") or c.get("mid")):
            return False, "category %s has empty strong/mid rules" % key
    thr = doc.get("threshold")
    if not _is_number(thr) or thr <= 0:
        return False, "threshold must be a positive number"
    weights = doc.get("weights")
    if not isinstance(weights, dict):
        return False, "weights must be an object"
    for tier in ("strong", "mid"):
        w = weights.get(tier)
        if not isinstance(w, dict) or not w or not all(_is_number(v) for v in w.values()):
            return False, "weights.%s must be an object of numbers" % tier
    groups = doc.get("groups")
    if not isinstance(groups, list) or not groups:
        return False, "groups missing or empty"
    covered = set()
    for g in groups:
        if not isinstance(g, dict) or not isinstance(g.get("key"), str) or not g["key"]:
            return False, "group entry missing key"
        for f in ("zh", "en", "q"):
            if not isinstance(g.get(f), str):
                return False, "group %s missing %s" % (g["key"], f)
        subs = g.get("subcategories")
        if not isinstance(subs, list) or not subs or not all(isinstance(s, str) for s in subs):
            return False, "group %s has invalid subcategories" % g["key"]
        for s in subs:
            if s not in cat_map:
                return False, "group %s references unknown subcategory %s" % (g["key"], s)
            covered.add(s)
    if covered != set(cat_map):
        return False, "groups do not cover all categories: missing %s" % ",".join(sorted(set(cat_map) - covered))
    return True, ""


def _load_category_rules():
    """Load taxonomy + scoring rules from categories.json, falling back safely."""
    try:
        doc = json.loads(CATEGORY_RULES_PATH.read_text(encoding="utf-8"))
        ok, reason = _validate_category_rules(doc)
        if not ok:
            raise ValueError("invalid categories.json: " + reason)
        return {
            "categories": [c for c in doc["categories"] if isinstance(c, dict) and c.get("key")],
            "groups": [g for g in doc["groups"] if isinstance(g, dict) and g.get("key")],
            "threshold": float(doc["threshold"]),
            "weights": doc["weights"],
            "fallback": False,
        }
    except FileNotFoundError as ex:
        print("STRONG WARNING: category rules file %s not found (%s); "
              "using built-in full strong/mid taxonomy (check categories.json deployment)" %
              (CATEGORY_RULES_PATH, ex), file=sys.stderr)
    except Exception as ex:
        print("STRONG WARNING: category rules %s unusable (%s); "
              "using built-in full strong/mid taxonomy" % (CATEGORY_RULES_PATH, ex),
              file=sys.stderr)
    return {"categories": [dict(c) for c in _DEFAULT_CATEGORIES],
            "groups": [dict(g) for g in _DEFAULT_GROUPS],
            "threshold": float(_DEFAULT_THRESHOLD),
            "weights": _DEFAULT_WEIGHTS,
            "fallback": True}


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


def _empty_value(v):
    """Explicit emptiness check; never treats 0 as equal to False or None."""
    if v is None or v is False:
        return True
    if isinstance(v, str):
        return v == ""
    if isinstance(v, (list, tuple, dict, set)):
        return len(v) == 0
    return False


def _name_key(item):
    return str(item.get("name") or "").strip().lower() if isinstance(item, dict) else ""


def _manual_index(catalog):
    """Global manual/community field index by lowercase name across ALL sections.

    Built before bucketing so a plugin reclassified into a different small
    category (or first migration from a flat catalog) keeps curated / rating /
    pinned / manual / notes / tags / verified / community fields.
    """
    idx = {}
    for item in _iter_items(catalog):
        k = _name_key(item)
        if not k:
            continue
        cur = idx.setdefault(k, {})
        for field in MANUAL_FIELDS:
            # _iter_items yields featured first, then categories; category
            # manual fields take precedence over featured duplicates.
            if field in item and not _empty_value(item[field]):
                cur[field] = item[field]
    return idx


def _merge_manual_fields(entry, manual_vals):
    """Backfill manual fields onto an entry without losing non-empty values."""
    if not isinstance(entry, dict) or not manual_vals:
        return entry
    for field, value in manual_vals.items():
        if _empty_value(entry.get(field)) or not _empty_value(value):
            entry[field] = value
    return entry


def _merge_duplicate_items(a, b):
    """Merge two same-name entries, preferring the higher-weekly base while
    preserving manual/community fields from either side (never pick one and
    silently drop the other's curated/rating/pinned/notes/tags)."""
    base, other = (a, b) if _safe_int(a.get("weekly")) >= _safe_int(b.get("weekly")) else (b, a)
    merged = dict(base)
    for k, v in other.items():
        if _empty_value(merged.get(k)) and not _empty_value(v):
            merged[k] = v
    return merged


def _collapse_stats(catalog):
    """Return (total_items, other_items, non_empty_small_categories)."""
    total = other = non_empty = 0
    for c in (catalog.get("categories") if isinstance(catalog.get("categories"), list) else []):
        if not isinstance(c, dict):
            continue
        items = [x for x in (c.get("items") or []) if isinstance(x, dict) and x.get("name")]
        if items:
            non_empty += 1
        total += len(items)
        if c.get("key") == "other":
            other += len(items)
    return total, other, non_empty


def _restore_old_categories(catalog, baseline):
    """On taxonomy collapse, reuse previous catalog category assignments by name.

    Guarantees a broken/missing categories.json can never write an all-other
    catalog over a previously healthy one.
    """
    old_cat_by_name = {}
    old_items_by_cat = {}
    cats = baseline.get("categories")
    if isinstance(cats, list):
        for c in cats:
            if not isinstance(c, dict) or not isinstance(c.get("key"), str):
                continue
            key = c["key"]
            items = [x for x in (c.get("items") or []) if isinstance(x, dict) and x.get("name")]
            old_items_by_cat[key] = items
            for x in items:
                k = _name_key(x)
                if k and (k not in old_cat_by_name or key != "other"):
                    old_cat_by_name[k] = key
    for x in (baseline.get("featured") or []):
        if isinstance(x, dict) and x.get("name") and x.get("category"):
            k = _name_key(x)
            if k and k not in old_cat_by_name:
                old_cat_by_name[k] = str(x["category"])
    buckets = {c["key"]: [] for c in (catalog.get("categories") or [])
               if isinstance(c, dict) and c.get("key")}
    buckets.setdefault("other", [])
    moved = 0
    for c in (catalog.get("categories") or []):
        if not isinstance(c, dict):
            continue
        src_key = c.get("key")
        for x in (c.get("items") or []):
            if not isinstance(x, dict) or not x.get("name"):
                continue
            old_key = old_cat_by_name.get(_name_key(x))
            target = old_key if old_key in buckets and old_key != src_key else src_key
            if target not in buckets:
                target = "other"
            entry = dict(x)
            entry["category"] = target
            buckets[target].append(entry)
            if target != src_key:
                moved += 1
    for c in catalog["categories"]:
        if not isinstance(c, dict) or not isinstance(c.get("key"), str):
            continue
        key = c["key"]
        fresh = buckets.get(key, [])
        old_items = old_items_by_cat.get(key, [])
        if fresh:
            c["items"] = _upsert_items(old_items, fresh)
        elif old_items:
            c["items"] = [dict(x) for x in old_items]
            c["stale"] = True
    return moved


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
                    merged[k] = dict(x) if prev is None else _merge_duplicate_items(x, prev)
                else:
                    merged[k] = _merge_duplicate_items(prev, x)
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


def _upsert_items(old_items, fresh_items, manual_by_name=None):
    """Merge fresh upstream entries into old ones by name; never delete.

    Optional `manual_by_name` is the global manual-field index built from all
    old sections, so entries crossing small categories still get their fields.
    """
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
                if field in MANUAL_FIELDS and _empty_value(value) and not _empty_value(prev.get(field)):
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
    if manual_by_name:
        for x in out:
            _merge_manual_fields(x, manual_by_name.get(_name_key(x)))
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


def _open_lock_fd():
    """Open/create the lock file once; never unlink it (stable inode)."""
    fd = os.open(str(LOCK_FILE), os.O_CREAT | os.O_RDWR, 0o644)
    try:
        os.lseek(fd, 0, os.SEEK_SET)
        os.write(fd, b"x")  # ensure byte 0 exists for Windows msvcrt.locking
    except OSError:
        pass
    return fd


def _acquire_lock(fd):
    if os.name != "nt":  # POSIX: fcntl is a standalone module, not an os attribute
        import fcntl
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    else:  # Windows fallback: msvcrt byte-range lock (released on process exit)
        import msvcrt
        os.lseek(fd, 0, os.SEEK_SET)
        msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)


def _release_lock(fd):
    if os.name != "nt":
        import fcntl
        fcntl.flock(fd, fcntl.LOCK_UN)
    else:
        import msvcrt
        os.lseek(fd, 0, os.SEEK_SET)
        try:
            msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
        except OSError:
            pass


def _run_refresh(args):
    deadline = time.monotonic() + _round_timeout()
    if CATEGORY_RULES.get("fallback"):
        print("STRONG WARNING: using built-in fallback category rules (%s); "
              "categories.json missing or invalid" % CATEGORY_RULES_PATH, file=sys.stderr)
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
    # Build a global manual-field index BEFORE bucketing: cross-category
    # reclassification and first-time migration must keep curated/rating/pinned/
    # manual/notes/tags/verified/community fields from any old section.
    manual_by_name = _manual_index(baseline)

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
                                   else _upsert_items(old_featured, fresh_featured, manual_by_name))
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
            _merge_manual_fields(entry, manual_by_name.get(_name_key(entry)))
            buckets[key].append(entry)
        for c in CATEGORIES:
            key = c["key"]
            entry = {k: c[k] for k in ("key", "zh", "en", "q")}
            prev = old_cats.get(key, {})
            old_items = prev.get("items") if isinstance(prev.get("items"), list) else []
            fresh = buckets[key]
            if fresh:
                entry["items"] = (fresh if args.full
                                  else _upsert_items(old_items, fresh, manual_by_name))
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
        # Collapse guard: never write an all-other catalog over a healthy one.
        total_items, other_items, non_empty = _collapse_stats(catalog)
        base_total, base_other, base_non_empty = _collapse_stats(baseline)
        if (total_items >= 5 and other_items / total_items >= 0.95
                and base_non_empty >= 2 and base_other < base_total):
            moved = _restore_old_categories(catalog, baseline)
            print("STRONG WARNING: taxonomy collapse detected (other=%d/%d); "
                  "reused previous catalog categories for %d items" %
                  (other_items, total_items, moved), file=sys.stderr)
            stale_sections += 1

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
    # groups[].subcategories / groups[].items must cover all small categories.
    cat_keys = [c.get("key") for c in catalog.get("categories", [])
                if isinstance(c, dict) and isinstance(c.get("key"), str)]
    cat_items = {}
    for c in catalog.get("categories", []):
        if isinstance(c, dict) and isinstance(c.get("key"), str):
            cat_items[c["key"]] = {_name_key(x) for x in (c.get("items") or [])
                                   if isinstance(x, dict) and x.get("name")}
    covered_subs = set()
    for g in (catalog.get("groups") if isinstance(catalog.get("groups"), list) else []):
        if not isinstance(g, dict):
            continue
        subs = g.get("subcategories")
        if not isinstance(subs, list) or not subs:
            problems.append("group %s missing subcategories" % g.get("key"))
            continue
        covered_subs.update(s for s in subs if isinstance(s, str))
        expected_names = set()
        for s in subs:
            expected_names |= cat_items.get(s, set())
        g_items = g.get("items")
        if not isinstance(g_items, list):
            problems.append("group %s missing items" % g.get("key"))
            continue
        g_keys = [_name_key(x) for x in g_items if isinstance(x, dict) and x.get("name")]
        if len(g_keys) != len(set(g_keys)):
            problems.append("group %s duplicate items" % g.get("key"))
        if set(g_keys) != expected_names:
            problems.append("group %s items mismatch (missing=%d extra=%d)" %
                            (g.get("key"), len(expected_names - set(g_keys)),
                             len(set(g_keys) - expected_names)))
    if cat_keys and covered_subs != set(cat_keys):
        problems.append("groups subcategories coverage mismatch: " +
                        ",".join(sorted(set(cat_keys) - covered_subs)))
    # other ratio / non-empty small category monitoring (collapse early warning).
    total_items, other_items, non_empty = _collapse_stats(catalog)
    if total_items >= 5 and other_items / total_items >= 0.9:
        problems.append("STRONG WARNING: other ratio %.1f%% (%d/%d), possible taxonomy collapse" %
                        (100.0 * other_items / total_items, other_items, total_items))
    if non_empty <= 1 and total_items >= 5:
        problems.append("STRONG WARNING: only %d non-empty small categories" % non_empty)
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


def main(argv=None):
    """Entry point: acquire the cross-process refresh lock, then run one round."""
    args = _parse_args(argv)
    lock_fd = _open_lock_fd()
    try:
        _acquire_lock(lock_fd)
    except (BlockingIOError, OSError):
        print("refresh already running (.refresh.lock busy); skipping this round", file=sys.stderr)
        os.close(lock_fd)
        return 0
    try:
        return _run_refresh(args)
    finally:
        try:
            _release_lock(lock_fd)
        except OSError:
            pass
        os.close(lock_fd)


if __name__ == "__main__":
    main()
