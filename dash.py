#!/usr/bin/env python3
"""Splash Engine dashboard backend.

Stdlib-only local proxy (127.0.0.1:8280) in front of the Splash inference
engine (127.0.0.1:8200). Serves a single static page plus two API routes:

  GET /            -> static files (index.html, app.js)
  GET /api/status  -> proxies /status from the engine, injecting the bearer
                      key from $SPLASH_API_KEY when set (never sent to the
                      browser; an engine without auth needs none),
                      2 s cache, reduced payload. Emits an explicit
                      engine_down / auth state when the engine is bad.
  GET /api/log     -> Server-Sent Events stream following
                      ~/Library/Logs/splash/splash.{out,err}.log
                      (incremental, rotation-safe). ?since=tail:N replays the
                      last N buffered lines, then streams.

The API key is read from the environment only. Nothing that contains the key
is ever written to a client response.

Log-following semantics (verified on this box, 2026-09-24):
  launchd holds the log FDs open. newsyslog (/etc/newsyslog.d/splash.conf,
  1 MB trigger, 7 x bzip2) rotates by RENAME: splash.out.log ->
  splash.out.log.1 (+ older ones compressed), then touches an empty fresh
  splash.out.log. The ENGINE keeps writing to the renamed file (its FD is
  still open) for hours — a probe confirmed the touched fresh file stayed
  empty for 70 s while the renamed one grew. Therefore the follower tracks
  the *live file by content*: among the non-compressed siblings
  splash.out.log*, the one with the newest (mtime, size) that holds content.
  A plain path-follower would follow the empty fresh file after a rotation
  and miss every engine line until the engine restarts. The follower
  re-targets when the engine restarts and writes a fresh base-named file,
  draining the old file first, and emits a "rotation" SSE marker.
"""
import os
import re
import sys
import json
import time
import uuid
import glob
import queue
import plistlib
import subprocess
import threading
import argparse
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

# --------------------------------------------------------------------------
# Configuration
# --------------------------------------------------------------------------
BIND_HOST = "127.0.0.1"          # binding constraint: localhost only
BIND_PORT = 8280
ENGINE_HOST = "127.0.0.1"
ENGINE_PORT = 8200
ENGINE_PATH = "/status"
API_KEY = os.environ.get("SPLASH_API_KEY", "")
LOG_DIR = os.path.expanduser("~/Library/Logs/splash")
LOG_OUT = os.path.join(LOG_DIR, "splash.out.log")
LOG_ERR = os.path.join(LOG_DIR, "splash.err.log")
STATIC_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static")
LOG_BUFFER_MAX = 5000            # in-memory line cap (spec: 5,000)
STATUS_CACHE_TTL = 2.0           # seconds (spec: 2 s cache)
ENGINE_TIMEOUT = 5.0             # seconds per /status fetch
TAIL_TICK = 0.5                  # seconds between log-file polls


# --------------------------------------------------------------------------
# Log following
# --------------------------------------------------------------------------
class FileTail:
    """Follows the *live* file of one logical log stream (out or err).

    Resolves the live file by content each tick (see module docstring),
    follows it by inode, drains the old file on re-target, and survives
    in-place truncation. Never re-reads the whole file on each poll.
    """

    def __init__(self, name, base):
        self.name = name
        self.base = base
        self.dir = os.path.dirname(base)
        self.stem = os.path.basename(base)
        self.fh = None          # Optional[BinaryIO]; None until open()
        self.inode = None       # Optional[int]
        self.path = None        # Optional[str]
        self.offset = 0
        self.partial = b""

    # -- file discovery ----------------------------------------------------
    def _candidates(self):
        """(mtime, size, ino, path) for every non-compressed sibling."""
        out = []
        for p in glob.glob(os.path.join(self.dir, self.stem + "*")):
            if p.endswith((".bz2", ".gz")):
                continue
            try:
                st = os.stat(p)
            except OSError:
                continue
            if not os.path.isfile(p):
                continue
            out.append((st.st_mtime, st.st_size, st.st_ino, p))
        return out

    def resolve_live(self, require_content=True):
        """Path of the file the engine is currently writing to (or None)."""
        cands = self._candidates()
        if not cands:
            return None
        # newest (mtime, size) wins; the renamed, still-growing file beats
        # the freshly touched (empty) base after a newsyslog rotation.
        _, size, _, path = max(cands, key=lambda t: (t[0], t[1]))
        if require_content and size == 0:
            return None
        return path

    # -- handle management -------------------------------------------------
    def open(self, path, from_end=True):
        if self.fh is not None:
            try:
                self.fh.close()
            except OSError:
                pass
            self.fh = None
        try:
            f = open(path, "rb")
        except OSError:
            self.path = None
            self.inode = None
            return False
        st = os.fstat(f.fileno())
        self.inode = st.st_ino
        self.path = path
        if from_end:
            f.seek(0, os.SEEK_END)
        self.offset = f.tell()
        self.partial = b""
        self.fh = f
        return True

    def _read_handle(self):
        """Read all currently-available bytes from the open handle; return
        complete lines. Keeps self.partial as the in-flight fragment."""
        if self.fh is None:
            return []
        try:
            data = self.fh.read()
        except OSError:
            return []
        if not data:
            return []
        self.offset += len(data)
        buf = self.partial + data
        lines = buf.split(b"\n")
        self.partial = lines.pop()  # trailing fragment (incomplete line)
        out = []
        for ln in lines:
            s = ln.decode("utf-8", "replace").rstrip("\r")
            if s:
                out.append(s)
        return out

    # -- main tick ----------------------------------------------------------
    def read_new(self):
        """Return (lines, events) since the last tick.

        events: list of ("truncated", base) or ("reopened", from_base, to_base).
        """
        lines = []
        events = []
        if self.fh is None:
            live = self.resolve_live(require_content=False) or self.base
            if not self.open(live, from_end=False):
                return [], events
        # in-place truncation (size < offset, same inode): do NOT re-read the
        # tail we may already have emitted — resume from the new EOF instead.
        try:
            st = os.stat(self.path) if self.path else None
        except OSError:
            st = None
        if (st is not None and self.path and self.fh is not None
                and st.st_ino == self.inode and st.st_size < self.offset):
            self.fh.seek(0, os.SEEK_END)
            self.offset = self.fh.tell()
            self.partial = b""
            events.append(("truncated", self.name))
        # live-file re-resolution (engine restart writes a fresh base file)
        live = self.resolve_live(require_content=True)
        if live is not None:
            try:
                live_ino = os.stat(live).st_ino
            except OSError:
                live_ino = None
            if live_ino is not None and live_ino != self.inode:
                if self.fh is not None:
                    lines.extend(self._read_handle())  # drain old file
                    try:
                        self.fh.close()
                    except OSError:
                        pass
                    self.fh = None
                old = os.path.basename(self.path) if self.path else self.name
                if self.open(live, from_end=False):
                    events.append(
                        ("reopened", old, os.path.basename(live)))
        if self.fh is not None:
            lines.extend(self._read_handle())
        return lines, events

    @staticmethod
    def read_last_n(path, n):
        """One-shot read of the last n lines (used to seed the buffer)."""
        try:
            with open(path, "rb") as f:
                data = f.read()
        except OSError:
            return []
        lines = [ln.decode("utf-8", "replace").rstrip("\r")
                 for ln in data.split(b"\n")]
        lines = [ln for ln in lines if ln]
        return lines[-n:] if n > 0 else []


