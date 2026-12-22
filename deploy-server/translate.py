#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Server-side translation with persistent cache (stdlib only, no deps).

Tries several keyless translation sources, caches every successful result to
translations.json keyed by md5(text), so a given English string is translated
at most once — after that it is served from disk forever. This sidesteps
per-day free quotas (MyMemory) and flaky endpoints: only the first translation
of each unique string needs the network.
"""
import hashlib
import json
import sys
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent
CACHE = ROOT / "translations.json"
UA = {"User-Agent": "Mozilla/5.0 (compatible; dsh-my-market/1.0)", "Accept": "*/*"}
import threading
import tempfile
import os
_WRITE_LOCK = threading.RLock()  # re-entrant: translate() holds it and calls _save()


def _load():
    try:
        return json.loads(CACHE.read_text("utf-8"))
    except Exception:
        return {}


def _save(cache):
    # server.py runs ThreadingHTTPServer: concurrent /translate calls can write
    # the cache at once. Use a lock + unique temp file so writes never clobber.
    with _WRITE_LOCK:
        # Full overwrite. Callers that add keys must load+merge while holding the
        # lock (see translate()); callers that DELETE keys (clean_poisoned) rely on
        # this exact overwrite semantics. Merging inside _save would resurrect keys.
        fd, tmpname = tempfile.mkstemp(prefix="translations-", suffix=".tmp", dir=str(ROOT))
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(cache, f, ensure_ascii=False)
            os.chmod(tmpname, 0o644)  # readable by a service running as another user
            os.replace(tmpname, CACHE)
        finally:
            if os.path.exists(tmpname):
                os.unlink(tmpname)


def looks_english(s):
    if not isinstance(s, str) or not s.strip():
        return False
    has_en = any(("A" <= c <= "Z") or ("a" <= c <= "z") for c in s)
    has_zh = any("\u4e00" <= c <= "\u9fff" for c in s)
    return has_en and not has_zh


def _get(url, timeout=8):
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read().decode("utf-8", "replace")


def translate(text):
    """Return translated Chinese text (or original on total failure)."""
    if not isinstance(text, str) or not text.strip():
        return text
    if not looks_english(text):
        return text
    key = hashlib.md5(text.encode("utf-8")).hexdigest()
    # Hold the re-entrant lock across check→translate→write so two concurrent
    # requests for the same key don't both hit the network / lose each other's writes.
    with _WRITE_LOCK:
        cache = _load()
        if key in cache:
            return cache[key]
        q = urllib.parse.quote(text[:500])
        out = ""
        # Source 1: MyMemory (may be quota-limited)
        try:
            j = json.loads(_get("https://api.mymemory.translated.net/get?q=%s&langpair=en|zh-CN" % q))
            t = (j.get("responseData") or {}).get("translatedText", "")
            if t and not t.upper().startswith("MYMEMORY WARNING") and t.strip() != text.strip():
                out = t
        except Exception as ex:
            print("mymemory failed:", ex, file=sys.stderr)
        # Source 2: Google translate unofficial (works on many cloud IPs)
        if not out:
            try:
                arr = json.loads(_get("https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=zh-CN&dt=t&q=%s" % q))
                parts = arr[0] if isinstance(arr, list) and arr else []
                t = "".join(p[0] for p in parts if isinstance(p, list) and p and isinstance(p[0], str))
                if t and t.strip() != text.strip():
                    out = t
            except Exception as ex:
                print("google failed:", ex, file=sys.stderr)
        # Only cache successful translations. Never cache the original (a "fake"
        # translation) — that would poison the entry and stop future retries.
        if out:
            # Merge with the freshest disk state before writing (warmup may be a
            # separate process); the lock is re-entrant so _save() is safe here.
            fresh = _load()
            fresh[key] = out
            _save(fresh)
            return out
        return text


def translate_many(texts):
    """Batch translate; caches each. Returns list aligned with input."""
    cache = _load()
    result = []
    for text in texts:
        s = text if isinstance(text, str) else ""
        if not s.strip() or not looks_english(s):
            result.append(s); continue
        key = hashlib.md5(s.encode("utf-8")).hexdigest()
        if key in cache:
            result.append(cache[key]); continue
        result.append(translate(s))
        cache = _load()
    return result


if __name__ == "__main__":
    for arg in sys.argv[1:]:
        print(translate(arg))
