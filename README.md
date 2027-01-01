# Splash Engine Dashboard

A single-page local dashboard for the [Splash inference engine](https://github.com/incoai/splash)
on Apple silicon. Replaces "ssh into the Mac, curl `/status`, tail the log"
with one always-open page: engine health, what it's doing right now, speed,
and a live log tail (`tail -f`-style).

Works with any model Splash serves; developed against
`incoai/Qwen3.8-27B-Splash` on a Mac Mini M4 Pro (macOS 27).

![Splash Engine Dashboard — default layout with the log stream across the bottom, plus live state, active requests, counters, memory/cache, and latency histograms](docs/screenshot.png)

## Requirements

- macOS (Apple silicon) running the Splash engine: `brew install incoai/tap/splash`
- Python 3.9+ — **stdlib only**, no pip installs
- The Splash engine serving on `127.0.0.1:8200` (default) with an API key set

## Files

- `dash.py` — backend. **Python 3 stdlib only** (no pip). Binds loopback
  (`127.0.0.1:8280`) by default; pass `--host 0.0.0.0` to expose it on
  the LAN. The splash API key is proxied server-side and never sent
  to the browser; the dashboard itself is unauthenticated, so bind it only
  to networks you trust (loopback, tailnet, or your home LAN). Routes:
  - `GET /` → `static/index.html`
  - `GET /api/status` → proxies engine `/status`, injects bearer key, 2 s
    cache. Emits explicit `engine_down` / `auth` states — never silent zeros.
  - `GET /api/log?since=tail:N` → SSE stream following
    `~/Library/Logs/splash/splash.out.log` **and** `splash.err.log` by
    default (`--log-out` / `--log-err` to change; incremental;
    rotation/truncation detected and survived; 15 s keepalive pings).
  - `GET /api/version` → this checkout's release state vs its origin
    (latest `v*` tag vs the installed one; cached; `?refresh=1` starts a
    background re-check).
  - `POST /api/update/install` → check out the latest release tag +
    self-restart, only from the dashboard's own page on its own machine
    (see Self-update).
- `static/index.html` + `static/app.js` — the whole UI. Vanilla JS, no
  framework, no build step, hand-rolled bar charts.
- `launchd/ai.splash.dash.plist` — LaunchAgent to run the dashboard under
  launchd (optional; a plain `python3 dash.py` in a tmux session works too).

## Run

If the engine was started with `--api-key`, the backend needs that key in its
environment (an engine without auth, such as the one Splash.app starts,
needs none: just run `python3 dash.py`). The key lives in
the engine's LaunchAgent plist (`~/Library/LaunchAgents/ai.splash.serve.plist`,
`EnvironmentVariables/SPLASH_API_KEY` — the same value as its `--api-key`
flag). **Never hardcode it** — load it from the plist at launch. Run the
latest **release**, not `main` (which may be untested): after cloning,
check out the newest `v*` tag — `git tag --sort=-v:refname | head -n1`
resolves it dynamically, so these instructions don't go stale when a new
release is cut:

```bash
git clone https://github.com/rickhuizinga/splash-dashboard.git
cd splash-dashboard
git checkout "$(git tag --sort=-v:refname | head -n1)"   # e.g. v0.5.0
export SPLASH_API_KEY=$(plutil -extract EnvironmentVariables.SPLASH_API_KEY raw ~/Library/LaunchAgents/ai.splash.serve.plist)
python3 dash.py            # → http://127.0.0.1:8280
```

Then open <http://127.0.0.1:8280>. (The checkout stays detached on the tag;
see [Self-update](#self-update) — new releases are announced by their tag,
and installing one just checks out the next tag.)

### Log files

By default the log pane follows the engine LaunchAgent's
`~/Library/Logs/splash/splash.out.log` and `splash.err.log`. If Splash runs
some other way, point the dashboard at its log, and pass an empty path to
turn the other stream off:

```bash
# Splash.app (the GUI)
python3 dash.py --log-out ~/Library/Logs/Splash/server.log --log-err ''
# a manager that writes one log file per model, e.g. oMLX
python3 dash.py --log-out ~/.omlx/logs/splash/<model>.log --log-err ''
```

### Multiple engines

Splash serves one model per process. To monitor several Splash servers, start
the dashboard with a JSON configuration:

