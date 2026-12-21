const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const WebSocket = require("ws");
const { pool, initDb, loadLobbySettings, saveLobbySettings , loadHostModerationDb, saveHostModerationDb} = require("./db");
const aiMatchEngine = require("./ai_match_engine");
const hokm2Core = require("./public/hokm2-core.js");

let createAdminGuard = null;
let createAdminRoutes = null;
try {
  ({ createAdminGuard } = require("./admin_guard.cjs"));
  ({ createAdminRoutes } = require("./admin_routes.cjs"));
} catch (err) {
  console.warn("Admin guard modules not loaded yet:", err.message);
}

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, "public");
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, "data");
const USERS_FILE = path.join(DATA_DIR, "users.json");


const APP_ERROR_LOG_FILE = path.join(DATA_DIR, "app_errors.log");
function appendAppErrorLog(source, errOrMsg, extra = {}) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const isErr = errOrMsg && typeof errOrMsg === "object";
    const entry = {
      ts: new Date().toISOString(),
      source: String(source || "server"),
      message: isErr ? String(errOrMsg.message || errOrMsg) : String(errOrMsg || ""),
      stack: isErr && errOrMsg.stack ? String(errOrMsg.stack).slice(0, 2000) : "",
      extra: extra || {},
    };
    fs.appendFileSync(APP_ERROR_LOG_FILE, JSON.stringify(entry) + "\n", "utf8");
  } catch (_) {}
}
process.on("uncaughtException", (err) => {
  appendAppErrorLog("uncaughtException", err);
  console.error("uncaughtException:", err);
});
process.on("unhandledRejection", (reason) => {
  appendAppErrorLog("unhandledRejection", reason);
  console.error("unhandledRejection:", reason);
});

const HOST_MOD_FILE = path.join(DATA_DIR, "host_moderation.json");
let hostModCache = null;

function loadHostModStore() {
  if (hostModCache && typeof hostModCache === "object") return hostModCache;
  try {
    if (fs.existsSync(HOST_MOD_FILE)) {
      const raw = JSON.parse(fs.readFileSync(HOST_MOD_FILE, "utf8"));
      hostModCache = raw && typeof raw === "object" ? raw : {};
      return hostModCache;
    }
  } catch (_) {}
  hostModCache = {};
  return hostModCache;
}


async function hydrateHostModerationFromDb() {
  if (!process.env.DATABASE_URL || typeof pool === "undefined") return;
  try {
    const res = await pool.query(`SELECT owner_key, mutes_json, bans_json, updated_at FROM host_moderation`);
    const store = loadHostModStore();
    for (const row of res.rows || []) {
      const key = String(row.owner_key || "").trim().toLowerCase();
      if (!key) continue;
      const existing = store[key] || { mutes: {}, bans: {}, updatedAt: 0 };
      const dbMutes = row.mutes_json && typeof row.mutes_json === "object" ? row.mutes_json : {};
      const dbBans = row.bans_json && typeof row.bans_json === "object" ? row.bans_json : {};
      store[key] = {
        owner: existing.owner || (key.startsWith("owner:") ? key.slice(6) : ""),
        mutes: { ...dbMutes, ...(existing.mutes || {}) },
        bans: { ...dbBans, ...(existing.bans || {}) },
        updatedAt: Math.max(Number(row.updated_at || 0), Number(existing.updatedAt || 0)),
      };
      pruneExpiredHostMod(store[key]);
    }
    writeJsonAtomic(HOST_MOD_FILE, store);
  } catch (err) {
    console.warn("[host_moderation] hydrate failed:", err?.message || err);
  }
}

function saveHostModStore() {
  try {
    const store = loadHostModStore();
    writeJsonAtomic(HOST_MOD_FILE, store);
    if (process.env.DATABASE_URL && typeof saveHostModerationDb === "function") {
      for (const [fullKey, entry] of Object.entries(store)) {
        saveHostModerationDb(fullKey, entry).catch(() => {});
      }
    }
  } catch (_) {}
}

function getHostModKey(roomId, hostOwnerOrCode) {
  const r = String(roomId || "default").trim().toLowerCase();
  const h = String(hostOwnerOrCode || "").trim().toLowerCase();
  return `${r}::${h}`;
}

function pruneExpiredHostMod(entry, now = Date.now()) {
  if (!entry || typeof entry !== "object") return { mutes: {}, bans: {} };
  entry.mutes = entry.mutes && typeof entry.mutes === "object" ? entry.mutes : {};
  entry.bans = entry.bans && typeof entry.bans === "object" ? entry.bans : {};
  let changed = false;
  for (const [k, exp] of Object.entries(entry.mutes)) {
    if (typeof exp === "number" && exp > 0 && exp <= now) {
      delete entry.mutes[k];
      changed = true;
    }
  }
  for (const [k, exp] of Object.entries(entry.bans)) {
    if (typeof exp === "number" && exp > 0 && exp <= now) {
      delete entry.bans[k];
      changed = true;
    }
  }
  return { changed, mutes: entry.mutes, bans: entry.bans };
}

function resolveHostOwnerKey(host) {
  const raw =
    host?.owner ||
    host?.creator ||
    host?.hostOwner ||
    host?.hostName ||
    "";
  return normalizeUserKey(raw);
}

function getHostModEntry(roomId, host, createIfMissing = false) {
  const store = loadHostModStore();
  const ownerKey = resolveHostOwnerKey(host);
  const codeKey = String(host?.code || "").trim().toLowerCase();
  const fullKey = ownerKey ? `owner:${ownerKey}` : `code:${codeKey}`;
  if (!store[fullKey] && createIfMissing) {
    store[fullKey] = { owner: ownerKey || "", mutes: {}, bans: {}, updatedAt: Date.now() };
  }
  const entry = store[fullKey];
  if (!entry) return { mutes: {}, bans: {} };
  const pruned = pruneExpiredHostMod(entry);
  if (pruned.changed) saveHostModStore();
  return entry;
}

function isUserMutedInHost(roomId, host, username) {
  const key = normalizeUserKey(username);
  if (!key) return false;
  const entry = getHostModEntry(roomId, host, false);
  const exp = entry.mutes?.[key];
  if (exp === undefined) return false;
  if (exp === 0) return true; // until end of match
  if (Number(exp) > Date.now()) return true;
  delete entry.mutes[key];
  saveHostModStore();
  return false;
}

function getUserHostBanExpiry(roomId, host, username) {
  const key = normalizeUserKey(username);
  if (!key) return 0;
  const entry = getHostModEntry(roomId, host, false);
  const exp = Number(entry.bans?.[key] || 0);
  if (!exp) return 0;
  if (exp > Date.now()) return exp;
  delete entry.bans[key];
  saveHostModStore();
  return 0;
}

const LADDER_ARCHIVE_FILE = path.join(DATA_DIR, "ladder_seasons.json");
const LOBBY_CONFIG_FILE = path.join(DATA_DIR, "lobby_config.json");
const MODERATION_FILE = path.join(DATA_DIR, "moderation.json");
const ADMIN_AUTH_FILE = path.join(__dirname, "admin_auth.json");
const ADMIN_HTML_FILE = path.join(__dirname, "admin.html");

const ADMIN_USERS = new Set(
  String(process.env.ADMIN_USERS || "advin,kamyar,admin")
    .split(",")
    .map((u) => u.trim().toLowerCase())
    .filter(Boolean)
);

const MAX_OBSERVERS = Number.MAX_SAFE_INTEGER;
const MAX_LEVEL = 50;
const ONLINE_TICK_MS = 60 * 1000;
const MAX_MATCH_HISTORY_PER_USER = 50;
const LADDER_GAMES = ["all", "hokm"];

const BOT_NAME_POOL = [
  "Ali Bot",
  "Nova Bot",
  "Rex Bot",
  "Zed Bot",
  "Kilo Bot",
  "Vex Bot",
  "بات آوا",
  "بات دارا",
  "بات سام",
  "بات رها",
  "بات نیما",
  "بات آرش",
];

const SUITS = ["diamond", "heart", "spade", "club"];
const RANKS = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14];
const NARS_RANK = { 2: 14, 3: 12, 4: 11, 5: 10, 6: 9, 7: 8, 8: 7, 9: 6, 10: 5, 11: 4, 12: 3, 13: 1, 14: 2 };
const TAK_NARS = { 14: 14, 2: 13, 3: 12, 4: 11, 5: 10, 6: 9, 7: 8, 8: 7, 9: 6, 10: 5, 11: 4, 12: 3, 13: 1 };

const PAGE_ROUTES = {
  "/": ["index.html", "index_2.html"],
  "/index": ["index.html", "index_2.html"],
  "/index.html": ["index.html", "index_2.html"],
  "/login": ["login.html", "login_2.html"],
  "/login.html": ["login.html", "login_2.html"],
  "/hokm": ["hokm.html", "hokm_2.html"],
  "/hokm.html": ["hokm.html", "hokm_2.html"],
  "/hokm_ai": ["hokm_ai.html", "hokm.html"],
  "/hokm_ai.html": ["hokm_ai.html", "hokm.html"],
  "/host": ["host.html", "host_2.html"],
  "/host.html": ["host.html", "host_2.html"],
  "/hokm2": ["hokm2.html"],
  "/hokm2.html": ["hokm2.html"],
  "/host2": ["host2.html"],
  "/host2.html": ["host2.html"],
  "/ladder": ["ladder.html", "ladder_2.html"],
  "/ladder.html": ["ladder.html", "ladder_2.html"],
};

function pickRandomBotNames(count = 3, excludeName = "") {
  const safeCount = Math.max(0, Math.min(3, Number(count) || 0));
  if (safeCount === 0) return [];
  const ex = String(excludeName || "").trim().toLowerCase();
  const pool = BOT_NAME_POOL.filter((n) => n.toLowerCase() !== ex);
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, safeCount);
}

function defaultBotSeatsForCount(botCount) {
  const n = Math.max(0, Math.min(3, Number(botCount) || 0));
  if (n === 3) return [1, 2, 3];
  if (n === 2) return [1, 3];
  if (n === 1) return [1];
  return [];
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
};

const DEFAULT_REGION_TREE = [
  {
    id: "Asia",
    label: "Asia (آسیا)",
    open: true,
    children: [
      {
        id: "Middle East",
        label: "Middle East (خاورمیانه)",
        open: true,
        countries: [
          { id: "Iran", label: "Iran (ایران)" },
          { id: "UAE", label: "UAE (امارات)" },
        ],
      },
      {
        id: "East Asia",
        label: "East Asia (شرق آسیا)",
        open: false,
        countries: [{ id: "Japan", label: "Japan (ژاپن)" }],
      },
    ],
  },
  {
    id: "Europe",
    label: "Europe (اروپا)",
    open: true,
    children: [
      {
        id: "Central & West",
        label: "Central & West",
        open: true,
        countries: [
          { id: "Germany", label: "Germany (آلمان)" },
          { id: "France", label: "France (فرانسه)" },
          { id: "UK", label: "UK (بریتانیا)" },
        ],
      },
    ],
  },
  {
    id: "Americas",
    label: "Americas (آمریکا)",
    open: false,
    children: [
      {
        id: "North America",
        label: "North America",
        open: false,
        countries: [
          { id: "USA", label: "USA" },
          { id: "Canada", label: "Canada" },
        ],
      },
    ],
  },
];

const DEFAULT_ROOMS = [
  { id: "Iran Room 01", name: "Iran Room 01", continent: "Asia", subregion: "Middle East", country: "Iran", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Iran Room 02", name: "Iran Room 02", continent: "Asia", subregion: "Middle East", country: "Iran", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Tehran VIP 01", name: "Tehran VIP 01", continent: "Asia", subregion: "Middle East", country: "Iran", maxPlayers: 12, minLevel: 2, isAiRoom: false },
  { id: "Iran AI 01", name: "Iran AI 01", continent: "Asia", subregion: "Middle East", country: "Iran", maxPlayers: 48, minLevel: 1, isAiRoom: true },

  { id: "Dubai Hokm 01", name: "Dubai Hokm 01", continent: "Asia", subregion: "Middle East", country: "UAE", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "UAE AI 01", name: "UAE AI 01", continent: "Asia", subregion: "Middle East", country: "UAE", maxPlayers: 48, minLevel: 1, isAiRoom: true },

  { id: "Tokyo Room 01", name: "Tokyo Room 01", continent: "Asia", subregion: "East Asia", country: "Japan", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Japan AI 01", name: "Japan AI 01", continent: "Asia", subregion: "East Asia", country: "Japan", maxPlayers: 48, minLevel: 1, isAiRoom: true },

  { id: "Germany Room 01", name: "Germany Room 01", continent: "Europe", subregion: "Central & West", country: "Germany", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Berlin VIP 01", name: "Berlin VIP 01", continent: "Europe", subregion: "Central & West", country: "Germany", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Germany AI 01", name: "Germany AI 01", continent: "Europe", subregion: "Central & West", country: "Germany", maxPlayers: 48, minLevel: 1, isAiRoom: true },

  { id: "France Room 01", name: "France Room 01", continent: "Europe", subregion: "Central & West", country: "France", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "France AI 01", name: "France AI 01", continent: "Europe", subregion: "Central & West", country: "France", maxPlayers: 48, minLevel: 1, isAiRoom: true },

  { id: "London Room 01", name: "London Room 01", continent: "Europe", subregion: "Central & West", country: "UK", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "UK AI 01", name: "UK AI 01", continent: "Europe", subregion: "Central & West", country: "UK", maxPlayers: 48, minLevel: 1, isAiRoom: true },

  { id: "USA Room 01", name: "USA Room 01", continent: "Americas", subregion: "North America", country: "USA", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "USA AI 01", name: "USA AI 01", continent: "Americas", subregion: "North America", country: "USA", maxPlayers: 48, minLevel: 1, isAiRoom: true },

  { id: "Canada Room 01", name: "Canada Room 01", continent: "Americas", subregion: "North America", country: "Canada", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Canada AI 01", name: "Canada AI 01", continent: "Americas", subregion: "North America", country: "Canada", maxPlayers: 48, minLevel: 1, isAiRoom: true },
];

const rooms = new Map();
const sessions = new Map();
const hostCleanupTimers = new Map();
const onlineTracker = new Map();
let regionTree = JSON.parse(JSON.stringify(DEFAULT_REGION_TREE));
let bannedUsers = {};
let mutedUsers = {};
let dbReady = false;
let usersWriteQueue = Promise.resolve();
let wss = null;

function withUsersLock(fn) {
  const next = usersWriteQueue.then(() => fn());
  usersWriteQueue = next.catch(() => {});
  return next;
}

function clampRoomCapacity(val, fallback = 12) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(48, Math.max(4, Math.round(n)));
}

function clampRoomLevel(val, fallback = 1) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_LEVEL, Math.max(1, Math.round(n)));
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function hashRoomPassword(password) {
  const p = String(password || "");
  if (!p) return "";
  const salt = crypto.randomBytes(8).toString("hex");
  const derived = crypto.scryptSync(p, salt, 32).toString("hex");
  return `${salt}:${derived}`;
}

