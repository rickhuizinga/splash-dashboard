/* Splash Engine dashboard — frontend (vanilla JS, no framework, no build).
 * Polls multi-engine /api/status every 5 s; consumes the active engine's
 * /api/log SSE. All history is client-side (ring buffers / histogram base) —
 * the engine has no time series. Engine down => explicit DOWN banner,
 * last-known-good values dimmed, never silent zeros.
 */
"use strict";
const $ = (id) => document.getElementById(id);
const GIB = 1073741824;

/* Fit-on-screen mode. "1"/absent = fit (default, panels compress to the
 * viewport, no page scroll); "0" = full (panels at natural height, page
 * scrolls). The <head> script in index.html applies the persisted class to
 * <html> BEFORE first paint (no flash); here we only (re)sync the control
 * and handle live toggling. Key name must match index.html's head script. */
const FIT_KEY = "splashDashFitMode";
function fitMode() { return localStorage.getItem(FIT_KEY) === "0" ? "full" : "fit"; }
function applyFitMode(mode) {
  document.documentElement.classList.toggle("full", mode === "full");
}
function setFitMode(mode) {
  localStorage.setItem(FIT_KEY, mode === "full" ? "0" : "1");
  applyFitMode(mode);
  const tgl = $("fitTgl");
  if (tgl) tgl.checked = mode === "fit";
}

/* ---------------- collapsible panels (t_d9b79b36) ----------------
 * Each of the five cards (livePanel, counters, memPanel, histPanel,
 * logwrap) collapses to its title bar; clicking the title bar toggles it
 * back. The five cards are independent of each other AND of Fit/Full mode
 * — collapsing works in both and, in Fit mode, a collapsed card simply
 * contributes no content height, so the flex siblings absorb its space.
 *
 * State lives in TWO representations kept in sync:
 *   1. `col-<cardId>` classes on <html> — the single source of truth the
 *      CSS reads (hides the card body, rotates the chevron). The <head>
 *      script in index.html applies the persisted classes BEFORE first
 *      paint, so a reload restores the layout with no reflow flash — the
 *      same pre-paint pattern as the Fit toggle.
 *   2. one localStorage JSON map {cardId: collapsedBool} under COLLAPSE_KEY
 *      — persisted on every toggle so the choice survives reloads.
 *
 * Data flow never stops while collapsed: renderAll() keeps writing every
 * poll into the hidden DOM (display:none panels still get updated —
 * innerHTML/textContent assignment doesn't require visibility), so a
 * re-expanded card shows the LATEST poll's values the moment it appears;
 * no re-render on expand is needed for the four data panels. The Log
 * Stream is the one exception — its scroll-follow state machine can't just
 * "keep rendering into hidden DOM" (see expandCard + the scroll guard in
 * init below).
 *
 * A panel's TITLE BAR keeps rendering while collapsed (it stays in the
 * layout) — including any live summary span it already carried: Memory's
 * title bar shows the #memTag "peak … GiB" value updated every poll, and
 * the log title bar keeps its SSE state text + pause button. */
const COLLAPSE_KEY = "splashDashCollapsed";   // must match index.html head script
const CARD_IDS = ["livePanel", "counters", "memPanel", "histPanel", "logwrap"];

/* Log Stream display order (t_9bc8a326). "old" = oldest-first (plain
 * column, positive scroll axis); "new"/absent = newest-first (the
 * column-reverse default, negative axis — current behaviour, so existing
 * users see no change). The <head> script in index.html applies the
 * persisted `logold` class to <html> BEFORE first paint (no flash); here
 * we only (re)sync the checkbox and handle live toggling. Key name must
 * match index.html's head script. */
const LOGDIR_KEY = "splashLogOrder";
function logDir() { return localStorage.getItem(LOGDIR_KEY) === "old" ? "old" : "new"; }
function collapseMap() {
  let m = {};
  try { m = JSON.parse(localStorage.getItem(COLLAPSE_KEY)) || {}; } catch (e) { m = {}; }
  return m;
}
function saveCollapse(m) { localStorage.setItem(COLLAPSE_KEY, JSON.stringify(m)); }
function expandLogLeft() {
  S._collapseGuardAt = Date.now();
  setLogDocked(true);
  setCollapsed("logwrap", false);
  expandCard("logwrap");
}
function isCollapsed(cardId) { return document.documentElement.classList.contains("col-" + cardId); }
function setCollapsed(cardId, col) {
  // The `col-<cardId>` class on <html> is the SOLE state the CSS reads
  // (index.html keys body-hide, flex-release, and chevron off it — and the
  // <head> script can set html classes pre-body for a flash-free restore,
  // so no per-element class is needed or kept in sync).
  // NB: the log scroll-guard timestamp (S._collapseGuardAt) is anchored by
  // the logwrap click handler, NOT here — only logwrap transitions reflow
  // #log. Anchoring on every card would make, e.g., a Counters collapse
  // suppress a real user scroll of the log up to 50 ms later.
  document.documentElement.classList.toggle("col-" + cardId, col);
  const m = collapseMap();
  if (col) m[cardId] = true; else delete m[cardId];
  saveCollapse(m);
}

function setLogDocked(docked) {
  const gutter = $("gutLog");
  const container = docked ? $("leftCol") : $("leftCol").parentElement;
  if (gutter.parentElement !== container) container.append(gutter, $("logwrap"));
  document.documentElement.classList.toggle("log-left", docked);
}

const ENGINE_KEY = "splashDashEngine";
const S = {
  status: null,        // active engine's last known-good /status payload
  engine: "unknown",   // active engine state: unknown | ok | down | auth
  activeId: null,      // selected engine id
  engines: [],         // latest status for every engine, in API order
  engineMap: {},       // id -> latest engine status record
  defaultEngine: null,
  generation: 0,       // incremented on every engine switch; guards async work
  pollSeq: 0,          // request sequence; overlapping polls are allowed
  pollAppliedSeq: 0,   // last applied response; rejects out-of-order replies
  logSource: null,
  logRetryTimer: null,
  logSettleTimer: null,
  startedAt: null,     // last-seen instance.started_at (restart detection)
  prev: {},            // previous poll values (delta arrows)
  histBase: null,      // per metric: engine-native {edges,cum} at the last baseline
                       // reset (page load / engine switch / engine restart /
                       // native shape drift)
  histEdges: {},       // per metric: {edges, lo, hi} — current adaptive display
                       // edge set + the p1/p99 range it was derived from; kept so
                       // re-derivation only fires on a meaningful distribution shift
  lastEdgeKeys: {},    // per-metric key of last rendered native bucket edge set
  lastPollAt: null,
  // log pane
  atNewest: true,     // (informational) pane is at the newest end
  paused: false,       // manual pause (button / "p")
  newLines: 0,         // lines added while not at newest
  logBuf: [],
  _logSettled: false,  // t_7012e88c / t_9bc8a326: true once the initial
                       // tail:200 backfill burst has drained; while false,
                       // appendLog() lands the pane at the reading start of
                       // the current display order and zeroes the chip
                       // counter (the burst is history, not "new lines"):
                       // newest-first -> pin to the newest line (the
                       // t_7012e88c newest-on-top first paint); oldest-first
                       // -> the natural settle, scrollTop 0 = the oldest end
                       // at the top.
  _collapseGuardAt: 0, // last logwrap collapse/expand transition OR display-
                       // order flip (Date.now()) — anchors the 50 ms
                       // scroll-event guard window in init() (both are axis /
                       // geometry transitions whose synthetic scroll event
                       // must not be misread as a user scroll)
  _logScrollAtCollapse: 0, // #log.scrollTop saved on the collapse click — while
                           // hidden, display:none zeroes it, so expandCard()
                           // restores the user's pre-collapse reading position
                           // from here (a deliberate pause must survive)
};

