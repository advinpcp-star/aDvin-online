// Async, coalesced JSON persistence.
// Replaces blocking mkdirSync/writeFileSync/renameSync on hot paths: callers
// mutate their in-memory state and call schedule(data); the write is debounced,
// serialized off the hot path and coalesced so bursts produce one disk write.
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");

function createJsonStore(filePath, opts = {}) {
  const debounceMs = Math.max(0, Number(opts.debounceMs == null ? 100 : opts.debounceMs));
  const label = opts.label || path.basename(filePath);

  let pendingData = null;
  let hasPending = false;
  let timer = null;
  let chain = Promise.resolve();
  let writes = 0;
  let lastWriteMs = 0;
  let lastBytes = 0;
  let lastError = "";

  function tmpPath() {
    return `${filePath}.${process.pid}.tmp`;
  }

  async function writeNow(data) {
    const startedAt = Date.now();
    const json = JSON.stringify(data);
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    const tmp = tmpPath();
    await fsp.writeFile(tmp, json, "utf8");
    await fsp.rename(tmp, filePath);
    writes++;
    lastWriteMs = Date.now() - startedAt;
    lastBytes = Buffer.byteLength(json, "utf8");
    lastError = "";
  }

  function writeNowSync(data) {
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = tmpPath();
      fs.writeFileSync(tmp, JSON.stringify(data), "utf8");
      fs.renameSync(tmp, filePath);
      return true;
    } catch (_) {
      return false;
    }
  }

  function flush() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!hasPending) return chain;
    const data = pendingData;
    pendingData = null;
    hasPending = false;
    chain = chain
      .then(() => writeNow(data))
      .catch((err) => {
        lastError = String(err && err.message ? err.message : err);
        try {
          console.error(`[json_store] write failed (${label}):`, lastError);
        } catch (_) {}
      });
    return chain;
  }

  function schedule(data) {
    pendingData = data;
    hasPending = true;
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      flush();
    }, debounceMs);
    if (timer && typeof timer.unref === "function") timer.unref();
  }

  // Only for process shutdown: persist a pending snapshot synchronously.
  function flushSyncOnExit() {
    if (!hasPending) return;
    const data = pendingData;
    pendingData = null;
    hasPending = false;
    writeNowSync(data);
  }

  function stats() {
    return { label, debounceMs, writes, lastWriteMs, lastBytes, pending: hasPending, lastError };
  }

  return { filePath, schedule, flush, flushSyncOnExit, stats };
}

module.exports = { createJsonStore };
