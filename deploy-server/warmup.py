#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Pre-warm the translation cache from catalog.json (quota-aware).

Cron runs this periodically. Each run translates at most MAX_PER_RUN strings so
it never burns the whole daily free quota at once; over a few days the whole
catalog gets warmed. Also cleans up poisoned cache entries (value == original
English, written by an older buggy version) so they get retried. Stops early
after consecutive translation failures (quota exhausted / endpoint down).
"""
import json
import sys
import hashlib
import os
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
try:
    import translate as tr
except Exception as ex:
    print("cannot import translate.py: %s" % ex, file=sys.stderr)
    sys.exit(1)

CATALOG = ROOT / "catalog.json"
def _warm_budget():
    try:
        v = int(os.environ.get("WARM_MAX", "70"))
        return v if 1 <= v <= 1000 else 70
    except (TypeError, ValueError):
        return 70
MAX_PER_RUN = _warm_budget()                             # per-run budget (daily quota ~80)
CONSEC_FAIL_LIMIT = 3                                    # stop after N failures in a row


def collect(catalog):
    texts = []
    def add(s):
        if isinstance(s, str) and s.strip() and tr.looks_english(s):
            texts.append(s)
    for p in catalog.get("featured", []):
        add(p.get("description"))
        for k in (p.get("keywords") or []):
            add(k)
    for c in catalog.get("categories", []):
        for p in (c.get("items") or []):
            add(p.get("description"))
        add(c.get("en"))
    seen = set(); out = []
    for t in texts:
        if t not in seen:
            seen.add(t); out.append(t)
    return out


def clean_poisoned(texts):
    """Remove cache entries whose value equals the original English (old bug)."""
    cache = tr._load()
    removed = 0
    for t in texts:
        k = hashlib.md5(t.encode("utf-8")).hexdigest()
        if k in cache and cache[k] == t:
            del cache[k]; removed += 1
    if removed:
        tr._save(cache)
    return removed


def main():
    try:
        catalog = json.loads(CATALOG.read_text("utf-8"))
    except Exception as ex:
        print("no catalog:", ex, file=sys.stderr); return
    texts = collect(catalog)
    removed = clean_poisoned(texts)
    if removed:
        print("cleaned %d poisoned cache entries (will retry)" % removed, flush=True)
    cache = tr._load()
    todo = [t for t in texts if hashlib.md5(t.encode("utf-8")).hexdigest() not in cache]
    print("warmup: %d unique, %d pending, budget=%d" % (len(texts), len(todo), MAX_PER_RUN), flush=True)
    done = fails = 0
    for t in todo[:MAX_PER_RUN]:
        k = hashlib.md5(t.encode("utf-8")).hexdigest()
        tr.translate(t)
        after = tr._load()
        if k in after and after[k] != t:
            done += 1; fails = 0
        else:
            fails += 1
            if fails >= CONSEC_FAIL_LIMIT:
                print("  stopping: %d consecutive failures (quota/endpoint down); retry next run" % fails, flush=True)
                break
        if done and done % 20 == 0:
            print("  warmed %d strings" % done, flush=True)
    print("warmup done: translated=%d, cache_total=%d" % (done, len(tr._load())), flush=True)


if __name__ == "__main__":
    main()