/* ---------------- formatting helpers ---------------- */
function fmtInt(n) { return (n == null) ? "—" : Math.round(n).toLocaleString("en-US"); }
function fmtGiB(b) { return (b == null) ? "—" : (b / GIB).toFixed(1) + " GiB"; }
function fmtMiB(b) { return (b == null) ? "—" : (b / (GIB / 1024)).toFixed(2) + " MiB"; }
function fmtMtok(n) { return (n == null) ? "—" : (n / 1e6).toFixed(2) + "M"; }
function fmtPct(x, dp = 1) { return (x == null) ? "—" : (x * 100).toFixed(dp) + "%"; }
function fmtTps(x) { return (x == null) ? "—" : x.toFixed(1) + " tok/s"; }
function humanMs(ms) {
  if (ms == null) return "—";
  if (ms < 1000) return Math.round(ms) + "ms";
  if (ms < 60000) return (ms / 1000).toFixed(1) + "s";
  return (ms / 60000).toFixed(1) + "m";
}
function humanDur(s) {
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), sec = s % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m}m ${String(sec).padStart(2, "0")}s`;
  return `${sec}s`;
}
function shortModel(m) {
  if (!m) return "—";
  const i = m.indexOf("/");
  return i >= 0 ? m.slice(i + 1) : m;
}
function shortMacos(v) {
  if (!v) return "—";
  let p = v.split(".");
  while (p.length > 2 && p[p.length - 1] === "0") p.pop();
  return p.join(".");
}
function trendArrow(cur, prev, tol = 1) {
  if (cur == null || prev == null) return "";
  const d = cur - prev;
  if (d > tol) return `<span class="trend up">▲</span>`;
  if (d < -tol) return `<span class="trend down">▼</span>`;
  return `<span class="trend">·</span>`;
}
function esc(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/* ---------------- multi-engine status poll ---------------- */
function storedEngineId() {
  try { return localStorage.getItem(ENGINE_KEY) || null; }
  catch (e) { return null; }
}
function engineById(id) { return S.engineMap[id] || null; }
function activeEngine() { return engineById(S.activeId); }
function engineName(engine) {
  return engine && (engine.name || engine.model || engine.id) || "Splash Engine";
}
function engineLogPath(engine) {
  if (engine) {
    for (const key of ["log_err", "log_out", "log"]) {
      if (typeof engine[key] === "string" && engine[key]) return engine[key];
    }
  }
  return "/Library/Logs/splash/";
}
function stateForEngine(engine) {
  if (engine && engine.ok) return "ok";
  const code = engine && engine.payload && engine.payload.code;
  return code === "auth" ? "auth" : "down";
}
function engineDisplayPayload(engine) {
  if (!engine) return {};
  return engine.lastGood || (engine.ok ? engine.payload : null) || engine.payload || {};
}

function closeLogStream() {
  if (S.logSource) {
    const es = S.logSource;
    S.logSource = null;
    es.close();
  }
  if (S.logRetryTimer) { clearTimeout(S.logRetryTimer); S.logRetryTimer = null; }
  if (S.logSettleTimer) { clearTimeout(S.logSettleTimer); S.logSettleTimer = null; }
}

function resetLogPane() {
  closeLogStream();
  S.logBuf = [];
  S.paused = false;
  S.newLines = 0;
  S.atNewest = true;
  S._logSettled = false;
  S._logScrollAtCollapse = 0;
  S._wasAtNewestAtCollapse = true;
  S._collapseGuardAt = Date.now();
  const log = $("log");
  if (log) log.textContent = "";
  const chip = $("pauseChip");
  if (chip) chip.classList.remove("show");
  const btn = $("btnPause");
  if (btn) { btn.classList.remove("active"); btn.textContent = "⏸ pause"; }
  const state = $("sseState");
  if (state) state.textContent = "connecting…";
}

function resetActiveState() {
  S.status = null;
  S.engine = "unknown";
  S.startedAt = null;
  S.prev = {};
  S.histBase = null;
  S.histEdges = {};
  S.lastEdgeKeys = {};
  // Expert/PLE windows are engine-lifetime samples too.
  if (typeof EXP_RING !== "undefined") EXP_RING.length = 0;
  resetLogPane();
}

function renderEngineTabs() {
  const tabs = $("engineTabs");
  if (!tabs) return;
  tabs.textContent = "";
  if (S.engines.length <= 1) {
    tabs.hidden = true;
    return;
  }
  tabs.hidden = false;
  for (const engine of S.engines) {
    const state = stateForEngine(engine);
    const payload = engineDisplayPayload(engine);
    const ready = !!(engine.ok && engine.payload && engine.payload.ready);
    const dotClass = state === "ok" ? (ready ? "on" : "warn")
      : state === "auth" ? "warn" : "off";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "engine-tab" + (engine.id === S.activeId ? " active" : "");
    button.dataset.engineId = engine.id;
    button.setAttribute("role", "tab");
    button.setAttribute("aria-selected", String(engine.id === S.activeId));
    button.title = `${engineName(engine)} — ${state}${ready ? " / ready" : ""}` +
      (engine.host && engine.port ? ` (${engine.host}:${engine.port})` : "");
    const dot = document.createElement("span");
    dot.className = "dot " + dotClass;
    dot.setAttribute("aria-hidden", "true");
    const name = document.createElement("span");
    name.className = "engine-name";
    name.textContent = engineName(engine);
    button.append(dot, name);
    const rate = payload.metrics && payload.metrics.decode_tokens_per_second;
    if (rate != null && Number.isFinite(Number(rate))) {
      const rateEl = document.createElement("span");
      rateEl.className = "engine-rate";
      rateEl.textContent = Number(rate).toFixed(1) + " tok/s";
      button.appendChild(rateEl);
    }
    tabs.appendChild(button);
  }
}

function renderLogTitle(engine) {
  const tag = $("logEngineTag");
  if (tag) tag.textContent = `tail -f · ${engineName(engine)} · ${engineLogPath(engine)}`;
}

function seedHistBase(st) {
  if (S.histBase || !st || !st.latency) return;
  S.histBase = {};
  S.histEdges = {};
  S.lastEdgeKeys = {};
  for (const k of ["ttft", "itl", "queue"]) {
    // Schema 6 (Splash 1.2.0): /status.latency.ttft renamed to latency.http_ttft.
    const secName = k === "itl" ? "output_interval" : k === "queue" ? "native_queue" : "http_ttft";
    const ec = edgeCum(st.latency && st.latency[secName]);
    S.histBase[k] = ec || null;
  }
}

function renderActiveRecord(engine) {
  if (!engine) return;
  const st = engineDisplayPayload(engine);
  const raw = engine.payload || st;
  S.status = st;
  const sa = (st.instance || {}).started_at;
  if (S.startedAt != null && sa != null && sa !== S.startedAt) onEngineRestart(sa);
  S.startedAt = sa != null ? sa : null;
  seedHistBase(st);
  S.lastPollAt = Date.now();
  renderAll(st, raw);
  setEngineState(stateForEngine(engine), engine.payload && engine.payload.detail,
                 engine.payload && engine.payload.key_sent === false);
  renderLogTitle(engine);
}

function activateEngine(id) {
  const engine = engineById(id);
  if (!engine) return;
  // Invalidate both the in-flight poll and every old SSE callback before
  // resetting the view. The new generation is captured by openLogStream().
  S.generation++;
  S.activeId = id;
  try { localStorage.setItem(ENGINE_KEY, id); } catch (e) { /* private mode */ }
  resetActiveState();
  renderActiveRecord(engine);
  renderEngineTabs();
  openLogStream();
}

function selectEngine(id) {
  if (!id || id === S.activeId || !engineById(id)) return;
  activateEngine(id);
}

function statusEngineItems(body) {
  if (body && Array.isArray(body.engines)) return body.engines;
  // Accept the old single-engine response as a one-engine config. This keeps
  // the frontend usable while a backend is being upgraded to CONTRACT.md.
  if (body && Object.prototype.hasOwnProperty.call(body, "payload")) {
    const old = body.engine && typeof body.engine === "object" ? body.engine : {};
    return [{
      id: old.id || body.engine_id || "default",
      name: old.name || body.engine_name || "Splash",
      host: old.host || body.host,
      port: old.port || body.port,
      ok: body.ok,
      payload: body.payload,
      ts: body.ts,
    }];
  }
  return [];
}

function mergeEngineStatuses(body, items) {
  const oldMap = S.engineMap || {};
  const map = {}, list = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const id = String(item.id || "default");
    const old = oldMap[id] || {};
    const engine = Object.assign({}, old, item, {id});
    engine.name = String(item.name || old.name || item.model || id);
    engine.ok = !!item.ok;
    engine.payload = item.payload && typeof item.payload === "object" ? item.payload : {};
    engine.ts = item.ts != null ? item.ts : (old.ts != null ? old.ts : body.ts);
    // A failed poll retains the last good payload for the stale view, while
    // `payload` always describes the latest engine/auth/down state.
    if (engine.ok) engine.lastGood = engine.payload;
    else if (!engine.lastGood) engine.lastGood = null;
    map[id] = engine;
    list.push(engine);
  }
  S.engineMap = map;
  S.engines = list;
  if (body.default != null) S.defaultEngine = String(body.default);
}

function chooseEngineId(body) {
  const ids = S.engines.map((engine) => engine.id);
  if (S.activeId && ids.includes(S.activeId)) return S.activeId;
  const stored = storedEngineId();
  if (stored && ids.includes(stored)) return stored;
  const preferred = body && body.default != null ? String(body.default) : S.defaultEngine;
  if (preferred && ids.includes(preferred)) return preferred;
  return ids[0] || null;
}

function markActiveDown(detail) {
  const engine = activeEngine();
  if (!engine) { setEngineState("down", detail); return; }
  engine.ok = false;
  engine.payload = {code: "engine_down", detail};
  engine.ts = Date.now() / 1000;
  renderActiveRecord(engine);
}

async function pollStatus() {
  const generation = S.generation;
  const seq = ++S.pollSeq;
  let body = null;
  try {
    const r = await fetch("/api/status", { cache: "no-store" });
    if (r.ok) body = await r.json();
  } catch (e) { /* offline / backend restart — keep last state */ }
  // A switch makes this response irrelevant to the current view. For
  // overlapping polls, only reject a reply older than the last applied reply;
  // a newer request being in flight must not starve a slow backend.
  if (generation !== S.generation || seq < S.pollAppliedSeq) return;
  S.pollAppliedSeq = seq;
  if (!body) {
    markActiveDown("dashboard backend unreachable");
    renderEngineTabs();
    return;
  }
  const items = statusEngineItems(body);
  if (!items.length) {
    markActiveDown("no engines configured");
    renderEngineTabs();
    return;
  }
  mergeEngineStatuses(body, items);
  const id = chooseEngineId(body);
  if (!id) {
    markActiveDown("no engines configured");
    renderEngineTabs();
    return;
  }
  if (S.activeId !== id || !engineById(S.activeId)) activateEngine(id);
  else renderActiveRecord(engineById(id));
  // This rebuilds every pill, so inactive engines' dots and rates also move
  // with each poll; only the active pill feeds the full dashboard panels.
  renderEngineTabs();
}

function setEngineState(state, detail, noKeySent) {
  S.engine = state;
  const engine = activeEngine();
  const dot = $("hdot"), txt = $("readyTxt"), banner = $("banner");
  dot.className = "dot " + (state === "ok" ? "on" : state === "auth" ? "warn" : "off");
  const name = esc(String(engineName(engine)));
  const id = engine && engine.id ? engine.id : "default";
  const logPath = esc(engineLogPath(engine));
  const launch = esc(`system/ai.splash.${id}`);
  if (state === "ok" && S.status) {
    txt.textContent = S.status.ready ? "READY" : "NOT READY";
    txt.style.color = S.status.ready ? "var(--green)" : "var(--amber)";
    banner.className = ""; banner.textContent = "";
    document.body.classList.remove("stale");
  } else if (state === "auth") {
    txt.textContent = "AUTH?";
    txt.style.color = "var(--amber)";
    banner.className = "auth show";
    const keyMessage = noKeySent
      ? `No API key was sent — ${name} requires one. Set <code>$SPLASH_API_KEY</code> ` +
        `in the dashboard environment to its <code>--api-key</code> value. `
      : `SPLASH_API_KEY mismatch — ${name} rejected the dashboard's key (HTTP 401/403). ` +
        `Check <code>$SPLASH_API_KEY</code> against its <code>--api-key</code> value. `;
    banner.innerHTML = keyMessage + `Check <code>${logPath}</code> and ` +
      `<code>launchctl print ${launch}</code>, then restart the dashboard.`;
    document.body.classList.add("stale");
  } else {
    txt.textContent = "DOWN";
    txt.style.color = "var(--red)";
    banner.className = "show";
    const stale = S.status && S.status.instance
      ? " Last known-good values shown below (stale)." : "";
    banner.innerHTML = `ENGINE DOWN — ${name}. Check <code>${logPath}</code> and ` +
      `<code>launchctl print ${launch}</code>.${stale}`;
    document.body.classList.add("stale");
  }
  const lastPoll = $("hLastPoll");
  if (lastPoll) {
    lastPoll.textContent = "last poll " + (S.lastPollAt ?
      new Date(S.lastPollAt).toLocaleTimeString() : "—") +
      (state !== "ok" ? " · " + (detail || "") : "");
  }
}

function onEngineRestart(sa) {
  // counters & latency buckets are engine-lifetime: reset client history.
  S.histBase = null;
  S.histEdges = {};
  S.lastEdgeKeys = {};
  S.prev = {};
  insertDivider("⟳ engine restarted " +
    (sa ? new Date(sa * 1000).toLocaleTimeString() + " — " : "") +
    "<b>counters &amp; histograms reset to engine lifetime</b>", "");
  S.newLines = 0;
}

function zeros(n) { return new Array(n).fill(0); }

/* The engine reports cumulative buckets keyed by upper edge (seconds) plus a
 * "+Inf" terminal. Returns {edges:[...sorted, Inf], cum:[...counts]} or null. */
function edgeCum(sec) {
  if (!sec || !sec.buckets) return null;
  const keys = Object.keys(sec.buckets)
    .map((e) => (e === "+Inf" ? Infinity : parseFloat(e)))
    .sort((a, b) => a - b);
  if (!keys.length) return null;
  return { edges: keys,
           cum: keys.map((e) => sec.buckets[Number.isFinite(e) ? String(e) : "+Inf"] || 0) };
}

/* ---------------- render ---------------- */
function renderAll(st, rawPayload) {
  const p = st || S.status || {};
  renderHeader(p);
  renderKpis(p);
  renderLive(p);
  renderCounters(p);
  renderMemory(p);
  renderHistograms(p);
  if (st) {
    $("rawPre").textContent = JSON.stringify(rawPayload !== undefined ? rawPayload : st, null, 2);
    S.prev = {
      decode: (p.metrics || {}).decode_tokens_per_second,
      prefill: (p.metrics || {}).prefill_tokens_per_second,
    };
  }
}

function renderHeader(p) {
  const ins = p.instance || {};
  const engine = activeEngine();
  const name = engineName(engine);
  const titleName = $("hEngineName");
  if (titleName) titleName.textContent = name;
  // Schema 6 model names are long (e.g. "unsloth/Qwen3.8-27B-GGUF:UD-Q4_K_M").
  // Show the org-stripped form in the header, carry the FULL name in a hover
  // tooltip so nothing is silently lost. Down/auth payloads may have no
  // instance object, so fall back to the configured engine metadata.
  const model = (engine && engine.model) || ins.model || name;
  const modelText = String(model);
  $("hModel").textContent = "— " + shortModel(modelText);
  $("hModel").title = modelText;
  document.title = `${name} — ${ins.model || (engine && engine.model) ? shortModel(modelText) : "Dashboard"}`;
  if (ins.port != null) $("hPort").textContent = ins.port;
  else if (engine && engine.port != null) $("hPort").textContent = engine.port;
  else $("hPort").textContent = "—";
  if (ins.pid != null) $("hPid").textContent = ins.pid;
  else $("hPid").textContent = "—";
  $("hSchema").textContent = "v" + (p.schema_version != null ? p.schema_version : "—");
  const b = p.identity && p.identity.cache && p.identity.cache.build_id;
  // Header shows the engine VERSION (dash.py resolves it from the installed
  // binary, re-reading only when the running engine's build_id changes);
  // the build_id stays discoverable in the hover tooltip — same pattern as
  // hModel above. If the version is unknown (no check has ever succeeded),
  // fall back to the build_id slice, which is what the header showed before.
  $("hVersion").textContent = p.engine_version
    ? "v" + String(p.engine_version).replace(/^v/i, "")
    : (b ? b.slice(0, 8) : "—");
  if (b) $("hVersion").title = "build " + b.slice(0, 8);
  $("hCtx").textContent = "Context window " + fmtInt(p.maximum_context_tokens) + " tokens";
  // uptime ticks every second
  tickUptime();
  // device line
  const d = p.memory_plan && p.memory_plan.device;
  const dev = [];
  if (d && d.device_name) dev.push(d.device_name);
  if (d && d.physical_memory_bytes != null && d.physical_memory_bytes !== "") {
    const pmb = Number(d.physical_memory_bytes);
    if (Number.isFinite(pmb)) dev.push(Math.round(pmb / GIB) + " GB RAM");
  }
  if (d && d.gpu_core_count != null) dev.push(d.gpu_core_count + " GPU cores");
  if (d && d.macos_version) dev.push("macOS " + shortMacos(d.macos_version));
  $("devSpec").textContent = dev.join(" · ");
}

let _upTimer = null;
function tickUptime() {
  if (_upTimer) clearInterval(_upTimer);
  const upd = () => {
    const ins = (S.status || {}).instance || {};
    const el = $("hUp");
    if (ins.started_at) {
      const s = Math.max(0, Date.now() / 1000 - ins.started_at);
      el.textContent = humanDur(s);
    } else {
      el.textContent = "—";
    }
  };
  upd();
  _upTimer = setInterval(upd, 1000);
}