class LogBroadcaster:
    """Holds a bounded buffer of recent log lines and fans new lines out to
    every connected SSE client."""

    def __init__(self, sources, maxlen=LOG_BUFFER_MAX):
        self.sources = sources  # list of FileTail
        self.maxlen = maxlen
        self._buf = []
        self._clients = {}
        self._lock = threading.Lock()

    def _cap(self):
        if len(self._buf) > self.maxlen:
            self._buf = self._buf[-self.maxlen:]

    def broadcast(self, item):
        with self._lock:
            self._buf.append(item)
            self._cap()
            clients = list(self._clients.values())
        for q in clients:
            try:
                q.put_nowait(item)
            except queue.Full:
                try:  # slow client: drop its oldest, keep the new
                    q.get_nowait()
                    q.put_nowait(item)
                except Exception:
                    pass

    def add_client_seeded(self, n):
        """Register a client and, under the same lock, snapshot the last n
        buffered lines. No gap and no overlap with subsequent broadcasts."""
        q = queue.Queue(maxsize=1000)
        cid = uuid.uuid4().hex
        with self._lock:
            self._clients[cid] = q
            seed = list(self._buf[-n:]) if n > 0 else []
        return cid, q, seed

    def remove_client(self, cid):
        with self._lock:
            self._clients.pop(cid, None)


TAILER = None  # populated in main()


# --------------------------------------------------------------------------
# Engine version resolution (t_6272b67f)
# --------------------------------------------------------------------------
# The engine's /status payload carries NO version field — only
# identity.cache.build_id. The only available version source is the
# installed binary: `splash --version` -> "Splash 1.5.0".
#
# Semantics (Rick-directed, 2026-11-09): build_id is the RUNNING engine's
# self-identity; `splash --version` reads the binary ON DISK. After a
# `brew upgrade` they diverge until the engine restarts, so we deliberately
# re-read only when the running engine has actually changed (build_id
# differs) — NOT on a pure timer (would report the installed version as if
# running) and NOT on PID change (redundant, and false-triggers on
# same-binary restarts). The dash process is long-lived (it has spanned
# multiple engine upgrades without a restart), so a startup-only check
# would go stale immediately; this per-poll trigger + cache keeps the hot
# path subprocess-free.
SPLASH_BIN = os.environ.get("SPLASH_BIN", "/opt/homebrew/bin/splash")
VERSION_TIMEOUT = 5.0            # seconds for the `splash --version` subprocess
VERSION_TTL = 6 * 3600.0         # seconds — stale-check fallback (see below)

_VERSION_CACHE = {"build_id": None, "version": None, "checked_at": 0.0}
_VERSION_LOCK = threading.Lock()


def run_splash_version():
    """Run `splash --version`; return the version token ("1.5.0") or None.

    None on any failure: missing binary, non-zero exit, timeout, or
    unparseable output. Never raises — callers are on the /api/status path
    and the endpoint must keep serving."""
    try:
        proc = subprocess.run([SPLASH_BIN, "--version"],
                              capture_output=True, text=True,
                              timeout=VERSION_TIMEOUT)
    except Exception:
        return None
    if proc.returncode != 0:
        return None
    m = re.search(r"Splash\s+(\S+)", proc.stdout or "")
    return m.group(1) if m else None


