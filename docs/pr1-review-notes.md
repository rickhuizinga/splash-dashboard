# PR #1 Review Ledger — rickhuizinga/splash-dashboard

**PR:** #1 "Add oMLX support, expert metrics, and a dockable dashboard layout"
**Author:** DanGTG — stranger to the repo (fork, 1 follower, no prior commits), AI-assisted per PR body (Claude/Codex credits). Treated as untrusted third-party code.
**Head/Base:** `da830871` (branch `dashboard-polish-upstream`) → `main` @ `72206965`. 11 commits, 6 files, +936/−62. Mergeable, no conflicts. **No CI on the repo** — every "verified" claim in the PR is the author's own.

**Decision rule (Rick, 2026-12-14):** no response to DanGTG yet. All lanes report into this doc first; one consolidated review goes to the PR when every lane has landed.

---

## Lane status

| Lane | Card | Verdict | Status |
|------|------|---------|--------|
| Security investigation | t_d9c55022 (kai) | Mergeable, no blocking findings | **Approved** (Rick, 2026-12-14; spot-verified by Honu) |
| Code review | t_ab13da36 (kai) | Merge-after-fixes — 0 critical, 3 warnings, 10 suggestions | **Approved** (Rick, 2026-12-14; spot-verified by Honu — all warnings + preservation claims hold) |
| QA verification | t_5359ff7e (puka) | **SHIP** — 9/9 matrix PASS, zero regressions, zero console errors | **Spot-verified by Honu 2026-12-14** (cleanup, checkout, zero-diff, F-1 CSS, key-leak scan all confirmed) — awaiting Rick's approval |

Reports: `SECURITY-FINDINGS-pr1.md` (attachment, t_d9c55022) · `review-pr1.md` (attachment, t_ab13da36) · `QA-report-pr1.md` + 4 screenshots (attachment, t_5359ff7e).

---

## Findings register

### Pre-merge fixes

| # | Item | Location | Source | Status |
|---|------|----------|--------|--------|
| F1 | Unescaped `innerHTML` sinks: `${st.table}` and `failure: ${st.failure}` interpolated raw into the PLE panel | static/app.js:811, 831 | Security C2 **and** code S6 — two independent passes flagged the same sinks (corroborated). 2-line `esc()` fix | **EXECUTED** (d5571ce via t_aa2e8e2d, Honu verified 2026-12-15) |
| F2 | `under_launchd()` heuristic weaker than documented: `XPC_SERVICE_NAME` is inherited by *any* descendant of any launchd job, so a non-launchd process passes the gate. Demonstrated live during review (shell under Hermes gateway passed, ppid≠1). Worst case: in-place update exits and nothing restarts → dead dashboard. Note the repo's own plist runs `/bin/bash -lc`, so even the intended setup has the python process as a grandchild — `os.getppid()==1` won't do; walk the ancestor chain or use `launchctl procinfo`, or at minimum fix the documented guarantee. *Honu re-probe 2026-12-14: on this host the heuristic is unreliable in BOTH directions — a descendant shell carried `XPC_SERVICE_NAME=ai.hermes.gateway` (false-positive direction, the dangerous one Kai demonstrated), while another probe process saw `'0'` despite an ancestor chain reaching launchd (false-negative direction — fails safe, install refused). W1 stands as written.* | dash.py:509-512 | Code W1 | **EXECUTED** (d5571ce via t_aa2e8e2d, Honu verified 2026-12-15) |
| F3 | `GET /api/version` read path blocks on the update-check lock for the whole network check: measured 1.09 s on a good network, worst case ~90 s on a dead origin — and the first forced background check lands ~5 s after startup, exactly when the page opens | dash.py:522-534 | Code W2 | **EXECUTED** (d5571ce via t_aa2e8e2d, Honu verified 2026-12-15) |
| F4 | Missing/malformed `--engine-record` misreported as "engine unreachable: FileNotFoundError/JSONDecodeError/KeyError" — wrong component, no path hint | dash.py:388-394, 420-430 | Code W3 | **EXECUTED** (d5571ce via t_aa2e8e2d, Honu verified 2026-12-15) |
| F5 | Self-update feature undocumented: UI button, both endpoints, and the 6 h background fetch appear nowhere in README | README.md | Security rec 3 | **REQUIRED** (Rick 2026-12-14, disposition interview) |
| F6 | README bind claim is wrong: says "binds all interfaces on :8280 by default", code default is loopback (`BIND_HOST = "127.0.0.1"`). Matters because the *production deployment* really does bind 0.0.0.0 (see H1) — docs should say the true thing | README.md:21-23 | Code S7 | **REQUIRED** (Rick 2026-12-14, disposition interview) |