function renderKpis(p) {
  const m = p.metrics || {}, c = p.cache || {};
  const dDec = m.decode_tokens_per_second, dPre = m.prefill_tokens_per_second;
  $("vDecode").innerHTML = dDec != null
    ? dDec.toFixed(1) + ' <span class="unit">tok/s</span>' : "—";
  $("tDecode").innerHTML = trendArrow(dDec, S.prev.decode);
  $("sDecode").textContent = m.decode_output_tokens != null
    ? "engine-lifetime · " + fmtInt(m.decode_output_tokens) + " tok out"
    : "engine-lifetime";
  $("vPrefill").innerHTML = dPre != null
    ? dPre.toFixed(1) + ' <span class="unit">tok/s</span>' : "—";
  $("tPrefill").innerHTML = trendArrow(dPre, S.prev.prefill);
  $("sPrefill").textContent = m.prefill_input_tokens != null
    ? "engine-lifetime · " + fmtInt(m.prefill_input_tokens) + " tok in"
    : "engine-lifetime";
  $("vDraft").textContent = m.draft_acceptance_rate != null
    ? fmtPct(m.draft_acceptance_rate) : "—";
  $("sDraft").textContent = (m.drafted_tokens != null ?
    `${fmtInt(m.accepted_draft_tokens)}/${fmtInt(m.drafted_tokens)} drafted` : "") +
    (m.metal_failures ? ` · ${m.metal_failures} metal fails` : "");
  // Cache headline: token-weighted hit rate — kv_hit_tokens /
  // (kv_hit_tokens + prefill_input_tokens). This measures prefill compute
  // actually avoided. The engine's own cache.hit_rate is LOOKUP-based —
  // hits/(hits+cold_misses), where each novel prompt costs one cold miss
  // regardless of prompt size — and reads far lower (e.g. 70% vs 98.4%
  // token-weighted on the 2026-11-28 payload). The engine's number and the
  // lookups fraction moved to the subline so the /status basis stays
  // visible. (Rick, 2026-11-28.)
  const cTokBase = (c.kv_hit_tokens != null && m.prefill_input_tokens != null)
    ? c.kv_hit_tokens + m.prefill_input_tokens : null;
  $("vCacheRate").textContent = cTokBase
    ? fmtPct(c.kv_hit_tokens / cTokBase) : "—";
  $("vCacheReused").textContent = c.kv_hit_tokens != null
    ? `${fmtInt(c.kv_hit_tokens)} tok reused` : "";
  const cLookups = (c.hits != null || c.cold_misses != null)
    ? (c.hits || 0) + (c.cold_misses || 0) : null;
  $("sCache").textContent =
    `engine ${fmtPct(c.hit_rate)} · ${fmtInt(c.hits)}/${fmtInt(cLookups)} lookups`;
  const tt = m.ttft_ms || {};
  $("vTtft").textContent = tt.p50 != null ? humanMs(tt.p50) : "—";
  $("sTtft").textContent = "p50 · p95 " + humanMs(tt.p95) +
    ` · n=${tt.samples != null ? tt.samples : "—"}`;
  const it = m.itl_ms || {};
  $("vItl").textContent = it.p50 != null ? humanMs(it.p50) : "—";
  $("sItl").textContent = "p50 · p95 " + humanMs(it.p95) +
    ` · n=${it.samples != null ? it.samples : "—"}`;
}

function rows(pairs) {
  return pairs.map(([k, v, cls]) =>
    `<tr><td class="k">${k}</td><td class="v ${cls || ""}">${v}</td></tr>`).join("");
}

// Engine priority strings (Splash 1.5.0) → compact display token + color
// class. "+1 / 0 / -1" is a DISPLAY convention relative to `normal`, not the
// engine's IntEnum ordering (Types.hpp:15-19 numbers them Foreground=0,
// Normal=1, Background=2) — the token is derived from the word, never from
// that number. An absent field renders "—"; an unrecognised word renders as-is.
const PRIO_TOKEN = new Map([
  ["foreground", ["+1", " ok"]],      // interactive work — green
  ["normal",    ["0",  ""]],          // baseline — no color
  ["background", ["-1", " faint"]],   // batch work — dim
]);

function renderActiveRequests(p) {
  // Splash 1.3.2: top-level active_requests — one entry per in-flight
  // request (id, phase, priority, prompt progress, generated tokens, age).
  // Older engines omit the key entirely → empty state, never throw.
  let reqs = p.active_requests;
  if (!Array.isArray(reqs)) reqs = [];
  reqs = reqs.filter(q => q && typeof q === "object");
  // newest first: engine request ids are monotonic
  reqs.sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0));
  if (!reqs.length) return '<tr><td class="k" colspan="6">no active requests</td></tr>';
  let html = reqs.map(q => {
    const phase = q.phase != null ? esc(String(q.phase)) : "—";
    // priority: absent (older engine) → "—", never throw.
    // The cell keeps the engine's word in `title` so the token is inspectable.
    // Sanitised to word chars so the value can never break the title attribute.
    const prioKey = q.priority == null ? ""
      : String(q.priority).trim().toLowerCase().replace(/[^\w-]/g, "");
    // unknown words from a future engine fall through as-is rather than being
    // blanked out — the column stays honest about what it saw.
    const [prioTok, prioCls] = PRIO_TOKEN.get(prioKey) || [prioKey || "—", ""];
    // prefill in amber (subtle warn) so it reads as "in progress, not
    // producing yet"; decode / any other phase the engine sends stays plain
    return `<tr>` +
      `<td class="v">${q.id != null ? "#" + fmtInt(q.id) : "—"}</td>` +
      `<td class="v prio${prioCls}" title="${esc(prioKey || "engine reported no priority")}">${prioTok}</td>` +
      `<td class="v${q.phase === "prefill" ? " warn" : ""}">${phase}</td>` +
      `<td class="v">${fmtInt(q.prompt_processed)} / ${fmtInt(q.prompt_tokens)}</td>` +
      `<td class="v">${fmtInt(q.generated_tokens)}</td>` +
      `<td class="v">${humanMs(q.age_ms)}</td></tr>`;
  }).join("");
  return html;
}

function renderLive(p) {
  const sc = p.scheduler || {}, m = p.metrics || {};
  $("schedT").innerHTML = rows([
    ["prefilling", fmtInt(sc.prefilling)],
    ["decoding", fmtInt(sc.decoding)],
    ["queued", fmtInt(sc.queued), sc.queued ? "warn" : ""],
    ["waiting_prefix", fmtInt(sc.waiting_prefix)],
    ["waiting_resources", fmtInt(sc.waiting_resources)],
    ["decode batches by width",
     `b1 ${fmtInt(sc.decode_batches_by_width && sc.decode_batches_by_width.b1)} · ` +
     `b2 ${fmtInt(sc.decode_batches_by_width && sc.decode_batches_by_width.b2)} · ` +
     `b3 ${fmtInt(sc.decode_batches_by_width && sc.decode_batches_by_width.b3)} · ` +
     `b4 ${fmtInt(sc.decode_batches_by_width && sc.decode_batches_by_width.b4)}`],
  ]);
  $("activeReqB").innerHTML = renderActiveRequests(p);
  const db = m.current_decode_batch || {};
  if (db.valid) {
    // Schema <= 8: preserve the original current-batch snapshot.
    $("dbatchT").innerHTML = rows([
      ["width", fmtInt(db.width)],
      ["output tok", fmtInt(db.output_tokens)],
      ["drafted / accepted", `${fmtInt(db.drafted_tokens)} / ${fmtInt(db.accepted_draft_tokens)}`],
      ["rate", (db.tokens_per_second != null ? db.tokens_per_second.toFixed(1) : "—") + " tok/s"],
    ]);
  } else if (p.schema_version >= 9) {
    // Schema 9 removed the per-batch snapshot. These values are engine
    // aggregates, not a live batch width or a per-request speed.
    // draft_acceptance_rate is a 0–1 ratio (confirmed against the live
    // accepted/drafted token counts), so fmtPct applies the percent scale.
    $("dbatchT").innerHTML = rows([
      ["decoding requests", fmtInt(sc.decoding)],
      ["aggregate decode tok/s (since start)",
       m.decode_tokens_per_second != null
         ? m.decode_tokens_per_second.toFixed(1) + " tok/s" : "—"],
      ["drafted / accepted tokens (since start)",
       `${fmtInt(m.drafted_tokens)} / ${fmtInt(m.accepted_draft_tokens)}`],
      ["draft acceptance rate (since start)", fmtPct(m.draft_acceptance_rate)],
      ["output tokens (since start)", fmtInt(m.decode_output_tokens)],
    ]);
  } else {
    $("dbatchT").innerHTML = '<tr><td class="k">no active decode batch</td></tr>';
  }
}

function renderCounters(p) {
  const rq = p.requests || {}, m = p.metrics || {}, g = p.memory_governor || {},
    st = p.state || {};
  $("cntT").innerHTML = rows([
    ["submitted", fmtInt(rq.submitted)],
    ["completed", fmtInt(rq.completed)],
    ["cancelled", fmtInt(rq.cancelled)],
    ["failed", fmtInt(rq.failed), rq.failed ? "bad" : ""],
    ["capacity failures", fmtInt(m.capacity_failures), m.capacity_failures ? "bad" : ""],
    ["denied reservations", fmtInt(g.denied_reservations), g.denied_reservations ? "warn" : ""],
    ["state evictions", fmtInt(st.evictions)],
  ]);
}

const MEM_BAR_BLUE_KEY = "splashDashMemBarBlue";

function memBarBlue() {
  try { return localStorage.getItem(MEM_BAR_BLUE_KEY) === "1"; }
  catch (e) { return false; }
}

function memBarClass(pressureClass) {
  return memBarBlue() ? "blue" : pressureClass;
}

function initMemBarToggle() {
  const wrap = $("memBarWrap"), bar = $("memBarFill");
  if (!wrap || !bar) return;
  const toggle = () => {
    try { localStorage.setItem(MEM_BAR_BLUE_KEY, memBarBlue() ? "0" : "1"); }
    catch (e) { /* private mode */ }
    bar.className = memBarClass(bar.dataset.pressureClass || "");
  };
  wrap.addEventListener("click", toggle);
  wrap.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    toggle();
  });
}

function initKvBarToggle() {
  const wrap = $("kvBarWrap");
  if (!wrap) return;
  const key = "splashDashKvBarBlue";
  const setBlue = (blue) => wrap.setAttribute("aria-pressed", String(blue));
  try { setBlue(localStorage.getItem(key) === "1"); }
  catch (e) { /* private mode */ }
  const toggle = () => {
    const blue = wrap.getAttribute("aria-pressed") !== "true";
    setBlue(blue);
    try { localStorage.setItem(key, blue ? "1" : "0"); }
    catch (e) { /* private mode */ }
  };
  wrap.addEventListener("click", toggle);
  wrap.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    toggle();
  });
}

function renderMemory(p) {
  const a = p.memory_actual || {}, g = p.memory_governor || {}, kv = p_kv(p);
  const cur = a.current_bytes, lim = g.limit_bytes;
  const pct = (cur != null && lim) ? Math.min(100, cur / lim * 100) : 0;
  const press = (g.system_pressure || p.memory_pressure || "normal");
  const cls = press === "critical" ? "bad" : press === "warning" ? "warn" : "";
  $("memLine").innerHTML =
    `resident <b>${(cur / GIB).toFixed(1)}</b> / ${lim ? (lim / GIB).toFixed(1) : "—"} GiB ` +
    `<b>${pct.toFixed(0)}%</b> &nbsp;·&nbsp; pressure: <span class="pressure ${press}">${press.toUpperCase()}</span>`;
  const fill = $("memBarFill");
  fill.style.width = pct.toFixed(1) + "%";
  fill.dataset.pressureClass = cls;
  fill.className = memBarClass(cls);
  $("memTag").textContent = `peak ${(a.peak_bytes / GIB).toFixed(1)} GiB`;

  // ---- KV pool (schema 6 / Splash 1.2.0, dynamic extents) --------------
  // 1.1.0 pre-allocated a fixed KV pool (pages_total / pages_resident); 1.2.0
  // replaced it with on-demand extents: KV grows in kv_extent_pages steps and
  // empty extents are released back to macOS. The pool snapshot (kv.*) now
  // reports pages_allocated (allocated extents), pages_active (held by
  // requests), pages_cache (prefix-cached) and pages_free (allocated but
  // idle). There is NO pool "total" — the ceiling is the memory plan's
  // budgeted KV capacity (memory_plan.budget). The meaningful bar is therefore
  // allocated / budgeted-capacity, not the old resident/total.
  const budget = (p.memory_plan && p.memory_plan.budget) || {};
  const kvCapPages = budget.kv_capacity_pages, kvCapTokens = budget.kv_capacity_tokens;
  const kvCapBytes = budget.kv_capacity_bytes;
  const kvAlloc = kv.pages_allocated;
  const kvPct = (kvAlloc != null && kvCapPages) ? Math.min(100, kvAlloc / kvCapPages * 100) : 0;
  const kvBar = $("kvBarFill");
  if (kvBar) {
    kvBar.style.width = kvPct.toFixed(1) + "%";
    kvBar.className = kvPct > 90 ? "bad" : kvPct > 70 ? "warn" : "";
  }
  const kvLine = $("kvLine");
  if (kvLine) {
    kvLine.innerHTML = kvCapPages
      ? `KV pool <b>${fmtInt(kvAlloc)}</b> / ${fmtInt(kvCapPages)} pages ` +
        `(<b>${kvPct.toFixed(0)}%</b> of budget) · extents ` +
        `${fmtInt(kv.extent_allocations)} alloc · ${fmtInt(kv.extent_releases)} rel (lifetime)`
      : "KV pool —";
  }
  $("kvT").innerHTML = rows([
    ["KV capacity", kvCapPages
      ? `${fmtInt(kvCapPages)} pg · ${fmtMtok(kvCapTokens)} tok` +
        (kvCapBytes != null ? ` · ${fmtGiB(kvCapBytes)}` : "")
      : "—"],
    ["page size / extent",
      (budget.kv_page_bytes != null ? fmtMiB(budget.kv_page_bytes) : "—") +
      " / " + fmtInt(budget.kv_page_tokens) + " tok" +
      " · " + fmtInt(budget.kv_extent_pages) + " pg = " +
      (budget.kv_extent_bytes != null
        ? (budget.kv_extent_bytes / (GIB / 1024)).toFixed(1) + " MiB" : "—") +
      " per extent"],
    // pages_active ⊆ pages_cache ⊆ pages_allocated (live 1.2.0: 5,537 active
    // within 17,621 cached of 17,664 allocated) — show the raw counters, do
    // not imply a partition that doesn't exist.
    ["KV pages", `${fmtInt(kv.pages_active)} active · ${fmtInt(kv.pages_cache)} cached · ` +
      `${fmtInt(kv.pages_free)} free of ${fmtInt(kvAlloc)} allocated`],
    ["KV pool bytes", fmtGiB(kv.allocated_bytes) +
      (kv.reclaimable_bytes ? ` · reclaimable ${fmtGiB(kv.reclaimable_bytes)}` : "")],
    ["governor headroom", fmtGiB(g.headroom_bytes) + " · host " + fmtGiB(g.host_headroom_bytes)],
  ]);
  // The three admission rows (waiting / suspended-draining / oldest wait) were
  // dropped (t_6ad1b4c7) to free panel space for the SSD tier — the #admT
  // table element is gone from index.html.
  renderSSD(p);
  renderExperts(p);
  renderPLE(p);
}