def resolve_engine_version(build_id):
    """Best-known engine version for the given running build_id.

    Re-runs run_splash_version() only when:
      (a) build_id differs from the cached build_id — the running engine
          has actually changed (the empty cache on the first poll counts
          as a difference, so the first poll seeds it);
      (b) no version has ever been obtained (cache version is None — the
          previous check never succeeded -> retry);
      (c) the last check is older than VERSION_TTL (fallback: insurance
          for a pathological same-build_id upgrade, and the retry path for
          a transient subprocess failure).
    Otherwise the cached version is emitted — no subprocess on the hot
    path.

    A failed check KEEPS the previously cached version (emitting None only
    when no check has ever succeeded) and re-anchors checked_at, so the
    next retry waits out the TTL. An absent build_id (engine down / auth
    failure / payload without identity) leaves the cache untouched and
    emits the last-known version. Never raises.
    """
    with _VERSION_LOCK:
        if build_id is None:
            return _VERSION_CACHE["version"]
        if _VERSION_CACHE["build_id"] != build_id:
            need = True                          # (a) running engine changed
        else:
            need = (_VERSION_CACHE["version"] is None      # (b) retry
                    or time.time() - _VERSION_CACHE["checked_at"] > VERSION_TTL)
        if not need:
            return _VERSION_CACHE["version"]
        v = run_splash_version()
        if v is not None:
            _VERSION_CACHE["version"] = v
        _VERSION_CACHE["checked_at"] = time.time()
        _VERSION_CACHE["build_id"] = build_id
        return _VERSION_CACHE["version"]


# --------------------------------------------------------------------------
# Status proxy (2 s cache + explicit down/auth states)
# --------------------------------------------------------------------------
class StatusProxy:
    """Caches /status for STATUS_CACHE_TTL seconds. Returns a dict:
      {"ok": True,  "payload": {...reduced json...}}
      {"ok": False, "payload": {"code": "engine_down" | "auth", "detail": str}}

    Uses http.client (Host-first, no Accept-Encoding) — validated reliable
    against this engine (60/60 HTTP 200 in testing). The engine has been
    observed to return a sporadic one-off 401 while perfectly healthy, so a
    401/403 is retried once after 1 s; only two consecutive 401/403s are
    surfaced as an "auth" (SPLASH_API_KEY mismatch) state. A single transient
    401 costs one poll cycle and shows nothing.

    The browser never receives the key; it travels only in the backend's
    outgoing request to the engine.
    """

    def __init__(self, host=ENGINE_HOST, port=ENGINE_PORT, path=ENGINE_PATH,
                 record=None):
        self.host = host
        self.port = port
        self.path = path
        # Optional engine record: a JSON file {"port": N, "key": "..."} that a
        # launcher rewrites each time it starts the engine (e.g. an oMLX
        # splash_path wrapper, see docs/omlx.md). Re-read on every request,
        # so the dashboard follows the engine across restarts and port moves.
        self.record = record
        self._cache = None      # (fetched_at, ok, payload)
        self._lock = threading.Lock()

    def _target(self):
        """(host, port, key) for the next request."""
        if self.record:
            with open(self.record, encoding="utf-8") as f:
                rec = json.load(f)
            return "127.0.0.1", int(rec["port"]), rec.get("key") or API_KEY
        return self.host, self.port, API_KEY

    def _request_once(self, host, port, key):
        conn = http.client.HTTPConnection(host, port, timeout=ENGINE_TIMEOUT)
        try:
            conn.putrequest("GET", self.path)
            if key:  # Splash.app's engine runs without a key
                conn.putheader("Authorization", "Bearer " + key)
            conn.putheader("Accept", "application/json")
            conn.endheaders()
            resp = conn.getresponse()
            return resp.status, resp.read()
        finally:
            try:
                conn.close()
            except Exception:
                pass

    def fetch(self):
        with self._lock:
            if self._cache is not None:
                fetched_at, ok, payload = self._cache
                if time.time() - fetched_at < STATUS_CACHE_TTL:
                    return dict(ok=ok, payload=payload)
            # Resolve the target before connecting: a missing/malformed
            # record is a file problem, not the engine being down — report
            # it as such, naming the file, and keep "engine unreachable" for
            # genuine connection failures. The record is re-read on every
            # fetch, so a transient state (oMLX startup race, deleted file)
            # clears itself on the next poll.
            try:
                host, port, key = self._target()
            except (OSError, ValueError, KeyError) as e:
                last = {"code": "record_error",
                        "detail": "engine record %s: %s: %s"
                                  % (self.record, type(e).__name__, e)}
                self._cache = (time.time(), False, last)
                return dict(ok=False, payload=last)
            last = None
            for attempt in (0, 1):
                try:
                    code, body = self._request_once(host, port, key)
                except Exception as e:
                    # connection refused / timeout / reset -> engine down
                    last = {"code": "engine_down",
                            "detail": "engine unreachable: %s"
                                      % type(e).__name__}
                    if attempt == 0:
                        time.sleep(0.5)
                    continue
                if code == 200:
                    try:
                        data = json.loads(body)
                    except Exception as e:
                        last = {"code": "engine_down",
                                "detail": "non-JSON /status body (%s)"
                                          % type(e).__name__}
                        break
                    self._cache = (time.time(), True, self.reduce(data))
                    return dict(ok=True, payload=self._cache[2])
                if code in (401, 403):
                    last = {"code": "auth",
                            "detail": "engine /status returned HTTP %d "
                                      "(retried once)" % code,
                            "key_sent": bool(key)}
                    if not key:
                        # no Authorization header went out at all: this 401
                        # is "no key sent", not a rejected key — say so
                        last["detail"] += " (no key was sent)"
                    if attempt == 0:
                        time.sleep(1.0)  # tolerate the known one-off 401
                    continue
                last = {"code": "engine_down",
                        "detail": "engine /status returned HTTP %d" % code}
                break
            self._cache = (time.time(), False, last)
            return dict(ok=False, payload=last)

    @staticmethod
    def reduce(data):
        """Trim identity.* noise (keep build_id — the header's hover
        tooltip) and other v1-ignored blobs, and add the resolved engine
        version, while keeping every panel-relevant field."""
        out = dict(data)
        identity = data.get("identity") or {}
        cache = identity.get("cache") or {}
        build_id = cache.get("build_id")
        out["identity"] = {"cache": {"build_id": build_id}, "stripped": True}
        out.pop("http", None)
        out.pop("images", None)
        out["engine_version"] = resolve_engine_version(build_id)
        out["populated_by"] = "splash-dash proxy"
        return out