### Document / harden (non-blocking)

| # | Item | Location | Source | Status |
|---|------|----------|--------|--------|
| D1 | Record-file `port` field decides where the Bearer key is sent (any loopback port; demonstrated with a throwaway key). By design, bounded by same-user 0600 file trust — document it or validate/clamp the port | docs/omlx.md + dash.py:393 | Security C1 | OPEN |
| D2 | `install()` starts the 1 s exit timer before the response is flushed — fragile ordering; schedule the timer in `do_POST` after `_send_json` | dash.py:584-592, 684-688 | Code S1 | OPEN |
| D3 | Background update loop has no try/except — any unexpected exception kills the daemon thread silently and update checks stop forever | dash.py:598-603 | Code S2 | OPEN |
| D4 | Restore the "key not set" diagnostic: with key unset + key-requiring engine, the banner says "the engine rejected the dashboard's key" although no key was sent. `code: "auth"` still emitted (README accurate), so diagnostics-only — append the note when `API_KEY` empty and no record configured | dash.py fetch path, app.js:245-247 | Code S3 | OPEN |
| D5 | Layout comment claims CSS defaults reproduce "11fr/13fr"; actual defaults are 33.33/66.67 (1:2). Fix comment or CSS | app.js:1686-1687, index.html:81 | Code S4 | OPEN |
| D6 | Dead CSS: `#kpiFoot` rule (element removed by this PR) | index.html:73 | Code S5 | OPEN |
| D7 | `_repo_url()` fallback is display-only and can desync from a non-GitHub origin (compare_url links to rickhuizinga's repo); `install_cmd` exposes the absolute checkout path to the browser | dash.py:514-520 | Code S8 | OPEN |
| D8 | Log *docked* position is session-only (heights persist, dock state doesn't) — document the intent or persist it | app.js | Code S9 | OPEN |
| D9 | oMLX wrapper robustness: `printf '{"port": %s, "key": "%s", …}'` produces invalid JSON if a key contains `"` or `\` (theoretical — current oMLX keys are hex); port detection misses `--port=<n>` form | docs/omlx.md:31-46 | Code S10 **and** security §3 note (corroborated) | OPEN |
| D10 | Follow-pause chip reads "⏸ paused" even for a plain scroll-away (wording slightly misleading; behavior correct) — pre-existing | QA F-2 | OPEN |

### Follow-up material (not PR-blocking)

| # | Item | Source | Status |
|---|------|--------|--------|
| H1 | **Pre-existing host exposure (confirmed live):** production dash binds `0.0.0.0:8280` (PID 61907, `*:8280` LISTEN) with unauthenticated `/api/status`, `/api/log` (full engine log stream), `/api/version` — LAN-reachable. Not PR-introduced, but it is what makes F1 reachable from beyond the box and why the install endpoint's loopback gate matters. Candidate: loopback bind or trivial auth token | Security §8 (Honu confirmed live) | OPEN — decide whether to cut a hardening card |
| H2 | Self-update hardening card: F2 + F3 + D2 + D3 + `UpdateChecker` unit tests (the only component with real logic worth testing) | Code split rec 1 | OPEN |
| H3 | oMLX real-world verification: the oMLX path can't be tested on this host (author claims oMLX 0.8.3 + Splash 1.7.2 — unverifiable, no CI). Wrapper is not installed here (`~/.omlx/run` absent) | Code split rec 2 | OPEN |
| H4 | Minimal CI for the repo: byte-compile + start dash.py against a fixture + a handful of HTTP assertions | Code split rec 4 | OPEN |
| H5 | Layout/metrics cosmetics follow-up card: D5 + D6 + D8 — low priority, rides along on whatever touches the UI next (S6/F1 already tracked pre-merge) | Code split rec 3 | OPEN |
| H6 | histPanel Fit-mode clipping (Low, PRE-EXISTING — base 7220696 clips ~178px, PR reduces to ~143px but doesn't fix): give `#histBox` the same fit-mode internal scroll `#memPanel`/`#livePanel` already have (`.pbody overflow-y:auto` pattern, index.html:158–176) | QA F-1 | OPEN |

---

## Verified clean (both lanes, static + dynamic)

- **No telemetry** anywhere — no analytics, beacons, external scripts, CDNs, third-party calls.
- **Outbound = exactly one new category:** git against the checkout's own origin, default branch only; the PR branch is never reachable by any code path. Pull target provably cannot be redirected (remote is the literal `origin` resolved from the checkout's config; list-argument subprocesses, no shell).
- **API key never leaks:** zero key material in browser responses, stderr, or git args (dynamic, 3 runs); sent only as Bearer to the loopback engine; record mode hardcodes host to `127.0.0.1`; static serving is three fixed routes (no traversal); oMLX wrapper's umask-077 + atomic-mv claims verified.
- **Install gates verified live:** OPTIONS → 501 with no CORS headers (cross-origin trigger blocked), POST without header → 403, disabled → 409 (no pull executed), race → 409 on `index.lock`.
- **Auth-state change is diagnostics-only:** `code: "auth"` still emitted for 401/403, README failure-mode section still accurate. *(Correction of record: the orchestrator's 2026-12-12 brief feared a failure-mode regression here; Kai's deeper review showed the banner path survives — only the "key not set" detail is lost, tracked as D4.)*
- **Layout rework preserves the three recent main-branch commits** (verified in a real browser): 9d8f91a auto-follow pinning intact (dock reflow can't misread as user scroll), 7220696 token-weighted headline preserved (+ "N tok reused" span added), 4628347 header engine version preserved and regrouped. Zero console errors on a fully populated payload; mobile 390 px clean, no overflow; drag/persist/dock all work; stdlib-only constraint preserved.

## Verdicts of record

- **Security (t_d9c55022):** mergeable, no blocking findings; F1/D1 recommended pre-merge. Approved by Rick 2026-12-14.
- **Code review (t_ab13da36):** merge-after-fixes — F2/F3/F4 required before merge; F5/F6 and the one-line D4/D5 worth doing in the same round; rest can follow. Keep the PR whole (features interleaved across 3 files; commits already cleanly grouped); split the *follow-ups* into cards (H2–H5). **Approved by Rick 2026-12-14.**
- **QA (t_5359ff7e):** **SHIP** — all 9 matrix items pass with dynamic evidence (live engine read-only + synthetic MoE/dense mocks; A/B vs base on 8293); all three regression watchlist behaviors preserved (9d8f91a dynamic pass + zero-diff, 7220696 same formula with improved display, 4628347 v-prefix + build-id tooltip); zero console errors across live/mock/dense/narrow/full states. Findings: F-1 Low pre-existing (hist clipping → H6), F-2 observation (chip wording → D10), F-3 informational (expected ConnectionResetError on SSE nav disconnect only). Honu independently confirmed: checkout untouched, QA ports released, 8280 untouched, zero-diff claim, F-1 CSS basis, and key-leak scan clean (real engine key: 0 matches across all artifacts + run log). Awaiting Rick's approval.

## Decision log

- **2026-12-12** — Rick commissions the review chain (t_ab13da36 code, t_d9c55022 security, t_5359ff7e QA; all priority 0; QA parent-gated behind security).
- **2026-12-14** — Rick approves the security card. Decision: **no response to DanGTG yet** — all lanes report into this doc; consolidated review goes to the PR only when every lane has landed. QA card released.
- **2026-12-14** — Honu spot-verifies the code review card at PR head `da830871`: W1/W2/W3 confirmed at source (lock held across the network check; record errors surfaced as "engine unreachable: <ExcType>"; launchd heuristic env-based), S4/S5/S7 confirmed (11fr/13fr comment vs 1:2 CSS defaults; dead `#kpiFoot` rule; README bind claim vs `BIND_HOST="127.0.0.1"`), preservation of 9d8f91a/7220696/4628347 confirmed (isAtNewest×13, token-weighted headline intact + reused-tok span, engine version/schema grouped under "Splash Engine"), pull target provably the literal `origin` only. Verdict merge-after-fixes stands. Awaiting Rick's approval.
- **2026-12-14** — Rick approves the code review card, conditional on all actionable findings being recorded in this doc. Cross-check: W1–W3 → F2–F4; S1–S10 → D2–D9 + F1 + F6; split recs → H2–H5 (H5 added to mirror Kai's layout/metrics cosmetics card). Condition met; card approved. QA lane (t_5359ff7e, puka) is the only lane left before the consolidated review goes to DanGTG.
- **2026-12-14** — QA lane landed: Puka verdict **SHIP** (9/9 matrix PASS, zero regressions, zero console errors). Honu spot-verified: project checkout untouched (HEAD 1d8a1ab), all QA ports released, 8280 untouched, auto-follow zero-diff confirmed (0 diff lines touching isAtNewest/pinToNewest/atNewestBeforeInsert), F-1 CSS basis confirmed (#histBox plain div under .panel overflow:hidden; #memPanel/#livePanel carry the scroll treatment hist lacks), key-leak scan clean (real 52-char engine key: 0 matches across 37 targets incl. worker run log; earlier "matches" were model name + flag name — benign). **ALL THREE LANES HAVE NOW LANDED** — the consolidated review to DanGTG is ready once Rick approves the QA card.
- **2026-12-14** — Disposition interview begins (Rick, one-at-a-time): each F-item decided require-or-not; routing (merge + fix ourselves vs send back to DanGTG) evaluated after F6. **F1 = REQUIRED** (innerHTML sinks; corroborated security C2 + code S6; 2-line esc() fix; latent — PLE panel hidden on the current dense engine, streamed_table null).
- **2026-12-14** — Disposition interview: **F2 = REQUIRED** (under_launchd() gate — XPC_SERVICE_NAME inherited by every descendant of any launchd job; demonstrated live in both directions during review; reliability fix more than security since the endpoint is loopback-gated; fix direction = ancestor-chain walk or launchctl procinfo or corrected documented guarantee; folds into H2 self-update hardening card if we merge ourselves).
- **2026-12-14** — Disposition interview: **F3 = REQUIRED** (/api/version blocks on the update-check lock across the whole network I/O — measured 1.09s good network, ~90s worst case dead origin; first background check lands ~5s after startup = page-open collision, incl. post-self-update restarts; fix = don't hold the lock across subprocess calls / non-blocking cached(); folds into H2 self-update hardening card if we merge ourselves).
- **2026-12-14** — Disposition interview: **F4 = REQUIRED** (record-file errors — FileNotFoundError/JSONDecodeError/KeyError/ValueError — caught by the generic handler and misreported as "engine unreachable: <ExcType>", wrong component, no path hint; bites on the oMLX path: startup race, malformed record (cf. D9), deleted record; latent for Rick today — no oMLX/record mode on this host; fix = separate record read/parse reporting true component + path; most deferrable of the required set but kept required per Rick).
- **2026-12-14** — Disposition interview: **F5 = REQUIRED** (self-update feature undocumented — 6h background git fetch at startup+interval, header update badge, "Install update" button with confirm+FF-pull+self-restart, `GET /api/version` + `POST /api/update/install` missing from the README Routes list, `--no-update-check` disable flag undocumented; docs-only, zero functional risk, but the PR's biggest transparency gap — outbound network behavior + self-rewriting button invisible to a reader; security rec 3).
- **2026-12-14** — Disposition interview: **F6 = REQUIRED** (README bind claim wrong/inverted — says "binds all interfaces by default, pass --host 127.0.0.1 for loopback-only" but the code default IS loopback, `BIND_HOST = "127.0.0.1"` dash.py:53; prescribed fix = correct the one sentence to "binds loopback by default, pass `--host 0.0.0.0` to expose on LAN"; docs-only, no functional impact, ties to H1 production-0.0.0.0 exposure; Code S7). **Disposition interview complete — all six F-items REQUIRED.**
- **2026-12-14** — **Routing decision (Rick): merge PR #1, fix F1–F6 (+D4/D5) ourselves, send DanGTG a courtesy note.** Rationale: the six required fixes are small and fully specified, the deep review (security/code/QA) is already done, DanGTG's responsiveness is unknown (1-follower AI-assisted fork), Rick tried it live and likes it, and it's our repo. Merge preserves DanGTG's commits/attribution; the courtesy note keeps the relationship and invites collaboration. H-items (H1–H6) stay our follow-up cards; F2/F3 fold into H2. External actions (merge, public note) staged for Rick's final confirm before execution.
- **2026-12-15** — **Executed (Rick go: merge + priority-0 cards + post the note).** PR #1 **MERGED** to main — merge commit `ed4584b`, mergedAt 2026-12-15T06:54:11Z; DanGTG's 11 commits + attribution preserved (verified via fresh `gh pr view`, not memory). **Fix cards cut** (priority 0, Kai, scratch workspace, clone-from-GitHub-origin per the ops rule — never the local prod checkout): **t_aa2e8e2d** = code fixes **F1–F4** (app.js innerHTML `esc()`; dash.py `under_launchd()` gate; dash.py `/api/version` update-lock; dash.py record-file error reporting); **t_24c20e31** = **F5, F6 + one-liners D4, D5** — parent-gated behind t_aa2e8e2d so the two cards don't collide pushing to `origin/main`. **Courtesy note posted** to the PR (comment `7727018815`, 2026-12-15T07:19:28Z, by rickhuizinga) — Rick-approved wording verbatim. **Deploy NOT done:** the :8280 prod checkout is behind origin/main with diverged branches (11 local ledger commits vs 12 origin commits); pulling it is a separate Rick-gated deployment step (dash.py changes need a service restart). The local checkout was intentionally left unsynced — the fix cards clone fresh from GitHub origin.
- **2026-12-15** — **F1–F4 code fixes landed + verified; t_aa2e8e2d COMPLETE (Rick approved).** Kai implemented them in a fresh clone of origin/main @ ed4584b; Honu independently verified all four at the source — F1 esc() wraps app.js:811/831, F2 under_launchd() rebuilt as ppid-chain walk + launchctl KeepAlive (fails closed), F3 /api/version lock-free (cached + background refresh, bg loop consistent), F4 record-file errors reported as record_error naming the record path. py_compile + node --check clean; surgical diff (dash.py + static/app.js, +217/−15); stdlib-only; production checkout + launchd untouched. Landed on origin/main as d5571ce (orchestrator pushed via the card's integration fallback — credential wall blocked the worker). Docs card t_24c20e31 (F5/F6/D4/D5 + README hero-image swap) unblocked and is running (run 4208).
