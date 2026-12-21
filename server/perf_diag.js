// Temporary diagnostics for lag triage (event-loop monitoring, per-event
// timing, client RTT comparison). Disable with HOKM_DIAG=0.
// Every line is mirrored to the server console as `[PERF] {...}` and appended
// asynchronously (batched) to DATA_DIR/perf_diag.log.
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const { monitorEventLoopDelay } = require("perf_hooks");

function round1(n) {
  return Math.round(Number(n || 0) * 10) / 10;
}

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

function createPerfDiag(opts = {}) {
  const enabled = String(process.env.HOKM_DIAG == null ? "1" : process.env.HOKM_DIAG) !== "0";
  const dataDir = opts.dataDir || path.join(__dirname, "data");
  const logFile = path.join(dataDir, "perf_diag.log");
  const lagThresholdMs = Number(opts.lagThresholdMs || 50);
  const sampleMs = Number(opts.sampleMs || 1000);
  const mirrorToConsole = opts.mirrorToConsole !== false;
  const maxBuffer = 2000;

  let lastEvent = { event: "boot", roomId: "", hostCode: "", detail: "", at: Date.now() };
  let monitor = null;
  let sampleTimer = null;
  let logBuffer = [];
  let flushTimer = null;
  let startedAt = Date.now();
  let lagLogs = 0;

  function activeSummary() {
    try {
      return typeof opts.getActive === "function" ? opts.getActive() : null;
    } catch (_) {
      return null;
    }
  }

  function queueLine(line) {
    logBuffer.push(line);
    if (logBuffer.length > maxBuffer) logBuffer = logBuffer.slice(-Math.floor(maxBuffer / 2));
    if (flushTimer) return;
    flushTimer = setTimeout(flushLog, 1500);
    if (flushTimer && typeof flushTimer.unref === "function") flushTimer.unref();
  }

  async function flushLog() {
    flushTimer = null;
    if (!logBuffer.length) return;
    const chunk = logBuffer.join("");
    logBuffer = [];
    try {
      await fsp.mkdir(dataDir, { recursive: true });
      await fsp.appendFile(logFile, chunk, "utf8");
    } catch (_) {}
  }

  function log(kind, fields = {}) {
    if (!enabled) return;
    try {
      const entry = { ts: new Date().toISOString(), kind: String(kind || "log") };
      for (const [k, v] of Object.entries(fields || {})) {
        if (v === undefined) continue;
        entry[k] = typeof v === "number" && !Number.isFinite(v) ? String(v) : v;
      }
      const line = JSON.stringify(entry);
      queueLine(line + "\n");
      if (mirrorToConsole) console.log(`[PERF] ${line}`);
    } catch (_) {}
  }

  // Cheap: only remembers what the server was doing when lag is detected.
  function note(event, fields = {}) {
    lastEvent = {
      event: String(event || ""),
      roomId: String(fields.roomId || ""),
      hostCode: String(fields.hostCode || ""),
      detail: String(fields.detail || ""),
      at: Date.now(),
    };
  }

  function nowNs() {
    return process.hrtime.bigint();
  }

  function elapsedMs(t0Ns) {
    try {
      return round2(Number(process.hrtime.bigint() - t0Ns) / 1e6);
    } catch (_) {
      return 0;
    }
  }

  // Per-event timing log: startedAtNs from nowNs(); logs unless ms < minMs.
  function timing(event, startedAtNs, fields = {}, minMs = 0) {
    if (!enabled) return 0;
    const ms = elapsedMs(startedAtNs);
    if (ms < Number(minMs || 0)) return ms;
    const out = { ...(fields || {}) };
    const action = out.kind;
    delete out.kind;
    log("timing", { event: String(event || ""), ...(action ? { action } : {}), ms, ...out });
    return ms;
  }

  function startLagMonitor() {
    if (!enabled || monitor) return false;
    try {
      monitor = monitorEventLoopDelay({ resolution: 10 });
      monitor.enable();
    } catch (_) {
      monitor = null;
      return false;
    }
    startedAt = Date.now();
    log("diag_started", {
      lagThresholdMs,
      sampleMs,
      rssMB: round1(process.memoryUsage().rss / 1048576),
      node: process.version,
    });
    sampleTimer = setInterval(() => {
      try {
        const maxMs = monitor.max / 1e6;
        const p99Ms = monitor.percentile(99) / 1e6;
        const meanMs = monitor.mean / 1e6;
        monitor.reset();
        if (maxMs >= lagThresholdMs) {
          lagLogs++;
          const mem = process.memoryUsage();
          log("event_loop_lag", {
            lagMs: round1(maxMs),
            p99Ms: round1(p99Ms),
            meanMs: round1(meanMs),
            thresholdMs: lagThresholdMs,
            sampleMs,
            rssMB: round1(mem.rss / 1048576),
            heapUsedMB: round1(mem.heapUsed / 1048576),
            lastEvent: lastEvent.event,
            lastRoomId: lastEvent.roomId,
            lastHostCode: lastEvent.hostCode,
            lastDetail: lastEvent.detail,
            lastEventAgeMs: Date.now() - lastEvent.at,
            active: activeSummary(),
          });
        }
      } catch (_) {}
    }, sampleMs);
    if (sampleTimer && typeof sampleTimer.unref === "function") sampleTimer.unref();
    return true;
  }

  function stop() {
    if (sampleTimer) {
      clearInterval(sampleTimer);
      sampleTimer = null;
    }
    if (monitor) {
      try {
        monitor.disable();
      } catch (_) {}
      monitor = null;
    }
  }

  return {
    enabled,
    logFile,
    log,
    note,
    nowNs,
    elapsedMs,
    timing,
    startLagMonitor,
    stop,
    flushLog,
    stats: () => ({ enabled, lagLogs, lastEvent, startedAt, buffered: logBuffer.length }),
  };
}

module.exports = { createPerfDiag, round1, round2 };