function verifyRoomPassword(password, storedHash) {
  if (!storedHash) return true;
  const p = String(password || "");
  if (!p || !storedHash.includes(":")) return false;
  const [salt, expectedHex] = storedHash.split(":");
  const actualBuf = crypto.scryptSync(p, salt, 32);
  const expectedBuf = Buffer.from(expectedHex, "hex");
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function buildLobbyConfigPayload() {
  const serializedRooms = [];
  for (const room of rooms.values()) {
    serializedRooms.push({
      id: room.id,
      name: room.name,
      continent: room.continent,
      subregion: room.subregion,
      country: room.country,
      maxPlayers: room.maxPlayers,
      minLevel: clampRoomLevel(room.minLevel, 1),
      isAiRoom: Boolean(room.isAiRoom),
      passwordHash: room.passwordHash || "",
    });
  }
  return {
    regionTree,
    rooms: serializedRooms,
  };
}

function applyLobbyConfigPayload(cfg) {
  if (cfg && Array.isArray(cfg.regionTree) && cfg.regionTree.length) {
    regionTree = cfg.regionTree;
  } else {
    regionTree = JSON.parse(JSON.stringify(DEFAULT_REGION_TREE));
  }

  rooms.clear();
  if (cfg && Array.isArray(cfg.rooms) && cfg.rooms.length) {
    for (const r of cfg.rooms) {
      if (!r || !r.id) continue;
      rooms.set(String(r.id), {
        id: String(r.id),
        name: String(r.name || r.id),
        continent: String(r.continent || "Asia"),
        subregion: String(r.subregion || "Middle East"),
        country: String(r.country || "Iran"),
        maxPlayers: clampRoomCapacity(r.maxPlayers, 12),
        minLevel: clampRoomLevel(r.minLevel, 1),
        isAiRoom: Boolean(r.isAiRoom),
        passwordHash: String(r.passwordHash || ""),
        members: new Map(),
        hosts: new Map(),
        aiHosts: new Map(),
      });
    }
    return true;
  }

  for (const c of DEFAULT_ROOMS) {
    rooms.set(c.id, {
      ...c,
      passwordHash: "",
      members: new Map(),
      hosts: new Map(),
    });
  }
  return false;
}

function saveLobbyConfig() {
  const payload = buildLobbyConfigPayload();
  writeJsonAtomic(LOBBY_CONFIG_FILE, payload);
  if (dbReady && process.env.DATABASE_URL) {
    saveLobbySettings("default", payload).catch((err) => {
      console.error("Postgres saveLobbySettings failed:", err.message);
    });
  }
}

function loadLobbyConfig() {
  const cfg = readJsonSafe(LOBBY_CONFIG_FILE, null);
  const hadRooms = applyLobbyConfigPayload(cfg);
  if (!hadRooms) {
    writeJsonAtomic(LOBBY_CONFIG_FILE, buildLobbyConfigPayload());
  }
}

async function syncLobbyConfigFromDb() {
  if (!dbReady || !process.env.DATABASE_URL) return;
  try {
    const dbCfg = await loadLobbySettings("default");
    if (dbCfg && Array.isArray(dbCfg.rooms) && dbCfg.rooms.length) {
      applyLobbyConfigPayload(dbCfg);
      writeJsonAtomic(LOBBY_CONFIG_FILE, buildLobbyConfigPayload());
      broadcastLobbyConfig();
      broadcastLobbyRooms();
    } else {
      await saveLobbySettings("default", buildLobbyConfigPayload());
    }
  } catch (err) {
    console.error("Postgres loadLobbySettings failed:", err.message);
  }
}

let roomKicks = {};
let roomMutes = {};
let allRoomsBannedUsers = {};

function saveModerationState() {
  writeJsonAtomic(MODERATION_FILE, { bannedUsers, mutedUsers, roomKicks, roomMutes, allRoomsBannedUsers });
}

function loadModerationState() {
  const data = readJsonSafe(MODERATION_FILE, null);
  bannedUsers = data && typeof data.bannedUsers === "object" && data.bannedUsers ? data.bannedUsers : {};
  mutedUsers = data && typeof data.mutedUsers === "object" && data.mutedUsers ? data.mutedUsers : {};
  roomKicks = data && typeof data.roomKicks === "object" && data.roomKicks ? data.roomKicks : {};
  roomMutes = data && typeof data.roomMutes === "object" && data.roomMutes ? data.roomMutes : {};
  allRoomsBannedUsers = data && typeof data.allRoomsBannedUsers === "object" && data.allRoomsBannedUsers ? data.allRoomsBannedUsers : {};
}

function formatRemainingFa(expiresAt) {
  const exp = Number(expiresAt || 0);
  if (!exp) return " (دائم)";
  const remSec = Math.max(1, Math.ceil((exp - Date.now()) / 1000));
  const hours = Math.floor(remSec / 3600);
  const mins = Math.floor((remSec % 3600) / 60);
  const secs = remSec % 60;
  const parts = [];
  if (hours > 0) parts.push(`${hours} ساعت`);
  if (mins > 0) parts.push(`${mins} دقیقه`);
  if (hours === 0 && secs > 0) parts.push(`${secs} ثانیه`);
  return ` — ${parts.join(" و ")} از زمانش باقی مانده است`;
}

function getActiveRoomKick(roomId, username) {
  const key = normalizeUserKey(username);
  const bucket = roomKicks?.[roomId];
  if (!key || !bucket || !bucket[key]) return null;
  const rec = bucket[key];
  if (rec.expiresAt && Date.now() >= Number(rec.expiresAt)) {
    delete bucket[key];
    saveModerationState();
    return null;
  }
  return rec;
}

function getActiveRoomMute(roomId, username) {
  const key = normalizeUserKey(username);
  const bucket = roomMutes?.[roomId];
  if (!key || !bucket || !bucket[key]) return null;
  const rec = bucket[key];
  if (rec.expiresAt && Date.now() >= Number(rec.expiresAt)) {
    delete bucket[key];
    saveModerationState();
    return null;
  }
  return rec;
}

function kickUserFromRoom(roomId, targetUsername, reason = "توسط مدیر از این روم اخراج شدید.", cooldownSec = 300) {
  const room = rooms.get(roomId);
  const key = normalizeUserKey(targetUsername);
  if (!room || !key) return { ok: false, error: "روم یا کاربر نامعتبر است.", kickedMembers: 0 };

  const sec = Math.max(0, Number(cooldownSec) || 0);
  const expiresAt = sec > 0 ? Date.now() + sec * 1000 : 0;
  roomKicks[roomId] = roomKicks[roomId] || {};
  roomKicks[roomId][key] = {
    username: targetUsername,
    reason: String(reason || "اخراج مدت‌دار از روم توسط مدیر"),
    expiresAt,
    createdAt: Date.now(),
  };
  saveModerationState();

  let kickedMembers = 0;
  const targetSockets = new Set();
  for (const [clientWs, info] of Array.from(room.members.entries())) {
    if (normalizeUserKey(info.name) === key || normalizeUserKey(clientWs.meta?.username) === key) {
      targetSockets.add(clientWs);
    }
  }
  if (wss && wss.clients) {
    for (const clientWs of wss.clients) {
      if (
        clientWs?.meta?.roomId === room.id &&
        normalizeUserKey(clientWs.meta?.username) === key
      ) {
        targetSockets.add(clientWs);
      }
    }
  }
  for (const clientWs of targetSockets) {
    removeFromHost(room, clientWs);
    room.members.delete(clientWs);
    if (clientWs.meta) clientWs.meta.roomId = null;
    send(clientWs, {
      type: "KICKED_FROM_ROOM",
      roomId: room.id,
      roomName: room.name || room.id,
      expiresAt,
      reason: roomKicks[roomId][key].reason,
    });
    send(clientWs, { type: "LEFT_ROOM", roomId: room.id, forced: true });
    send(clientWs, { type: "LOBBY_ROOMS", rooms: getLobbyRoomsSummary() });
    kickedMembers++;
  }

  broadcastRoomState(room);
  broadcastLobbyRooms();
  return { ok: true, roomId, kickedMembers, expiresAt };
}

function muteUserInRoom(roomId, targetUsername, reason = "توسط مدیر در این روم میوت شدید.", durationSec = 900) {
  const room = rooms.get(roomId);
  const key = normalizeUserKey(targetUsername);
  if (!room || !key) return { ok: false, error: "روم یا کاربر نامعتبر است." };

  const sec = Math.max(0, Number(durationSec) || 0);
  const expiresAt = sec > 0 ? Date.now() + sec * 1000 : 0;
  roomMutes[roomId] = roomMutes[roomId] || {};
  const rec = {
    username: targetUsername,
    reason: String(reason || "میوت مدت‌دار در روم توسط مدیر"),
    expiresAt,
    createdAt: Date.now(),
  };
  roomMutes[roomId][key] = rec;
  saveModerationState();

  if (wss && wss.clients) {
    for (const clientWs of wss.clients) {
      const mInfo = room.members.get(clientWs);
      const uKey = normalizeUserKey(mInfo?.name || clientWs.meta?.username);
      if (uKey === key) {
        send(clientWs, {
          type: "ROOM_MUTED",
          roomId: room.id,
          roomName: room.name || room.id,
          expiresAt,
          durationSec: sec,
          reason: rec.reason,
        });
      }
    }
  }
  return { ok: true, roomId, muted: true, expiresAt, durationSec: sec };
}

function unmuteUserInRoom(roomId, targetUsername) {
  const key = normalizeUserKey(targetUsername);
  if (!roomId || !key) return { ok: false, error: "روم یا کاربر نامعتبر است." };
  if (roomMutes[roomId]?.[key]) {
    delete roomMutes[roomId][key];
    saveModerationState();
  }
  return { ok: true, roomId, muted: false };
}

function getActiveMute(username) {
  const key = normalizeUserKey(username);
  if (!key) return null;
  const rec = mutedUsers[key];
  if (!rec) return null;
  const now = Date.now();
  if (rec.expiresAt && now >= Number(rec.expiresAt)) {
    delete mutedUsers[key];
    saveModerationState();
    return null;
  }
  return rec;
}

function muteUserByUsername(targetUsername, reason = "توسط مدیر در چت روم میوت شدید.", durationSec = 0) {
  const key = normalizeUserKey(targetUsername);
  if (!key) return { ok: false };
  const expiresAt = durationSec > 0 ? Date.now() + durationSec * 1000 : 0;
  mutedUsers[key] = {
    username: targetUsername,
    reason: String(reason || "میوت شده توسط مدیر"),
    expiresAt,
    createdAt: Date.now(),
  };
  saveModerationState();
  return { ok: true, muted: true, expiresAt };
}

function unmuteUserByUsername(targetUsername) {
  const key = normalizeUserKey(targetUsername);
  if (!key) return { ok: false };
  if (mutedUsers[key]) {
    delete mutedUsers[key];
    saveModerationState();
  }
  return { ok: true, muted: false };
}

function getActiveBan(username) {
  const key = normalizeUserKey(username);
  if (!key) return null;
  const rec = bannedUsers[key];
  if (!rec) return null;
  const now = Date.now();
  if (rec.expiresAt && now >= Number(rec.expiresAt)) {
    delete bannedUsers[key];
    saveModerationState();
    return null;
  }
  return rec;
}

function getActiveAllRoomsBan(username) {
  const key = normalizeUserKey(username);
  if (!key) return null;
  const rec = allRoomsBannedUsers[key];
  if (!rec) return null;
  const now = Date.now();
  if (rec.expiresAt && now >= Number(rec.expiresAt)) {
    delete allRoomsBannedUsers[key];
    saveModerationState();
    return null;
  }
  return rec;
}

function formatBanMessageFa(ban) {
  if (!ban) return "شما توسط مدیر اخراج شدید.";
  const base = String(ban.reason || "توسط مدیر اخراج شدید.").trim();
  const exp = Number(ban.expiresAt || 0);
  if (!exp) {
    return `${base} (اخراج همیشگی / دائمی)`;
  }
  return `${base}${formatRemainingFa(exp)}`;
}

function kickUserByUsername(targetUsername, reason = "توسط مدیر از روم/سرور اخراج شدید.", banDurationSec = 0) {
  const key = normalizeUserKey(targetUsername);
  if (!key) return { ok: false, kickedConnections: 0 };

  const sec = Number(banDurationSec ?? 0);
  const expiresAt = sec > 0 ? Date.now() + sec * 1000 : 0;
  const defaultReason = sec > 0 ? "توسط مدیر اخراج شدید." : "توسط مدیر به صورت همیشگی اخراج شدید.";
  bannedUsers[key] = {
    username: targetUsername,
    reason: String(reason || defaultReason),
    expiresAt,
    createdAt: Date.now(),
  };
  saveModerationState();

  const kickMsg = formatBanMessageFa(bannedUsers[key]);
  let kickedConnections = 0;
  if (wss && wss.clients) {
    for (const client of wss.clients) {
      if (normalizeUserKey(client.meta?.username) === key) {
        send(client, {
          type: "ERROR",
          message: kickMsg,
        });
        removeFromCurrentRoom(client);
        try {
          client.close(4003, "Kicked by admin");
        } catch {}
        kickedConnections++;
      }
    }
  }
  return { ok: true, kickedConnections };
}

function getXpNeededForLevel(level) {
  const lvl = clampRoomLevel(level, 1);
  if (lvl >= MAX_LEVEL) return 0;
  if (lvl === 1) return 200;
  if (lvl === 2) return 500;
  return Math.max(500, Math.round((500 * Math.pow(1.16, lvl - 2)) / 25) * 25);
}

function computeXpPct(level, xp) {
  const lvl = clampRoomLevel(level, 1);
  if (lvl >= MAX_LEVEL) return 100;
  const needed = getXpNeededForLevel(lvl);
  if (!needed) return 0;
  const safeXp = Math.max(0, Number(xp) || 0);
  return Math.max(0, Math.min(100, Math.floor((safeXp / needed) * 100)));
}

function applyXpGain(level, xp, deltaXp) {
  let lvl = clampRoomLevel(level, 1);
  let curXp = Math.max(0, Number(xp) || 0) + Math.max(0, Number(deltaXp) || 0);

  while (lvl < MAX_LEVEL) {
    const needed = getXpNeededForLevel(lvl);
    if (curXp >= needed) {
      curXp -= needed;
      lvl++;
    } else {
      break;
    }
  }

  if (lvl >= MAX_LEVEL) {
    lvl = MAX_LEVEL;
    curXp = 0;
  }

  return {
    level: lvl,
    xp: curXp,
    nextLevelXp: getXpNeededForLevel(lvl),
    xpPct: computeXpPct(lvl, curXp),
  };
}

function initDefaultRooms() {
  loadLobbyConfig();
  loadModerationState();
}

initDefaultRooms();

function parseCreatedAtMs(val) {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  const parsed = Date.parse(String(val || ""));
  return Number.isFinite(parsed) ? parsed : 0;
}

function normalizeLadderGame(game) {
  const g = String(game || "hokm").trim().toLowerCase();
  if (g === "all" || g === "global") return "all";
  if (g === "hokm") return "hokm";
  return "hokm";
}

function normalizeLadderSort(sort) {
  const s = String(sort || "ladder").trim().toLowerCase();
  if (["ladder", "level", "xp", "online"].includes(s)) return s;
  return "ladder";
}

function ensureUserGameLadders(user) {
  if (!user || typeof user !== "object") {
    return { hokm: { points: 1000, wins: 0, losses: 0, season: 1 } };
  }
  const basePoints = Number.isFinite(Number(user.ladderPoints)) ? Number(user.ladderPoints) : 1000;
  const baseWins = Math.max(0, Number(user.wins) || 0);
  const baseLosses = Math.max(0, Number(user.losses) || 0);
  if (!user.gameLadders || typeof user.gameLadders !== "object") {
    user.gameLadders = {};
  }
  if (!user.gameLadders.hokm) {
    user.gameLadders.hokm = {
      points: basePoints,
      wins: baseWins,
      losses: baseLosses,
      season: 1,
    };
  } else {
    user.gameLadders.hokm.points = Number.isFinite(Number(user.gameLadders.hokm.points))
      ? Number(user.gameLadders.hokm.points)
      : basePoints;
    user.gameLadders.hokm.wins = Math.max(0, Number(user.gameLadders.hokm.wins) || 0);
    user.gameLadders.hokm.losses = Math.max(0, Number(user.gameLadders.hokm.losses) || 0);
    user.gameLadders.hokm.season = Math.max(1, Number(user.gameLadders.hokm.season) || 1);
  }
  return user.gameLadders;
}

function computeUserScores(user, game = "hokm") {
  const g = normalizeLadderGame(game);
  const ladders = ensureUserGameLadders(user);
  const level = clampRoomLevel(user?.level, 1);
  const xp = Math.max(0, Number(user?.xp) || 0);
  const onlineMinutes = Math.max(0, Number(user?.onlinePoints) || 0);
  const onlineSeconds = onlineMinutes * 60;

  let ladderPoints = 1000;
  let wins = 0;
  let losses = 0;
  let season = 1;

  if (g === "all") {
    const entries = Object.values(ladders);
    if (entries.length) {
      ladderPoints = Math.round(
        entries.reduce((acc, e) => acc + (Number.isFinite(Number(e.points)) ? Number(e.points) : 1000), 0) /
          entries.length
      );
      wins = entries.reduce((acc, e) => acc + (Number(e.wins) || 0), 0);
      losses = entries.reduce((acc, e) => acc + (Number(e.losses) || 0), 0);
      season = Math.max(...entries.map((e) => Number(e.season) || 1));
    }
  } else {
    const entry = ladders[g] || ladders.hokm;
    ladderPoints = Number.isFinite(Number(entry.points)) ? Number(entry.points) : 1000;
    wins = Number(entry.wins) || 0;
    losses = Number(entry.losses) || 0;
    season = Number(entry.season) || 1;
  }

  return {
    game: g,
    season,
    ladderPoints,
    ladder_points: ladderPoints,
    level,
    xp,
    wins,
    losses,
    onlineMinutes,
    onlineSeconds,
    online_points: onlineMinutes,
    online_seconds: onlineSeconds,
    scores: {
      ladder: ladderPoints,
      level: level * 100,
      xp,
      online: onlineMinutes,
    },
  };
}

function appendLadderArchive(record) {
  let list = readJsonSafe(LADDER_ARCHIVE_FILE, []);
  if (!Array.isArray(list)) list = [];
  list.unshift(record);
  writeJsonAtomic(LADDER_ARCHIVE_FILE, list.slice(0, 100));
}

async function adminResetGameLadder({ actorUsername, game = "hokm", resetPointsTo = 1000, archiveSeason = true }) {
  if (!isAdminUser(actorUsername)) {
    throw new Error("FORBIDDEN_ADMIN_ONLY");
  }
  const targetGame = normalizeLadderGame(game);
  if (targetGame === "all") {
    throw new Error("SPECIFIC_GAME_REQUIRED");
  }

  return withUsersLock(async () => {
    const store = loadUsersStore();
    const snapshot = [];
    let affected = 0;

    for (const user of Object.values(store.users || {})) {
      if (!user) continue;
      const ladders = ensureUserGameLadders(user);
      const prev = ladders[targetGame] || { points: 1000, wins: 0, losses: 0, season: 1 };
      snapshot.push({
        username: user.username,
        uid: user.uid ?? null,
        points: prev.points,
        wins: prev.wins,
        losses: prev.losses,
        season: prev.season,
      });
      const nextSeason = (Number(prev.season) || 1) + 1;
      ladders[targetGame] = {
        points: Number(resetPointsTo) || 1000,
        wins: 0,
        losses: 0,
        season: nextSeason,
      };
      if (targetGame === "hokm") {
        user.ladderPoints = ladders[targetGame].points;
        user.wins = 0;
        user.losses = 0;
      }
      affected++;
      upsertPlayerToPostgres({
        username: user.username,
        uid: user.uid ?? null,
        level: clampRoomLevel(user.level, 1),
        xp: Math.max(0, Number(user.xp) || 0),
        ladderPoints: ladders[targetGame].points,
        wins: 0,
        losses: 0,
      }).catch(() => {});
    }

    saveUsersStore(store);

    if (archiveSeason) {
      appendLadderArchive({
        archivedAt: new Date().toISOString(),
        actor: actorUsername,
        game: targetGame,
        resetPointsTo: Number(resetPointsTo) || 1000,
        playersCount: snapshot.length,
        snapshot,
      });
    }

    return { ok: true, game: targetGame, affected };
  });
}

function normalizeUsersStore(parsed) {
  const users = parsed && typeof parsed.users === "object" && parsed.users ? parsed.users : {};
  let nextUid =
    parsed && Number.isInteger(parsed.nextUid) && parsed.nextUid >= 1 ? parsed.nextUid : 1;

  let maxUid = 0;
  for (const u of Object.values(users)) {
    if (u && Number.isInteger(u.uid) && u.uid > maxUid) {
      maxUid = u.uid;
    }
  }

  const missingUidEntries = Object.entries(users)
    .filter(([, u]) => u && (!Number.isInteger(u.uid) || u.uid < 1))
    .sort((a, b) => parseCreatedAtMs(a[1]?.createdAt) - parseCreatedAtMs(b[1]?.createdAt));

  let cursor = Math.max(nextUid, maxUid + 1, 1);
  for (const [, u] of missingUidEntries) {
    u.uid = cursor++;
    if (u.uid > maxUid) maxUid = u.uid;
  }

  for (const u of Object.values(users)) {
    if (!u) continue;
    u.onlinePoints = Math.max(0, Number(u.onlinePoints) || 0);
    u.ladderPoints = Number.isFinite(Number(u.ladderPoints)) ? Number(u.ladderPoints) : 1000;
    u.wins = Math.max(0, Number(u.wins) || 0);
    u.losses = Math.max(0, Number(u.losses) || 0);
    ensureUserGameLadders(u);
    if (!Array.isArray(u.matchHistory)) u.matchHistory = [];
  }

  nextUid = Math.max(nextUid, maxUid + 1, 1);
  return { nextUid, users };
}

function ensureUsersStore() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(USERS_FILE)) {
    const initial = { nextUid: 1, users: {} };
    writeJsonAtomic(USERS_FILE, initial);
    return initial;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(USERS_FILE, "utf8"));
    const normalized = normalizeUsersStore(raw);
    const hadMissing =
      !raw ||
      !Number.isInteger(raw.nextUid) ||
      raw.nextUid < normalized.nextUid ||
      Object.values(raw.users || {}).some(
        (u) =>
          !u ||
          !Number.isInteger(u.uid) ||
          u.uid < 1 ||
          typeof u.onlinePoints !== "number" ||
          typeof u.ladderPoints !== "number"
      );
    if (hadMissing) {
      saveUsersStore(normalized);
    }
    return normalized;
  } catch {
    return { nextUid: 1, users: {} };
  }
}

function loadUsersStore() {
  return ensureUsersStore();
}

function saveUsersStore(store) {
  const normalized = normalizeUsersStore(store);
  writeJsonAtomic(USERS_FILE, normalized);
}

function normalizeUserKey(username) {
  return String(username || "").trim().toLowerCase();
}

function isAdminUser(username) {
  return ADMIN_USERS.has(normalizeUserKey(username));
}

function buildUserProfile(user) {
  const level = clampRoomLevel(user?.level, 1);
  const xp = Math.max(0, Number(user?.xp) || 0);
  const nextLevelXp = getXpNeededForLevel(level);
  const xpPct = computeXpPct(level, xp);
  const onlinePoints = Math.max(0, Number(user?.onlinePoints) || 0);
  const ladderPoints = Number.isFinite(Number(user?.ladderPoints)) ? Number(user.ladderPoints) : 1000;
  return { level, xp, nextLevelXp, xpPct, onlinePoints, ladderPoints };
}

function getMatchResultLadderDelta(targetScore, won) {
  const t = Number(targetScore) || 7;
  if (t === 3) return won ? 5 : -4;
  if (t === 5) return won ? 10 : -9;
  return won ? 15 : -14;
}

function computeTricksRankPointsMap(match) {
  const isHokm2 = Boolean(match && match.game === "hokm2");
  const RANK_REWARDS = isHokm2 ? [4, 3] : [4, 3, 2, 1];
  const totalTricksP = Array.isArray(match.totalTricksP) ? match.totalTricksP : [0, 0, 0, 0];
  const seatList = isHokm2 ? [0, 1] : [0, 1, 2, 3];

  const entries = seatList.map((seat) => ({
    seat,
    tricks: Number(totalTricksP[seat] || 0),
  }));

  entries.sort((a, b) => {
    if (b.tricks !== a.tricks) return b.tricks - a.tricks;
    return a.seat - b.seat;
  });

  const pointsBySeat = isHokm2 ? [0, 0] : [0, 0, 0, 0];
  let i = 0;
  while (i < entries.length) {
    let j = i + 1;
    while (j < entries.length && entries[j].tricks === entries[i].tricks) {
      j++;
    }
    let sum = 0;
    for (let k = i; k < j; k++) {
      sum += RANK_REWARDS[Math.min(k, RANK_REWARDS.length - 1)];
    }
    const avg = sum / (j - i);
    for (let k = i; k < j; k++) {
      pointsBySeat[entries[k].seat] = avg;
    }
    i = j;
  }

  return pointsBySeat;
}

async function upsertPlayerToPostgres(entry) {
  if (!dbReady || !process.env.DATABASE_URL) return;
  try {
    await pool.query(
      `
      INSERT INTO players (username, uid, level, xp, ladder_points, wins, losses, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      ON CONFLICT (username) DO UPDATE SET
        uid = COALESCE(EXCLUDED.uid, players.uid),
        level = EXCLUDED.level,
        xp = EXCLUDED.xp,
        ladder_points = EXCLUDED.ladder_points,
        wins = EXCLUDED.wins,
        losses = EXCLUDED.losses,
        updated_at = EXCLUDED.updated_at
      `,
      [
        entry.username,
        entry.uid != null ? String(entry.uid) : null,
        entry.level,
        entry.xp,
        entry.ladderPoints,
        entry.wins,
        entry.losses,
        Date.now(),
      ]
    );
  } catch (err) {
    console.error("Postgres upsert failed:", err.message);
  }
}

function appendUserMatchHistoryLocal(store, usernameKey, entry) {
  const user = store.users?.[usernameKey];
  if (!user) return;
  const list = Array.isArray(user.matchHistory) ? user.matchHistory : [];
  const filtered = list.filter((m) => m && m.matchId !== entry.matchId);
  filtered.unshift(entry);
  user.matchHistory = filtered.slice(0, MAX_MATCH_HISTORY_PER_USER);
}