# --------------------------------------------------------------------------
# HTTP handler
# --------------------------------------------------------------------------
REPO_DIR = os.path.dirname(os.path.abspath(__file__))
UPSTREAM_URL = "https://github.com/rickhuizinga/splash-dashboard"
UPDATE_INTERVAL = 6 * 3600       # seconds between background update checks
UPDATE_MIN_GAP = 60              # rate limit for ?refresh=1

RELEASE_TAG_RE = re.compile(r"^v(\d+)\.(\d+)\.(\d+)$")


def release_key(tag):
    """Sortable key for a release tag — exactly v<major>.<minor>.<patch>,
    e.g. v0.5.0 — or None for anything else. Anything looser is NOT a
    release: prerelease/build suffixes (v1.0.0-rc1, v1.0.0+build) are
    untested, short forms (v1, v1.0) are not this project's tag shape, and
    non-version names (main, v2-beta-foo) don't count either. The gate must
    only ever offer tested releases, so strict is deliberate."""
    m = RELEASE_TAG_RE.match(tag or "")
    if not m:
        return None
    return tuple(int(n) for n in m.groups())


def latest_release(tags):
    """Highest semver v* tag in an iterable of tag names, or None if it
    contains no release tag."""
    best, best_key = None, None
    for t in tags:
        k = release_key(t)
        if k is not None and (best_key is None or k > best_key):
            best, best_key = t, k
    return best


