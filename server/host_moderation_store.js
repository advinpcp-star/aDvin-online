const fs = require("fs");
const path = require("path");
const { pool, loadHostModerationDb, saveHostModerationDb } = require("./db");

function normalizeKey(v) {
  return String(v || "").trim().toLowerCase();
}

function pruneEntry(entry, now = Date.now()) {
  const out = {
    owner: entry?.owner || "",
    mutes: {},
    bans: {},
    updatedAt: Number(entry?.updatedAt || 0),
  };
  let changed = false;
  for (const [k, exp] of Object.entries(entry?.mutes || {})) {
    const n = Number(exp || 0);
    if (n === 0 || n > now) {
      out.mutes[k] = n;
    } else {
      changed = true;
    }
  }
  for (const [k, exp] of Object.entries(entry?.bans || {})) {
    const n = Number(exp || 0);
    if (n > now) {
      out.bans[k] = n;
    } else {
      changed = true;
    }
  }
  return { entry: out, changed };
}

class HostModerationManager {
  constructor(filePath) {
    this.filePath = filePath;
    this.cache = {};
    this.loadFromDisk();
  }

  loadFromDisk() {
    try {
      if (this.filePath && fs.existsSync(this.filePath)) {
        const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
        if (raw && typeof raw === "object") this.cache = raw;
      }
    } catch (_) {
      this.cache = {};
    }
  }

  saveToDisk() {
    try {
      if (!this.filePath) return;
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = this.filePath + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(this.cache, null, 2), "utf8");
      fs.renameSync(tmp, this.filePath);
    } catch (_) {}
  }

  async hydrateFromDb() {
    if (!process.env.DATABASE_URL || !pool) return;
    try {
      const res = await pool.query(`SELECT owner_key, mutes_json, bans_json, updated_at FROM host_moderation`);
      for (const row of res.rows || []) {
        const key = normalizeKey(row.owner_key);
        if (!key) continue;
        const cur = this.cache[key] || { owner: key.replace(/^owner:/, ""), mutes: {}, bans: {}, updatedAt: 0 };
        const merged = {
          owner: cur.owner || key.replace(/^owner:/, ""),
          mutes: { ...(row.mutes_json || {}), ...(cur.mutes || {}) },
          bans: { ...(row.bans_json || {}), ...(cur.bans || {}) },
          updatedAt: Math.max(Number(row.updated_at || 0), Number(cur.updatedAt || 0)),
        };
        this.cache[key] = pruneEntry(merged).entry;
      }
      this.saveToDisk();
    } catch (_) {}
  }

  getEntry(ownerKey, create = false) {
    const key = normalizeKey(ownerKey);
    if (!key) return { owner: "", mutes: {}, bans: {}, updatedAt: 0 };
    if (!this.cache[key] && create) {
      this.cache[key] = { owner: key.replace(/^owner:/, ""), mutes: {}, bans: {}, updatedAt: Date.now() };
    }
    if (!this.cache[key]) return { owner: key.replace(/^owner:/, ""), mutes: {}, bans: {}, updatedAt: 0 };
    const { entry, changed } = pruneEntry(this.cache[key]);
    this.cache[key] = entry;
    if (changed) this.saveToDisk();
    return entry;
  }

  async setMute(ownerKey, targetName, durationMs) {
    const key = normalizeKey(ownerKey);
    const tKey = normalizeKey(targetName);
    if (!key || !tKey) return null;
    const entry = this.getEntry(key, true);
    const dur = Number(durationMs || 0);
    entry.mutes[tKey] = dur > 0 ? Date.now() + Math.min(2 * 24 * 60 * 60 * 1000, dur) : 0;
    entry.updatedAt = Date.now();
    this.cache[key] = entry;
    this.saveToDisk();
    if (process.env.DATABASE_URL && typeof saveHostModerationDb === "function") {
      await saveHostModerationDb(key, entry).catch(() => {});
    }
    return entry;
  }

  async clearMute(ownerKey, targetName) {
    const key = normalizeKey(ownerKey);
    const tKey = normalizeKey(targetName);
    if (!key || !tKey) return null;
    const entry = this.getEntry(key, false);
    delete entry.mutes[tKey];
    entry.updatedAt = Date.now();
    this.cache[key] = entry;
    this.saveToDisk();
    if (process.env.DATABASE_URL && typeof saveHostModerationDb === "function") {
      await saveHostModerationDb(key, entry).catch(() => {});
    }
    return entry;
  }

  async setBan(ownerKey, targetName, durationMs) {
    const key = normalizeKey(ownerKey);
    const tKey = normalizeKey(targetName);
    if (!key || !tKey) return null;
    const entry = this.getEntry(key, true);
    const maxMs = 2 * 24 * 60 * 60 * 1000;
    const dur = Math.max(60 * 1000, Math.min(maxMs, Number(durationMs || 900000)));
    entry.bans[tKey] = Date.now() + dur;
    entry.updatedAt = Date.now();
    this.cache[key] = entry;
    this.saveToDisk();
    if (process.env.DATABASE_URL && typeof saveHostModerationDb === "function") {
      await saveHostModerationDb(key, entry).catch(() => {});
    }
    return entry;
  }

  async clearBan(ownerKey, targetName) {
    const key = normalizeKey(ownerKey);
    const tKey = normalizeKey(targetName);
    if (!key || !tKey) return null;
    const entry = this.getEntry(key, false);
    delete entry.bans[tKey];
    entry.updatedAt = Date.now();
    this.cache[key] = entry;
    this.saveToDisk();
    if (process.env.DATABASE_URL && typeof saveHostModerationDb === "function") {
      await saveHostModerationDb(key, entry).catch(() => {});
    }
    return entry;
  }
}

module.exports = { HostModerationManager, normalizeKey, pruneEntry };
