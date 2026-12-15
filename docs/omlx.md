# Using the dashboard with oMLX

[oMLX](https://github.com/jundot/omlx) can serve Splash models as an external engine.
It starts `splash serve` itself, on a **random loopback port**, with a **per-start API
key** passed in the environment (`SPLASH_API_KEY`). So there is no fixed `127.0.0.1:<port>`
for the dashboard to poll, and no key to give it.

The fix is a small launcher wrapper that records the engine's port and key each time oMLX
starts it. The dashboard then reads that record on every poll (`--engine-record`).

Tested with oMLX 0.8.3 and Splash 1.7.2.

## 1. Install the wrapper

oMLX lets you choose which Splash launcher it runs (`splash_path`). Save this as
`~/.omlx/bin/splash-wrap` and `chmod 755` it:

```sh
#!/bin/sh
# Splash launcher wrapper for oMLX: on `serve`, record the engine's port and key
# for splash-dashboard (--engine-record). Everything else passes straight through.
REAL=/opt/homebrew/bin/splash          # the Splash launcher oMLX would otherwise use
RUN="$HOME/.omlx/run"
if [ "$1" = "serve" ]; then
  PORT=""; prev=""
  for a in "$@"; do [ "$prev" = "--port" ] && PORT="$a"; prev="$a"; done
  if [ -n "$PORT" ]; then
    ( umask 077; mkdir -p "$RUN"
      printf '{"port": %s, "key": "%s", "pid": %s, "started_at": %s}\n' \
        "$PORT" "${SPLASH_API_KEY:-}" "$$" "$(date +%s)" > "$RUN/splash.json.tmp" &&
      mv "$RUN/splash.json.tmp" "$RUN/splash.json" )
  fi
fi
exec "$REAL" "$@"
```

The record file is mode 600, because it holds the engine key. The key never reaches the
browser: the dashboard sends it only in its own request to the engine.

**Optional: pass extra flags.** The wrapper is also a convenient place to add `splash serve`
flags that oMLX doesn't set, such as `--expert-memory`. Append them after the `PORT`
block, for example `set -- "$@" --expert-memory 20G`. Later flags win.

## 2. Point oMLX at it

In oMLX: **Settings → Integrations → External engines → Splash path** =
`~/.omlx/bin/splash-wrap`. You can also set it through the admin API:

```sh
curl -X POST -H "Authorization: Bearer $OMLX_KEY" -H 'Content-Type: application/json' \
  -d "{\"splash_path\": \"$HOME/.omlx/bin/splash-wrap\"}" \
  http://127.0.0.1:8000/admin/api/global-settings
```

Then reload the model, or restart oMLX's server, so Splash starts through the wrapper.
Check that `~/.omlx/run/splash.json` appears.

## 3. Run the dashboard

```sh
python3 dash.py --engine-record ~/.omlx/run/splash.json \
  --log-out ~/.omlx/logs/splash/<model>.log --log-err ''
```

- `--engine-record` replaces `--engine-host` / `--engine-port`. It is re-read on every
  poll, so the dashboard follows the engine when oMLX restarts it on a new port.
- oMLX writes one Splash log per model under `~/.omlx/logs/splash/`. Use the one for the
  model you serve.
- No `SPLASH_API_KEY` is needed in the dashboard's environment; the key comes from the record.

Under launchd, add those arguments to `ProgramArguments` in `launchd/ai.splash.dash.plist`.

## Notes

- The wrapper relies on two oMLX details: it passes `--port <n>` to `splash serve`, and it
  provides the key in `SPLASH_API_KEY`. If a future oMLX changes either, the record goes
  stale and the dashboard shows the engine as down.
- Each engine start also leaves a `serve-<port>.json`/`.lock` pair in
  `~/Library/Application Support/Splash/runtime/`. They are harmless, and safe to delete
  for ports nothing is listening on.