/* ---------------- SSD spill tier (Splash 1.4.0) ---------------------------
 * The KV cache is two-tier: the memory pool above, plus an optional disk tier
 * that pages get DEMOTED to and RESTORED from on a prefix hit. The tier is
 * engine-optional (no --max-cache-disk → no disk/kv_spill keys, or a zero
 * capacity), so every read here is defensive: `|| {}` on the objects, null
 * guards on every division. Disabled shape = one muted line, no bar, no rows.
 * Health is exception-based: a "tier health" row appears ONLY when a failure
 * counter is non-zero (no healthy-noise rows). Counters are engine-lifetime. */
function ssdEnabled(p) {
  const disk = p.disk;
  if (!disk || typeof disk !== "object") return false;
  const cap = disk.capacity_bytes || disk.limit_bytes;
  return typeof cap === "number" && Number.isFinite(cap) && cap > 0;
}

const SSD_BAR_BLUE_KEY = "splashDashSsdBarBlue";

function ssdBarBlue() {
  try { return localStorage.getItem(SSD_BAR_BLUE_KEY) === "1"; }
  catch (e) { return false; }
}

function ssdBarClass(pct) {
  return ssdBarBlue() ? "" : (pct > 90 ? "bad" : pct > 70 ? "warn" : "");
}

function initSsdBarToggle() {
  const wrap = $("ssdBarWrap"), bar = $("ssdBarFill");
  if (!wrap || !bar) return;
  const toggle = () => {
    try { localStorage.setItem(SSD_BAR_BLUE_KEY, ssdBarBlue() ? "0" : "1"); }
    catch (e) { /* private mode */ }
    bar.className = ssdBarClass(Number(bar.dataset.pct) || 0);
  };
  wrap.addEventListener("click", toggle);
  wrap.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    toggle();
  });
}

function renderSSD(p) {
  const sec = $("ssdSec"), off = $("ssdOff");
  if (!sec || !off) return;                       // panel not present
  if (!ssdEnabled(p)) {
    sec.hidden = true;
    off.hidden = false;
    return;
  }
  sec.hidden = false;
  off.hidden = true;

  const disk = p.disk || {};
  const spill = p.kv_spill || {};
  const cache = p.cache || {};

  const cap = disk.capacity_bytes || disk.limit_bytes || 0;
  const used = disk.used_bytes || 0;
  const pct = cap > 0 ? Math.min(100, (used / cap) * 100) : 0;

  const line = $("ssdLine");
  if (line) {
    line.innerHTML =
      `SSD tier <b>${(used / GIB).toFixed(1)}</b> / ${(cap / GIB).toFixed(1)} GiB ` +
      `<b>${pct.toFixed(0)}%</b>` +
      (disk.persistent ? " &nbsp;·&nbsp; persistent" : "") +
      (disk.kv_bytes ? ` &nbsp;·&nbsp; KV on disk ${fmtGiB(disk.kv_bytes)}` : "");
  }
  const bar = $("ssdBarFill");
  if (bar) {
    bar.style.width = pct.toFixed(1) + "%";
    bar.dataset.pct = pct.toFixed(1);
    bar.className = ssdBarClass(pct);
  }

  const ms = (spill.restores || {}).ms || {};
  const pairs = [
    ["demotions → restores", `${fmtInt(disk.kv_demotions)} → ${fmtInt(disk.kv_restores)} (lifetime)`],
    ["SSD-saved prefill", `${fmtInt(cache.kv_disk_hit_tokens)} tokens`],
    ["SSD I/O", `read ${fmtGiB(disk.read_bytes)} · written ${fmtGiB(disk.written_bytes)}` +
      (ms.samples ? ` · restore p50 ${humanMs(ms.p50)} (n=${fmtInt(ms.samples)})` : "")],
  ];

  // Exception-based health row: nothing wrong = no row at all.
  const wb = disk.write_behind || {};
  const issues = [];
  if (disk.kv_demotion_failures) issues.push(`${fmtInt(disk.kv_demotion_failures)} demotion failures`);
  if (disk.kv_restore_failures) issues.push(`${fmtInt(disk.kv_restore_failures)} restore failures`);
  if (disk.kv_copy_failures) issues.push(`${fmtInt(disk.kv_copy_failures)} copy failures`);
  if (disk.kv_demotions_refused) issues.push(`${fmtInt(disk.kv_demotions_refused)} demotions refused`);
  if (wb.refused) issues.push(`${fmtInt(wb.refused)} write-behind refused`);
  if ((spill.write_through || {}).failures) issues.push(`${fmtInt(spill.write_through.failures)} write-through failures`);
  if (disk.writes_gated && disk.writes_gated !== "no") issues.push(`writes gated (${disk.writes_gated})`);
  if (cache.lost_state_misses) issues.push(`${fmtInt(cache.lost_state_misses)} lost-state misses`);
  if (issues.length) pairs.push(["tier health", issues.join(" · "), "bad"]);

  const tbl = $("ssdT");
  if (tbl) tbl.innerHTML = rows(pairs);
}

/* ---------------- Expert tier ----------------------------------------
 * Routed experts live in a GPU-memory store with a fixed number of slots;
 * the rest are read from SSD when routed. "resident" fills as experts are
 * used after a start. Splash reports cumulative routed/read counters since
 * engine start; "last min" is diffed client-side from successive polls, and
 * the ring resets when the engine restarts (counters go down). */
const EXP_RING = [];          // {t, pr, pd, dr, dd, tr, td} cumulative samples
function expWindow(key) {      // hit ratio over ~60 s for counter pair key
  if (EXP_RING.length < 2) return null;
  const now = EXP_RING[EXP_RING.length - 1];
  const old = EXP_RING.find(s => now.t - s.t <= 65000) || EXP_RING[0];
  const routed = now[key + "r"] - old[key + "r"];
  const read = now[key + "d"] - old[key + "d"];
  return routed > 0 ? Math.max(0, 1 - read / routed) : null;
}
function pctOr(x) { return (x == null) ? "—" : (100 * x).toFixed(1) + "%"; }

function renderExperts(p) {
  const sec = $("expSec");
  if (!sec) return;
  const se = p.streamed_experts || {};
  const st = p.streamed_table || {};
  const total = se.experts || 0;
  const barWrap = $("expBarWrap"), tbl0 = $("expT");

  // Ring sample first, so the PLE section's "last min" works even with no expert streaming.
  const pre = se.prefill || {}, dec = se.decode || {};
  const tpre = st.prefill || {}, tdec = st.decode || {};
  const s = {t: Date.now(), pr: pre.routed || 0, pd: pre.read || 0, dr: dec.routed || 0, dd: dec.read || 0,
             tr: (tdec.unique_rows || 0), td: (tdec.read_rows || 0),
             ur: (tpre.unique_rows || 0), ud: (tpre.read_rows || 0)};
  const last = EXP_RING[EXP_RING.length - 1];
  if (last && (s.pr < last.pr || s.dr < last.dr || s.tr < last.tr || s.ur < last.ur)) EXP_RING.length = 0;   // engine restarted
  EXP_RING.push(s);
  while (EXP_RING.length && s.t - EXP_RING[0].t > 120000) EXP_RING.shift();

  if (!total) {
    // No streamed experts: either every routed expert fits in the resident weights
    // (e.g. --expert-memory large enough) or the model is dense. One line, no bar/table.
    const b = (p.memory_plan && p.memory_plan.budget) || {};
    const w = b.target_weights_bytes;
    if (w == null && !st.table_bytes) { sec.hidden = true; return; }
    sec.hidden = false;
    if (barWrap) barWrap.hidden = true;
    if (tbl0) tbl0.innerHTML = "";
    const line = $("expLine");
    if (line) line.innerHTML = `No expert streaming: all weights resident in memory` +
      (w != null ? ` (<b>${fmtGiB(w)}</b>)` : "") + ` &nbsp;·&nbsp; 0 expert SSD reads`;
    return;
  }
  sec.hidden = false;
  if (barWrap) barWrap.hidden = false;

  const slots = se.slots || 0, resident = se.resident || 0;
  const line = $("expLine");
  if (line) {
    line.innerHTML =
      `In memory <b>${fmtInt(resident)}</b> / ${fmtInt(total)} experts ` +
      `<b>${(100 * resident / total).toFixed(0)}%</b>` +
      ` &nbsp;·&nbsp; store ${fmtInt(slots)} slots (${(100 * slots / total).toFixed(0)}%, ${fmtGiB(se.arena_bytes)})` +
      ` &nbsp;·&nbsp; SSD only ${fmtInt(total - resident)}`;
  }
  const bar = $("expBarFill");
  if (bar) bar.style.width = (100 * resident / total).toFixed(1) + "%";

  const pairs = [
    ["decode hit rate", `${pctOr(dec.hit_rate)} since start · ${pctOr(expWindow("d"))} last min`],
    ["prefill hit rate", `${pctOr(pre.hit_rate)} since start · ${pctOr(expWindow("p"))} last min`],
    ["expert SSD reads", `decode ${fmtGiB(dec.read_bytes)} · prefill ${fmtGiB(pre.read_bytes)} (since start)`],
  ];
  // (The PLE / embedding table now has its own section: renderPLE.)
  if (se.shrinks || se.regrows) pairs.push(["store resizes", `${fmtInt(se.shrinks)} shrinks · ${fmtInt(se.regrows)} regrows`, "warn"]);
  const tbl = $("expT");
  if (tbl) tbl.innerHTML = rows(pairs);
}

/* ---------------- PLE table (per-layer token embeddings) -------------------
 * Splash streams the PLE table (status.streamed_table, e.g.
 * per_layer_token_embd.weight, ~28.8 GB) from SSD and keeps hot rows in a cache
 * sized by --ple-memory. Fill = cached_rows / cache_capacity_rows. Hit rates are
 * cumulative since engine start; "last min" comes from the shared EXP_RING
 * (keys t = decode rows, u = prefill rows). Health rows are exception-only. */
function renderPLE(p) {
  const sec = $("pleSec");
  if (!sec) return;
  const st = p.streamed_table || {};
  if (!st.table_bytes) { sec.hidden = true; return; }
  sec.hidden = false;

  const cap = st.cache_capacity_rows || 0, cached = st.cached_rows || 0;
  const fill = cap > 0 ? Math.min(100, 100 * cached / cap) : 0;
  const line = $("pleLine");
  if (line) {
    line.innerHTML =
      `Cache <b>${fmtGiB(st.cache_bytes)}</b> of ${fmtGiB(st.table_bytes)} table` +
      ` &nbsp;·&nbsp; rows <b>${fmtInt(cached)}</b> / ${fmtInt(cap)} <b>${fill.toFixed(0)}%</b>` +
      (st.table ? ` &nbsp;·&nbsp; <span style="color:var(--dim)">${esc(st.table)}</span>` : "");
  }
  const bar = $("pleBarFill");
  if (bar) bar.style.width = fill.toFixed(1) + "%";

  const pre = st.prefill || {}, dec = st.decode || {};
  const pairs = [
    ["decode hit rate", `${pctOr(dec.hit_rate)} since start · ${pctOr(expWindow("t"))} last min`],
    ["prefill hit rate", `${pctOr(pre.hit_rate)} since start · ${pctOr(expWindow("u"))} last min`],
    ["PLE SSD reads", `${fmtGiB(st.read_bytes)} · decode ${fmtInt(dec.read_rows)} rows · prefill ${fmtInt(pre.read_rows)} rows (since start)`],
    ["evictions", fmtInt(st.evictions) + (st.evictions ? "" : " (cache never full)")],
  ];
  if (st.prefetch_requested_rows) {
    pairs.push(["prefetch", `${fmtInt(st.prefetch_read_rows)} read of ${fmtInt(st.prefetch_requested_rows)} requested` +
      (st.prefetch_dropped_rows ? ` · ${fmtInt(st.prefetch_dropped_rows)} dropped` : "")]);
  }
  const issues = [];
  if (st.read_errors) issues.push(`${fmtInt(st.read_errors)} read errors`);
  if (st.read_retries) issues.push(`${fmtInt(st.read_retries)} read retries`);
  if (st.poisoned) issues.push("poisoned");
  if (st.failure) issues.push(`failure: ${esc(st.failure)}`);
  if (issues.length) pairs.push(["table health", issues.join(" · "), "bad"]);
  const tbl = $("pleT");
  if (tbl) tbl.innerHTML = rows(pairs);
}