async function saveMatchHistoryRecords(room, host, match, xpSummary) {
  if (!xpSummary || !Array.isArray(xpSummary.players) || !xpSummary.players.length) return;

  const matchId = `m_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
  const createdAt = Date.now();
  const summaryPayload = {
    matchId,
    createdAt,
    roomId: room?.id || match.roomId || "",
    roomName: room?.name || match.roomId || "",
    hostCode: host?.code || match.hostCode || "",
    game: match.game || "hokm",
    rule: match.rule || "normal",
    trump: match.trump || null,
    targetScore: Number(xpSummary.targetScore || match.targetScore || 7),
    winnerTeam: xpSummary.winnerTeam || match.winnerTeam || "A",
    teamA: Number(match.teamA || 0),
    teamB: Number(match.teamB || 0),
    players: xpSummary.players.map((p) => ({
      name: p.name,
      uid: p.uid,
      seat: p.seat,
      team: p.team,
      isBot: Boolean(p.isBot),
      won: Boolean(p.won),
      totalTricks: Number(p.totalTricks || 0),
      matchEarnedScore: Number(p.matchEarnedScore ?? p.ladderDelta ?? 0),
      deltaXp: Number(p.deltaXp || 0),
      ladderDelta: Number(p.ladderDelta || 0),
      ladderPoints: Number(p.ladderPoints ?? 1000),
      level: Number(p.level || 1),
    })),
  };

  const humanEntries = xpSummary.players.filter((p) => !p.isBot && p.uid !== "مهمان");
  if (!humanEntries.length) return;

  await withUsersLock(() => {
    const store = loadUsersStore();
    let changed = false;
    for (const p of humanEntries) {
      const key = normalizeUserKey(p.name);
      if (!store.users?.[key]) continue;
      appendUserMatchHistoryLocal(store, key, {
        ...summaryPayload,
        won: Boolean(p.won),
        totalTricks: Number(p.totalTricks || 0),
        matchEarnedScore: Number(p.matchEarnedScore ?? p.ladderDelta ?? 0),
        deltaXp: Number(p.deltaXp || 0),
        ladderDelta: Number(p.ladderDelta || 0),
        ladderPointsAfter: Number(p.ladderPoints ?? 1000),
      });
      changed = true;
    }
    if (changed) saveUsersStore(store);
  });

  if (dbReady && process.env.DATABASE_URL) {
    try {
      for (const p of humanEntries) {
        const key = normalizeUserKey(p.name);
        await pool.query(
          `
          INSERT INTO match_history (
            match_id, username_key, room_id, host_code, target_score,
            winner_team, won, team_a_score, team_b_score, total_tricks,
            match_earned_score, delta_xp, ladder_delta, ladder_points_after,
            summary_json, created_at
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16)
          `,
          [
            matchId,
            key,
            summaryPayload.roomId,
            summaryPayload.hostCode,
            summaryPayload.targetScore,
            summaryPayload.winnerTeam,
            Boolean(p.won),
            summaryPayload.teamA,
            summaryPayload.teamB,
            Number(p.totalTricks || 0),
            Number(p.matchEarnedScore ?? p.ladderDelta ?? 0),
            Number(p.deltaXp || 0),
            Number(p.ladderDelta || 0),
            Number(p.ladderPoints ?? 1000),
            JSON.stringify(summaryPayload),
            createdAt,
          ]
        );
        await pool.query(
          `
          DELETE FROM match_history
          WHERE id IN (
            SELECT id FROM match_history
            WHERE username_key = $1
            ORDER BY created_at DESC, id DESC
            OFFSET $2
          )
          `,
          [key, MAX_MATCH_HISTORY_PER_USER]
        );
      }
    } catch (err) {
      console.error("Postgres match_history insert failed:", err.message);
    }
  }
}

async function awardMatchXpToSeats(match, winnerTeam, isKot) {
  if (!match || match.xpAwardedOnce) return null;
  match.xpAwardedOnce = true;

  const target = Number(match.targetScore) || 7;
  const scale = target === 3 ? 0.5 : target === 5 ? 0.75 : 1;

  const baseWin = 100;
  const baseLose = 25;

  const winnerXp = Math.max(1, Math.round(baseWin * scale));
  const loserXp = Math.max(1, Math.round(baseLose * scale));

  const tricksRankMap = computeTricksRankPointsMap(match);
  const isHokm2 = match.game === "hokm2";

  match.botProfiles = match.botProfiles || {};
  const totalTricksP = Array.isArray(match.totalTricksP) ? match.totalTricksP : (isHokm2 ? [0, 0] : [0, 0, 0, 0]);
  const playersSummary = [];
  const pgUpserts = [];

  await withUsersLock(() => {
    const store = loadUsersStore();
    let changed = false;

    for (const s of match.seats || []) {
      if (!s) continue;
      const team = isHokm2 ? (s.seat === 0 ? "A" : "B") : (s.seat % 2 === 0 ? "A" : "B");
      const isWinner = winnerTeam === team;
      const deltaXp = isWinner ? winnerXp : loserXp;
      const totalTricks = Number(totalTricksP[s.seat] || 0);
      const tricksRankPoints = Number(tricksRankMap[s.seat] || 0);
      const matchDelta = getMatchResultLadderDelta(target, isWinner);
      const matchEarnedScore = tricksRankPoints + matchDelta;
      const ladderDelta = matchEarnedScore;

      if (s.isBot) {
        const botKey = `seat_${s.seat}`;
        const prevBot = match.botProfiles[botKey] || { level: 1, xp: 0, ladderPoints: 1000 };
        const updatedBot = applyXpGain(prevBot.level, prevBot.xp, deltaXp);
        const nextBotLadder = (Number(prevBot.ladderPoints) || 1000) + ladderDelta;
        match.botProfiles[botKey] = {
          level: updatedBot.level,
          xp: updatedBot.xp,
          ladderPoints: nextBotLadder,
        };

        playersSummary.push({
          name: s.name,
          uid: `BOT-${s.seat + 1}`,
          seat: s.seat,
          team,
          isBot: true,
          won: isWinner,
          totalTricks,
          deltaXp,
          tricksRankPoints,
          matchDelta,
          matchEarnedScore,
          ladderDelta,
          ladderPoints: nextBotLadder,
          level: updatedBot.level,
          xp: updatedBot.xp,
          nextLevelXp: updatedBot.nextLevelXp,
          xpPct: updatedBot.xpPct,
        });
        continue;
      }

      const key = normalizeUserKey(s.name);
      const user = store.users?.[key];

      if (user) {
        const updated = applyXpGain(user.level, user.xp, deltaXp);
        const ladders = ensureUserGameLadders(user);
        const hokmLadder = ladders.hokm;
        user.level = updated.level;
        user.xp = updated.xp;
        hokmLadder.points = (Number(hokmLadder.points) || 1000) + ladderDelta;
        hokmLadder.wins = (Number(hokmLadder.wins) || 0) + (isWinner ? 1 : 0);
        hokmLadder.losses = (Number(hokmLadder.losses) || 0) + (isWinner ? 0 : 1);
        user.ladderPoints = hokmLadder.points;
        user.wins = hokmLadder.wins;
        user.losses = hokmLadder.losses;
        changed = true;

        pgUpserts.push({
          username: user.username,
          uid: user.uid ?? null,
          level: user.level,
          xp: user.xp,
          ladderPoints: user.ladderPoints,
          wins: user.wins,
          losses: user.losses,
        });

        playersSummary.push({
          name: s.name,
          uid: user.uid ?? null,
          seat: s.seat,
          team,
          isBot: false,
          won: isWinner,
          totalTricks,
          deltaXp,
          tricksRankPoints,
          matchDelta,
          matchEarnedScore,
          ladderDelta,
          ladderPoints: user.ladderPoints,
          onlinePoints: Number(user.onlinePoints) || 0,
          level: updated.level,
          xp: updated.xp,
          nextLevelXp: updated.nextLevelXp,
          xpPct: updated.xpPct,
        });
      } else {
        const updatedGuest = applyXpGain(1, 0, deltaXp);
        playersSummary.push({
          name: s.name,
          uid: "مهمان",
          seat: s.seat,
          team,
          isBot: false,
          won: isWinner,
          totalTricks,
          deltaXp,
          tricksRankPoints,
          matchDelta,
          matchEarnedScore,
          ladderDelta,
          ladderPoints: 1000 + ladderDelta,
          onlinePoints: 0,
          level: updatedGuest.level,
          xp: updatedGuest.xp,
          nextLevelXp: updatedGuest.nextLevelXp,
          xpPct: updatedGuest.xpPct,
        });
      }
    }

    if (changed) {
      saveUsersStore(store);
    }
  });

  for (const entry of pgUpserts) {
    upsertPlayerToPostgres(entry).catch(() => {});
  }

  playersSummary.sort((a, b) => {
    const scoreA = Number(a.matchEarnedScore ?? a.ladderDelta ?? 0);
    const scoreB = Number(b.matchEarnedScore ?? b.ladderDelta ?? 0);
    if (scoreB !== scoreA) return scoreB - scoreA;
    if (b.totalTricks !== a.totalTricks) return b.totalTricks - a.totalTricks;
    if (b.won !== a.won) return (b.won ? 1 : 0) - (a.won ? 0 : 1);
    return b.deltaXp - a.deltaXp;
  });

  return {
    winnerTeam,
    isKot: false,
    targetScore: target,
    winnerXp,
    loserXp,
    totalTricksP: totalTricksP.slice(),
    players: playersSummary,
  };
}

function getConnectedUserKeys(serverWss) {
  const keys = new Set();
  if (!serverWss || !serverWss.clients) return keys;
  for (const client of serverWss.clients) {
    if (client.readyState !== WebSocket.OPEN) continue;
    const uname = client.meta?.username;
    const key = normalizeUserKey(uname);
    if (key) keys.add(key);
  }
  return keys;
}

function touchOnlineUser(username, now = Date.now()) {
  const key = normalizeUserKey(username);
  if (!key) return;
  if (!onlineTracker.has(key)) {
    onlineTracker.set(key, { lastTickAt: now, remainderMs: 0 });
  }
}

function flushOnlinePoints(serverWss, now = Date.now()) {
  const activeKeys = getConnectedUserKeys(serverWss);
  if (!activeKeys.size) return false;

  const store = loadUsersStore();
  let changed = false;

  for (const key of activeKeys) {
    const rec = onlineTracker.get(key);
    if (!rec) {
      onlineTracker.set(key, { lastTickAt: now, remainderMs: 0 });
      continue;
    }
    const elapsed = Math.max(0, now - rec.lastTickAt) + rec.remainderMs;
    const gainedMinutes = Math.floor(elapsed / ONLINE_TICK_MS);
    rec.remainderMs = elapsed % ONLINE_TICK_MS;
    rec.lastTickAt = now;

    if (gainedMinutes > 0) {
      const user = store.users?.[key];
      if (user) {
        user.onlinePoints = Math.max(0, Number(user.onlinePoints) || 0) + gainedMinutes;
        changed = true;
      }
    }
  }

  for (const key of Array.from(onlineTracker.keys())) {
    if (!activeKeys.has(key)) {
      onlineTracker.delete(key);
    }
  }

  if (changed) {
    withUsersLock(() => saveUsersStore(store));
    for (const room of rooms.values()) {
      if (room.members.size > 0) {
        broadcastRoomState(room);
      }
    }
  }
  return changed;
}

function isObserverOnHost(host, ws, name) {
  if (!host || !Array.isArray(host.observers)) return false;
  const key = normalizeUserKey(name);
  return host.observers.some((o) => o.ws === ws || (key && normalizeUserKey(o.name) === key));
}

function isHostCreator(host, ws, name) {
  if (!host || !host.players || !host.players.length) return false;
  const ownerKey = normalizeUserKey(host.owner || host.creator || host.hostOwner || host.hostName || "");
  if (!ownerKey) return false;
  return Boolean(name && normalizeUserKey(name) === ownerKey);
}

function normalizeAnswer(ans) {
  return String(ans || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function hashSecret(secret) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(String(secret), salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

function verifySecret(secret, stored) {
  if (typeof stored !== "string" || !stored.includes(":")) return false;
  const [salt, expectedHex] = stored.split(":");
  const actualBuf = crypto.scryptSync(String(secret), salt, 64);
  const expectedBuf = Buffer.from(expectedHex, "hex");
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function issueToken(username) {
  const token = crypto.randomBytes(32).toString("hex");
  sessions.set(token, { username, createdAt: Date.now() });
  return token;
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    let aborted = false;

    req.on("data", (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > maxBytes) {
        aborted = true;
        reject(new Error("BODY_TOO_LARGE"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (aborted) return;
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("INVALID_JSON"));
      }
    });

    req.on("error", (err) => {
      if (!aborted) reject(err);
    });
  });
}

function getBearerToken(req) {
  const auth = String(req.headers.authorization || "");
  if (!auth.startsWith("Bearer ")) return "";
  return auth.slice(7).trim();
}

const adminGuard = createAdminGuard && fs.existsSync(ADMIN_AUTH_FILE)
  ? createAdminGuard(ADMIN_AUTH_FILE)
  : null;

const adminRoutes = adminGuard && createAdminRoutes
  ? createAdminRoutes({
      adminGuard,
      dataDir: DATA_DIR,
      ladderArchiveFile: LADDER_ARCHIVE_FILE,
      loadUsersStore,
      withUsersLock,
      saveUsersStore,
      normalizeUserKey,
      ensureUserGameLadders,
      normalizeLadderGame,
      adminResetGameLadder,
      sendJson,
      readJsonBody,
      getBearerToken,
    })
  : null;

async function handleAdminLobbyRoutes(req, res, urlPath) {
  if (!adminGuard) {
    return sendJson(res, 503, { error: "ماژول امنیتی پنل مدیریت فعال نیست." });
  }
  const token = getBearerToken(req);
  const sess = await adminGuard.verifyToken(token);
  if (!sess) {
    return sendJson(res, 401, { error: "نشست مدیریت معتبر نیست." });
  }

  if (req.method === "GET" && urlPath === "/api/admin/error-log") {
    try {
      const raw = fs.existsSync(APP_ERROR_LOG_FILE) ? fs.readFileSync(APP_ERROR_LOG_FILE, "utf8") : "";
      const lines = raw.trim() ? raw.trim().split("\n").slice(-200) : [];
      const entries = lines.map((l) => { try { return JSON.parse(l); } catch { return { raw: l }; } });
      return sendJson(res, 200, { ok: true, count: entries.length, entries });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (req.method === "GET" && urlPath === "/api/admin/lobby-config") {
    return sendJson(res, 200, {
      regionTree,
      rooms: getLobbyRoomsSummary().map((r) => {
        const room = rooms.get(r.id);
        return {
          ...r,
          hasPassword: Boolean(room && room.passwordHash),
        };
      }),
    });
  }

  if (req.method === "GET" && urlPath === "/api/admin/users") {
    const store = loadUsersStore();
    const onlineKeys = getConnectedUserKeys(wss);
    const now = Date.now();
    const list = Object.values(store.users || {}).map((u) => {
      const key = normalizeUserKey(u.username);
      const ban = getActiveBan(u.username);
      const mute = getActiveMute(u.username);
      const allRoomsBan = getActiveAllRoomsBan(u.username);
      return {
        username: u.username,
        uid: u.uid ?? null,
        level: clampRoomLevel(u.level, 1),
        ladderPoints: Number(u.ladderPoints ?? 1000),
        online: onlineKeys.has(key),
        banned: Boolean(ban),
        allRoomsBanned: Boolean(allRoomsBan),
        allRoomsBanReason: allRoomsBan?.reason || "",
        banReason: ban ? ban.reason : "",
        banExpiresAt: ban ? ban.expiresAt : 0,
        muted: Boolean(mute),
        muteReason: mute ? mute.reason : "",
        muteExpiresAt: mute ? mute.expiresAt : 0,
      };
    });
    for (const client of wss?.clients || []) {
      const uname = client.meta?.username;
      const key = normalizeUserKey(uname);
      if (!key || list.some((x) => normalizeUserKey(x.username) === key)) continue;
      const ban = getActiveBan(uname);
      const mute = getActiveMute(uname);
      const allRoomsBan = getActiveAllRoomsBan(uname);
      list.push({
        username: uname,
        uid: "مهمان",
        level: 1,
        ladderPoints: 1000,
        online: true,
        banned: Boolean(ban),
        allRoomsBanned: Boolean(allRoomsBan),
        allRoomsBanReason: allRoomsBan?.reason || "",
        banReason: ban ? ban.reason : "",
        banExpiresAt: ban ? ban.expiresAt : 0,
        muted: Boolean(mute),
        muteReason: mute ? mute.reason : "",
        muteExpiresAt: mute ? mute.expiresAt : 0,
      });
    }
    list.sort((a, b) => (b.online ? 1 : 0) - (a.online ? 1 : 0) || a.username.localeCompare(b.username));
    return sendJson(res, 200, { users: list, now });
  }

  if ((req.method === "GET" || req.method === "POST") && urlPath === "/api/admin/users/mutes") {
    const now = Date.now();
    const globalList = [];
    let changed = false;
    for (const [k, rec] of Object.entries(mutedUsers || {})) {
      if (rec?.expiresAt && now >= Number(rec.expiresAt)) {
        delete mutedUsers[k];
        changed = true;
        continue;
      }
      globalList.push({
        scope: "global",
        roomId: "",
        username: rec?.username || k,
        reason: rec?.reason || "",
        expiresAt: Number(rec?.expiresAt || 0),
        createdAt: Number(rec?.createdAt || 0),
        remainingSec: rec?.expiresAt ? Math.max(0, Math.ceil((Number(rec.expiresAt) - now) / 1000)) : 0,
      });
    }
    const roomList = [];
    for (const [rid, bucket] of Object.entries(roomMutes || {})) {
      for (const [k, rec] of Object.entries(bucket || {})) {
        if (rec?.expiresAt && now >= Number(rec.expiresAt)) {
          delete bucket[k];
          changed = true;
          continue;
        }
        roomList.push({
          scope: "room",
          roomId: rid,
          username: rec?.username || k,
          reason: rec?.reason || "",
          expiresAt: Number(rec?.expiresAt || 0),
          createdAt: Number(rec?.createdAt || 0),
          remainingSec: rec?.expiresAt ? Math.max(0, Math.ceil((Number(rec.expiresAt) - now) / 1000)) : 0,
        });
      }
    }
    if (changed) saveModerationState();
    return sendJson(res, 200, { ok: true, globalMutes: globalList, roomMutes: roomList, now });
  }

  if (req.method !== "POST") {
    return sendJson(res, 405, { error: "متد مجاز نیست." });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    return sendJson(res, 400, { error: "درخواست نامعتبر است." });
  }

  if (urlPath === "/api/admin/regions/add-country") {
    const continentId = String(body?.continent || "").trim();
    const subregionId = String(body?.subregion || "").trim();
    const countryId = String(body?.country || "").trim();
    const countryLabel = String(body?.label || countryId).trim();

    if (!continentId || !subregionId || !countryId) {
      return sendJson(res, 400, { error: "قاره، منطقه و نام کشور الزامی است." });
    }

    let cont = regionTree.find((c) => c.id === continentId);
    if (!cont) {
      cont = { id: continentId, label: continentId, open: true, children: [] };
      regionTree.push(cont);
    }
    let sub = cont.children.find((s) => s.id === subregionId);
    if (!sub) {
      sub = { id: subregionId, label: subregionId, open: true, countries: [] };
      cont.children.push(sub);
    }
    if (!sub.countries.some((ct) => ct.id.toLowerCase() === countryId.toLowerCase())) {
      sub.countries.push({ id: countryId, label: countryLabel || countryId });
    }
    saveLobbyConfig();
    broadcastLobbyConfig();
    return sendJson(res, 200, { ok: true, regionTree });
  }

  if (urlPath === "/api/admin/regions/remove-country") {
    const countryId = String(body?.country || "").trim();
    if (!countryId) {
      return sendJson(res, 400, { error: "نام کشور الزامی است." });
    }
    for (const cont of regionTree) {
      for (const sub of cont.children || []) {
        sub.countries = (sub.countries || []).filter(
          (ct) => ct.id.toLowerCase() !== countryId.toLowerCase()
        );
      }
    }
    saveLobbyConfig();
    broadcastLobbyConfig();
    return sendJson(res, 200, { ok: true, regionTree });
  }

  if (urlPath === "/api/admin/rooms/create") {
    const id = String(body?.id || body?.name || "").trim();
    const name = String(body?.name || id).trim();
    const continent = String(body?.continent || "Asia").trim();
    const subregion = String(body?.subregion || "Middle East").trim();
    const country = String(body?.country || "Iran").trim();
    const maxPlayers = clampRoomCapacity(body?.maxPlayers, 12);
    const minLevel = clampRoomLevel(body?.minLevel, 1);
    const isAiRoom = Boolean(body?.isAiRoom);
    const password = String(body?.password || "");

    if (!id || !name) {
      return sendJson(res, 400, { error: "نام روم الزامی است." });
    }
    if (rooms.has(id)) {
      return sendJson(res, 409, { error: "رومی با این شناسه قبلاً وجود دارد." });
    }

    rooms.set(id, {
      id,
      name,
      continent,
      subregion,
      country,
      maxPlayers,
      minLevel,
      isAiRoom,
      passwordHash: password ? hashRoomPassword(password) : "",
      members: new Map(),
      hosts: new Map(),
    });
    saveLobbyConfig();
    broadcastLobbyRooms();
    broadcastLobbyConfig();
    return sendJson(res, 201, { ok: true, id });
  }

  if (urlPath === "/api/admin/rooms/update") {
    const roomId = String(body?.roomId || "").trim();
    const room = rooms.get(roomId);
    if (!room) {
      return sendJson(res, 404, { error: "روم پیدا نشد." });
    }
    if (body?.minLevel !== undefined) {
      room.minLevel = clampRoomLevel(body.minLevel, room.minLevel);
    }
    if (body?.maxPlayers !== undefined) {
      room.maxPlayers = Math.max(clampRoomCapacity(body.maxPlayers, room.maxPlayers), room.members.size);
    }
    if (body?.clearPassword === true) {
      room.passwordHash = "";
    } else if (typeof body?.password === "string" && body.password.trim().length > 0) {
      room.passwordHash = hashRoomPassword(body.password.trim());
    }
    saveLobbyConfig();
    broadcastRoomState(room);
    broadcastLobbyRooms();
    broadcastLobbyConfig();
    return sendJson(res, 200, { ok: true });
  }

  if (urlPath === "/api/admin/rooms/delete") {
    const roomId = String(body?.roomId || "").trim();
    const room = rooms.get(roomId);
    if (!room) {
      return sendJson(res, 404, { error: "روم پیدا نشد." });
    }
    for (const host of getAllHostsInRoom(room)) {
      clearMatchTimer(host.match);
    }
    for (const [clientWs, info] of Array.from(room.members.entries())) {
      info.hostCode = null;
      if (clientWs.meta) clientWs.meta.roomId = null;
      send(clientWs, { type: "LEFT_ROOM" });
    }
    room.members.clear();
    room.hosts.clear();
    rooms.delete(roomId);
    saveLobbyConfig();
    broadcastLobbyRooms();
    broadcastLobbyConfig();
    return sendJson(res, 200, { ok: true });
  }

  if (urlPath === "/api/admin/users/kick") {
    const targetUsername = String(body?.username || "").trim();
    const reason = String(body?.reason || "توسط مدیر اخراج شدید.").trim();
    const banDurationSec = Number(body?.banDurationSec ?? 0);
    if (!targetUsername) {
      return sendJson(res, 400, { error: "نام کاربری الزامی است." });
    }
    const result = kickUserByUsername(targetUsername, reason, banDurationSec);
    return sendJson(res, 200, result);
  }

  if (urlPath === "/api/admin/users/mute") {
    const targetUsername = String(body?.username || "").trim();
    const reason = String(body?.reason || "توسط مدیر در چت روم میوت شدید.").trim();
    const durationSec = Number(body?.durationSec ?? 0);
    if (!targetUsername) {
      return sendJson(res, 400, { error: "نام کاربری الزامی است." });
    }
    return sendJson(res, 200, muteUserByUsername(targetUsername, reason, durationSec));
  }

  if (urlPath === "/api/admin/users/unmute") {
    const targetUsername = String(body?.username || "").trim();
    if (!targetUsername) {
      return sendJson(res, 400, { error: "نام کاربری الزامی است." });
    }
    return sendJson(res, 200, unmuteUserByUsername(targetUsername));
  }

  if (urlPath === "/api/admin/users/unban") {
    const targetUsername = String(body?.username || "").trim();
    const key = normalizeUserKey(targetUsername);
    if (key && bannedUsers[key]) {
      delete bannedUsers[key];
      saveModerationState();
    }
    return sendJson(res, 200, { ok: true });
  }

  if (urlPath === "/api/admin/users/ban-all-rooms") {
    loadModerationState();
    const targetUsername = String(body?.username || "").trim();
    const reason = String(body?.reason || "توسط مدیر ورود به همه روم‌ها برای شما مسدود شد.").trim();
    const key = normalizeUserKey(targetUsername);
    if (!key) return sendJson(res, 400, { error: "نام کاربری الزامی است." });
    allRoomsBannedUsers[key] = {
      username: targetUsername,
      reason,
      expiresAt: 0,
      createdAt: Date.now(),
    };
    saveModerationState();
    if (wss && wss.clients) {
      for (const client of wss.clients) {
        if (normalizeUserKey(client.meta?.username) === key) {
          removeFromCurrentRoom(client);
          send(client, { type: "ERROR", message: reason });
        }
      }
    }
    return sendJson(res, 200, { ok: true });
  }

  if (urlPath === "/api/admin/users/unban-all-rooms") {
    loadModerationState();
    const targetUsername = String(body?.username || "").trim();
    const key = normalizeUserKey(targetUsername);
    if (key) {
      for (const k of Object.keys(allRoomsBannedUsers || {})) {
        if (normalizeUserKey(k) === key || normalizeUserKey(allRoomsBannedUsers[k]?.username) === key) {
          delete allRoomsBannedUsers[k];
        }
      }
      saveModerationState();
    }
    return sendJson(res, 200, { ok: true });
  }

  if (urlPath === "/api/admin/users/all-rooms-bans") {
    loadModerationState();
    const now = Date.now();
    const bans = [];
    for (const [key, rec] of Object.entries(allRoomsBannedUsers)) {
      if (!rec) continue;
      if (rec.expiresAt && now >= Number(rec.expiresAt)) {
        delete allRoomsBannedUsers[key];
        continue;
      }
      bans.push({
        username: rec.username || key,
        reason: rec.reason || "توسط مدیر",
        expiresAt: rec.expiresAt || 0,
        createdAt: rec.createdAt || 0,
      });
    }
    saveModerationState();
    return sendJson(res, 200, { bans });
  }

  if (urlPath === "/api/admin/rooms/kick") {
    const roomId = String(body?.roomId || "").trim();
    const targetUsername = String(body?.username || "").trim();
    const reason = String(body?.reason || "توسط مدیر از این روم اخراج شدید.").trim();
    const cooldownSec = Math.max(0, Math.min(86400 * 30, Number(body?.cooldownSec ?? 300) || 0));
    if (!roomId || !targetUsername) return sendJson(res, 400, { error: "روم و نام کاربری الزامی است." });
    const out = kickUserFromRoom(roomId, targetUsername, reason, cooldownSec);
    return sendJson(res, out.ok ? 200 : 400, out);
  }

  if (urlPath === "/api/admin/rooms/mute") {
    const roomId = String(body?.roomId || "").trim();
    const targetUsername = String(body?.username || "").trim();
    const reason = String(body?.reason || "توسط مدیر در این روم میوت شدید.").trim();
    const durationSec = Math.max(0, Math.min(86400 * 30, Number(body?.durationSec ?? 900) || 0));
    if (!roomId || !targetUsername) return sendJson(res, 400, { error: "روم و نام کاربری الزامی است." });
    const out = muteUserInRoom(roomId, targetUsername, reason, durationSec);
    return sendJson(res, out.ok ? 200 : 400, out);
  }

  if (urlPath === "/api/admin/rooms/mutes") {
    const roomId = String(body?.roomId || "").trim();
    const now = Date.now();
    const out = [];
    const targetRooms = roomId ? [roomId] : Object.keys(roomMutes || {});
    for (const rid of targetRooms) {
      const bucket = roomMutes?.[rid] || {};
      for (const [k, rec] of Object.entries(bucket)) {
        if (rec.expiresAt && now >= Number(rec.expiresAt)) {
          delete bucket[k];
          continue;
        }
        out.push({
          roomId: rid,
          username: rec.username || k,
          reason: rec.reason || "",
          expiresAt: Number(rec.expiresAt || 0),
          createdAt: Number(rec.createdAt || 0),
          remainingSec: rec.expiresAt ? Math.max(0, Math.ceil((Number(rec.expiresAt) - now) / 1000)) : 0,
        });
      }
    }
    saveModerationState();
    return sendJson(res, 200, { ok: true, mutes: out, now });
  }

  if (urlPath === "/api/admin/rooms/unmute") {
    const roomId = String(body?.roomId || "").trim();
    const targetUsername = String(body?.username || "").trim();
    if (!roomId || !targetUsername) return sendJson(res, 400, { error: "روم و نام کاربری الزامی است." });
    const out = unmuteUserInRoom(roomId, targetUsername);
    return sendJson(res, out.ok ? 200 : 400, out);
  }

  if (urlPath === "/api/admin/rooms/kicks") {
    const roomId = String(body?.roomId || "").trim();
    const now = Date.now();
    const out = [];
    const targetRooms = roomId ? [roomId] : Object.keys(roomKicks || {});
    for (const rid of targetRooms) {
      const bucket = roomKicks?.[rid];
      if (!bucket || typeof bucket !== "object") continue;
      let changed = false;
      for (const [key, rec] of Object.entries(bucket)) {
        const exp = Number(rec?.expiresAt || 0);
        if (exp > 0 && exp <= now) {
          delete bucket[key];
          changed = true;
          continue;
        }
        out.push({
          roomId: rid,
          username: rec?.username || key,
          reason: rec?.reason || "",
          expiresAt: exp,
          remainingSec: exp > 0 ? Math.max(1, Math.ceil((exp - now) / 1000)) : 0,
        });
      }
      if (changed && !Object.keys(bucket).length) delete roomKicks[rid];
    }
    saveModerationState();
    return sendJson(res, 200, { ok: true, kicks: out, now });
  }

  if (urlPath === "/api/admin/rooms/unkick") {
    const roomId = String(body?.roomId || "").trim();
    const targetUsername = String(body?.username || "").trim();
    const key = normalizeUserKey(targetUsername);
    if (!roomId || !key) return sendJson(res, 400, { ok: false, error: "roomId و username الزامی است." });
    let removed = false;
    if (roomKicks?.[roomId] && Object.prototype.hasOwnProperty.call(roomKicks[roomId], key)) {
      delete roomKicks[roomId][key];
      if (!Object.keys(roomKicks[roomId]).length) delete roomKicks[roomId];
      removed = true;
    }
    saveModerationState();
    return sendJson(res, 200, { ok: true, removed });
  }

  return null;
}

async function handleApiRoute(req, res, urlPath) {

  if (req.method === "POST" && urlPath === "/api/client-error") {
    try {
      const body = await readJsonBody(req, 32 * 1024);
      appendAppErrorLog(body?.source || "client", body?.message || "client error", {
        page: String(body?.page || ""),
        line: body?.line || 0,
        col: body?.col || 0,
        stack: String(body?.stack || "").slice(0, 1500),
        roomId: String(body?.roomId || ""),
        hostCode: String(body?.hostCode || ""),
        username: String(body?.username || ""),
      });
      return sendJson(res, 200, { ok: true });
    } catch {
      return sendJson(res, 400, { ok: false });
    }
  }

  const historyMatch = urlPath.match(/^\/api\/players\/([^/]+)\/history$/);
  if (req.method === "GET" && historyMatch) {
    const rawName = decodeURIComponent(historyMatch[1] || "").trim();
    const key = normalizeUserKey(rawName);
    const limit = Math.max(
      1,
      Math.min(50, Number(new URL(req.url, "http://localhost").searchParams.get("limit")) || 30)
    );

    const store = loadUsersStore();
    const user = store.users?.[key] || null;
    if (!user) {
      return sendJson(res, 404, { error: "کاربر پیدا نشد یا مهمان است." });
    }

    const profile = buildUserProfile(user);
    let matches = [];

    if (dbReady && process.env.DATABASE_URL) {
      try {
        const q = await pool.query(
          `
          SELECT summary_json, won, total_tricks, match_earned_score, delta_xp, ladder_delta, ladder_points_after, created_at
          FROM match_history
          WHERE username_key = $1
          ORDER BY created_at DESC, id DESC
          LIMIT $2
          `,
          [key, limit]
        );
        matches = q.rows.map((r) => ({
          ...(r.summary_json || {}),
          won: Boolean(r.won),
          totalTricks: Number(r.total_tricks || 0),
          matchEarnedScore: Number(r.match_earned_score || 0),
          deltaXp: Number(r.delta_xp || 0),
          ladderDelta: Number(r.ladder_delta || 0),
          ladderPointsAfter: Number(r.ladder_points_after || profile.ladderPoints),
          createdAt: Number(r.created_at || 0),
        }));
      } catch (err) {
        console.error("GET /api/players/:username/history Postgres error:", err.message);
      }
    }

    if (!matches.length && Array.isArray(user.matchHistory)) {
      matches = user.matchHistory.slice(0, limit);
    }

    return sendJson(res, 200, {
      player: {
        username: user.username,
        uid: user.uid ?? null,
        isAdmin: isAdminUser(user.username),
        wins: Number(user.wins || 0),
        losses: Number(user.losses || 0),
        ...profile,
      },
      matches,
    });
  }

  if (req.method === "GET" && urlPath === "/api/ladder") {
    const reqUrl = new URL(req.url, "http://localhost");
    const game = normalizeLadderGame(reqUrl.searchParams.get("game"));
    const sort = normalizeLadderSort(reqUrl.searchParams.get("sort"));

    const store = loadUsersStore();
    const localMap = new Map();
    for (const u of Object.values(store.users || {})) {
      if (u && u.username) {
        localMap.set(normalizeUserKey(u.username), u);
      }
    }

    let rows = [];
    if (dbReady && process.env.DATABASE_URL && game === "hokm" && sort === "ladder") {
      try {
        const result = await pool.query(`
          SELECT username, uid, level, xp, ladder_points, wins, losses, updated_at
          FROM players
          ORDER BY ladder_points DESC, wins DESC, xp DESC
          LIMIT 100
        `);
        rows = result.rows.map((r) => {
          const localUser = localMap.get(normalizeUserKey(r.username));
          const computed = computeUserScores(
            localUser || {
              username: r.username,
              level: r.level,
              xp: r.xp,
              onlinePoints: 0,
              ladderPoints: r.ladder_points,
              wins: r.wins,
              losses: r.losses,
            },
            game
          );
          return {
            username: r.username,
            uid: r.uid ?? localUser?.uid ?? null,
            ...computed,
            updated_at: Number(r.updated_at || 0),
          };
        });
      } catch (err) {
        console.error("GET /api/ladder Postgres error:", err.message);
      }
    }

    if (!rows.length) {
      rows = Object.values(store.users || {}).map((u) => {
        const computed = computeUserScores(u, game);
        return {
          username: u.username,
          uid: u.uid ?? null,
          ...computed,
          updated_at: parseCreatedAtMs(u.createdAt),
        };
      });
    }

    rows.sort((a, b) => {
      const sa = Number(a.scores?.[sort] ?? a.ladderPoints ?? 0);
      const sb = Number(b.scores?.[sort] ?? b.ladderPoints ?? 0);
      if (sb !== sa) return sb - sa;
      if (sort === "online") return b.onlineSeconds - a.onlineSeconds || b.xp - a.xp;
      if (sort === "xp") return b.level - a.level || b.ladderPoints - a.ladderPoints;
      if (sort === "level") return b.xp - a.xp || b.ladderPoints - a.ladderPoints;
      return b.wins - a.wins || b.xp - a.xp;
    });

    return sendJson(res, 200, {
      game,
      sort,
      games: LADDER_GAMES,
      players: rows.slice(0, 100),
    });
  }

  if (req.method === "GET" && urlPath === "/api/me") {
    const token = getBearerToken(req);
    const sess = sessions.get(token);
    if (!sess) {
      return sendJson(res, 401, { error: "نشست معتبر نیست." });
    }
    const ban = getActiveBan(sess.username);
    if (ban) {
      return sendJson(res, 403, { error: formatBanMessageFa(ban) });
    }
    flushOnlinePoints(wss, Date.now());
    const store = loadUsersStore();
    const user = store.users?.[normalizeUserKey(sess.username)];
    const profile = buildUserProfile(user);
    return sendJson(res, 200, {
      username: sess.username,
      uid: user?.uid ?? null,
      level: profile.level,
      xp: profile.xp,
      nextLevelXp: profile.nextLevelXp,
      xpPct: profile.xpPct,
      onlinePoints: profile.onlinePoints,
      ladderPoints: profile.ladderPoints,
      isAdmin: isAdminUser(sess.username),
    });
  }

  if (req.method !== "POST") {
    return sendJson(res, 405, { error: "متد مجاز نیست." });
  }

  if (urlPath === "/api/logout") {
    const token = getBearerToken(req);
    if (token) sessions.delete(token);
    return sendJson(res, 200, { ok: true });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    if (err.message === "BODY_TOO_LARGE") {
      return sendJson(res, 413, { error: "حجم درخواست بیش از حد مجاز است." });
    }
    return sendJson(res, 400, { error: "فرمت JSON نامعتبر است." });
  }

  if (urlPath === "/api/register") {
    const username = String(body?.username || "").trim();
    const password = String(body?.password || "");
    const answers = Array.isArray(body?.answers) ? body.answers : [];

    if (username.length < 2 || username.length > 20) {
      return sendJson(res, 400, { error: "نام کاربری باید بین ۲ تا ۲۰ کاراکتر باشد." });
    }
    if (password.length < 4) {
      return sendJson(res, 400, { error: "رمز عبور باید حداقل ۴ کاراکتر باشد." });
    }

    const normAnswers = answers.slice(0, 3).map(normalizeAnswer);
    if (normAnswers.length < 3 || normAnswers.some((a) => a.length < 1)) {
      return sendJson(res, 400, { error: "هر ۳ سوال امنیتی را باید جواب بدهید." });
    }

    const key = normalizeUserKey(username);
    const regResult = await withUsersLock(() => {
      const store = loadUsersStore();
      if (store.users[key]) {
        return { conflict: true };
      }
      const uid = store.nextUid;
      store.nextUid = uid + 1;
      store.users[key] = {
        uid,
        level: 1,
        xp: 0,
        onlinePoints: 0,
        ladderPoints: 1000,
        wins: 0,
        losses: 0,
        gameLadders: {
          hokm: { points: 1000, wins: 0, losses: 0, season: 1 },
        },
        matchHistory: [],
        username,
        passwordHash: hashSecret(password),
        answerHashes: normAnswers.map(hashSecret),
        failedRecoveries: 0,
        lockUntil: 0,
        createdAt: new Date().toISOString(),
      };
      saveUsersStore(store);
      return { conflict: false, uid, user: store.users[key] };
    });

    if (regResult.conflict) {
      return sendJson(res, 409, { error: "این نام کاربری قبلاً ثبت شده است." });
    }

    upsertPlayerToPostgres({
      username,
      uid: regResult.uid,
      level: 1,
      xp: 0,
      ladderPoints: 1000,
      wins: 0,
      losses: 0,
    }).catch(() => {});

    const token = issueToken(username);
    const profile = buildUserProfile(regResult.user);
    return sendJson(res, 201, {
      username,
      uid: regResult.uid,
      level: profile.level,
      xp: profile.xp,
      nextLevelXp: profile.nextLevelXp,
      xpPct: profile.xpPct,
      onlinePoints: profile.onlinePoints,
      ladderPoints: profile.ladderPoints,
      token,
      isAdmin: isAdminUser(username),
    });
  }

  if (urlPath === "/api/login") {
    const usernameInput = String(body?.username || "").trim();
    const password = String(body?.password || "");
    const key = normalizeUserKey(usernameInput);

    const store = loadUsersStore();
    const user = store.users[key];
    if (!user || !verifySecret(password, user.passwordHash)) {
      return sendJson(res, 401, { error: "نام کاربری یا رمز عبور اشتباه است." });
    }
    const ban = getActiveBan(user.username);
    if (ban) {
      return sendJson(res, 403, { error: formatBanMessageFa(ban) });
    }

    const token = issueToken(user.username);
    const profile = buildUserProfile(user);
    return sendJson(res, 200, {
      username: user.username,
      uid: user.uid ?? null,
      level: profile.level,
      xp: profile.xp,
      nextLevelXp: profile.nextLevelXp,
      xpPct: profile.xpPct,
      onlinePoints: profile.onlinePoints,
      ladderPoints: profile.ladderPoints,
      token,
      isAdmin: isAdminUser(user.username),
    });
  }

  if (urlPath === "/api/recover") {
    const usernameInput = String(body?.username || "").trim();
    const answers = Array.isArray(body?.answers) ? body.answers : [];
    const newPassword = String(body?.newPassword || "");
    const key = normalizeUserKey(usernameInput);

    if (newPassword.length < 4) {
      return sendJson(res, 400, { error: "رمز عبور جدید باید حداقل ۴ کاراکتر باشد." });
    }

    const store = loadUsersStore();
    const user = store.users[key];
    if (!user || !Array.isArray(user.answerHashes) || user.answerHashes.length < 3) {
      return sendJson(res, 404, { error: "اکانت یا سوال‌های امنیتی یافت نشد." });
    }

    const now = Date.now();
    if (user.lockUntil && now < user.lockUntil) {
      return sendJson(res, 429, { error: "تلاش‌های ناموفق زیاد بود؛ چند دقیقه دیگر امتحان کنید." });
    }

    const normAnswers = answers.slice(0, 3).map(normalizeAnswer);
    const allMatch =
      normAnswers.length === 3 &&
      normAnswers.every((ans, i) => verifySecret(ans, user.answerHashes[i]));

    if (!allMatch) {
      await withUsersLock(() => {
        const s = loadUsersStore();
        const u = s.users[key];
        if (!u) return;
        u.failedRecoveries = (u.failedRecoveries || 0) + 1;
        if (u.failedRecoveries >= 5) {
          u.lockUntil = now + 10 * 60 * 1000;
          u.failedRecoveries = 0;
        }
        saveUsersStore(s);
      });
      return sendJson(res, 401, { error: "جواب یک یا چند سوال امنیتی اشتباه است." });
    }

    await withUsersLock(() => {
      const s = loadUsersStore();
      const u = s.users[key];
      if (!u) return;
      u.passwordHash = hashSecret(newPassword);
      u.failedRecoveries = 0;
      u.lockUntil = 0;
      saveUsersStore(s);
    });

    for (const [tok, sess] of sessions.entries()) {
      if (normalizeUserKey(sess.username) === key) sessions.delete(tok);
    }

    return sendJson(res, 200, { ok: true });
  }

  return sendJson(res, 404, { error: "مسیر پیدا نشد." });
}

function resolveSafeFileIn(baseDir, relName) {
  const filePath = path.resolve(baseDir, relName);
  if (!filePath.startsWith(baseDir + path.sep) && filePath !== baseDir) {
    return null;
  }
  return filePath;
}

function resolveSafePublicFile(relName) {
  const publicCandidate = resolveSafeFileIn(PUBLIC_DIR, relName);
  if (!publicCandidate) return null;
  if (fs.existsSync(publicCandidate)) return publicCandidate;
  // HTML pages live at the project root when there is no public/ folder.
  if (path.extname(relName).toLowerCase() !== ".html") return publicCandidate;
  const rootCandidate = resolveSafeFileIn(__dirname, relName);
  if (rootCandidate && fs.existsSync(rootCandidate)) return rootCandidate;
  return publicCandidate;
}

function trySendFiles(candidates, res, index = 0) {
  if (index >= candidates.length) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
    return;
  }

  const filePath = resolveSafePublicFile(candidates[index]);
  if (!filePath) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Forbidden");
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      return trySendFiles(candidates, res, index + 1);
    }
    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || "application/octet-stream";
    res.writeHead(200, { "Content-Type": contentType });
    fs.createReadStream(filePath).pipe(res);
  });
}

function serveStaticFile(reqPath, res) {
  let cleanPath;
  try {
    cleanPath = decodeURIComponent((reqPath || "/").split("?")[0]);
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Bad Request");
    return;
  }

  if (Object.prototype.hasOwnProperty.call(PAGE_ROUTES, cleanPath)) {
    return trySendFiles(PAGE_ROUTES[cleanPath], res);
  }

  const targetRel = cleanPath.replace(/^\/+/, "");
  const candidates = [targetRel];
  if (!path.extname(targetRel)) {
    candidates.push(`${targetRel}.html`);
    candidates.push(`${targetRel}_2.html`);
  }
  trySendFiles(candidates, res);
}

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || "/").split("?")[0];

  if (urlPath === "/health") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size, dbReady }));
    return;
  }

  if (urlPath === "/status") {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("aDvin Online WebSocket Server is running");
    return;
  }

  if (adminGuard && adminRoutes && urlPath === adminGuard.config?.adminPath) {
    adminRoutes.serveAdminHtml(res, ADMIN_HTML_FILE);
    return;
  }

  if (urlPath.startsWith("/api/admin/")) {
    if (!adminRoutes) {
      return sendJson(res, 503, { error: "ماژول امنیتی پنل مدیریت فعال نیست." });
    }
    const adminAuthPaths = new Set([
      "/api/admin/login",
      "/api/admin/logout",
      "/api/admin/me",
      "/api/admin/ladder-summary",
      "/api/admin/ladder-archives",
      "/api/admin/ladder/reset",
    ]);
    if (adminAuthPaths.has(urlPath)) {
      await adminRoutes.handleAdminApi(req, res, urlPath);
      return;
    }
    const handledLobby = await handleAdminLobbyRoutes(req, res, urlPath);
    if (handledLobby !== null) return;
    await adminRoutes.handleAdminApi(req, res, urlPath);
    return;
  }

  if (urlPath.startsWith("/api/")) {
    await handleApiRoute(req, res, urlPath);
    return;
  }

  serveStaticFile(req.url, res);
});

wss = new WebSocket.Server({ server });

function makeCode() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function send(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function makeUniqueDeck() {
  const deck = [];
  for (const suit of SUITS) {
    for (const rank of RANKS) {
      deck.push({ suit, rank, id: `${suit}_${rank}` });
    }
  }
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function powerOf(rule, rank) {
  if (rule === "nars") return NARS_RANK[rank] || rank;
  if (rule === "tak_nars") return TAK_NARS[rank] || rank;
  return rank;
}

function isNoCutRule(rule) {
  return rule === "nars" || rule === "tak_nars" || rule === "saras";
}

function buildSeatsForHost(host) {
  const seats = [null, null, null, null];
  const botSeats = Array.isArray(host.botSeats) ? host.botSeats : [];
  const botSet = new Set(botSeats);
  const botNames = Array.isArray(host.botNames) ? host.botNames : [];
  let botIdx = 0;

  for (const p of host.players) {
    const s = Math.max(0, Math.min(3, Number(p.seat) || 0));
    seats[s] = {
      seat: s,
      name: p.name,
      isBot: false,
      isAdmin: isAdminUser(p.name),
      ws: p.ws,
    };
  }

  for (let s = 0; s < 4; s++) {
    if (botSet.has(s) && !seats[s]) {
      seats[s] = {
        seat: s,
        name: botNames[botIdx] || `بات ${s + 1}`,
        isBot: true,
        isAdmin: false,
        ws: null,
      };
      botIdx++;
    }
  }

  for (let s = 0; s < 4; s++) {
    if (!seats[s]) {
      seats[s] = {
        seat: s,
        name: `صندلی ${s + 1}`,
        isBot: true,
        isAdmin: false,
        ws: null,
      };
    }
  }
  return seats;
}


function startAiHostMatch(room, host, ws, name, msg = {}) {
  const match = aiMatchEngine.createAiIsolatedMatch(room, host, ws, name, msg, {
    makeUniqueDeck,
    powerOf,
    defaultBotSeatsForCount,
    pickRandomBotNames,
    clearMatchTimer,
    cancelHostCleanup,
    broadcastMatchState,
    broadcastRoomState,
    send,
  });
  // After creating the isolated AI match, schedule the human/bot turn logic
  // (deadline + auto-pick) so the trump modal can open and the game progresses.
  if (match) {
    scheduleMatchBotIfNeeded(room, host);
  }
  return match;
}

function createMatchForHost(room, host, opts = {}) {
  const targetScore = [3, 5, 7].includes(Number(opts.targetScore)) ? Number(opts.targetScore) : 7;
  const turnSec = Math.max(3, Math.min(120, Number(opts.turnSec) || 30));
  const spRaw = opts.specials || {};
  const specials = {
    normal: spRaw.normal !== false,
    nars: spRaw.nars !== false,
    tak_nars: spRaw.tak_nars !== false,
    saras: spRaw.saras !== false,
  };
  if (!specials.normal && !specials.nars && !specials.tak_nars && !specials.saras) {
    specials.normal = true;
  }
  const seats = buildSeatsForHost(host);
  const initialHakem = Math.floor(Math.random() * 4);
  const match = {
    roomId: room.id,
    hostCode: host.code,
    targetScore,
    turnSec,
    turnDeadline: 0,
    specials,
    seats,
    teamA: 0,
    teamB: 0,
    hakem: initialHakem,
    phase: "trump",
    rule: "normal",
    trump: null,
    hands: [[], [], [], []],
    deckRest: [],
    trick: [],
    lead: null,
    turn: 0,
    tricksA: 0,
    tricksB: 0,
    tricksP: [0, 0, 0, 0],
    totalTricksP: [0, 0, 0, 0],
    winnerTeam: null,
    isKot: false,
    xpSummary: null,
    xpAwardedOnce: false,
    botProfiles: {},
    statusText: "۵ برگ پخش شد؛ حکم بزنید",
    botTimer: null,
  };
  host.match = match;
  dealMatchRound(room, host, match);
  return match;
}

const CANCEL_VOTES_REQUIRED = 3;
const LEAVE_PENALTY_POINTS = 50;

function applyLeaveMatchPenalty(room, host, leaverName) {
  if (!room || !host || !host.match) return;
  const match = host.match;
  if (match.phase === "ended" || match.penaltyAppliedOnce) return;
  match.penaltyAppliedOnce = true;
  match.phase = "ended";
  clearMatchTimer(match);

  const key = normalizeUserKey(leaverName);
  if (key) {
    withUsersLock(() => {
      const store = loadUsersStore();
      const user = store.users?.[key];
      if (user) {
        const ladders = ensureUserGameLadders(user);
        const hokm = ladders.hokm;
        hokm.points = (Number(hokm.points) || 1000) - LEAVE_PENALTY_POINTS;
        user.ladderPoints = hokm.points;
        saveUsersStore(store);
      }
    }).catch(() => {});
  }

  const payload = {
    type: "PLAYER_LEFT_PENALTY",
    roomId: room.id,
    hostCode: host.code,
    leftPlayer: leaverName,
    penalty: LEAVE_PENALTY_POINTS,
    pointsEarned: 0,
    xpEarned: 0,
  };

  for (const s of match.seats || []) {
    if (s && !s.isBot && s.ws && s.ws.readyState === WebSocket.OPEN) {
      send(s.ws, payload);
    }
  }
  for (const obs of host.observers || []) {
    if (obs && obs.ws && obs.ws.readyState === WebSocket.OPEN) {
      send(obs.ws, payload);
    }
  }
}

function clearMatchTimer(match) {
  if (match && match.botTimer) {
    clearTimeout(match.botTimer);
    match.botTimer = null;
  }
}

function closeHostNow(room, host) {
  if (!room || !host) return;
  const key = `${room.id}:${host.code}`;
  if (hostCleanupTimers.has(key)) {
    clearTimeout(hostCleanupTimers.get(key));
    hostCleanupTimers.delete(key);
  }
  clearMatchTimer(host.match);
  for (const obs of host.observers || []) {
    const obsMember = room.members.get(obs.ws);
    if (obsMember && obsMember.hostCode === host.code) {
      obsMember.hostCode = null;
    }
    send(obs.ws, {
      type: "KICKED_FROM_HOST",
      roomId: room.id,
      hostCode: host.code,
      reason: "هاست بسته شد.",
    });
  }
  deleteHostFromRoom(room, host.code);
  broadcastRoomState(room);
  broadcastLobbyRooms();
}

function scheduleHostCleanup(room, host, delayMs = 3000) {
  const key = `${room.id}:${host.code}`;
  if (hostCleanupTimers.has(key)) {
    clearTimeout(hostCleanupTimers.get(key));
  }
  const timer = setTimeout(() => {
    hostCleanupTimers.delete(key);
    const currentRoom = rooms.get(room.id);
    const currentHost = findHostInRoom(currentRoom, host.code);
    if (!currentHost) return;
    const hasConnectedPlayer = (currentHost.players || []).some(
      (p) => p && p.ws && p.ws.readyState === WebSocket.OPEN
    );
    const hasConnectedHuman = (currentHost.players || []).some(
      (p) => p && !p.isBot && p.ws && p.ws.readyState === WebSocket.OPEN
    );
    const ownerName = resolveHostOwnerKey(currentHost);
    const ownerStillSeated = ownerName && (currentHost.players || []).some(
      (p) => p && normalizeUserKey(p.name) === ownerName && p.ws && p.ws.readyState === WebSocket.OPEN
    );
    if (
      (currentHost.players || []).length === 0 ||
      !hasConnectedPlayer ||
      (!hasConnectedHuman && !ownerStillSeated)
    ) {
      closeHostNow(currentRoom, currentHost);
    }
  }, Math.max(1000, Number(delayMs) || 3000));
  hostCleanupTimers.set(key, timer);
}

function cancelHostCleanup(room, code) {
  const key = `${room.id}:${code}`;
  if (hostCleanupTimers.has(key)) {
    clearTimeout(hostCleanupTimers.get(key));
    hostCleanupTimers.delete(key);
  }
}

function chooseBotTrumpServer(match, hakem) {
  const h = match.hands[hakem] || [];
  const stats = {};
  for (const s of SUITS) stats[s] = { score: 0, count: 0 };
  for (const c of h) {
    const st = stats[c.suit];
    st.count++;
    st.score += c.rank >= 14 ? 5 : c.rank >= 13 ? 3.5 : c.rank >= 11 ? 2 : 1;
  }
  const bestSuit = SUITS.slice().sort((a, b) => (stats[b].score - stats[a].score) || (stats[b].count - stats[a].count))[0];
  if (match.specials.nars && h.some((c) => c.rank === 2) && (stats[bestSuit].score < 10 || !match.specials.normal)) {
    return { rule: "nars", suit: null };
  }
  if (match.specials.tak_nars && h.some((c) => c.rank === 14) && (stats[bestSuit].score < 10 || !match.specials.normal)) {
    return { rule: "tak_nars", suit: null };
  }
  if (match.specials.saras && !match.specials.normal) {
    return { rule: "saras", suit: null };
  }
  if (!match.specials.normal) {
    if (match.specials.nars) return { rule: "nars", suit: null };
    if (match.specials.tak_nars) return { rule: "tak_nars", suit: null };
    if (match.specials.saras) return { rule: "saras", suit: null };
  }
  return { rule: "normal", suit: bestSuit };
}

function allowedCardsServer(match, seat) {
  const hand = match.hands[seat] || [];
  if (!match.lead) return hand;
  const same = hand.filter((c) => c.suit === match.lead);
  return same.length ? same : hand;
}

function isTrickEntryBetterServer(match, cur, win) {
  if (!win) return true;
  if (isNoCutRule(match.rule)) {
    return (
      cur.card.suit === match.lead &&
      (win.card.suit !== match.lead ||
        powerOf(match.rule, cur.card.rank) > powerOf(match.rule, win.card.rank))
    );
  }
  const curIsTrump = cur.card.suit === match.trump;
  const winIsTrump = win.card.suit === match.trump;
  if (curIsTrump && !winIsTrump) return true;
  if (!curIsTrump && winIsTrump) return false;
  if (cur.card.suit !== win.card.suit) return false;
  return powerOf(match.rule, cur.card.rank) > powerOf(match.rule, win.card.rank);
}

function trickWinnerServer(match) {
  if (!match.trick.length) return null;
  let win = match.trick[0];
  for (let i = 1; i < match.trick.length; i++) {
    if (isTrickEntryBetterServer(match, match.trick[i], win)) {
      win = match.trick[i];
    }
  }
  return win;
}

function pickBotCardServer(match, seat) {
  const allow = allowedCardsServer(match, seat);
  if (!allow.length) return null;

  const byPowerAsc = (a, b) => powerOf(match.rule, a.rank) - powerOf(match.rule, b.rank);
  const noCut = isNoCutRule(match.rule);
  const isTrumpCard = (c) => !noCut && match.trump && c.suit === match.trump;

  const sortedAllow = allow.slice().sort((a, b) => {
    const aT = isTrumpCard(a) ? 1 : 0;
    const bT = isTrumpCard(b) ? 1 : 0;
    if (aT !== bT) return aT - bT;
    return byPowerAsc(a, b);
  });

  if (!match.trick.length) {
    const nonTrump = sortedAllow.filter((c) => !isTrumpCard(c));
    const pool = nonTrump.length ? nonTrump : sortedAllow;
    return pool[0];
  }

  const currentWin = trickWinnerServer(match);
  const partnerIsWinning = currentWin && currentWin.player % 2 === seat % 2;
  const partnerCutWithTrump =
    partnerIsWinning && !noCut && match.trump && currentWin.card.suit === match.trump;

  if (partnerIsWinning) {
    if (partnerCutWithTrump) {
      const nonTrump = allow.filter((c) => !isTrumpCard(c)).sort(byPowerAsc);
      return (nonTrump.length ? nonTrump : allow.slice().sort(byPowerAsc))[0];
    }
    const sameSuit = allow.filter((c) => c.suit === match.lead).sort(byPowerAsc);
    if (sameSuit.length) return sameSuit[0];
    const nonTrump = allow.filter((c) => !isTrumpCard(c)).sort(byPowerAsc);
    return (nonTrump.length ? nonTrump : allow.slice().sort(byPowerAsc))[0];
  }

  const winningCandidates = allow.filter((c) =>
    isTrickEntryBetterServer(match, { player: seat, card: c }, currentWin)
  );

  if (winningCandidates.length) {
    winningCandidates.sort((a, b) => {
      const aT = isTrumpCard(a) ? 1 : 0;
      const bT = isTrumpCard(b) ? 1 : 0;
      if (aT !== bT) return aT - bT;
      return byPowerAsc(a, b);
    });
    return winningCandidates[0];
  }

  const nonTrump = allow.filter((c) => !isTrumpCard(c)).sort(byPowerAsc);
  return (nonTrump.length ? nonTrump : allow.slice().sort(byPowerAsc))[0];
}

function buildPublicMatchPayload(room, host, seatIndex, role = "player") {
  const match = host.match;
  const publicSeats = match.seats.map((s) => ({
    seat: s.seat,
    name: s.name,
    isBot: s.isBot,
    isAdmin: s.isAdmin,
    handCount: (match.hands[s.seat] || []).length,
    connected: s.isBot ? true : Boolean(s.ws && s.ws.readyState === WebSocket.OPEN),
  }));

  const isObserver = role === "observer";
  const myHand = isObserver ? [] : (match.hands[seatIndex] || []);
  const isMyTurn = !isObserver && match.phase === "playing" && match.turn === seatIndex && match.trick.length < 4;
  const playableIds = isMyTurn ? allowedCardsServer(match, seatIndex).map((c) => c.id) : [];

  return {
    type: "MATCH_STATE",
    roomId: room.id,
    hostCode: host.code,
    role,
    mySeat: isObserver ? -1 : seatIndex,
    state: {
      phase: match.phase,
      targetScore: match.targetScore,
      turnSec: match.turnSec,
      turnDeadline: match.turnDeadline || 0,
      specials: match.specials,
      seats: publicSeats,
      myHand,
      playableIds,
      teamA: match.teamA,
      teamB: match.teamB,
      hakem: match.hakem,
      rule: match.rule,
      trump: match.trump,
      trick: match.trick,
      lead: match.lead,
      turn: match.turn,
      tricksA: match.tricksA,
      tricksB: match.tricksB,
      tricksP: match.tricksP,
      totalTricksP: match.totalTricksP || [0, 0, 0, 0],
      winnerTeam: match.winnerTeam,
      isKot: Boolean(match.isKot),
      xpSummary: match.xpSummary || null,
      statusText: match.statusText,
      observersCount: (host.observers || []).length,
      cancelVotesCount: (match.cancelVotes && match.cancelVotes.size) || 0,
      cancelVotesRequired: CANCEL_VOTES_REQUIRED,
      cancelVotesSeats: (host.players || []).filter((p) => match.cancelVotes && match.cancelVotes.has(normalizeUserKey(p.name))).map((p) => Number(p.seat)),
    },
  };
}

function sendMatchStateToSeat(room, host, seatObj) {
  const match = host.match;
  if (!match || seatObj.isBot || !seatObj.ws || seatObj.ws.readyState !== WebSocket.OPEN) return;
  send(seatObj.ws, buildMatchPayloadFor(room, host, seatObj.seat, "player"));
}

function broadcastMatchState(room, host) {
  const match = host.match;
  if (!match) return;
  for (const s of match.seats) {
    sendMatchStateToSeat(room, host, s);
  }
  for (const obs of host.observers || []) {
    if (obs.ws && obs.ws.readyState === WebSocket.OPEN) {
      send(obs.ws, buildMatchPayloadFor(room, host, -1, "observer"));
    }
  }
}

function scheduleMatchBotIfNeeded(room, host) {
  const match = host.match;
  if (!match || match.phase === "ended") return;
  clearMatchTimer(match);

  if (match.phase === "trump") {
    const hakemSeat = match.seats[match.hakem];
    if (!hakemSeat) return;
    if (hakemSeat.isBot) {
      match.turnDeadline = 0;
      match.botTimer = setTimeout(() => {
        if (!host.match || host.match !== match || match.phase !== "trump") return;
        const pick = chooseBotTrumpServer(match, match.hakem);
        applyTrumpPick(room, host, match.hakem, pick.rule, pick.suit);
      }, 650);
    } else {
      const delayMs = Math.max(3000, (Number(match.turnSec) || 30) * 1000);
      match.turnDeadline = Date.now() + delayMs;
      broadcastMatchState(room, host);
      match.botTimer = setTimeout(() => {
        if (!host.match || host.match !== match || match.phase !== "trump") return;
        const pick = chooseBotTrumpServer(match, match.hakem);
        applyTrumpPick(room, host, match.hakem, pick.rule, pick.suit);
      }, delayMs);
    }
    return;
  }

  if (match.phase === "playing") {
    const curSeat = match.seats[match.turn];
    const curHand = match.hands[match.turn] || [];
    if (!curSeat || curHand.length === 0) return;

    const autoPlayTurn = () => {
      if (!host.match || host.match !== match || match.phase !== "playing") return;
      if (!match.hands[match.turn] || match.hands[match.turn].length === 0) return;
      const card = pickBotCardServer(match, match.turn);
      if (card) applyPlayCard(room, host, match.turn, card.id);
    };

    if (curSeat.isBot) {
      match.turnDeadline = 0;
      match.botTimer = setTimeout(autoPlayTurn, 500);
    } else {
      const delayMs = Math.max(3000, (Number(match.turnSec) || 30) * 1000);
      match.turnDeadline = Date.now() + delayMs;
      broadcastMatchState(room, host);
      match.botTimer = setTimeout(autoPlayTurn, delayMs);
    }
  }
}

function dealMatchRound(room, host, match) {
  clearMatchTimer(match);
  const deck = makeUniqueDeck();
  match.hands = [deck.slice(0, 5), deck.slice(5, 10), deck.slice(10, 15), deck.slice(15, 20)];
  match.deckRest = deck.slice(20, 52);
  match.rule = "normal";
  match.trump = null;
  match.trick = [];
  match.lead = null;
  match.tricksA = 0;
  match.tricksB = 0;
  match.tricksP = [0, 0, 0, 0];
  match.phase = "trump";
  match.turn = match.hakem;
  match.turnDeadline = 0;
  const hakemName = match.seats[match.hakem]?.name || "حاکم";
  match.statusText = `حاکم این دست: ${hakemName} · ۵ برگ پخش شد؛ حکم بزنید`;
  broadcastMatchState(room, host);
  scheduleMatchBotIfNeeded(room, host);
}

function applyTrumpPick(room, host, seat, rule, suit) {
  const match = host.match;
  if (!match || match.phase !== "trump") return;
  if (match.hakem !== seat) return;

  const validRule = ["normal", "nars", "tak_nars", "saras"].includes(rule) ? rule : "normal";
  if (validRule === "normal" && !match.specials.normal) return;
  if (validRule === "nars" && !match.specials.nars) return;
  if (validRule === "tak_nars" && !match.specials.tak_nars) return;
  if (validRule === "saras" && !match.specials.saras) return;

  match.rule = validRule;
  match.trump = validRule === "normal" && SUITS.includes(suit) ? suit : null;

  for (let i = 0; i < 4; i++) {
    const extra = match.deckRest.splice(0, 8);
    match.hands[i] = match.hands[i].concat(extra).sort((a, b) => {
      return (SUITS.indexOf(a.suit) - SUITS.indexOf(b.suit)) || (powerOf(match.rule, a.rank) - powerOf(match.rule, b.rank));
    });
  }

  match.phase = "playing";
  match.turn = match.hakem;
  match.turnDeadline = 0;
  match.statusText = `نوبت ${match.seats[match.turn]?.name || "بازیکن"}`;
  broadcastMatchState(room, host);
  scheduleMatchBotIfNeeded(room, host);
}

function applyPlayCard(room, host, seat, cardId) {
  const match = host.match;
  if (!match || match.phase !== "playing" || match.turn !== seat) return;
  if (match.trick.length >= 4) return;

  const allow = allowedCardsServer(match, seat);
  const idx = match.hands[seat].findIndex((c) => c.id === cardId);
  if (idx === -1 || !allow.some((c) => c.id === cardId)) return;

  const [card] = match.hands[seat].splice(idx, 1);
  if (!match.lead) match.lead = card.suit;
  match.trick.push({ player: seat, card });
  match.turnDeadline = 0;

  if (match.trick.length < 4) {
    match.turn = (match.turn + 1) % 4;
    match.statusText = `نوبت ${match.seats[match.turn]?.name || "بازیکن"}`;
    broadcastMatchState(room, host);
    scheduleMatchBotIfNeeded(room, host);
    return;
  }

  broadcastMatchState(room, host);
  clearMatchTimer(match);
  match.botTimer = setTimeout(async () => {
    if (!host.match || host.match !== match || match.trick.length < 4) return;
    const win = trickWinnerServer(match);
    match.tricksP[win.player]++;
    match.totalTricksP = match.totalTricksP || [0, 0, 0, 0];
    match.totalTricksP[win.player] = (match.totalTricksP[win.player] || 0) + 1;
    if (win.player % 2 === 0) match.tricksA++;
    else match.tricksB++;
    match.trick = [];
    match.lead = null;

    const totalTricks = match.tricksA + match.tricksB;
    if (match.tricksA >= 7 || match.tricksB >= 7 || totalTricks >= 13) {
      const ht = match.hakem % 2 === 0;
      const teamAWonRound =
        match.tricksA >= 7 ? true :
        match.tricksB >= 7 ? false :
        match.tricksA >= match.tricksB;

      let roundKot = false;
      if (teamAWonRound) {
        roundKot = match.tricksB === 0;
        match.teamA += !ht ? (roundKot ? 3 : 1) : (roundKot ? 2 : 1);
        if (!ht) match.hakem = (match.hakem + 1) % 4;
      } else {
        roundKot = match.tricksA === 0;
        match.teamB += ht ? (roundKot ? 3 : 1) : (roundKot ? 2 : 1);
        if (ht) match.hakem = (match.hakem + 1) % 4;
      }

      if (match.teamA >= match.targetScore || match.teamB >= match.targetScore) {
        match.phase = "ended";
        match.winnerTeam = match.teamA >= match.targetScore ? "A" : "B";
        match.isKot = false;
        match.turnDeadline = 0;
        match.xpSummary = await awardMatchXpToSeats(match, match.winnerTeam, false);
        saveMatchHistoryRecords(room, host, match, match.xpSummary).catch(() => {});
        match.statusText = match.winnerTeam === "A" ? "تیم شما برنده شد" : "تیم حریف برنده شد";
        broadcastMatchState(room, host);
        broadcastRoomState(room);
        return;
      }
      dealMatchRound(room, host, match);
      return;
    }

    match.turn = win.player;
    match.statusText = `نوبت ${match.seats[match.turn]?.name || "بازیکن"}`;
    broadcastMatchState(room, host);
    scheduleMatchBotIfNeeded(room, host);
  }, 650);
}


// ===================== HOKM 2-PLAYER ENGINE (isolated game: "hokm2") =====================
const HOKM2_CANCEL_VOTES_REQUIRED = 2;

function isHokm2Host(host) {
  return Boolean(host && host.game === "hokm2");
}

function buildSeatsForHost2(host) {
  const seats = [null, null];
  const botSeats = Array.isArray(host.botSeats) ? host.botSeats : [];
  const botNames = Array.isArray(host.botNames) ? host.botNames : [];
  for (const p of host.players || []) {
    const s = Number(p.seat);
    if (!Number.isInteger(s) || s < 0 || s > 1 || seats[s]) continue;
    seats[s] = { seat: s, name: p.name, isBot: false, isAdmin: isAdminUser(p.name), ws: p.ws || null };
  }
  let botIdx = 0;
  for (let s = 0; s < 2; s++) {
    if (seats[s]) continue;
    if (botSeats.includes(s)) {
      seats[s] = { seat: s, name: botNames[botIdx++] || `بات ${s + 1}`, isBot: true, isAdmin: false, ws: null };
    }
  }
  for (let s = 0; s < 2; s++) {
    if (!seats[s]) seats[s] = { seat: s, name: `بازیکن ${s + 1}`, isBot: true, isAdmin: false, ws: null };
  }
  return seats;
}

function refreshMatchSeatsForHost(host) {
  if (!host || !host.match) return;
  if (host.match.game === "hokm2") host.match.seats = buildSeatsForHost2(host);
  else host.match.seats = buildSeatsForHost(host);
}

function buildMatchPayloadFor(room, host, seatIndex, role) {
  const match = host && host.match;
  if (match && match.game === "hokm2") return buildHokm2PublicPayload(room, host, seatIndex, role || "player");
  return buildPublicMatchPayload(room, host, seatIndex, role || "player");
}

function hokm2BotDelayMs(kind) {
  if (kind === "trump") return 1000;
  if (kind === "discard") return 800;
  if (kind === "draft_choose") return 750;
  if (kind === "draft_last") return 1200;
  return 850;
}

function setHokm2Pending(match, kind, seat) {
  match.pendingKind = kind;
  match.pendingSeat = typeof seat === "number" ? seat : null;
  if (typeof seat === "number") match.turn = seat;
}

function createHokm2Match(room, host, opts = {}) {
  const targetScore = [3, 5, 7].includes(Number(opts.targetScore)) ? Number(opts.targetScore) : 7;
  const turnSec = Math.max(3, Math.min(120, Number(opts.turnSec) || 30));
  const first = hokm2Core.decideFirstHakem();
  const match = {
    game: "hokm2",
    roomId: room.id,
    hostCode: host.code,
    targetScore,
    turnSec,
    turnDeadline: 0,
    seats: buildSeatsForHost2(host),
    rounds: [0, 0],
    teamA: 0,
    teamB: 0,
    hakem: first.hakem,
    firstHakemDraw: first.cards,
    roundNumber: 0,
    phase: "trump",
    rule: "normal",
    trump: null,
    hands: [[], []],
    bank: [],
    discards: [[], []],
    discardsSubmitted: [false, false],
    draftedCount: [0, 0],
    trick: [],
    lead: null,
    turn: first.hakem,
    tricksP: [0, 0],
    totalTricksP: [0, 0],
    roundHistory: [],
    roundWinner: null,
    draft: { step: null, pendingSeat: null, pendingFirst: null, turnsDone: 0, lastResult: null },
    pendingKind: "trump",
    pendingSeat: first.hakem,
    winnerTeam: null,
    isKot: false,
    xpSummary: null,
    xpAwardedOnce: false,
    penaltyAppliedOnce: false,
    botProfiles: {},
    cancelVotes: new Set(),
    statusText: "",
    botTimer: null,
  };
  clearMatchTimer(host.match);
  host.match = match;
  startHokm2Round(room, host, match);
  return match;
}

function startHokm2Round(room, host, match) {
  clearMatchTimer(match);
  const deck = hokm2Core.makeDeck();
  const dealt = hokm2Core.dealInitial(deck);
  match.roundNumber = (Number(match.roundNumber) || 0) + 1;
  match.hands = dealt.hands;
  match.bank = dealt.bank;
  match.discards = [[], []];
  match.discardsSubmitted = [false, false];
  match.draftedCount = [0, 0];
  match.phase = "trump";
  match.rule = "normal";
  match.trump = null;
  match.trick = [];
  match.lead = null;
  match.tricksP = [0, 0];
  match.roundWinner = null;
  match.turnDeadline = 0;
  match.draft = { step: null, pendingSeat: null, pendingFirst: null, turnsDone: 0, lastResult: null };
  setHokm2Pending(match, "trump", match.hakem);
  const hakemName = (match.seats[match.hakem] && match.seats[match.hakem].name) || "حاکم";
  if (match.roundNumber === 1 && Array.isArray(match.firstHakemDraw) && match.firstHakemDraw.length === 2) {
    const seat0Name = (match.seats[0] && match.seats[0].name) || "بازیکن ۱";
    const seat1Name = (match.seats[1] && match.seats[1].name) || "بازیکن ۲";
    match.statusText = `قرعه حکم: ${seat0Name} «${hokm2Core.cardLabel(match.firstHakemDraw[0])}» و ${seat1Name} «${hokm2Core.cardLabel(match.firstHakemDraw[1])}» — ${hakemName} حاکم شد · ۵ برگ پخش شد؛ حکم را انتخاب کند`;
  } else {
    match.statusText = `راند ${match.roundNumber} · حاکم: ${hakemName} · ۵ برگ پخش شد؛ حکم را انتخاب کند`;
  }
  broadcastMatchState(room, host);
  scheduleHokm2BotIfNeeded(room, host);
}

function applyHokm2TrumpPick(room, host, seat, suit) {
  const match = host.match;
  if (!match || match.game !== "hokm2" || match.phase !== "trump") return;
  if (match.pendingKind !== "trump" || match.pendingSeat !== seat || match.hakem !== seat) return;
  if (!hokm2Core.SUITS.includes(suit)) return;
  match.trump = suit;
  match.rule = "normal";
  match.phase = "discard";
  match.discards = [[], []];
  match.discardsSubmitted = [false, false];
  match.turnDeadline = 0;
  setHokm2Pending(match, "discard", match.hakem);
  const hakemName = (match.seats[match.hakem] && match.seats[match.hakem].name) || "حاکم";
  match.statusText = `حکم: ${hokm2Core.SUIT_NAME[suit] || suit} · ${hakemName} باید ۲ کارت از ۵ برگ خود را پشت‌رو کنار بگذارد`;
  broadcastMatchState(room, host);
  scheduleHokm2BotIfNeeded(room, host);
}

function applyHokm2Discard(room, host, seat, cardIds) {
  const match = host.match;
  if (!match || match.game !== "hokm2" || match.phase !== "discard") return;
  if (match.pendingKind !== "discard" || match.pendingSeat !== seat) return;
  if (!Array.isArray(cardIds) || cardIds.length !== hokm2Core.DISCARD_COUNT) return;
  const hand = match.hands[seat] || [];
  if (hand.length !== hokm2Core.INITIAL_HAND_SIZE) return;
  const uniqIds = Array.from(new Set(cardIds.map((id) => String(id))));
  if (uniqIds.length !== hokm2Core.DISCARD_COUNT) return;
  const picked = [];
  for (const id of uniqIds) {
    const card = hand.find((c) => c.id === id);
    if (!card) return;
    picked.push(card);
  }
  match.hands[seat] = hand.filter((c) => !uniqIds.includes(c.id));
  match.discards[seat] = picked;
  match.discardsSubmitted[seat] = true;
  const other = 1 - seat;
  if (!match.discardsSubmitted[other]) {
    match.turnDeadline = 0;
    setHokm2Pending(match, "discard", other);
    const seatName = (match.seats[seat] && match.seats[seat].name) || "بازیکن";
    const otherName = (match.seats[other] && match.seats[other].name) || "بازیکن";
    match.statusText = `${seatName} ۲ کارت را کنار گذاشت (پنهان) · ${otherName} باید ۲ کارت از ۵ برگ خود را کنار بگذارد`;
    broadcastMatchState(room, host);
    scheduleHokm2BotIfNeeded(room, host);
    return;
  }
  match.phase = "draft";
  match.draft = { step: null, pendingSeat: null, pendingFirst: null, turnsDone: 0, lastResult: null };
  beginHokm2DraftTurn(room, host, match);
}

function beginHokm2DraftTurn(room, host, match) {
  match.turnDeadline = 0;
  const bank = match.bank || (match.bank = []);
  if (bank.length === 0) {
    startHokm2Playing(room, host, match);
    return;
  }
  match.draft = match.draft || { step: null, pendingSeat: null, pendingFirst: null, turnsDone: 0, lastResult: null };
  if (bank.length <= 2) {
    match.draft.step = "last_two";
    match.draft.pendingFirst = null;
    match.draft.pendingSeat = match.hakem;
    match.draft.lastResult = null;
    setHokm2Pending(match, "draft_last", match.hakem);
    const hakemName = (match.seats[match.hakem] && match.seats[match.hakem].name) || "حاکم";
    match.statusText = `دو کارت آخر بانک: ${hakemName} (حاکم) هر دو را می‌بیند و هر دو را کنار می‌گذارد`;
    broadcastMatchState(room, host);
    scheduleHokm2BotIfNeeded(room, host);
    return;
  }
  const turnSeat = (Number(match.draft.turnsDone) || 0) % 2 === 0 ? match.hakem : (1 - match.hakem);
  match.draft.pendingFirst = bank.shift();
  match.draft.step = "choose";
  match.draft.pendingSeat = turnSeat;
  match.draft.lastResult = null;
  setHokm2Pending(match, "draft_choose", turnSeat);
  const turnName = (match.seats[turnSeat] && match.seats[turnSeat].name) || "بازیکن";
  match.statusText = `نوبت انتخاب ${turnName}: کارت اول بانک را ببیند (بانک: ${bank.length + 1} برگ · برداشت‌شده: ${match.draftedCount[0] || 0} و ${match.draftedCount[1] || 0})`;
  broadcastMatchState(room, host);
  scheduleHokm2BotIfNeeded(room, host);
}

function applyHokm2DraftChoice(room, host, seat, choice) {
  const match = host.match;
  if (!match || match.game !== "hokm2" || match.phase !== "draft") return;
  const d = match.draft || {};
  if (d.step !== "choose" || d.pendingSeat !== seat) return;
  const first = d.pendingFirst;
  if (!first) return;
  if (choice !== "keep" && choice !== "pass") return;
  const bank = match.bank || (match.bank = []);
  if (bank.length < 1) return;
  const second = bank.shift();
  let result;
  if (choice === "keep") {
    match.hands[seat] = hokm2Core.sortHand((match.hands[seat] || []).concat([first]));
    match.discards[seat] = (match.discards[seat] || []).concat([second]);
    result = { seat, mode: "keep", taken: first };
  } else {
    match.hands[seat] = hokm2Core.sortHand((match.hands[seat] || []).concat([second]));
    match.discards[seat] = (match.discards[seat] || []).concat([first]);
    result = { seat, mode: "pass", taken: second };
  }
  match.draftedCount = Array.isArray(match.draftedCount) ? match.draftedCount : [0, 0];
  match.draftedCount[seat] = (Number(match.draftedCount[seat]) || 0) + 1;
  d.pendingFirst = null;
  d.step = null;
  d.pendingSeat = null;
  d.turnsDone = (Number(d.turnsDone) || 0) + 1;
  d.lastResult = result;
  const seatName = (match.seats[seat] && match.seats[seat].name) || "بازیکن";
  const base = choice === "keep"
    ? `${seatName} کارت اول را نگه داشت و کارت دوم را کنار گذاشت`
    : `${seatName} کارت اول را رد کرد و کارت دوم را کور برداشت`;
  if (bank.length <= 2) {
    match.statusText = base;
    beginHokm2DraftTurn(room, host, match);
    return;
  }
  const nextSeat = 1 - seat;
  const nextName = (match.seats[nextSeat] && match.seats[nextSeat].name) || "بازیکن";
  match.statusText = `${base} · نوبت ${nextName} (بانک: ${bank.length} برگ)`;
  beginHokm2DraftTurn(room, host, match);
}

function applyHokm2DraftDiscardLast(room, host, seat) {
  const match = host.match;
  if (!match || match.game !== "hokm2" || match.phase !== "draft") return;
  const d = match.draft || {};
  if (d.step !== "last_two" || d.pendingSeat !== seat || seat !== match.hakem) return;
  const bank = match.bank || [];
  if (bank.length !== 2) return;
  const cards = bank.splice(0, 2);
  match.discards[seat] = (match.discards[seat] || []).concat(cards);
  d.step = null;
  d.pendingSeat = null;
  d.pendingFirst = null;
  d.lastResult = { seat, mode: "last_two", cards };
  const seatName = (match.seats[seat] && match.seats[seat].name) || "حاکم";
  match.statusText = `${seatName} (حاکم) دو کارت آخر بانک را دید و هر دو را کنار گذاشت`;
  beginHokm2DraftTurn(room, host, match);
}

function startHokm2Playing(room, host, match) {
  match.phase = "playing";
  match.rule = "normal";
  match.trick = [];
  match.lead = null;
  match.tricksP = [0, 0];
  match.roundWinner = null;
  match.turnDeadline = 0;
  if (match.draft) {
    match.draft.step = null;
    match.draft.pendingSeat = null;
    match.draft.pendingFirst = null;
  }
  setHokm2Pending(match, "playing", match.hakem);
  const hakemName = (match.seats[match.hakem] && match.seats[match.hakem].name) || "حاکم";
  match.statusText = `راند ${match.roundNumber} شروع شد · ${hakemName} (حاکم) اول بازی می‌کند`;
  broadcastMatchState(room, host);
  scheduleHokm2BotIfNeeded(room, host);
}

function applyHokm2PlayCard(room, host, seat, cardId) {
  const match = host.match;
  if (!match || match.game !== "hokm2" || match.phase !== "playing") return;
  if (match.pendingKind !== "playing" || match.pendingSeat !== seat || match.turn !== seat) return;
  if ((match.trick || []).length >= 2) return;
  const hand = match.hands[seat] || [];
  const allow = hokm2Core.allowedCards(hand, match.lead);
  const idx = hand.findIndex((c) => c.id === cardId);
  if (idx === -1 || !allow.some((c) => c.id === cardId)) return;
  const [card] = hand.splice(idx, 1);
  if (!match.lead) match.lead = card.suit;
  match.trick.push({ player: seat, card });
  match.turnDeadline = 0;
  if (match.trick.length < 2) {
    const nextSeat = 1 - seat;
    setHokm2Pending(match, "playing", nextSeat);
    const nextName = (match.seats[nextSeat] && match.seats[nextSeat].name) || "بازیکن";
    match.statusText = `نوبت ${nextName} · دست‌ها: ${match.tricksP[0]} - ${match.tricksP[1]}`;
    broadcastMatchState(room, host);
    scheduleHokm2BotIfNeeded(room, host);
    return;
  }
  match.pendingKind = "trick_wait";
  match.pendingSeat = null;
  broadcastMatchState(room, host);
  clearMatchTimer(match);
  match.botTimer = setTimeout(async () => {
    if (!host.match || host.match !== match || match.phase !== "playing" || match.trick.length < 2) return;
    const win = hokm2Core.trickWinner(match.trick, match.lead, match.trump);
    if (!win) return;
    const winnerSeat = Number(win.player);
    match.tricksP = Array.isArray(match.tricksP) ? match.tricksP : [0, 0];
    match.tricksP[winnerSeat] = (Number(match.tricksP[winnerSeat]) || 0) + 1;
    match.totalTricksP = Array.isArray(match.totalTricksP) ? match.totalTricksP : [0, 0];
    match.totalTricksP[winnerSeat] = (Number(match.totalTricksP[winnerSeat]) || 0) + 1;
    match.trick = [];
    match.lead = null;
    match.turnDeadline = 0;
    const winnerName = (match.seats[winnerSeat] && match.seats[winnerSeat].name) || "بازیکن";

    if (match.tricksP[winnerSeat] >= hokm2Core.TRICKS_TO_WIN_ROUND) {
      match.pendingKind = "round_wait";
      match.pendingSeat = null;
      match.rounds = Array.isArray(match.rounds) ? match.rounds : [0, 0];
      match.rounds[winnerSeat] = (Number(match.rounds[winnerSeat]) || 0) + 1;
      match.teamA = match.rounds[0];
      match.teamB = match.rounds[1];
      match.roundWinner = winnerSeat;
      match.roundHistory = (Array.isArray(match.roundHistory) ? match.roundHistory : []).concat([{
        round: match.roundNumber || 1,
        winnerSeat,
        winnerName,
        tricks: [Number(match.tricksP[0]) || 0, Number(match.tricksP[1]) || 0],
      }]);
      const target = Number(match.targetScore) || 7;
      if (match.rounds[winnerSeat] >= target) {
        match.phase = "ended";
        match.winnerTeam = winnerSeat === 0 ? "A" : "B";
        match.isKot = false;
        match.pendingKind = "ended";
        match.pendingSeat = null;
        match.statusText = `${winnerName} برنده مسابقه شد (${match.rounds[0]} - ${match.rounds[1]})`;
        clearMatchTimer(match);
        try {
          match.xpSummary = await awardMatchXpToSeats(match, match.winnerTeam, false);
          saveMatchHistoryRecords(room, host, match, match.xpSummary).catch(() => {});
        } catch (err) {
          console.error("hokm2 award failed:", err && err.message);
        }
        broadcastMatchState(room, host);
        broadcastRoomState(room);
        return;
      }
      match.hakem = winnerSeat;
      match.statusText = `${winnerName} راند ${match.roundNumber} را برد (${match.tricksP[0]} - ${match.tricksP[1]}) · امتیاز راندها: ${match.rounds[0]} - ${match.rounds[1]}`;
      broadcastMatchState(room, host);
      broadcastRoomState(room);
      clearMatchTimer(match);
      match.botTimer = setTimeout(() => {
        if (!host.match || host.match !== match || match.phase !== "playing") return;
        startHokm2Round(room, host, match);
      }, hokm2Core.ROUND_END_PAUSE_MS);
      return;
    }

    setHokm2Pending(match, "playing", winnerSeat);
    match.statusText = `${winnerName} دست را برد · نوبت ${winnerName} · دست‌ها: ${match.tricksP[0]} - ${match.tricksP[1]}`;
    broadcastMatchState(room, host);
    scheduleHokm2BotIfNeeded(room, host);
  }, hokm2Core.TRICK_RESOLVE_MS);
}

function scheduleHokm2BotIfNeeded(room, host) {
  const match = host && host.match;
  if (!match || match.game !== "hokm2" || match.phase === "ended") return;
  clearMatchTimer(match);
  const kind = match.pendingKind;
  if (kind === "trick_wait" || kind === "round_wait" || kind === "ended") return;
  const seat = match.pendingSeat;
  if (typeof seat !== "number") return;
  const seatObj = match.seats && match.seats[seat];
  if (!seatObj) return;
  const delayMs = seatObj.isBot ? hokm2BotDelayMs(kind) : Math.max(3000, (Number(match.turnSec) || 30) * 1000);
  const run = () => {
    if (!host.match || host.match !== match || match.phase === "ended") return;
    if (match.pendingSeat !== seat || match.pendingKind !== kind) return;
    if (kind === "trump") {
      const suit = hokm2Core.botChooseTrump(match.hands[seat] || []);
      applyHokm2TrumpPick(room, host, seat, suit);
    } else if (kind === "discard") {
      const hand = match.hands[seat] || [];
      const idxs = hokm2Core.botDiscardIndices(hand, match.trump);
      const ids = idxs.map((i) => hand[i]).filter(Boolean).map((c) => c.id);
      applyHokm2Discard(room, host, seat, ids);
    } else if (kind === "draft_choose") {
      const first = (match.draft && match.draft.pendingFirst) || null;
      const firstCardArg = first || hokm2Core.makeCard("spade", 2);
      const pick = first ? hokm2Core.botDraftChoice({ hand: match.hands[seat] || [], firstCard: firstCardArg, trump: match.trump }) : "keep";
      applyHokm2DraftChoice(room, host, seat, pick);
    } else if (kind === "draft_last") {
      applyHokm2DraftDiscardLast(room, host, seat);
    } else if (kind === "playing") {
      const card = hokm2Core.botPlayCard({
        hand: match.hands[seat] || [],
        lead: match.lead,
        trick: match.trick || [],
        trump: match.trump,
      });
      if (card) applyHokm2PlayCard(room, host, seat, card.id);
    }
  };
  if (seatObj.isBot) {
    match.turnDeadline = 0;
    broadcastMatchState(room, host);
    match.botTimer = setTimeout(run, delayMs);
  } else {
    match.turnDeadline = Date.now() + delayMs;
    broadcastMatchState(room, host);
    match.botTimer = setTimeout(run, delayMs);
  }
}

function buildHokm2PublicPayload(room, host, seatIndex, role = "player") {
  const match = host.match;
  const isObserver = role === "observer";
  const viewerSeat = isObserver ? -1 : seatIndex;
  const publicSeats = (match.seats || []).map((s) => ({
    seat: s.seat,
    name: s.name,
    isBot: s.isBot,
    isAdmin: s.isAdmin,
    handCount: ((match.hands && match.hands[s.seat]) || []).length,
    connected: s.isBot ? true : Boolean(s.ws && s.ws.readyState === WebSocket.OPEN),
  }));
  const myHand = isObserver ? [] : ((match.hands && match.hands[seatIndex]) || []);
  const isMyPlayTurn = !isObserver && match.phase === "playing" && match.pendingKind === "playing" &&
    match.pendingSeat === seatIndex && (match.trick || []).length < 2;
  const playableIds = isMyPlayTurn ? hokm2Core.allowedCards(myHand, match.lead).map((c) => c.id) : [];
  const d = match.draft || {};
  let draftPeek = null;
  if (!isObserver && d.pendingSeat === viewerSeat) {
    if (d.step === "choose" && d.pendingFirst) draftPeek = { step: "choose", card: d.pendingFirst };
    else if (d.step === "last_two" && Array.isArray(match.bank) && match.bank.length >= 2) draftPeek = { step: "last_two", cards: match.bank.slice(0, 2) };
  }
  const lastRes = d.lastResult || null;
  let myLastDraftCard = null;
  if (!isObserver && lastRes && lastRes.seat === viewerSeat && lastRes.taken) myLastDraftCard = lastRes.taken;
  return {
    type: "MATCH_STATE",
    roomId: room.id,
    hostCode: host.code,
    role,
    mySeat: isObserver ? -1 : seatIndex,
    state: {
      game: "hokm2",
      phase: match.phase,
      roundNumber: Number(match.roundNumber) || 1,
      targetScore: match.targetScore,
      turnSec: match.turnSec,
      turnDeadline: match.turnDeadline || 0,
      specials: null,
      seats: publicSeats,
      myHand,
      playableIds,
      rounds: Array.isArray(match.rounds) ? match.rounds.slice() : [0, 0],
      teamA: match.rounds ? Number(match.rounds[0]) || 0 : 0,
      teamB: match.rounds ? Number(match.rounds[1]) || 0 : 0,
      hakem: match.hakem,
      rule: "normal",
      trump: match.trump,
      trick: match.trick || [],
      lead: match.lead,
      turn: match.turn,
      pendingSeat: typeof match.pendingSeat === "number" ? match.pendingSeat : -1,
      pendingKind: match.pendingKind || "",
      tricksP: Array.isArray(match.tricksP) ? match.tricksP.slice() : [0, 0],
      totalTricksP: Array.isArray(match.totalTricksP) ? match.totalTricksP.slice() : [0, 0],
      roundWinner: match.roundWinner == null ? null : match.roundWinner,
      roundHistory: Array.isArray(match.roundHistory) ? match.roundHistory.slice(-8) : [],
      discard: {
        pendingSeat: match.phase === "discard" && typeof match.pendingSeat === "number" ? match.pendingSeat : -1,
        submitted: Array.isArray(match.discardsSubmitted) ? match.discardsSubmitted.slice() : [false, false],
      },
      draft: {
        step: d.step || null,
        pendingSeat: typeof d.pendingSeat === "number" ? d.pendingSeat : -1,
        turnsDone: Number(d.turnsDone) || 0,
        picked: Array.isArray(match.draftedCount) ? match.draftedCount.slice() : [0, 0],
        bankRemaining: match.phase === "draft" ? ((match.bank || []).length + (d.step === "choose" ? 1 : 0)) : 0,
        peek: draftPeek,
        lastEvent: lastRes ? { seat: lastRes.seat, mode: lastRes.mode } : null,
        myLastDraftCard,
      },
      winnerTeam: match.winnerTeam,
      isKot: false,
      xpSummary: match.xpSummary || null,
      statusText: match.statusText,
      observersCount: (host.observers || []).length,
      cancelVotesCount: (match.cancelVotes && match.cancelVotes.size) || 0,
      cancelVotesRequired: HOKM2_CANCEL_VOTES_REQUIRED,
      cancelVotesSeats: (host.players || [])
        .filter((p) => match.cancelVotes && match.cancelVotes.has(normalizeUserKey(p.name)))
        .map((p) => Number(p.seat)),
    },
  };
}

function isRoomAiMode(room) {
  if (!room) return false;
  return Boolean(room.isAiRoom) || /\bai\b/i.test(String(room.id || "") + " " + String(room.name || ""));
}
function getHostStore(room, isAiOverride) {
  if (!room) return new Map();
  if (!room.aiHosts) room.aiHosts = new Map();
  const useAi = typeof isAiOverride === "boolean" ? isAiOverride : isRoomAiMode(room);
  return useAi ? room.aiHosts : room.hosts;
}
function findHostInRoom(room, code) {
  if (!room || !code) return null;
  if (room.aiHosts && room.aiHosts.has(code)) return room.aiHosts.get(code);
  if (room.hosts && room.hosts.has(code)) return room.hosts.get(code);
  return null;
}
function getAllHostsInRoom(room) {
  if (!room) return [];
  const out = [];
  if (room.hosts) for (const h of room.hosts.values()) out.push(h);
  if (room.aiHosts) for (const h of room.aiHosts.values()) out.push(h);
  return out;
}
function deleteHostFromRoom(room, code) {
  if (!room || !code) return;
  if (room.hosts) room.hosts.delete(code);
  if (room.aiHosts) room.aiHosts.delete(code);
}

function serializeHost(h) {
  const botSeats = Array.isArray(h.botSeats) ? h.botSeats.slice() : [];
  const botCount = botSeats.length;
  const humanSlots = Math.max(1, h.maxPlayers - botCount);
  const observers = Array.isArray(h.observers) ? h.observers : [];
  const hostNameVal = h.owner || h.creator || h.hostOwner || h.hostName;
  return {
    code: h.code,
    ownerKey: resolveHostOwnerKey(h),
    isPersonalHost: true,
    title: h.game === "hokm2" ? (h.title || `میز حکم دو نفره ${hostNameVal || ""}`) : `هاست ${hostNameVal || ""}`,
    game: h.game,
    hostName: hostNameVal,
    count: h.players.length,
    maxPlayers: h.maxPlayers,
    humanSlots,
    botCount,
    botSeats,
    isAiHost: h.game === "hokm2" ? false : Boolean(h.isAiHost || botCount > 0),
    matchActive: Boolean(h.match && h.match.phase !== "ended"),
    status: h.players.length >= humanSlots ? "پر" : "در انتظار",
    botNames: h.botNames || [],
    maxObservers: MAX_OBSERVERS,
    observers: observers.map((o) => ({
      name: o.name,
      isAdmin: isAdminUser(o.name),
    })),
    hostOwner: h.owner || h.creator || h.hostName || "",
    targetScore: h.match?.targetScore ?? h.targetScore ?? 7,
    turnSec: h.match?.turnSec ?? h.turnSec ?? 30,
    specials: h.match?.specials || h.specials || null,
    mutedUsers: Array.from((h.mutedUsers instanceof Set ? h.mutedUsers : new Set())),
    bannedUsers: Array.from((h.bannedUsers instanceof Map ? h.bannedUsers.keys() : new Set())),
    players: h.players.map((p) => ({
      seat: p.seat,
      name: p.name,
      ready: p.ready,
      isAdmin: isAdminUser(p.name),
    })),
  };
}

function serializeHostWithRoom(room, h) {
  const base = serializeHost(h);
  const membersMap = new Map();
  for (const p of base.players || []) {
    if (p && p.name) membersMap.set(normalizeUserKey(p.name), { name: p.name, role: "seated", seat: p.seat, ready: Boolean(p.ready) });
  }
  for (const o of base.observers || []) {
    if (o && o.name) {
      const k = normalizeUserKey(o.name);
      if (!membersMap.has(k)) membersMap.set(k, { name: o.name, role: "standing", seat: -1, ready: false });
    }
  }
  if (room && room.members) {
    for (const [, info] of room.members.entries()) {
      if (info && info.hostCode === h.code && info.name) {
        const k = normalizeUserKey(info.name);
        if (!membersMap.has(k)) {
          membersMap.set(k, { name: info.name, role: "standing", seat: -1, ready: Boolean(info.ready) });
        }
      }
    }
  }
  const modEntry = getHostModEntry(room?.id, h, false);
  const pruned = pruneExpiredHostMod(modEntry);
  base.mutedUsers = Object.keys(pruned.mutes);
  base.muteExpiries = pruned.mutes;
  base.bannedUsers = Object.keys(pruned.bans);
  base.banExpiries = pruned.bans;
  base.hostMembers = Array.from(membersMap.values());
  return base;
}

function serializeRoomHosts(room) {
  const out = [];
  for (const h of getAllHostsInRoom(room)) {
    out.push(serializeHostWithRoom(room, h));
  }
  return out;
}

function serializeRoomMembers(room) {
  const store = loadUsersStore();
  const list = [];
  for (const [clientWs, info] of room.members.entries()) {
    const acc = store.users?.[normalizeUserKey(info.name)] || null;
    const profile = buildUserProfile(acc || { level: info.level, xp: 0, onlinePoints: 0, ladderPoints: 1000 });
    list.push({
      name: info.name,
      uid: acc?.uid ?? null,
      level: profile.level,
      xp: profile.xp,
      nextLevelXp: profile.nextLevelXp,
      xpPct: profile.xpPct,
      onlinePoints: profile.onlinePoints,
      ladderPoints: profile.ladderPoints,
      ready: info.ready,
      isAdmin: isAdminUser(info.name),
      hostCode: info.hostCode || null,
      connected: clientWs.readyState === WebSocket.OPEN,
    });
  }
  return list;
}

function getLobbyRoomsSummary() {
  const list = [];
  for (const room of rooms.values()) {
    list.push({
      id: room.id,
      name: room.name,
      continent: room.continent,
      subregion: room.subregion,
      country: room.country,
      count: room.members.size,
      maxPlayers: room.maxPlayers,
      minLevel: clampRoomLevel(room.minLevel, 1),
      hostsCount: getAllHostsInRoom(room).length,
      isAiRoom: Boolean(room.isAiRoom),
      locked: Boolean(room.passwordHash),
      status: room.members.size >= room.maxPlayers ? "پر" : "باز",
    });
  }
  return list;
}

function broadcastLobbyRooms() {
  if (!wss) return;
  const payload = JSON.stringify({ type: "LOBBY_ROOMS", rooms: getLobbyRoomsSummary() });
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  }
}

function broadcastLobbyConfig() {
  if (!wss) return;
  const payload = JSON.stringify({ type: "LOBBY_CONFIG", regionTree });
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  }
}

function broadcastRoomState(room) {
  const members = serializeRoomMembers(room);
  const hosts = serializeRoomHosts(room);

  for (const [clientWs, info] of room.members.entries()) {
    const activeHost = info.hostCode ? findHostInRoom(room, info.hostCode) : null;
    send(clientWs, {
      type: "ROOM_STATE",
      roomId: room.id,
      roomName: room.name,
      continent: room.continent,
      subregion: room.subregion,
      country: room.country,
      isAiRoom: Boolean(room.isAiRoom),
      locked: Boolean(room.passwordHash),
      maxPlayers: room.maxPlayers,
      minLevel: clampRoomLevel(room.minLevel, 1),
      members,
      hosts,
      activeHost: activeHost ? serializeHost(activeHost) : null,
    });
  }
}

function removeFromHost(room, ws) {
  const member = room.members.get(ws);
  if (!member || !member.hostCode) return;
  const host = findHostInRoom(room, member.hostCode);
  member.hostCode = null;
  if (!host) return;

  const wasPlayer = host.players.some((p) => p.ws === ws);
  const matchActive = Boolean(host.match && host.match.phase !== "ended");

  if (wasPlayer && matchActive) {
    // Keep the player's seat bound to their name while the match is live so a
    // page navigation / reload can re-attach the new socket via JOIN_HOST.
    for (const p of host.players) {
      if (p.ws === ws) p.ws = null;
    }
  } else {
    host.players = host.players.filter((p) => p.ws !== ws);
  }
  host.observers = (host.observers || []).filter((o) => o.ws !== ws);

  if (wasPlayer) {
    const hasConnectedHuman = host.players.some((p) => p && p.ws && p.ws.readyState === 1);
    const hasConnectedObserver = (host.observers || []).some((o) => o && o.ws && o.ws.readyState === 1);
    if (!hasConnectedHuman && (matchActive || !hasConnectedObserver)) {
      scheduleHostCleanup(room, host, matchActive ? 12000 : 3000);
    } else if (!matchActive) {
      if (!host.owner) host.owner = host.hostName || "";
      if (!host.creator) host.creator = host.owner;
      host.hostName = host.owner || host.creator || host.hostName || "";
      if (host.match) {
        refreshMatchSeatsForHost(host);
        broadcastMatchState(room, host);
      }
    } else {
      broadcastMatchState(room, host);
    }
  } else if (host.match) {
    broadcastMatchState(room, host);
  }
}

function removeFromCurrentRoom(ws) {
  const roomId = ws.meta?.roomId;
  if (!roomId || !rooms.has(roomId)) {
    if (ws.meta) ws.meta.roomId = null;
    return;
  }
  const room = rooms.get(roomId);
  removeFromHost(room, ws);
  room.members.delete(ws);
  ws.meta.roomId = null;

  broadcastRoomState(room);
  broadcastLobbyRooms();
}

wss.on("connection", (ws, req) => {
  let authedUsername = "";
  try {
    const reqUrl = new URL(req?.url || "/", "http://localhost");
    const token = String(reqUrl.searchParams.get("token") || "").trim();
    const sess = token ? sessions.get(token) : null;
    if (sess && sess.username) {
      authedUsername = sess.username;
    }
  } catch {}

  ws.meta = {
    roomId: null,
    username: authedUsername || "بازیکن",
    isAuthed: Boolean(authedUsername),
    isAdmin: authedUsername ? isAdminUser(authedUsername) : false,
    level: 1,
    xp: 0,
    xpPct: 0,
    onlinePoints: 0,
    ladderPoints: 1000,
  };
  send(ws, { type: "LOBBY_CONFIG", regionTree });
  send(ws, { type: "LOBBY_ROOMS", rooms: getLobbyRoomsSummary() });

  ws.on("error", () => {});

  ws.on("message", (raw) => {
    try {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return send(ws, { type: "ERROR", message: "فرمت پیام نامعتبر است" });
    }

    if (msg.type === "AUTH" && msg.token) {
      const sess = sessions.get(String(msg.token).trim());
      if (sess && sess.username) {
        ws.meta.username = sess.username;
        ws.meta.isAuthed = true;
        ws.meta.isAdmin = isAdminUser(sess.username);
        touchOnlineUser(sess.username);
        return send(ws, { type: "AUTH_OK", username: sess.username, isAdmin: ws.meta.isAdmin });
      }
      return send(ws, { type: "ERROR", message: "توکن نامعتبر است." });
    }

    const requestedName =
      String(msg.name || ws.meta.username || "بازیکن")
        .trim()
        .slice(0, 20) || "بازیکن";
    const name = ws.meta.isAuthed ? ws.meta.username : requestedName;
    const adminFlag = ws.meta.isAuthed ? isAdminUser(name) : false;
    const activeBan = !adminFlag ? getActiveBan(name) : null;
    if (activeBan) {
      send(ws, { type: "ERROR", message: formatBanMessageFa(activeBan) });
      try { ws.close(4003, "Banned"); } catch {}
      return;
    }

    const store = loadUsersStore();
    const acc = store.users?.[normalizeUserKey(name)] || null;
    const profile = buildUserProfile(
      acc || {
        level: ws.meta.level ?? 1,
        xp: ws.meta.xp ?? 0,
        onlinePoints: ws.meta.onlinePoints ?? 0,
        ladderPoints: ws.meta.ladderPoints ?? 1000,
      }
    );

    ws.meta.username = name;
    ws.meta.isAdmin = adminFlag;
    ws.meta.level = profile.level;
    ws.meta.xp = profile.xp;
    ws.meta.xpPct = profile.xpPct;
    ws.meta.onlinePoints = profile.onlinePoints;
    ws.meta.ladderPoints = profile.ladderPoints;
    touchOnlineUser(name);

    if (msg.type === "PING") {
      return send(ws, { type: "PONG", t: msg.t || Date.now() });
    }

    if (msg.type === "ADMIN_ROOM_KICK" || msg.type === "ADMIN_ROOM_MUTE") {
      (async () => {
        const userSessToken = String(msg.token || "").trim();
        const userSess = userSessToken ? sessions.get(userSessToken) : null;
        const isAuthedAdmin = Boolean(
          adminFlag ||
          ws.meta?.isAdmin ||
          (userSess && isAdminUser(userSess.username))
        );
        const hasAdminSession = Boolean(
          adminGuard && msg.adminToken && await adminGuard.verifyToken(String(msg.adminToken).trim())
        );
        if (!isAuthedAdmin && !hasAdminSession) {
          return send(ws, { type: "ERROR", message: "فقط ادمین دسترسی مدیریت روم دارد." });
        }
        const targetRoomId = String(msg.roomId || ws.meta.roomId || "").trim();
        const targetUser = String(msg.targetUsername || "").trim();
        const reason = String(msg.reason || "").trim();
        const durationSec = Math.max(1, Math.min(86400 * 30, Number(msg.durationSec) || 300));
        if (!targetRoomId || !rooms.has(targetRoomId) || !targetUser) {
          return send(ws, { type: "ERROR", message: "روم یا نام کاربری نامعتبر است." });
        }
        if (msg.type === "ADMIN_ROOM_KICK") {
          const resKick = kickUserFromRoom(
            targetRoomId,
            targetUser,
            reason || "توسط ادمین به‌صورت موقت از این روم اخراج شدید.",
            durationSec
          );
          return send(ws, {
            type: "ADMIN_MOD_RESULT",
            action: "kick",
            roomId: targetRoomId,
            username: targetUser,
            durationSec,
            ok: Boolean(resKick?.ok),
            kickedMembers: resKick?.kickedMembers ?? 0,
          });
        } else {
          const resMute = muteUserInRoom(
            targetRoomId,
            targetUser,
            reason || "توسط ادمین به‌صورت موقت در این روم میوت شدید.",
            durationSec
          );
          return send(ws, {
            type: "ADMIN_MOD_RESULT",
            action: "mute",
            roomId: targetRoomId,
            username: targetUser,
            durationSec,
            ok: Boolean(resMute?.ok),
          });
        }
      })();
      return;
    }

    if (msg.type === "LIST_ROOMS") {
      send(ws, { type: "LOBBY_CONFIG", regionTree });
      return send(ws, { type: "LOBBY_ROOMS", rooms: getLobbyRoomsSummary() });
    }

    if (msg.type === "SET_ROOM_CAPACITY") {
      if (!adminFlag) {
        return send(ws, { type: "ERROR", message: "فقط ادمین می‌تواند ظرفیت روم را تغییر دهد." });
      }
      const targetId = String(msg.roomId || ws.meta.roomId || "").trim();
      const room = rooms.get(targetId);
      if (!room) {
        return send(ws, { type: "ERROR", message: "روم پیدا نشد." });
      }
      const nextCap = clampRoomCapacity(msg.maxPlayers, 12);
      room.maxPlayers = Math.max(nextCap, room.members.size);
      saveLobbyConfig();
      broadcastRoomState(room);
      broadcastLobbyRooms();
      return;
    }

    if (msg.type === "SET_ROOM_LEVEL") {
      if (!adminFlag) {
        return send(ws, { type: "ERROR", message: "فقط ادمین می‌تواند لول روم را تغییر دهد." });
      }
      const targetId = String(msg.roomId || ws.meta.roomId || "").trim();
      const room = rooms.get(targetId);
      if (!room) {
        return send(ws, { type: "ERROR", message: "روم پیدا نشد." });
      }
      room.minLevel = clampRoomLevel(msg.minLevel, 1);
      saveLobbyConfig();
      broadcastRoomState(room);
      broadcastLobbyRooms();
      return;
    }

    if (msg.type === "ENTER_ROOM" || msg.type === "JOIN_ROOM") {
      const targetId = String(msg.roomId || msg.roomCode || "").trim();
      const room = rooms.get(targetId);
      if (!room) {
        return send(ws, { type: "ERROR", message: "روم پیدا نشد." });
      }

      const roomKick = !adminFlag ? getActiveRoomKick(room.id, name) : null;
      if (roomKick) {
        const rem = formatRemainingFa(roomKick.expiresAt);
        return send(ws, { type: "ERROR", message: `${roomKick.reason || "شما از این روم اخراج شده‌اید."}${rem}` });
      }

      const allRoomsBan = !adminFlag ? getActiveAllRoomsBan(name || ws.meta?.username || "") : null;
      if (allRoomsBan) {
        const rem = formatRemainingFa(allRoomsBan.expiresAt);
        return send(ws, {
          type: "ERROR",
          message: `${allRoomsBan.reason || "ورود به همه روم‌ها برای شما مسدود شده است."}${rem}`,
        });
      }

      const reqLvl = clampRoomLevel(room.minLevel, 1);
      if (!adminFlag && profile.level < reqLvl) {
        return send(ws, { type: "ERROR", message: `ورود به این روم نیازمند لول ${reqLvl} یا بالاتر است.` });
      }

      if (room.members.has(ws)) {
        const existingMember = room.members.get(ws);
        existingMember.name = name;
        existingMember.isAdmin = adminFlag;
        existingMember.level = profile.level;
        existingMember.xp = profile.xp;
        existingMember.xpPct = profile.xpPct;
        existingMember.onlinePoints = profile.onlinePoints;
        existingMember.ladderPoints = profile.ladderPoints;
        ws.meta.roomId = room.id;
        if (existingMember.hostCode) {
          const h = findHostInRoom(room, existingMember.hostCode);
          if (h) {
            cancelHostCleanup(room, h.code);
            const ho = (h.observers || []).find((o) => o.ws === ws || normalizeUserKey(o.name) === normalizeUserKey(name));
            if (ho) {
              ho.ws = ws;
              if (h.match) send(ws, buildMatchPayloadFor(room, h, -1, "observer"));
            } else {
              const hp = h.players.find((p) => p.ws === ws || normalizeUserKey(p.name) === normalizeUserKey(name));
              if (hp) {
                hp.ws = ws;
                if (h.match) {
                  refreshMatchSeatsForHost(h);
                  broadcastMatchState(room, h);
                }
              }
            }
          }
        }
        return broadcastRoomState(room);
      }

      if (!adminFlag && room.passwordHash) {
        const pwd = String(msg.password || "");
        if (!verifyRoomPassword(pwd, room.passwordHash)) {
          return send(ws, {
            type: "ROOM_PASSWORD_REQUIRED",
            roomId: room.id,
            message: pwd ? "رمز عبور روم اشتباه است." : "این روم دارای رمز عبور است.",
          });
        }
      }

      if (room.members.size >= room.maxPlayers) {
        return send(ws, { type: "ERROR", message: "ظرفیت این روم پر است؛ روم دیگری را انتخاب کن." });
      }

      const activeHost = getAllHostsInRoom(room).find((h) =>
        (h.players || []).some((p) => p.ws === ws)
      ) || null;
      if (activeHost && activeHost.match && activeHost.match.phase !== "ended") {
        applyLeaveMatchPenalty(room, activeHost, ws.meta?.username || name || "بازیکن");
      }
      removeFromCurrentRoom(ws);
      room.members.set(ws, {
        name,
        level: profile.level,
        xp: profile.xp,
        xpPct: profile.xpPct,
        onlinePoints: profile.onlinePoints,
        ladderPoints: profile.ladderPoints,
        ready: false,
        isAdmin: adminFlag,
        hostCode: null,
        joinedAt: Date.now(),
      });
      ws.meta.roomId = room.id;

      broadcastRoomState(room);
      broadcastLobbyRooms();
      return;
    }

    if (msg.type === "LEAVE_ROOM") {
      removeFromCurrentRoom(ws);
      send(ws, { type: "LEFT_ROOM" });
      return;
    }

    const roomId = ws.meta.roomId;
    if (!roomId || !rooms.has(roomId)) return;
    const activeKick = !adminFlag ? getActiveRoomKick(roomId, name) : null;
    if (activeKick) {
      removeFromCurrentRoom(ws);
      send(ws, {
        type: "KICKED_FROM_ROOM",
        roomId,
        expiresAt: Number(activeKick.expiresAt || 0),
        reason: activeKick.reason || "شما از این روم اخراج شده‌اید.",
      });
      send(ws, { type: "LEFT_ROOM", roomId, forced: true });
      return;
    }
    const room = rooms.get(roomId);
    const member = room.members.get(ws);
    if (!member) return;

    if (msg.type === "HOST_MUTE" || msg.type === "HOST_UNMUTE") {
      const code = String(msg.hostCode || member.hostCode || "").trim();
      const host = findHostInRoom(room, code);
      if (!host) return;
      const actorKey = normalizeUserKey(name);
      const ownerKey = normalizeUserKey(host.owner || host.creator || host.hostName || "");
      const isHostOwner = Boolean(ownerKey && actorKey === ownerKey);
      if (!isHostOwner && !isAdminUser(name)) {
        return send(ws, { type: "ERROR", message: "فقط سازندهٔ هاست می‌تواند کاربران را میوت یا آن‌میوت کند." });
      }
      const targetKey = normalizeUserKey(msg.targetName || "");
      if (!targetKey || targetKey === actorKey) return;
      const modEntry = getHostModEntry(room.id, host, true);
      host.mutedUsers = host.mutedUsers instanceof Set ? host.mutedUsers : new Set();
      if (msg.type === "HOST_MUTE") {
        const untilMatch = Boolean(msg.untilMatch) || String(msg.durationMs) === "match";
        const durMs = Number(msg.durationMs || 0);
        const expiresAt = untilMatch ? "until_match" : (durMs > 0 ? Date.now() + Math.min(2 * 24 * 60 * 60 * 1000, durMs) : 0);
        modEntry.mutes[targetKey] = expiresAt;
        modEntry.updatedAt = Date.now();
        saveHostModStore();
        host.mutedUsers.add(targetKey);
      } else {
        delete modEntry.mutes[targetKey];
        modEntry.updatedAt = Date.now();
        saveHostModStore();
        host.mutedUsers.delete(targetKey);
      }
      const activeMutes = Object.keys(pruneExpiredHostMod(modEntry).mutes);
      host.mutedUsers = new Set(activeMutes);
      const mutePayload = {
        type: "HOST_MUTE_UPDATE",
        roomId: room.id,
        hostCode: host.code,
        targetName: msg.targetName,
        muted: msg.type === "HOST_MUTE",
        mutedUsers: activeMutes,
        muteExpiries: modEntry.mutes,
      };
      for (const p of host.players || []) send(p.ws, mutePayload);
      for (const obs of host.observers || []) send(obs.ws, mutePayload);
      broadcastRoomState(room);
      return;
    }

    if (msg.type === "HOST_UNBAN") {
      const code = String(msg.hostCode || member.hostCode || "").trim();
      const host = findHostInRoom(room, code);
      if (!host) return;
      const actorKey = normalizeUserKey(name);
      const ownerKey = normalizeUserKey(host.owner || host.creator || host.hostOwner || host.hostName || "");
      if (actorKey !== ownerKey && !isAdminUser(name)) {
        return send(ws, { type: "ERROR", message: "فقط سازندهٔ هاست می‌تواند اخراج را لغو کند." });
      }
      const targetKey = normalizeUserKey(msg.targetName || "");
      const modEntry = getHostModEntry(room.id, host, false);
      if (modEntry.bans && targetKey in modEntry.bans) {
        delete modEntry.bans[targetKey];
        modEntry.updatedAt = Date.now();
        saveHostModStore();
      }
      if (host.bannedUsers instanceof Map) host.bannedUsers.delete(targetKey);
      broadcastRoomState(room);
      return;
    }

    if (msg.type === "HOST_KICK_TIMED") {
      const code = String(msg.hostCode || member.hostCode || "").trim();
      const host = findHostInRoom(room, code);
      if (!host) return;
      const actorKey = normalizeUserKey(name);
      const ownerKey = normalizeUserKey(host.owner || host.creator || host.hostOwner || host.hostName || "");
      if (actorKey !== ownerKey && !isAdminUser(name)) {
        return send(ws, { type: "ERROR", message: "فقط سازندهٔ هاست می‌تواند اخراج کند." });
      }
      const targetKey = normalizeUserKey(msg.targetName || "");
      if (!targetKey || targetKey === ownerKey) return;
      const maxMs = 2 * 24 * 60 * 60 * 1000; // max 2 days
      const durationMs = Math.max(60 * 1000, Math.min(maxMs, Number(msg.durationMs || 15 * 60 * 1000)));
      const expiresAt = Date.now() + durationMs;
      const modEntry = getHostModEntry(room.id, host, true);
      modEntry.bans[targetKey] = expiresAt;
      modEntry.updatedAt = Date.now();
      saveHostModStore();
      host.bannedUsers = host.bannedUsers instanceof Map ? host.bannedUsers : new Map();
      host.bannedUsers.set(targetKey, expiresAt);

      // Remove target from players & observers and notify
      const keptPlayers = [];
      for (const p of host.players || []) {
        if (normalizeUserKey(p.name) === targetKey) {
          if (p.ws) send(p.ws, { type: "KICKED_FROM_HOST", roomId: room.id, hostCode: host.code, expiresAt, reason: "توسط سازندهٔ هاست اخراج شدید." });
        } else {
          keptPlayers.push(p);
        }
      }
      host.players = keptPlayers;
      const keptObs = [];
      for (const o of host.observers || []) {
        if (normalizeUserKey(o.name) === targetKey) {
          if (o.ws) send(o.ws, { type: "KICKED_FROM_HOST", roomId: room.id, hostCode: host.code, expiresAt, reason: "توسط سازندهٔ هاست اخراج شدید." });
        } else {
          keptObs.push(o);
        }
      }
      host.observers = keptObs;
      broadcastRoomState(room);
      return;
    }

    if (msg.type === "ROOM_CHAT") {
      const roomMute = !adminFlag ? getActiveRoomMute(room.id, name) : null;
      if (roomMute) {
        const remText = formatRemainingFa(roomMute.expiresAt);
        return send(ws, {
          type: "ERROR",
          message: `${roomMute.reason || "شما در این روم میوت شده‌اید."}${remText}`,
        });
      }
      const activeMute = !adminFlag ? getActiveMute(name) : null;
      if (activeMute) {
        const remText = formatRemainingFa(activeMute.expiresAt);
        return send(ws, {
          type: "ERROR",
          message: `${activeMute.reason || "شما در چت روم میوت شده‌اید."}${remText}`,
        });
      }
      const hCode = String(msg.hostCode || member.hostCode || "").trim();
      const hObj = hCode ? findHostInRoom(room, hCode) : null;
      if (hObj && isUserMutedInHost(room.id, hObj, name)) {
        return send(ws, { type: "ERROR", message: "شما توسط سازندهٔ هاست میوت شده‌اید." });
      }
      const text = String(msg.text || "").trim().slice(0, 200);
      if (!text) return;
      for (const clientWs of room.members.keys()) {
        send(clientWs, {
          type: "ROOM_CHAT",
          roomId: room.id,
          from: name,
          isAdmin: adminFlag,
          text,
        });
      }
      return;
    }

    if (msg.type === "CREATE_HOST") {
      removeFromHost(room, ws);
      let code = makeCode();
      while (findHostInRoom(room, code)) code = makeCode();

      const requestedGame = String(msg.game || msg.gameType || "").toLowerCase() === "hokm2" ? "hokm2" : "hokm";
      const isTwoPlayerHost = requestedGame === "hokm2";
      const rawBotCount = Math.max(0, Math.min(3, Number(msg.botCount) || 0));
      const botCount = isTwoPlayerHost ? 0 : rawBotCount;
      const botSeats = isTwoPlayerHost ? [] : defaultBotSeatsForCount(botCount);
      const maxPlayers = isTwoPlayerHost ? 2 : 4;
      const humanSlots = Math.max(1, maxPlayers - botCount);
      const defaultTitle = isTwoPlayerHost
        ? `میز حکم دو نفره ${name}`
        : (botCount > 0 ? `میز AI (${botCount} بات)` : `هاست ${name}`);
      const title =
        String(msg.title || msg.roomName || defaultTitle)
          .trim()
          .slice(0, 28) || defaultTitle;
      const botNames = isTwoPlayerHost ? [] : pickRandomBotNames(botCount, name);

      const host = {
        code,
        title,
        game: requestedGame,
        hostName: name,
        owner: name,
        creator: name,
        maxPlayers,
        humanSlots,
        botCount,
        botSeats,
        isAiHost: !isTwoPlayerHost && botCount > 0,
        botNames,
        players: [{ seat: 0, name, ready: true, ws }],
        observers: [],
        kicked: new Set(),
        match: null,
      };
      getHostStore(room, host.isAiHost).set(code, host);
      cancelHostCleanup(room, code);
      member.hostCode = code;
      member.ready = true;

      send(ws, {
        type: "HOST_CREATED",
        roomId: room.id,
        hostCode: code,
        host: serializeHost(host),
      });

      broadcastRoomState(room);
      broadcastLobbyRooms();
      return;
    }

    if (msg.type === "JOIN_HOST") {
      const preCode = String(msg.code || msg.hostCode || "").trim();
      const preHost = findHostInRoom(room, preCode);
      if (preHost) {
        const banExp = getUserHostBanExpiry(room.id, preHost, name);
        if (banExp > 0) {
          const minsLeft = Math.max(1, Math.ceil((banExp - Date.now()) / 60000));
          return send(ws, { type: "ERROR", message: `شما توسط سازندهٔ هاست اخراج شده‌اید (${minsLeft} دقیقه باقی‌مانده).` });
        }
      }
      const code = String(msg.code || msg.hostCode || "").trim();
      const host = findHostInRoom(room, code);
      if (!host) {
        return send(ws, { type: "ERROR", message: "این هاست در این روم وجود ندارد." });
      }
      if (host.kicked && host.kicked.has(normalizeUserKey(name))) {
        return send(ws, { type: "ERROR", message: "شما از این هاست اخراج شده‌اید." });
      }
      cancelHostCleanup(room, code);

      const existingObs = (host.observers || []).find(
        (o) => o.ws === ws || normalizeUserKey(o.name) === normalizeUserKey(name)
      );
      if (existingObs) {
        existingObs.ws = ws;
        member.hostCode = code;
        if (host.match) {
          send(ws, buildMatchPayloadFor(room, host, -1, "observer"));
        }
        return broadcastRoomState(room);
      }

      const existingByWs = host.players.find((p) => p.ws === ws);
      const existingByName = !existingByWs
        ? host.players.find((p) => normalizeUserKey(p.name) === normalizeUserKey(name))
        : null;
      if (existingByWs || existingByName) {
        const targetPlayer = existingByWs || existingByName;
        targetPlayer.ws = ws;
        member.hostCode = code;
        if (host.match) {
          refreshMatchSeatsForHost(host);
          const seatObj = host.match.seats[targetPlayer.seat];
          if (seatObj) sendMatchStateToSeat(room, host, seatObj);
        }
        return broadcastRoomState(room);
      }

      const botSet = new Set(host.botSeats || []);
      const taken = new Set((host.players || []).map((p) => Number(p.seat)));
      let seat = -1;

      const ownerKey = normalizeUserKey(host.owner || host.creator || host.hostName || "");
      if (normalizeUserKey(name) === ownerKey && !taken.has(0) && !botSet.has(0)) {
        seat = 0;
      } else {
        host.players = host.players || [];
        const humanSlots = Number(host.humanSlots) || Math.max(1, 4 - botSet.size);
        const seatLimit = Math.max(1, Math.min(4, Number(host.maxPlayers) || 4));
        if (host.players.length < humanSlots) {
          for (let s = 0; s < seatLimit; s++) {
            if (taken.has(s) || botSet.has(s)) continue;
            seat = s;
            break;
          }
        }
      }

      if (seat < 0) {
        host.observers = Array.isArray(host.observers) ? host.observers : [];
        if (host.observers.length >= MAX_OBSERVERS) {
          return send(ws, { type: "ERROR", message: "هم صندلی‌های بازی و هم ظرفیت ۵ نفرهٔ ناظرها پر است." });
        }
        removeFromHost(room, ws);
        host.observers.push({ name, ws });
        member.hostCode = code;
        member.ready = false;

        if (host.match) {
          send(ws, buildMatchPayloadFor(room, host, -1, "observer"));
        }
        broadcastRoomState(room);
        return;
      }

      removeFromHost(room, ws);
      host.players = host.players || [];
      host.players.push({ seat, name, ready: false, ws });
      member.hostCode = code;
      member.ready = false;

      if (host.match) {
        refreshMatchSeatsForHost(host);
        broadcastMatchState(room, host);
      }
      broadcastRoomState(room);
      return;
    }

    if (msg.type === "JOIN_OBSERVER") {
      const code = String(msg.hostCode || msg.code || member.hostCode || "").trim();
      const host = findHostInRoom(room, code);
      if (!host) {
        return send(ws, { type: "ERROR", message: "هاست پیدا نشد." });
      }
      if (host.kicked && host.kicked.has(normalizeUserKey(name))) {
        return send(ws, { type: "ERROR", message: "شما از این هاست اخراج شده‌اید." });
      }

      host.observers = Array.isArray(host.observers) ? host.observers : [];
      const alreadyObs = host.observers.find(
        (o) => o.ws === ws || normalizeUserKey(o.name) === normalizeUserKey(name)
      );
      if (alreadyObs) {
        alreadyObs.ws = ws;
        host.players = host.players.filter((p) => p.ws !== ws && normalizeUserKey(p.name) !== normalizeUserKey(name));
        member.hostCode = code;
        member.ready = false;
        if (host.match) {
          refreshMatchSeatsForHost(host);
          send(ws, buildMatchPayloadFor(room, host, -1, "observer"));
        }
        return broadcastRoomState(room);
      }

      

      removeFromHost(room, ws);
      host.observers.push({ name, ws });
      member.hostCode = code;
      member.ready = false;

      if (host.match) {
        send(ws, buildMatchPayloadFor(room, host, -1, "observer"));
      }
      broadcastRoomState(room);
      return;
    }

    if (msg.type === "KICK_FROM_HOST") {
      const code = String(msg.hostCode || member.hostCode || "").trim();
      const host = findHostInRoom(room, code);
      if (!host) {
        return send(ws, { type: "ERROR", message: "هاست پیدا نشد." });
      }
      if (!isHostCreator(host, ws, name)) {
        return send(ws, { type: "ERROR", message: "فقط سازندهٔ هاست می‌تواند افراد را اخراج کند." });
      }

      const targetKey = normalizeUserKey(msg.targetName);
      if (!targetKey) return;
      const creatorKey = normalizeUserKey(host.owner || host.creator || host.hostName || "");
      if (targetKey === creatorKey) {
        return send(ws, { type: "ERROR", message: "نمی‌توانید خودِ هاست را اخراج کنید." });
      }

      host.kicked = host.kicked || new Set();
      host.kicked.add(targetKey);

      const kickedSockets = [];
      host.players = host.players.filter((p) => {
        if (normalizeUserKey(p.name) === targetKey) {
          kickedSockets.push(p.ws);
          return false;
        }
        return true;
      });
      host.observers = (host.observers || []).filter((o) => {
        if (normalizeUserKey(o.name) === targetKey) {
          kickedSockets.push(o.ws);
          return false;
        }
        return true;
      });

      for (const kws of kickedSockets) {
        const km = room.members.get(kws);
        if (km) {
          km.hostCode = null;
          km.ready = false;
        }
        send(kws, {
          type: "KICKED_FROM_HOST",
          roomId: room.id,
          hostCode: host.code,
          reason: "توسط هاست از این میز اخراج شدید.",
        });
      }

      if (host.match) {
        refreshMatchSeatsForHost(host);
        broadcastMatchState(room, host);
      }
      broadcastRoomState(room);
      return;
    }

    if (msg.type === "STAND_UP") {
      const code = String(msg.hostCode || member.hostCode || "").trim();
      const host = findHostInRoom(room, code);
      if (!host) return;
      const targetKey = normalizeUserKey(name);
      const existingPlayer = (host.players || []).find((p) => normalizeUserKey(p.name) === targetKey);
      if (existingPlayer) {
        host.players = (host.players || []).filter((p) => normalizeUserKey(p.name) !== targetKey);
        member.ready = false;
        host.observers = Array.isArray(host.observers) ? host.observers : [];
        const alreadyObs = host.observers.some((o) => normalizeUserKey(o.name) === targetKey);
        if (!alreadyObs) {
          host.observers.push({ name, ws });
        }
        member.hostCode = code;
        if (!host.owner) host.owner = host.hostName || name;
        if (!host.creator) host.creator = host.owner;
        broadcastRoomState(room);
      }
      return;
    }

    if (msg.type === "SET_SEAT") {
      const code = String(msg.hostCode || member.hostCode || "").trim();
      const host = findHostInRoom(room, code);
      if (!host) {
        return send(ws, { type: "ERROR", message: "هاست پیدا نشد." });
      }
      const banExp = getUserHostBanExpiry(room.id, host, name);
      if (banExp > 0) {
        const minsLeft = Math.max(1, Math.ceil((banExp - Date.now()) / 60000));
        return send(ws, { type: "ERROR", message: `شما توسط سازندهٔ هاست اخراج شده‌اید (${minsLeft} دقیقه باقی‌مانده).` });
      }
      const maxSeats = Math.max(1, Math.min(4, Number(host.maxPlayers) || 4));
      const targetSeat = Math.max(0, Math.min(maxSeats - 1, Number(msg.seat)));
      const targetKey = normalizeUserKey(name);

      // Remove user from observers/standing list when taking a seat
      host.observers = (host.observers || []).filter(
        (o) => o.ws !== ws && normalizeUserKey(o.name) !== targetKey
      );

      let me = host.players.find((p) => p.ws === ws || normalizeUserKey(p.name) === targetKey);
      const occupant = host.players.find((p) => p.seat === targetSeat && p !== me);
      if (occupant) {
        return send(ws, { type: "ERROR", message: "این صندلی در حال حاضر اشغال است." });
      }

      host.botSeats = Array.isArray(host.botSeats) ? host.botSeats.slice() : [];
      const botIdx = host.botSeats.indexOf(targetSeat);
      if (botIdx !== -1) {
        host.botSeats.splice(botIdx, 1);
        host.botCount = host.botSeats.length;
        host.isAiHost = isHokm2Host(host) ? false : host.botCount > 0;
      }

      if (!me) {
        me = { seat: targetSeat, name, ws, ready: false };
        host.players.push(me);
      } else {
        me.seat = targetSeat;
        me.ws = ws;
      }
      member.hostCode = code;

      if (host.match) {
        refreshMatchSeatsForHost(host);
        broadcastMatchState(room, host);
      }
      broadcastRoomState(room);
      return;
    }

    if (msg.type === "TOGGLE_BOT_SEAT") {
      const code = String(msg.hostCode || member.hostCode || "").trim();
      const host = findHostInRoom(room, code);
      if (!host) {
        return send(ws, { type: "ERROR", message: "هاست پیدا نشد." });
      }
      if (!isHostCreator(host, ws, name)) {
        return send(ws, { type: "ERROR", message: "فقط و فقط سازندهٔ هاست می‌تواند بات اضافه یا حذف کند." });
      }
      const isAiRoom = Boolean(room.isAiRoom) || /\bai\b/i.test(String(room.id || "") + " " + String(room.name || ""));
      const isHokm2 = isHokm2Host(host);
      if (!isAiRoom && !isHokm2) {
        return send(ws, { type: "ERROR", message: "قرار دادن یا حذف بات فقط در اتاق‌های AI مجاز است." });
      }
      const maxSeats = Math.max(1, Math.min(4, Number(host.maxPlayers) || 4));
      const minBotSeat = isHokm2 ? 1 : 1;
      const targetSeat = Math.max(minBotSeat, Math.min(maxSeats - 1, Number(msg.seat)));
      const occupant = host.players.find((p) => p.seat === targetSeat);
      if (occupant) {
        return send(ws, { type: "ERROR", message: "این صندلی دست بازیکن واقعی است." });
      }

      host.botSeats = Array.isArray(host.botSeats) ? host.botSeats.slice() : [];
      host.botNames = Array.isArray(host.botNames) ? host.botNames.slice() : [];
      const idx = host.botSeats.indexOf(targetSeat);

      if (idx !== -1) {
        host.botSeats.splice(idx, 1);
      } else {
        host.botSeats.push(targetSeat);
        host.botSeats.sort((a, b) => a - b);
        if (host.botNames.length < host.botSeats.length) {
          const extra = pickRandomBotNames(host.botSeats.length - host.botNames.length, host.hostName);
          host.botNames = host.botNames.concat(extra);
        }
      }

      host.botCount = host.botSeats.length;
      host.isAiHost = isHokm2 ? false : host.botCount > 0;

      if (host.match) {
        refreshMatchSeatsForHost(host);
        broadcastMatchState(room, host);
      }
      broadcastRoomState(room);
      return;
    }

    if (msg.type === "LEAVE_HOST") {
      removeFromHost(room, ws);
      member.ready = false;
      broadcastRoomState(room);
      broadcastLobbyRooms();
      return;
    }

    if (msg.type === "HOST_DELETE_CHAT") {
      const code = String(msg.hostCode || member.hostCode || "").trim();
      const host = code ? findHostInRoom(room, code) : null;
      if (!host) return;
      const actorKey = normalizeUserKey(name);
      const ownerKey = resolveHostOwnerKey(host);
      if (!adminFlag && (!ownerKey || actorKey !== ownerKey)) {
        return send(ws, { type: "ERROR", message: "فقط سازندهٔ هاست می‌تواند پیام‌های چت را پاک کند." });
      }
      const mode = msg.mode === "all" ? "all" : "one";
      const msgId = String(msg.msgId || "").trim();
      const targetName = String(msg.targetName || "").trim();
      for (const clientWs of room.members.keys()) {
        send(clientWs, {
          type: "HOST_CHAT_DELETED",
          roomId: room.id,
          hostCode: code,
          mode,
          msgId,
          targetName,
        });
      }
      return;
    }

    if (msg.type === "SET_READY") {
      const readyVal = Boolean(msg.ready);
      member.ready = readyVal;
      if (member.hostCode && Boolean(findHostInRoom(room, member.hostCode))) {
        const host = findHostInRoom(room, member.hostCode);
        if (isObserverOnHost(host, ws, name)) {
          member.ready = false;
          return broadcastRoomState(room);
        }
        const hp = host.players.find((p) => p.ws === ws);
        if (hp) hp.ready = readyVal;
      }
      broadcastRoomState(room);
      return;
    }

    if (msg.type === "AI_START_MATCH") {
      const code = String(msg.hostCode || member.hostCode || "").trim();
      const host = findHostInRoom(room, code);
      if (!host) return send(ws, { type: "ERROR", message: "هاست AI پیدا نشد." });
      startAiHostMatch(room, host, ws, name, msg);
      return;
    }

    if (msg.type === "START_MATCH") {
      const code = String(msg.hostCode || member.hostCode || "").trim();
      const host = findHostInRoom(room, code);
      if (!host) {
        return send(ws, { type: "ERROR", message: "هاست پیدا نشد." });
      }
      cancelHostCleanup(room, code);
      const isAiRoomHost = Boolean(room.isAiRoom) || /\bai\b/i.test(String(room.id || "") + " " + String(room.name || ""));
      const creatorBySeat0 = Array.isArray(host.players) && host.players.some((p) => Number(p.seat) === 0 && normalizeUserKey(p.name) === normalizeUserKey(name));
      const seatedInAi = isAiRoomHost && Array.isArray(host.players) && host.players.some((p) => normalizeUserKey(p.name) === normalizeUserKey(name));
      if (!isHostCreator(host, ws, name) && !creatorBySeat0 && !seatedInAi) {
        return send(ws, { type: "ERROR", message: "فقط سازندهٔ هاست می‌تواند بازی را استارت بزند." });
      }

      if (isHokm2Host(host)) {
        const allHumansReady2 = host.players.length >= 1 && host.players.every((p) => Boolean(p.ready));
        if (!allHumansReady2) {
          return send(ws, { type: "ERROR", message: "همهٔ بازیکنان داخل هاست باید ابتدا «آماده‌ام» را بزنند." });
        }
        if (Array.isArray(host.botSeats)) {
          host.botSeats = Array.from(new Set(host.botSeats.map((s) => Number(s)).filter((s) => s === 1))).sort((a, b) => a - b);
          host.botCount = host.botSeats.length;
          host.isAiHost = false;
          if (!Array.isArray(host.botNames) || host.botNames.length < host.botSeats.length) {
            const curNames = Array.isArray(host.botNames) ? host.botNames.slice() : [];
            const extra = pickRandomBotNames(host.botSeats.length - curNames.length, host.hostName);
            host.botNames = curNames.concat(extra);
          }
        }
        const match2 = host.match && host.match.phase !== "ended" && !msg.forceNew
          ? host.match
          : createHokm2Match(room, host, {
              targetScore: msg.targetScore,
              turnSec: msg.turnSec,
            });
        const matchStartBase = {
          type: "MATCH_START",
          roomId: room.id,
          hostCode: host.code,
          game: "hokm2",
          bots: (host.botSeats || []).length,
          aiNames: host.botNames || [],
          targetScore: match2.targetScore,
          turnSec: match2.turnSec,
          specials: null,
        };
        for (const p of host.players) {
          send(p.ws, Object.assign({}, matchStartBase, { role: "player", seat: p.seat }));
        }
        for (const obs of host.observers || []) {
          send(obs.ws, Object.assign({}, matchStartBase, { role: "observer", seat: -1 }));
        }
        broadcastMatchState(room, host);
        broadcastRoomState(room);
        return;
      }

      if (isRoomAiMode(room) || host.isAiHost) {
        startAiHostMatch(room, host, ws, name, msg);
        return;
      }
      const allHumansReady = host.players.length >= 1 && host.players.every((p) => Boolean(p.ready));
      if (!allHumansReady) {
        return send(ws, { type: "ERROR", message: "همهٔ بازیکنان داخل هاست باید ابتدا «آماده‌ام» را بزنند." });
      }

      if (Array.isArray(host.botSeats)) {
        host.botSeats = Array.from(new Set(host.botSeats.map((s) => Number(s)).filter((s) => s >= 1 && s <= 3))).sort((a, b) => a - b);
        host.botCount = host.botSeats.length;
        host.isAiHost = host.botCount > 0;
        if (!Array.isArray(host.botNames) || host.botNames.length < host.botSeats.length) {
          const curNames = Array.isArray(host.botNames) ? host.botNames.slice() : [];
          const extra = pickRandomBotNames(host.botSeats.length - curNames.length, host.hostName);
          host.botNames = curNames.concat(extra);
        }
      }
      if (isRoomAiMode(room)) { host.isAiHost = true; }
      const match = host.match && host.match.phase !== "ended" && !msg.forceNew
        ? host.match
        : createMatchForHost(room, host, {
            targetScore: msg.targetScore,
            turnSec: msg.turnSec,
            specials: msg.specials,
          });

      for (const p of host.players) {
        send(p.ws, {
          type: "MATCH_START",
          roomId: room.id,
          hostCode: host.code,
          role: "player",
          seat: p.seat,
          bots: (host.botSeats || []).length,
          aiNames: host.botNames || [],
          targetScore: match.targetScore,
          turnSec: match.turnSec,
          specials: match.specials,
        });
      }
      for (const obs of host.observers || []) {
        send(obs.ws, {
          type: "MATCH_START",
          roomId: room.id,
          hostCode: host.code,
          role: "observer",
          seat: -1,
          bots: (host.botSeats || []).length,
          aiNames: host.botNames || [],
          targetScore: match.targetScore,
          turnSec: match.turnSec,
          specials: match.specials,
        });
      }
      broadcastMatchState(room, host);
      broadcastRoomState(room);
      return;
    }

    if (msg.type === "SYNC_MATCH") {
      const code = String(msg.hostCode || member.hostCode || "").trim();
      const host = findHostInRoom(room, code);
      if (!host) {
        return send(ws, { type: "ERROR", message: "این هاست در این روم وجود ندارد." });
      }
      cancelHostCleanup(room, code);
      const ho = (host.observers || []).find(
        (o) => o.ws === ws || normalizeUserKey(o.name) === normalizeUserKey(name)
      );
      const hp = !ho
        ? host.players.find((p) => p.ws === ws || normalizeUserKey(p.name) === normalizeUserKey(name))
        : null;
      if (ho) {
        ho.ws = ws;
        member.hostCode = code;
      } else if (hp) {
        hp.ws = ws;
        member.hostCode = code;
      }
      if (!host.match && isRoomAiMode(room)) {
        startAiHostMatch(room, host, ws, name, { bots: host.botCount || 3 });
      }
      if (!host.match) {
        const isH2Lobby = isHokm2Host(host);
        const lobbySeats = isH2Lobby ? buildSeatsForHost2(host) : buildSeatsForHost(host);
        return send(ws, {
          type: "MATCH_STATE",
          roomId: room.id,
          hostCode: host.code,
          role: ho ? "observer" : "player",
          mySeat: hp ? hp.seat : -1,
          state: {
            game: isH2Lobby ? "hokm2" : "hokm",
            phase: "lobby",
            targetScore: isH2Lobby ? 7 : 7,
            turnSec: 30,
            turnDeadline: 0,
            specials: isH2Lobby ? null : { normal: true, nars: true, tak_nars: true, saras: true },
            seats: lobbySeats.map((s) => ({
              seat: s.seat,
              name: s.name,
              isBot: s.isBot,
              isAdmin: s.isAdmin,
              handCount: 0,
              connected: s.isBot ? true : Boolean(s.ws && s.ws.readyState === WebSocket.OPEN),
            })),
            myHand: [],
            playableIds: [],
            teamA: 0,
            teamB: 0,
            hakem: 0,
            rule: "normal",
            trump: null,
            trick: [],
            lead: null,
            turn: 0,
            tricksA: 0,
            tricksB: 0,
            tricksP: isH2Lobby ? [0, 0] : [0, 0, 0, 0],
            totalTricksP: isH2Lobby ? [0, 0] : [0, 0, 0, 0],
            winnerTeam: null,
            isKot: false,
            xpSummary: null,
            statusText: "در انتظار شروع دست توسط هاست...",
            observersCount: (host.observers || []).length,
          },
        });
      }
      refreshMatchSeatsForHost(host);
      if (ho) {
        send(ws, buildMatchPayloadFor(room, host, -1, "observer"));
      } else if (hp) {
        sendMatchStateToSeat(room, host, host.match.seats[hp.seat]);
      } else {
        send(ws, buildMatchPayloadFor(room, host, -1, "observer"));
      }
      return;
    }

    if (msg.type === "GAME_CHAT") {
      const code = String(msg.hostCode || member.hostCode || "").trim();
      const host = findHostInRoom(room, code);
      if (!host) return;
      const text = String(msg.text || "").trim().slice(0, 120);
      if (!text) return;
      const hp = (host.players || []).find(
        (p) => p.ws === ws || normalizeUserKey(p.name) === normalizeUserKey(name)
      );
      const seatIdx = hp ? Number(hp.seat) : -1;
      const chatPayload = {
        type: "GAME_CHAT",
        roomId: room.id,
        hostCode: host.code,
        from: name,
        seat: seatIdx,
        text,
      };
      for (const p of host.players || []) send(p.ws, chatPayload);
      for (const obs of host.observers || []) send(obs.ws, chatPayload);
      return;
    }

    if (msg.type === "VOTE_CANCEL_MATCH") {
      const code = String(msg.hostCode || member.hostCode || "").trim();
      const host = findHostInRoom(room, code);
      if (!host || !host.match || host.match.phase === "ended") return;
      const hp = (host.players || []).find(
        (p) => p.ws === ws || normalizeUserKey(p.name) === normalizeUserKey(name)
      );
      if (!hp) return;

      host.match.cancelVotes = host.match.cancelVotes || new Set();
      const voterKey = normalizeUserKey(name);
      const revoked = host.match.cancelVotes.has(voterKey);
      if (revoked) {
        host.match.cancelVotes.delete(voterKey);
      } else {
        host.match.cancelVotes.add(voterKey);
      }
      const votesCount = host.match.cancelVotes.size;

      const cancelVotesNames = [];
      const cancelVotesSeats = [];
      for (const p of host.players || []) {
        if (host.match.cancelVotes.has(normalizeUserKey(p.name))) {
          cancelVotesNames.push(p.name);
          cancelVotesSeats.push(Number(p.seat));
        }
      }
      const requiredVotes = host.match.game === "hokm2" ? HOKM2_CANCEL_VOTES_REQUIRED : CANCEL_VOTES_REQUIRED;
      const updatePayload = {
        type: "CANCEL_VOTE_UPDATE",
        roomId: room.id,
        hostCode: host.code,
        voter: name,
        voterSeat: Number(hp.seat),
        revoked,
        votesCount,
        required: requiredVotes,
        cancelVotes: cancelVotesNames,
        cancelVotesSeats,
      };
      for (const p of host.players || []) send(p.ws, updatePayload);
      for (const obs of host.observers || []) send(obs.ws, updatePayload);

      if (votesCount >= requiredVotes) {
        host.match.phase = "ended";
        clearMatchTimer(host.match);
        const cancelPayload = {
          type: "MATCH_CANCELLED",
          roomId: room.id,
          hostCode: host.code,
          message: "بازی لغو شد. هیچ جریمه و امتیازی ثبت نشد.",
        };
        for (const p of host.players || []) send(p.ws, cancelPayload);
        for (const obs of host.observers || []) send(obs.ws, cancelPayload);
      }
      return;
    }

    if (msg.type === "LEAVE_MATCH_PENALTY") {
      const code = String(msg.hostCode || member.hostCode || "").trim();
      const host = findHostInRoom(room, code);
      if (host && host.match && host.match.phase !== "ended") {
        const wasPlayer = (host.players || []).some(
          (p) => p.ws === ws || normalizeUserKey(p.name) === normalizeUserKey(name)
        );
        if (wasPlayer) {
          applyLeaveMatchPenalty(room, host, name);
        }
      }
      removeFromHost(room, ws);
      broadcastRoomState(room);
      return;
    }

    if (msg.type === "MATCH_ACTION") {
      const code = String(msg.hostCode || member.hostCode || "").trim();
      const host = findHostInRoom(room, code);
      if (!host || !host.match) return;
      cancelHostCleanup(room, code);

      if (isObserverOnHost(host, ws, name)) {
        return send(ws, { type: "ERROR", message: "ناظر اجازهٔ حکم دادن یا بازی کردن ندارد." });
      }

      let hp = host.players.find((p) => p.ws === ws || normalizeUserKey(p.name) === normalizeUserKey(name));
      if (!hp && (isRoomAiMode(room) || host.isAiHost)) {
        hp = { seat: 0, name: name || host.owner || "بازیکن", ready: true, ws };
        host.players.unshift(hp);
      }
      if (!hp) return;
      hp.ws = ws;

      const action = msg.action || {};
      if (host.match.game === "hokm2") {
        const seat2 = Number(hp.seat);
        if (seat2 !== 0 && seat2 !== 1) return;
        if (action.type === "pick_trump") {
          applyHokm2TrumpPick(room, host, seat2, action.suit);
        } else if (action.type === "discard_cards") {
          applyHokm2Discard(room, host, seat2, action.cardIds || action.cards);
        } else if (action.type === "draft_choice") {
          applyHokm2DraftChoice(room, host, seat2, action.choice);
        } else if (action.type === "draft_discard_last") {
          applyHokm2DraftDiscardLast(room, host, seat2);
        } else if (action.type === "play_card") {
          applyHokm2PlayCard(room, host, seat2, action.cardId);
        } else if (action.type === "new_match") {
          if (isHostCreator(host, ws, name)) {
            createHokm2Match(room, host, {
              targetScore: action.targetScore || host.match.targetScore,
              turnSec: action.turnSec || host.match.turnSec,
            });
            broadcastRoomState(room);
          }
        }
        return;
      }
      if (action.type === "pick_trump") {
        applyTrumpPick(room, host, hp.seat, action.rule, action.suit);
      } else if (action.type === "play_card") {
        applyPlayCard(room, host, hp.seat, action.cardId);
      } else if (action.type === "new_match") {
        if (isHostCreator(host, ws, name)) {
          createMatchForHost(room, host, {
            targetScore: action.targetScore || host.match.targetScore,
            turnSec: action.turnSec || host.match.turnSec,
            specials: action.specials || host.match.specials,
          });
        }
      }
    }
    } catch (err) {
      appendAppErrorLog("ws_message", err, { roomId: ws.meta?.roomId, username: ws.meta?.username });
      console.error("WS message error:", err);
      send(ws, { type: "ERROR", message: "خطای داخلی در پردازش پیام: " + String(err && err.message || err) });
    }
  });

  ws.on("close", () => {
    flushOnlinePoints(wss, Date.now());
    const roomId = ws.meta?.roomId;
    const room = roomId ? rooms.get(roomId) : null;
    const member = room ? room.members.get(ws) : null;
    const host = room && member?.hostCode ? findHostInRoom(room, member.hostCode) : null;
    removeFromCurrentRoom(ws);
    if (host && host.players.length === 0) {
      clearMatchTimer(host.match);
    }
  });
});

setInterval(() => {
  flushOnlinePoints(wss, Date.now());
}, ONLINE_TICK_MS);

server.listen(PORT, async () => {
  ensureUsersStore();
  if (process.env.DATABASE_URL) {
    try {
      await initDb();
  await hydrateHostModerationFromDb();
      dbReady = true;
      console.log("PostgreSQL connected & players table ready.");
      await syncLobbyConfigFromDb();
    } catch (err) {
      dbReady = false;
      console.error("PostgreSQL initDb failed (falling back to users.json):", err.message);
    }
  }
  console.log(`Server listening on port ${PORT} (DATA_DIR=${DATA_DIR})`);
});
