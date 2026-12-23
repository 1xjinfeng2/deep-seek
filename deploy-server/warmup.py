#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Pre-warm the translation cache from catalog.json (quota-aware).

Cron runs this periodically. Each run translates at most MAX_PER_RUN strings so
it never burns the whole daily free quota at once; over a few days the whole
catalog gets warmed. Also cleans up poisoned cache entries (English echoes,
upstream error text / HTML written by older buggy versions) so they get retried.
Stops early after consecutive translation failures (quota exhausted / endpoint
down). All cache reads/writes use the same cross-process lock as server.py.
"""
import hashlib
import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
try:
    import translate as tr
except Exception as ex:
    print("cannot import translate.py: %s" % ex, file=sys.stderr)
    sys.exit(1)

CATALOG = Path(os.environ.get("MARKET_CATALOG", "").strip() or str(ROOT / "catalog.json"))


def _warm_budget():
    try:
        v = int(os.environ.get("WARM_MAX", "70"))
        return v if 1 <= v <= 1000 else 70
    except (TypeError, ValueError):
        return 70


MAX_PER_RUN = _warm_budget()                             # per-run budget (daily quota ~80)
CONSEC_FAIL_LIMIT = 3                                    # stop after N failures in a row


def collect(catalog):
    """Extract unique English strings from the catalog, with type guards."""
    if not isinstance(catalog, dict):
        return []
    texts = []

    def add(s):
        if isinstance(s, str) and s.strip() and tr.looks_english(s):
            texts.append(s)

    featured = catalog.get("featured")
    if isinstance(featured, list):
        for p in featured:
            if not isinstance(p, dict):
                continue
            add(p.get("description"))
            kws = p.get("keywords")
            if isinstance(kws, list):
                for k in kws:
                    add(k)
    categories = catalog.get("categories")
    if isinstance(categories, list):
        for c in categories:
            if not isinstance(c, dict):
                continue
            add(c.get("en"))
            items = c.get("items")
            if isinstance(items, list):
                for p in items:
                    if isinstance(p, dict):
                        add(p.get("description"))
    seen = set()
    out = []
    for t in texts:
        if t not in seen:
            seen.add(t)
            out.append(t)
    return out


def clean_poisoned(texts=None):
    """Full scan: remove every cache entry that is not a valid translation.

    `texts` is accepted for backwards compatibility but ignored: keys are md5
    hashes of source strings, so a value-based full scan is the only reliable
    way to catch poisoned entries from any source.
    """
    try:
        with tr.cache_lock():
            cache = tr._load()
            bad = [k for k, v in list(cache.items()) if not tr._valid_cached_value(v)]
            for k in bad:
                del cache[k]
            if bad:
                tr._save(cache)
            return len(bad)
    except tr.CacheCorruptError as ex:
        print("cleanup aborted:", ex, file=sys.stderr)
        return 0
    except Exception as ex:
        print("cleanup failed:", ex, file=sys.stderr)
        return 0


def main():
    try:
        catalog = json.loads(CATALOG.read_text("utf-8"))
    except Exception as ex:
        print("no catalog:", ex, file=sys.stderr)
        return
    texts = collect(catalog)
    removed = clean_poisoned()
    if removed:
        print("cleaned %d poisoned cache entries (will retry)" % removed, flush=True)
    try:
        cache = tr._cache_snapshot()
    except tr.CacheCorruptError as ex:
        print("warmup aborted:", ex, file=sys.stderr)
        return
    except Exception as ex:
        print("warmup cache read failed:", ex, file=sys.stderr)
        return
    todo = [t for t in texts if hashlib.md5(t.encode("utf-8")).hexdigest() not in cache]
    print("warmup: %d unique, %d pending, budget=%d" % (len(texts), len(todo), MAX_PER_RUN), flush=True)
    done = fails = 0
    for t in todo[:MAX_PER_RUN]:
        k = hashlib.md5(t.encode("utf-8")).hexdigest()
        try:
            tr.translate(t)
            after = tr._cache_snapshot()
        except Exception as ex:
            print("  translate error:", ex, file=sys.stderr)
            after = {}
        if tr._cached_value(after, k, t) is not None:
            done += 1
            fails = 0
        else:
            fails += 1
            if fails >= CONSEC_FAIL_LIMIT:
                print("  stopping: %d consecutive failures (quota/endpoint down); retry next run" % fails, flush=True)
                break
        if done and done % 20 == 0:
            print("  warmed %d strings" % done, flush=True)
    try:
        total = len(tr._cache_snapshot())
    except Exception:
        total = -1
    print("warmup done: translated=%d, cache_total=%d" % (done, total), flush=True)


if __name__ == "__main__":
    main()