function p_kv(p) {
  return p.kv || {};
}

/* ---------------- latency histograms (client-diffed, adaptive edges) -----
 * The engine reports CUMULATIVE buckets since its start, at 18 fixed native
 * edges (0.001 … 1800 s + Inf) — far finer than any single fixed display
 * scale: ITL is sub-second (100 ms-ish), TTFT is multi-second/minute, queue
 * is tens of ms to minutes. Rendering one static edge set for all three
 * collapsed ITL into a single "<1s" bar, so the histogram conveyed nothing.
 *
 * Instead we diff the engine's native cumulative buckets (cumulative → delta,
 * as before) to get the NEW samples since the last baseline reset (page load
 * / engine restart / native shape drift), then derive ADAPTIVE display edges
 * from that observed distribution: the 1st–99th percentile range, log-spaced
 * into 8 bars, anchored at 0 and ∞ (adaptiveEdges below). The three metrics
 * each get their own scale + labels. The edges are re-derived only when the
 * observed p1/p99 range shifts ≥3× (concurrency rising → ITL stretches; a
 * quieting engine → ITL tightens), and a re-derivation re-anchors the "since
 * load/reset" baseline (the task's documented re-derive semantics). Bars are
 * redrawn from the native intervals each poll; the count of new samples is
 * the panel's total, and largest-remainder rounding keeps the integer bar
 * heights summing exactly to it. A metric that has <30 new samples in its
 * window renders one honest "all: N" bar until enough samples arrive to
 * judge a scale (no noise-fit buckets).
 */
const HIST_DEFS = [
  { key: "ttft",  label: "TTFT",  unit: "s",  ms: null },
  { key: "itl",   label: "ITL",   unit: "s",  ms: 1000 },
  { key: "queue", label: "Queue", unit: "s",  ms: null },
];
const ADAPT_BARS = 7;           // 7 log-spaced edges between 0 and Infinity = 8
                                // display bars (same count as the old static set)
const ADAPT_LO_Q = 0.01;        // first display edge = the 1st percentile of the
                                // new samples (anchors the informative low end)
const ADAPT_HI_Q = 0.99;        // last display edge = the 99th percentile (the
                                // sliver above it goes into the terminal ≥ bar,
                                // so a lone tail outlier cannot stretch the scale)
const ADAPT_MIN_SAMPLES = 30;   // below this many new samples the edge set is not
                                // re-derived (too few to judge a real shift)
const ADAPT_SHIFT = 3;          // re-derive once the observed p1/p99 range moves
                                // ≥ this factor (in log space) from the range the
                                // current edges were derived from

function edgeCumKey(edges) { return edges.join(","); }

/* Invert the new-sample CDF: the value v such that ~q of the new samples are
 * <= v. Interpolates in log space between the engine's native cumulative
 * edges (the native buckets are themselves a log grid, so this is the
 * honest density assumption). Returns Infinity when the target quantile
 * falls in the +Inf tail (samples past 30 min — unbounded). */
function quantileAt(edges, cum, q) {
  const total = cum.length ? cum[cum.length - 1] || 0 : 0;
  if (total <= 0) return null;
  const target = q * total;
  for (let i = 0; i < edges.length; i++) {
    if (cum[i] >= target) {
      const e = edges[i];
      if (!Number.isFinite(e)) return Infinity;            // +Inf tail
      if (i === 0) return e * (target / cum[i]);          // [0, e]: linear
      const lo = edges[i - 1];
      const c0 = cum[i - 1];
      const f = cum[i] > c0 ? (target - c0) / (cum[i] - c0) : 0;
      return lo * Math.pow(e / lo, f);
    }
  }
  return Infinity;                                          // past the last edge
}

/* Choose adaptive display edges for one metric from the NEW samples since the
 * baseline: the 1st–99th percentile range, log-spaced into ADAPT_BARS bars,
 * anchored at 0 and Infinity. This is the task's primary approach — and it is
 * REQUIRED (not just convenient) because the engine's native buckets can put
 * most of the mass into a single bucket (e.g. ITL: ~80% of new samples in the
 * one (0.25, 0.5] bucket), which any merge-of-native-edges scheme would
 * collapse into one >70% bar. Interpolated edges can subdivide that bucket.
 *
 * Layout: [0] + (ADAPT_BARS edges spanning p1..p99, geometric) + [Infinity].
 * So the first bar holds the bottom 1%, the middle ADAPT_BARS-1 bars hold the
 * middle 98%, the last bar the top 1% — 8 bars total with ADAPT_BARS=7.
 *
 * Pure function of the distribution (no clock / RNG): a given payload always
 * yields the same edges.
 *
 * @param nativeEdges  engine edge upper-bounds, ascending; last = Infinity
 * @param newCum       cumulative count of NEW samples per native edge (monotone)
 * @return {edges:[0,…,Infinity], lo, hi} or null when there are no new samples
 */
function adaptiveEdges(nativeEdges, newCum) {
  const total = newCum.length ? newCum[newCum.length - 1] || 0 : 0;
  if (!nativeEdges.length || total <= 0) return null;       // no data yet
  const finite = nativeEdges.filter((e) => Number.isFinite(e));
  if (!finite.length) return null;
  const lo = quantileAt(nativeEdges, newCum, ADAPT_LO_Q);
  let hi = quantileAt(nativeEdges, newCum, ADAPT_HI_Q);
  if (hi === Infinity) hi = finite[finite.length - 1];      // clamp the tail
  if (hi == null || !(hi > 0)) {
    return { edges: [0, Infinity], lo: 0, hi: 0 };         // single bucket
  }
  if (lo == null || lo <= 0 || hi / lo < 2) {
    // Mass within a <2× range (or starting from 0): one bar + the ≥ bar.
    return { edges: [0, hi, Infinity], lo: lo || 0, hi };
  }
  const out = [0];
  const r = Math.pow(hi / lo, 1 / (ADAPT_BARS - 1));        // log step ratio
  for (let k = 0; k < ADAPT_BARS; k++) out.push(lo * Math.pow(r, k));
  out.push(Infinity);
  // strictly-ascending safety (a duplicate edge would create a zero bar)
  const edges = out.filter((e, i, a) => i === 0 || e > a[i - 1]);
  return { edges, lo, hi };
}

/* Human label for a display edge upper-bound (seconds): 120ms, 2s, 15s, 1m…
 * Rounding happens only here, for display — the edges stay exact. */
function edgeLabel(sec) {
  if (sec == null || !Number.isFinite(sec)) return "≥";       // terminal bar
  if (sec < 0.001) return "<1ms";
  if (sec < 1) return Math.round(sec * 1000) + "ms";
  if (sec < 60) return (Number.isInteger(sec) ? sec : sec.toFixed(1)) + "s";
  if (sec < 3600) {
    const m = sec / 60;
    return (Number.isInteger(m) ? m : m.toFixed(1)) + "m";
  }
  return (sec / 3600).toFixed(1) + "h";
}

/* Project the new-sample counts onto the display edges. Each native interval
 * (a, b] may span several display bars (the display edges are interpolated,
 * not a native subset), so its mass is split across the overlapping bars in
 * proportion to their log lengths — the same log-uniform density the CDF
 * inversion assumes. Fractional remainders land on the last overlap, so the
 * floating-point split sums to exactly the interval's count.
 *
 * Display rounding is then LARGEST-REMINDER: bar heights are integers that
 * sum to EXACTLY round(total) — so the rendered bars always reconcile with
 * the caption's total (per-bar Math.round would drift by ±1-2 samples).
 * Returns { dist: int counts parallel to dispEdges, total: exact sum }. */
function mapNativeToDisplay(nativeEdges, newCum, dispEdges) {
  const n = dispEdges.length;
  const dist = zeros(n);
  for (let i = 0; i < newCum.length; i++) {
    const m = newCum[i] - (i > 0 ? newCum[i - 1] : 0);
    if (m <= 0) continue;
    const a = i > 0 ? nativeEdges[i - 1] : 0;
    const b = nativeEdges[i];
    // Collect the display bins overlapping (a, b].
    const overlaps = [];
    for (let d = 0; d < n - 1; d++) {
      const x = dispEdges[d];
      const y = dispEdges[d + 1];
      const oLo = Math.max(a, x);
      const oHi = Number.isFinite(y) ? Math.min(b, y) : b;
      if (oHi > oLo) {
        // log length of the overlap; a=0 needs a floor (log is undefined at 0)
        const lo = oLo > 0 ? oLo : Math.max(b * 1e-6, 1e-9);
        overlaps.push([Math.log(oHi) - Math.log(lo), d]);
      }
    }
    if (!overlaps.length) continue;                 // unreachable in practice
    const totalLen = overlaps.reduce((s, o) => s + o[0], 0);
    if (totalLen <= 0) {
      dist[overlaps[0][1]] += m;                    // degenerate: whole interval
      continue;
    }
    let assigned = 0;
    for (let k = 0; k < overlaps.length; k++) {
      const frac = overlaps[k][0] / totalLen;
      // Last overlap takes the exact remainder so the split sums to m.
      const v = (k === overlaps.length - 1) ? m - assigned : m * frac;
      if (k < overlaps.length - 1) assigned += m * frac;
      dist[overlaps[k][1]] += Math.max(0, v);
    }
  }
  // Largest-remainder rounding (see doc).
  const total = dist.reduce((a, b) => a + b, 0);
  const target = Math.round(total);
  const ints = dist.map((v) => Math.floor(v + 1e-9));
  let deficit = target - ints.reduce((a, b) => a + b, 0);
  if (deficit > 0) {
    const order = dist.map((v, i) => [v - Math.floor(v + 1e-9), i])
      .sort((p, q) => q[0] - p[0] || q[1] - p[1]);
    for (let k = 0; k < order.length && deficit > 0; k++, deficit--) {
      ints[order[k][1]]++;
    }
  }
  return { dist: ints, total };
}

/* Has the observed new-sample distribution shifted enough that the display
 * edges should be re-derived (and the "since load/reset" baseline re-anchored)?
 * Shape-based, not a wall clock: the current p1/p99 range must move by at
 * least ADAPT_SHIFT× (log space) from the range the current edges were derived
 * from. A rising concurrency (ITL stretches) or a quieting engine (ITL
 * tightens) crosses that; normal sample-by-sample churn does not, so the bars
 * don't reset on every poll. */
function edgesStale(nativeEdges, newCum, dispEdges, derived) {
  const total = newCum.length ? newCum[newCum.length - 1] || 0 : 0;
  if (total < ADAPT_MIN_SAMPLES || !dispEdges) return false;
  if (!derived) return false;                       // first derivation handled elsewhere
  const lo = quantileAt(nativeEdges, newCum, ADAPT_LO_Q);
  const hi = quantileAt(nativeEdges, newCum, ADAPT_HI_Q);
  if (!Number.isFinite(lo) || lo <= 0) return false;
  if (!(derived.lo > 0) || !(derived.hi > 0)) return false;
  // p99 in the +Inf tail (> 30 min): the scale is already at its widest
  // possible form (adaptiveEdges clamps hi to the last native edge, 1800 s)
  // and the tail sits in the ≥ bar — re-deriving would be a no-op that only
  // clears the counter, so stay put.
  if (!Number.isFinite(hi)) return false;
  const shift = Math.max(
    Math.abs(Math.log(lo / derived.lo)),
    Math.abs(Math.log(hi / derived.hi)));
  return shift > Math.log(ADAPT_SHIFT);
}

