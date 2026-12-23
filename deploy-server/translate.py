#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Server-side translation with persistent cache (stdlib only, no deps).

Tries several keyless translation sources, caches every successful result to
translations.json keyed by md5(text), so a given English string is translated
at most once — after that it is served from disk forever. This sidesteps
per-day free quotas (MyMemory) and flaky endpoints: only the first translation
of each unique string needs the network.

Concurrency:
  * One process-wide BoundedSemaphore in server.py limits in-flight /translate
    requests; network calls here never hold the cache lock.
  * A cross-process file lock protects every load -> modify -> save cycle, so
    server.py and warmup.py (different processes) cannot lose each other's keys.
  * Per-key single-flight dedupes concurrent misses inside one process.
"""
import contextlib
import hashlib
import html
import json
import os
import random
import re
import shutil
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent
CACHE = ROOT / "translations.json"
LOCK_FILE = ROOT / ".translations.lock"
UA = {"User-Agent": "Mozilla/5.0 (compatible; dsh-my-market/1.0)", "Accept": "*/*"}

_LOCK_TIMEOUT = 20.0       # max seconds to wait for the cross-process cache lock
_STALE_LOCK_SECONDS = 120  # lock file older than this with a dead owner is stale
_SINGLEFLIGHT_WAIT = 30.0  # max seconds a duplicate key waits for the owner
_HTTP_TIMEOUT = 8.0
_HTTP_RETRIES = 1          # one bounded retry on 429/5xx/timeout
_RETRY_CAP = 4.0           # never sleep longer than 4s for a backoff

_CJK_RE = re.compile(r"[\u4e00-\u9fff]")
_EN_WORD_RE = re.compile(r"\b[A-Za-z]{2,}\b")
_HTML_TAG_RE = re.compile(r"<\s*/?\s*[A-Za-z][^>]*>")
_TECH_TOKEN_RE = re.compile(r"^[A-Za-z0-9_./:+\-]{1,40}$")
# MyMemory / proxy error strings that are NOT translations.
_ERROR_MARKERS = (
    "MYMEMORY WARNING", "MYMEMORY ERROR", "MYMEMORY QUERY",
    "QUOTA", "LIMIT", "TOO MANY REQUESTS", "RATE LIMIT",
    "BAD REQUEST", "INVALID", "UNAVAILABLE", "API ERROR", "ERROR:",
)

_THREAD_LOCK = threading.RLock()
_INFLIGHT = {}
_INFLIGHT_GUARD = threading.Lock()


class CacheCorruptError(RuntimeError):
    """Raised when an existing cache file cannot be parsed; never overwrite it."""


def _acquire_fd(fd):
    if hasattr(os, "fcntl") and hasattr(os.fcntl, "flock"):
        import fcntl
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    else:  # Windows fallback: msvcrt byte-range lock (released on process exit)
        import msvcrt
        os.lseek(fd, 0, os.SEEK_SET)
        msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)


def _release_fd(fd):
    if hasattr(os, "fcntl") and hasattr(os.fcntl, "flock"):
        import fcntl
        fcntl.flock(fd, fcntl.LOCK_UN)
    else:
        import msvcrt
        os.lseek(fd, 0, os.SEEK_SET)
        try:
            msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
        except OSError:
            pass


def _pid_alive(pid):
    if pid <= 0:
        return False
    if hasattr(os, "kill"):
        try:
            os.kill(pid, 0)
            return True
        except OSError as ex:
            return getattr(ex, "errno", None) == 1  # EPERM means alive
    return True  # cannot tell on Windows: don't declare stale


def _lock_is_stale():
    """Best-effort detection of an abandoned lock (dead owner + old mtime)."""
    try:
        age = time.time() - LOCK_FILE.stat().st_mtime
        if age < _STALE_LOCK_SECONDS:
            return False
        content = LOCK_FILE.read_text("utf-8", "replace").strip()
        pid = int(content.split()[0])
        return not _pid_alive(pid)
    except Exception:
        return False


@contextlib.contextmanager
def cache_lock(timeout=_LOCK_TIMEOUT):
    """Cross-process exclusive lock around cache load -> modify -> save.

    Uses the same lock file from server.py and warmup.py. Retries with a short
    sleep until timeout; breaks one stale (abandoned) lock file if detectable.
    """
    with _THREAD_LOCK:
        fd = os.open(str(LOCK_FILE), os.O_CREAT | os.O_RDWR, 0o644)
        acquired = False
        broke_stale = False
        try:
            deadline = time.monotonic() + timeout
            while True:
                try:
                    _acquire_fd(fd)
                    acquired = True
                    break
                except (BlockingIOError, OSError):
                    if time.monotonic() >= deadline:
                        if not broke_stale and _lock_is_stale():
                            broke_stale = True
                            try:
                                LOCK_FILE.unlink()
                            except OSError:
                                pass
                            fd = os.open(str(LOCK_FILE), os.O_CREAT | os.O_RDWR, 0o644)
                            deadline = time.monotonic() + min(timeout, 2.0)
                            continue
                        raise TimeoutError("translation cache lock busy")
                    time.sleep(0.05)
            # Record owner pid + timestamp to make stale detection possible.
            try:
                os.ftruncate(fd, 0)
                os.lseek(fd, 0, os.SEEK_SET)
                os.write(fd, ("%d %.0f\n" % (os.getpid(), time.time())).encode("ascii"))
            except OSError:
                pass
            try:
                yield
            finally:
                if acquired:
                    _release_fd(fd)
        finally:
            try:
                os.close(fd)
            except OSError:
                pass


def _backup_corrupt(reason):
    """Preserve a damaged cache file once per version before aborting the write."""
    try:
        # Key by content identity so repeated requests on the same corrupt file
        # reuse one backup instead of filling the disk.
        st = CACHE.stat()
        stamp = "%d-%d-%d" % (int(st.st_mtime), st.st_size, st.st_ino)
        dst = CACHE.with_name("translations.corrupt-%s.json" % stamp)
        if not dst.exists():
            shutil.copy2(str(CACHE), str(dst))
        print("translation cache corrupt (%s); backed up to %s" % (reason, dst), file=sys.stderr)
    except Exception as ex:
        print("translation cache corrupt (%s); backup failed: %s" % (reason, ex), file=sys.stderr)


def _load():
    """Return the cache dict, or {} when no file exists yet.

    A file that exists but is unreadable / invalid JSON / not a dict raises
    CacheCorruptError after backing up the original. Callers must NOT replace it
    with an empty dict.
    """
    try:
        raw = CACHE.read_text("utf-8")
    except FileNotFoundError:
        return {}
    except Exception as ex:
        _backup_corrupt(ex)
        raise CacheCorruptError("cannot read %s: %s" % (CACHE, ex))
    try:
        obj = json.loads(raw)
    except Exception as ex:
        _backup_corrupt(ex)
        raise CacheCorruptError("invalid JSON: %s" % ex)
    if not isinstance(obj, dict):
        _backup_corrupt("root is %s, not object" % type(obj).__name__)
        raise CacheCorruptError("cache root is not an object")
    return obj


def _save(cache):
    """Atomically replace the cache file; caller must hold cache_lock()."""
    if not isinstance(cache, dict):
        raise ValueError("cache must be a dict")
    fd, tmpname = tempfile.mkstemp(prefix="translations-", suffix=".tmp", dir=str(ROOT))
    try:
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                fd = -1  # fd ownership transferred to the file object
                json.dump(cache, f, ensure_ascii=False)
                f.flush()
                os.fsync(f.fileno())
        except Exception:
            if fd >= 0:
                os.close(fd)
            raise
        os.chmod(tmpname, 0o644)  # readable by a service running as another user
        os.replace(tmpname, CACHE)
    finally:
        if os.path.exists(tmpname):
            os.unlink(tmpname)


def looks_english(s):
    """Rough check for a translatable English string (min letters + word boundaries)."""
    if not isinstance(s, str) or not s.strip():
        return False
    letters = sum(1 for c in s if ("A" <= c <= "Z") or ("a" <= c <= "z"))
    if letters < 3:
        return False
    if not _EN_WORD_RE.search(s):
        return False
    return not _CJK_RE.search(s)


def _valid_cached_value(out):
    """Value-only sanity check for a cached translation (no source text needed)."""
    if not isinstance(out, str) or not out.strip():
        return False
    out = html.unescape(out).strip()
    upper = out.upper()
    if any(marker in upper for marker in _ERROR_MARKERS):
        return False
    if _HTML_TAG_RE.search(out):
        return False
    if _CJK_RE.search(out):
        return True
    # Narrow exception for PDF / pure technical tokens.
    return bool(_TECH_TOKEN_RE.match(out))


def _valid_translation(out, text):
    """Reject unescaped HTML, upstream error text, and fake (English) echoes."""
    if not _valid_cached_value(out):
        return False
    out = html.unescape(out).strip()
    if out == text.strip():
        return False
    if _CJK_RE.search(out):
        return True
    # Non-CJK exception only when source is a single technical token and result
    # is not just an English echo of that token.
    src = text.strip()
    return bool(_TECH_TOKEN_RE.match(src) and not looks_english(out) and out.lower() != src.lower())


def _retry_after(ex):
    """Parse Retry-After into seconds, capped at _RETRY_CAP."""
    try:
        h = ex.headers.get("Retry-After", "") if isinstance(ex, urllib.error.HTTPError) else ""
        try:
            return min(_RETRY_CAP, max(0.0, float(h)))
        except (TypeError, ValueError):
            pass
        from email.utils import parsedate_to_datetime
        dt = parsedate_to_datetime(h)
        if dt:
            from datetime import datetime as _dt, timezone as _tz
            now = _dt.now(_tz.utc)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=_tz.utc)
            return min(_RETRY_CAP, max(0.0, (dt - now).total_seconds()))
    except Exception:
        pass
    return 0.0


def _get(url, timeout=_HTTP_TIMEOUT, retries=_HTTP_RETRIES):
    """Fetch with one bounded retry on 429/5xx/timeout; quota errors switch source."""
    last = None
    for attempt in range(retries + 1):
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as ex:
            last = ex
            try:
                body = ex.read().decode("utf-8", "replace").upper()
            except Exception:
                body = ""
            quota_hit = (ex.code == 429 or "QUOTA" in body or "LIMIT" in body)
            if quota_hit or (ex.code < 500 and ex.code != 408) or attempt >= retries:
                raise
            wait = _retry_after(ex) or min(_RETRY_CAP, 2 ** (attempt + 1))
            time.sleep(min(_RETRY_CAP, wait + random.uniform(0, 0.3)))
        except (urllib.error.URLError, TimeoutError, OSError) as ex:
            last = ex
            if attempt >= retries:
                raise
            time.sleep(min(_RETRY_CAP, 2 ** (attempt + 1)) + random.uniform(0, 0.3))
    raise last


def _fetch_translation(text):
    """Return a validated Chinese translation, or '' if both sources fail."""
    q = urllib.parse.quote(text[:500])
    out = ""
    # Source 1: MyMemory (may be quota-limited)
    try:
        j = json.loads(_get("https://api.mymemory.translated.net/get?q=%s&langpair=en|zh-CN" % q))
        if isinstance(j, dict):
            resp = j.get("responseData")
            t = resp.get("translatedText", "") if isinstance(resp, dict) else ""
            if str(j.get("responseStatus", 200)) in ("403", "429"):
                raise RuntimeError("mymemory quota/status rejected")
            if _valid_translation(t, text):
                out = html.unescape(t).strip()
    except Exception as ex:
        print("mymemory failed:", ex, file=sys.stderr)
    # Source 2: Google translate unofficial (works on many cloud IPs)
    if not out:
        try:
            arr = json.loads(_get("https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=zh-CN&dt=t&q=%s" % q))
            parts = arr[0] if isinstance(arr, list) and arr and isinstance(arr[0], list) else []
            t = "".join(p[0] for p in parts if isinstance(p, list) and p and isinstance(p[0], str))
            if _valid_translation(t, text):
                out = html.unescape(t).strip()
        except Exception as ex:
            print("google failed:", ex, file=sys.stderr)
    return out


def _cached_value(cache, key, text):
    """Return a valid cached translation, or None on miss / poisoned entry."""
    val = cache.get(key)
    if _valid_translation(val, text):
        return html.unescape(val).strip()
    return None


def _cache_snapshot():
    """Read the cache under the shared cross-process lock; may raise CacheCorruptError."""
    with cache_lock():
        return _load()


def translate(text):
    """Return translated Chinese text (or original on total failure)."""
    if not isinstance(text, str) or not text.strip():
        return text
    if not looks_english(text):
        return text
    key = hashlib.md5(text.encode("utf-8")).hexdigest()
    try:
        with cache_lock():
            cache = _load()
        hit = _cached_value(cache, key, text)
        if hit is not None:
            return hit
    except CacheCorruptError as ex:
        print("translation aborted:", ex, file=sys.stderr)
        return text
    except Exception as ex:
        print("translation cache lock failed:", ex, file=sys.stderr)
        return text

    # Per-key single-flight: network calls run OUTSIDE the global cache lock.
    with _INFLIGHT_GUARD:
        event = _INFLIGHT.get(key)
        owner = event is None
        if owner:
            event = threading.Event()
            _INFLIGHT[key] = event
    if not owner:
        event.wait(_SINGLEFLIGHT_WAIT)
        try:
            with cache_lock():
                cache = _load()
            hit = _cached_value(cache, key, text)
            if hit is not None:
                return hit
        except CacheCorruptError as ex:
            print("translation aborted:", ex, file=sys.stderr)
            return text
        except Exception as ex:
            print("translation cache lock failed:", ex, file=sys.stderr)
            return text
        # The owner failed; fall through and try this caller once.

    try:
        out = _fetch_translation(text)
        if not _valid_translation(out, text):
            return text
        # Merge with the freshest disk state under the cross-process lock.
        with cache_lock():
            fresh = _load()
            fresh[key] = out
            _save(fresh)
        return out
    except CacheCorruptError as ex:
        print("translation write aborted:", ex, file=sys.stderr)
        return text
    except Exception as ex:
        print("translation cache write failed:", ex, file=sys.stderr)
        return text
    finally:
        if owner:
            with _INFLIGHT_GUARD:
                _INFLIGHT.pop(key, None)
            event.set()


if __name__ == "__main__":
    for arg in sys.argv[1:]:
        print(translate(arg))
