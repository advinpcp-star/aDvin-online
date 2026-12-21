// Client-side diagnostics for lag triage (temporary, disabled with ?diag=0 or
// localStorage advin_diag = "0"). Logs to console as [HOKM-DIAG] and keeps a
// bounded ring buffer in localStorage under advin_diag_log_v1 so it can be
// dumped after a live test with HokmDiag.dump().
(function () {
  var STORE_KEY = "advin_diag_log_v1";
  var FLAG_KEY = "advin_diag";
  var MAX_ENTRIES = 500;
  var q = "";
  try {
    q = String(window.location.search || "");
  } catch (_) {}
  var enabled = true;
  try {
    if (/[?&]diag=0(?:&|$)/.test(q)) enabled = false;
    if (window.localStorage && window.localStorage.getItem(FLAG_KEY) === "0") enabled = false;
  } catch (_) {}

  var buffer = [];
  var saveTimer = null;

  function loadExisting() {
    try {
      var raw = window.localStorage && window.localStorage.getItem(STORE_KEY);
      if (!raw) return;
      var arr = JSON.parse(raw);
      if (Array.isArray(arr)) buffer = arr.slice(-MAX_ENTRIES);
    } catch (_) {}
  }

  function persist() {
    saveTimer = null;
    try {
      if (!window.localStorage) return;
      window.localStorage.setItem(STORE_KEY, JSON.stringify(buffer.slice(-MAX_ENTRIES)));
    } catch (_) {}
  }

  function schedulePersist() {
    if (saveTimer) return;
    saveTimer = window.setTimeout(persist, 1200);
  }

  function pageName() {
    try {
      var p = String(window.location.pathname || "");
      var i = p.lastIndexOf("/");
      return i >= 0 ? p.slice(i + 1) || "index.html" : p || "index.html";
    } catch (_) {
      return "";
    }
  }

  function round2(n) {
    return Math.round(Number(n || 0) * 100) / 100;
  }

  function log(kind, data) {
    if (!enabled) return;
    try {
      var entry = {
        ts: new Date().toISOString(),
        t: Date.now(),
        page: pageName(),
        kind: String(kind || "log"),
      };
      if (data && typeof data === "object") {
        for (var k in data) {
          if (!Object.prototype.hasOwnProperty.call(data, k)) continue;
          if (data[k] === undefined) continue;
          entry[k] = data[k];
        }
      } else if (data !== undefined) {
        entry.value = data;
      }
      buffer.push(entry);
      if (buffer.length > MAX_ENTRIES) buffer = buffer.slice(-MAX_ENTRIES);
      schedulePersist();
      try {
        console.log("[HOKM-DIAG] " + JSON.stringify(entry));
      } catch (_) {}
    } catch (_) {}
  }

  // Frame timing for a render/update: logs how long the work took and how
  // long until the browser actually painted two frames later.
  function measureFrame(label, meta, workMs) {
    if (!enabled) return;
    var t0 = (window.performance && performance.now) ? performance.now() : Date.now();
    var finish = function () {
      var t2 = (window.performance && performance.now) ? performance.now() : Date.now();
      var out = { workMs: round2(workMs), frameMs: round2(t2 - t0) };
      if (meta && typeof meta === "object") {
        for (var k in meta) if (Object.prototype.hasOwnProperty.call(meta, k)) out[k] = meta[k];
      }
      log(label || "render_frame", out);
    };
    if (typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(function () {
        window.requestAnimationFrame(finish);
      });
    } else {
      window.setTimeout(finish, 32);
    }
  }

  function now() {
    return (window.performance && performance.now) ? performance.now() : Date.now();
  }

  function dump() {
    try {
      var text = JSON.stringify(buffer.slice(-MAX_ENTRIES));
      console.log("[HOKM-DIAG] dump(" + buffer.length + "): " + text);
      return text;
    } catch (_) {
      return "[]";
    }
  }

  function clear() {
    buffer = [];
    try {
      if (window.localStorage) window.localStorage.removeItem(STORE_KEY);
    } catch (_) {}
  }

  loadExisting();

  window.HokmDiag = {
    enabled: enabled,
    log: log,
    measureFrame: measureFrame,
    now: now,
    round2: round2,
    dump: dump,
    clear: clear,
    entries: function () {
      return buffer.slice();
    },
  };
})();