function renderHistograms(p) {
  const box = $("histBox");
  box.textContent = "";
  if (!S.histBase || !p || !p.latency) {
    box.innerHTML = '<div style="color:var(--faint)">waiting for first good poll…</div>';
    return;
  }
  let any = false;
  for (const def of HIST_DEFS) {
    const secName = def.key === "itl" ? "output_interval" :
      // Schema 6 (Splash 1.2.0): latency.ttft → latency.http_ttft.
      def.key === "queue" ? "native_queue" : "http_ttft";
    const sec = p.latency[secName];
    if (!sec || !sec.buckets) continue;
    const cur = edgeCum(sec);
    if (!cur) continue;
    // Re-render EVERY metric that has data. The box is cleared at the top of
    // each poll, so a "skip if cumulative unchanged" gate would leave only the
    // metric(s) that gained samples in that exact poll — i.e. a near-empty
    // panel in steady state (ITL ticks every poll; TTFT/Queue are often quiet).
    // Rebuilding all three is trivially cheap (3 metrics × ≤8 bars every 5 s).
    S.lastEdgeKeys[def.key] = edgeCumKey(cur.edges) + "|" + cur.cum.join(",");
    any = true;
    // The engine reports CUMULATIVE buckets (count of samples <= edge).
    // Diff vs the baseline native shape, then take per-interval deltas so each
    // NEW sample is counted exactly once, in the bin of its (native) upper edge.
    //
    // Baseline semantics (unchanged from the static-bucket version):
    //   - on first good poll, base = the engine's current cumulative buckets,
    //     so the panel starts at zero "since load";
    //   - if the native edge SET drifted (engine changed bucket shape), the
    //     base is no longer comparable -> treat base = current (show everything).
    const base = (S.histBase[def.key] &&
                  S.histBase[def.key].edges.join(",") === cur.edges.join(","))
      ? S.histBase[def.key] : cur;
    // NEW samples since the baseline, as a per-native-edge CUMULATIVE count
    // (count of new samples <= edge_i). The per-interval delta (cur-base) is
    // running-summed into a cumulative, which is what the adaptive edge
    // chooser, the mapper, and the staleness check all consume.
    const newCum = zeros(cur.edges.length);
    let run = 0;
    cur.edges.forEach((edge, i) => {
      const interval = Math.max(0, cur.cum[i] - base.cum[i] -
        (i > 0 ? (cur.cum[i - 1] - base.cum[i - 1]) : 0));
      run += interval;
      newCum[i] = run;
    });
    const newTotal = run;
    // Adaptive display edges for THIS metric. First batch with ≥30 new
    // samples: derive (below that, no scale — the "all" bar). Afterwards:
    // keep the current scale (bars don't jiggle on every poll) until the
    // observed p1/p99 range shifts ≥ ADAPT_SHIFT× — then re-derive AND
    // re-anchor the "since load/reset" baseline, so the counter restarts
    // with the new scale (the task's documented re-derive semantics).
    let rederived = false;
    if (!S.histEdges[def.key]) {
      // Floor here too: a scale derived from <30 samples (e.g. a TTFT that
      // logged 3 requests in 30 s) would anchor its bars to noise. Until the
      // window accumulates enough to judge, one "all: N" bar is the honest
      // rendering — and once 30 land, the scale derives and holds.
      // No baseline re-anchor here: the window is still the page-load window
      // ("since load/reset" stays truthful — the counter keeps the samples the
      // user watched accumulate through the placeholder phase). Re-anchoring
      // happens only on a mid-life re-derivation below.
      S.histEdges[def.key] = newTotal >= ADAPT_MIN_SAMPLES
        ? adaptiveEdges(cur.edges, newCum) : null;
    } else if (newTotal >= ADAPT_MIN_SAMPLES &&
               edgesStale(cur.edges, newCum, S.histEdges[def.key].edges,
                          S.histEdges[def.key])) {
      S.histEdges[def.key] = adaptiveEdges(cur.edges, newCum);
      // Re-ANCHOR the baseline (task's documented re-derive semantics): the
      // "since load/reset" window restarts with the new scale, so every native
      // cum value in this very poll is now pre-window. Zeroing newCum is
      // EXACT, not a shortcut: re-anchored base = cur, so the true
      // cumulative→delta diff against the new baseline is 0 for this poll.
      // (The samples that triggered the shift were already shown last poll,
      // under the old scale — they are pre-window now, by design.)
      S.histBase[def.key] = { edges: cur.edges, cum: cur.cum.slice() };
      newCum.fill(0);
      rederived = true;
    }
    const disp = S.histEdges[def.key];
    const mapped = disp ? mapNativeToDisplay(cur.edges, newCum, disp.edges)
      : { dist: [0], total: 0 };                   // single "all" bar, awaiting
                                                   // enough samples to derive a scale
    const dist = mapped.dist;
    const total = mapped.total;
    const max = Math.max(1, ...dist);
    // dist is INTERVAL-indexed: dist[i] = count of bar i = interval
    // (dEdges[i], dEdges[i+1]]. Iterate the bars (all but the last edge) —
    // indexing dist by the raw edge array would read one interval off (the
    // final bar would always show 0) and mislabel every range.
    const dEdges = disp ? disp.edges : [0, Infinity];
    let bars = "", labs = "";
    dEdges.slice(0, -1).forEach((lo, i) => {
      const de = dEdges[i + 1];
      const v = dist[i];
      const h = Math.max(2, Math.round(v / max * 100));
      const hic = v === max && v > 0 ? " hi" : "";
      const label = Number.isFinite(de)
        ? (lo === 0 ? "0" : edgeLabel(lo)) + "…" + edgeLabel(de)
        : (lo === 0 ? "all" : "≥" + edgeLabel(lo));   // terminal tail bar
      bars += `<div class="b" title="${esc(label)}: ${fmtInt(v)} new"><i style="height:${h}%" class="${hic}"></i></div>`;
      labs += `<span>${esc(label)}</span>`;
    });
    const m = p.metrics || {};
    // ttft_ms/itl_ms can be null on idle polls — humanMs(null) prints "—"
    const rt = def.key === "itl" ? m.itl_ms : m.ttft_ms;
    const rtTxt = def.key === "queue" ?
      `count ${fmtInt(sec.count)}` :
      `p50 ${humanMs(rt && rt.p50)}`;
    const el = document.createElement("div");
    el.className = "hist";
    const since = rederived ? "since scale re-anchored" : "since load/reset";
    el.innerHTML = `<div class="hcap"><span>${def.label} · new samples ${since}: <b style="color:var(--fg)">${fmtInt(total)}</b></span><span class="rt">${rtTxt}</span></div>
      <div class="bars">${bars}</div><div class="hlab">${labs}</div>`;
    box.appendChild(el);
  }
  if (!any) {
    box.innerHTML = '<div style="color:var(--faint)">no latency data</div>';
  }
}

/* ---------------- log pane ----------------
 * Display order (t_9bc8a326): the pane ships NEWEST-FIRST (Rick's Option 3,
 * t_7012e88c) — newest at the TOP via #log's `flex-direction:
 * column-reverse`, a pure CSS flip. A checkbox in the title bar ("Newest
 * first", checked by default) switches to OLDEST-FIRST (plain `column`,
 * scrollback convention); the choice persists in localStorage
 * (LOGDIR_KEY) and the <head> script in index.html restores it pre-paint
 * (no flash). The flip is the `logold` class on <html>:
 *   #log{flex-direction:column-reverse}  (default = newest-first)
 *   html.logold #log{flex-direction:column}  (oldest-first)
 * DOM order and the append-at-end pipeline are UNCHANGED in BOTH modes:
 * lines still append to the end of #log; that end is the visual TOP in
 * newest-first and the visual BOTTOM in oldest-first.
 *
 * IMPORTANT — the scroll axis is DIRECTION-DEPENDENT (verified in Chromium
 * against this exact structure, test/coord_system2.py):
 *   newest-first (column-reverse): NEGATIVE axis. scrollTop 0 is the
 *     OLDEST end; scrollTop -(scrollHeight - clientHeight) is the NEWEST
 *     end.
 *   oldest-first (column): POSITIVE axis. scrollTop 0 is the OLDEST end;
 *     scrollTop +(scrollHeight - clientHeight) is the NEWEST end (at the
 *     BOTTOM).
 * Every pin and predicate below branches on logDir() ("new" | "old"):
 *   - pin to newest:        newest-first -(range) / oldest-first +(range)
 *   - "at newest" test:     newest-first (range + scrollTop < 24) /
 *                           oldest-first (range - scrollTop < 24)
 *   - user scrolling to read history moves away from the newest end either
 *     way; the re-pin-on-append (delta ~line-height < 24 px tolerance) is
 *     what keeps auto-follow at zero drift in BOTH modes.
 * Buffer capped at 5,000 nodes (capLog still removes firstElementChild =
 * the OLDEST line — DOM removal is direction-independent).
 *
 * Level coloring (spec): Ready=green Done=default Cancelled=yellow
 * Error=red Loading=blue; anything else dim. Log-line grammar:
 *   HH:MM:SS <Level> · key value · key value …
 * Metric-like tokens (TTFT 135.6s · 4.1 tok/s) are right-aligned.
 */
const LOG_MAX = 5000;
const LINE_RE = /^(\d{2}:\d{2}:\d{2})\s+(\S+)\s*(.*)$/;
const LEVELS = { "Ready": "ready", "Done": "done", "Cancelled": "cancelled",
  "Error": "error", "Loading": "loading" };

function renderLine(raw) {
  const m = raw.match(LINE_RE);
  let ts = "", lv = "", cls = "lv-raw", body = esc(raw);
  if (m) {
    ts = m[1];
    lv = m[2];
    const lk = LEVELS[lv];
    cls = lk ? "lv-" + lk : "lv-raw";
    body = `<span class="lv">${esc(lv)}</span> <span class="rest">${fmtRest(m[3])}</span>`;
  }
  const div = document.createElement("div");
  div.className = "l " + cls;
  div.innerHTML = (ts ? `<span class="ts">${ts}</span> ` : "") + body;
  return div;
}

function fmtRest(rest) {
  // right-align the trailing metric segment (e.g. "TTFT 135.6s · 4.1 tok/s")
  // at the end of the line; everything before it stays left.
  const s = (rest || "").trim();
  let cut = -1;
  // Prefer splitting before "TTFT" so both TTFT and tok/s sit on the right.
  const tt = s.search(/\bTTFT\b/);
  if (tt > 0) {
    const dot = s.lastIndexOf("·", tt);
    cut = dot > 0 ? dot : tt;
  } else {
    const tk = s.search(/\btok\/s\b/);
    if (tk > 0) cut = s.lastIndexOf("·", tk) > 0 ? s.lastIndexOf("·", tk) : tk;
  }
  if (cut <= 0) return esc(s);
  const head = s.slice(0, cut).trim();
  const tail = s.slice(cut + 1).trim();
  return `${esc(head)} <span class="num">${esc(tail)}</span>`;
}

function insertDivider(text, cls) {
  const log = $("log");
  const div = document.createElement("div");
  div.className = "div " + (cls || "");
  div.innerHTML = text;
  log.appendChild(div);
  capLog();
}

// Collapsible-panels (t_d9b79b36): the only change to the base append path
// is the isCollapsed() guard below — every other behaviour (per-line append,
// capLog, the isAtNewest pin, the "N new lines" chip) is unchanged from the
// proven production code. (t_7012e88c added the force-pin below for the
// initial backfill's first paint.)
function appendLog(item) {
  const log = $("log");
  // t_7012e88c AC-6 (dividers) + t_7cc6f656 (wrapped lines): the following
  // state must be captured BEFORE the insert, for EVERY item type. The
  // isAtNewest() "at newest" tolerance is a fixed 24 px, but a TALL insert
  // grows #log past the current pin — a divider (≈29 px) or, more commonly,
  // a log line that WRAPS to 2+ rows (42.3 px for 2 rows, up to 151 px for
  // 6 rows at a narrow pane width; #log .l is flex-wrap with pre-wrap). An
  // isAtNewest() read AFTER the insert would then report a tail-following
  // user as "scrolled away", skip the re-pin, and leave the tall line
  // clipped off the viewport with auto-follow dead. Nothing re-pins after
  // that — every later append only grows the distance — so it is a one-way
  // trap until a manual scroll back into tolerance or pause→resume. Capture
  // the following state BEFORE the insert so the append path is independent
  // of the new line's height; a genuine user scroll still reads "not at
  // newest" on the NEXT append, so the read-history intent is preserved.
  // (t_7012e88c first introduced this for dividers only; t_7cc6f656
  // generalises it, since a wrapped line is the common tall insert.)
  // A deliberate pause is still respected by the existing `&& !S.paused`
  // below: any item that lands on a paused pane counts as an unread line.
  const atNewestBeforeInsert = isAtNewest();
  if (item.type === "rotation") {
    insertDivider(`↻ log rotated (${esc(item.file || "log")}) — stream continued`, "rot");
  } else if (item.type === "restart") {
    insertDivider("⟳ engine restarted");
  } else {
    log.appendChild(renderLine(item.line || ""));
  }
  capLog();
  // Only a genuinely COLLAPSED pane is special-cased: it is display:none, so
  // it has no reading position to preserve and a pin would be a no-op. We
  // never touch the chip for an unpaused collapsed pane (it reads "at newest"
  // by construction), but a DELIBERATE pause is still honest — lines arriving
  // while paused are genuinely unread, so they keep counting for the chip.
  //
  // Note the guard is isCollapsed() ONLY, not `|| clientHeight === 0`:
  // a pane that is EXPANDED but not yet laid out (the first ~frames of the
  // initial tail:200 seed, before the browser gives it a clientHeight) MUST
  // fall through to the normal path below. isAtNewest() reports "at newest"
  // for a zero-geometry pane, so the normal path pins (a no-op on zero
  // geometry) and keeps newLines at 0 — exactly the pre-collapse production
  // behaviour. An early `return` on clientHeight===0 is what let a fresh load
  // accumulate a spurious "N new lines" chip while the engine was idle.
  if (isCollapsed("logwrap")) {
    if (S.paused) { S.newLines++; updateChip(); }
    return;
  }
  // t_7cc6f656: the post-insert isAtNewest() read that used to be ORed in
  // here is gone — it is exactly the misread that killed tail-follow on a
  // wrapped line (post-insert geometry already includes the tall insert, so
  // the 24 px tolerance is exceeded even though the user was following).
  // The pre-insert capture above is the single source of truth: it reflects
  // the pane's position just before this line landed, on whichever axis the
  // current display order uses.
  const atNewest = atNewestBeforeInsert;
  // t_7012e88c AC-4 / t_9bc8a326: the initial tail:200 backfill arrives as a
  // synchronous burst. While the burst is draining (S._logSettled is false)
  // the pane is landed at the reading start of the CURRENT display order and
  // the chip counter is kept at 0 (the burst is history, not "new lines"):
  //   newest-first: the browser would otherwise settle at scrollTop 0 (the
  //     OLDEST end — negative axis) and the first paint would be
  //     oldest-on-top, so every line force-pins to the newest end; the last
  //     line of the burst lands newest-on-top (the t_7012e88c first paint).
  //   oldest-first: the natural settle (scrollTop 0) IS the oldest end at
  //     the top — already the correct reading start, no force-pin to the
  //     newest needed; the branch just keeps the pane there and suppresses
  //     the spurious "200 new lines" chip.
  // After the burst we flip S._logSettled and hand control to the user (a
  // deliberate scroll to read history is respected, no more forced pin).
  // The settle window is short (see openLogStream's timeout) and only
  // affects the very first paint.
  if (!S._logSettled) {
    if (logDir() === "new") { pinToNewest(); } else { $("log").scrollTop = 0; }
    S.newLines = 0;
  } else if (atNewest && !S.paused) {
    pinToNewest();
  } else {
    S.newLines++;
    updateChip();
  }
}