class UpdateChecker:
    """Is a new RELEASE available for this checkout?

    Release-driven (not push-driven): a read-only `git fetch --tags` of the
    origin (plus the default branch, for context), then compare the latest
    release — the highest semver `v*` tag the origin or a local tag provides
    — with the installed release, `git describe --tags --match 'v*'
    --abbrev=0 HEAD` (the newest v* tag that is an ancestor of HEAD; none
    when HEAD has no release ancestor). state is "update" only when the
    latest release is newer than the installed one; being behind `main` with
    no newer release stays "current". Runs at startup and every
    UPDATE_INTERVAL; the result is cached for GET /api/version.
    install() checks out the latest release tag (`git checkout --detach
    <tag>`) — never `main`, which may be untested WIP — only when it is
    safe: a newer release exists, no local edits to tracked files, and
    running under launchd, so exiting gets the tagged code started by
    KeepAlive.

    The git check itself is network I/O (~1 s on a good origin, up to ~90 s
    on a dead one), so it always runs on a background thread and no lock is
    held across it: GET /api/version returns the cached result immediately
    and starts a refresh in the background when one is due (the first check
    lands ~5 s after startup, exactly when the page opens). Only the install
    path — an explicit user action — waits for a check synchronously.
    """

    def __init__(self, repo_dir=REPO_DIR, enabled=True):
        self.repo_dir = repo_dir
        self.enabled = enabled
        self._lock = threading.Lock()
        self._last = ({"state": "unknown", "reason": "not checked yet"} if enabled
                      else {"state": "disabled", "reason": "update check disabled"})
        self._last["repo_url"] = self._repo_url()
        # Local-only (no network): the header can show the installed release
        # before the first background check has run.
        self._last["installed_version"] = self._installed_version()
        self._checked_at = 0.0      # when the current/latest check started
        self._last_done = 0.0       # when the latest check finished
        self._checking = False      # a git check is running in the background

    def _git(self, *args, timeout=20):
        env = dict(os.environ, GIT_TERMINAL_PROMPT="0", LC_ALL="C")
        try:
            r = subprocess.run(["git", "-C", self.repo_dir] + list(args),
                               capture_output=True, text=True, timeout=timeout, env=env)
            return r.returncode, r.stdout.strip(), r.stderr.strip()
        except (OSError, subprocess.SubprocessError) as e:
            return 1, "", str(e)

    # POSIX shells that may serve as the thin `/bin/bash -lc '…'` wrapper
    # launchd runs for a job: the wrapper exits with its (transitive) child,
    # so a descendant such as the dashboard is restarted by the job's
    # KeepAlive when it exits. Descendants of any other kind of long-lived
    # process (daemons, GUI apps) are NOT restarted when they exit.
    _WRAPPER_SHELLS = ("sh", "bash", "zsh", "dash", "ksh")

    @staticmethod
    def _ppid(pid):
        """Parent PID of pid (`ps` — there is no /proc on macOS), or None
        if the process is gone or ps fails."""
        try:
            r = subprocess.run(["ps", "-o", "ppid=", "-p", str(pid)],
                               capture_output=True, text=True, timeout=5)
        except (OSError, subprocess.SubprocessError):
            return None
        if r.returncode != 0:
            return None
        out = (r.stdout or "").strip()
        return int(out) if out.isdigit() else None

    @classmethod
    def _job_root(cls):
        """(pid, command) of the job's main process in our ancestry — the
        ancestor launchd ran directly, i.e. whose own ppid is 1 — or None if
        the ppid chain breaks before reaching launchd."""
        cur = os.getpid()
        for _ in range(64):
            parent = cls._ppid(cur)
            if parent is None or parent == cur:
                return None
            if parent == 1:
                break
            cur = parent
        else:
            return None
        try:
            r = subprocess.run(["ps", "-o", "command=", "-p", str(cur)],
                               capture_output=True, text=True, timeout=5)
        except (OSError, subprocess.SubprocessError):
            r = None
        cmd = (r.stdout or "").strip() if r is not None and r.returncode == 0 else ""
        return cur, cmd

    @staticmethod
    def _job_keepalive(pid):
        """True if the launchd job whose main process is `pid` has KeepAlive
        set — i.e. launchd restarts it (and, for a thin shell wrapper, its
        descendants with it) when it exits. Read-only and non-root:
        `launchctl list` maps the pid to its label, `launchctl print` gives
        the plist path, and plistlib reads KeepAlive. Any uncertainty fails
        closed (False)."""
        uid = os.getuid()
        domain = "system" if uid == 0 else "gui/%d" % uid
        try:
            r = subprocess.run(["launchctl", "list"],
                               capture_output=True, text=True, timeout=10)
        except (OSError, subprocess.SubprocessError):
            return False
        if r.returncode != 0:
            return False
        label = None
        for ln in (r.stdout or "").splitlines():
            f = ln.split("\t")
            if len(f) == 3 and f[0] == str(pid) and f[2]:
                label = f[2]
                break
        if not label:
            return False
        try:
            r = subprocess.run(["launchctl", "print", "%s/%s" % (domain, label)],
                               capture_output=True, text=True, timeout=10)
        except (OSError, subprocess.SubprocessError):
            return False
        if r.returncode != 0:
            return False
        plist_path = None
        for ln in (r.stdout or "").splitlines():
            s = ln.strip()
            if s.startswith("path = "):
                plist_path = s[len("path = "):].strip()
                break
        if not plist_path:
            return False
        try:
            with open(plist_path, "rb") as f:
                pl = plistlib.load(f)
        except (OSError, ValueError):
            return False
        keep = pl.get("KeepAlive") if isinstance(pl, dict) else None
        if keep is True:
            return True
        if isinstance(keep, dict):
            # Conditional KeepAlive: SuccessfulExit governs a restart on
            # exit (the self-update exits 0); any other condition
            # (NetworkState, OtherJobEnabled, …) is not resolvable from
            # here — fail closed.
            if set(keep) <= {"SuccessfulExit"}:
                return keep.get("SuccessfulExit", True) is not False
        return False

    @classmethod
    def under_launchd(cls):
        """True if exiting this process makes launchd start the new code.

        The old check tested XPC_SERVICE_NAME in our own environment, which
        is unreliable in both directions: the variable is inherited by every
        descendant of every launchd job (a shell under any daemon — the
        Hermes gateway's label was observed in exactly that position —
        passed the gate although nothing would restart it), and a job's own
        shell can see "0"/unset. Instead: walk the ppid chain to the job's
        main process and ask launchd itself (read-only, non-root) whether
        that job has KeepAlive. A descendant is only restarted through a
        thin shell wrapper that exits with its child (the repo's plist runs
        `/bin/bash -lc '… exec python3 dash.py'` — with the exec, the
        dashboard IS the job's main process). Any uncertainty fails closed.
        """
        try:
            root = cls._job_root()
            if root is None:
                return False
            pid, cmd = root
            if pid != os.getpid():
                argv0 = cmd.split()[:1]
                if (os.path.basename(argv0[0]) if argv0 else "") \
                        not in cls._WRAPPER_SHELLS:
                    return False
            return cls._job_keepalive(pid)
        except Exception:
            return False

    def _local_release(self):
        """The release this checkout is at: the newest v* tag that is an
        ancestor of HEAD (`git describe --tags --match 'v*' --abbrev=0
        HEAD`), or None when HEAD has no release-tag ancestor (before the
        first release, or untagged WIP after one). Local only — no
        network. describe's --match is a loose glob, so the result is
        validated against the strict release shape (a looser ancestor tag
        counts as no release)."""
        rc, tag, _ = self._git("describe", "--tags", "--abbrev=0",
                               "--match", "v*", "HEAD")
        if rc == 0 and tag and release_key(tag) is not None:
            return tag
        return None

    def _installed_version(self, head=""):
        """Display value for the header: the installed release tag, or a
        'dev-<short-sha>' fallback when HEAD has no release ancestor, or
        'unknown' when HEAD can't be resolved. Never empty — the header
        must never show a blank."""
        rel = self._local_release()
        if rel:
            return rel
        if not head:
            _, head, _ = self._git("rev-parse", "HEAD")
        return "dev-" + head[:7] if head else "unknown"

    def _repo_url(self):
        rc, url, _ = self._git("config", "--get", "remote.origin.url")
        if rc != 0 or not url:
            return UPSTREAM_URL
        m = re.match(r"^(?:git@github\.com:|ssh://git@github\.com/|https?://github\.com/)"
                     r"([^/]+)/(.+?)(?:\.git)?/?$", url)
        return "https://github.com/%s/%s" % m.groups() if m else UPSTREAM_URL

    def check(self, force=False):
        """Return the latest cached result — immediately. If a refresh is
        due, or forced and none is running, it is started in a background
        thread instead of running here: a request must never wait on the
        network check (the first background check lands ~5 s after startup,
        exactly when the page opens)."""
        with self._lock:
            if not self.enabled:
                return dict(self._last, state="disabled",
                            reason="update check disabled")
            due = (force or not self._checked_at
                   or time.time() - self._checked_at >= UPDATE_MIN_GAP)
            if due and not self._checking:
                self._checking = True
                self._checked_at = time.time()
                threading.Thread(target=self._run_check, daemon=True,
                                 name="update-check-bg").start()
            return dict(self._last)

    def cached(self):
        with self._lock:
            return dict(self._last)

    def _run_check(self):
        """Run the git check on the caller's thread (a background refresh,
        or the install request — never a passive /api/version read) and
        publish the result. Holds no lock across the git I/O."""
        try:
            result = self._check()
        except Exception as e:  # a check bug must not kill the refresh
            sys.stderr.write("[dash] update check error: %r\n" % (e,))
        else:
            with self._lock:
                self._last = result
                self._last_done = time.time()
        finally:
            with self._lock:
                self._checking = False

    def check_sync(self, wait=150.0):
        """A fresh result for the install path: the can_install decision must
        come from a current check, and this is an explicit user action, so
        this one request may wait for the git check (a passive /api/version
        read never does). Waits for a check in flight to finish and reuses
        its result if it is recent; otherwise runs a check on this thread."""
        with self._lock:
            if not self.enabled:
                return dict(self._last, state="disabled",
                            reason="update check disabled")
        deadline = time.time() + wait
        while True:
            with self._lock:
                if not self._checking:
                    if self._last_done and \
                            time.time() - self._last_done < UPDATE_MIN_GAP:
                        return dict(self._last)
                    self._checking = True
                    self._checked_at = time.time()
                    break
            if time.time() > deadline:
                with self._lock:
                    return dict(self._last)
            time.sleep(0.2)
        self._run_check()
        with self._lock:
            return dict(self._last)

    def _check(self):
        url = self._repo_url()
        out = {"repo_url": url, "checked_at": time.time()}
        rc, _, _ = self._git("rev-parse", "--is-inside-work-tree")
        if rc != 0:
            return dict(out, state="unknown", reason="not a git checkout",
                        installed_version=self._installed_version())
        _, head, _ = self._git("rev-parse", "HEAD")
        _, branch, _ = self._git("rev-parse", "--abbrev-ref", "HEAD")
        _, dirty, _ = self._git("status", "--porcelain", "--untracked-files=no")
        current = self._local_release()
        rc, sym, _ = self._git("ls-remote", "--symref", "origin", "HEAD", timeout=30)
        m = re.search(r"ref: refs/heads/(\S+)\s+HEAD", sym) if rc == 0 else None
        default = m.group(1) if m else "main"
        # Tags first (the gate), then the default branch (context only:
        # behind/ahead counts for tooltips — they no longer drive state).
        rc, _, err = self._git("fetch", "--quiet", "--tags", "origin",
                               "+refs/heads/%s:refs/remotes/origin/%s" % (default, default),
                               timeout=60)
        out.update(local=head, local_short=head[:7], branch=branch,
                   dirty=bool(dirty), default_branch=default,
                   current_release=current,
                   installed_version=current if current
                   else (self._installed_version(head) if head else "unknown"))
        if rc != 0:
            return dict(out, state="unknown",
                        reason="could not reach origin: %s" % (err.splitlines() or ["?"])[-1])
        # All v* tags the checkout knows — the origin's (just fetched) plus
        # any local ones (an unpushed release is installable too; a tag
        # deleted upstream lingers until it is deleted here).
        rc, taglist, _ = self._git("tag", "-l", "v*")
        latest = latest_release([t for t in taglist.splitlines() if t.strip()])
        _, remote, _ = self._git("rev-parse", "--verify",
                                 "refs/remotes/origin/" + default)
        behind = ahead = None
        if remote:
            _, b, _ = self._git("rev-list", "--count",
                                "HEAD..refs/remotes/origin/" + default)
            _, a, _ = self._git("rev-list", "--count",
                                "refs/remotes/origin/%s..HEAD" % default)
            behind, ahead = int(b or 0), int(a or 0)
        out.update(latest_release=latest,
                   remote=remote or None,
                   remote_short=remote[:7] if remote else None,
                   behind=behind, ahead=ahead)
        if latest is None:
            state, reason = "current", "no v* release tags yet — nothing to install"
        elif current is None or release_key(latest) > release_key(current):
            state, reason = "update", "new release available: %s" % latest
        else:
            state, reason = "current", "up to date (latest release %s)" % latest
        # Informational context for the tooltip: where HEAD sits relative to
        # the default branch (release state never depends on it).
        if behind and ahead:
            reason += " · %d ahead / %d behind %s" % (ahead, behind, default)
        elif behind:
            reason += " · %d commit%s behind %s (no newer release)" % (
                behind, "" if behind == 1 else "s", default)
        out["release_url"] = ("%s/releases/tag/%s" % (url, latest)) if latest else None
        why_not = []
        if state != "update":
            why_not.append("no newer release to install" if state == "current"
                           else "update state unknown")
        if dirty:
            why_not.append("local changes to tracked files")
        if not self.under_launchd():
            why_not.append("not running under launchd (check out the tag manually instead)")
        return dict(out, state=state, reason=reason,
                    can_install=state == "update" and not why_not,
                    not_installable=why_not,
                    install_cmd="git -C %s fetch --tags origin && "
                                "git -C %s checkout --detach %s"
                                % (self.repo_dir, self.repo_dir, latest or "vX.Y.Z"))

    def install(self):
        """Check out the latest release tag and exit (launchd restarts us).

        The checkout is detached at the tag's commit — install never pulls
        the default branch (main may be untested WIP). Guards (all enforced
        by can_install before any change): a newer release than the
        installed one exists, the working tree has no local changes to
        tracked files, and the dashboard runs under a launchd job with
        KeepAlive so that exiting restarts it on the tagged code. The
        endpoint itself answers only loopback requests carrying the
        dashboard's custom header (see Handler.do_POST).
        """
        info = self.check_sync()
        if not info.get("can_install"):
            return {"ok": False,
                    "detail": "; ".join(info.get("not_installable")
                                        or [info.get("reason", "?")])}
        tag = info["latest_release"]
        rc, out_s, err = self._git("checkout", "--detach", "--quiet", tag,
                                   timeout=60)
        if rc != 0:
            return {"ok": False,
                    "detail": "git checkout %s failed: %s" % (tag, err or out_s)}
        _, head, _ = self._git("rev-parse", "HEAD")
        _, tagsha, _ = self._git("rev-parse", tag + "^{}")
        if not head or head != tagsha:
            # Should be impossible after a clean checkout; never restart on
            # an unverified checkout.
            return {"ok": False,
                    "detail": "checkout did not land on %s (HEAD %s != tag %s)"
                              % (tag, head[:7] if head else "?",
                                 tagsha[:7] if tagsha else "?")}
        # Give the response time to flush, then exit; KeepAlive restarts us
        # on the tagged code (static files are already live).
        threading.Timer(1.0, lambda: os._exit(0)).start()
        return {"ok": True, "installed": tag, "installed_sha": head[:7],
                "restarting": True}

    def start(self):
        if not self.enabled:
            return

        def loop():
            time.sleep(5)
            while True:
                self.check(force=True)
                time.sleep(UPDATE_INTERVAL)
        threading.Thread(target=loop, daemon=True, name="update-check").start()


