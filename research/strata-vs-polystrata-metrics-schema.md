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

## Appendix: source index (load-bearing citations)

- Lineage: `PolyStrata/README.md:24,26,57,64–65`; `gh api` fork flags + contributors (Niko1221 7,226; VecSzn 1,511); file-hash comparison (5,882 shared / 4,826 identical / 1,056 diverged).
- Engine targets: `Strata/engine/cmake/strata_gpu_engine.cmake:596`; `PolyStrata/engine/cmake/strata_gpu_engine.cmake:554`; `PolyStrata/engine/cmake/strata_poly.cmake:406`; `PolyStrata/engine/CMakeLists.txt:13,4,23,647`.
- Version schemes: `Strata/engine/CMakeLists.txt:13,39`; `PolyStrata/engine/CMakeLists.txt:13`; `Strata/docs/data/release.json` (v0.2.32, engine 0.1.81, control 0.1.82); `PolyStrata/docs/data/release.json` (v0.2.20, engine 0.1.66); `gh api` release lists (Strata v0.2.25–v0.2.32; Poly v0.2.20-poly.9–poly.16-rc.2); `Strata AGENTS.md:3` ("Version 0.2.32, engine 0.1.81").
- Engine protocol: `Strata/engine/src/program/generate.cpp:29339` (DONE), `:18825` (INFO); `PolyStrata/engine/src/program/generate.cpp:23478, 16106`; `PolyStrata/engine/src/poly/main.cpp:5378` (poly DONE), `:3451` (poly INFO).
- Serve parsing: `Strata terminal/serve/server.py:1419–1447` (`_parse_done`, byte-identical to `PolyStrata …:2474–2502`), `:1160–1165` (`_update_info`), `:922, 1075` (version from INFO/BUILD.json; Poly `:1886, 2037`), `:988–999` (INFO/READY pump).
- Endpoints: `Strata server.py:8059 (/metrics), 8290 (/health), 8309 (/status), 8388 (/v1/status), 8074 (/v1/telemetry)`; `PolyStrata server.py:13977, 14219, 14238, 14280, 14005 (/v1/telemetry), 13996–14004 (/v1/trace)`.
- JSON shapes: `v1_status()` `Strata:5918–5963` vs `Poly:10554–10607`; `metrics()` `Strata:5799–5864` vs `Poly:10056–10116`; `_live_state` `Poly:10014–10053` (= Strata's inline `live`); `request_timings` `core.py:407–429` (Strata) = `:731–753` (Poly), byte-identical; `last_timings` assignment `Strata:7151` / `Poly:12915`; `prometheus.py` diff = 3 lines (swap gauges + text).
- Documented surface: `Strata/docs/DETAILS.md:475–497`; `PolyStrata/docs/DETAILS.md:540–565`; `docs/monitoring/` (both).
- Dashboard: `dash.py:54–66` (targets, cache), `:300–354` (`splash --version`), `:376–487` (proxy, record file, `reduce()`); `static/app.js:2, 184–231` (poll), `:297–347` (header), `:367–418` (KPIs), `:474–510` (live), `:512–524` (counters), `:541–612` (memory/KV), `:634–707` (SSD), `:709–776` (experts), `:778–830` (PLE), `:214–231, 832+` (histograms), `:326` (`schema_version` display-only); `static/index.html:448` ("Splash Engine"); `docs/omlx.md` (record-file mechanism, PR #1 precedent).
- Production context: internal ops notes (not re-verified live; no live engine touched).