```bash
python3 dash.py --config ~/.config/splash-dashboard/engines.json
```

The top-level `"default"` field selects the default engine id. `"engines"` is
a list of entries with `id`, `name`, `host`, `port`, `log_out`, and `log_err`;
`model` (an optional display model ID) and `record` are also supported. See
`config/engines.example.json` for a two-engine example. `~` is expanded in log
and record paths.

In multi-engine mode, `/api/status` returns the default engine's legacy
top-level `ok`, `payload`, and `ts` fields alongside `default` and an
`engines[]` list. `/api/log?since=tail:N&engine=<id>` selects an engine's log;
without `engine`, the default is used. The header shows engine tabs only when
two or more engines are configured, and the selected engine is remembered in
`localStorage`. Single-engine setups show no engine pills.

The legacy `--engine-host`, `--engine-port`, `--log-out`, `--log-err`, and
`--engine-record` flags still work for a single engine when `--config` is
omitted.

Keep the dashboard localhost-only by default. The engine API key is proxied
server-side and is not sent to the browser; do not expose the dashboard publicly.

### Splash under oMLX

oMLX starts Splash on a random port with a per-start key. See
[docs/omlx.md](docs/omlx.md) for a small launcher wrapper that records both, and for
`--engine-record`, which lets the dashboard follow the engine.

## Run under launchd (optional)

`launchd/ai.splash.dash.plist` is a template. Copy it into place, fix the
cd-path inside it to your clone location, then:

```bash
launchctl bootstrap gui/501 ~/Library/LaunchAgents/ai.splash.dash.plist
launchctl print gui/501/ai.splash.dash   # state = running
```

The plist reads `SPLASH_API_KEY` from the *engine* plist at launch time via a
small `ProgramArguments` wrapper (`plutil -extract …`), so a key rotation in
the engine plist is picked up the next dashboard restart. If the key drifts
between the two plists the dashboard shows an amber **SPLASH_API_KEY
mismatch** banner (engine HTTP 401/403) rather than fake data.

## Self-update

The dashboard keeps itself current against its own git origin — **on
releases, not on pushes to `main`**: at startup (~5 s in) and every 6 h it
does a read-only `git fetch --tags` of the origin (plus the default branch,
for context), then compares two releases:

- **latest release** — the highest `v<major>.<minor>.<patch>` tag the
  checkout knows (the origin's, plus any local ones — an unpushed release
  is installable too). Untagged WIP on `main`, and looser tag shapes
  (rc/beta builds, `v1.0`), are never a release;
- **installed release** — `git describe --tags --match 'v*' --abbrev=0
  HEAD`, the newest `v*` tag that is an ancestor of HEAD (or none, when
  HEAD sits before the first release).

The update badge appears **only when the latest release is newer than the
installed one** — being behind `main` with no newer release keeps the
glyph quiet. The header shows the installed release beside the project name
(a `dev-<sha>` fallback when HEAD has no release tag), and the GitHub glyph
links to the repo — or to the release page
(`<repo>/releases/tag/<tag>`) when an update is available.

When a new release is available, the glyph turns amber with a badge naming
it (e.g. `v0.5.1`). When the update is installable and the page is open on
the dashboard's own machine, an **Install update** button appears next to
it. Clicking it confirms, then the backend runs `git fetch --tags` and
`git checkout --detach <tag>` — **install delivers the tagged release and
never pulls `main`** (which may be untested) — exits, and the page reloads
once the backend is back; under launchd (KeepAlive) the job restarts on the
tagged code. The checkout is left detached on the tag; the tags are the
source of truth, so the next release is just the next tag. Install is
offered only when all of these hold:

- a newer release exists (the latest `v*` tag is newer than the installed
  one)
- there are no local changes to tracked files (untracked files are fine)
- the dashboard runs under a launchd job with KeepAlive (otherwise
  checking out the tag would leave the old code running with nothing to
  restart it)

The install endpoint additionally answers only `127.0.0.1`/`::1` requests
that carry the dashboard's own custom header (a page on another site can't
send it past the CORS preflight), so a visitor's browser can't trigger an
install. `--no-update-check` disables the background check entirely (the
glyph then reports "update check off").

## What it shows

