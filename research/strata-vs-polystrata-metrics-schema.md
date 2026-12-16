# Strata vs PolyStrata: metrics-schema equivalence

**Task:** t_28f69256 — splash-dashboard issue #2 ("Interest in optional Strata engine support?")
**Question:** Are the Strata and PolyStrata metrics schemas the same? (Rick's condition for entertaining Strata support in the dashboard.)
**Date:** 2026-12-15 (HST) · **Method:** read-only. Shallow clones of both repos + local read of the dashboard checkout (nothing modified). No live engine probed.

**Note:** This copy is sanitized for public distribution — internal host addresses, service layout, and local document paths removed. Findings and citations to the public repositories are unchanged.
**Code bases examined:**

| Repo | Commit | Ref |
|---|---|---|
| `Niko1221/Strata` | `16d6fc8d` (main, 2026-12-15 22:43 +01) | release v0.2.32 era |
| `simplexai-labs/PolyStrata` | `24934ae9` (main, 2026-12-16 10:27 +08) | v0.2.20-poly.15/16-rc era |
| `rickhuizinga/splash-dashboard` (local) | `6ce20d47` (main, 2026-12-15 18:38 -10) | post-PR#1 (oMLX) |

---

## Bottom line

**Verdict: SAME-with-deltas.** Strata and PolyStrata are one codebase that forked and is evolving in both directions: 82% of shared files are byte-identical, and the serve-layer metrics surface (endpoints, field names, nesting, the llama.cpp-style `last_timings`, the engine INFO/DONE stdout protocol, and the versioned `/v1/telemetry` contract, `schema_version: 1`) is the **same schema** in both. All differences are **additive** (extra fields/extra endpoints), not renames or shape changes in the shared core.

Consequences for Rick:

1. **The condition is met.** Strata's JSON metrics == PolyStrata's JSON metrics (modulo additive deltas). A dashboard adapter written to the Strata schema works unchanged against PolyStrata — and against our production `strata-poly` lane, which runs PolyStrata's engine through the same serve layer.
2. **"Same as PolyStrata" ≠ "same as what the dashboard consumes today."** splash-dashboard is hardwired to the **Splash engine's** `/status` schema (schema v8 per current context; code tracks the "Schema 6 (Splash 1.2.0)" renames). That is a different schema family entirely (KV pages, SSD spill tier, PLE table, latency bucket histograms, memory governor). So Strata support is **not free** — it needs a new engine-mode adapter (field mapping + panel hiding), not just a new URL.
3. **Recommendation: support it, with an adapter scoped to the Strata serve JSON** (`/v1/status` + `/metrics` JSON), Splash stays default. The adapter is verifiable against our production lane (the one engine we actually run), which dissolves the "we don't run this engine" objection. Details in §6.

---

## 1. Lineage: how the two projects relate

**They are one codebase; PolyStrata is a hand-rolled fork (not a GitHub fork) of Strata.**

- Not a GitHub-level fork, both sides: `gh api` → Strata `fork: false`, PolyStrata `fork: false, parent: none` (2026-12-15).
- **PolyStrata README (its own words):**
  - L65: "PolyStrata is built on [Strata](https://github.com/Niko1221/Strata) by Niko1221."
  - L64: "PolyStrata was created by VecSzn."
  - L24: Qwen3.8-Flash-Next "on a PC with 12 GB or more … Its engine is the Strata project's, unchanged."
  - L26: "The other thirteen run on an engine written for PolyStrata" — i.e. `strata-poly` (L57: Qwen4-35B-A3B "on `strata-poly`").
- **File-level fingerprint** (this investigation, both clones): 9,554 files in Strata, 10,439 in PolyStrata; **5,882 files at identical paths, of which 4,826 (82%) are byte-identical** and 1,056 diverged. Divergence concentrates in `engine/src` (172), `terminal/tools` (158), `terminal/tests` (150), `engine/include` (96), `terminal/serve` (86). The `terminal/` (serve layer) and `engine/` (C++ core) trees are the shared heart; each side has side-branches (Strata: `ling32`, `inkling`, `q4lite` families; PolyStrata: `src/poly`, `model_gate.py`, `models.py`, multilingual READMEs).
- **Authorship overlap:** contributors API — **Niko1221 (the Strata author) is PolyStrata's #1 contributor with 7,226 contributions** (VecSzn: 1,511). Shared authorship is not just "a common author", it is the primary committer on both.
- **Shared engine core:** both repos build the standard `strata` engine from the same program file:
  - `Strata/engine/cmake/strata_gpu_engine.cmake:596` — `add_executable(strata src/program/generate.cpp)`
  - `PolyStrata/engine/cmake/strata_gpu_engine.cmake:554` — same target; **plus** `cmake/strata_poly.cmake:406` — `add_executable(strata-poly src/poly/main.cpp src/poly/engine.cpp …)` (option `STRATA_BUILD_POLY`, `engine/CMakeLists.txt:647`, default ON). PolyStrata's `engine/CMakeLists.txt:4` comment: "Strata Engine - top-level build."
- **What our production `strata-poly` corresponds to:** the `strata-poly` CMake target in `simplexai-labs/PolyStrata/engine/cmake/strata_poly.cmake` — an engine *written for PolyStrata* (own `main.cpp`/`engine.cpp` in `engine/src/poly/`), built from the Strata-derived core, driven by the shared Python serve layer (`terminal/serve/server.py`) — the same layout our production deployment runs.

### Version schemes (three number lines)

| Number | Meaning | Strata (v0.2.32) | PolyStrata (v0.2.20-poly.15) |
|---|---|---|---|
| Release tag | GitHub release of the app/terminal bundle | `v0.2.32` (2026-12-15) | `v0.2.20-poly.N` (poly.9 Dec 1 → poly.15 Dec 15 → poly.16-rc.2 Dec 15) |
| product/terminal | `terminal_version` in `docs/data/release.json` | 0.2.32 | **0.2.20** = the Strata upstream baseline the poly.N series layers on (v0.2.20 published 2026-11-22) |
| engine (self-reported) | CMake `project(strata VERSION x)` → `STRATA_VERSION` macro → `INFO … engine=x` line | 0.1.82 in CMake (`engine/CMakeLists.txt:13`); release.json `engine_version` 0.1.81 | **0.1.66** (`engine/CMakeLists.txt:13`); release.json `engine_version` 0.1.66 |

- The **"engine 0.1.66" line in our production deployment** is the PolyStrata CMake project version; the engine reports it on its INFO line (`engine=` + `STRATA_VERSION`, where `STRATA_VERSION="${PROJECT_VERSION}"` — `Strata/engine/CMakeLists.txt:39`, same in Poly). The serve layer copies `info["engine"]` → `info["version"]` with a `BUILD.json` fallback (`Strata terminal/serve/server.py:922, 1075`; `PolyStrata …:1886, 2037`) — identical logic in both repos.
- So: PolyStrata pins an upstream Strata baseline (0.2.20) and layers `poly.N` increments; the engine version line (0.1.66) is Poly's own, frozen at the fork's engine generation. The two number lines (0.2.x releases vs 0.1.x engine) also diverge *within* Strata (0.2.32 ↔ 0.1.81/82).

### Where each project documents its metrics surface

- `docs/DETAILS.md` API table (Strata L475–497; PolyStrata L540–565 — effectively identical tables): `GET /status`, `GET /slots` ("What the model is doing now"); `GET /metrics` (JSON) ("Everything the Monitor tab shows"); `GET /metrics` with `Accept: text/plain` or `?format=prometheus` (vLLM metric names); `GET /metrics/prometheus` (llama-server names).
- `docs/monitoring/` (identical in both): `prometheus.yml`, `servicemonitor.yaml` (2 minor divergences), `grafana-strata.json`.
- The `v1_status()` docstring in both `server.py` files: "the last request's timings in llama.cpp's names. /metrics has the rest."
- Built-in Monitor web UI in both (`terminal/serve/web/monitor.html`): the dashboard-equivalent that consumes the JSON `/metrics`.

---

## 2. Metrics surface of each engine

### 2.1 Architecture (both repos, identical)

**The engine binary exposes no HTTP.** It is a child process of the Python serve layer, speaking a line protocol on stdout: `INFO` (start facts), `READY`, `T` (token), `PP`, `DONE`/`BDONE` (per-request clock), `ERR`, `FATAL`. All JSON metrics are produced by the **serve layer** (`terminal/serve/server.py`: 10,648 lines in Strata, 16,910 in PolyStrata) from (a) the engine's INFO/DONE lines, (b) its own request records/totals, (c) hardware telemetry (`terminal/serve/telemetry.py`).

→ **Dan's claim, verified:** "Strata exposes its own JSON metrics" — true, but the layer is the serve layer (`terminal/serve/server.py`), not the engine binary. Endpoints (both repos, same paths):

| Endpoint | Auth | Strata (server.py) | PolyStrata (server.py) |
|---|---|---|---|
| `GET /status` | key | 8309–8324 | 14238–14258 |
| `GET /v1/status` | key | 8388–8390 → `v1_status()` 5918–5963 | 14280–14282 → `v1_status()` 10554–10607 |
| `GET /metrics` (JSON; Prometheus text if `Accept: text/plain`/`?format=prometheus`) | key | 8059–8073 | 13977–13991 |
| `GET /metrics/prometheus` (llama-server names) | key | `prometheus()` method | 13968, method 10171 |
| `GET /health`, `/api/health` | **none** | 8290–8295 | 14219–14224 |
| `GET /v1/telemetry` (versioned snapshot, `schema_version: 1`) | telemetry key | 8074 | 14005 |
| `GET /slots`, `/props`, `/v1/models`, `/api-monitor`, `/api/requests` | key | present | present |
| `GET /v1/trace` | telemetry key | — | 13996–14004 (Poly-only) |

Both `/health` handlers report `"service": "strata"` — **PolyStrata self-identifies as "strata" too** (Poly `server.py:14224`).

### 2.2 The engine line protocol (source of all timing metrics)

**DONE line** — one per finished request:

- Standard `strata` engine (identical in both repos, modulo indentation):
  `Strata/engine/src/program/generate.cpp:29339` / `PolyStrata/engine/src/program/generate.cpp:23478`:
  `DONE <produced> <prompt_tokens> <prompt_ms> <decode_ms> <finish> <draft_accepted> <draft_offered> <resume> <hits> <lookups> <ram_blobs> <file_blobs> <file_mb> <read_n> <offload> [chain] chunk=N experts_streamed=N`
- **`strata-poly` engine** (PolyStrata only — the engine our production lane runs): `PolyStrata/engine/src/poly/main.cpp:5378`:
  `DONE <produced> <prompt_tokens> <prompt_ms> <decode_ms> <finish> <guessed_right> <guessed> <resume> <hits> <hits+misses> 0 0 0.0 <read> 0`
  → the **first 15 positional fields of the standard format**, with the expert-tier fields (ram_blobs/file_blobs/file_mb/offloaded) hardcoded to zero and the trailing `chunk=`/`experts_streamed=` omitted.

**INFO line** — start facts, `key=value` pairs ending in `engine=<STRATA_VERSION>`:

- Standard (format string identical in both repos): `generate.cpp:18825` (Strata) / `:16106` (Poly) — `context, kv, kv_resident, expert_slots, experts, expert_cache_mib, expert_slots_primary, …, vram_free_mib, …, vram_elastic, …, engine=`.
- `strata-poly`: `main.cpp:3451` — overlapping keys (`context, expert_slots, experts, expert_cache_mib, pool_workers, conversation_cache_*, vram_free_mib, vram_elastic=1, logit_bias=1`) **plus** poly-only keys (`all_cached, reserve_mib, vram_used_mib, batch_slots, slot_cache, co_read, sessions, cache_flush, vision_shm, pinned_tokens/slots, disk_pins, shared_prefix_*, radix_prefix, prefill_cache_bias*, prefill_prefetch, grammar(_tool), …, conversation_cache_disk_mib`) and **without** the standard's `kv/kv_resident/spec/mtp_max/lookup/cvec/arena_mib/pcie_frac/…`. Same format, additive delta both ways.

**Serve-side parsing (identical code in both repos):**

- DONE → `_parse_done` — **byte-identical** (`Strata server.py:1419–1447` vs `PolyStrata server.py:2474–2502`). Handles the poly subset gracefully: `len(f)` guards mean the zeroed/absent fields simply land as 0 or `None`, and downstream (`pcie_share` etc.) is None-guarded.
- INFO → key=value into `engine.info` (`Strata:1160–1165` `_update_info`; Poly inline `:1953–1956` + `:2037`). Same logic.
- **`last_timings` construction** — `request_timings()` in `terminal/serve/server_parts/core.py` (**byte-identical**, Strata `:407–425` / Poly `:731–749`). Output ("llama.cpp's names"):
  `cache_n, prompt_n, prompt_ms, prompt_per_token_ms, prompt_per_second, predicted_n, predicted_ms, predicted_per_token_ms, predicted_per_second`, plus `draft_n, draft_n_accepted` only when the engine reported drafts; `server.py` appends `at` (`Strata:7151` / `Poly:12915`).

### 2.3 The JSON payloads

**`GET /v1/status`** (`v1_status()`, near-identical):

| Field | Strata | PolyStrata | Note |
|---|---|---|---|
| `service` ("strata"), `model`, `loaded`, `auto_load`, `structured_output`, `engine` (version str), `started`, `uptime_s`, `cache_max_tokens`, `context{native,max_positions}`, `concurrency{serving,requested}`, `dialects`, `vision`, `image_generation`, `activity{requests,in_flight,last_request_at}`, `last_timings`, `vram{<engine vram facts>, elastic}`, `machine{at, gpu{name,used_mib,total_mib,util_pct,temp_c,power_w}, ram{used_gib,total_gib}}` | ✓ | ✓ | same names, same nesting |
| `ling32{…}` (ling32 engine only) | ✓ (`:5953`) | — | engine-family extra |
| `reasoning_effort{…}` | — | ✓ (`:10589`) | |
| `slots[…], activity.queued_requests` | — | ✓ (`:10571, 10595–10597`) | |

**`GET /status`** (keyed; "what the model is doing right now"):

- Strata: `dict(svc.status)` (`busy, queued, started, first_token, prompt_tokens, generated, phase, max_tokens, …`) + `elapsed_s`, `tokens_per_s`, `tokens_per_s_mean` when busy + `api_keys` (`:8309–8324`).
- Poly: same base **merged with the newest live request + telemetry**, plus `bottleneck` from `diagnose_bottleneck()` (`:14238–14258`; `:7722`) — an analytic extra.

**`GET /metrics` JSON** (`Service.metrics()`):

- Both return: `engine{model, max_context, <all INFO facts>, …}`, `live{state, queued, phase, prompt_tokens, prompt_read/total, generated, max_tokens, elapsed_s, tok_s, tok_s_mean, prefill_tok_s_mean, reused, tok_s_window_s, [slots… if batch]}`, `requests` (last 12 finished, per-record fields `prompt_tokens, reused, output_tokens, prompt_ms, decode_ms, decode_tok_s, hit_rate, pcie_share, drafts_offered/accepted, …`), `conversation_cache`, `requests_kept`, `totals{requests, prompt_tokens, reused, output_tokens, prompt_ms, decode_ms, drafts_offered, drafts_accepted}`, `hardware{gpu_*, ram_*, cpu, …}`, `hardware_static`, `history` (minute of per-series history), `time`.
- Poly adds: `bottleneck`, `hardware_static.server_ip`, `live.max_active_decode/active_decode` (batch). Strata adds: `engine.ling32` (ling32 only). (Strata `:5799–5864` vs Poly `:10056–10116`.)
- **Prometheus format** (`terminal/serve/prometheus.py`, 160 vs 162 lines, diff = 3 lines): vLLM-compatible names (`vllm:num_requests_running`, `vllm:kv_cache_usage_perc`, `vllm:prompt_tokens_total`, `vllm:generation_tokens_total`, `vllm:prefix_cache_queries/hits_total`, `vllm:spec_decode_num_draft/accepted_tokens_total`, `vllm:time_to_first_token_seconds` / `inter_token_latency_seconds` / `e2e_request_latency_seconds` histograms over 22 vLLM buckets) + `strata:*` mirrors of the JSON keys; Poly adds `swap_used_bytes`/`swap_total_bytes` gauges.

**`GET /v1/telemetry`** — the only versioned contract: both servers emit snapshots with **`schema_version: 1`**; the client (`terminal/strata_cli/client.py`) refuses mismatches: `if snapshot.get("schema_version") != 1: raise ClientError("incompatible telemetry schema version")` (Strata `client.py:156–157`; same in Poly). **Neither repo puts any `schema_version` in `/status`, `/v1/status`, or the JSON `/metrics`.**

---

## 3. What splash-dashboard consumes today

Source: local checkout, main @ `6ce20d47` (read-only).

**Backend (`dash.py`, 1,027 lines):**

- Proxies the **Splash engine** at `127.0.0.1:8200` → `ENGINE_PATH = "/status"` (`:54–58`); binds `127.0.0.1:8280`.
- `StatusProxy`: Bearer key from `$SPLASH_API_KEY` or an `--engine-record` JSON file `{port, key}` (re-read every poll — the oMLX mechanism, `docs/omlx.md`); 2 s cache (`:65`); 5 s client poll; explicit `engine_down` / `auth` (401/403 retried once) / `record_error` states.
- `reduce()` (`:473–487`): strips Splash-specific blobs (`http`, `images`, `identity.*` except `identity.cache.build_id`), injects `engine_version` (resolved by shelling out to `splash --version`, `:300–315`, cached per `build_id`) and `populated_by`.
- SSE log tail (`/api/log`) of `~/Library/Logs/splash/splash.{out,err}.log` with rotation-safe live-file tracking.

**Frontend (`static/app.js`, 1,884 lines) — the Splash schema it reads** (field paths as used in code):

- Header: `instance.{model, port, pid, started_at}`, `schema_version` (displayed "schema vN", `:326` — **display only, no gate anywhere**), `identity.cache.build_id`, `engine_version`, `maximum_context_tokens`, `ready`, `memory_plan.device.{device_name, gpu_core_count, macos_version}` (`:297–347`).
- KPIs (`:367–418`): `metrics.{decode_tokens_per_second, prefill_tokens_per_second, decode_output_tokens, prefill_input_tokens, draft_acceptance_rate, drafted_tokens, accepted_draft_tokens, metal_failures, ttft_ms{p50,p95,samples}, itl_ms{p50,p95,samples}, current_decode_batch{valid,width,output_tokens,drafted_tokens,accepted_draft_tokens,tokens_per_second}, capacity_failures}`; `cache.{kv_hit_tokens, hits, cold_misses, hit_rate}`.
- Live (`:474–510`): `scheduler.{prefilling, decoding, queued, waiting_prefix, waiting_resources, decode_batches_by_width.b1–b4}`; `active_requests[]{id, phase, priority, prompt_processed, prompt_tokens, generated_tokens, age_ms}`.
- Counters (`:512–524`): `requests.{submitted, completed, cancelled, failed}`, `memory_governor.denied_reservations`, `state.evictions`.
- Memory (`:541–612`): `memory_actual.{current_bytes, peak_bytes}`, `memory_governor.{limit_bytes, system_pressure, headroom_bytes, host_headroom_bytes}`, `memory_pressure`, `memory_plan.budget.{kv_capacity_pages/tokens/bytes, kv_page_bytes, kv_page_tokens, kv_extent_pages, kv_extent_bytes, target_weights_bytes}`, `kv.{pages_allocated, pages_active, pages_cache, pages_free, allocated_bytes, reclaimable_bytes, extent_allocations, extent_releases}`.
- SSD tier (`:634–707`): `disk.{capacity_bytes|limit_bytes, used_bytes, persistent, kv_bytes, kv_demotions, kv_restores, read_bytes, written_bytes, kv_*_failures, kv_demotions_refused, write_behind.refused, writes_gated}`, `kv_spill.{restores.ms{p50,samples}, write_through.failures}`, `cache.{kv_disk_hit_tokens, lost_state_misses}`.
- Experts (`:709–776`): `streamed_experts.{experts, slots, resident, arena_bytes, prefill{routed,read,hit_rate,read_bytes}, decode{…}, shrinks, regrows}`.
- PLE table (`:778–830`): `streamed_table.{table, table_bytes, cache_capacity_rows, cached_rows, cache_bytes, read_bytes, evictions, prefill{unique_rows,read_rows,hit_rate}, decode{…}, prefetch_*, read_errors, read_retries, poisoned, failure}`.
- Histograms (`:214–231, 832+`): `latency.{http_ttft, output_interval, native_queue}` — **cumulative bucket maps** (18 native edges + `+Inf`), client-diffed against a baseline.
- Identity: header is hardcoded **"Splash Engine"** (`static/index.html:448`); engine-restart detection keys off `instance.started_at` (`:204–207`).

Schema lineage in comments: "Schema 6 (Splash 1.2.0): `/status.latency.ttft` renamed to `latency.http_ttft`" (`app.js:222, 1069`); current payload is schema v8 / Splash 1.8.2 per task context. Every panel read is defensive (`|| {}`, null guards) — missing fields render "—", never throw.

**Key observation:** the oMLX work (merged PR #1) was *plumbing only* — oMLX runs the same Splash engine, so the payload schema never changed. A Strata adapter would be the **first true schema adapter** in this repo.

---

## 4. Field-level delta

Two comparisons matter: (A) Strata ↔ PolyStrata (the task's question), (B) Strata/PolyStrata ↔ what the dashboard expects (the cost question).

### A. Strata serve JSON ↔ PolyStrata serve JSON

| Layer | Result |
|---|---|
| Endpoint set | **Same core** (`/status`, `/v1/status`, `/metrics` JSON+Prom, `/metrics/prometheus`, `/health`, `/v1/telemetry`, `/slots`, `/props`, `/v1/models`, `/api-monitor`, `/api/requests`). Poly-only: `/v1/trace`. |
| Engine stdout protocol (INFO/DONE) | **Same format.** strata-poly's DONE is a positional subset (expert-tier fields 0, no trailing kv); its INFO has overlapping + poly-only keys. The identical parser (`_parse_done`) normalizes both into the same `engine.last`/`engine.info` dicts. |
| `/v1/status` shape | **Same fields/nesting.** Poly adds `reasoning_effort`, `slots`, `activity.queued_requests`; Strata adds `ling32` (ling32 engine only). No renames. |
| `/status` shape | Same base; Poly adds `bottleneck` + live-req merge. |
| `/metrics` JSON shape | Same keys; Poly adds `bottleneck`, `hardware_static.server_ip`, `live.max_active_decode/active_decode`; Strata adds `engine.ling32` (ling32 only). |
| `/metrics` Prometheus | Identical vLLM name set; Poly adds 2 swap gauges. |
| `/v1/telemetry` contract | Identical: `schema_version: 1` both sides (the only version field in either schema). |
| `last_timings` | **Byte-identical construction** (`request_timings`): `cache_n, prompt_n, prompt_ms, prompt_per_token_ms, prompt_per_second, predicted_n, predicted_ms, predicted_per_token_ms, predicted_per_second, [draft_n, draft_n_accepted], at`. |
| `schema_version` in `/status`/`/v1/status`/`/metrics` JSON | **Absent in both.** |

**→ SAME-with-deltas.** All deltas are additive on exactly one side; nothing shared is renamed or reshaped. (Caveat: assessed at today's mains — Strata ships ~1 release/2 days, Poly ~3 poly bumps/week; expect further additive drift. The dashboard's defensive-read style already tolerates that.)

### B. Dashboard-expects (Splash schema) ↔ Strata/PolyStrata serve JSON

| Metric concept | Splash field (dashboard reads) | Strata/Poly field | Status |
|---|---|---|---|
| Model id | `instance.model` | `v1_status.model` | **renamed path** |
| Engine version | `identity.cache.build_id` + `engine_version` (via `splash --version` subprocess) | `v1_status.engine` (INFO `engine=`; e.g. "0.1.66") | **different mechanism, same concept** — drop the subprocess, read the field |
| Schema version | `schema_version` | *(none)*; only `/v1/telemetry` has `schema_version: 1` | **missing** (header would show "—"; no gate exists) |
| Context window | `maximum_context_tokens` | `context.native` / `cache_max_tokens` | renamed |
| Ready state | `ready` | `loaded` (+ `auto_load`) | renamed |
| Uptime/start | `instance.started_at` | `started`, `uptime_s` | renamed (restart-detection must follow) |
| Decode tok/s | `metrics.decode_tokens_per_second` — **engine-lifetime** | `last_timings.predicted_per_second` — **last request**; lifetime computable from `/metrics` `totals.decode_ms / output_tokens` | **basis differs** |
| Prefill tok/s | `metrics.prefill_tokens_per_second` — lifetime | `last_timings.prompt_per_second` (last) / `totals.prompt_ms / prompt_tokens` (lifetime) | basis differs |
| Draft acceptance | `metrics.draft_acceptance_rate` — lifetime | `last_timings.draft_n_accepted/draft_n` (last) or `totals.drafts_accepted/drafts_offered` (lifetime) | basis differs |
| TTFT / ITL distribution | `latency.http_ttft / output_interval` — cumulative bucket histograms (18 edges) | **none in JSON.** Prometheus format *does* have `vllm:time_to_first_token_seconds` / `vllm:inter_token_latency_seconds` histograms (22 vLLM buckets) | **missing in JSON** (available only by scraping Prometheus text) |
| Cache hit | `cache.{kv_hit_tokens, hits, cold_misses, hit_rate}` | `last_timings.cache_n` (tokens, last req); `/metrics` `conversation_cache` view + `totals.reused` (tokens) + per-request `reused/hit_rate` (lookups) | **partial** (token- and lookup-based numbers exist, different paths) |
| Request counters | `requests.{submitted, completed, cancelled, failed}` | `/metrics` `totals.requests` + per-record `requests[].finish` (`stop|length|cancel|nonfinite`) | equivalent-ish |
| Scheduler state | `scheduler.{prefilling, decoding, queued, waiting_*}` | `/metrics` `live.state` (reading/generating/idle/unloaded), `live.queued`, (+batch `slots`) | **coarser** |
| Active requests | `active_requests[]` (per-request rows) | `/metrics` `live` (single newest) + `/v1/status.slots` (batch mode only) | **missing** (partial in batch) |
| Memory (resident/limit/pressure) | `memory_actual.*`, `memory_governor.*` (bytes + pressure enum) | `machine.ram.{used_gib,total_gib}`, `machine.gpu.*`, `/metrics` `engine` INFO facts (`vram_free_mib`, `arena_mib`, `expert_cache_mib` — **static at start**) | **coarser** |
| KV pool pages | `kv.pages_*`, `memory_plan.budget.*` | no equivalent | **missing** |
| SSD spill tier | `disk.*`, `kv_spill.*` | no JSON equivalent (poly INFO exposes `park_checkpoints`/`conversation_cache_disk_mib` as static facts) | **missing** |
| Expert streaming | `streamed_experts.{experts, slots, resident, …, prefill/decode{routed,read,hit_rate,read_bytes}}` | `/metrics` `engine.{experts, expert_slots, expert_cache_mib, vram_free_mib, arena_mib}` (static); per-request `hit_rate`, `ram_blobs/file_blobs/file_mb` in `requests[]` (poly engine reports 0) | **partial/static** (no live resident count in JSON) |
| PLE table | `streamed_table.*` | no equivalent | **missing** |
| Hardware | `memory_plan.device.{device_name, gpu_core_count, macos_version}` | `machine.gpu.name`, `hardware.*` (telemetry), `v1_status.machine` | equivalent |

**Net:** ~8 concepts map cleanly (rename), ~5 are partial/coarser/basis-different, ~6 Splash panels have no Strata-side source (KV pool, SSD tier, PLE, per-active-request, batch-width distribution, latency histograms in JSON). This is exactly the shape of Dan's "only showing metrics the selected engine actually provides" — the hiding is the bigger chunk of the adapter.

---

## 5. Verdict

**SAME-with-deltas** (Strata ↔ PolyStrata), with the deltas enumerated in §4A:

- **Identical:** endpoint core, field names and nesting of `/status`, `/v1/status`, `/metrics` JSON and Prometheus; `last_timings` (byte-identical builder, llama.cpp names); engine INFO/DONE protocol + identical parsers; `/v1/telemetry` contract (`schema_version: 1`).
- **Additive (Poly):** `/v1/status.reasoning_effort/.slots/.activity.queued_requests`, `/status.bottleneck`, `/metrics.bottleneck`, `hardware_static.server_ip`, 2 Prometheus swap gauges, `/v1/trace`.
- **Additive (Strata):** `ling32` blocks (ling32 engine only).
- **Exhaustive field-level inventory + the dual-engine intersection spec the implementation consumes: §7** (code-path diff at the pinned commits; consume-only surface §7.8, strata-poly degraded-field flags §7.6).
- **Engine variant note (production-relevant):** the `strata-poly` engine emits a DONE positional subset (expert-tier fields zeroed) and an INFO with a different key set — same format, normalized by the shared parser; the JSON the dashboard would see is unaffected beyond absent fields.
- **No `schema_version`** anywhere in the main JSON endpoints (both projects); the versioned surface is `/v1/telemetry` only.

**Confidence: high** that today's Strata and PolyStrata serve layers are the same schema. Source-level only — I did not probe any live engine or run either binary; both repos' code paths are byte-identical or additive, which is about as strong as it gets short of a live payload.

---

## 6. Recommendation for Rick

**Support it — with an adapter scoped to the Strata serve JSON (a `strata` engine mode). Splash stays default.**

Why yes:

1. **Your condition is met, and more:** the schemas are not just the same — they are the *same code* (82% byte-identical files; identical `request_timings`, `_parse_done`, `prometheus.py`). One adapter covers Strata, PolyStrata, and **the production lane we already run** (its gate serves `/status` and `/v1/status`). The "we don't run this engine" objection dissolves: Dan's adapter would be testable against our production deployment, and a regression in the shared protocol would show up there first.
2. **The adapter is bounded.** The discovery work (this report) is the hard part; the mapping spec is §4B. Scope it to:
   - Poll **`/v1/status`** (stable shape: model, engine version, context, uptime, `last_timings`, `vram`, `machine`) + **`/metrics` JSON** (lifetime `totals`, `live`, `requests`, `conversation_cache`, hardware) — auth via the existing `$SPLASH_API_KEY`/record-file plumbing.
   - **Header:** model, engine version straight from `v1_status.engine` (no `splash --version` subprocess for this mode), schema shows "strata" or "—".
   - **KPIs:** last-request rates from `last_timings.predicted_per_second`/`prompt_per_second`; offer lifetime rates computed from `totals` — **label the basis honestly** (Splash KPIs are engine-lifetime; Strata's headline number is the last request).
   - **Hide, don't fake:** KV pool, SSD tier, PLE, active-requests table, batch-width distribution, latency histograms (no JSON source). Optionally: TTFT/ITL p50/p95 could be added later by scraping the Prometheus text format (`vllm:time_to_first_token_seconds` histograms exist) — not required for v1.
   - **Keep:** the 2 s cache, 5 s poll, auth-injection, `engine_down`/`auth` states, SSE log tail (local log path via `--log-out` — for a remote engine the log panel is N/A; the logs live on the engine's host, same as the oMLX-remote case).
3. **What Dan's proposal would break if done without care** (all in the dashboard, none in the engines):
   - `dash.py reduce()` assumes the Splash payload (`identity.cache.build_id`, pops `http`/`images`) — needs a per-engine reducer branch; unbranched, a Strata payload renders every panel "—" and the version falls back to "—".
   - Restart detection keys off `instance.started_at`; Strata's is top-level `started` in `/v1/status` — the divider logic must map it.
   - Hardcoded "Splash Engine" branding + launchd/`ai.splash.serve` copy in banners — make identity engine-parameterized.
   - No schema-version gate exists today (display only, `app.js:326`), so nothing hard-fails on the missing `schema_version` — but the adapter should assert `service == "strata"` on `/v1/status` as its sanity check (note: PolyStrata also answers `"strata"`, so that check accepts both, which is what you want).

**Effort estimate:** plumbing is 90% present (record file, cache, auth, SSE, defensive rendering — the oMLX machinery); the delta work is one adapter module (~the mapping table in §4B) + panel-visibility logic + engine-mode flag + docs. Same order of magnitude as the oMLX work plus schema mapping.

**What would change this recommendation:** (a) if Strata/PolyStrata started *renaming* shared JSON fields instead of adding (drift so far is purely additive — worth a re-check when our production lane moves to poly.16+); (b) if we want the dashboard to stay Splash-only by principle, the honest alternative is a separate Strata dashboard (Dan offered that fork in the issue) — but then the dashboard would maintain two codebases for the same metrics, which the adapter avoids.

---

## 7. Exhaustive PolyStrata-only additions + dual-engine intersection spec

**Purpose.** §4A and §5 summarized the deltas; this section is the field-level record the dashboard's engine-support layer consumes: every JSON field PolyStrata's serve layer emits that Strata's does not (and vice versa), the exact Prometheus surface, the per-engine-variant INFO key-set differences, the strata-poly degraded-field flags, and — at the end — the definitive intersection table: the fields safe to read against both engines.

**Sources (pinned, same as the rest of the report):** `Niko1221/Strata` @ `16d6fc8d`, `simplexai-labs/PolyStrata` @ `24934ae9`. Drift check (2026-12-16, at delivery): both repos' main HEADs (`51c71e19`, `5d1dc8a0`) were byte-identical to the pinned commits on `terminal/serve/server.py`. Review re-check (later on 2026-12-16): PolyStrata's main (`fb694971`) is still byte-identical to the pin; Strata's main has moved on (`4f07a6b1`, +62 commits) with a one-line `server.py` insertion at `:4463` — the Strata line numbers below therefore hold **only at the pinned commit `16d6fc8d`**, not at current main.

### 7.1 Method (how exhaustiveness is proven)

Not sampling. For each serve surface I diffed the exact response-construction code path — the function that builds the dict that gets JSON-encoded — in both repos at the pinned commits, key by key:

- `/v1/status` → `Service.v1_status()`: Strata `terminal/serve/server.py:5918–5963` vs Poly `:10554–10607`.
- `/metrics` JSON → `Service.metrics()`: Strata `:5799–5864` vs Poly `:10056–10087`, including Poly's `live` builder `_live_state()` `:10014–10054` (Strata builds `live` inline inside `metrics()`, `:5808–5848`).
- `/status` → the `do_GET` handlers (Strata `:8309–8324` vs Poly `:14238–14258`) plus **every writer** to the shared `self.status` dict: init (`:4675` / `:7925`), request-start `st.update(...)` (Strata `:6710–6714`; Poly solo `:12130–12136` and batch `:12177–12181`), maintenance phase (Strata `:4973–4975`; Poly `:9050–9052`), recovery recorder (Strata `:6907–6910`; Poly `_record_reasoning_recovery` `:11787–11800`).
- Per-request `requests[]` records: the record dict at Strata `:7111–7133` vs Poly `:12872–12896`; `totals` init Strata `:4701–4703` vs Poly `:7951–7954`.
- `last_timings` → `request_timings()` in `terminal/serve/server_parts/core.py`: Strata `:407–429` vs Poly `:731–753` (**byte-identical**, diff-verified), plus the `at` append at Strata `:7151` / Poly `:12915`.
- `conversation_cache` → `conversation_cache_view()` in `server_parts/engines.py`: Strata `:402–420` vs Poly `:422–432` (identical field names; one semantic difference in `enabled` — 7.8.7).
- `hardware` / `hardware_static` / `history` → `terminal/serve/telemetry.py` in both: `sample()` Strata `:1942–1985` / Poly `:1958–2022`; `self.static` init `:1901–1914` / `:1920–1933`; `_loop` history series `:2020–2028` / `:2049–2057`.
- Prometheus text → `terminal/serve/prometheus.py` (160 vs 162 lines; diff-verified, 3-line delta) + the llama-server-format `prometheus()` method Strata `:5866–5917` vs Poly `:10170–10223` (diff-verified, 1-metric delta).
- Engine protocol → the DONE / INFO / VRAM / CSTAT / TTRACE format strings in the C++ (cited in 7.4–7.6) and the serve-side parsers: `_parse_done` (**byte-identical**, Strata `:1419–1441` / Poly `:2474–2496`), INFO ingestion (Strata `_update_info` `:1160–1165`; Poly inline `:1953–1956` + merge `:2050`).
- Route inventory: every `if path == …` in both `do_GET`s (Strata `:7978–8390`, Poly `:13896–14290`). The JSON metrics routes are exactly the three in scope, plus `/v1/telemetry` (identical versioned contract: `normalize_legacy(metrics(), v1_status())`, Strata `:8074` / Poly `:14005`), `/health` (both, small delta — 7.2.4), `/slots` (both, shape delta — 7.8.5), `/api/requests` (**byte-identical**, Strata `:8249–8257` / Poly `:14180–14188`) and `/api/expert-heat` (identical `serve/expert_heat.py`, 68 lines both).

A field counts as "PolyStrata-only" (or "Strata-only") only if its key string appears in one repo's response-construction path and has no counterpart in the other's. Conditional fields (batch mode, wrap mode, opt-in features, engine variant) are listed with their guard condition.

### 7.2 PolyStrata-only JSON fields (exhaustive)

#### 7.2.1 `/v1/status`

| Field | Type | Semantics | Emitting code (PolyStrata) | Absence proof (Strata) |
|---|---|---|---|---|
| `reasoning_effort` | dict | Effective `reasoning_effort` metadata for the loaded model: `effort_position` (`"start"\|"end"`), `default_effort` (str\|None, per-family normalization), and `supported_efforts` (list[str]; present only for the families where it is known: hy4 / inkling / qwen4) | `:10589` → `reasoning_effort_info()` `:8784–8837`; position `:8776–8782`; supported lists `:8765–8774` | The `v1_status()` dict literal `:5934–5963` has no such key; `reasoning_effort_info` does not exist in Strata's server.py (no match) |
| `slots` | list[dict] | llama.cpp-compatible per-slot status (one entry per engine slot; a single entry when solo), `[]` when the model is not loaded. Per entry: `id` (int), `n_ctx` (int), `is_processing` (bool), `n_prompt_tokens` (int), `phase` (`"prefilling"\|"generating"\|"idle"`), `prefill_done` (int), `prefill_total` (int), `queued_requests` (int) | `:10597` → `slots_status()` `:10239–10340` | No `slots_status` in Strata (no match); the `v1_status()` dict `:5934–5963` emits no `slots`. (Strata's `/slots` *route* is built inline instead — 7.8.5.) |
| `activity.queued_requests` | int | max(status `queued`, terminal-request rows in `queued`/`waiting`, batch `waiting`/`admitting`) | `:10595` → `queued_requests()` `:10224–10237` | Strata's `activity` dict literal `:5949–5951` has exactly 3 keys: `requests, in_flight, last_request_at` |
| `structured_output.tool_call_grammar` | bool | Qwen XML tool-call grammar availability | `:10580` → `supports_tool_call_grammar()` `:10357–10370` | Strata's `structured_output` literal `:5937–5938` has exactly 4 keys: `formats, method, constrained_decoding, stream_buffered` |

**Value-level deltas in shared fields** (same keys, values engine-dependent — not new fields): `structured_output.method` — Strata literal `"prompt_and_validate"` (`:5937`) vs Poly `"constrained_decoding"` when the engine advertises `grammar=1` (`:10577`); `.constrained_decoding` — Strata literal `False` vs Poly computed (`:10578`); `.stream_buffered` — Strata literal `True` vs Poly `not cd` (`:10579`). With the standard engine the Poly values equal the Strata ones, so the dashboard may read the keys safely but must not treat the values as constants.

#### 7.2.2 `/status`

| Field | Type | Semantics | Emitting code (PolyStrata) | Absence proof (Strata) |
|---|---|---|---|---|
| `bottleneck` | dict | Deterministic one-line diagnosis, **always present** in Poly's /status. `code` (`"unloaded"\|"swap_pressure"\|"queue_wait"\|"idle"\|"ssd_cold_experts"\|"cold_prefill"\|"healthy"`), `severity` (`"ok"\|"warn"\|"critical"`), `summary` (str), `details` {`swap_gib`, `ram_pct`, `memory_pressure`, `disk_read_mb`, `gpu_util`, `tok_s`, `prefill_tok_s`, `prompt_read`, `prompt_total`, `reused`, `queued` — each None-safe} | `:14257` → `diagnose_bottleneck()` `:7722–7862` | The /status handler `:8309–8324` never sets it; `diagnose_bottleneck` does not exist in Strata (no match) |
| `reasoning_repeat_coverage` | float\|None | Repetition coverage when a wrap-mode recovery fired | `_record_reasoning_recovery` `:11793` (wrap mode only), written to the request status `st` that /status returns in solo mode | Strata's recovery path (`:6907–6910`) writes only `st["reasoning_recoveries"]` to the status; the coverage goes to the terminal `trace` row, not /status |
| `reasoning_hesitation_score` | float\|None | Hesitation score, wrap mode only | `:11794` (same recorder); initialized/cleared at request start `:12134`, `:12181` | No "hesitation" anywhere in Strata's server.py (no match) |

Note (corrects a wording in §2.3): Poly's /status does **not** merge the newest live request into the response JSON — the merge at `:14243–14244` is used only to compute `bottleneck` (via `_live_state` at `:14246`); the response dict is the plain `self.status` plus `elapsed_s`/`tokens_per_s`/`tokens_per_s_mean` and `bottleneck`.

#### 7.2.3 `/metrics` JSON

| Field | Type | Semantics | Emitting code (PolyStrata) | Absence proof (Strata) |
|---|---|---|---|---|
| `bottleneck` (top level) | dict | Same schema as 7.2.2 | `:10087` | The `metrics()` return dict `:5860–5864` has no such key |
| `hardware_static.server_ip` | str\|None | The host's LAN IP (no port), resolved once at start | `:10080–10082`; `machine_ip()` `:15513`; assigned `:15542` | No `server_ip` in Strata (no match) |
| `live.max_active_decode` | int | Decode-slot cap | `:10049–10050` (batch mode, `_live_state`; emitted only when the engine exposes `_effective_max_active_decode`) | Strata's inline live builder `:5831–5844` has no such key |
| `live.active_decode` | int | Current active decode slots | `:10051` (same guard) | same |
| `totals.degenerate_loop_aborts` | int | Replies stopped early by the degenerate-output / tool-call loop circuit breaker | init `:7954`; incremented `:12908` | No "degenerate_loop" in Strata's server.py (0 matches) |
| `hardware.swap_used` | int bytes\|None | Swap in use (psutil / macOS `vm.swapusage` / `/proc/meminfo`) | `telemetry.py:2009–2011` → `read_swap` `telemetry.py:1715–1740` | No "swap" in Strata's telemetry.py (no match) |
| `hardware.swap_total` | int bytes\|None | Swap total | `telemetry.py:2009–2011` | same |
| `hardware.gpu_mem_alloc` | int\|None | The device working set on macOS unified memory; single-GPU only, when the reader exposes `mem_alloc` | `telemetry.py:1986–1989` | No match in Strata's telemetry.py |
| `hardware.gpu_mem_util` | float\|None | NVML (NVIDIA) memory utilization % | `telemetry.py:100` | Strata's NVML reader has no `mem_util` (diff-verified) |
| `hardware.gpu_sm_clock_mhz` | int\|None | NVML SM clock | `telemetry.py:122` | same |
| `hardware.gpu_mem_clock_mhz` | int\|None | NVML memory clock | `telemetry.py:123` | same |
| `hardware.gpu_throttle_reasons` | int\|None | NVML throttle bitmask | `telemetry.py:124` | same |
| `requests[].reasoning_hesitation_score` | float | Per finished request, wrap mode only | record `:12885–12887` (value recorded at `:11794`) | Not in Strata's record `:7111–7133` |
| `requests[].degenerate_loop_guard` | str\|None | Name of the guard that stopped the reply | record `:12896` | Not in Strata's record |
| `engine.<strata-poly INFO keys>` | various | The `engine` block spreads every key of `engine.info` (`:10071–10075`), so every strata-poly-only INFO key from 7.5 also appears in `/metrics.engine` when the engine is strata-poly (e.g. `all_cached`, `reserve_mib`, `vram_used_mib`, `grammar`, `batch_slots`, …) | `:10071–10075` | Strata's spread is the same mechanism (`:5849–5853`) with the standard INFO key set |

**Cgroup nuance (shared fields, different basis):** under a cgroup quota Poly's `hardware.cpu`/`ram_used`/`ram_total` and `hardware_static.cores`/`threads` report the container's quota, not the host (`telemetry.py:2001–2011`, `:1929–1930`). The keys are shared; the values are basis-different in containerized deployments.

#### 7.2.4 `/health` (adjacent surface — not one of the three, but dashboards often poll it)

- Poly adds `api_monitor` (bool, `:14222`) and `cvec` (dict `{loaded, enabled}`, `:14223`; state `:74`).
- Strata adds `family` (model-family str\|None, `:8292`).
- Shared: `status, max_context, model, images, api_key, image_generation, loaded, service` (both answer `service: "strata"`). Value delta: `images` is `has_vision()` in Strata (`:8293`) vs `vision is not None or has_vision()` in Poly (`:14221`) — Poly also counts the vision-shm reader.

### 7.3 PolyStrata-only Prometheus surface (exhaustive)

Two text formats are served: `/metrics` with `Accept: text/plain` / `?format=prometheus` (vLLM names, `serve/prometheus.py`) and `/metrics/prometheus` (llama-server names, `prometheus()` method).

**vLLM format** — diff-verified: the entire file delta is 3 lines (2 cosmetic name mentions + 2 gauges). Poly-only:

- `swap_used_bytes` (gauge) — from `hardware.swap_used` — `prometheus.py:161`
- `swap_total_bytes` (gauge) — from `hardware.swap_total` — `prometheus.py:162`

Shared names (26): `vllm:num_requests_running`, `vllm:num_requests_waiting`, `vllm:kv_cache_usage_perc`, `vllm:prompt_tokens_total`, `vllm:generation_tokens_total`, `vllm:request_success_total`, `vllm:prefix_cache_queries_total`, `vllm:prefix_cache_hits_total`, `vllm:spec_decode_num_draft_tokens_total`, `vllm:spec_decode_num_accepted_tokens_total`, `vllm:num_preemptions_total` (constant 0), the histograms `vllm:time_to_first_token_seconds` / `vllm:inter_token_latency_seconds` / `vllm:e2e_request_latency_seconds` (22 vLLM buckets each), and the `strata:` mirrors `strata:live_state{state=}`, `strata:live_tok_s`, `strata:live_prefill_tok_s_mean`, `strata:live_prompt_read`, `strata:live_slots{state=}`, `strata:engine_max_context`, `strata:totals_prompt_seconds_total`, `strata:totals_decode_seconds_total`, `strata:last_hit_rate`, `strata:last_decode_tok_s`, `strata:gpu_util{gpu=}`, `strata:gpu_mem_used_bytes{gpu=}`, `strata:gpu_mem_total_bytes{gpu=}`, `strata:gpu_temp_celsius{gpu=}`, `strata:gpu_power_watts{gpu=}`, `strata:cpu`, `strata:ram_used_bytes`, `strata:ram_total_bytes`.

**llama-server format** — diff-verified: the row lists differ by exactly one metric. Poly-only:

- `strata:degenerate_loop_aborts_total` (counter) — `server.py:10207–10208`

Shared names: `llamacpp:prompt_tokens_total`, `llamacpp:prompt_tokens_cached_total`, `llamacpp:prompt_seconds_total`, `llamacpp:tokens_predicted_total`, `llamacpp:tokens_predicted_seconds_total`, `llamacpp:prompt_tokens_seconds`, `llamacpp:predicted_tokens_seconds`, `llamacpp:requests_processing`, `llamacpp:requests_deferred`, `strata:requests_total`, `strata:drafts_offered_total`, `strata:drafts_accepted_total`, `strata:tool_calls_unread_total`, `strata:tool_markup_retries_total`, `strata:tool_args_repaired_total`, `strata:model_loaded`, `strata:conversation_cache_parked`, `strata:conversation_cache_parks_total`, `strata:conversation_cache_restores_total`, `strata:conversation_cache_evictions_total`, `strata:conversation_cache_refused_total{reason=}` (Strata `:5881–5916` / Poly `:10185–10222`).

### 7.4 `/v1/trace` — PolyStrata-only endpoint (EXCLUDE for the dual-engine dashboard)

Route: `GET /v1/trace?since_ms=&until_ms=`, telemetry-key auth — Poly `server.py:13992–14004`. No counterpart route and no `v1_trace` method in Strata (no match).

Returns `trace_snapshot()` (Poly `:10089–10168`):

```
{ "schema": "polystrata.trace/v1",
  "server_time_ms": <unix ms>,
  "engine": { "model": str, "backend": str|None, "binary_trace": bool, "max_context": int },
  "events": [ … ] }
```

- **When it is populated:** the engine's `TTRACE` stdout lines — opt-in via `--trace-events`, config `trace_events`, or env `STRATA_TRACE_EVENTS` (`trace_events_args`, Poly `:7009–7013`) — are ingested into a 4096-entry ring (`:1868`; ingest `:2225–2232`). strata-poly emits `TTRACE` for the kinds `decode_window`, `request_done`, `prefill_chunk` (`engine/src/poly/main.cpp:1334, 3526, 3553, 3575, 4361, 5372`; event format `main.cpp:205–232`: `kind, ts_ms, dur_ms, gpu_experts, cpu_experts, tmac_cpu_experts, batch_cached, batch_staged, swapped_experts, ahead_sent, ahead_used, htod_bytes, htod_count, cpu_ms, route_wait_ms, stage_wait_ms[, warm_pin_swaps]`, plus request extras `prompt_tokens, reused, prompt_read, prompt_ms, generated, decode_ms, finish, drafts_offered, drafts_accepted`).
- **History fallback:** with an empty ring, the endpoint synthesizes `request_done` events (flagged `source: "history_fallback"`) from the finished-request history (Poly `:10097–10127`).
- **Ruling: EXCLUDE** — no Strata route; the payload is an engine-internals profiler stream for external profilers, not a serve metric.

### 7.5 Engine INFO key-set differences

The INFO line is parsed into `engine.info` (Strata `_update_info` `server.py:1160–1165`; Poly inline `:1953–1956`, merged `:2050`) and spread into the `/metrics` `engine` block (Strata `:5849–5853`; Poly `:10071–10075`). The standard engine's INFO format string is identical in both repos (`engine/src/program/generate.cpp:18825` Strata / `:16106` Poly); the **strata-poly** engine's is different (`engine/src/poly/main.cpp:3451–3459`).

**Standard-engine INFO keys (both repos, 29 always + conditional):**
`logit_bias, context, kv, kv_resident, expert_slots, experts, expert_cache_mib, expert_slots_primary, expert_cache_primary_mib, spec, mtp_max, lookup, vram_free_mib, cvec, arena_mib, pool_workers, pcie_frac, spec_min_p, conversation_cache_mib, conversation_cache_slots, conversation_cache_min_free_mib, conversation_cache_min_tokens, tail_role_token, vram_elastic, prefill_cap, prefill_stages, stream_all_min, prefill_pipe, engine` + `batch_slots, slot_cache, batch_groups` under `--batch` (`slot_read` additionally under `--batch` + `STRATA_WITH_LOOP`) + the Strata build-flag keys `loop_passes, loop_cd_omega, loop_cd_thinking` (`STRATA_WITH_LOOP` only, Strata).

**strata-poly INFO keys (PolyStrata only, `main.cpp:3451–3459`, 34 always + 3 conditional):**
`context, expert_slots, experts, all_cached, expert_cache_mib, pool_workers, conversation_cache_mib, conversation_cache_slots, conversation_cache_min_free_mib, reserve_mib, vram_free_mib, vram_used_mib, vram_elastic, batch_slots, slot_cache, co_read, sessions, cache_flush, vision_shm, bin_tok, logit_bias, pinned_tokens, pinned_slots, disk_pins, shared_prefix_mib, prefix_at, shared_prefix_persist, radix_prefix, prefill_cache_bias, prefill_cache_bias_max, prefill_prefetch, grammar, grammar_tool, engine` + `checkpoint_dtype, park_checkpoints, conversation_cache_disk_mib` when checkpointed/parked conversations are enabled (`:3454–3458`).

**In strata-poly, absent from the standard INFO (→ also absent from `/metrics.engine` when the engine is strata-poly — i.e. on our production lane):** `kv, kv_resident, expert_slots_primary, expert_cache_primary_mib, spec, mtp_max, lookup, cvec, arena_mib, pcie_frac, spec_min_p, conversation_cache_min_tokens, tail_role_token, prefill_cap, prefill_stages, stream_all_min, prefill_pipe` (+ `batch_groups`, `slot_read` under `--batch`; + `loop_*` in Strata builds).

**In the standard INFO, absent from strata-poly (→ only present in `/metrics.engine` on standard-engine instances):** `all_cached, reserve_mib, vram_used_mib, co_read, sessions, cache_flush, vision_shm, bin_tok, pinned_tokens, pinned_slots, disk_pins, shared_prefix_mib, prefix_at, shared_prefix_persist, radix_prefix, prefill_cache_bias, prefill_cache_bias_max, prefill_prefetch, grammar, grammar_tool` (+ the conditional `checkpoint_dtype, park_checkpoints, conversation_cache_disk_mib`).

**How each reaches the serve JSON (mechanism):**

- Every INFO key → `engine.info[k]` → `/metrics.engine[k]` (the spread above). Integer-valued keys are coerced to int by the parser (`:1164` / `:1956`); the rest stay strings.
- `engine` key → `v1_status.engine` (version) in both (Strata `:5939`, Poly `:10582`; `BUILD.json` fallback Strata `:922` / Poly `:1886`).
- `vram_elastic` → `v1_status.vram.elastic` (Strata `:5956`, Poly `:10600`).
- `conversation_cache_mib` / `conversation_cache_slots` → `conversation_cache.budget_mib` / `.slots` (engines.py Strata `:405` + inkling fallback `:406–413`, `slots` `:416` / Poly `:425`, `:428`).
- `grammar` / `grammar_tool` (strata-poly only) → `supports_constrained_decoding()` (Poly `:10345–10352`) and `supports_tool_call_grammar()` (Poly `:10357–10370`) → the `structured_output` values in `/v1/status` (7.2.1). With the standard engine the `grammar` key is absent, so these evaluate False even under the PolyStrata serve layer.
- **strata-poly live updates:** the `CSTAT` stdout line (emitted whenever the expert cache changes, `main.cpp:3495–3505`: `expert_slots, experts, all_cached, expert_cache_mib, vram_free_mib, vram_used_mib`) is applied by `_update_cache_info` (Poly `:2151–2170`, ingested at `:2235–2236`) — so under strata-poly those six `/metrics.engine` keys are **live**, while on the standard engine they are static-at-start.
- **VRAM command:** the response fills `engine.info["vram"]` → `v1_status.vram` in both (builder Strata `:1485–1501` / Poly `:2573–2585`). Standard format (`generate.cpp:19421–19424` / `:16638–16641`): `reserve_mib, expert_slots, expert_slots_full, expert_cache_mib, expert_cache_full_mib, vram_free_mib, prompt_chunk, cards=<per-GPU> [device=… vram_free_on_device_mib=…]`. strata-poly format (`main.cpp:4589–4593`): the same seven keys **plus** `experts, all_cached`, **without** `cards`/`device` fields.

### 7.6 Degraded-on-strata-poly flags (schema-compatible, engine-degraded)

When the serve layer runs the **strata-poly** engine — as our production lane does — the DONE line is the positional subset at `engine/src/poly/main.cpp:5378–5380`: the first 15 positional fields of the standard format (`engine/src/program/generate.cpp:29339` / `:23478`), with the expert-tier fields hardcoded to zero and the trailing `chunk=` / `experts_streamed=` omitted. The byte-identical parser (`_parse_done`, Strata `:1419–1441` / Poly `:2474–2496`) maps DONE positions 11–13 → `ram_blobs`/`file_blobs`/`file_mb` and position 15 → `offloaded`. Fields that are present in **both** engines' JSON but **zeroed, stale, or semantics-shifted** under strata-poly:

| Field (serve JSON path) | Value under strata-poly | True meaning (standard engine) | Emit site |
|---|---|---|---|
| `requests[].ram_blobs` | 0 (hardcoded, `main.cpp:5378`) | expert blobs read from the RAM tier | record Strata `:7125` / Poly `:12891` |
| `requests[].file_blobs` | 0 (hardcoded) | expert blobs read from the file tier | Strata `:7125` / Poly `:12891` |
| `requests[].file_mb` | 0.0 (hardcoded) | MB read from the file tier | Strata `:7126` / Poly `:12891` |
| `requests[].pcie_share` | 0.0 (`offloaded`=0 → `0/routed`; None only when `lookups`=0) | share of routed experts computed over PCIe / another GPU | Strata `:7107–7109` / Poly `:12866–12868` |
| DONE trailing `chunk`, `experts_streamed` | absent (no key=value tail) | the first chunk of the request's longest batched segment; expert blobs streamed host→device | parsed Strata `:1435` / Poly `:2490`; **not exposed in any serve JSON** (internal use only, Strata `:6288`) |
| `engine.expert_slots` | **semantics shift, not zeroed:** strata-poly reports the *currently cached expert count* (live via CSTAT, `main.cpp:3451`); the standard engine reports *allocated slot capacity* (static, `generate.cpp:18825`) | capacity: total expert-cache slots | INFO lines cited |
| `engine.expert_cache_mib` | **semantics shift:** strata-poly = *currently cached* MiB (live); standard = *allocated* cache MiB | allocated expert-cache size | same |
| `v1_status.vram.{cards, per_device, device, vram_free_on_device_mib}` | absent under strata-poly (its VRAM response has no `cards=` segment, `main.cpp:4589`) | per-GPU mapped/free MiB (standard `generate.cpp:19421`; `device=` when a device is selected) | `info["vram"]` builders, 7.5 |
| `v1_status.vram.{experts, all_cached}` | present **only** under strata-poly | (the standard VRAM line has neither) | same |

Not degraded (checked, and fine under strata-poly): `hit_rate`, `requests[].reused` (DONE positions 8–10 carry the real resume/hits/lookups), `last_timings` (drafts from positions 6–7, `prompt_read` from 14), and the serve-computed `live.*` (built from the serve layer's own clock, not the DONE line).

**Dashboard consequence:** on the PolyStrata instance (strata-poly engine), render `ram_blobs` / `file_blobs` / `file_mb` / `pcie_share` as "—" (or hide the expert-tier panel) rather than as measured zeros — the zero is a protocol artifact, not a measurement. Never render `engine.expert_slots` as capacity: under strata-poly it is the resident count; pair it with `engine.experts` as the total (the way the CSTAT line does).

### 7.7 Strata-only complement (brief)

- **`ling32` block** (ling32 engine family only; absent from PolyStrata — `terminal/serve/ling32_kind.py` does not exist in the Poly repo, 404 at the pinned commit). Shape (`stats_view`, Strata `ling32_kind.py:330–362`): `tier`, `experts{vram_ranks, ram_ranks, ssd_ranks, dyn_slots}`, `lookahead_k`, `prefetch`, `turbo_ssd`, `spec`, `h2d_gbps`, `mtp{on, acceptance, tokens_per_verify, k, drafts_accepted_total, drafts_offered_total, acceptance_total, mode, line}`, `images`, `vision`, `last_request{lookahead_hit_rate, expert_hits, expert_lookups, expert_hit_rate, h2d_mb_per_tok, ssd_mb_per_tok, decode_tok_s, prefill_tok_s, spec_accept, tokens_per_verify}`. It appears in three places, all guarded by `engine.ling32_engine is True`: `/v1/status.ling32` (Strata `server.py:5953–5954`), `/metrics.engine.ling32` (`:5854–5855`), per-record `requests[].ling32` (`:7134`).
- **`/status.api_keys`** — per-key admission-limit snapshot (`KeyLimits.snapshot()`, issue #5004); present only when the run config lists `api_keys`. Strata `:8322–8323` (class `:9379–9510`). No `key_limits` / `api_keys` anywhere in Poly's server.py (no match).
- **`/health.family`** — Strata `:8292` (7.2.4).
- **Standard-INFO-only keys** (7.5) → `/metrics.engine` on standard-engine instances (both repos; on Strata additionally the `loop_*` build-flag keys).
- **`conversation_cache_view` inkling budget fallback** (`slot_cache_mib`, Strata `engines.py:406–413`) — on Strata's inkling engine, `enabled`/`budget_mib` can be derived from the inkling slot cache even when `conversation_cache_mib` is 0; Poly's copy has no such fallback (7.8.7).

### 7.8 Intersection spec (what the dashboard can rely on in BOTH engines)

Consume **only** what is in these tables. The three JSON surfaces are `/status`, `/v1/status`, `/metrics` (JSON); the two Prometheus text formats are listed for completeness. Where the basis differs (last-request vs engine-lifetime, instant vs windowed), the basis is stated.

#### 7.8.1 `/v1/status` — shared fields

| Path | Type | Meaning | Basis / notes |
|---|---|---|---|
| `service` | str | always `"strata"` (PolyStrata self-identifies as strata too) | sanity check: accepting `"strata"` accepts both engines |
| `model` | str | loaded model id | |
| `loaded` | bool | model loaded | |
| `auto_load` | bool | loads on demand | |
| `structured_output.formats` | list[str] | `["json_object","json_schema"]` | |
| `structured_output.method` | str | decoding method | **value may differ** (7.2.1) |
| `structured_output.constrained_decoding` | bool | | **value may differ** |
| `structured_output.stream_buffered` | bool | | **value may differ** |
| `engine` | str\|None | engine version (`INFO engine=`; `BUILD.json` fallback) | e.g. the 0.1.66 line on our production lane |
| `started` | int | server start, unix s | use for restart detection (maps Splash's `instance.started_at`) |
| `uptime_s` | int | seconds since start | |
| `cache_max_tokens` | int | context cap as reported by the serve layer | = `context.native` = `context.max_positions` |
| `context.native`, `context.max_positions` | int | context window | |
| `concurrency.serving`, `concurrency.requested` | int | batch slots | 1 when solo |
| `dialects` | list[str] | `/v1/chat/completions`, `/v1/messages`, `/v1/responses` | |
| `vision.enabled`, `vision.available` | bool | vision reader | `vision.error` is always None |
| `image_generation` | dict | images-module status | minimal form `{"enabled": false}` |
| `activity.requests` | int | finished + in-flight | lifetime |
| `activity.in_flight` | int | running + queued | instant |
| `activity.last_request_at` | int\|None | unix s | |
| `last_timings` | dict\|None | **last finished request**, llama.cpp names | `cache_n, prompt_n, prompt_ms, prompt_per_token_ms, prompt_per_second, predicted_n, predicted_ms, predicted_per_token_ms, predicted_per_second` (+ `draft_n, draft_n_accepted` when drafts were reported) + `at` (unix s). None until the first request finishes. **Basis: last request — not lifetime** |
| `vram` | dict | from the VRAM command line: shared keys `reserve_mib, expert_slots, expert_slots_full, expert_cache_mib, expert_cache_full_mib, vram_free_mib, prompt_chunk` + `elastic` (bool) | Read **only** the seven shared keys + `elastic`; the variant keys (`cards`/`per_device` standard-only; `experts`/`all_cached` strata-poly-only) are in 7.5/7.6 |
| `machine.at` | int | sample time, unix s | telemetry |
| `machine.gpu{name, used_mib, total_mib, util_pct, temp_c, power_w}` | dict\|None | GPU | None when the name is unknown |
| `machine.ram{used_gib, total_gib}` | dict\|None | host RAM, GiB | None when unreadable; cgroup-quota basis in containerized Poly deployments (7.2.3) |

#### 7.8.2 `/status` — shared fields

| Path | Type | Meaning | Notes |
|---|---|---|---|
| `busy` | bool | a request is running | always present |
| `queued` | int | waiting for a slot / their turn | always present |
| `phase` | str | `reading the prompt` \| `thinking` \| `answering` \| `writing a tool call: <name>` \| `tool call complete` \| `saving the session` \| `restoring a session` | busy only |
| `prompt_tokens` | int\|None | running request's prompt size | busy only |
| `generated` | int\|None | tokens produced so far | busy only |
| `max_tokens` | int\|None | cap for this request | busy only |
| `tool` | str | tool name being written | only during a tool call (popped after) |
| `tail` | str | last 600 chars of the answer | only while generating (popped after; #212) |
| `thinking_budget` | int\|None | this request's thinking budget | busy only |
| `reasoning_recoveries` | int | wrap-mode recoveries so far | present while busy (initialized 0 at request start) |
| `elapsed_s` | float | seconds since request start | busy only |
| `tokens_per_s` | float | decode rate, windowed | busy + first token |
| `tokens_per_s_mean` | float | mean decode rate since first token | busy + first token |
| (`started`, `first_token`) | — | **popped before send** | never rely on them being present |

#### 7.8.3 `/metrics` JSON — shared fields

Top level (both): `engine`, `live`, `requests`, `conversation_cache`, `requests_kept` (int), `totals`, `hardware`, `hardware_static`, `history`, `time` (float, unix s). (Poly's top-level `bottleneck` is excluded — 7.8.5.)

**`engine`** — shared core: `model` (str), `max_context` (int), `images` (bool), `gen` (int\|None — the engine process generation; a `history`/`requests` record from an earlier gen predates a restart). Plus the INFO keys **shared across the standard and strata-poly variants**: `logit_bias, context, expert_slots* , experts, expert_cache_mib*, pool_workers, vram_free_mib, conversation_cache_mib, conversation_cache_slots, conversation_cache_min_free_mib, vram_elastic, engine` — `*` = semantics differ per variant (7.6). Plus both-side-conditional `vision_note` (str, when the vision reader fell back to CPU). **For the dashboard tested against the strata-poly instance, treat `engine.<INFO>` as the strata-poly key set (7.5)** — the standard-only INFO keys are simply absent there.

**`live`** (both; same fixed shape):

| Path | Type | Notes |
|---|---|---|
| `state` | str | `unloaded` \| `idle` \| `reading` \| `generating` |
| `queued` | int | |
| `phase` | str\|None | busy only |
| `prompt_tokens` | int\|None | busy only |
| `prompt_read`, `prompt_total` | int\|None | `reading` only (progress pair) |
| `generated` | int\|None | busy only |
| `max_tokens` | int\|None | busy only |
| `elapsed_s` | float\|None | busy only |
| `tok_s` | float\|None | generating only — windowed decode rate |
| `tok_s_mean` | float\|None | generating only — since first token |
| `prefill_tok_s_mean` | float\|None | busy only |
| `reused` | int\|None | busy only — prompt tokens the conversation cache already held |
| `tok_s_window_s` | float\|None | the `tok_s` window, seconds |
| batch only (both): `parallel`, `running`, `slots` (list from the engine slots view), `outside_slots`, `waiting`, `admitting` | | `--batch` mode |
| batch only, both, `PAR_COUNTERS` env: `par_counters{queued, queue_wait_s}` | | |
| opt-in, both: `replicas`, `split_serve` | | only when the engine advertises them |
| **Poly batch only: `max_active_decode`, `active_decode`** | | excluded (7.2.3) |

**`requests[]`** — last 12 finished requests (all kept ones with `?requests=all`), newest first. Shared per-record fields: `id`, `projection` (bool\|None), `time` (unix s), `duration_s` (float), `finish` (`stop`\|`length`\|`cancel`\|`error`\|`disconnect`), `gen` (int\|None), `prompt_tokens` (int), `reused` (int\|None), `output_tokens` (int), `first_engine_token_s` (float\|None), `prompt_total` (int), `prompt_read` (int\|None), `reasoning_recoveries` (int), `reasoning_repeat_coverage` (float\|None), `engine_generated` (int\|None), `prompt_ms` (float\|None), `decode_ms` (float\|None), `decode_tok_s` (float\|None), `hit_rate` (float\|None), `pcie_share` (float\|None — **zeroed under strata-poly, 7.6**), `ram_blobs` (int\|None — **zeroed**), `file_blobs` (int\|None — **zeroed**), `file_mb` (float\|None — **zeroed**), `drafts_offered` (int\|None), `drafts_accepted` (int\|None). Poly-only record fields: `reasoning_hesitation_score`, `degenerate_loop_guard` — excluded. Strata-only: `ling32` — excluded.

**`conversation_cache`** (both): `enabled` (bool — **semantic difference, 7.8.7**), `budget_mib` (int\|None), `slots` (int\|None), plus the engine log's parked state from the shared conv-log reader (`parked, parks, restores, evictions, refused, disk_on, …`), `requests` (int — records kept in history), `requests_reused` (int), `reused_tokens` (int, lifetime), `prompt_tokens` (int, lifetime), `last_reused` (int\|None), `last_prompt` (int\|None).

**`totals`** (both; engine-lifetime since server start): `since` (unix s), `requests`, `prompt_tokens`, `reused`, `output_tokens`, `prompt_ms` (float), `decode_ms` (float), `drafts_offered`, `drafts_accepted`; dynamic — appear once triggered, both sides: `tool_markup_retries`, `tool_calls_unread`, `tool_calls_from_reasoning`, `tool_args_repaired`. Poly-only: `degenerate_loop_aborts` — excluded. **Lifetime rates are derived, not read**: prefill = `prompt_ms/1000/prompt_tokens`, decode = `decode_ms/1000/output_tokens`, draft acceptance = `drafts_accepted/drafts_offered`.

**`hardware`** (telemetry, 1 Hz samples; both): `gpu_util` (float\|None, %), `gpu_mem_used` (bytes), `gpu_mem_total` (bytes), `gpu_temp` (°C), `gpu_power` (W), `gpu_power_limit` (W), `gpu_pcie_gen`, `gpu_pcie_gen_max`, `gpu_pcie_width`, `gpu_pcie_width_max`, `gpu_pcie_rx_mb`, `gpu_pcie_tx_mb`, `gpu_pcie_own_gen`, `gpu_pcie_path` (str\|None), `gpu_pcie_bottleneck` (str\|None), `gpus` (list — multi-GPU only: `index, name, util, mem_used, mem_total, temp, power, power_limit, pcie_gen, pcie_gen_max, pcie_width, pcie_width_max, pcie_rx_mb, pcie_tx_mb, pcie_own_gen, pcie_path`), `cpu` (float\|None, %), `ram_used` (bytes), `ram_total` (bytes), `disk_read_mb`, `disk_write_mb`. Poly-only (excluded): `swap_used`, `swap_total`, `gpu_mem_alloc`, NVML `gpu_mem_util`, `gpu_sm_clock_mhz`, `gpu_mem_clock_mhz`, `gpu_throttle_reasons`.

**`hardware_static`** (both): `gpu_name` (str\|None), `gpu_vram_total_mib` (int\|None), `gpu_count` (int), `gpu_note` (str\|None), `cpu_name` (str\|None), `cores` (int\|None), `threads` (int\|None), `sockets` (int\|None), `numa_nodes` (int\|None), `psutil` (bool). Poly-only: `server_ip` — excluded.

**`history`** (both): one minute of per-second samples for exactly 10 series — `gpu_util, gpu_mem_used, gpu_temp, gpu_power, gpu_pcie_rx_mb, cpu, ram_used, disk_read_mb, tok_s, prefill_tok_s_mean` (telemetry `_loop`, Strata `:2020–2028` / Poly `:2049–2057`).

#### 7.8.4 Shared Prometheus surface (both text formats)

vLLM format: the 26 names in 7.3 **minus** the two swap gauges. llama-server format: the names in 7.3 **minus** `strata:degenerate_loop_aborts_total`. If the dashboard ever scrapes Prometheus text, the histograms (`vllm:time_to_first_token_seconds`, `vllm:inter_token_latency_seconds`, `vllm:e2e_request_latency_seconds` — 22 vLLM buckets) are the *only* latency-distribution source in either engine (no bucket histograms in any JSON surface).

#### 7.8.5 Exclusion lists (complete)

**PolyStrata-only — must not be consumed:**
- `/v1/status`: `reasoning_effort`, `slots`, `activity.queued_requests`, `structured_output.tool_call_grammar`
- `/status`: `bottleneck`, `reasoning_repeat_coverage`, `reasoning_hesitation_score`
- `/metrics`: `bottleneck`, `hardware_static.server_ip`, `live.max_active_decode`, `live.active_decode`, `totals.degenerate_loop_aborts`, `hardware.{swap_used, swap_total, gpu_mem_alloc, gpu_mem_util, gpu_sm_clock_mhz, gpu_mem_clock_mhz, gpu_throttle_reasons}`, `requests[].{reasoning_hesitation_score, degenerate_loop_guard}`, `engine.<strata-poly INFO keys>` (the list in 7.5)
- `/health`: `api_monitor`, `cvec`
- Endpoints: `/v1/trace`, `/api/models`, `/api/models/current`, `/api/models/load`, `/api/models/unload`, `/api/cvec`, `/v1/cache/flush` (control surfaces, not metrics)
- Prometheus: `swap_used_bytes`, `swap_total_bytes`, `strata:degenerate_loop_aborts_total`

**Strata-only — must not be consumed:**
- `/v1/status.ling32`, `/metrics.engine.ling32`, `requests[].ling32` (ling32 engine family; `ling32_kind.py` absent from PolyStrata)
- `/status.api_keys` (only when the run config lists `api_keys`; no `KeyLimits` in Poly)
- `/health.family`
- `/metrics.engine` standard-INFO keys that strata-poly does not emit (7.5) — note these are absent on our production lane, so a panel keyed on any of them would read empty there.

**Adjacent surfaces (if the dashboard ever uses them):** `/slots` — shared per-entry keys `id, n_ctx, is_processing, n_prompt_tokens` (Strata builds them inline at `:8369–8387`; Poly's `slots_status()` `:10239` adds `phase, prefill_done, prefill_total, queued_requests` — excluded); `[]` when unloaded in both. `/health` — shared keys as in 7.2.4 (`images` has the value delta there). `/api/requests` (byte-identical, `api_monitor`-gated) and `/api/expert-heat` (identical module) — shared as-is.

#### 7.8.6 Degraded-field flags (apply when the engine is strata-poly — i.e. on the PolyStrata instance the dashboard is developed and tested against)

Checklist from 7.6: render-or-hide `requests[].ram_blobs` / `.file_blobs` / `.file_mb` (hardcoded 0 / 0 / 0.0) and `requests[].pcie_share` (0.0) — never as measured values; do not treat `engine.expert_slots` or `engine.expert_cache_mib` as capacity (under strata-poly they are the live resident counts — use `engine.experts` for the total); `v1_status.vram` has no `cards` / `per_device` (use `experts` / `all_cached` instead). Everything else in 7.8.1–7.8.4 keeps its meaning on both engines.

#### 7.8.7 Shared fields whose values or basis differ (read them; don't assume constants)

- `structured_output.{method, constrained_decoding, stream_buffered}` — engine-dependent (7.2.1).
- `engine.expert_slots`, `engine.expert_cache_mib` — variant-dependent semantics (7.6).
- `conversation_cache.enabled` — Strata: `budget > 0 OR parked.disk_on` (with the inkling `slot_cache_mib` fallback, `engines.py:406–413`); Poly: `budget > 0` only (`engines.py:425–427`).
- `hardware.{cpu, ram_used, ram_total}` and `hardware_static.{cores, threads}` — cgroup-quota basis under containerized Poly deployments (7.2.3).
- Rate basis: the Splash-family KPIs are engine-lifetime; the Strata-family headline rates are last-request (`last_timings`) or windowed (`live.tok_s`). The lifetime equivalents are derived from `totals` (7.8.3) — label the basis honestly in the UI.

---

## Appendix: source index (load-bearing citations)

- Lineage: `PolyStrata/README.md:24,26,57,64–65`; `gh api` fork flags + contributors (Niko1221 7,226; VecSzn 1,511); file-hash comparison (5,882 shared / 4,826 identical / 1,056 diverged).
- Engine targets: `Strata/engine/cmake/strata_gpu_engine.cmake:596`; `PolyStrata/engine/cmake/strata_gpu_engine.cmake:554`; `PolyStrata/engine/cmake/strata_poly.cmake:406`; `PolyStrata/engine/CMakeLists.txt:13,4,23,647`.
- Version schemes: `Strata/engine/CMakeLists.txt:13,39`; `PolyStrata/engine/CMakeLists.txt:13`; `Strata/docs/data/release.json` (v0.2.32, engine 0.1.81, control 0.1.82); `PolyStrata/docs/data/release.json` (v0.2.20, engine 0.1.66); `gh api` release lists (Strata v0.2.25–v0.2.32; Poly v0.2.20-poly.9–poly.16-rc.2); `Strata AGENTS.md:3` ("Version 0.2.32, engine 0.1.81").
- Engine protocol: `Strata/engine/src/program/generate.cpp:29339` (DONE), `:18825` (INFO); `PolyStrata/engine/src/program/generate.cpp:23478, 16106`; `PolyStrata/engine/src/poly/main.cpp:5378` (poly DONE), `:3451` (poly INFO).
- Serve parsing: `Strata terminal/serve/server.py:1419–1447` (`_parse_done`, byte-identical to `PolyStrata …:2474–2502`), `:1160–1165` (`_update_info`), `:922, 1075` (version from INFO/BUILD.json; Poly `:1886, 2037`), `:988–999` (INFO/READY pump).
- Endpoints: `Strata server.py:8059 (/metrics), 8290 (/health), 8309 (/status), 8388 (/v1/status), 8074 (/v1/telemetry)`; `PolyStrata server.py:13977, 14219, 14238, 14280, 14005 (/v1/telemetry), 13996–14004 (/v1/trace)`.
- JSON shapes: `v1_status()` `Strata:5918–5963` vs `Poly:10554–10607`; `metrics()` `Strata:5799–5864` vs `Poly:10056–10116`; `_live_state` `Poly:10014–10053` (= Strata's inline `live`); `request_timings` `core.py:407–429` (Strata) = `:731–753` (Poly), byte-identical; `last_timings` assignment `Strata:7151` / `Poly:12915`; `prometheus.py` diff = 3 lines (swap gauges + text).
- Exhaustive diff (§7): `Strata terminal/serve/server.py:5918–5963 (v1_status), 5799–5864 (metrics), 5808–5848 (live inline), 8309–8324 (/status), 8290–8295 (/health), 8369–8387 (/slots), 1419–1441 (_parse_done), 1160–1165 (_update_info), 1485–1501 (VRAM line), 6710–6714 + 4973 (status writers), 7111–7133 (record), 4701–4703 (totals), 7151 (last_timings), 5866–5917 (prometheus()), 9379–9510 (KeyLimits)`; `PolyStrata terminal/serve/server.py:10554–10607, 10056–10087, 10014–10054 (_live_state), 14238–14258 (/status), 14219–14225 (/health), 10239–10340 (slots_status), 10224–10237 (queued_requests), 8784–8837 (reasoning_effort_info), 7722–7862 (diagnose_bottleneck), 10089–10168 (trace_snapshot), 13992–14004 (/v1/trace), 2474–2496, 1953–1956/2050, 2137–2140/2143–2149/2151–2170 (CSTAT machinery), 2235–2236 (CSTAT ingest), 2573–2585 (VRAM), 7951–7954 (totals), 12130–12136 (status writers + wrap fields), 12872–12896 (record), 12915, 10170–10223 (prometheus()), 10080–10082/15513/15542 (server_ip)`; `Strata terminal/serve/ling32_kind.py:330–362 (stats_view; file absent from the Poly repo)`; `server_parts/core.py:407–429/431–448 (Strata) = 731–753/755–772 (Poly)` (request_timings, request_stats — byte-identical); `server_parts/engines.py:402–420 (Strata) vs 422–432 (Poly)` (conversation_cache_view); `telemetry.py:1901–1914/1942–1985/2020–2028 (Strata) vs 1920–1933/1958–2022/1986–2011 (Poly: +swap, +gpu_mem_alloc, +NVML keys, +cgroup)`; `prometheus.py:161–162` (Poly swap gauges; file diff = 3 lines); engine C++: `Strata generate.cpp:18825 (INFO), 29339 (DONE), 19421 (VRAM)`; `Poly generate.cpp:16106, 23478, 16638`; `Poly engine/src/poly/main.cpp:3451–3459 (INFO), 3495–3505 (CSTAT), 4589–4593 (VRAM), 5378–5380 (DONE), 205–232 (TTRACE)`; drift check 2026-12-16 (at delivery): main HEADs `51c71e19` (Strata) / `5d1dc8a0` (Poly) byte-identical to the pinned commits on `terminal/serve/server.py`; review re-check (later 2026-12-16): Strata main moved to `4f07a6b1` (one-line `server.py` insertion at `:4463` — Strata line numbers hold only at the pin `16d6fc8d`), PolyStrata main `fb694971` still byte-identical.
- Documented surface: `Strata/docs/DETAILS.md:475–497`; `PolyStrata/docs/DETAILS.md:540–565`; `docs/monitoring/` (both).
- Dashboard: `dash.py:54–66` (targets, cache), `:300–354` (`splash --version`), `:376–487` (proxy, record file, `reduce()`); `static/app.js:2, 184–231` (poll), `:297–347` (header), `:367–418` (KPIs), `:474–510` (live), `:512–524` (counters), `:541–612` (memory/KV), `:634–707` (SSD), `:709–776` (experts), `:778–830` (PLE), `:214–231, 832+` (histograms), `:326` (`schema_version` display-only); `static/index.html:448` ("Splash Engine"); `docs/omlx.md` (record-file mechanism, PR #1 precedent).
- Production context: internal ops notes (not re-verified live; no live engine touched).