// Pin #log so the NEWEST line sits at the reading-start edge of the
// viewport — the one the current display order shows first. The scroll
// axis is direction-dependent (verified in Chromium against this exact
// structure, test/coord_system2.py):
//   newest-first (column-reverse, the default): NEGATIVE axis. scrollTop 0 =
//     the OLDEST end, scrollTop -(scrollHeight - clientHeight) = the NEWEST
//     end — pin target: the negative min.
//   oldest-first (plain column): POSITIVE axis. scrollTop 0 = the OLDEST
//     end (the reading start), scrollTop +(scrollHeight - clientHeight) =
//     the NEWEST end at the BOTTOM — pin target: the positive max.
// A no-op when the content fits the pane (range is 0).
function pinToNewest() {
  const log = $("log");
  const range = log.scrollHeight - log.clientHeight;
  log.scrollTop = (logDir() === "old") ? range : -range;
}

function isAtNewest() {
  const log = $("log");
  // A pane with no geometry yet (clientHeight 0 — pre-layout on a fresh
  // load, or hidden while collapsed) is by INTENT following the newest
  // line: it has no reading position to preserve, so we report "at
  // newest". This guard makes the intent explicit and protects the callers
  // (appendLog's pin, the scroll listener, and updateChip's "not at newest"
  // branch) from any future change to the 24 px tolerance: a zero-geometry
  // pane must always read "at newest". That is what keeps a fresh load and
  // a collapsed→expand round trip free of the spurious "N new lines" chip
  // while the engine is idle.
  if (log.clientHeight === 0) return true;
  // Distance from the NEWEST end, on whichever axis the direction uses:
  //   newest-first: range + scrollTop (scrollTop spans [-range, 0])
  //   oldest-first: range - scrollTop (scrollTop spans [0, +range])
  // Small (<=24px) means the newest line is at the reading-start edge of
  // the viewport. Both formulas return 0 exactly at the newest-end pin and
  // ~line-height (20px, < 24) right after a single append — which is what
  // makes re-pin-on-append a zero-drift auto-follow in BOTH modes.
  const range = log.scrollHeight - log.clientHeight;
  return (logDir() === "old")
    ? range - log.scrollTop < 24
    : log.scrollTop + range < 24;
}

function capLog() {
  const log = $("log");
  const n = log.childElementCount - LOG_MAX;
  if (n > 0) {
    let removed = 0;
    while (removed < n && log.firstElementChild) {
      log.firstElementChild.remove();
      removed++;
    }
  }
}

function updateChip() {
  const chip = $("pauseChip");
  const shouldShow = (S.paused || !isAtNewest()) && S.newLines > 0;
  if (shouldShow) {
    // The arrow points toward where NEW lines appear: ↑ in newest-first
    // (unread lines above the viewport), ↓ in oldest-first (unread lines
    // below it, at the newest end).
    const arrow = (logDir() === "old") ? "↓" : "↑";
    chip.textContent = `⏸ paused — ${S.newLines} new line${S.newLines > 1 ? "s" : ""} ${arrow}`;
    chip.classList.add("show");
  } else {
    chip.classList.remove("show");
  }
}

function resumeLog() {
  S.paused = false;
  pinToNewest();   // the newest end, on whichever axis the direction uses
  S.newLines = 0;
  updateChip();
  $("btnPause").classList.remove("active");
  $("btnPause").textContent = "⏸ pause";
}

/* Flip the Log Stream display order (t_9bc8a326). Newest-first (checked)
 * is the column-reverse default — Rick's `tail -f` convention; oldest-first
 * (unchecked) is plain column — the scrollback-reading convention. The
 * flip is a pure CSS class on <html> (html.logold); DOM order and the
 * append-at-end pipeline are untouched, so a mid-stream toggle only flips
 * the visual order. After the flip we re-pin to the new mode's reading
 * start (newest end in newest-first, the oldest end in oldest-first — the
 * spec's "simplest acceptable behaviour") and reset the unread counter:
 * the same lines are still on screen, so "N new lines" would be a lie, and
 * a fresh re-pin leaves nothing genuinely unread. */
function setLogDir(dir) {
  localStorage.setItem(LOGDIR_KEY, dir);
  document.documentElement.classList.toggle("logold", dir === "old");
  const log = $("log");
  // The flip changes the axis under the pane's retained scrollTop, so the
  // re-pin below fires a scroll event that is an artifact of the FLIP, not
  // a user scroll — in oldest-first the reading start (scrollTop 0) is the
  // far end from the newest, and an unguarded listener would misread the
  // landing as "user scrolled away from newest" and count a phantom "1 new
  // line". Anchor the same 50 ms scroll-guard window the collapse/expand
  // transitions use (see init's scroll listener): nobody can meaningfully
  // scroll a pane within 50 ms of a checkbox click.
  S._collapseGuardAt = Date.now();
  // Land at the new mode's reading start before any further append arrives.
  if (dir === "new") {
    pinToNewest();                       // negative min (no-op if range 0)
  } else {
    log.scrollTop = 0;                   // oldest end on the positive axis
  }
  S.newLines = 0;
  updateChip();
  const tgl = $("logOrderTgl");
  if (tgl) tgl.checked = (dir === "new");
}

/* ---------------- SSE ----------------
 * Collapsible-panels note (t_d9b79b36): this function is deliberately the
 * PROVEN base behaviour (per-line append + ping keep-alive). The Log Stream
 * card can be collapsed, but collapsing is a pure display-layer concern —
 * it never closes the EventSource, and the tail-follow state machine below
 * keeps running into the (hidden) #log. The one interaction the collapse
 * needs is handled at the edges, NOT here:
 *   - appendLog() skips its scroll-pin / chip logic for a collapsed pane
 *   - the #log scroll listener ignores events around a collapse/expand
 *   - expandCard() re-syncs the view when the pane re-appears
 * We did NOT re-architect the seed replay into a batched flush: the
 * EventSource 'open' event fires when the HTTP connection establishes,
 * BEFORE the ?since=tail:200 frames are parsed, so a flush-on-open is a
 * no-op, and batch + pane-clear on the reconnect path clobbered the user's
 * reading position and re-triggered the pre-layout "N new lines" chip on a
 * reconnecting client. The base per-line path pins reliably and is what
 * production runs, so it is the correct baseline to preserve. */
function openLogStream() {
  const id = S.activeId;
  if (!id) return;
  const generation = S.generation;
  if (S.logSource) {
    const old = S.logSource;
    S.logSource = null;
    old.close();
  }
  if (S.logRetryTimer) { clearTimeout(S.logRetryTimer); S.logRetryTimer = null; }
  if (S.logSettleTimer) { clearTimeout(S.logSettleTimer); S.logSettleTimer = null; }
  const es = new EventSource("/api/log?since=tail:200&engine=" + encodeURIComponent(id));
  S.logSource = es;
  // Every callback checks both the switch generation and the source identity.
  // This covers late frames, error events, reconnect timers, and the backfill
  // settle timer after a rapid sequence of engine switches.
  const current = () => generation === S.generation && id === S.activeId && S.logSource === es;
  es.addEventListener("open", () => { if (current()) $("sseState").textContent = "live"; });
  // The ?since=tail:200 backfill streams in as a burst of 'log' events shortly
  // after the connection opens. Until that burst drains, appendLog() force-pins
  // to the newest line; the old 400 ms window remains unchanged.
  S.logSettleTimer = setTimeout(() => {
    if (current()) S._logSettled = true;
    S.logSettleTimer = null;
  }, 400);
  es.addEventListener("error", () => {
    if (!current()) return;
    $("sseState").textContent = "reconnecting…";
    es.close();
    if (S.logSource === es) S.logSource = null;
    if (S.logSettleTimer) { clearTimeout(S.logSettleTimer); S.logSettleTimer = null; }
    S.logRetryTimer = setTimeout(() => {
      S.logRetryTimer = null;
      if (generation === S.generation && id === S.activeId) openLogStream();
    }, 2000);
  });
  const onItem = (e) => {
    if (!current()) return;
    try {
      const item = JSON.parse(e.data);
      // The backend tags every item with its engine. Also accept legacy items
      // without a tag, but never render another engine's tagged frame.
      if (item.engine && String(item.engine) !== id) return;
      appendLog(item);
    } catch (err) { /* skip bad frame */ }
  };
  es.addEventListener("log", onItem);
  es.addEventListener("rotation", onItem);
  es.addEventListener("restart", onItem);
  // ping keeps the browser from ever seeing a dead connection silently
  es.addEventListener("ping", () => { if (current()) $("sseState").textContent = "live"; });
}

/* ---------------- init ---------------- */
function init() {
  const log = $("log");
  // Scroll-follow state machine — the ONE scroll listener on #log. The
  // collapse/expand transitions change #log's clientHeight (height ↔ 0),
  // which emits spurious scroll events whose isAtNewest() result is
  // meaningless (hidden: reads "at newest" by the zero-geometry rule; expand: reads the stale
  // pre-transition position). Left unguarded, a reflow event would (a)
  // flip a tail-following pane into "1 new line" paused state, or (b)
  // re-fire resumeLog() on a deliberately paused pane — both artifacts of
  // the hide/show, not of the user. Guard: ignore scroll events that fire
  // within 50 ms of a collapse/expand transition (a layout reflow lands
  // well inside that; nobody can meaningfully scroll a hidden pane, and a
  // real user scroll right after the click is harmless to defer by ≤50 ms).
  // After the window, normal follow/pause logic applies.
  log.addEventListener("scroll", () => {
    // Never trust scroll events around a collapse/expand transition. While
    // the pane is hidden it reports zero geometry (isAtNewest() reads "at
    // newest" — which would re-fire resumeLog() on a deliberately paused
    // pane), and on re-appear the browser re-applies the retained scroll
    // offset, which can emit an event with a stale isAtNewest() result.
    // Both are artifacts of the hide/show, not of the user. Ignore scroll
    // events while the pane is hidden, and any within the 50 ms guard
    // window after a transition (a reflow lands well inside it; nobody can
    // meaningfully scroll a hidden pane, and a real user scroll right after
    // the click is harmless to defer by ≤50 ms).
    if (isCollapsed("logwrap")) return;
    if (Date.now() - (S._collapseGuardAt || 0) < 50) {
      return;
    }
    if (isAtNewest()) {
      S.newLines = 0;
      if (S.paused) resumeLog();
    } else {
      S.newLines = Math.max(S.newLines, 1);
      updateChip();
    }
  }, { passive: true });
  $("pauseChip").addEventListener("click", resumeLog);
  $("btnPause").addEventListener("click", () => {
    if (S.paused) { resumeLog(); }
    else {
      S.paused = true;
      $("btnPause").classList.add("active");
      $("btnPause").textContent = "▶ resume";
      updateChip();
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "p" && !/input|textarea|select/i.test(document.activeElement.tagName)) {
      $("btnPause").click();
    }
  });
  // Collapsible panels (t_d9b79b36): the whole title bar is the hit target
  // for every card; the chevron is a pure-CSS indicator driven by the
  // `col-<id>` class on <html> (see COLLAPSE_KEY above). The head script
  // already restored the persisted collapse classes pre-paint, so no sync
  // pass is needed here.
  for (const cardId of CARD_IDS) {
    const card = $(cardId);
    if (!card) continue;
    const bar = cardId === "logwrap" ? card.querySelector(".lttl") : card.querySelector("h3");
    if (!bar) continue;
    bar.addEventListener("click", (e) => {
      // The log title bar contains the ⏸ pause button AND the "Newest
      // first" order checkbox — their clicks must NOT toggle the panel.
      if (cardId === "logwrap" && e.target.closest("#btnPause, #logOrderWrap")) return;
      const next = !isCollapsed(cardId);
      // Only logwrap transitions reflow #log (clientHeight height ↔ 0), so
      // only they need the scroll-guard window (see init's scroll listener).
      // Save the reading position BEFORE the collapse zeroes it —
      // expandCard() restores it when a deliberate pause round-trips.
      if (cardId === "logwrap") {
        S._collapseGuardAt = Date.now();
        if (next) {
          // Capture the pane's PRE-collapse state while it still has real
          // geometry (the collapse below zeroes clientHeight): expandCard()
          // restores from these — the hidden pane's own scroll state is
          // meaningless (a display:none box reports 0/0).
          // t_9bc8a326: go through the shared direction-aware primitive
          // instead of the raw negative-axis formula, so the capture is
          // correct in BOTH display orders (a user paused mid-history in
          // oldest-first mode must round-trip to the same spot).
          // The captured scrollTop (negative in newest-first, positive in
          // oldest-first) is restored verbatim by expandCard() — no
          // conversion needed.
          S._wasAtNewestAtCollapse = isAtNewest();
          S._logScrollAtCollapse = $("log").scrollTop;
        }
      }
      setCollapsed(cardId, next);
      if (cardId === "logwrap" && next) {
        setLogDocked(false);
      }
      if (cardId === "logwrap" && !next) expandCard(cardId);
    });
  }
  // Fit-on-screen toggle (checked = fit mode = default). The head script in
  // index.html already applied the persisted mode to <html> pre-paint; here
  // we sync the checkbox and persist live changes.
  const fitTgl = $("fitTgl");
  fitTgl.checked = (fitMode() === "fit");
  fitTgl.addEventListener("change", () => {
    setFitMode(fitTgl.checked ? "fit" : "full");
  });
  // Display-order toggle (t_9bc8a326): the <head> script in index.html
  // already applied the persisted direction to <html> pre-paint; here we
  // sync the checkbox (checked = newest-first = default) and persist live
  // toggles.
  const logOrderTgl = $("logOrderTgl");
  logOrderTgl.checked = (logDir() === "new");
  logOrderTgl.addEventListener("change", () => {
    setLogDir(logOrderTgl.checked ? "new" : "old");
  });
  // Engine pills use event delegation because renderEngineTabs() rebuilds the
  // pills after every status poll. Native buttons keep keyboard activation.
  const engineTabs = $("engineTabs");
  if (engineTabs) {
    engineTabs.addEventListener("click", (e) => {
      const tab = e.target.closest && e.target.closest(".engine-tab");
      if (tab) selectEngine(tab.dataset.engineId);
    });
  }
  // The first status response supplies the engine ids, so the initial SSE
  // stream is opened by activateEngine() with the selected engine id.
  pollStatus();
  setInterval(pollStatus, 5000);
}