class Handler(BaseHTTPRequestHandler):
    server_version = "splash-dash/1.1"
    protocol_version = "HTTP/1.1"
    PROXY = None
    TAILER = None
    UPDATER = None

    def log_message(self, fmt, *args):
        sys.stderr.write("[%s] %s\n" % (time.strftime("%H:%M:%S"), fmt % args))

    def _send_json(self, obj, code=200):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _send_static(self, rel):
        path = os.path.join(STATIC_DIR, os.path.basename(rel))
        try:
            with open(path, "rb") as f:
                body = f.read()
        except OSError:
            self._send_json({"error": "static file missing"}, 500)
            return
        ctype = "text/html; charset=utf-8"
        if path.endswith(".js"):
            ctype = "application/javascript; charset=utf-8"
        elif path.endswith(".css"):
            ctype = "text/css; charset=utf-8"
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        u = urlparse(self.path)
        if u.path in ("/", "/index.html"):
            self._send_static("index.html")
        elif u.path == "/app.js":
            self._send_static("app.js")
        elif u.path == "/api/status":
            try:
                res = self.PROXY.fetch()
            except Exception as e:  # defensive: proxy must not crash
                res = {"ok": False,
                       "payload": {"code": "engine_down",
                                   "detail": "proxy error: %s" % e}}
            res["ts"] = time.time()
            self._send_json(res)
        elif u.path == "/api/log":
            self._sse(parse_qs(u.query))
        elif u.path == "/api/version":
            refresh = parse_qs(u.query).get("refresh", ["0"])[0] == "1"
            info = self.UPDATER.check() if refresh else self.UPDATER.cached()
            info["local_request"] = self._is_local()
            self._send_json(info)
        else:
            self._send_json({"error": "not found"}, 404)

    def _is_local(self):
        return self.client_address[0] in ("127.0.0.1", "::1", "::ffff:127.0.0.1")

    def do_POST(self):
        u = urlparse(self.path)
        if u.path != "/api/update/install":
            self._send_json({"error": "not found"}, 404)
            return
        # Only from this machine, and only from our own page: a custom header
        # forces a CORS preflight that this server never answers, so another
        # site cannot trigger an install from a visitor's browser.
        if not self._is_local() or self.headers.get("X-Splash-Dash") != "install":
            self._send_json({"ok": False, "detail": "install is allowed only from this machine"}, 403)
            return
        try:
            res = self.UPDATER.install()
        except Exception as e:  # never crash the server over an update
            res = {"ok": False, "detail": "install error: %s" % e}
        self._send_json(res, 200 if res.get("ok") else 409)

    def _sse(self, query):
        q = query.get("since", ["tail:200"])[0]
        try:
            n = max(0, int(q[5:] if q.lower().startswith("tail:") else q))
        except ValueError:
            n = 200
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "keep-alive")
        self.send_header("X-Accel-Buffering", "no")
        self.end_headers()
        cid = None
        try:
            self._sse_write({"type": "open", "ts": time.time()})
            cid, q_, seed = self.TAILER.add_client_seeded(n)
            for item in seed:
                self._sse_write(item)
            while True:
                try:
                    item = q_.get(timeout=15)
                except queue.Empty:
                    self._sse_write({"type": "ping", "ts": time.time()})
                    continue
                self._sse_write(item)
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            if cid is not None:
                self.TAILER.remove_client(cid)

    def _sse_write(self, item):
        etype = item.get("type", "log")
        self.wfile.write(b"event: " + etype.encode() + b"\n")
        self.wfile.write(b"data: " + json.dumps(item, ensure_ascii=False).encode("utf-8")
                         + b"\n\n")
        self.wfile.flush()