- **Header** — ready state, uptime (ticks every 1 s, client-computed from
  `instance.started_at`), pid, port, engine and schema versions, the
  installed dashboard release (its `v*` tag, `dev-<sha>` when untagged),
  context window, and device details.
- **6 KPI cards** (5 s refresh, 2 s backend cache): decode tok/s, draft
  acceptance, cache hit, prefill tok/s, TTFT p50, ITL p50 — with ▲/▼ delta
  vs last poll and humanized values ("8.0m", "273ms"). Cache hit shows the
  reused token count beside the token-weighted percentage, with the engine's
  lookup hit rate and lookup count below.
- **Live state** — scheduler counts (prefilling/decoding/queued/…), current
  decode batch (width, drafted/accepted, rate), batch-width history.
- **Memory** — resident vs governor limit bar, system pressure color
  (green/amber/red), KV pages, reclaim, admission.
  - **SSD spill tier** — KV demote/restore to disk (when enabled).
  - **Expert tier** (MoE models) — routed experts loaded in the GPU-memory
    store vs read from SSD: loaded / total with a bar, store slots and size,
    expert hit rate for decode and prefill (since engine start and over the
    last minute, diffed client-side), and SSD bytes read. When all expert
    weights are resident, a summary shows their size instead. "Loaded" fills
    toward "slots" as experts are used after a start, so the since-start hit
    rate is low for a while.
  - **PLE table** — when reported by the engine, shows the per-layer embedding
    row cache, decode and prefill hit rates, and SSD activity.
  - Click the resident memory, KV pool, or SSD tier bar to toggle between
    automatic warning colors and light blue. Each preference is remembered
    separately in your browser.
- **Counters** — requests submitted/completed/cancelled/failed, capacity
  failures, denied reservations, evictions (all engine-lifetime).
- **Latency histograms** — client-side diff of the engine's cumulative
  `latency.*` buckets between polls: bars show *new* samples since page load
  or engine restart (8 buckets, seconds).
- **Log pane** — SSE tail of both log files, level-colored
  (Ready green / Done default / Cancelled yellow / Error red / Loading blue),
  TTFT & tok/s right-aligned, tail-f scroll behavior (scroll up pauses,
  "N new lines" chip resumes), 5,000-line in-memory cap. The log opens across
  the bottom by default. Collapse it, then click the thin control under
  Counters to dock it into the left stack. Collapse and reopen it from its
  title to return to full width.
  [Screenshot of the default layout, log across the bottom](docs/screenshot.png).
- **Fit on screen toggle** (header, persisted in `localStorage`): on = the
  default — the whole page fills the viewport with no vertical scroll and the
  four mid panels (Live state / Counters / Memory / Latency histograms)
  compress to fit; off = those four panels render at their natural content
  height and the page scrolls vertically down to the log stream (useful on
  short / laptop viewports). The choice is remembered across reloads and
  applied before first paint, so there is no mode flash. Drag the dividers
  between columns or cards to resize them. Double-click a divider to reset it.
  Height dragging is available in Fit mode when the adjacent cards are open.
  When the log is docked, the three cards share the left column and scroll
  internally as needed. Full-width and docked log heights are saved separately.

## Failure-mode behavior

- **Engine down** (port closed / non-200): red **ENGINE DOWN** banner with
  `launchctl print gui/501/ai.splash.serve` + err-log hints; last known-good
  panels dimmed to 40% and labeled stale; polling continues; log stream is
  unaffected (it follows the files, not the engine).
- **Auth drift** (401/403): amber SPLASH_API_KEY mismatch banner.
- **Engine restart** (`instance.started_at` changed): divider line in the log
  pane; counters & histogram baselines reset (they are engine-lifetime).
- **Log rotation** (newsyslog, 1 MB trigger): inode/truncate detected, old
  handle drained, file reopened — the SSE stream never stops; a "↻ log
  rotated" marker is inserted.

## Known limitations

- The engine has no time series — sparklines/histories are client ring
  buffers only and reset on page reload or engine restart.
- Two log files are merged by backend poll order (0.5 s tick), not by the
  `HH:MM:SS` timestamp; lines within a single file are in order.
- `maximum_context_tokens` and device info are shown in the header footer
  rather than as a KPI card (spec §5 KPI row lists 6 cards; context is
  context, not a rate).