/* Re-sync the log pane's scroll + tail-follow state after its COLLAPSED→
 * expanded transition: the pane just got a clientHeight again, so a stale
 * scrollTop may no longer mean what it did while hidden. The task's rule:
 * if the user had deliberately paused before collapsing, restore their old
 * scroll position (and keep the paused state); otherwise they were
 * tail-following — snap to the newest line. S.paused is never changed: a
 * user's deliberate pause survives the round trip. */
function expandCard(cardId) {
  if (cardId !== "logwrap") return;
  const log = $("log");
  // The restore MUST run on the next frame, after layout: the click handler
  // flips the class (pane hidden→visible) and this function is called
  // synchronously from it, so in this same turn #log's freshly-restored
  // clientHeight may not be resolvable yet — any scrollTop read/write against
  // it is unreliable, so defer until the frame where layout has happened.
  // (The browser retains the element's pre-hide scrollTop, but its meaning
  // against the new height is undefined — which is why we restore from the
  // values captured at the collapse click instead.) The user's
  // pre-collapse reading position and newest-ness were captured at the
  // collapse click (S._logScrollAtCollapse / S._wasAtNewestAtCollapse), so
  // the restore is fully determined once the pane has its real size.
  // The click handler anchored the 50 ms scroll-guard window at the
  // transition (see init's scroll listener); the rAF below re-anchors it
  // around the restore's own reflow event, so spurious scroll events from
  // the hide/show round trip are suppressed (nobody can meaningfully scroll
  // a pane mid-transition, and a real user scroll right after the click is
  // harmless to defer by ≤50 ms).
  S._collapseGuardAt = Date.now();
  requestAnimationFrame(() => {
    if (isCollapsed("logwrap")) return;   // collapsed again meanwhile
    // S.paused is NEVER changed here: a deliberate pause survives the
    // round trip. Only the scroll position is restored:
    if (S.paused && !S._wasAtNewestAtCollapse) {
      // Deliberate pause at a real reading position (anywhere from mid-history
      // down to the OLDEST end, scrollTop 0): restore exactly where they were
      // reading — and their chip (N new lines counted while hidden) stays,
      // still honest. Under column-reverse the saved scrollTop is a (possibly
      // negative) value on the [-(range), 0] axis; restore it verbatim.
      log.scrollTop = S._logScrollAtCollapse || 0;
    } else {
      // Following the newest line, or deliberately paused right at it: the
      // user's pre-collapse "position" IS the newest end — snap to the newest
      // line. The chip updates from the real post-restore position.
      pinToNewest();
    }
    // S.newLines is intentionally NOT zeroed: if the user was paused away
    // from the newest line, lines arrived while hidden and the chip must show
    // the true unread count on re-appear (a tail-following user has
    // newLines 0 by construction, so nothing changes for them).
    updateChip();
  });
}
document.addEventListener("DOMContentLoaded", init);

/* ---------------- resizable panels -----------------------------------------
 * Four gutters: #gutC between the columns (left column width), #gutL / #gutR
 * between each column's two cards (top card height), and #gutLog above the
 * Log stream (height). A drag sets CSS
 * variables on <html> (defaults in index.html reproduce the original
 * 1fr/2fr and 1.2:1 / 1.4:1 layout) and saves fractions to localStorage;
 * the <head> script restores them before first paint. Double-click a gutter
 * to reset it. Row gutters are inert in Full mode and next to a collapsed
 * card (CSS pointer-events), and all gutters hide in the one-column layout. */
const SPLIT_KEY = "splashDashSplits";          // must match index.html head script
const SPLIT_MIN = 0.2, SPLIT_MAX = 0.8;          // keep every card usable
const SPLIT_VARS = {
  cols:  ["--split-cols-l", "--split-cols-r", "fr"],
  left:  ["--split-l-top", "--split-l-bot", ""],
  right: ["--split-r-top", "--split-r-bot", ""],
};
const LOG_SPLIT_VARS = {log: "--split-log", logLeft: "--split-log-left"};

function loadSplits() {
  try { return JSON.parse(localStorage.getItem(SPLIT_KEY) || "{}") || {}; }
  catch (e) { return {}; }
}

function applySplit(name, frac) {
  const st = document.documentElement.style;
  const logVar = LOG_SPLIT_VARS[name];
  if (logVar) {
    if (frac == null) st.removeProperty(logVar);
    else st.setProperty(logVar, (frac * 100).toFixed(2) + "%");
    return;
  }
  const [a, b, unit] = SPLIT_VARS[name];
  if (frac == null) { st.removeProperty(a); st.removeProperty(b); return; }
  st.setProperty(a, frac.toFixed(4) + unit);
  st.setProperty(b, (1 - frac).toFixed(4) + unit);
}

function saveSplit(name, frac) {
  const s = loadSplits();
  if (frac == null) delete s[name]; else s[name] = Math.round(frac * 10000) / 10000;
  try { localStorage.setItem(SPLIT_KEY, JSON.stringify(s)); } catch (e) { /* private mode */ }
}

function initSplitters() {
  document.querySelectorAll(".gutter[data-split]").forEach((g) => {
    const name = g.dataset.split;
    const vertical = name === "cols";
    const log = name === "log";
    const splitName = () => log && g.parentElement.id === "leftCol" ? "logLeft" : name;
    g.addEventListener("dblclick", () => {
      const key = splitName();
      applySplit(key, null);
      saveSplit(key, null);
    });
    g.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      // The two things being split: the columns of .main, or the two cards
      // of this gutter's column (its previous/next sibling panels).
      const key = splitName();
      const box = vertical || log ? g.parentElement.getBoundingClientRect() : null;
      const a = vertical || log ? null : g.previousElementSibling.getBoundingClientRect();
      const b = vertical ? null : g.nextElementSibling.getBoundingClientRect();
      ev.preventDefault();
      g.setPointerCapture(ev.pointerId);
      g.classList.add("drag");
      document.documentElement.classList.add("splitting", vertical ? "split-v" : "split-h");
      let frac = null;
      const move = (e) => {
        if (e.pointerId !== ev.pointerId) return;
        if (vertical) {
          const usable = box.width - g.offsetWidth;
          frac = (e.clientX - box.left - g.offsetWidth / 2) / usable;
        } else if (log) {
          frac = (b.height - (e.clientY - ev.clientY)) / box.height;
        } else {
          frac = (e.clientY - a.top - g.offsetHeight / 2) / (a.height + b.height);
        }
        frac = Math.min(SPLIT_MAX, Math.max(SPLIT_MIN, frac));
        applySplit(key, frac);
      };
      const up = (e) => {
        if (e.type !== "blur" && e.pointerId !== ev.pointerId) return;
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
        window.removeEventListener("pointercancel", up);
        window.removeEventListener("blur", up);
        g.classList.remove("drag");
        document.documentElement.classList.remove("splitting", "split-v", "split-h");
        if (frac != null) saveSplit(key, frac);
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
      window.addEventListener("pointercancel", up);
      window.addEventListener("blur", up);
    });
  });
}
document.addEventListener("DOMContentLoaded", initSplitters);
document.addEventListener("DOMContentLoaded", () => {
  const btn = $("logDockBtn");
  if (btn) btn.addEventListener("click", expandLogLeft);
});

/* ---------------- dashboard repo link + update indicator ------------------
 * GET /api/version: the backend's cached check of this checkout against its
 * git origin (read-only tag fetch at startup and every 6 h). Release-gated:
 * the badge fires only when a NEWER RELEASE (highest v* tag) exists than the
 * one installed, never on pushes to main. The GitHub glyph links to the
 * repo, or to the release page when an update is available; it turns amber
 * with a badge naming the release. "Install update" appears only when the
 * backend says the update is installable AND this page was opened on the
 * dashboard's own machine (the backend enforces both). */
const UPD_POLL_MS = 30 * 60 * 1000;

async function fetchVersion(refresh) {
  const r = await fetch("/api/version" + (refresh ? "?refresh=1" : ""), {cache: "no-store"});
  return r.json();
}

function renderVersion(v) {
  const a = $("repoLink"), badge = $("updBadge"), btn = $("updInstall");
  if (!a) return;
  const url = v.repo_url || a.href;
  const dash = $("hDashVersion");
  if (dash) {
    // Installed dashboard release (the v* tag HEAD is on; "dev-<sha>" when
    // HEAD has no release ancestor) — beside the engine/schema versions.
    dash.textContent = v.installed_version || "—";
    dash.title = v.installed_version
      ? "Installed splash-dashboard release (git tag " + v.installed_version + ")"
      : "Installed splash-dashboard version unknown";
  }
  const at = v.local_short ? ` @ ${v.local_short}${v.dirty ? " (local changes)" : ""}` : "";
  const proj = $("hProject");
  if (proj) {
    // Project name from the repo URL, so a fork or rename shows its own name.
    proj.textContent = (url.split("/").filter(Boolean).pop() || "splash-dashboard");
    proj.title = `dashboard ${proj.textContent}${at}` +
      (v.branch && v.default_branch && v.branch !== v.default_branch ? ` on branch ${v.branch}` : "");
  }
  a.classList.toggle("upd", v.state === "update");
  badge.hidden = true;
  btn.hidden = true;
  if (v.state === "update" && v.latest_release) {
    // The badge names the release and links to its page — never a commit
    // count against main (main may be untested WIP).
    a.href = v.release_url || url;
    badge.textContent = v.latest_release;
    badge.hidden = false;
    const how = v.can_install
      ? "Use Install update, or run:"
      : "To install" + ((v.not_installable || []).length ? ` (${v.not_installable.join("; ")})` : "") + ", run:";
    a.title = `splash-dashboard${at}: release ${v.latest_release} available ` +
      `(installed ${v.current_release || "no release"}). Click to view the release.\n` +
      `${how}\n${v.install_cmd}`;
    btn.hidden = !(v.can_install && v.local_request);
  } else {
    a.href = url;
    const note = {current: "up to date" + (v.latest_release ? ` (latest release ${v.latest_release})` : ""),
                  disabled: "update check off",
                  unknown: v.reason || "update status unknown"}[v.state] || "";
    a.title = `splash-dashboard on GitHub${at}${note ? " · " + note : ""}`;
  }
}

async function installUpdate() {
  const btn = $("updInstall");
  let v;
  try { v = await fetchVersion(true); } catch (e) { return; }
  if (!v.can_install || !v.latest_release) { renderVersion(v); return; }
  const from = v.current_release
    ? `${v.current_release} @ ${v.local_short}` : v.local_short;
  if (!window.confirm(`Install release ${v.latest_release} (replaces ${from}) ` +
                      `and restart the dashboard?`)) return;
  btn.disabled = true;
  btn.textContent = "Installing…";
  try {
    const r = await fetch("/api/update/install", {method: "POST", headers: {"X-Splash-Dash": "install"}});
    const res = await r.json();
    if (!res.ok) throw new Error(res.detail || "install failed");
    btn.textContent = "Restarting…";
    const target = res.installed_sha || res.installed;
    for (let i = 0; i < 30; i++) {        // wait for the restarted backend
      await new Promise((ok) => setTimeout(ok, 1000));
      try {
        const nv = await fetchVersion(false);
        if (nv.local_short === target) { location.reload(); return; }
      } catch (e) { /* backend still restarting */ }
    }
    btn.textContent = "Installed — reload";
    btn.disabled = false;
    btn.onclick = () => location.reload();
  } catch (e) {
    btn.textContent = "Install failed";
    btn.title = String(e.message || e);
    btn.disabled = false;
  }
}

function initVersion() {
  const btn = $("updInstall");
  if (btn) btn.addEventListener("click", installUpdate);
  const tick = () => fetchVersion(false).then(renderVersion).catch(() => {});
  tick();
  setTimeout(tick, 15000);                // the backend's first check lands ~5-10 s after start
  setInterval(tick, UPD_POLL_MS);
}
document.addEventListener("DOMContentLoaded", initVersion);
document.addEventListener("DOMContentLoaded", initSsdBarToggle);
document.addEventListener("DOMContentLoaded", initMemBarToggle);
document.addEventListener("DOMContentLoaded", initKvBarToggle);