# --------------------------------------------------------------------------
# Log reader thread
# --------------------------------------------------------------------------
def start_tailer(log_out=LOG_OUT, log_err=LOG_ERR):
    # An empty path disables that stream (e.g. an engine started by another
    # manager that writes a single log file).
    tails = [FileTail(name, path) for name, path in (("out", log_out), ("err", log_err)) if path]
    tailer = LogBroadcaster(tails)
    # Seed: last 500 lines of the live out file + last 100 of the live err
    # file, then follow from the end.
    for ft in tails:
        live = ft.resolve_live(require_content=False) or ft.base
        for ln in FileTail.read_last_n(live, 500 if ft.name == "out" else 100):
            tailer.broadcast({"type": "log", "file": ft.name, "line": ln,
                              "ts": time.time()})
        ft.open(live, from_end=True)

    def run():
        while True:
            for ft in tails:
                try:
                    lines, events = ft.read_new()
                except Exception as e:  # a tailer bug must not kill the stream
                    sys.stderr.write("[dash] tailer error on %s: %r\n"
                                     % (ft.name, e))
                    lines, events = [], []
                for ev in events:
                    if ev[0] == "truncated":
                        tailer.broadcast({"type": "rotation", "file": ft.name,
                                          "truncated": True, "ts": time.time()})
                    elif ev[0] == "reopened":
                        _, old, new = ev
                        tailer.broadcast({"type": "rotation", "file": ft.name,
                                          "from": old, "to": new,
                                          "ts": time.time()})
                for ln in lines:
                    tailer.broadcast({"type": "log", "file": ft.name,
                                      "line": ln, "ts": time.time()})
            time.sleep(TAIL_TICK)

    t = threading.Thread(target=run, daemon=True, name="log-tailer")
    t.start()
    return tailer


def main():
    ap = argparse.ArgumentParser(description="Splash engine dashboard backend")
    ap.add_argument("--port", type=int, default=BIND_PORT)
    ap.add_argument("--host", default=BIND_HOST,
                    help="bind address (default 127.0.0.1 — localhost only; "
                         "keep it that way, the engine key is proxied here)")
    ap.add_argument("--engine-host", default=ENGINE_HOST)
    ap.add_argument("--engine-port", type=int, default=ENGINE_PORT)
    ap.add_argument("--log-out", default=LOG_OUT, metavar="PATH",
                    help="engine stdout log to follow (default %(default)s); "
                         "empty string disables")
    ap.add_argument("--log-err", default=LOG_ERR, metavar="PATH",
                    help="engine stderr log to follow (default %(default)s); "
                         "empty string disables")
    ap.add_argument("--engine-record", default=None, metavar="PATH",
                    help="JSON file with the engine's current port and key "
                         "(overrides --engine-host/--engine-port; see "
                         "docs/omlx.md)")
    ap.add_argument("--no-update-check", action="store_true",
                    help="don't check the dashboard's git origin for updates "
                         "(the check is a read-only `git fetch` every 6 h)")
    args = ap.parse_args()
    Handler.UPDATER = UpdateChecker(enabled=not args.no_update_check)
    Handler.UPDATER.start()
    Handler.PROXY = StatusProxy(host=args.engine_host, port=args.engine_port,
                                record=os.path.expanduser(args.engine_record)
                                if args.engine_record else None)
    Handler.TAILER = start_tailer(os.path.expanduser(args.log_out) if args.log_out else "",
                                  os.path.expanduser(args.log_err) if args.log_err else "")
    httpd = ThreadingHTTPServer((args.host, args.port), Handler)
    httpd.daemon_threads = True
    if args.engine_record:
        engine = "from record %s" % args.engine_record
        key = "from the record"
    else:
        engine = "%s:%d%s" % (args.engine_host, args.engine_port, ENGINE_PATH)
        key = "loaded from $SPLASH_API_KEY" if API_KEY else "none (engine without auth)"
    sys.stderr.write("[dash] splash-dash listening on http://%s:%d (engine %s, key %s)\n"
                     % (args.host, args.port, engine, key))
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
