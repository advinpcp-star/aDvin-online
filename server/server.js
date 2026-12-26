const http = require("http");
const zlib = require("zlib");
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const crypto = require("crypto");
const WebSocket = require("ws");
const { pool, initDb, loadLobbySettings, saveLobbySettings , loadHostModerationDb, saveHostModerationDb} = require("./db");
const hokmCore = require("./public/hokm-core.js");
const hokm2Core = require("./public/hokm2-core.js");
const quizQuestions = require("./quiz_questions.js");
const { createQuizQuestionStore } = require("./quiz_question_store.js");
const { createQuizEngine } = require("./quiz_engine.js");
const { createBackgammonEngine } = require("./backgammon_engine.js");
const { createTttEngine } = require("./ttt_engine.js");
const tttCore = require("./public/ttt-core.js");
const { createMinesweeperEngine } = require("./minesweeper_engine.js");
const { createMinesweeperEngine: createMinesweeperSplitEngine } = require("./minesweeper_split_engine.js");
const { createChessEngine } = require("./chess_engine.js");
const { createMorrisEngine } = require("./morris_engine.js");
const { createMsDuelEngine } = require("./msduel_engine.js");
const { createHokm3Engine } = require("./hokm3_engine.js");
const { createJsonStore } = require("./json_store");
const { createPerfDiag } = require("./perf_diag");
const { createProfileLevelStore } = require("./profileLevel");
const {
  normalizeGameMode,
  inferGameModeForRoom,
  buildDefaultRooms,
  buildDefaultRegionTrees,
  GAME_MODE_HOKM,
  GAME_MODE_HOKM2,
  GAME_MODE_QUIZ,
  GAME_MODE_BACKGAMMON,
  GAME_MODE_TTT,
  GAME_MODE_MINESWEEPER,
  GAME_MODE_MINESWEEPER4,
  GAME_MODE_MINESWEEPER_TEAM,
  GAME_MODE_CHESS,
  GAME_MODE_MORRIS,
  GAME_MODE_MSDUEL,
  GAME_MODE_HOKM3,
  normalizeMinesweeperMode,
  inferMinesweeperMode,
} = require("./game_catalog");

let createAdminGuard = null;
let createAdminRoutes = null;
let createQuizAdminRoutes = null;
try {
  ({ createAdminGuard } = require("./admin_guard.cjs"));
  ({ createAdminRoutes } = require("./admin_routes.cjs"));
  ({ createQuizAdminRoutes } = require("./quiz_admin_routes.cjs"));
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
// Async append (was mkdirSync + appendFileSync inside request/WS handlers).
function appendAppErrorLog(source, errOrMsg, extra = {}) {
  try {
    const isErr = errOrMsg && typeof errOrMsg === "object";
    const entry = {
      ts: new Date().toISOString(),
      source: String(source || "server"),
      message: isErr ? String(errOrMsg.message || errOrMsg) : String(errOrMsg || ""),
      stack: isErr && errOrMsg.stack ? String(errOrMsg.stack).slice(0, 2000) : "",
      extra: extra || {},
    };
    const line = JSON.stringify(entry) + "\n";
    fsp
      .mkdir(DATA_DIR, { recursive: true })
      .then(() => fsp.appendFile(APP_ERROR_LOG_FILE, line, "utf8"))
      .catch(() => {});
  } catch (_) {}
}

// Console mirroring of every [PERF] line is off unless explicitly requested;
// the lines still go to DATA_DIR/perf_diag.log (batched async writes).
const perfDiag = createPerfDiag({
  mirrorToConsole: process.env.HOKM_DIAG_CONSOLE === "1",
  dataDir: DATA_DIR,
  getActive: () => ({
    rooms: typeof rooms !== "undefined" && rooms ? rooms.size : 0,
    clients: wss && wss.clients ? wss.clients.size : 0,
    hosts: typeof countActiveHosts === "function" ? countActiveHosts() : 0,
  }),
});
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
// Profile badge leveling (separate from match levels): own XP + own JSON file.
const profileLevels = createProfileLevelStore({ dataDir: DATA_DIR });
const ADMIN_AUTH_FILE = path.join(__dirname, "admin_auth.json");
const ADMIN_HTML_FILE = path.join(__dirname, "admin.html");
const QUIZ_ADMIN_AUTH_FILE = path.join(__dirname, "quiz_admin_auth.json");
const QUIZ_ADMIN_HTML_FILE = path.join(__dirname, "quiz_admin.html");
const QUIZ_QUESTIONS_FILE = path.join(DATA_DIR, "quiz_questions.json");

const ADMIN_USERS = new Set(
  String(process.env.ADMIN_USERS || "advin,kamyar,admin")
    .split(",")
    .map((u) => u.trim().toLowerCase())
    .filter(Boolean)
);

const LIVE_OBSERVER_BLOCKED_CODE = "MATCH_LIVE_OBSERVER_BLOCKED";
const LIVE_OBSERVER_BLOCKED_MESSAGE =
  "بازی شروع شده است؛ ورود و تماشای زنده فقط برای کسانی ممکن است که قبل از شروع بازی داخل هاست بودند.";
const MAX_LEVEL = 50;
const ONLINE_TICK_MS = 60 * 1000;
const MAX_MATCH_HISTORY_PER_USER = 50;
const LADDER_GAMES = ["all", "hokm", "hokm2", "hokm3", "quiz", "backgammon", "ttt", "minesweeper", "minesweeper4", "minesweeper_team", "chess", "morris", "msduel"];
// Minesweeper keeps three independent ladders, one per play mode.
const MS_LADDER_MODES = ["2p", "ffa4", "team2v2"];
// Independent game level/XP per game; legacy user.level/user.xp belong to Hokm 4P only.
const GAME_LEVEL_GAMES = ["hokm", "hokm2", "hokm3", "quiz", "backgammon", "ttt", "minesweeper", "minesweeper4", "minesweeper_team", "chess", "morris", "msduel"];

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
  "/host_quiz": ["host_quiz.html"],
  "/host_quiz.html": ["host_quiz.html"],
  "/quiz": ["quiz/quiz.html"],
  "/quiz/": ["quiz/quiz.html"],
  "/quiz/quiz.html": ["quiz/quiz.html"],
  "/host_backgammon": ["host_backgammon.html"],
  "/host_backgammon.html": ["host_backgammon.html"],
  "/host_backgammon_ai": ["host_backgammon_ai.html"],
  "/host_backgammon_ai.html": ["host_backgammon_ai.html"],
  "/backgammon": ["backgammon.html"],
  "/backgammon/": ["backgammon.html"],
  "/backgammon.html": ["backgammon.html"],
  "/ttt": ["ttt.html"],
  "/ttt/": ["ttt.html"],
  "/ttt.html": ["ttt.html"],
  "/host_ttt": ["host_ttt.html"],
  "/host_ttt.html": ["host_ttt.html"],
  "/host_ttt_ai": ["host_ttt_ai.html"],
  "/host_ttt_ai.html": ["host_ttt_ai.html"],
  "/minesweeper": ["minesweeper.html"],
  "/minesweeper/": ["minesweeper.html"],
  "/minesweeper.html": ["minesweeper.html"],
  "/host_minesweeper": ["host_minesweeper.html"],
  "/host_minesweeper.html": ["host_minesweeper.html"],
  "/host_minesweeper_ai": ["host_minesweeper_ai.html"],
  "/host_minesweeper_ai.html": ["host_minesweeper_ai.html"],
  "/chess": ["chess.html"],
  "/chess/": ["chess.html"],
  "/chess.html": ["chess.html"],
  "/host_chess": ["host_chess.html"],
  "/host_chess.html": ["host_chess.html"],
  "/host_chess_ai": ["host_chess_ai.html"],
  "/host_chess_ai.html": ["host_chess_ai.html"],
  "/morris": ["morris.html"],
  "/morris/": ["morris.html"],
  "/morris.html": ["morris.html"],
  "/host_morris": ["host_morris.html"],
  "/host_morris.html": ["host_morris.html"],
  "/host_morris_ai": ["host_morris_ai.html"],
  "/host_morris_ai.html": ["host_morris_ai.html"],
  "/msduel": ["msduel.html"],
  "/msduel/": ["msduel.html"],
  "/msduel.html": ["msduel.html"],
  "/host_msduel": ["host_msduel.html"],
  "/host_msduel.html": ["host_msduel.html"],
  "/host_msduel_ai": ["host_msduel_ai.html"],
  "/host_msduel_ai.html": ["host_msduel_ai.html"],
  "/ladder": ["ladder.html", "ladder_2.html"],
  "/ladder.html": ["ladder.html", "ladder_2.html"],
};

function pickRandomBotNames(count = 3, excludeName = "") {
  const safeCount = Math.max(0, Math.min(7, Number(count) || 0));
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

function trailingFreeBotSeats(host, count, maxSeats) {
  const used = new Set(
    (Array.isArray(host && host.players) ? host.players : [])
      .map((p) => Number(p && p.seat))
      .filter((s) => Number.isInteger(s))
  );
  const seats = [];
  for (let s = maxSeats - 1; s >= 0 && seats.length < count; s--) {
    if (!used.has(s)) seats.push(s);
  }
  return seats.sort((a, b) => a - b);
}

// Same rule the 4-player Hokm AI room follows, applied to every game: an AI
// host reserves 1..(players of that game - 1) bot seats so at least one seat
// always stays open for a real human.
function reserveAiHostBots(room, host, requestedBotCount) {
  if (!host) return 0;
  const maxSeats = Math.max(2, maxSeatsForHost(host));
  const maxBots = Math.max(1, maxSeats - 1);
  const raw = Math.floor(Number(requestedBotCount));
  const want = Number.isFinite(raw) && raw > 0 ? Math.min(maxBots, raw) : maxBots;
  const isHokmFamily = host.game === "hokm" || host.game === "hokm2";
  let botSeats = isHokmFamily
    ? defaultBotSeatsForCount(want)
    : trailingFreeBotSeats(host, want, maxSeats);
  if (Array.isArray(host.players) && host.players.length) {
    const used = new Set(
      host.players.map((p) => Number(p && p.seat)).filter((s) => Number.isInteger(s))
    );
    botSeats = botSeats.filter((s) => !used.has(s));
  }
  host.botSeats = botSeats;
  host.botCount = botSeats.length;
  host.botNames = botSeats.length
    ? pickRandomBotNames(botSeats.length, host.hostName || host.owner || host.creator || "")
    : [];
  host.humanSlots = Math.max(1, maxSeats - host.botCount);
  host.isAiHost = true;
  return host.botCount;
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

const rooms = new Map();
const sessions = new Map();
const hostCleanupTimers = new Map();
const onlineTracker = new Map();
// Each game mode keeps its own continent/subregion/country tree so countries
// added or removed for one game never affect the other games' lobbies.
const REGION_GAME_MODES = [GAME_MODE_HOKM, GAME_MODE_HOKM2, GAME_MODE_HOKM3, GAME_MODE_QUIZ, GAME_MODE_BACKGAMMON, GAME_MODE_TTT, GAME_MODE_MINESWEEPER, GAME_MODE_MINESWEEPER4, GAME_MODE_MINESWEEPER_TEAM, GAME_MODE_CHESS, GAME_MODE_MORRIS, GAME_MODE_MSDUEL];
let regionTrees = buildDefaultRegionTrees();
let bannedUsers = {};
let mutedUsers = {};
let dbReady = false;
let usersWriteQueue = Promise.resolve();
let wss = null;
let quizEngine = null;
let backgammonEngine = null;
let tttEngine = null;
let minesweeperEngine = null;
let minesweeper4Engine = null;
let minesweeperTeamEngine = null;
let chessEngine = null;
let morrisEngine = null;
let msduelEngine = null;
let hokm3Engine = null;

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

const jsonStores = new Map();
function jsonStoreFor(filePath, debounceMs = 120) {
  let store = jsonStores.get(filePath);
  if (!store) {
    store = createJsonStore(filePath, { debounceMs, label: path.basename(filePath) });
    jsonStores.set(filePath, store);
  }
  return store;
}

// Single persistence entry point: used to block the event loop with
// mkdirSync/writeFileSync(pretty JSON)/renameSync; now it only schedules an
// async, debounced, coalesced write (see json_store.js).
function writeJsonAtomic(filePath, data, debounceMs = 120) {
  jsonStoreFor(filePath, debounceMs).schedule(data);
}

function markActive(event, fields) {
  perfDiag.note(event, fields);
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

// scrypt is CPU-heavy (~50-100ms); the async variants keep it off the event loop.
function scryptAsync(password, salt, keylen) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(String(password), String(salt), keylen, (err, derived) => {
      if (err) reject(err);
      else resolve(derived);
    });
  });
}

async function hashRoomPasswordAsync(password) {
  const p = String(password || "");
  if (!p) return "";
  const salt = crypto.randomBytes(8).toString("hex");
  const derived = await scryptAsync(p, salt, 32);
  return `${salt}:${derived.toString("hex")}`;
}

async function verifyRoomPasswordAsync(password, storedHash) {
  if (!storedHash) return true;
  const p = String(password || "");
  if (!p) return false;
  const s = String(storedHash);
  let salt = "";
  let expectedHex = "";
  if (s.startsWith("scrypt$")) {
    // Legacy format written by older admin route: scrypt$<salt>$<hex(64 bytes)>
    const parts = s.split("$");
    if (parts.length !== 3) return false;
    salt = parts[1];
    expectedHex = parts[2];
  } else if (s.includes(":")) {
    const parts = s.split(":");
    if (parts.length !== 2) return false;
    salt = parts[0];
    expectedHex = parts[1];
  } else {
    return false;
  }
  if (!salt || !expectedHex || expectedHex.length % 2 !== 0) return false;
  let actualBuf;
  try {
    actualBuf = await scryptAsync(p, salt, expectedHex.length / 2);
  } catch {
    return false;
  }
  const expectedBuf = Buffer.from(expectedHex, "hex");
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

const LOBBY_CATALOG_VERSION = 10;

// Minesweeper family: simple 2P "minesweeper" plus two standalone 4P games
// ("minesweeper4" FFA and "minesweeper_team" 2x2 Team).
function isMsFamilyGame(gm) {
  return gm === GAME_MODE_MINESWEEPER || gm === GAME_MODE_MINESWEEPER4 || gm === GAME_MODE_MINESWEEPER_TEAM;
}

function fixedMsModeForGame(gm) {
  if (gm === GAME_MODE_MINESWEEPER4) return "ffa4";
  if (gm === GAME_MODE_MINESWEEPER_TEAM) return "team2v2";
  if (gm === GAME_MODE_MINESWEEPER) return "2p";
  return "";
}

function msModeForRoom(room) {
  const gm = room ? roomGameMode(room) : "";
  if (!isMsFamilyGame(gm)) return "";
  const fixed = fixedMsModeForGame(gm);
  if (gm === GAME_MODE_MINESWEEPER) return fixed;
  return fixed;
}

function roomGameMode(room) {
  return room ? normalizeGameMode(room.gameMode) : GAME_MODE_HOKM;
}

// Returns the engine instance serving a Minesweeper family game key.
function msEngineForGame(game) {
  if (game === GAME_MODE_MINESWEEPER) return minesweeperEngine;
  if (game === GAME_MODE_MINESWEEPER4) return minesweeper4Engine;
  if (game === GAME_MODE_MINESWEEPER_TEAM) return minesweeperTeamEngine;
  return null;
}

function msSeatsForGame(game) {
  return game === GAME_MODE_MINESWEEPER ? 2 : 4;
}

function msModeForGame(game) {
  return fixedMsModeForGame(game);
}

function makeRoomRecord(r) {
  const gm = normalizeGameMode(r.gameMode);
  return {
    id: String(r.id),
    name: String(r.name || r.id),
    continent: String(r.continent || "Asia"),
    subregion: String(r.subregion || "Middle East"),
    country: String(r.country || "Iran"),
    gameMode: gm,
    msMode: fixedMsModeForGame(gm),
    maxPlayers: clampRoomCapacity(r.maxPlayers, 12),
    minLevel: clampRoomLevel(r.minLevel, 1),
    isAiRoom: Boolean(r.isAiRoom),
    passwordHash: String(r.passwordHash || ""),
    members: new Map(),
    hosts: new Map(),
    aiHosts: new Map(),
  };
}

function getRegionTreeForGame(game) {
  const gm = normalizeGameMode(game);
  if (!Array.isArray(regionTrees[gm]) || !regionTrees[gm].length) {
    regionTrees[gm] = buildDefaultRegionTrees()[gm];
  }
  return regionTrees[gm];
}

// Accepts either the new per-game shape { regionTrees: { hokm, hokm2, quiz } }
// or the legacy single shared `regionTree` (seeds 4P and 2P from it once).
function normalizeRegionTrees(cfg) {
  const defaults = buildDefaultRegionTrees();
  const saved = cfg && cfg.regionTrees && typeof cfg.regionTrees === "object" ? cfg.regionTrees : null;
  const out = {};
  for (const gm of REGION_GAME_MODES) {
    let tree = null;
    if (saved) tree = saved[gm];
    else if (gm !== GAME_MODE_QUIZ && cfg && Array.isArray(cfg.regionTree)) tree = cfg.regionTree;
    out[gm] = Array.isArray(tree) && tree.length ? JSON.parse(JSON.stringify(tree)) : defaults[gm];
  }
  return out;
}

function lobbyConfigMessage() {
  return { type: "LOBBY_CONFIG", regionTree: regionTrees[GAME_MODE_HOKM] || [], regionTrees };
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
      gameMode: roomGameMode(room),
      msMode: msModeForRoom(room),
      maxPlayers: room.maxPlayers,
      minLevel: clampRoomLevel(room.minLevel, 1),
      isAiRoom: Boolean(room.isAiRoom),
      passwordHash: room.passwordHash || "",
    });
  }
  return {
    catalogVersion: LOBBY_CATALOG_VERSION,
    regionTree: regionTrees[GAME_MODE_HOKM] || [],
    regionTrees,
    rooms: serializedRooms,
  };
}

// Returns true when the resulting catalog should be persisted.
function applyLobbyConfigPayload(cfg) {
  const hadRegionTrees = Boolean(cfg && cfg.regionTrees && typeof cfg.regionTrees === "object");
  regionTrees = normalizeRegionTrees(cfg);

  rooms.clear();
  let changed = !hadRegionTrees;
  if (cfg && Array.isArray(cfg.rooms) && cfg.rooms.length) {
    for (const r of cfg.rooms) {
      if (!r || !r.id) continue;
      const mode = inferGameModeForRoom(r);
      if (!r.gameMode || normalizeGameMode(r.gameMode) !== mode) changed = true;
      rooms.set(String(r.id), makeRoomRecord({ ...r, gameMode: mode }));
    }
    // Catalogs saved before game modes existed have no dedicated 2P rooms and
    // no gameMode on 4P rooms: upgrade once, then respect admin deletions.
    const savedVersion = Number(cfg.catalogVersion || 0);
    if (savedVersion < 2) {
      for (const d of buildDefaultRooms()) {
        if (rooms.has(d.id)) continue;
        rooms.set(d.id, makeRoomRecord(d));
        changed = true;
      }
      changed = true;
    } else if (savedVersion < LOBBY_CATALOG_VERSION) {
      // v3: add the new default 2P AI rooms. v4: add the default Advin Quiz rooms.
      // v5: add the default Backgammon rooms. v6: add the default Minesweeper rooms
      // v7: add the default Chess rooms. v8: add the default Morris and Minesweeper Duel rooms.
      // v9: add the default 3-Player Hokm (Hokm3) rooms.
      // v10: split 4P FFA / 4P Team Minesweeper into standalone games (same room IDs;
      // legacy rooms migrate in place via inferGameModeForRoom).
      // Admin deletions of older rooms are respected.
      for (const d of buildDefaultRooms()) {
        const isNewHokm2Ai = savedVersion < 3 && d.isAiRoom && d.gameMode === GAME_MODE_HOKM2;
        const isNewQuiz = savedVersion < 4 && d.gameMode === GAME_MODE_QUIZ;
        const isNewBackgammon = savedVersion < 5 && d.gameMode === GAME_MODE_BACKGAMMON;
        const isNewTtt = savedVersion < 6 && d.gameMode === GAME_MODE_TTT;
        const isNewMinesweeper = savedVersion < 6 && d.gameMode === GAME_MODE_MINESWEEPER;
        const isNewChess = savedVersion < 7 && d.gameMode === GAME_MODE_CHESS;
        const isNewMorris = savedVersion < 8 && d.gameMode === GAME_MODE_MORRIS;
        const isNewMsDuel = savedVersion < 8 && d.gameMode === GAME_MODE_MSDUEL;
        const isNewHokm3 = savedVersion < 9 && d.gameMode === GAME_MODE_HOKM3;
        const isNewMs4 = savedVersion < 10 && d.gameMode === GAME_MODE_MINESWEEPER4;
        const isNewMsTeam = savedVersion < 10 && d.gameMode === GAME_MODE_MINESWEEPER_TEAM;
        if (!isNewHokm2Ai && !isNewQuiz && !isNewBackgammon && !isNewTtt && !isNewMinesweeper && !isNewChess && !isNewMorris && !isNewMsDuel && !isNewHokm3 && !isNewMs4 && !isNewMsTeam) continue;
        if (rooms.has(d.id)) continue;
        rooms.set(d.id, makeRoomRecord(d));
        changed = true;
      }
      changed = true;
    }
    return changed;
  }

  for (const d of buildDefaultRooms()) {
    rooms.set(d.id, makeRoomRecord(d));
  }
  return true;
}

function saveLobbyConfig() {
  const payload = buildLobbyConfigPayload();
  writeJsonAtomic(LOBBY_CONFIG_FILE, payload, 200);
  if (dbReady && process.env.DATABASE_URL) {
    saveLobbySettings("default", payload).catch((err) => {
      console.error("Postgres saveLobbySettings failed:", err.message);
    });
  }
}

function loadLobbyConfig() {
  const cfg = readJsonSafe(LOBBY_CONFIG_FILE, null);
  const needsSave = applyLobbyConfigPayload(cfg);
  if (needsSave) {
    writeJsonAtomic(LOBBY_CONFIG_FILE, buildLobbyConfigPayload(), 50);
  }
}

async function syncLobbyConfigFromDb() {
  if (!dbReady || !process.env.DATABASE_URL) return;
  try {
    const dbCfg = await loadLobbySettings("default");
    if (dbCfg && Array.isArray(dbCfg.rooms) && dbCfg.rooms.length) {
      applyLobbyConfigPayload(dbCfg);
      writeJsonAtomic(LOBBY_CONFIG_FILE, buildLobbyConfigPayload(), 50);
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
    const kickLobbyMode = roomGameMode(room);
    if (clientWs.meta) {
      clientWs.meta.roomId = null;
      clientWs.meta.lobbyGame = kickLobbyMode;
    }
    send(clientWs, {
      type: "KICKED_FROM_ROOM",
      roomId: room.id,
      roomName: room.name || room.id,
      gameMode: kickLobbyMode,
      expiresAt,
      reason: roomKicks[roomId][key].reason,
    });
    send(clientWs, { type: "LEFT_ROOM", roomId: room.id, gameMode: kickLobbyMode, forced: true });
    send(clientWs, { type: "LOBBY_ROOMS", rooms: getLobbyRoomsSummary(kickLobbyMode) });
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

function normalizeGameLevelGame(game) {
  const g = String(game || "").trim().toLowerCase();
  if (GAME_LEVEL_GAMES.includes(g)) return g;
  const mapped = normalizeLadderGame(g);
  return mapped === "all" ? "hokm" : mapped;
}

function ensureUserGameLevels(user) {
  if (!user || typeof user !== "object") {
    const fallback = {};
    for (const g of GAME_LEVEL_GAMES) fallback[g] = { level: 1, xp: 0 };
    return fallback;
  }
  if (!user.gameLevels || typeof user.gameLevels !== "object") user.gameLevels = {};
  const gl = user.gameLevels;
  // Hokm 4P inherits the legacy global level/xp of existing accounts once.
  if (!gl.hokm || typeof gl.hokm !== "object") {
    gl.hokm = { level: clampRoomLevel(user.level, 1), xp: Math.max(0, Number(user.xp) || 0) };
  } else {
    gl.hokm.level = clampRoomLevel(gl.hokm.level, 1);
    gl.hokm.xp = Math.max(0, Math.floor(Number(gl.hokm.xp) || 0));
  }
  for (const g of GAME_LEVEL_GAMES) {
    if (g === "hokm") continue;
    if (!gl[g] || typeof gl[g] !== "object") {
      gl[g] = { level: 1, xp: 0 };
    } else {
      gl[g].level = clampRoomLevel(gl[g].level, 1);
      gl[g].xp = Math.max(0, Math.floor(Number(gl[g].xp) || 0));
    }
  }
  // Legacy fields stay mirrored to Hokm 4P for older endpoints and Postgres.
  user.level = gl.hokm.level;
  user.xp = gl.hokm.xp;
  return gl;
}

function getGameLevelInfo(user, game = "hokm") {
  const g = normalizeGameLevelGame(game);
  const gl = ensureUserGameLevels(user);
  const level = clampRoomLevel(gl[g].level, 1);
  const xp = Math.max(0, Number(gl[g].xp) || 0);
  return { level, xp, nextLevelXp: getXpNeededForLevel(level), xpPct: computeXpPct(level, xp) };
}

function applyGameXpGain(user, game, deltaXp) {
  const g = normalizeGameLevelGame(game);
  const gl = ensureUserGameLevels(user);
  const updated = applyXpGain(gl[g].level, gl[g].xp, deltaXp);
  gl[g].level = updated.level;
  gl[g].xp = updated.xp;
  if (g === "hokm") {
    user.level = updated.level;
    user.xp = updated.xp;
  }
  return updated;
}

// Lets the legacy game engines keep reading/writing user.level and user.xp
// while each engine's level/XP is actually stored under user.gameLevels[game].
function createGameScopedUsersStore(realStore, game) {
  const g = normalizeGameLevelGame(game);
  const rawUsers = realStore && realStore.users && typeof realStore.users === "object" ? realStore.users : {};
  const wrapUser = (u) => {
    if (!u || typeof u !== "object") return u;
    return new Proxy(u, {
      get(target, prop) {
        if (prop === "level") return ensureUserGameLevels(target)[g].level;
        if (prop === "xp") return ensureUserGameLevels(target)[g].xp;
        return target[prop];
      },
      set(target, prop, value) {
        if (prop === "level") {
          ensureUserGameLevels(target)[g].level = clampRoomLevel(value, 1);
          return true;
        }
        if (prop === "xp") {
          ensureUserGameLevels(target)[g].xp = Math.max(0, Math.floor(Number(value) || 0));
          return true;
        }
        target[prop] = value;
        return true;
      },
    });
  };
  const usersProxy = new Proxy(rawUsers, {
    get(target, prop) {
      if (typeof prop === "symbol") return target[prop];
      const v = target[prop];
      if (v && typeof v === "object") return wrapUser(v);
      return typeof v === "function" ? v.bind(target) : v;
    },
    set(target, prop, value) {
      target[prop] = value;
      return true;
    },
    has(target, prop) {
      return prop in target;
    },
    ownKeys(target) {
      return Reflect.ownKeys(target);
    },
    getOwnPropertyDescriptor(target, prop) {
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
    deleteProperty(target, prop) {
      delete target[prop];
      return true;
    },
  });
  return new Proxy(realStore || {}, {
    get(target, prop) {
      if (prop === "users") return usersProxy;
      if (prop === "__realStore") return target;
      return target[prop];
    },
    set(target, prop, value) {
      if (prop === "users") return true;
      target[prop] = value;
      return true;
    },
  });
}

function createEngineDepsWithGameLevel(game, baseDeps) {
  return {
    ...baseDeps,
    loadUsersStore: () => createGameScopedUsersStore(loadUsersStore(), game),
    saveUsersStore: (store) => saveUsersStore(store && store.__realStore ? store.__realStore : store),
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
  if (
    ["hokm3", "hokm_3", "hokm-3", "hokm 3", "hokm3p", "hokm_3p", "3p", "3", "3player", "3-player", "three player", "حکم سه نفره", "حکم ۳ نفره", "۳ نفره", "سه نفره"].includes(g)
  ) {
    return "hokm3";
  }
  if (["hokm2", "hokm_2", "hokm-2", "hokm 2", "hokm2p", "2p", "2", "2player", "2-player"].includes(g)) {
    return "hokm2";
  }
  if (["quiz", "advin_quiz", "advin-quiz", "advinquiz", "quiz2", "کوییز", "کوئیز"].includes(g)) {
    return "quiz";
  }
  if (
    ["backgammon", "back_gammon", "back-gammon", "takhteh", "takhteh_nard", "takhteh-nard", "nard", "تخته نرد", "تخته‌نرد", "نرد"].includes(g)
  ) {
    return "backgammon";
  }
  if (
    ["ttt", "tic_tac_toe", "tic-tac-toe", "tictactoe", "tic tac toe", "doz", "دوز", "xo"].includes(g)
  ) {
    return "ttt";
  }
  if (["chess", "chessboard", "chess_board", "chess-board", "shatranj", "شطرنج"].includes(g)) {
    return "chess";
  }
  if (
    ["minesweeper4", "minesweeper_4", "minesweeper-4", "minesweeper_4p", "minesweeper-4p", "minesweeper 4p", "minesweeper4p", "minesweeper_ffa", "minesweeper-ffa", "minesweeper ffa", "ms_4", "ms-4", "ms4", "ffa4", "مین روب 4 نفره", "مین روب ۴ نفره", "مین‌روب 4 نفره", "مین‌روب ۴ نفره", "مین‌روب 4نفره", "مین‌روب ۴نفره", "مین روب چهار نفره", "مین‌روب چهار نفره"].includes(g)
  ) {
    return "minesweeper4";
  }
  if (
    ["minesweeper_team", "minesweeper-team", "minesweeper team", "minesweeperteam", "minesweeper_2v2", "minesweeper-2v2", "minesweeper 2v2", "minesweeper_2x2", "minesweeper-2x2", "minesweeper 2x2", "minesweeper_team2v2", "minesweeper team2v2", "ms_team", "ms-team", "ms team", "msteam", "team2v2", "مین روب تیمی", "مین‌روب تیمی", "مین یاب تیمی", "مین‌یاب تیمی", "مین روب 2x2", "مین‌روب 2x2", "مین‌روب ۲×۲", "مین‌روب 2×2"].includes(g)
  ) {
    return "minesweeper_team";
  }
  if (
    ["minesweeper", "mine_sweeper", "mine-sweeper", "mines", "مین روب", "مین‌روب", "مین یاب", "مین‌یاب"].includes(g)
  ) {
    return "minesweeper";
  }
  if (
    ["morris", "morris_game", "morris-game", "nine_mens_morris", "three_mens_morris", "موریس", "مهره برداری", "مهره‌برداری", "دوز مهره", "دوز مهره‌برداری"].includes(g)
  ) {
    return "morris";
  }
  if (
    ["msduel", "ms_duel", "ms-duel", "minesweeper_duel", "minesweeper-duel", "duel_minesweeper", "duel-minesweeper", "mineduel", "مین روب رقابتی", "مین‌روب رقابتی", "دوئل مین", "دوئل مین‌روب"].includes(g)
  ) {
    return "msduel";
  }
  if (g === "hokm") return "hokm";
  return "hokm";
}

function normalizeLadderSort(sort) {
  const s = String(sort || "ladder").trim().toLowerCase();
  if (["ladder", "level", "xp", "online"].includes(s)) return s;
  return "ladder";
}

function createDefaultLadderEntry() {
  return { points: 1000, wins: 0, losses: 0, season: 1 };
}

function ensureUserGameLadders(user) {
  if (!user || typeof user !== "object") {
    return {
      hokm: createDefaultLadderEntry(),
      hokm2: createDefaultLadderEntry(),
      quiz: createDefaultLadderEntry(),
      backgammon: createDefaultLadderEntry(),
      ttt: createDefaultLadderEntry(),
      chess: {
        points: 1000,
        wins: 0,
        losses: 0,
        draws: 0,
        season: 1,
        ai: { wins: 0, losses: 0, draws: 0 },
      },
      minesweeper: {
        points: 1000,
        wins: 0,
        losses: 0,
        season: 1,
        ai: { wins: 0, losses: 0 },
        modes: {
          "2p": createDefaultLadderEntry(),
          ffa4: createDefaultLadderEntry(),
          team2v2: createDefaultLadderEntry(),
        },
      },
      minesweeper4: {
        points: 1000,
        wins: 0,
        losses: 0,
        season: 1,
        ai: { wins: 0, losses: 0 },
      },
      minesweeper_team: {
        points: 1000,
        wins: 0,
        losses: 0,
        season: 1,
        ai: { wins: 0, losses: 0 },
      },
      morris: {
        points: 1000,
        wins: 0,
        losses: 0,
        draws: 0,
        season: 1,
        ai: { wins: 0, losses: 0, draws: 0 },
      },
      msduel: {
        points: 1000,
        wins: 0,
        losses: 0,
        draws: 0,
        season: 1,
        ai: { wins: 0, losses: 0, draws: 0 },
      },
      hokm3: {
        points: 1000,
        wins: 0,
        losses: 0,
        draws: 0,
        season: 1,
        ai: { wins: 0, losses: 0, draws: 0 },
      },
    };
  }
  const basePoints = Number.isFinite(Number(user.ladderPoints)) ? Number(user.ladderPoints) : 1000;
  const baseWins = Math.max(0, Number(user.wins) || 0);
  const baseLosses = Math.max(0, Number(user.losses) || 0);
  if (!user.gameLadders || typeof user.gameLadders !== "object") {
    user.gameLadders = {};
  }
  // Hokm 4P ladder: legacy users inherit their existing ladderPoints/wins/losses once.
  if (!user.gameLadders.hokm || typeof user.gameLadders.hokm !== "object") {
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
  // Hokm 2P ladder: completely independent and never seeded from the 4P ladder.
  if (!user.gameLadders.hokm2 || typeof user.gameLadders.hokm2 !== "object") {
    user.gameLadders.hokm2 = createDefaultLadderEntry();
  } else {
    user.gameLadders.hokm2.points = Number.isFinite(Number(user.gameLadders.hokm2.points))
      ? Number(user.gameLadders.hokm2.points)
      : 1000;
    user.gameLadders.hokm2.wins = Math.max(0, Number(user.gameLadders.hokm2.wins) || 0);
    user.gameLadders.hokm2.losses = Math.max(0, Number(user.gameLadders.hokm2.losses) || 0);
    user.gameLadders.hokm2.season = Math.max(1, Number(user.gameLadders.hokm2.season) || 1);
  }
  // Advin Quiz ladder: completely independent from the Hokm ladders.
  if (!user.gameLadders.quiz || typeof user.gameLadders.quiz !== "object") {
    user.gameLadders.quiz = createDefaultLadderEntry();
  } else {
    user.gameLadders.quiz.points = Number.isFinite(Number(user.gameLadders.quiz.points))
      ? Number(user.gameLadders.quiz.points)
      : 1000;
    user.gameLadders.quiz.wins = Math.max(0, Number(user.gameLadders.quiz.wins) || 0);
    user.gameLadders.quiz.losses = Math.max(0, Number(user.gameLadders.quiz.losses) || 0);
    user.gameLadders.quiz.season = Math.max(1, Number(user.gameLadders.quiz.season) || 1);
  }
  // Backgammon ladder: completely independent from the other ladders.
  if (!user.gameLadders.backgammon || typeof user.gameLadders.backgammon !== "object") {
    user.gameLadders.backgammon = createDefaultLadderEntry();
  } else {
    user.gameLadders.backgammon.points = Number.isFinite(Number(user.gameLadders.backgammon.points))
      ? Number(user.gameLadders.backgammon.points)
      : 1000;
    user.gameLadders.backgammon.wins = Math.max(0, Number(user.gameLadders.backgammon.wins) || 0);
    user.gameLadders.backgammon.losses = Math.max(0, Number(user.gameLadders.backgammon.losses) || 0);
    user.gameLadders.backgammon.season = Math.max(1, Number(user.gameLadders.backgammon.season) || 1);
  }
  // Tic-Tac-Toe ladder: independent of the other games, and additionally keeps
  // draws + separate AI-room statistics (AI never changes points/wins/losses).
  if (!user.gameLadders.ttt || typeof user.gameLadders.ttt !== "object") {
    user.gameLadders.ttt = createDefaultLadderEntry();
  } else {
    user.gameLadders.ttt.points = Number.isFinite(Number(user.gameLadders.ttt.points))
      ? Number(user.gameLadders.ttt.points)
      : 1000;
    user.gameLadders.ttt.wins = Math.max(0, Number(user.gameLadders.ttt.wins) || 0);
    user.gameLadders.ttt.losses = Math.max(0, Number(user.gameLadders.ttt.losses) || 0);
    user.gameLadders.ttt.season = Math.max(1, Number(user.gameLadders.ttt.season) || 1);
  }
  user.gameLadders.ttt.draws = Math.max(0, Number(user.gameLadders.ttt.draws) || 0);
  const aiStats = user.gameLadders.ttt.ai && typeof user.gameLadders.ttt.ai === "object" ? user.gameLadders.ttt.ai : {};
  user.gameLadders.ttt.ai = {
    wins: Math.max(0, Number(aiStats.wins) || 0),
    losses: Math.max(0, Number(aiStats.losses) || 0),
    draws: Math.max(0, Number(aiStats.draws) || 0),
  };
  // Chess ladder (شطرنج): a dedicated, fully independent ladder with draws and a
  // separate AI-room record (ladders.chess.ai) that never affects the PvP ladder.
  if (!user.gameLadders.chess || typeof user.gameLadders.chess !== "object") {
    user.gameLadders.chess = createDefaultLadderEntry();
  } else {
    user.gameLadders.chess.points = Number.isFinite(Number(user.gameLadders.chess.points))
      ? Number(user.gameLadders.chess.points)
      : 1000;
    user.gameLadders.chess.wins = Math.max(0, Number(user.gameLadders.chess.wins) || 0);
    user.gameLadders.chess.losses = Math.max(0, Number(user.gameLadders.chess.losses) || 0);
    user.gameLadders.chess.season = Math.max(1, Number(user.gameLadders.chess.season) || 1);
  }
  user.gameLadders.chess.draws = Math.max(0, Number(user.gameLadders.chess.draws) || 0);
  const chessAiStats =
    user.gameLadders.chess.ai && typeof user.gameLadders.chess.ai === "object" ? user.gameLadders.chess.ai : {};
  user.gameLadders.chess.ai = {
    wins: Math.max(0, Number(chessAiStats.wins) || 0),
    losses: Math.max(0, Number(chessAiStats.losses) || 0),
    draws: Math.max(0, Number(chessAiStats.draws) || 0),
  };
  // Minesweeper ladder: independent of the other games, plus a separate AI-room
  // record (ladders.minesweeper.ai) that never touches the PvP points/wins/losses.
  if (!user.gameLadders.minesweeper || typeof user.gameLadders.minesweeper !== "object") {
    user.gameLadders.minesweeper = createDefaultLadderEntry();
  } else {
    user.gameLadders.minesweeper.points = Number.isFinite(Number(user.gameLadders.minesweeper.points))
      ? Number(user.gameLadders.minesweeper.points)
      : 1000;
    user.gameLadders.minesweeper.wins = Math.max(0, Number(user.gameLadders.minesweeper.wins) || 0);
    user.gameLadders.minesweeper.losses = Math.max(0, Number(user.gameLadders.minesweeper.losses) || 0);
    user.gameLadders.minesweeper.season = Math.max(1, Number(user.gameLadders.minesweeper.season) || 1);
  }
  const msAiStats =
    user.gameLadders.minesweeper.ai && typeof user.gameLadders.minesweeper.ai === "object"
      ? user.gameLadders.minesweeper.ai
      : {};
  user.gameLadders.minesweeper.ai = {
    wins: Math.max(0, Number(msAiStats.wins) || 0),
    losses: Math.max(0, Number(msAiStats.losses) || 0),
  };
  // Independent ladder per minesweeper mode: 2p, ffa4 (4-player), team2v2.
  const rawMsModes =
    user.gameLadders.minesweeper.modes && typeof user.gameLadders.minesweeper.modes === "object"
      ? user.gameLadders.minesweeper.modes
      : {};
  const msModes = {};
  for (const mk of MS_LADDER_MODES) {
    const raw = rawMsModes[mk] && typeof rawMsModes[mk] === "object" ? rawMsModes[mk] : {};
    msModes[mk] = {
      points: Number.isFinite(Number(raw.points)) ? Number(raw.points) : 1000,
      wins: Math.max(0, Number(raw.wins) || 0),
      losses: Math.max(0, Number(raw.losses) || 0),
      season: Math.max(1, Number(raw.season) || 1),
    };
  }
  user.gameLadders.minesweeper.modes = msModes;
  // Standalone 4P Minesweeper games (4-player FFA and 4-player Team 2x2): fresh
  // independent ladders; they are never seeded from or written to ladders.minesweeper.
  for (const msKey of ["minesweeper4", "minesweeper_team"]) {
    if (!user.gameLadders[msKey] || typeof user.gameLadders[msKey] !== "object") {
      user.gameLadders[msKey] = createDefaultLadderEntry();
    } else {
      user.gameLadders[msKey].points = Number.isFinite(Number(user.gameLadders[msKey].points))
        ? Number(user.gameLadders[msKey].points)
        : 1000;
      user.gameLadders[msKey].wins = Math.max(0, Number(user.gameLadders[msKey].wins) || 0);
      user.gameLadders[msKey].losses = Math.max(0, Number(user.gameLadders[msKey].losses) || 0);
      user.gameLadders[msKey].season = Math.max(1, Number(user.gameLadders[msKey].season) || 1);
    }
    const msKeyAi =
      user.gameLadders[msKey].ai && typeof user.gameLadders[msKey].ai === "object" ? user.gameLadders[msKey].ai : {};
    user.gameLadders[msKey].ai = {
      wins: Math.max(0, Number(msKeyAi.wins) || 0),
      losses: Math.max(0, Number(msKeyAi.losses) || 0),
    };
  }
  // Morris (دوز مهره‌برداری) ladder: dedicated, independent ladder with draws and a
  // separate AI-room record (ladders.morris.ai) that never affects PvP points.
  if (!user.gameLadders.morris || typeof user.gameLadders.morris !== "object") {
    user.gameLadders.morris = createDefaultLadderEntry();
  } else {
    user.gameLadders.morris.points = Number.isFinite(Number(user.gameLadders.morris.points))
      ? Number(user.gameLadders.morris.points)
      : 1000;
    user.gameLadders.morris.wins = Math.max(0, Number(user.gameLadders.morris.wins) || 0);
    user.gameLadders.morris.losses = Math.max(0, Number(user.gameLadders.morris.losses) || 0);
    user.gameLadders.morris.season = Math.max(1, Number(user.gameLadders.morris.season) || 1);
  }
  user.gameLadders.morris.draws = Math.max(0, Number(user.gameLadders.morris.draws) || 0);
  const morrisAiStats =
    user.gameLadders.morris.ai && typeof user.gameLadders.morris.ai === "object" ? user.gameLadders.morris.ai : {};
  user.gameLadders.morris.ai = {
    wins: Math.max(0, Number(morrisAiStats.wins) || 0),
    losses: Math.max(0, Number(morrisAiStats.losses) || 0),
    draws: Math.max(0, Number(morrisAiStats.draws) || 0),
  };
  // Minesweeper Duel (مین‌روب رقابتی) ladder: dedicated, independent ladder with
  // draws and a separate AI-room record (ladders.msduel.ai).
  if (!user.gameLadders.msduel || typeof user.gameLadders.msduel !== "object") {
    user.gameLadders.msduel = createDefaultLadderEntry();
  } else {
    user.gameLadders.msduel.points = Number.isFinite(Number(user.gameLadders.msduel.points))
      ? Number(user.gameLadders.msduel.points)
      : 1000;
    user.gameLadders.msduel.wins = Math.max(0, Number(user.gameLadders.msduel.wins) || 0);
    user.gameLadders.msduel.losses = Math.max(0, Number(user.gameLadders.msduel.losses) || 0);
    user.gameLadders.msduel.season = Math.max(1, Number(user.gameLadders.msduel.season) || 1);
  }
  user.gameLadders.msduel.draws = Math.max(0, Number(user.gameLadders.msduel.draws) || 0);
  const msduelAiStats =
    user.gameLadders.msduel.ai && typeof user.gameLadders.msduel.ai === "object" ? user.gameLadders.msduel.ai : {};
  user.gameLadders.msduel.ai = {
    wins: Math.max(0, Number(msduelAiStats.wins) || 0),
    losses: Math.max(0, Number(msduelAiStats.losses) || 0),
    draws: Math.max(0, Number(msduelAiStats.draws) || 0),
  };
  // 3-Player Hokm (حکم سه نفره) ladder: dedicated, independent ladder with
  // runner-up places counted in draws and a separate AI-room record (ladders.hokm3.ai).
  if (!user.gameLadders.hokm3 || typeof user.gameLadders.hokm3 !== "object") {
    user.gameLadders.hokm3 = createDefaultLadderEntry();
  } else {
    user.gameLadders.hokm3.points = Number.isFinite(Number(user.gameLadders.hokm3.points))
      ? Number(user.gameLadders.hokm3.points)
      : 1000;
    user.gameLadders.hokm3.wins = Math.max(0, Number(user.gameLadders.hokm3.wins) || 0);
    user.gameLadders.hokm3.losses = Math.max(0, Number(user.gameLadders.hokm3.losses) || 0);
    user.gameLadders.hokm3.season = Math.max(1, Number(user.gameLadders.hokm3.season) || 1);
  }
  user.gameLadders.hokm3.draws = Math.max(0, Number(user.gameLadders.hokm3.draws) || 0);
  const hokm3AiStats =
    user.gameLadders.hokm3.ai && typeof user.gameLadders.hokm3.ai === "object" ? user.gameLadders.hokm3.ai : {};
  user.gameLadders.hokm3.ai = {
    wins: Math.max(0, Number(hokm3AiStats.wins) || 0),
    losses: Math.max(0, Number(hokm3AiStats.losses) || 0),
    draws: Math.max(0, Number(hokm3AiStats.draws) || 0),
  };
  return user.gameLadders;
}

function computeUserScores(user, game = "hokm") {
  const g = normalizeLadderGame(game);
  const ladders = ensureUserGameLadders(user);
  const levelInfo = getGameLevelInfo(user, g === "all" ? "hokm" : g);
  const level = levelInfo.level;
  const xp = levelInfo.xp;
  const onlineMinutes = Math.max(0, Number(user?.onlinePoints) || 0);
  const onlineSeconds = onlineMinutes * 60;

  let ladderPoints = 1000;
  let wins = 0;
  let losses = 0;
  let draws = 0;
  let season = 1;

  if (g === "all") {
    const entries = [ladders.hokm, ladders.hokm2, ladders.hokm3, ladders.quiz, ladders.backgammon, ladders.ttt, ladders.minesweeper, ladders.minesweeper4, ladders.minesweeper_team, ladders.chess, ladders.morris, ladders.msduel].filter(Boolean);
    if (entries.length) {
      ladderPoints = Math.round(
        entries.reduce((acc, e) => acc + (Number.isFinite(Number(e.points)) ? Number(e.points) : 1000), 0) /
          entries.length
      );
      wins = entries.reduce((acc, e) => acc + (Number(e.wins) || 0), 0);
      losses = entries.reduce((acc, e) => acc + (Number(e.losses) || 0), 0);
      draws = entries.reduce((acc, e) => acc + (Number(e.draws) || 0), 0);
      season = Math.max(...entries.map((e) => Number(e.season) || 1));
    }
  } else {
    const entry = ladders[g] || ladders.hokm || createDefaultLadderEntry();
    ladderPoints = Number.isFinite(Number(entry.points)) ? Number(entry.points) : 1000;
    wins = Number(entry.wins) || 0;
    losses = Number(entry.losses) || 0;
    draws = Number(entry.draws) || 0;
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
    draws,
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

async function adminResetGameLadder({ actorUsername, game = "hokm", resetPointsTo = 1000, archiveSeason = true, username = "" }) {
  const actorKey = normalizeUserKey(actorUsername);
  const configAdminKey = adminGuard && adminGuard.config ? normalizeUserKey(adminGuard.config.username) : "";
  if (!isAdminUser(actorUsername) && !(configAdminKey && actorKey === configAdminKey)) {
    throw new Error("FORBIDDEN_ADMIN_ONLY");
  }
  const targetGame = normalizeLadderGame(game);
  if (targetGame === "all") {
    throw new Error("SPECIFIC_GAME_REQUIRED");
  }
  const targetPoints = Number.isFinite(Number(resetPointsTo)) ? Number(resetPointsTo) : 1000;
  const singleKey = normalizeUserKey(username);
  const singleMode = singleKey.length > 0;

  return withUsersLock(async () => {
    const store = loadUsersStore();
    const snapshot = [];
    let affected = 0;
    let matchedUsername = "";

    if (singleMode) {
      const targetUser = Object.values(store.users || {}).find(
        (u) => u && normalizeUserKey(u.username) === singleKey
      );
      if (!targetUser) {
        throw new Error("USER_NOT_FOUND");
      }
      matchedUsername = targetUser.username;
    }

    for (const user of Object.values(store.users || {})) {
      if (!user) continue;
      if (singleMode && normalizeUserKey(user.username) !== singleKey) continue;
      ensureUserGameLevels(user);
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
      // Single-user reset corrects one player's ladder without starting a new season.
      const nextSeason = singleMode ? (Number(prev.season) || 1) : (Number(prev.season) || 1) + 1;
      ladders[targetGame] = {
        points: targetPoints,
        wins: 0,
        losses: 0,
        season: nextSeason,
      };
      // Tic-Tac-Toe additionally stores draws and AI-room stats; keep the shape
      // intact when its ladder is reset so ensureUserGameLadders never has to
      // rebuild it (AI stats are not part of the PvP ladder and are kept as-is).
      if (targetGame === "ttt" || targetGame === "chess" || targetGame === "morris" || targetGame === "msduel" || targetGame === "hokm3") {
        ladders[targetGame].draws = 0;
        const prevAi = prev && prev.ai && typeof prev.ai === "object" ? prev.ai : {};
        ladders[targetGame].ai = {
          wins: Math.max(0, Number(prevAi.wins) || 0),
          losses: Math.max(0, Number(prevAi.losses) || 0),
          draws: Math.max(0, Number(prevAi.draws) || 0),
        };
      }
      // Standalone 4P Minesweeper games keep their own AI-room record separate;
      // resetting the PvP ladder preserves the AI record as-is.
      if (targetGame === "minesweeper4" || targetGame === "minesweeper_team") {
        const prevAi = prev && prev.ai && typeof prev.ai === "object" ? prev.ai : {};
        ladders[targetGame].ai = {
          wins: Math.max(0, Number(prevAi.wins) || 0),
          losses: Math.max(0, Number(prevAi.losses) || 0),
        };
      }
      // Minesweeper keeps its AI-room record separate; resetting the PvP ladder
      // preserves the AI record as-is.
      if (targetGame === "minesweeper") {
        const prevAi = prev && prev.ai && typeof prev.ai === "object" ? prev.ai : {};
        ladders[targetGame].ai = {
          wins: Math.max(0, Number(prevAi.wins) || 0),
          losses: Math.max(0, Number(prevAi.losses) || 0),
        };
        // Resetting the minesweeper ladder resets all three per-mode ladders too.
        ladders[targetGame].modes = {};
        for (const mk of MS_LADDER_MODES) {
          ladders[targetGame].modes[mk] = {
            points: targetPoints,
            wins: 0,
            losses: 0,
            season: nextSeason,
          };
        }
      }
      if (targetGame === "hokm") {
        user.ladderPoints = ladders[targetGame].points;
        user.wins = 0;
        user.losses = 0;
        // The Postgres players table mirrors the 4P (hokm) ladder only.
        upsertPlayerToPostgres({
          username: user.username,
          uid: user.uid ?? null,
          level: clampRoomLevel(user.level, 1),
          xp: Math.max(0, Number(user.xp) || 0),
          ladderPoints: ladders.hokm.points,
          wins: 0,
          losses: 0,
        }).catch(() => {});
      }
      affected++;
    }

    saveUsersStore(store);

    if (archiveSeason) {
      appendLadderArchive({
        archivedAt: new Date().toISOString(),
        actor: actorUsername,
        game: targetGame,
        resetPointsTo: targetPoints,
        playersCount: snapshot.length,
        ...(singleMode ? { scope: "user", username: matchedUsername } : {}),
        snapshot,
      });
    }

    return singleMode
      ? { ok: true, game: targetGame, affected, scope: "user", username: matchedUsername }
      : { ok: true, game: targetGame, affected, scope: "all" };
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
    ensureUserGameLevels(u);
    if (!Array.isArray(u.matchHistory)) u.matchHistory = [];
  }

  nextUid = Math.max(nextUid, maxUid + 1, 1);
  return { nextUid, users };
}

let usersStoreCache = { sig: "", store: null, loaded: false };

// users.json is loaded once into memory (this process is its only writer).
// Previously every loadUsersStore() call ran mkdirSync+existsSync+statSync and
// every save re-normalized all users + wrote pretty JSON synchronously.
function ensureUsersStore() {
  if (usersStoreCache.loaded && usersStoreCache.store) {
    return usersStoreCache.store;
  }
  try {
    if (!fs.existsSync(USERS_FILE)) {
      const initial = { nextUid: 1, users: {} };
      usersStoreCache = { sig: "", store: initial, loaded: true };
      writeJsonAtomic(USERS_FILE, initial, 100);
      return initial;
    }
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
          typeof u.ladderPoints !== "number" ||
          !u.gameLevels ||
          typeof u.gameLevels !== "object"
      );
    usersStoreCache = { sig: "", store: normalized, loaded: true };
    if (hadMissing) {
      saveUsersStore(normalized);
    }
    return normalized;
  } catch (err) {
    // Never overwrite an unreadable users.json: keep the file aside first.
    try {
      const backup = `${USERS_FILE}.corrupt-${Date.now()}`;
      if (fs.existsSync(USERS_FILE)) fs.renameSync(USERS_FILE, backup);
      console.error("[users] users.json unreadable, backed up to", backup, err && err.message);
    } catch (_) {}
    const initial = { nextUid: 1, users: {} };
    usersStoreCache = { sig: "", store: initial, loaded: true };
    return initial;
  }
}

function loadUsersStore() {
  return ensureUsersStore();
}

function saveUsersStore(store) {
  usersStoreCache = { sig: "", store, loaded: true };
  writeJsonAtomic(USERS_FILE, store, 150);
}

function normalizeUserKey(username) {
  return String(username || "")
    .trim()
    .toLowerCase()
    .replace(/\u200c/g, "")
    .replace(/ي/g, "ی")
    .replace(/ك/g, "ک")
    .replace(/\s+/g, " ");
}

function isAdminUser(username) {
  return ADMIN_USERS.has(normalizeUserKey(username));
}

function buildUserProfile(user, game = "hokm") {
  const primaryInfo = getGameLevelInfo(user, game);
  const level = primaryInfo.level;
  const xp = primaryInfo.xp;
  const nextLevelXp = primaryInfo.nextLevelXp;
  const xpPct = primaryInfo.xpPct;
  const onlinePoints = Math.max(0, Number(user?.onlinePoints) || 0);
  const ladders = ensureUserGameLadders(user);
  const gameLevels = {};
  const levelsByGame = {};
  for (const g of GAME_LEVEL_GAMES) {
    gameLevels[g] = getGameLevelInfo(user, g);
    levelsByGame[g] = gameLevels[g].level;
  }
  const hokmPoints = Number.isFinite(Number(ladders.hokm.points)) ? Number(ladders.hokm.points) : 1000;
  const hokm2Points = Number.isFinite(Number(ladders.hokm2.points)) ? Number(ladders.hokm2.points) : 1000;
  const quizPoints = Number.isFinite(Number(ladders.quiz.points)) ? Number(ladders.quiz.points) : 1000;
  const backgammonPoints = Number.isFinite(Number(ladders.backgammon.points)) ? Number(ladders.backgammon.points) : 1000;
  const tttPoints = Number.isFinite(Number(ladders.ttt.points)) ? Number(ladders.ttt.points) : 1000;
  const msPoints = Number.isFinite(Number(ladders.minesweeper.points)) ? Number(ladders.minesweeper.points) : 1000;
  const ms4Points = Number.isFinite(Number(ladders.minesweeper4.points)) ? Number(ladders.minesweeper4.points) : 1000;
  const msTeamPoints = Number.isFinite(Number(ladders.minesweeper_team.points)) ? Number(ladders.minesweeper_team.points) : 1000;
  const chessPoints = Number.isFinite(Number(ladders.chess.points)) ? Number(ladders.chess.points) : 1000;
  const morrisPoints = Number.isFinite(Number(ladders.morris.points)) ? Number(ladders.morris.points) : 1000;
  const msDuelPoints = Number.isFinite(Number(ladders.msduel.points)) ? Number(ladders.msduel.points) : 1000;
  const hokm3Points = Number.isFinite(Number(ladders.hokm3.points)) ? Number(ladders.hokm3.points) : 1000;
  const msModeEntry = (mk) => {
    const src = ladders.minesweeper.modes && typeof ladders.minesweeper.modes === "object" ? ladders.minesweeper.modes[mk] : null;
    const e = src && typeof src === "object" ? src : {};
    return {
      points: Number.isFinite(Number(e.points)) ? Number(e.points) : 1000,
      wins: Math.max(0, Number(e.wins) || 0),
      losses: Math.max(0, Number(e.losses) || 0),
      season: Math.max(1, Number(e.season) || 1),
    };
  };
  const msModeLadders = {
    "2p": msModeEntry("2p"),
    ffa4: msModeEntry("ffa4"),
    team2v2: msModeEntry("team2v2"),
  };
  return {
    level,
    xp,
    nextLevelXp,
    xpPct,
    onlinePoints,
    ladderPoints: hokmPoints,
    ladderPointsHokm2: hokm2Points,
    ladderPointsQuiz: quizPoints,
    ladderPointsBackgammon: backgammonPoints,
    ladderPointsTtt: tttPoints,
    ladderPointsMinesweeper: msPoints,
    ladderPointsMinesweeper2p: msModeLadders["2p"].points,
    ladderPointsMinesweeper4p: msModeLadders.ffa4.points,
    ladderPointsMinesweeperTeam: msModeLadders.team2v2.points,
    ladderPointsMinesweeper4: ms4Points,
    ladderPointsMinesweeperTeam2v2: msTeamPoints,
    ladderPointsChess: chessPoints,
    ladderPointsMorris: morrisPoints,
    ladderPointsMsDuel: msDuelPoints,
    ladderPointsHokm3: hokm3Points,
    msModeLadders,
    tttStats: {
      wins: Number(ladders.ttt.wins) || 0,
      losses: Number(ladders.ttt.losses) || 0,
      draws: Number(ladders.ttt.draws) || 0,
      ai: {
        wins: Number(ladders.ttt.ai && ladders.ttt.ai.wins) || 0,
        losses: Number(ladders.ttt.ai && ladders.ttt.ai.losses) || 0,
        draws: Number(ladders.ttt.ai && ladders.ttt.ai.draws) || 0,
      },
    },
    minesweeperStats: {
      wins: Number(ladders.minesweeper.wins) || 0,
      losses: Number(ladders.minesweeper.losses) || 0,
      ai: {
        wins: Number(ladders.minesweeper.ai && ladders.minesweeper.ai.wins) || 0,
        losses: Number(ladders.minesweeper.ai && ladders.minesweeper.ai.losses) || 0,
      },
    },
    minesweeper4Stats: {
      wins: Number(ladders.minesweeper4.wins) || 0,
      losses: Number(ladders.minesweeper4.losses) || 0,
      ai: {
        wins: Number(ladders.minesweeper4.ai && ladders.minesweeper4.ai.wins) || 0,
        losses: Number(ladders.minesweeper4.ai && ladders.minesweeper4.ai.losses) || 0,
      },
    },
    minesweeperTeamStats: {
      wins: Number(ladders.minesweeper_team.wins) || 0,
      losses: Number(ladders.minesweeper_team.losses) || 0,
      ai: {
        wins: Number(ladders.minesweeper_team.ai && ladders.minesweeper_team.ai.wins) || 0,
        losses: Number(ladders.minesweeper_team.ai && ladders.minesweeper_team.ai.losses) || 0,
      },
    },
    chessStats: {
      wins: Number(ladders.chess.wins) || 0,
      losses: Number(ladders.chess.losses) || 0,
      draws: Number(ladders.chess.draws) || 0,
      ai: {
        wins: Number(ladders.chess.ai && ladders.chess.ai.wins) || 0,
        losses: Number(ladders.chess.ai && ladders.chess.ai.losses) || 0,
        draws: Number(ladders.chess.ai && ladders.chess.ai.draws) || 0,
      },
    },
    morrisStats: {
      wins: Number(ladders.morris.wins) || 0,
      losses: Number(ladders.morris.losses) || 0,
      draws: Number(ladders.morris.draws) || 0,
      ai: {
        wins: Number(ladders.morris.ai && ladders.morris.ai.wins) || 0,
        losses: Number(ladders.morris.ai && ladders.morris.ai.losses) || 0,
        draws: Number(ladders.morris.ai && ladders.morris.ai.draws) || 0,
      },
    },
    msDuelStats: {
      wins: Number(ladders.msduel.wins) || 0,
      losses: Number(ladders.msduel.losses) || 0,
      draws: Number(ladders.msduel.draws) || 0,
      ai: {
        wins: Number(ladders.msduel.ai && ladders.msduel.ai.wins) || 0,
        losses: Number(ladders.msduel.ai && ladders.msduel.ai.losses) || 0,
        draws: Number(ladders.msduel.ai && ladders.msduel.ai.draws) || 0,
      },
    },
    hokm3Stats: {
      wins: Number(ladders.hokm3.wins) || 0,
      losses: Number(ladders.hokm3.losses) || 0,
      draws: Number(ladders.hokm3.draws) || 0,
      ai: {
        wins: Number(ladders.hokm3.ai && ladders.hokm3.ai.wins) || 0,
        losses: Number(ladders.hokm3.ai && ladders.hokm3.ai.losses) || 0,
        draws: Number(ladders.hokm3.ai && ladders.hokm3.ai.draws) || 0,
      },
    },
    ladderByGame: {
      hokm: hokmPoints,
      hokm2: hokm2Points,
      quiz: quizPoints,
      backgammon: backgammonPoints,
      ttt: tttPoints,
      minesweeper: msPoints,
      minesweeper4: ms4Points,
      minesweeper_team: msTeamPoints,
      chess: chessPoints,
      morris: morrisPoints,
      msduel: msDuelPoints,
      hokm3: hokm3Points,
    },
    gameLevels,
    levelsByGame,
  };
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
    ladderGame: xpSummary.ladderGame || match.game || "hokm",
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
  const ladderGame = isHokm2 ? GAME_MODE_HOKM2 : GAME_MODE_HOKM;
  // AI/bot matches (4P AI rooms and 2P AI rooms) never touch ladder points,
  // wins or losses — same rule as Quiz AI rooms. XP/level still applies.
  const isAiMatch = Boolean(match.isAiMatch || match.aiRoom);
  const ladderApplied = !isAiMatch;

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
      const tricksRankPoints = ladderApplied ? Number(tricksRankMap[s.seat] || 0) : 0;
      const matchDelta = ladderApplied ? getMatchResultLadderDelta(target, isWinner) : 0;
      const matchEarnedScore = ladderApplied ? tricksRankPoints + matchDelta : 0;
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
          ladderGame,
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
        const ladders = ensureUserGameLadders(user);
        // Each game mode has its own ladder and its own level/XP: hokm2 never touches the 4P level.
        const modeLadder = isHokm2 ? ladders.hokm2 : ladders.hokm;
        const updated = applyGameXpGain(user, isHokm2 ? "hokm2" : "hokm", deltaXp);
        if (ladderApplied) {
          modeLadder.points = (Number(modeLadder.points) || 1000) + ladderDelta;
          modeLadder.wins = (Number(modeLadder.wins) || 0) + (isWinner ? 1 : 0);
          modeLadder.losses = (Number(modeLadder.losses) || 0) + (isWinner ? 0 : 1);
        }
        if (!isHokm2) {
          // Legacy fields + Postgres players table mirror the 4P ladder only.
          if (ladderApplied) {
            user.ladderPoints = ladders.hokm.points;
            user.wins = ladders.hokm.wins;
            user.losses = ladders.hokm.losses;
          }
          pgUpserts.push({
            username: user.username,
            uid: user.uid ?? null,
            level: updated.level,
            xp: updated.xp,
            ladderPoints: ladders.hokm.points,
            wins: ladders.hokm.wins,
            losses: ladders.hokm.losses,
          });
        }
        changed = true;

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
          ladderGame,
          ladderDelta,
          ladderPoints: modeLadder.points,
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
          ladderGame,
          ladderDelta,
          ladderPoints: ladderApplied ? 1000 + ladderDelta : 1000,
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
    ladderGame,
    ladderApplied,
    aiMatch: isAiMatch,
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
      // profile badge leveling: +50 XP per online minute, own store (profile_levels.json)
      try { profileLevels.addOnlineXp(key, gainedMinutes); } catch (_) {}
    }
  }

  for (const key of Array.from(onlineTracker.keys())) {
    if (!activeKeys.has(key)) {
      onlineTracker.delete(key);
    }
  }

  if (changed) {
    saveUsersStore(store);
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
  if (!host) return false;
  const ownerKey = normalizeUserKey(host.owner || host.creator || host.hostOwner || host.hostName || "");
  if (!ownerKey) return false;
  return Boolean(name && normalizeUserKey(name) === ownerKey);
}

function normalizeAnswer(ans) {
  return String(ans || "").trim().toLowerCase().replace(/\s+/g, " ");
}

async function hashSecret(secret) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = await scryptAsync(String(secret), salt, 64);
  return `${salt}:${derived.toString("hex")}`;
}

async function verifySecret(secret, stored) {
  if (typeof stored !== "string" || !stored.includes(":")) return false;
  const [salt, expectedHex] = stored.split(":");
  let actualBuf;
  try {
    actualBuf = await scryptAsync(String(secret), salt, 64);
  } catch {
    return false;
  }
  const expectedBuf = Buffer.from(expectedHex, "hex");
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function revokeUserSessions(username) {
  const userKey = normalizeUserKey(username);
  if (!userKey) return;
  for (const [token, session] of sessions.entries()) {
    if (normalizeUserKey(session.username) === userKey) {
      sessions.delete(token);
      const pendingClose = pendingCloseLogouts.get(token);
      if (pendingClose) clearTimeout(pendingClose);
      pendingCloseLogouts.delete(token);
      platformLivePages.delete(token);
      platformClosedPages.delete(token);
    }
  }
  if (!wss) return;
  for (const client of wss.clients) {
    if (!client.meta?.isAuthed || normalizeUserKey(client.meta.username) !== userKey) continue;
    try { client.close(4001, "Session replaced"); } catch {}
  }
}

function issueToken(username) {
  const token = crypto.randomBytes(32).toString("hex");
  sessions.set(token, { username, createdAt: Date.now(), lastSeenAt: Date.now() });
  return token;
}

// Bump lastSeenAt for every live session of this user. Called when a session
// closes so the account does not look "still online" for the few seconds it
// takes isUserCurrentlyOnline to time out, and the user can sign straight back in.
function touchSessionsForUser(username, now = Date.now()) {
  const userKey = normalizeUserKey(username);
  if (!userKey) return;
  for (const session of sessions.values()) {
    if (session && normalizeUserKey(session.username) === userKey) session.lastSeenAt = now;
  }
}

// Closing the platform page (login.html) must log the account out right away.
// pagehide fires for a tab close as well as for a refresh, so the page only
// reports the close with a beacon and the server revokes the session after a
// short grace period. A reload of the same tab re-validates /api/me with the
// resume header inside that window (with a fresh page id), which cancels the
// pending logout; a closed tab never does.
const CLOSE_LOGOUT_GRACE_MS = 1500;
const pendingCloseLogouts = new Map(); // token -> timer
const platformLivePages = new Map(); // token -> page id currently showing the platform
const platformClosedPages = new Map(); // token -> page id whose close beacon is pending

function cancelPendingCloseLogout(token) {
  const key = String(token || "").trim();
  const timer = pendingCloseLogouts.get(key);
  if (!timer) return;
  clearTimeout(timer);
  pendingCloseLogouts.delete(key);
}

function markPlatformPageLive(token, pageId) {
  const key = String(token || "").trim();
  if (!key || !sessions.has(key)) return;
  const page = String(pageId || "").trim();
  // A page instance that already reported its close (e.g. a late /api/session/live
  // racing the beacon while it unloads) must not cancel its own close-logout.
  if (page && platformClosedPages.get(key) === page) return;
  cancelPendingCloseLogout(key);
  if (page) {
    platformLivePages.set(key, page);
    platformClosedPages.delete(key);
  }
}

function scheduleCloseLogout(token, pageId) {
  const key = String(token || "").trim();
  if (!key || !sessions.has(key)) return;
  const page = String(pageId || "").trim();
  const livePage = platformLivePages.get(key);
  // A beacon from a superseded page instance (it raced with the resume of a
  // refreshed tab) must not log the account out.
  if (page && livePage && page !== livePage) return;
  if (page) platformClosedPages.set(key, page);
  platformLivePages.delete(key);
  cancelPendingCloseLogout(key);
  const timer = setTimeout(() => runCloseLogout(key), CLOSE_LOGOUT_GRACE_MS);
  if (timer.unref) timer.unref();
  pendingCloseLogouts.set(key, timer);
}

function runCloseLogout(token) {
  pendingCloseLogouts.delete(token);
  platformLivePages.delete(token);
  platformClosedPages.delete(token);
  const sess = sessions.get(token);
  if (!sess || !sess.username) return;
  const userKey = normalizeUserKey(sess.username);
  // A newer login always wins over a close beacon from an older tab.
  for (const [otherToken, otherSession] of sessions.entries()) {
    if (otherToken === token || !otherSession) continue;
    if (normalizeUserKey(otherSession.username) === userKey && (otherSession.createdAt || 0) > (sess.createdAt || 0)) return;
  }
  revokeUserSessions(sess.username);
  touchSessionsForUser(sess.username, 0);
  socialPresence.delete(userKey);
  try {
    const store = loadSocialStore();
    if (store.presence && store.presence[userKey]) {
      delete store.presence[userKey];
      saveSocialStore(store);
    }
  } catch {}
}

function sendJson(res, statusCode, payload) {
  // JSON APIs must never be cached by the browser/proxy: every poll returns
  // fresh presence, chat and friend data.
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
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

// Quiz question bank store (DATA_DIR/quiz_questions.json overrides the built-in bank)
// + fully isolated quiz-admin guard/routes (separate config, path, sessions and API).
const quizQuestionStore = createQuizQuestionStore({
  filePath: QUIZ_QUESTIONS_FILE,
  defaultBank: quizQuestions.QUIZ_BANK,
  logError: (err) => appendAppErrorLog("quiz_question_store", err),
});

const quizAdminGuard = createAdminGuard && fs.existsSync(QUIZ_ADMIN_AUTH_FILE)
  ? createAdminGuard(QUIZ_ADMIN_AUTH_FILE)
  : null;

const quizAdminRoutes = quizAdminGuard && createQuizAdminRoutes
  ? createQuizAdminRoutes({
      adminGuard: quizAdminGuard,
      store: quizQuestionStore,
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
      const raw = await fsp.readFile(APP_ERROR_LOG_FILE, "utf8").catch(() => "");
      const lines = raw.trim() ? raw.trim().split("\n").slice(-200) : [];
      const entries = lines.map((l) => { try { return JSON.parse(l); } catch { return { raw: l }; } });
      return sendJson(res, 200, { ok: true, count: entries.length, entries });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (req.method === "GET" && urlPath === "/api/admin/lobby-config") {
    return sendJson(res, 200, {
      regionTree: regionTrees[GAME_MODE_HOKM] || [],
      regionTrees,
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
      const userLadders = ensureUserGameLadders(u);
      const userLevels = ensureUserGameLevels(u);
      return {
        username: u.username,
        uid: u.uid ?? null,
        level: clampRoomLevel(userLevels.hokm.level, 1),
        xp: Math.max(0, Number(userLevels.hokm.xp) || 0),
        levels: {
          hokm: clampRoomLevel(userLevels.hokm.level, 1),
          hokm2: clampRoomLevel(userLevels.hokm2.level, 1),
          quiz: clampRoomLevel(userLevels.quiz.level, 1),
          backgammon: clampRoomLevel(userLevels.backgammon.level, 1),
          ttt: clampRoomLevel(userLevels.ttt.level, 1),
          minesweeper: clampRoomLevel(userLevels.minesweeper.level, 1),
          minesweeper4: clampRoomLevel(userLevels.minesweeper4.level, 1),
          minesweeper_team: clampRoomLevel(userLevels.minesweeper_team.level, 1),
          chess: clampRoomLevel(userLevels.chess.level, 1),
          morris: clampRoomLevel(userLevels.morris.level, 1),
          msduel: clampRoomLevel(userLevels.msduel.level, 1),
          hokm3: clampRoomLevel(userLevels.hokm3.level, 1),
        },
        profileLevel: profileLevels.getProfileLevel(u.username).level,
        profileXp: profileLevels.getProfileLevel(u.username).totalXp,
        ladderPoints: Number(userLadders.hokm.points ?? 1000),
        ladderPointsHokm2: Number(userLadders.hokm2.points ?? 1000),
        ladderPointsQuiz: Number(userLadders.quiz?.points ?? 1000),
        ladderPointsBackgammon: Number(userLadders.backgammon?.points ?? 1000),
        ladderPointsTtt: Number(userLadders.ttt?.points ?? 1000),
        ladderPointsMinesweeper: Number(userLadders.minesweeper?.points ?? 1000),
        ladderPointsMinesweeper4: Number(userLadders.minesweeper4?.points ?? 1000),
        ladderPointsMinesweeperTeam2v2: Number(userLadders.minesweeper_team?.points ?? 1000),
        ladderPointsChess: Number(userLadders.chess?.points ?? 1000),
        ladderPointsMorris: Number(userLadders.morris?.points ?? 1000),
        ladderPointsMsDuel: Number(userLadders.msduel?.points ?? 1000),
        ladderPointsHokm3: Number(userLadders.hokm3?.points ?? 1000),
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
        xp: 0,
        levels: { hokm: 1, hokm2: 1, hokm3: 1, quiz: 1, backgammon: 1, ttt: 1, minesweeper: 1, minesweeper4: 1, minesweeper_team: 1, chess: 1, morris: 1, msduel: 1 },
        ladderPoints: 1000,
        ladderPointsHokm2: 1000,
        ladderPointsQuiz: 1000,
        ladderPointsBackgammon: 1000,
        ladderPointsTtt: 1000,
        ladderPointsMinesweeper: 1000,
        ladderPointsMinesweeper4: 1000,
        ladderPointsMinesweeperTeam2v2: 1000,
        ladderPointsChess: 1000,
        ladderPointsMorris: 1000,
        ladderPointsMsDuel: 1000,
        ladderPointsHokm3: 1000,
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

  // --- profile badge leveling: read the isolated profile_levels.json store ---
  if (req.method === "GET" && urlPath === "/api/admin/profile-level") {
    const raw = profileLevels.allUsers() || {};
    // every real account, even those with no entry in profile_levels.json yet
    const store = loadUsersStore();
    const accountKeys = new Set();
    const accountNames = {};
    for (const u of Object.values(store.users || {})) {
      const name = u && u.username ? String(u.username) : "";
      const key = normalizeUserKey(name);
      if (!key) continue;
      accountKeys.add(key);
      accountNames[key] = name;
    }
    for (const key of Object.keys(raw)) accountKeys.add(key);
    const rows = Array.from(accountKeys).map((key) => {
      const rec = raw[key] || {};
      const info = profileLevels.getProfileLevel(key);
      return {
        key,
        username: accountNames[key] || key,
        hasEntry: Object.prototype.hasOwnProperty.call(raw, key),
        xp: Number(rec.xp || 0),
        updatedAt: Number(rec.updatedAt || 0),
        level: info.level,
        xpIntoLevel: info.xpIntoLevel,
        xpForNext: info.xpForNext,
        progress: info.progress,
        isMax: info.isMax,
      };
    });
    rows.sort((a, b) => b.xp - a.xp || String(a.key).localeCompare(String(b.key)));
    return sendJson(res, 200, {
      ok: true,
      maxLevel: profileLevels.MAX_LEVEL,
      xpPerOnlineMinute: profileLevels.XP_PER_ONLINE_MINUTE,
      count: rows.length,
      users: rows,
    });
  }

  // --- profile badge leveling: set XP or level of a user by admin ---
  if (req.method === "POST" && urlPath === "/api/admin/profile-level") {
    // NOTE: `body` is declared further down in this function (after the
    // generic "method must be POST" check), so it cannot be used here.
    let plBody;
    try {
      plBody = await readJsonBody(req);
    } catch {
      return sendJson(res, 400, { error: "درخواست نامعتبر است." });
    }
    console.log("[ADMIN] profile-level POST reached", JSON.stringify(plBody));
    const target = String(plBody?.username || "").trim();
    if (!target) return sendJson(res, 400, { error: "نام کاربری الزامی است." });
    const mode = String(plBody?.mode || "xp").toLowerCase();
    let result;
    if (mode === "level") {
      const lvl = Math.floor(Number(plBody?.level));
      if (!Number.isFinite(lvl) || lvl < 1 || lvl > 100) {
        return sendJson(res, 400, { error: "سطح باید بین ۱ تا ۱۰۰ باشد." });
      }
      result = profileLevels.setXp(target, profileLevels.totalXpForLevel(lvl));
    } else {
      const xp = Number(plBody?.xp);
      if (!Number.isFinite(xp) || xp < 0) {
        return sendJson(res, 400, { error: "مقدار XP نامعتبر است." });
      }
      result = profileLevels.setXp(target, Math.floor(xp));
    }
    profileLevels.flush();
    return sendJson(res, 200, { ok: true, username: target, profileLevel: result.level, profileXp: result.totalXp });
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
    const game = String(body?.game || GAME_MODE_HOKM).trim().toLowerCase();
    if (!REGION_GAME_MODES.includes(game)) {
      return sendJson(res, 400, { error: "بازی انتخاب‌شده نامعتبر است." });
    }
    const continentId = String(body?.continent || "").trim().slice(0, 60);
    const subregionId = String(body?.subregion || "").trim().slice(0, 60);
    const countryId = String(body?.country || "").trim().slice(0, 60);
    const countryLabel = String(body?.label || countryId).trim().slice(0, 80) || countryId;

    if (!continentId || !subregionId || !countryId) {
      return sendJson(res, 400, { error: "قاره، منطقه و نام کشور الزامی است." });
    }

    const gameTree = getRegionTreeForGame(game);
    let cont = gameTree.find((c) => String(c.id || "").toLowerCase() === continentId.toLowerCase());
    if (!cont) {
      cont = { id: continentId, label: continentId, open: true, children: [] };
      gameTree.push(cont);
    }
    if (!Array.isArray(cont.children)) cont.children = [];
    let sub = cont.children.find((s) => String(s.id || "").toLowerCase() === subregionId.toLowerCase());
    if (!sub) {
      sub = { id: subregionId, label: subregionId, open: true, countries: [] };
      cont.children.push(sub);
    }
    if (!Array.isArray(sub.countries)) sub.countries = [];
    let added = false;
    if (!sub.countries.some((ct) => String(ct.id || "").toLowerCase() === countryId.toLowerCase())) {
      sub.countries.push({ id: countryId, label: countryLabel });
      added = true;
    }
    if (added) {
      saveLobbyConfig();
      broadcastLobbyConfig();
    }
    return sendJson(res, 200, {
      ok: true,
      game,
      country: countryId,
      added,
      regionTree: gameTree,
      regionTrees,
    });
  }

  if (urlPath === "/api/admin/regions/remove-country") {
    const game = String(body?.game || GAME_MODE_HOKM).trim().toLowerCase();
    if (!REGION_GAME_MODES.includes(game)) {
      return sendJson(res, 400, { error: "بازی انتخاب‌شده نامعتبر است." });
    }
    const countryId = String(body?.country || "").trim().slice(0, 60);
    if (!countryId) {
      return sendJson(res, 400, { error: "نام کشور الزامی است." });
    }
    const gameTree = getRegionTreeForGame(game);
    let removed = 0;
    for (const cont of gameTree) {
      for (const sub of cont.children || []) {
        const list = Array.isArray(sub.countries) ? sub.countries : [];
        const kept = list.filter((ct) => String(ct.id || "").toLowerCase() !== countryId.toLowerCase());
        removed += list.length - kept.length;
        sub.countries = kept;
      }
    }
    if (!removed) {
      return sendJson(res, 404, { error: `کشور «${countryId}» در فهرست این بازی پیدا نشد.` });
    }
    const roomsInCountry = Array.from(rooms.values()).filter(
      (rm) => roomGameMode(rm) === game && String(rm.country || "").toLowerCase() === countryId.toLowerCase()
    ).length;
    saveLobbyConfig();
    broadcastLobbyConfig();
    return sendJson(res, 200, {
      ok: true,
      game,
      country: countryId,
      removed,
      roomsInCountry,
      regionTree: gameTree,
      regionTrees,
    });
  }

  if (urlPath === "/api/admin/rooms/create") {
    const id = String(body?.id || body?.name || "").trim();
    const name = String(body?.name || id).trim();
    const continent = String(body?.continent || "Asia").trim();
    const subregion = String(body?.subregion || "Middle East").trim();
    const country = String(body?.country || "Iran").trim();
    const maxPlayers = clampRoomCapacity(body?.maxPlayers, 12);
    const minLevel = clampRoomLevel(body?.minLevel, 1);
    const gameMode = body?.gameMode ? normalizeGameMode(body.gameMode) : inferGameModeForRoom({ id, name });
    const isAiRoom = Boolean(body?.isAiRoom);
    const password = String(body?.password || "");

    if (!id || !name) {
      return sendJson(res, 400, { error: "نام روم الزامی است." });
    }
    if (rooms.has(id)) {
      return sendJson(res, 409, { error: "رومی با این شناسه قبلاً وجود دارد." });
    }
    if (isAiRoom && gameMode === GAME_MODE_HOKM2 && !/\bai\b/i.test(`${id} ${name}`)) {
      return sendJson(res, 400, { error: "در نام یا شناسه رومهای AI حکم دو نفره باید کلمه AI وجود داشته باشد (مثلاً Iran 2P AI 01)." });
    }
    const passwordHash = password ? await hashRoomPasswordAsync(password) : "";

    rooms.set(id, {
      id,
      name,
      continent,
      subregion,
      country,
      gameMode,
      msMode: fixedMsModeForGame(gameMode),
      maxPlayers,
      minLevel,
      isAiRoom,
      passwordHash,
      members: new Map(),
      hosts: new Map(),
      aiHosts: new Map(),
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
    if (body?.gameMode !== undefined) {
      room.gameMode = normalizeGameMode(body.gameMode);
    }
    if (isMsFamilyGame(roomGameMode(room))) {
      // Simple Minesweeper is 2P-only; the two 4P games have a fixed mode.
      room.msMode = fixedMsModeForGame(roomGameMode(room));
    } else {
      room.msMode = "";
    }
    if (body?.isAiRoom !== undefined) {
      const nextAi = Boolean(body.isAiRoom);
      if (nextAi && roomGameMode(room) === GAME_MODE_HOKM2 && !/\bai\b/i.test(`${room.id} ${room.name}`)) {
        return sendJson(res, 400, { error: "در نام یا شناسه رومهای AI حکم دو نفره باید کلمه AI وجود داشته باشد." });
      }
      room.isAiRoom = nextAi;
    }
    if (room.isAiRoom) {
      room.aiHosts = room.aiHosts || new Map();
    }
    if (body?.clearPassword === true) {
      room.passwordHash = "";
    } else if (typeof body?.password === "string" && body.password.trim().length > 0) {
      room.passwordHash = await hashRoomPasswordAsync(body.password.trim());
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
      if (clientWs.meta) {
        clientWs.meta.roomId = null;
        clientWs.meta.lobbyGame = roomGameMode(room);
      }
      send(clientWs, { type: "LEFT_ROOM", roomId, gameMode: roomGameMode(room) });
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



// --- aDvin Game Social (Friend Requests, Friends, Private Chat, Presence) ---
const socialStorePath = path.join(DATA_DIR, "social_store.json");
const socialPresence = new Map();

// social_store.json is read on every friends/presence/chat call: keep it in
// memory (this process is its only writer) and persist debounced+async instead
// of blocking readFileSync/writeFileSync(pretty JSON) on every poll tick.
let socialStoreCache = null;

function loadSocialStore() {
  if (socialStoreCache) return socialStoreCache;
  try {
    const raw = fs.readFileSync(socialStorePath, "utf8");
    const parsed = JSON.parse(raw);
    socialStoreCache = {
      friends: parsed && typeof parsed.friends === "object" ? parsed.friends : {},
      requests: parsed && typeof parsed.requests === "object" ? parsed.requests : {},
      chats: parsed && typeof parsed.chats === "object" ? parsed.chats : {},
      presence: parsed && typeof parsed.presence === "object" ? parsed.presence : {},
      statusText: parsed && typeof parsed.statusText === "object" ? parsed.statusText : {},
      readCursors: parsed && typeof parsed.readCursors === "object" ? parsed.readCursors : {},
      supportThreads: parsed && typeof parsed.supportThreads === "object" ? parsed.supportThreads : {},
      supportMeta: parsed && typeof parsed.supportMeta === "object" ? parsed.supportMeta : {},
      groups: parsed && typeof parsed.groups === "object" ? parsed.groups : {},
      groupInvites: parsed && typeof parsed.groupInvites === "object" ? parsed.groupInvites : {},
      groupChats: parsed && typeof parsed.groupChats === "object" ? parsed.groupChats : {},
      profileShownGame: parsed && typeof parsed.profileShownGame === "object" ? parsed.profileShownGame : {},
      chatClears: parsed && typeof parsed.chatClears === "object" ? parsed.chatClears : {},
    };
    return socialStoreCache;
  } catch {
    socialStoreCache = { friends: {}, requests: {}, chats: {}, presence: {}, statusText: {}, readCursors: {}, supportThreads: {}, supportMeta: {}, groups: {}, groupInvites: {}, groupChats: {}, profileShownGame: {}, chatClears: {} };
    return socialStoreCache;
  }
}

function saveSocialStore(store) {
  socialStoreCache = store || socialStoreCache;
  writeJsonAtomic(socialStorePath, socialStoreCache, 150);
}

// --- Support bot (user messages to bot -> admin inbox) ---
const SUPPORT_BOT_NAME = "پشتیبانی";

function isSupportBotName(name) {
  const k = normalizeUserKey(name);
  return k === normalizeUserKey(SUPPORT_BOT_NAME) || k === "support" || k === "supportbot";
}

function isSupportAdmin(username) {
  return isAdminUser(username) || normalizeUserKey(username) === "admin";
}

function isUserCurrentlyOnline(username) {
  const key = normalizeUserKey(username);
  if (!key) return false;
  const now = Date.now();
  const maxSessionAgeMs = 15000;
  const livePresence = socialPresence.get(key);
  if (livePresence &&
      (livePresence === "offline" ||
       (typeof livePresence === "object" && livePresence.status === "offline"))) {
    return false;
  }
  for (const sess of sessions.values()) {
    if (sess && normalizeUserKey(sess.username) === key) {
      const seenAt = Number(sess.lastSeenAt || sess.createdAt || 0);
      if (!seenAt || now - seenAt <= maxSessionAgeMs) return true;
    }
  }
  try {
    if (typeof wss !== "undefined" && wss && typeof getConnectedUserKeys === "function") {
      const keys = getConnectedUserKeys(wss);
      if (keys && keys.has(key)) return true;
    }
  } catch {}
  if (livePresence) {
    if (typeof livePresence === "string") return livePresence !== "offline";
    if (livePresence.status !== "offline" &&
        now - Number(livePresence.lastSeenAt || 0) <= maxSessionAgeMs) return true;
  }
  return false;
}

const STATUS_TEXT_MAX = 27;

function getUserStatusText(username, store) {
  try {
    const st = store || loadSocialStore();
    const map = (st && st.statusText) || {};
    const val = map[normalizeUserKey(username)];
    return typeof val === "string" ? val.trim().slice(0, STATUS_TEXT_MAX) : "";
  } catch {
    return "";
  }
}

function setUserStatusText(username, text) {
  const key = normalizeUserKey(username);
  if (!key) return "";
  const clean = String(text == null ? "" : text)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, STATUS_TEXT_MAX);
  const store = loadSocialStore();
  store.statusText = store.statusText || {};
  if (clean) store.statusText[key] = clean;
  else delete store.statusText[key];
  saveSocialStore(store);
  return clean;
}

const PROFILE_SHOWN_GAMES = ["hokm", "hokm2", "hokm3", "quiz", "backgammon", "ttt", "chess", "minesweeper", "minesweeper4", "minesweeper_team", "minesweeper_4p", "minesweeper_2p", "morris", "msduel"];

function normalizeProfileShownGame(game) {
  const g = String(game == null ? "" : game).trim().toLowerCase();
  return PROFILE_SHOWN_GAMES.includes(g) ? g : "";
}

function getProfileShownGame(username, store) {
  try {
    const st = store || loadSocialStore();
    const map = (st && st.profileShownGame) || {};
    const val = normalizeProfileShownGame(map[normalizeUserKey(username)]);
    return val || "hokm";
  } catch {
    return "hokm";
  }
}

function setProfileShownGame(username, game) {
  const key = normalizeUserKey(username);
  const clean = normalizeProfileShownGame(game) || "hokm";
  if (!key) return "hokm";
  const store = loadSocialStore();
  store.profileShownGame = store.profileShownGame || {};
  if (clean === "hokm") delete store.profileShownGame[key];
  else store.profileShownGame[key] = clean;
  saveSocialStore(store);
  return clean;
}

function resolveFriendStatus(username, viewerUsername) {
  const key = normalizeUserKey(username);
  if (!isUserCurrentlyOnline(username)) return "offline";
  const live = socialPresence.get(key);
  const liveStatus = typeof live === "string" ? live : (live && live.status) || "";
  if (liveStatus === "away") {
    return isSupportAdmin(viewerUsername) ? "online" : "offline";
  }
  if (liveStatus === "busy") return "busy";
  return "online";
}


function supportThreadKey(userName) {
  return normalizeUserKey(userName);
}

function loadSupportThreads(store) {
  store.supportThreads = store.supportThreads && typeof store.supportThreads === "object" ? store.supportThreads : {};
  return store.supportThreads;
}

function appendSupportMessage(store, userName, fromRole, text) {
  const key = supportThreadKey(userName);
  const threads = loadSupportThreads(store);
  threads[key] = Array.isArray(threads[key]) ? threads[key] : [];
  const msg = {
    id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    user: userName,
    fromRole,
    from: fromRole === "admin" ? SUPPORT_BOT_NAME : userName,
    to: fromRole === "admin" ? userName : SUPPORT_BOT_NAME,
    text: String(text || "").slice(0, 2000),
    at: Date.now(),
  };
  threads[key].push(msg);
  if (threads[key].length > 500) threads[key] = threads[key].slice(-500);
  store.supportThreads = threads;
  store.supportMeta = store.supportMeta && typeof store.supportMeta === "object" ? store.supportMeta : {};
  const meta = store.supportMeta[key] || { user: userName, lastAt: 0, unreadAdmin: 0, unreadUser: 0 };
  meta.user = userName;
  meta.lastAt = msg.at;
  if (fromRole === "user") meta.unreadAdmin = (Number(meta.unreadAdmin) || 0) + 1;
  else meta.unreadUser = (Number(meta.unreadUser) || 0) + 1;

  store.supportMeta[key] = meta;
  return msg;
}

// --- Group bots (Telegram-like) ---
// Later can gate with premium/paid flags per bot.
const GROUP_BOTS = [
  {
    id: "bot_helper",
    username: "HelperBot",
    displayName: "بات راهنما",
    free: true,
    description: "دستورات کمکی گروه",
  },
  {
    id: "bot_stats",
    username: "StatsBot",
    displayName: "بات آمار",
    free: true,
    description: "آمار اعضا و پیام‌ها",
  },
  {
    id: "bot_log",
    username: "LogBot",
    displayName: "بات لاگ",
    free: true,
    description: "ارسال گزارش گروه به صاحب گروه",
  },
];

const LOG_BOT_NAME = "LogBot";

// امکانات ادمین گروه: فعلا فقط برای سازنده رایگان؛ بقیه پولی و غیرفعال
function isGroupOwner(group, username) {
  if (!group) return false;
  return normalizeUserKey(group.owner) === normalizeUserKey(username);
}

function isSystemAdminUser(username) {
  return isSupportAdmin(username) || isAdminUser(username) || normalizeUserKey(username) === "admin";
}

function canUsePaidGroupMods(username) {
  // بعداً: چک اشتراک/خرید امکانات مدیریت گروه و تب ادمین‌ها
  return false;
}

// باز بودن امکانات پولی مدیریت (kick/mute/close و تب ادمین) برای این کاربر
function hasGroupModUnlock(username) {
  if (isSystemAdminUser(username)) return true;
  return canUsePaidGroupMods(username);
}

function getGroupAdminsMap(group) {
  if (!group.groupAdmins || typeof group.groupAdmins !== "object") group.groupAdmins = {};
  return group.groupAdmins;
}

function getGroupAdminPerms(group, username) {
  const map = getGroupAdminsMap(group);
  const rec = map[normalizeUserKey(username)];
  if (!rec || !Array.isArray(rec.perms)) return [];
  return rec.perms.map((p) => String(p).toLowerCase());
}

function isAppointedGroupAdmin(group, username) {
  return getGroupAdminPerms(group, username).length > 0;
}

// آیا این کاربر این دستور مدیریتی را در این گروه می‌تواند؟
function canRunGroupModCommand(username, group, cmd) {
  const c = String(cmd || "").toLowerCase();
  // ادمین سیستم: همه چیز
  if (isSystemAdminUser(username)) return true;
  // سازنده با آنلاک پولی
  if (isGroupOwner(group, username) && hasGroupModUnlock(username)) return true;
  // ادمین منصوب‌شده با پرمیشن همان دستور
  const perms = getGroupAdminPerms(group, username);
  if (perms.includes(c)) return true;
  // aliases
  if (c === "اخراج" && perms.includes("kick")) return true;
  if (c === "خفه" && perms.includes("mute")) return true;
  if ((c === "آزاد") && perms.includes("unmute")) return true;
  if ((c === "بستن") && perms.includes("closegp")) return true;
  if ((c === "بازکردن") && perms.includes("opengp")) return true;
  return false;
}

// سازنده + آنلاک پولی (یا ادمین سیستم) می‌تواند ادمین منصوب کند
function canManageGroupAdmins(username, group) {
  if (!isGroupOwner(group, username) && !isSystemAdminUser(username)) return false;
  // فقط سازنده واقعی منصوب می‌کند؛ ادمین سیستم اگر سازنده نیست فقط اگر unlock دارد و... user said فقط سازنده
  if (!isGroupOwner(group, username)) return false;
  return hasGroupModUnlock(username);
}

function canRenameGroup(username, group) {
  return isGroupOwner(group, username) && hasGroupModUnlock(username);
}

function normalizeGroupName(name) {
  return normalizeSearchText(String(name || "").trim());
}

function groupNameExists(groups, name, exceptGroupId = "") {
  const wanted = normalizeGroupName(name);
  if (!wanted) return false;
  return Object.entries(groups || {}).some(([id, group]) =>
    id !== exceptGroupId && group && normalizeGroupName(group.name) === wanted
  );
}

function canUseGroupModCommands(username) {
  // سازگاری با چک‌های قدیمی بدون گروه
  return hasGroupModUnlock(username);
}


function getGroupMutes(group) {
  if (!group.mutes || typeof group.mutes !== "object") group.mutes = {};
  return group.mutes;
}

function isUserMutedInGroup(group, username) {
  const mutes = getGroupMutes(group);
  const key = normalizeUserKey(username);
  const exp = mutes[key];
  if (exp == null) return false;
  if (exp === true || exp === 0) return true; // permanent
  const until = Number(exp);
  if (!Number.isFinite(until)) return false;
  if (Date.now() >= until) {
    delete mutes[key];
    return false;
  }
  return true;
}

function muteRemainingText(group, username) {
  const mutes = getGroupMutes(group);
  const exp = mutes[normalizeUserKey(username)];
  if (exp === true || exp === 0) return "دائمی";
  const until = Number(exp);
  if (!Number.isFinite(until)) return "";
  const sec = Math.max(0, Math.ceil((until - Date.now()) / 1000));
  if (sec < 60) return sec + " ثانیه";
  if (sec < 3600) return Math.ceil(sec / 60) + " دقیقه";
  return Math.ceil(sec / 3600) + " ساعت";
}

function isGroupClosed(group) {
  if (!group || !group.closedUntil) return false;
  const until = Number(group.closedUntil);
  if (!Number.isFinite(until) || until <= 0) return false;
  if (Date.now() >= until) {
    group.closedUntil = 0;
    return false;
  }
  return true;
}

function groupClosedRemainingText(group) {
  if (!isGroupClosed(group)) return "";
  const sec = Math.max(0, Math.ceil((Number(group.closedUntil) - Date.now()) / 1000));
  if (sec < 60) return sec + " ثانیه";
  if (sec < 3600) return Math.ceil(sec / 60) + " دقیقه";
  if (sec < 24 * 3600) return Math.ceil(sec / 3600) + " ساعت";
  return Math.ceil(sec / (24 * 3600)) + " روز";
}


function deliverLogToGroupOwner(store, group, reporter, note) {
  const owner = String(group.owner || "").trim();
  if (!owner) return null;
  const key = pairBucketKey(owner, LOG_BOT_NAME);
  store.chats = store.chats || {};
  store.chats[key] = Array.isArray(store.chats[key]) ? store.chats[key] : [];
  const lines = [
    "📋 لاگ گروه «" + (group.name || "") + "»",
    "از: " + reporter,
  ];
  if (note) {
    lines.push("پیام:");
    lines.push(String(note));
  } else {
    lines.push("(بدون توضیح اضافه)");
  }
  const message = {
    id: Date.now() + "_log_" + Math.random().toString(36).slice(2, 8),
    from: LOG_BOT_NAME,
    to: owner,
    text: lines.join(String.fromCharCode(10)).slice(0, 2000),
    at: Date.now(),
    type: "log",
    isBot: true,
    groupId: group.id || "",
    groupName: group.name || "",
    reporter,
  };
  store.chats[key].push(message);
  if (store.chats[key].length > 500) store.chats[key] = store.chats[key].slice(-500);
  return message;
}

function isGroupBotName(name) {
  const k = normalizeUserKey(name);
  return GROUP_BOTS.some((b) => normalizeUserKey(b.username) === k);
}

function defaultGroupBotMembers() {
  return GROUP_BOTS.filter((b) => b.free).map((b) => b.username);
}

function ensureDefaultGroupBots(store, groupId, group) {
  if (!store || !group || typeof group !== "object") return false;
  const members = Array.isArray(group.members) ? group.members : [];
  const botNames = defaultGroupBotMembers();
  let changed = !Array.isArray(group.members);

  for (const botName of botNames) {
    if (!members.some((name) => normalizeUserKey(name) === normalizeUserKey(botName))) {
      members.push(botName);
      changed = true;
    }
  }
  group.members = members;
  if (!Array.isArray(group.bots) ||
      botNames.some((name) => !group.bots.some((oldName) => normalizeUserKey(oldName) === normalizeUserKey(name)))) {
    group.bots = botNames.slice();
    changed = true;
  }

  if (!group.botsInitialized) {
    pushGroupBotMessage(
      store,
      groupId,
      "HelperBot",
      "بات‌های گروه فعال شدند 🤖\nبرای دیدن دستورات، بنویسید: /help"
    );
    group.botsInitialized = true;
    changed = true;
  }

  store.groups[groupId] = group;
  return changed;
}

function findGroupBot(name) {
  const k = normalizeUserKey(name);
  return GROUP_BOTS.find((b) => normalizeUserKey(b.username) === k) || null;
}

function pushGroupBotMessage(store, groupId, botUsername, text) {
  store.groupChats = store.groupChats || {};
  store.groupChats[groupId] = Array.isArray(store.groupChats[groupId]) ? store.groupChats[groupId] : [];
  const message = {
    id: `${Date.now()}_bot_${Math.random().toString(36).slice(2, 8)}`,
    from: botUsername,
    groupId,
    text: String(text || "").slice(0, 4000),
    at: Date.now() + 1,
    type: "bot",
    isBot: true,
  };
  store.groupChats[groupId].push(message);
  if (store.groupChats[groupId].length > 500) {
    store.groupChats[groupId] = store.groupChats[groupId].slice(-500);
  }
  return message;
}

function runGroupBotCommands(store, groupId, me, text) {
  const g = store.groups && store.groups[groupId];
  if (!g) return [];
  ensureDefaultGroupBots(store, groupId, g);
  const members = Array.isArray(g.members) ? g.members : [];
  const raw = String(text || "").trim();
  if (!raw.startsWith("/")) return [];

  // parse: /cmd or /cmd@BotName args
  const m = raw.match(/^\/([a-zA-Z0-9_\u0600-\u06FF]+)(?:@([a-zA-Z0-9_\u0600-\u06FF]+))?(?:\s+([\s\S]*))?$/);
  if (!m) return [];
  const cmd = String(m[1] || "").toLowerCase();
  const targetBot = m[2] ? String(m[2]) : null;
  const args = String(m[3] || "").trim();

  const replies = [];
  const botsInGroup = members.filter((name) => isGroupBotName(name));
  if (!botsInGroup.length) return [];

  const wantBots = targetBot
    ? botsInGroup.filter((n) => normalizeUserKey(n) === normalizeUserKey(targetBot))
    : botsInGroup;

  for (const botName of wantBots) {
    const bot = findGroupBot(botName);
    if (!bot) continue;

    if (cmd === "start" || cmd === "help" || cmd === "راهنما") {
      if (normalizeUserKey(bot.username) === normalizeUserKey("HelperBot") || !targetBot) {
        if (normalizeUserKey(bot.username) === normalizeUserKey("HelperBot") || targetBot) {
          replies.push(pushGroupBotMessage(store, groupId, bot.username,
            `سلام ${me} 👋\nمن ${bot.displayName} هستم.\n\nدستورات:\n/help — راهنما\n/members — لیست اعضا\n/ping — تست\n/id — شناسه گروه\n/stats — آمار گروه (StatsBot)\n/log متن — گزارش به صاحب گروه (پولی)\n/kick نام — اخراج (پولی)\n/mute نام [دقیقه] — خفه\n/unmute نام — رفع خفه`));
          if (!targetBot) break; // one help from helper is enough
        }
      }
      if (normalizeUserKey(bot.username) === normalizeUserKey("StatsBot") && targetBot) {
        replies.push(pushGroupBotMessage(store, groupId, bot.username,
          `دستورات ${bot.displayName}:\n/stats — آمار\n/members — اعضا`));
      }
      continue;
    }

    if (cmd === "ping") {
      replies.push(pushGroupBotMessage(store, groupId, bot.username, `pong ✅ (${bot.displayName})`));
      if (!targetBot) break;
      continue;
    }

    if (cmd === "id") {
      replies.push(pushGroupBotMessage(store, groupId, bot.username,
        `گروه: ${g.name}\nشناسه: ${groupId}\nسازنده: ${g.owner}`));
      if (!targetBot) break;
      continue;
    }

    if (cmd === "members" || cmd === "اعضا") {
      const lines = members.map((u) => {
        if (isGroupBotName(u)) return `• ${u} (بات)`;
        if (normalizeUserKey(u) === normalizeUserKey(g.owner)) return `• ${u} (سازنده)`;
        return `• ${u}`;
      });
      replies.push(pushGroupBotMessage(store, groupId, bot.username,
        `اعضای «${g.name}» (${members.length}):\n${lines.join("\n")}`));
      if (!targetBot) break;
      continue;
    }

    if (cmd === "stats" || cmd === "آمار") {
      if (normalizeUserKey(bot.username) !== normalizeUserKey("StatsBot") && targetBot) continue;
      if (normalizeUserKey(bot.username) !== normalizeUserKey("StatsBot") && !targetBot) {
        // prefer stats bot if present
        if (botsInGroup.some((n) => normalizeUserKey(n) === normalizeUserKey("StatsBot"))) continue;
      }
      const msgs = Array.isArray(store.groupChats[groupId]) ? store.groupChats[groupId] : [];
      const humans = members.filter((u) => !isGroupBotName(u)).length;
      const bots = members.filter((u) => isGroupBotName(u)).length;
      const byUser = {};
      for (const msg of msgs) {
        const f = String(msg.from || "");
        if (!f || isGroupBotName(f)) continue;
        byUser[f] = (byUser[f] || 0) + 1;
      }
      const top = Object.entries(byUser).sort((a, b) => b[1] - a[1]).slice(0, 5)
        .map(([u, c], i) => `${i + 1}. ${u}: ${c}`).join("\n") || "—";
      const responder = botsInGroup.find((n) => normalizeUserKey(n) === normalizeUserKey("StatsBot")) || bot.username;
      if (normalizeUserKey(bot.username) !== normalizeUserKey(responder) && !targetBot) continue;
      replies.push(pushGroupBotMessage(store, groupId, responder,
        `📊 آمار «${g.name}»\nاعضای انسانی: ${humans}\nبات‌ها: ${bots}\nکل پیام‌ها: ${msgs.length}\n\nفعال‌ترین‌ها:\n${top}`));
      if (!targetBot) break;
      continue;
    }

    if (cmd === "log" || cmd === "لاگ") {
      // ensure LogBot is member of group (for older groups created before LogBot)
      if (!members.some((n) => normalizeUserKey(n) === normalizeUserKey(LOG_BOT_NAME))) {
        members.push(LOG_BOT_NAME);
        g.members = members;
        store.groups[groupId] = g;
        botsInGroup.push(LOG_BOT_NAME);
      }
      // /log پولی است — فقط ادمین سیستم / سازنده با اشتراک / ادمین گروه با پرم log
      if (!canRunGroupModCommand(me, g, "log")) {
        replies.push(pushGroupBotMessage(store, groupId, LOG_BOT_NAME,
          "🔒 دستور /log قفل است و پولی می‌باشد.\nفقط ادمین سیستم رایگان است؛ برای بقیه بعداً با پرداخت فعال می‌شود."));
        if (!targetBot) break;
        continue;
      }
      const isLogBot = normalizeUserKey(bot.username) === normalizeUserKey(LOG_BOT_NAME);
      if (!isLogBot && targetBot) continue;
      if (!isLogBot && !targetBot) {
        if (botsInGroup.some((n) => normalizeUserKey(n) === normalizeUserKey(LOG_BOT_NAME))) {
          if (normalizeUserKey(bot.username) !== normalizeUserKey(LOG_BOT_NAME)) continue;
        }
      }
      const note = args || "";
      const delivered = deliverLogToGroupOwner(store, g, me, note);
      if (delivered) {
        replies.push(pushGroupBotMessage(store, groupId, LOG_BOT_NAME,
          "✅ لاگ برای صاحب گروه («" + (g.owner || "") + "») ارسال شد."));
      } else {
        replies.push(pushGroupBotMessage(store, groupId, bot.username,
          "❌ ارسال لاگ ناموفق بود (صاحب گروه پیدا نشد)."));
      }
      if (!targetBot) break;
      continue;
    }

    // --- moderation: kick / mute / unmute (free only for group owner; others paid=disabled) ---
    if (cmd === "kick" || cmd === "mute" || cmd === "unmute" || cmd === "اخراج" || cmd === "خفه" || cmd === "آزاد") {
      const responder = botsInGroup.find((n) => normalizeUserKey(n) === normalizeUserKey("HelperBot")) || bot.username;
      if (normalizeUserKey(bot.username) !== normalizeUserKey(responder) && !targetBot) continue;
      if (targetBot && normalizeUserKey(bot.username) !== normalizeUserKey(targetBot)) continue;

      if (!canRunGroupModCommand(me, g, cmd === "اخراج" ? "kick" : cmd === "خفه" ? "mute" : cmd === "آزاد" ? "unmute" : cmd)) {
        replies.push(pushGroupBotMessage(store, groupId, responder,
          "🔒 این دستور برای شما فعال نیست.\nفقط ادمین سیستم / سازنده با اشتراک / ادمین گروه با دسترسی مربوطه."));
        if (!targetBot) break;
        continue;
      }

      // parse: /kick user   /mute user 10   /unmute user
      const parts = String(args || "").trim().split(/\s+/).filter(Boolean);
      const targetName = parts[0] || "";
      if (!targetName) {
        replies.push(pushGroupBotMessage(store, groupId, responder,
          "فرمت:\n/kick نام\n/mute نام [دقیقه]\n/unmute نام"));
        if (!targetBot) break;
        continue;
      }
      if (isGroupBotName(targetName)) {
        replies.push(pushGroupBotMessage(store, groupId, responder, "نمی‌توان روی بات‌ها این کار را کرد."));
        if (!targetBot) break;
        continue;
      }
      const tKey = normalizeUserKey(targetName);
      if (tKey === normalizeUserKey(g.owner)) {
        replies.push(pushGroupBotMessage(store, groupId, responder, "نمی‌توان سازنده گروه را هدف گرفت."));
        if (!targetBot) break;
        continue;
      }
      const memberHit = members.find((m) => normalizeUserKey(m) === tKey);
      if (!memberHit && cmd !== "unmute" && cmd !== "آزاد") {
        replies.push(pushGroupBotMessage(store, groupId, responder, "این کاربر عضو گروه نیست: " + targetName));
        if (!targetBot) break;
        continue;
      }

      if (cmd === "kick" || cmd === "اخراج") {
        g.members = members.filter((m) => normalizeUserKey(m) !== tKey);
        const mutes = getGroupMutes(g);
        delete mutes[tKey];
        store.groups[groupId] = g;
        replies.push(pushGroupBotMessage(store, groupId, responder,
          "🚪 " + (memberHit || targetName) + " از گروه اخراج شد. (توسط " + me + ")"));
        if (!targetBot) break;
        continue;
      }

      if (cmd === "mute" || cmd === "خفه") {
        const mutes = getGroupMutes(g);
        let minutes = parts[1] != null ? Number(parts[1]) : 0;
        if (!Number.isFinite(minutes) || minutes < 0) minutes = 0;
        if (minutes > 0) {
          mutes[tKey] = Date.now() + Math.floor(minutes * 60 * 1000);
          store.groups[groupId] = g;
          replies.push(pushGroupBotMessage(store, groupId, responder,
            "🔇 " + (memberHit || targetName) + " برای " + minutes + " دقیقه خفه شد. (توسط " + me + ")"));
        } else {
          mutes[tKey] = true; // permanent until unmute
          store.groups[groupId] = g;
          replies.push(pushGroupBotMessage(store, groupId, responder,
            "🔇 " + (memberHit || targetName) + " تا اطلاع ثانوی خفه شد. (توسط " + me + ")"));
        }
        if (!targetBot) break;
        continue;
      }

      if (cmd === "unmute" || cmd === "آزاد") {
        const mutes = getGroupMutes(g);
        if (mutes[tKey] == null) {
          replies.push(pushGroupBotMessage(store, groupId, responder, "این کاربر خفه نیست."));
        } else {
          delete mutes[tKey];
          store.groups[groupId] = g;
          replies.push(pushGroupBotMessage(store, groupId, responder,
            "🔊 " + targetName + " از خفه خارج شد. (توسط " + me + ")"));
        }
        if (!targetBot) break;
        continue;
      }
    }

    // --- close / open group (paid; free only for system admin) ---
    if (cmd === "closegp" || cmd === "opengp" || cmd === "بستن" || cmd === "بازکردن") {
      const responder = botsInGroup.find((n) => normalizeUserKey(n) === normalizeUserKey("HelperBot")) || bot.username;
      if (normalizeUserKey(bot.username) !== normalizeUserKey(responder) && !targetBot) continue;
      if (targetBot && normalizeUserKey(bot.username) !== normalizeUserKey(targetBot)) continue;

      if (!canRunGroupModCommand(me, g, cmd === "بستن" ? "closegp" : cmd === "بازکردن" ? "opengp" : cmd)) {
        replies.push(pushGroupBotMessage(store, groupId, responder,
          "🔒 دستور بستن/باز کردن گروه برای شما فعال نیست."));
        if (!targetBot) break;
        continue;
      }

      if (cmd === "opengp" || cmd === "بازکردن") {
        g.closedUntil = 0;
        store.groups[groupId] = g;
        replies.push(pushGroupBotMessage(store, groupId, responder,
          "🔓 گروه باز شد. می‌توانید چت کنید.\nتوسط: " + me));
        if (!targetBot) break;
        continue;
      }

      // closegp [hours]
      const parts = String(args || "").trim().split(/\s+/).filter(Boolean);
      let hours = parts[0] != null ? Number(parts[0]) : 0;
      if (!Number.isFinite(hours) || hours <= 0) {
        replies.push(pushGroupBotMessage(store, groupId, responder,
          "فرمت: /closegp ساعت\nمثال: /closegp 12"));
        if (!targetBot) break;
        continue;
      }
      if (hours > 24 * 30) hours = 24 * 30; // max 30 days
      g.closedUntil = Date.now() + Math.floor(hours * 3600 * 1000);
      store.groups[groupId] = g;
      replies.push(pushGroupBotMessage(store, groupId, responder,
        "🔒 گروه بسته شد تا " + hours + " ساعت دیگر.\nدر این مدت کسی نمی‌تواند در گروه حرف بزند.\nتوسط: " + me));
      if (!targetBot) break;
      continue;
    }
  }

  if (!replies.length && botsInGroup.length) {
    const helperName = botsInGroup.find((name) =>
      normalizeUserKey(name) === normalizeUserKey("HelperBot")
    ) || botsInGroup[0];
    const message = targetBot && !wantBots.length
      ? `بات «${targetBot}» عضو این گروه نیست.`
      : `دستور «/${cmd}» شناخته نشد. برای دیدن راهنما بنویسید: /help`;
    replies.push(pushGroupBotMessage(store, groupId, helperName, message));
  }

  return replies;
}

function listUserGroups(store, username) {

  const myKey = normalizeUserKey(username);
  store.groups = store.groups && typeof store.groups === "object" ? store.groups : {};
  const out = [];
  for (const [gid, g] of Object.entries(store.groups)) {
    if (!g || typeof g !== "object") continue;
    const members = Array.isArray(g.members) ? g.members : [];
    if (members.some((m) => normalizeUserKey(m) === myKey) || normalizeUserKey(g.owner) === myKey) {
      out.push({
        id: gid,
        name: g.name || gid,
        owner: g.owner || "",
        members: members.slice(),
        createdAt: Number(g.createdAt || 0),
      });
    }
  }
  out.sort((a, b) => b.createdAt - a.createdAt);
  return out;
}

function handleGroupCreate(res, me, body) {
  const name = String(body?.name || "").trim().slice(0, 40);
  if (name.length < 2) return sendJson(res, 400, { error: "نام گروه حداقل ۲ کاراکتر باشد." });
  const store = loadSocialStore();
  store.groups = store.groups || {};
  if (groupNameExists(store.groups, name)) {
    return sendJson(res, 409, { error: "این نام قبلاً برای یک گروه دیگر انتخاب شده است." });
  }
  const id = `g_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  const bots = defaultGroupBotMembers();
  const members = [me, ...bots];
  store.groups[id] = {
    id,
    name,
    owner: me,
    members,
    bots: bots.slice(),
    botsInitialized: true,
    createdAt: Date.now(),
  };
  // welcome message from helper bot
  store.groupChats = store.groupChats || {};
  store.groupChats[id] = [];
  pushGroupBotMessage(
    store,
    id,
    "HelperBot",
    `به گروه «${name}» خوش آمدید 🎉
بات‌های پیش‌فرض اضافه شدند.
برای شروع بنویسید: /help`
  );
  saveSocialStore(store);
  return sendJson(res, 200, { ok: true, group: { id, name, owner: me, members } });
}

function handleGroupInvite(res, me, body) {
  const groupId = String(body?.groupId || body?.id || "").trim();
  const username = String(body?.username || body?.member || "").trim();
  if (!groupId || !username) return sendJson(res, 400, { error: "گروه و نام کاربری لازم است." });
  const store = loadSocialStore();
  store.groups = store.groups || {};
  const g = store.groups[groupId];
  if (!g) return sendJson(res, 404, { error: "گروه پیدا نشد." });
  if (!isGroupOwner(g, me)) {
    return sendJson(res, 403, { error: "فقط سازنده گروه می‌تواند عضو جدید دعوت کند." });
  }
  const myKey = normalizeUserKey(me);
  const members = Array.isArray(g.members) ? g.members : [];
  const uKey = normalizeUserKey(username);
  if (uKey === myKey) return sendJson(res, 400, { error: "نمی‌توانید خودتان را دعوت کنید." });
  if (members.some((m) => normalizeUserKey(m) === uKey)) {
    return sendJson(res, 409, { error: "این کاربر عضو گروه است." });
  }
  store.groupInvites = store.groupInvites || {};
  store.groupInvites[uKey] = Array.isArray(store.groupInvites[uKey]) ? store.groupInvites[uKey] : [];
  if (store.groupInvites[uKey].some((inv) => inv.groupId === groupId)) {
    return sendJson(res, 409, { error: "دعوت قبلاً ارسال شده است." });
  }
  store.groupInvites[uKey].push({
    from: me,
    groupId,
    groupName: g.name || groupId,
    at: Date.now(),
  });
  saveSocialStore(store);
  return sendJson(res, 200, { ok: true, invited: username, groupId, groupName: g.name });
}

function handleGroupRename(res, me, body) {
  const groupId = String(body?.groupId || body?.id || "").trim();
  const name = String(body?.name || "").trim().slice(0, 40);
  if (!groupId || name.length < 2) {
    return sendJson(res, 400, { error: "گروه و نام معتبر (حداقل ۲ نویسه) لازم است." });
  }
  const store = loadSocialStore();
  store.groups = store.groups || {};
  const group = store.groups[groupId];
  if (!group) return sendJson(res, 404, { error: "گروه پیدا نشد." });
  if (!isGroupOwner(group, me)) {
    return sendJson(res, 403, { error: "فقط سازنده گروه می‌تواند نام آن را تغییر دهد." });
  }
  if (!canRenameGroup(me, group)) {
    return sendJson(res, 403, { error: "تغییر نام گروه فعلاً قفل است و نیاز به فعال‌سازی دارد.", locked: true });
  }
  if (groupNameExists(store.groups, name, groupId)) {
    return sendJson(res, 409, { error: "این نام قبلاً برای یک گروه دیگر انتخاب شده است." });
  }
  group.name = name;
  store.groups[groupId] = group;
  saveSocialStore(store);
  return sendJson(res, 200, {
    ok: true,
    group: { id: groupId, name: group.name, owner: group.owner },
  });
}

function handleGroupRespond(res, me, body) {
  const groupId = String(body?.groupId || "").trim();
  const action = String(body?.action || "").trim().toLowerCase();
  if (!groupId || (action !== "accept" && action !== "decline")) {
    return sendJson(res, 400, { error: "درخواست نامعتبر است." });
  }
  const store = loadSocialStore();
  const myKey = normalizeUserKey(me);
  store.groupInvites = store.groupInvites || {};
  const list = Array.isArray(store.groupInvites[myKey]) ? store.groupInvites[myKey] : [];
  const idx = list.findIndex((inv) => inv.groupId === groupId);
  if (idx === -1) return sendJson(res, 404, { error: "دعوت گروه پیدا نشد." });
  const inv = list[idx];
  list.splice(idx, 1);
  store.groupInvites[myKey] = list;

  if (action === "accept") {
    store.groups = store.groups || {};
    const g = store.groups[groupId];
    if (!g) {
      saveSocialStore(store);
      return sendJson(res, 404, { error: "گروه دیگر وجود ندارد." });
    }
    g.members = Array.isArray(g.members) ? g.members : [];
    if (!g.members.some((m) => normalizeUserKey(m) === myKey)) {
      g.members.push(me);
    }
    store.groups[groupId] = g;
  }
  saveSocialStore(store);
  return sendJson(res, 200, { ok: true, action, groupId });
}

function handleGroupRemoveMember(res, me, body) {
  const groupId = String(body?.groupId || body?.id || "").trim();
  const username = String(body?.username || body?.member || "").trim();
  if (!groupId || !username) return sendJson(res, 400, { error: "گروه و نام کاربری لازم است." });
  const store = loadSocialStore();
  store.groups = store.groups || {};
  const g = store.groups[groupId];
  if (!g) return sendJson(res, 404, { error: "گروه پیدا نشد." });
  const myKey = normalizeUserKey(me);
  const targetKey = normalizeUserKey(username);
  const isOwner = normalizeUserKey(g.owner) === myKey;
  // فقط سازنده گروه حق حذف اعضا را دارد
  if (!isOwner) {
    return sendJson(res, 403, { error: "فقط سازنده گروه می‌تواند عضو حذف کند." });
  }
  if (targetKey === normalizeUserKey(g.owner)) {
    return sendJson(res, 400, { error: "سازنده گروه قابل حذف نیست." });
  }
  g.members = (Array.isArray(g.members) ? g.members : []).filter((m) => normalizeUserKey(m) !== targetKey);
  store.groups[groupId] = g;
  saveSocialStore(store);
  return sendJson(res, 200, { ok: true, group: { id: groupId, name: g.name, owner: g.owner, members: g.members } });
}

function handleGroupList(res, me) {
  const store = loadSocialStore();
  let changed = false;
  for (const [groupId, group] of Object.entries(store.groups || {})) {
    if (!group || typeof group !== "object") continue;
    const members = Array.isArray(group.members) ? group.members : [];
    if (members.some((member) => normalizeUserKey(member) === normalizeUserKey(me)) ||
        normalizeUserKey(group.owner) === normalizeUserKey(me)) {
      changed = ensureDefaultGroupBots(store, groupId, group) || changed;
    }
  }
  if (changed) saveSocialStore(store);
  return sendJson(res, 200, { groups: listUserGroups(store, me) });
}

function assertGroupMember(store, groupId, username) {
  const g = store.groups && store.groups[groupId];
  if (!g) return null;
  const key = normalizeUserKey(username);
  const members = Array.isArray(g.members) ? g.members : [];
  const ok = members.some((m) => normalizeUserKey(m) === key) || normalizeUserKey(g.owner) === key;
  return ok ? g : null;
}

function handleGroupChatGet(req, res, me) {
  const urlObj = new URL(req.url || "/", "http://localhost");
  const groupId = String(urlObj.searchParams.get("groupId") || urlObj.searchParams.get("id") || "").trim();
  if (!groupId) return sendJson(res, 400, { error: "groupId لازم است." });
  const store = loadSocialStore();
  const g = assertGroupMember(store, groupId, me);
  if (!g) return sendJson(res, 403, { error: "عضو این گروه نیستید." });
  if (ensureDefaultGroupBots(store, groupId, g)) saveSocialStore(store);
  store.groupChats = store.groupChats || {};
  const messages = Array.isArray(store.groupChats[groupId]) ? store.groupChats[groupId] : [];
  const memberStatuses = (Array.isArray(g.members) ? g.members : []).map((username) => ({
    username,
    status: isGroupBotName(username) ? "online" : ((typeof resolveFriendStatus === "function") ? resolveFriendStatus(username, me) : "offline"),
    statusText: getUserStatusText(username, store),
    isOwner: normalizeUserKey(username) === normalizeUserKey(g.owner),
    isBot: isGroupBotName(username),
  }));
  return sendJson(res, 200, {
    groupId,
    groupName: g.name,
    members: g.members || [],
    memberStatuses,
    owner: g.owner,
    canRename: canRenameGroup(me, g),
    isGroupOwner: isGroupOwner(g, me),
    messages: messages.slice(-200),
  });
}


function handleGroupAdminsSet(res, me, body) {
  const groupId = String(body?.groupId || "").trim();
  const username = String(body?.username || "").trim();
  let perms = Array.isArray(body?.perms) ? body.perms : [];
  perms = perms.map((p) => String(p || "").toLowerCase()).filter((p) =>
    ["kick", "mute", "unmute", "closegp", "opengp", "log"].includes(p)
  );
  if (!groupId || !username) return sendJson(res, 400, { error: "گروه و نام کاربری لازم است." });
  const store = loadSocialStore();
  store.groups = store.groups || {};
  const g = store.groups[groupId];
  if (!g) return sendJson(res, 404, { error: "گروه پیدا نشد." });
  if (!canManageGroupAdmins(me, g)) {
    return sendJson(res, 403, {
      error: "تب ادمین گروه قفل است. فقط سازنده با اشتراک (یا ادمین سیستم به‌عنوان سازنده) می‌تواند ادمین اضافه کند.",
      locked: true,
    });
  }
  if (isGroupBotName(username)) return sendJson(res, 400, { error: "بات را نمی‌توان ادمین کرد." });
  if (normalizeUserKey(username) === normalizeUserKey(g.owner)) {
    return sendJson(res, 400, { error: "سازنده گروه از قبل دسترسی کامل دارد." });
  }
  const members = Array.isArray(g.members) ? g.members : [];
  if (!members.some((m) => normalizeUserKey(m) === normalizeUserKey(username))) {
    return sendJson(res, 400, { error: "ابتدا کاربر باید عضو گروه باشد." });
  }
  const map = getGroupAdminsMap(g);
  const key = normalizeUserKey(username);
  if (!perms.length) {
    delete map[key];
  } else {
    map[key] = { username, perms, by: me, at: Date.now() };
  }
  g.groupAdmins = map;
  store.groups[groupId] = g;
  // announce in group chat
  if (perms.length) {
    pushGroupBotMessage(store, groupId, "HelperBot",
      "🛡️ " + username + " به‌عنوان ادمین گروه توسط سازنده گروه اضافه شد.\nدسترسی‌ها: " + perms.join(", "));
  } else {
    pushGroupBotMessage(store, groupId, "HelperBot",
      "🛡️ دسترسی ادمین " + username + " توسط سازنده گروه برداشته شد.");
  }
  saveSocialStore(store);
  return sendJson(res, 200, { ok: true, username, perms, groupAdmins: map });
}

function handleGroupAdminsList(req, res, me) {
  const urlObj = new URL(req.url || "/", "http://localhost");
  const groupId = String(urlObj.searchParams.get("groupId") || "").trim();
  if (!groupId) return sendJson(res, 400, { error: "groupId لازم است." });
  const store = loadSocialStore();
  const g = assertGroupMember(store, groupId, me);
  if (!g) return sendJson(res, 403, { error: "عضو این گروه نیستید." });
  const map = getGroupAdminsMap(g);
  const list = Object.values(map);
  return sendJson(res, 200, {
    groupId,
    owner: g.owner,
    canManage: canManageGroupAdmins(me, g),
    locked: !hasGroupModUnlock(me),
    isOwner: isGroupOwner(g, me),
    isSystemAdmin: isSystemAdminUser(me),
    groupAdmins: list,
  });
}


function handleGroupChatPost(res, me, body) {
  const groupId = String(body?.groupId || body?.id || "").trim();
  const text = String(body?.text || "").trim();
  if (!groupId || !text) return sendJson(res, 400, { error: "پیام خالی است." });
  const store = loadSocialStore();
  const g = assertGroupMember(store, groupId, me);
  if (!g) return sendJson(res, 403, { error: "عضو این گروه نیستید." });
  ensureDefaultGroupBots(store, groupId, g);
  // closed group: nobody chats except system-admin sending open/close commands
  if (isGroupClosed(g)) {
    const raw = text.trim();
    const isOpenCloseCmd = /^\/(opengp|closegp|بستن|بازکردن)(\s|$|@)/i.test(raw);
    const openCloseOk = isOpenCloseCmd && (
      canRunGroupModCommand(me, g, "opengp") || canRunGroupModCommand(me, g, "closegp")
    );
    if (!openCloseOk) {
      saveSocialStore(store);
      return sendJson(res, 403, {
        error: "گروه بسته است" + (groupClosedRemainingText(g) ? (" (حدود " + groupClosedRemainingText(g) + " دیگر)") : "") + ".",
        closed: true,
      });
    }
  }

  // mute check (commands still blocked while muted)
  if (isUserMutedInGroup(g, me)) {
    saveSocialStore(store); // also persists expired-mute cleanup and bot migration
    return sendJson(res, 403, {
      error: "شما در این گروه خفه هستید" + (muteRemainingText(g, me) ? (" (" + muteRemainingText(g, me) + ")") : "") + ".",
      muted: true,
    });
  }
  store.groupChats = store.groupChats || {};
  store.groupChats[groupId] = Array.isArray(store.groupChats[groupId]) ? store.groupChats[groupId] : [];
  const message = {
    id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    from: me,
    groupId,
    text: text.slice(0, 2000),
    at: Date.now(),
    type: "text",
  };
  store.groupChats[groupId].push(message);
  // bot command replies (Telegram-like)
  const botReplies = runGroupBotCommands(store, groupId, me, text);
  if (store.groupChats[groupId].length > 500) store.groupChats[groupId] = store.groupChats[groupId].slice(-500);
  saveSocialStore(store);
  return sendJson(res, 200, { ok: true, message, botReplies });
}



function pairChatKey(a, b) {
  return [normalizeUserKey(a), normalizeUserKey(b)].sort().join("__");
}

function requireSessionUser(req, res) {
  const token = getBearerToken(req);
  const sess = token ? sessions.get(token) : null;
  if (!sess || !sess.username) {
    sendJson(res, 401, { error: "نشست معتبر نیست." });
    return null;
  }
  sess.lastSeenAt = Date.now();
  return sess.username;
}

function normalizeSearchText(v) {
  return String(v || "")
    .trim()
    .toLowerCase()
    .replace(/[\u200c\u200f]/g, "")
    .replace(/ي/g, "ی")
    .replace(/ك/g, "ک")
    .replace(/[\s_-]+/g, "");
}

async function collectAllKnownUsernames() {
  const seen = new Set();
  const out = [];
  const addName = (raw) => {
    const uname = String(raw || "").trim();
    const uk = normalizeUserKey(uname);
    if (!uk || seen.has(uk)) return;
    seen.add(uk);
    out.push(uname);
  };

  const usersStore = loadUsersStore();
  const usersMap = usersStore.users || {};
  for (const [k, u] of Object.entries(usersMap)) {
    addName((u && u.username) || k);
    if (u && typeof u === "object") {
      if (u.displayName) addName(u.displayName);
      if (u.name) addName(u.name);
      if (u.nickname) addName(u.nickname);
    }
  }

  for (const sess of sessions.values()) {
    addName(sess && sess.username);
  }

  for (const key of socialPresence.keys()) {
    addName(key);
  }

  try {
    const sStore = loadSocialStore();
    for (const [k, arr] of Object.entries(sStore.friends || {})) {
      addName(k);
      if (Array.isArray(arr)) arr.forEach((u) => addName(u && u.username ? u.username : u));
    }
    for (const k of Object.keys(sStore.presence || {})) addName(k);
    for (const [k, arr] of Object.entries(sStore.requests || {})) {
      addName(k);
      if (Array.isArray(arr)) {
        arr.forEach((r) => addName(r && r.from ? r.from : r));
      }
    }
    for (const k of Object.keys(sStore.chats || {})) {
      for (const part of String(k).split("__")) addName(part);
    }
  } catch {}

  if (process.env.DATABASE_URL && typeof pool !== "undefined" && pool) {
    try {
      const res = await pool.query(`SELECT username FROM players LIMIT 1000`);
      for (const row of res.rows || []) {
        addName(row && row.username);
      }
    } catch {}
  }

  return out;
}

async function resolveRosterUser(queryText) {
  const raw = String(queryText || "").trim();
  const key = normalizeUserKey(raw);
  const norm = normalizeSearchText(raw);
  if (!key && !norm) return null;

  const usersStore = loadUsersStore();
  const usersMap = usersStore.users || {};

  if (key && usersMap[key]?.username) return usersMap[key];
  for (const [k, v] of Object.entries(usersMap)) {
    const uname = v?.username || k;
    if ((key && normalizeUserKey(uname) === key) || (norm && normalizeSearchText(uname) === norm)) {
      return v?.username ? v : { username: uname };
    }
  }
  for (const sess of sessions.values()) {
    if (!sess?.username) continue;
    if ((key && normalizeUserKey(sess.username) === key) || (norm && normalizeSearchText(sess.username) === norm)) {
      return { username: sess.username };
    }
  }
  if (process.env.DATABASE_URL && typeof pool !== "undefined" && pool) {
    try {
      const r = await pool.query(
        `SELECT username FROM players WHERE LOWER(TRIM(username)) = $1 LIMIT 1`,
        [key || norm]
      );
      if (r.rows?.[0]?.username) return { username: r.rows[0].username };
    } catch {}
  }
  return null;
}

function pairBucketKey(a, b) {
  return [normalizeUserKey(a), normalizeUserKey(b)].sort().join("::");
}

async function handleRosterDirectory(req, res, me) {
  const urlObj = new URL(req.url || "/", "http://localhost");
  const q = String(urlObj.searchParams.get("q") || "").trim();
  const qKey = normalizeUserKey(q);
  const qNorm = normalizeSearchText(q);
  const myKey = normalizeUserKey(me);
  const poolNames = (await collectAllKnownUsernames()).filter((u) => normalizeUserKey(u) !== myKey);
  const users = (qKey || qNorm)
    ? poolNames.filter((u) => {
        const uKey = normalizeUserKey(u);
        const uNorm = normalizeSearchText(u);
        return (qKey && uKey.includes(qKey)) ||
               (qNorm && uNorm.includes(qNorm)) ||
               u.toLowerCase().includes(q.toLowerCase());
      })
    : poolNames;
  return sendJson(res, 200, { users: users.slice(0, 30) });
}

function handleRosterSnapshot(res, me) {
  const store = loadSocialStore();
  store.friends = store.friends || {};
  store.requests = store.requests || {};
  const myKey = normalizeUserKey(me);
  const rawFriends = Array.isArray(store.friends[myKey]) ? store.friends[myKey] : [];
  const friendNames = rawFriends
    .map((u) => (typeof u === "string" ? u : (u && u.username) ? String(u.username) : ""))
    .map((u) => String(u || "").trim())
    .filter(Boolean);
  // de-dupe by normalized key
  const seenF = new Set();
  const friendNamesUnique = [];
  for (const n of friendNames) {
    const k = normalizeUserKey(n);
    if (!k || seenF.has(k) || isGroupBotName(n)) continue;
    seenF.add(k);
    friendNamesUnique.push(n);
  }
  const incomingRequests = [];
  const outgoingRequests = [];

  for (const [toKey, list] of Object.entries(store.requests)) {
    if (!Array.isArray(list)) continue;
    if (normalizeUserKey(toKey) === myKey) {
      for (const item of list) {
        const from = typeof item === "string" ? item : item?.from;
        if (from) incomingRequests.push({ from, status: item?.status || "pending", at: item?.at || Date.now() });
      }
    } else {
      for (const item of list) {
        const from = typeof item === "string" ? item : item?.from;
        if (from && normalizeUserKey(from) === myKey) {
          const toName = (typeof item === "object" && item?.to) ? item.to : toKey;
          outgoingRequests.push({ to: toName, status: item?.status || "pending", at: item?.at || Date.now() });
        }
      }
    }
  }

  const myKeyN = myKey;
  let friendsOut = friendNamesUnique.map((username) => {
    const fKey = normalizeUserKey(username);
    const pair = pairBucketKey(me, username);
    const msgs = Array.isArray(store.chats?.[pair]) ? store.chats[pair] : [];
    store.readCursors = store.readCursors || {};
    const myCursors = store.readCursors[myKeyN] || {};
    const lastRead = Number(myCursors[fKey] || 0);
    const myClearedAt = Number(((store.chatClears && store.chatClears[myKeyN]) || {})[fKey] || 0);
    let unread = 0;
    for (const m of msgs) {
      if (!m) continue;
      if (normalizeUserKey(m.from) === myKeyN) continue;
      if (Number(m.at || 0) <= myClearedAt) continue;
      if (Number(m.at || 0) > lastRead) unread += 1;
    }
    return {
      username,
      status: resolveFriendStatus(username, me),
      statusText: getUserStatusText(username, store),
      unread,
    };
  });
  const groupBotInbox = GROUP_BOTS.map((bot) => {
    const pair = pairBucketKey(me, bot.username);
    const messages = Array.isArray(store.chats?.[pair]) ? store.chats[pair] : [];
    const botMessages = messages.filter((message) =>
      message && normalizeUserKey(message.from) === normalizeUserKey(bot.username)
    );
    if (!botMessages.length) return null;
    const lastMessage = botMessages[botMessages.length - 1];
    const lastRead = Number((store.readCursors?.[myKeyN] || {})[normalizeUserKey(bot.username)] || 0);
    const unread = botMessages.filter((message) => Number(message.at || 0) > lastRead).length;
    return {
      username: bot.username,
      displayName: bot.displayName,
      lastAt: Number(lastMessage.at || 0),
      preview: String(lastMessage.text || ""),
      unread,
    };
  }).filter(Boolean).sort((a, b) => b.lastAt - a.lastAt);
  const groupBotInboxUnread = groupBotInbox.reduce((total, item) => total + item.unread, 0);
  let supportUnread = 0;
  const storeMeta = store.supportMeta || {};
  if (!isSupportAdmin(me)) {
    const myMeta = storeMeta[myKeyN] || {};
    supportUnread = Number(myMeta.unreadUser || 0) || 0;
    // bot is accessed from Support tab, not mixed into friends list
  }

  let supportInbox = [];
  let supportInboxUnread = 0;
  if (isSupportAdmin(me)) {
    supportInbox = Object.entries(storeMeta)
      .map(([k, meta]) => ({
        username: (meta && meta.user) || k,
        lastAt: Number((meta && meta.lastAt) || 0),
        unread: Number((meta && meta.unreadAdmin) || 0) || 0,
      }))
      .sort((a, b) => b.lastAt - a.lastAt);
    supportInboxUnread = supportInbox.reduce((s, x) => s + (x.unread || 0), 0);
  }

  const myGroups = listUserGroups(store, me);
  store.groupInvites = store.groupInvites || {};
  const myInvites = Array.isArray(store.groupInvites[myKeyN]) ? store.groupInvites[myKeyN] : [];
  const incomingGroupRequests = myInvites.map((inv) => ({
    type: "group",
    from: inv.from,
    groupId: inv.groupId,
    groupName: inv.groupName || inv.groupId,
    at: inv.at || Date.now(),
  }));

  return sendJson(res, 200, {
    friends: friendsOut,
    incomingRequests,
    outgoingRequests,
    incomingGroupRequests,
    isAdmin: isSupportAdmin(me),
    supportBot: SUPPORT_BOT_NAME,
    supportInbox,
    supportInboxUnread,
    supportUnread,
    groupBotInbox,
    groupBotInboxUnread,
    groups: myGroups,
  });
}

async function handleRosterInvite(req, res, me, body) {
  const targetName = String(body?.username || body?.target || "").trim();
  const target = await resolveRosterUser(targetName);
  if (!target) return sendJson(res, 404, { error: "کاربر پیدا نشد." });

  const myKey = normalizeUserKey(me);
  const targetKey = normalizeUserKey(target.username);
  if (!targetKey || myKey === targetKey) {
    return sendJson(res, 400, { error: "امکان ارسال دعوت به خودتان وجود ندارد." });
  }

  const store = loadSocialStore();
  store.friends = store.friends || {};
  store.requests = store.requests || {};
  // normalize friends list entries (string or {username})
  const rawMyFriends = Array.isArray(store.friends[myKey]) ? store.friends[myKey] : [];
  store.friends[myKey] = rawMyFriends
    .map((u) => (typeof u === "string" ? u : (u && u.username) ? String(u.username) : ""))
    .filter(Boolean);
  const alreadyFriend = store.friends[myKey].some((u) => normalizeUserKey(u) === targetKey);
  if (alreadyFriend) {
    // ensure reverse link exists too
    store.friends[targetKey] = Array.isArray(store.friends[targetKey]) ? store.friends[targetKey] : [];
    if (!store.friends[targetKey].some((u) => normalizeUserKey(u) === myKey)) {
      store.friends[targetKey].push(me);
      saveSocialStore(store);
    }
    return sendJson(res, 200, { ok: true, already: true, message: "این کاربر در لیست دوستان شماست." });
  }

  store.requests[targetKey] = Array.isArray(store.requests[targetKey]) ? store.requests[targetKey] : [];
  if (store.requests[targetKey].some((r) => normalizeUserKey(typeof r === "string" ? r : (r?.from || "")) === myKey)) {
    return sendJson(res, 409, { error: "دعوت قبلاً ثبت شده است." });
  }

  store.requests[targetKey].push({ from: me, to: target.username, status: "pending", at: Date.now() });
  if (typeof saveSocialStore === "function") {
    saveSocialStore(store);
  }
  return sendJson(res, 200, { ok: true, invited: target.username });
}

function handleRosterDecision(res, me, body) {
  const fromInput = String(body?.from || body?.username || "").trim();
  const rawAction = String(body?.action || body?.decision || "").trim().toLowerCase();
  const action = (rawAction === "accept" || rawAction === "approve" || rawAction === "yes")
    ? "accept"
    : ((rawAction === "decline" || rawAction === "reject" || rawAction === "no") ? "decline" : "");
  const fromKey = normalizeUserKey(fromInput);
  if (!fromKey || !action) {
    return sendJson(res, 400, { error: "درخواست نامعتبر است.", detail: { from: fromInput, action: rawAction } });
  }

  const store = loadSocialStore();
  store.friends = store.friends || {};
  store.requests = store.requests || {};
  const myKey = normalizeUserKey(me);
  const list = Array.isArray(store.requests[myKey]) ? store.requests[myKey] : [];
  const idx = list.findIndex((r) => normalizeUserKey(typeof r === "string" ? r : (r?.from || "")) === fromKey);
  if (idx === -1) {
    console.log("[SOCIAL] decision miss", { me, fromInput, fromKey, myKey, pending: list });
    return sendJson(res, 404, { error: "دعوتی پیدا نشد." });
  }

  const entry = list[idx];
  const sender = (typeof entry === "object" && entry?.from) ? String(entry.from) : fromInput;
  list.splice(idx, 1);
  store.requests[myKey] = list;

  if (action === "accept") {
    store.friends[myKey] = Array.isArray(store.friends[myKey]) ? store.friends[myKey] : [];
    if (!store.friends[myKey].some((u) => normalizeUserKey(u) === fromKey)) {
      store.friends[myKey].push(sender);
    }
    store.friends[fromKey] = Array.isArray(store.friends[fromKey]) ? store.friends[fromKey] : [];
    if (!store.friends[fromKey].some((u) => normalizeUserKey(u) === myKey)) {
      store.friends[fromKey].push(me);
    }
  }
  saveSocialStore(store);
  console.log("[SOCIAL] decision ok", { me, sender, action, friendsMe: store.friends[myKey]?.length });
  return sendJson(res, 200, { ok: true, action, friend: action === "accept" ? sender : null });
}

function handleRosterRemove(res, me, body) {
  const targetName = String(body?.username || body?.target || "").trim();
  const targetKey = normalizeUserKey(targetName);
  const myKey = normalizeUserKey(me);
  if (!targetKey || targetKey === myKey) {
    return sendJson(res, 400, { error: "کاربر نامعتبر است." });
  }
  const store = loadSocialStore();
  store.friends = store.friends || {};
  const filterOut = (arr, key) => (Array.isArray(arr) ? arr : []).filter((u) => {
    const name = typeof u === "string" ? u : (u && u.username) ? String(u.username) : "";
    return normalizeUserKey(name) !== key;
  });
  store.friends[myKey] = filterOut(store.friends[myKey], targetKey);
  store.friends[targetKey] = filterOut(store.friends[targetKey], myKey);
  // also drop pending requests both ways
  store.requests = store.requests || {};
  if (Array.isArray(store.requests[myKey])) {
    store.requests[myKey] = store.requests[myKey].filter((r) => normalizeUserKey(typeof r === "string" ? r : (r?.from || "")) !== targetKey);
  }
  if (Array.isArray(store.requests[targetKey])) {
    store.requests[targetKey] = store.requests[targetKey].filter((r) => normalizeUserKey(typeof r === "string" ? r : (r?.from || "")) !== myKey);
  }
  saveSocialStore(store);
  return sendJson(res, 200, { ok: true, removed: targetName });
}

function handleRosterClearChat(res, me, body) {
  const withUser = String(body?.with || body?.username || body?.to || "").trim();
  if (!withUser) return sendJson(res, 400, { error: "طرف گفتگو مشخص نیست." });
  const both = body?.both === true || body?.both === "true" || body?.both === 1 || body?.forBoth === true;
  const key = pairBucketKey(me, withUser);
  const myKey = normalizeUserKey(me);
  const peerKey = normalizeUserKey(withUser);
  const store = loadSocialStore();
  store.chats = store.chats || {};
  store.chatClears = store.chatClears || {};
  if (both) {
    store.chats[key] = [];
    if (store.chatClears[myKey]) delete store.chatClears[myKey][peerKey];
    if (store.chatClears[peerKey]) delete store.chatClears[peerKey][myKey];
  } else {
    store.chatClears[myKey] = store.chatClears[myKey] || {};
    store.chatClears[myKey][peerKey] = Date.now();
  }
  saveSocialStore(store);
  return sendJson(res, 200, { ok: true, cleared: true, both });
}





async function handleApiRoute(req, res, urlPath) {
  try {
    return await _handleApiRouteInner(req, res, urlPath);
  } catch (err) {
    console.error("[ADVIN_ERR] handleApiRoute:", urlPath, err && (err.stack || err.message || err));
    if (!res.headersSent) {
      return sendJson(res, 500, { error: "خطای داخلی سرور در پردازش درخواست." });
    }
  }
}
async function _handleApiRouteInner(req, res, urlPath) {
  if (req.method === "HEAD" && (urlPath === "/api/friends" || urlPath === "/api/users/search")) {
    return sendJson(res, 200, { ok: true });
  }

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
    const userLadders = ensureUserGameLadders(user);
    const playerLadder = {
      hokm: {
        points: Number(userLadders.hokm.points) || 1000,
        wins: Number(userLadders.hokm.wins) || 0,
        losses: Number(userLadders.hokm.losses) || 0,
        season: Math.max(1, Number(userLadders.hokm.season) || 1),
      },
      hokm2: {
        points: Number(userLadders.hokm2.points) || 1000,
        wins: Number(userLadders.hokm2.wins) || 0,
        losses: Number(userLadders.hokm2.losses) || 0,
        season: Math.max(1, Number(userLadders.hokm2.season) || 1),
      },
      quiz: {
        points: Number(userLadders.quiz.points) || 1000,
        wins: Number(userLadders.quiz.wins) || 0,
        losses: Number(userLadders.quiz.losses) || 0,
        season: Math.max(1, Number(userLadders.quiz.season) || 1),
      },
      backgammon: {
        points: Number(userLadders.backgammon.points) || 1000,
        wins: Number(userLadders.backgammon.wins) || 0,
        losses: Number(userLadders.backgammon.losses) || 0,
        season: Math.max(1, Number(userLadders.backgammon.season) || 1),
      },
      ttt: {
        points: Number(userLadders.ttt.points) || 1000,
        wins: Number(userLadders.ttt.wins) || 0,
        losses: Number(userLadders.ttt.losses) || 0,
        draws: Number(userLadders.ttt.draws) || 0,
        season: Math.max(1, Number(userLadders.ttt.season) || 1),
        ai: {
          wins: Number(userLadders.ttt.ai?.wins) || 0,
          losses: Number(userLadders.ttt.ai?.losses) || 0,
          draws: Number(userLadders.ttt.ai?.draws) || 0,
        },
      },
      minesweeper: {
        points: Number(userLadders.minesweeper.points) || 1000,
        wins: Number(userLadders.minesweeper.wins) || 0,
        losses: Number(userLadders.minesweeper.losses) || 0,
        season: Math.max(1, Number(userLadders.minesweeper.season) || 1),
        ai: {
          wins: Number(userLadders.minesweeper.ai?.wins) || 0,
          losses: Number(userLadders.minesweeper.ai?.losses) || 0,
        },
        modes: profile.msModeLadders,
      },
      minesweeper4: {
        points: Number(userLadders.minesweeper4.points) || 1000,
        wins: Number(userLadders.minesweeper4.wins) || 0,
        losses: Number(userLadders.minesweeper4.losses) || 0,
        season: Math.max(1, Number(userLadders.minesweeper4.season) || 1),
        ai: {
          wins: Number(userLadders.minesweeper4.ai?.wins) || 0,
          losses: Number(userLadders.minesweeper4.ai?.losses) || 0,
        },
      },
      minesweeper_team: {
        points: Number(userLadders.minesweeper_team.points) || 1000,
        wins: Number(userLadders.minesweeper_team.wins) || 0,
        losses: Number(userLadders.minesweeper_team.losses) || 0,
        season: Math.max(1, Number(userLadders.minesweeper_team.season) || 1),
        ai: {
          wins: Number(userLadders.minesweeper_team.ai?.wins) || 0,
          losses: Number(userLadders.minesweeper_team.ai?.losses) || 0,
        },
      },
      chess: {
        points: Number(userLadders.chess.points) || 1000,
        wins: Number(userLadders.chess.wins) || 0,
        losses: Number(userLadders.chess.losses) || 0,
        draws: Number(userLadders.chess.draws) || 0,
        season: Math.max(1, Number(userLadders.chess.season) || 1),
        ai: {
          wins: Number(userLadders.chess.ai?.wins) || 0,
          losses: Number(userLadders.chess.ai?.losses) || 0,
          draws: Number(userLadders.chess.ai?.draws) || 0,
        },
      },
      morris: {
        points: Number(userLadders.morris.points) || 1000,
        wins: Number(userLadders.morris.wins) || 0,
        losses: Number(userLadders.morris.losses) || 0,
        draws: Number(userLadders.morris.draws) || 0,
        season: Math.max(1, Number(userLadders.morris.season) || 1),
        ai: {
          wins: Number(userLadders.morris.ai?.wins) || 0,
          losses: Number(userLadders.morris.ai?.losses) || 0,
          draws: Number(userLadders.morris.ai?.draws) || 0,
        },
      },
      msduel: {
        points: Number(userLadders.msduel.points) || 1000,
        wins: Number(userLadders.msduel.wins) || 0,
        losses: Number(userLadders.msduel.losses) || 0,
        draws: Number(userLadders.msduel.draws) || 0,
        season: Math.max(1, Number(userLadders.msduel.season) || 1),
        ai: {
          wins: Number(userLadders.msduel.ai?.wins) || 0,
          losses: Number(userLadders.msduel.ai?.losses) || 0,
          draws: Number(userLadders.msduel.ai?.draws) || 0,
        },
      },
      hokm3: {
        points: Number(userLadders.hokm3.points) || 1000,
        wins: Number(userLadders.hokm3.wins) || 0,
        losses: Number(userLadders.hokm3.losses) || 0,
        draws: Number(userLadders.hokm3.draws) || 0,
        season: Math.max(1, Number(userLadders.hokm3.season) || 1),
        ai: {
          wins: Number(userLadders.hokm3.ai?.wins) || 0,
          losses: Number(userLadders.hokm3.ai?.losses) || 0,
          draws: Number(userLadders.hokm3.ai?.draws) || 0,
        },
      },
    };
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
        wins: playerLadder.hokm.wins,
        losses: playerLadder.hokm.losses,
        winsHokm2: playerLadder.hokm2.wins,
        lossesHokm2: playerLadder.hokm2.losses,
        ladderPointsHokm2: playerLadder.hokm2.points,
        winsQuiz: playerLadder.quiz.wins,
        lossesQuiz: playerLadder.quiz.losses,
        ladderPointsQuiz: playerLadder.quiz.points,
        winsBackgammon: playerLadder.backgammon.wins,
        lossesBackgammon: playerLadder.backgammon.losses,
        ladderPointsBackgammon: playerLadder.backgammon.points,
        ladderPointsTtt: playerLadder.ttt.points,
        ladderPointsChess: playerLadder.chess.points,
        ladderPointsMorris: playerLadder.morris.points,
        ladderPointsMsDuel: playerLadder.msduel.points,
        ladderPointsHokm3: playerLadder.hokm3.points,
        ladderPointsMinesweeper: playerLadder.minesweeper.points,
        ladderPointsMinesweeper4: playerLadder.minesweeper4.points,
        ladderPointsMinesweeperTeam2v2: playerLadder.minesweeper_team.points,
        ladders: playerLadder,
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
        const row = {
          username: u.username,
          uid: u.uid ?? null,
          ...computed,
          updated_at: parseCreatedAtMs(u.createdAt),
        };
        if (game === "ttt") {
          // Tic-Tac-Toe leaderboard: PvP stats (wins/losses/draws) and the
          // separate AI-room stats are both exposed so the leaderboard tab can
          // filter between them. AI games never touch points/wins/losses.
          const tl = ensureUserGameLadders(u).ttt;
          row.tttWins = Number(tl.wins) || 0;
          row.tttLosses = Number(tl.losses) || 0;
          row.tttDraws = Number(tl.draws) || 0;
          row.tttAiStats = {
            wins: Number(tl.ai?.wins) || 0,
            losses: Number(tl.ai?.losses) || 0,
            draws: Number(tl.ai?.draws) || 0,
          };
          row.ladderPoints = Number.isFinite(Number(tl.points)) ? Number(tl.points) : 1000;
        }
        if (game === "minesweeper") {
          const ml = ensureUserGameLadders(u).minesweeper;
          row.msWins = Number(ml.wins) || 0;
          row.msLosses = Number(ml.losses) || 0;
          row.msAiStats = {
            wins: Number(ml.ai?.wins) || 0,
            losses: Number(ml.ai?.losses) || 0,
          };
          row.ladderPoints = Number.isFinite(Number(ml.points)) ? Number(ml.points) : 1000;
        }
        if (game === "minesweeper4") {
          const ml = ensureUserGameLadders(u).minesweeper4;
          row.ms4Wins = Number(ml.wins) || 0;
          row.ms4Losses = Number(ml.losses) || 0;
          row.ms4AiStats = {
            wins: Number(ml.ai?.wins) || 0,
            losses: Number(ml.ai?.losses) || 0,
          };
          row.ladderPoints = Number.isFinite(Number(ml.points)) ? Number(ml.points) : 1000;
        }
        if (game === "minesweeper_team") {
          const ml = ensureUserGameLadders(u).minesweeper_team;
          row.msTeamWins = Number(ml.wins) || 0;
          row.msTeamLosses = Number(ml.losses) || 0;
          row.msTeamAiStats = {
            wins: Number(ml.ai?.wins) || 0,
            losses: Number(ml.ai?.losses) || 0,
          };
          row.ladderPoints = Number.isFinite(Number(ml.points)) ? Number(ml.points) : 1000;
        }
        if (game === "chess") {
          // Dedicated chess leaderboard: independent PvP points/wins/losses/draws
          // plus the separate AI-room record (AI games never change the ladder).
          const cl = ensureUserGameLadders(u).chess;
          row.chessWins = Number(cl.wins) || 0;
          row.chessLosses = Number(cl.losses) || 0;
          row.chessDraws = Number(cl.draws) || 0;
          row.chessAiStats = {
            wins: Number(cl.ai?.wins) || 0,
            losses: Number(cl.ai?.losses) || 0,
            draws: Number(cl.ai?.draws) || 0,
          };
          row.ladderPoints = Number.isFinite(Number(cl.points)) ? Number(cl.points) : 1000;
        }
        if (game === "morris") {
          const ml = ensureUserGameLadders(u).morris;
          row.morrisWins = Number(ml.wins) || 0;
          row.morrisLosses = Number(ml.losses) || 0;
          row.morrisDraws = Number(ml.draws) || 0;
          row.morrisAiStats = {
            wins: Number(ml.ai?.wins) || 0,
            losses: Number(ml.ai?.losses) || 0,
            draws: Number(ml.ai?.draws) || 0,
          };
          row.ladderPoints = Number.isFinite(Number(ml.points)) ? Number(ml.points) : 1000;
        }
        if (game === "msduel") {
          const ml = ensureUserGameLadders(u).msduel;
          row.msduelWins = Number(ml.wins) || 0;
          row.msduelLosses = Number(ml.losses) || 0;
          row.msduelDraws = Number(ml.draws) || 0;
          row.msduelAiStats = {
            wins: Number(ml.ai?.wins) || 0,
            losses: Number(ml.ai?.losses) || 0,
            draws: Number(ml.ai?.draws) || 0,
          };
          row.ladderPoints = Number.isFinite(Number(ml.points)) ? Number(ml.points) : 1000;
        }
        if (game === "hokm3") {
          const ml = ensureUserGameLadders(u).hokm3;
          row.hokm3Wins = Number(ml.wins) || 0;
          row.hokm3Losses = Number(ml.losses) || 0;
          row.hokm3Draws = Number(ml.draws) || 0;
          row.hokm3AiStats = {
            wins: Number(ml.ai?.wins) || 0,
            losses: Number(ml.ai?.losses) || 0,
            draws: Number(ml.ai?.draws) || 0,
          };
          row.ladderPoints = Number.isFinite(Number(ml.points)) ? Number(ml.points) : 1000;
        }
        return row;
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
    // Reload of the platform tab: cancels the close-logout its pagehide scheduled.
    if (String(req.headers["x-advin-resume"] || "") === "1") {
      markPlatformPageLive(token, req.headers["x-advin-page"]);
    }
    flushOnlinePoints(wss, Date.now());
    const store = loadUsersStore();
    const user = store.users?.[normalizeUserKey(sess.username)];
    const profile = buildUserProfile(user);
    const plInfo = profileLevels.getProfileLevel(sess.username);
    return sendJson(res, 200, {
      username: sess.username,
      uid: user?.uid ?? null,
      level: profile.level,
      xp: profile.xp,
      nextLevelXp: profile.nextLevelXp,
      xpPct: profile.xpPct,
      onlinePoints: profile.onlinePoints,
      ladderPoints: profile.ladderPoints,
      ladderPointsHokm2: profile.ladderPointsHokm2,
      ladderPointsQuiz: profile.ladderPointsQuiz,
      ladderPointsBackgammon: profile.ladderPointsBackgammon,
      ladderPointsTtt: profile.ladderPointsTtt,
      ladderPointsChess: profile.ladderPointsChess,
      ladderPointsMinesweeper: profile.ladderPointsMinesweeper,
      ladderPointsMorris: profile.ladderPointsMorris,
      ladderPointsMsDuel: profile.ladderPointsMsDuel,
      ladderPointsHokm3: profile.ladderPointsHokm3,
      ladderPointsMinesweeper2p: profile.ladderPointsMinesweeper2p,
      ladderPointsMinesweeper4p: profile.ladderPointsMinesweeper4p,
      ladderPointsMinesweeperTeam: profile.ladderPointsMinesweeperTeam,
      ladderPointsMinesweeper4: profile.ladderPointsMinesweeper4,
      ladderPointsMinesweeperTeam2v2: profile.ladderPointsMinesweeperTeam2v2,
      msModeLadders: profile.msModeLadders,
      ladders: profile.ladderByGame,
      gameLevels: profile.gameLevels,
      levelsByGame: profile.levelsByGame,
      statusText: getUserStatusText(sess.username),
      shownGame: getProfileShownGame(sess.username),
      // separate profile badge level (profile_levels.json) — not the match level above
      profileLevel: plInfo.level,
      profileLevelXp: plInfo.xpIntoLevel,
      profileLevelNextXp: plInfo.xpForNext,
      profileXpPct: Math.round((Number(plInfo.progress) || 0) * 100),
      profileIsMax: Boolean(plInfo.isMax),
      isAdmin: isAdminUser(sess.username),
    });
  }

  // --- Social GET endpoints (must be before non-POST 405 guard) ---
  if (req.method === "GET" && (urlPath === "/api/roster/directory" || urlPath === "/api/users/search")) {
    const me = requireSessionUser(req, res);
    if (!me) return;
    return await handleRosterDirectory(req, res, me);
  }

  if (req.method === "GET" && (urlPath === "/api/roster" || urlPath === "/api/friends")) {
    const me = requireSessionUser(req, res);
    if (!me) return;
    return handleRosterSnapshot(res, me);
  }

  if (req.method === "GET" && (urlPath === "/api/roster/dm" || urlPath === "/api/friends/chat")) {
    const me = requireSessionUser(req, res);
    if (!me) return;
    const urlObj = new URL(req.url || "/", "http://localhost");
    const withUser = String(urlObj.searchParams.get("with") || "").trim();
    const supportFlag = urlObj.searchParams.get("support") === "1" || urlObj.searchParams.get("channel") === "support";
    const store = loadSocialStore();

    if (isSupportBotName(withUser) && !isSupportAdmin(me)) {
      const key = supportThreadKey(me);
      const threads = loadSupportThreads(store);
      const messages = Array.isArray(threads[key]) ? threads[key] : [];
      store.supportMeta = store.supportMeta || {};
      const meta = store.supportMeta[key] || { user: me, lastAt: 0, unreadAdmin: 0, unreadUser: 0 };
      if (meta.unreadUser !== 0) {
        meta.unreadUser = 0;
        store.supportMeta[key] = meta;
        saveSocialStore(store);
      }
      const view = messages.slice(-150).map((m) => ({
        id: m.id,
        from: m.fromRole === "admin" ? SUPPORT_BOT_NAME : (m.user || me),
        to: m.fromRole === "admin" ? (m.user || me) : SUPPORT_BOT_NAME,
        text: m.text,
        at: m.at,
        type: "text",
        support: true,
      }));
      return sendJson(res, 200, {
        messages: view,
        peerReadAt: Date.now(),
        peerStatus: "online",
        peerIsBot: true,
        with: SUPPORT_BOT_NAME,
        support: true,
      });
    }

    if (isSupportAdmin(me) && supportFlag) {
      const userName = withUser;
      const key = supportThreadKey(userName);
      const threads = loadSupportThreads(store);
      const messages = Array.isArray(threads[key]) ? threads[key] : [];
      store.supportMeta = store.supportMeta || {};
      const meta = store.supportMeta[key] || { user: userName, lastAt: 0, unreadAdmin: 0, unreadUser: 0 };
      if (meta.unreadAdmin !== 0 || meta.user !== userName) {
        meta.unreadAdmin = 0;
        meta.user = userName;
        store.supportMeta[key] = meta;
        saveSocialStore(store);
      }
      const view = messages.slice(-150).map((m) => ({
        id: m.id,
        from: m.fromRole === "admin" ? me : (m.user || userName),
        to: m.fromRole === "admin" ? (m.user || userName) : me,
        text: m.text,
        at: m.at,
        type: "text",
        support: true,
        fromRole: m.fromRole,
      }));
      return sendJson(res, 200, {
        messages: view,
        peerReadAt: Date.now(),
        peerStatus: resolveFriendStatus(userName, me),
        with: userName,
        support: true,
      });
    }

    const key = pairBucketKey(me, withUser);
    const myKey = normalizeUserKey(me);
    const peerKey = normalizeUserKey(withUser);
    const myClearedAt = Number(((store.chatClears && store.chatClears[myKey]) || {})[peerKey] || 0);
    const allMessages = Array.isArray(store.chats?.[key]) ? store.chats[key] : [];
    const messages = myClearedAt > 0
      ? allMessages.filter((m) => m && Number(m.at || 0) > myClearedAt)
      : allMessages;
    store.readCursors = store.readCursors || {};
    store.readCursors[myKey] = store.readCursors[myKey] || {};
    const lastAt = allMessages.length ? Number(allMessages[allMessages.length - 1].at || Date.now()) : Date.now();
    if (Number(store.readCursors[myKey][peerKey] || 0) !== lastAt) {
      store.readCursors[myKey][peerKey] = lastAt;
      saveSocialStore(store);
    }
    const peerRead = Number((store.readCursors[peerKey] || {})[myKey] || 0);
    const peerStatus = resolveFriendStatus(withUser, me);
    return sendJson(res, 200, {
      messages: messages.slice(-150),
      peerReadAt: peerRead,
      peerStatus,
      with: withUser,
    });
  }

  if (req.method === "GET" && (urlPath === "/api/groups" || urlPath === "/api/roster/groups")) {
    const me = requireSessionUser(req, res);
    if (!me) return;
    return handleGroupList(res, me);
  }

  if (req.method === "GET" && (urlPath === "/api/groups/chat" || urlPath === "/api/roster/groups/chat")) {
    const me = requireSessionUser(req, res);
    if (!me) return;
    return handleGroupChatGet(req, res, me);
  }

  if (req.method === "GET" && (urlPath === "/api/groups/admins" || urlPath === "/api/roster/groups/admins")) {
    const me = requireSessionUser(req, res);
    if (!me) return;
    return handleGroupAdminsList(req, res, me);
  }

  if (req.method !== "POST") {
    return sendJson(res, 405, { error: "متد مجاز نیست." });
  }

  if (urlPath === "/api/logout") {
    const token = getBearerToken(req);
    if (token) {
      const sess = sessions.get(token);
      if (sess && sess.username) {
        const k = normalizeUserKey(sess.username);
        revokeUserSessions(sess.username);
        touchSessionsForUser(sess.username, 0);
        socialPresence.delete(k);
        try {
          const store = loadSocialStore();
          if (store.presence && store.presence[k]) {
            delete store.presence[k];
            saveSocialStore(store);
          }
        } catch {}
      }
      sessions.delete(token);
    }
    return sendJson(res, 200, { ok: true });
  }

  // Platform page (login.html) lifecycle: /api/session/live registers the page
  // instance that is currently showing the platform, /api/session/close is the
  // unload beacon that schedules the account logout (cancelled if the same tab
  // reloads and resumes via /api/me with X-Advin-Resume).
  if (urlPath === "/api/session/live") {
    const token = getBearerToken(req);
    const sess = token ? sessions.get(token) : null;
    if (!sess || !sess.username) {
      return sendJson(res, 401, { error: "نشست معتبر نیست." });
    }
    let liveBody = {};
    try { liveBody = await readJsonBody(req, 4096); } catch {}
    markPlatformPageLive(token, liveBody?.pageId);
    return sendJson(res, 200, { ok: true });
  }

  if (urlPath === "/api/session/close") {
    let closeBody = {};
    try { closeBody = await readJsonBody(req, 4096); } catch {}
    const token = String(closeBody?.token || getBearerToken(req) || "").trim();
    if (token) scheduleCloseLogout(token, closeBody?.pageId);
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

  // --- Social POST endpoints (after body parse) ---
if (req.method === "POST" && (urlPath === "/api/roster/invite" || urlPath === "/api/friends/request" || urlPath === "/api/friends/add")) {
  const me = requireSessionUser(req, res);
  if (!me) return;
  return await handleRosterInvite(req, res, me, body);
}

if (req.method === "POST" && (urlPath === "/api/roster/decision" || urlPath === "/api/friends/respond")) {
  const me = requireSessionUser(req, res);
  if (!me) return;
  return handleRosterDecision(res, me, body);
}

if (req.method === "POST" && (urlPath === "/api/roster/remove" || urlPath === "/api/friends/remove" || urlPath === "/api/friends/delete")) {
  const me = requireSessionUser(req, res);
  if (!me) return;
  return handleRosterRemove(res, me, body);
}

if (req.method === "POST" && (urlPath === "/api/roster/clear-chat" || urlPath === "/api/friends/chat/clear" || urlPath === "/api/friends/clear")) {
  const me = requireSessionUser(req, res);
  if (!me) return;
  return handleRosterClearChat(res, me, body);
}

if (req.method === "POST" && (urlPath === "/api/groups/create" || urlPath === "/api/roster/groups/create")) {
  const me = requireSessionUser(req, res);
  if (!me) return;
  return handleGroupCreate(res, me, body);
}

if (req.method === "POST" && (urlPath === "/api/groups/rename" || urlPath === "/api/roster/groups/rename")) {
  const me = requireSessionUser(req, res);
  if (!me) return;
  return handleGroupRename(res, me, body);
}

if (req.method === "POST" && (urlPath === "/api/groups/invite" || urlPath === "/api/groups/add" || urlPath === "/api/roster/groups/add")) {
  const me = requireSessionUser(req, res);
  if (!me) return;
  return handleGroupInvite(res, me, body);
}

if (req.method === "POST" && (urlPath === "/api/groups/respond" || urlPath === "/api/roster/groups/respond")) {
  const me = requireSessionUser(req, res);
  if (!me) return;
  return handleGroupRespond(res, me, body);
}

if (req.method === "POST" && (urlPath === "/api/groups/remove" || urlPath === "/api/roster/groups/remove")) {
  const me = requireSessionUser(req, res);
  if (!me) return;
  return handleGroupRemoveMember(res, me, body);
}

if (req.method === "POST" && (urlPath === "/api/groups/admins" || urlPath === "/api/roster/groups/admins")) {
  const me = requireSessionUser(req, res);
  if (!me) return;
  return handleGroupAdminsSet(res, me, body);
}

if (req.method === "POST" && (urlPath === "/api/groups/chat" || urlPath === "/api/roster/groups/chat")) {
  const me = requireSessionUser(req, res);
  if (!me) return;
  return handleGroupChatPost(res, me, body);
}

if (req.method === "GET" && (urlPath === "/api/groups/bots" || urlPath === "/api/roster/groups/bots")) {
  const me = requireSessionUser(req, res);
  if (!me) return;
  return sendJson(res, 200, {
    bots: GROUP_BOTS.map((b) => ({
      id: b.id,
      username: b.username,
      displayName: b.displayName,
      free: !!b.free,
      description: b.description || "",
      // later: price, premiumOnly
    })),
  });
}

if (req.method === "POST" && (urlPath === "/api/roster/dm" || urlPath === "/api/friends/chat")) {
  const me = requireSessionUser(req, res);
  if (!me) return;
  const to = String(body?.to || "").trim();
  const text = String(body?.text || "").trim();
  if (!to || !text) return sendJson(res, 400, { error: "پیام خالی است." });
  const store = loadSocialStore();

  if (isSupportBotName(to) && !isSupportAdmin(me)) {
    const message = appendSupportMessage(store, me, "user", text);
    saveSocialStore(store);
    return sendJson(res, 200, { ok: true, message, support: true });
  }

  if (isSupportAdmin(me) && (body?.support === true || body?.viaSupport === true || body?.channel === "support")) {
    const targetUser = to;
    if (isSupportBotName(targetUser) || isSupportAdmin(targetUser)) {
      return sendJson(res, 400, { error: "گیرنده نامعتبر است." });
    }
    const message = appendSupportMessage(store, targetUser, "admin", text);
    saveSocialStore(store);
    return sendJson(res, 200, { ok: true, message, support: true });
  }

  const key = pairBucketKey(me, to);
  store.chats = store.chats || {};
  store.chats[key] = Array.isArray(store.chats[key]) ? store.chats[key] : [];
  const message = {
    id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    from: me,
    to,
    text: text.slice(0, 2000),
    at: Date.now(),
    type: "text",
  };
  store.chats[key].push(message);
  if (store.chats[key].length > 500) store.chats[key] = store.chats[key].slice(-500);
  saveSocialStore(store);
  return sendJson(res, 200, { ok: true, message });
}

if (req.method === "POST" && urlPath === "/api/status-text") {
  const me = requireSessionUser(req, res);
  if (!me) return;
  const saved = setUserStatusText(me, body?.text);
  return sendJson(res, 200, { ok: true, statusText: saved });
}

if (req.method === "POST" && (urlPath === "/api/profile/shown-game" || urlPath === "/api/profile/shown-game/")) {
  const me = requireSessionUser(req, res);
  if (!me) return;
  const saved = setProfileShownGame(me, body?.game || body?.shownGame);
  return sendJson(res, 200, { ok: true, shownGame: saved });
}

if (req.method === "POST" && urlPath === "/api/presence") {
  const me = requireSessionUser(req, res);
  if (!me) return;
  const status = body?.status === "away" ? "away" :
                 body?.status === "offline" ? "offline" : "online";
  const key = normalizeUserKey(me);
  if (status === "offline") touchSessionsForUser(me, 0);
  socialPresence.set(key, { status, lastSeenAt: Date.now() });
  const store = loadSocialStore();
  store.presence = store.presence || {};
  // the client re-sends its presence every 1.5s: only persist real changes
  if (store.presence[key] !== status) {
    store.presence[key] = status;
    saveSocialStore(store);
  }
  return sendJson(res, 200, { ok: true, status });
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
    const regResult = await withUsersLock(async () => {
      const store = loadUsersStore();
      if (store.users[key]) {
        return { conflict: true };
      }
      const passwordHash = await hashSecret(password);
      const answerHashes = [];
      for (const a of normAnswers) answerHashes.push(await hashSecret(a));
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
          hokm2: { points: 1000, wins: 0, losses: 0, season: 1 },
          quiz: { points: 1000, wins: 0, losses: 0, season: 1 },
          backgammon: { points: 1000, wins: 0, losses: 0, season: 1 },
        },
        matchHistory: [],
        username,
        passwordHash,
        answerHashes,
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
      ladderPointsHokm2: profile.ladderPointsHokm2,
      ladderPointsQuiz: profile.ladderPointsQuiz,
      ladderPointsBackgammon: profile.ladderPointsBackgammon,
      ladderPointsTtt: profile.ladderPointsTtt,
      ladderPointsChess: profile.ladderPointsChess,
      ladderPointsMinesweeper: profile.ladderPointsMinesweeper,
      ladderPointsMinesweeper4: profile.ladderPointsMinesweeper4,
      ladderPointsMinesweeperTeam2v2: profile.ladderPointsMinesweeperTeam2v2,
      ladderPointsMorris: profile.ladderPointsMorris,
      ladderPointsMsDuel: profile.ladderPointsMsDuel,
      ladderPointsHokm3: profile.ladderPointsHokm3,
      ladders: profile.ladderByGame,
      gameLevels: profile.gameLevels,
      levelsByGame: profile.levelsByGame,
      token,
      isAdmin: isAdminUser(username),
    });
  }

  if (urlPath === "/api/login") {
    console.log("[ADVIN_DIAG] login attempt user=" + String(body?.username || "").trim());
    const usernameInput = String(body?.username || "").trim();
    const password = String(body?.password || "");
    const key = normalizeUserKey(usernameInput);

    const store = loadUsersStore();
    const user = store.users[key];
    if (!user) {
      console.warn("[ADVIN_DIAG] login user not found key=" + key + " usersCount=" + Object.keys(store.users || {}).length);
    }
    if (!user || !(await verifySecret(password, user.passwordHash))) {
      return sendJson(res, 401, { error: "نام کاربری یا رمز عبور اشتباه است." });
    }
    const ban = getActiveBan(user.username);
    if (ban) {
      return sendJson(res, 403, { error: formatBanMessageFa(ban) });
    }
    // A session only counts as "still open" if it has been seen within the
    // presence window. A closed tab stops its 1.5s presence poll, so after a
    // few seconds the account is treated as closed and login is allowed.
    const SESSION_OPEN_WINDOW_MS = 15000;
    const loginNow = Date.now();
    const alreadyOnline = Array.from(sessions.values()).some(
      (session) =>
        normalizeUserKey(session.username) === key &&
        (session.lastSeenAt || session.createdAt || 0) >= loginNow - SESSION_OPEN_WINDOW_MS
    );
    if (alreadyOnline) {
      // Tab/window was closed or lost its connection: the old session stops
      // polling within ~2 seconds, so reclaim it instead of blocking login.
      // If the account is still being used in another window (fresh presence),
      // it stays blocked so one account cannot be used from two places at once.
      const freshPresence = socialPresence.get(key);
      const presenceFresh =
        freshPresence &&
        typeof freshPresence === "object" &&
        freshPresence.status !== "offline" &&
        Date.now() - Number(freshPresence.lastSeenAt || 0) <= 15000;
      const recentlyActive = Array.from(sessions.values()).some(
        (session) =>
          normalizeUserKey(session.username) === key &&
          (session.lastSeenAt || session.createdAt || 0) >= loginNow - 4000
      );
      if (presenceFresh && recentlyActive) {
        return sendJson(res, 409, {
          error: "این حساب هم‌اکنون آنلاین است. برای ورود، ابتدا از دستگاه قبلی خارج شوید.",
          code: "ACCOUNT_ALREADY_ONLINE",
        });
      }
      revokeUserSessions(user.username);
    }

    const token = issueToken(user.username);
    const profile = buildUserProfile(user);
    return sendJson(res, 200, {
      username: user.username,
      profileLevel: profileLevels.getProfileLevel(user.username).level,
      uid: user.uid ?? null,
      level: profile.level,
      xp: profile.xp,
      nextLevelXp: profile.nextLevelXp,
      xpPct: profile.xpPct,
      onlinePoints: profile.onlinePoints,
      ladderPoints: profile.ladderPoints,
      ladderPointsHokm2: profile.ladderPointsHokm2,
      ladderPointsQuiz: profile.ladderPointsQuiz,
      ladderPointsBackgammon: profile.ladderPointsBackgammon,
      ladderPointsTtt: profile.ladderPointsTtt,
      ladderPointsChess: profile.ladderPointsChess,
      ladderPointsMinesweeper: profile.ladderPointsMinesweeper,
      ladderPointsMinesweeper4: profile.ladderPointsMinesweeper4,
      ladderPointsMinesweeperTeam2v2: profile.ladderPointsMinesweeperTeam2v2,
      ladderPointsMorris: profile.ladderPointsMorris,
      ladderPointsMsDuel: profile.ladderPointsMsDuel,
      ladderPointsHokm3: profile.ladderPointsHokm3,
      ladders: profile.ladderByGame,
      gameLevels: profile.gameLevels,
      levelsByGame: profile.levelsByGame,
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
    let allMatch = normAnswers.length === 3;
    if (allMatch) {
      for (let i = 0; i < 3; i++) {
        if (!(await verifySecret(normAnswers[i], user.answerHashes[i]))) {
          allMatch = false;
          break;
        }
      }
    }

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

    const newPasswordHash = await hashSecret(newPassword);
    await withUsersLock(() => {
      const s = loadUsersStore();
      const u = s.users[key];
      if (!u) return;
      u.passwordHash = newPasswordHash;
      u.failedRecoveries = 0;
      u.lockUntil = 0;
      saveUsersStore(s);
    });

    revokeUserSessions(usernameInput);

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

async function findStaticFile(relName) {
  // The isolated quiz question-bank admin page is served only at its secret adminPath.
  if (String(relName).toLowerCase() === "quiz_admin.html") return null;
  const publicCandidate = resolveSafeFileIn(PUBLIC_DIR, relName);
  if (!publicCandidate) return null;
  try {
    const st = await fsp.stat(publicCandidate);
    if (st.isFile()) return { filePath: publicCandidate, size: st.size, mtimeMs: st.mtimeMs };
  } catch (_) {}
  // HTML pages live at the project root when there is no public/ folder.
  if (path.extname(relName).toLowerCase() !== ".html") return null;
  const rootCandidate = resolveSafeFileIn(__dirname, relName);
  if (!rootCandidate) return null;
  try {
    const st = await fsp.stat(rootCandidate);
    if (st.isFile()) return { filePath: rootCandidate, size: st.size, mtimeMs: st.mtimeMs };
  } catch (_) {}
  return null;
}

const STATIC_COMPRESSIBLE_EXT = new Set([".html", ".js", ".css", ".json", ".svg"]);
// Pages and scripts are served gzip-compressed with ETag revalidation: repeat
// visits cost a tiny 304 instead of re-downloading the full HTML/JS.
const staticFileCache = new Map();

function getStaticCacheEntry(found) {
  const mtime = Math.floor(found.mtimeMs || 0);
  const etag = 'W/"' + found.size.toString(16) + "-" + mtime.toString(16) + '"';
  let entry = staticFileCache.get(found.filePath);
  if (entry && entry.size === found.size && entry.mtime === mtime) return entry;
  entry = { size: found.size, mtime, etag, gz: null };
  staticFileCache.set(found.filePath, entry);
  if (staticFileCache.size > 120) {
    const oldest = staticFileCache.keys().next().value;
    staticFileCache.delete(oldest);
  }
  return entry;
}

async function trySendFiles(candidates, res, index = 0, reqHeaders = {}) {
  if (index >= candidates.length) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
    return;
  }

  const relName = candidates[index];
  if (!resolveSafeFileIn(PUBLIC_DIR, relName)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Forbidden");
    return;
  }

  const found = await findStaticFile(relName);
  if (!found) {
    return trySendFiles(candidates, res, index + 1, reqHeaders);
  }
  const filePath = found.filePath;
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || "application/octet-stream";
  const cacheEntry = getStaticCacheEntry(found);
  const baseHeaders = {
    "Cache-Control": "no-cache",
    "ETag": cacheEntry.etag,
    "Vary": "Accept-Encoding",
  };
  const inm = String(reqHeaders["if-none-match"] || "");
  if (inm && inm.split(",").some((tag) => tag.trim() === cacheEntry.etag)) {
    res.writeHead(304, baseHeaders);
    res.end();
    return;
  }
  const acceptsGzip = /\bgzip\b/.test(String(reqHeaders["accept-encoding"] || ""));
  if (acceptsGzip && STATIC_COMPRESSIBLE_EXT.has(ext) && found.size >= 1024) {
    try {
      if (!cacheEntry.gz) {
        const raw = await fsp.readFile(filePath);
        cacheEntry.gz = await new Promise((resolve, reject) => {
          zlib.gzip(raw, { level: 6 }, (err, buf) => (err ? reject(err) : resolve(buf)));
        });
      }
      res.writeHead(200, Object.assign({}, baseHeaders, {
        "Content-Type": contentType,
        "Content-Length": cacheEntry.gz.length,
        "Content-Encoding": "gzip",
      }));
      res.end(cacheEntry.gz);
      return;
    } catch (_) {
      // Fall through to the uncompressed stream below.
    }
  }
  res.writeHead(200, Object.assign({}, baseHeaders, {
    "Content-Type": contentType,
    "Content-Length": found.size,
  }));
  const stream = fs.createReadStream(filePath);
  stream.on("error", () => {
    try {
      res.destroy();
    } catch (_) {}
  });
  stream.pipe(res);
}

function serveStaticFile(reqPath, res, reqHeaders = {}) {
  let cleanPath;
  try {
    cleanPath = decodeURIComponent((reqPath || "/").split("?")[0]);
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Bad Request");
    return;
  }

  if (Object.prototype.hasOwnProperty.call(PAGE_ROUTES, cleanPath)) {
    trySendFiles(PAGE_ROUTES[cleanPath], res, 0, reqHeaders).catch(() => {});
    return;
  }

  const targetRel = cleanPath.replace(/^\/+/, "");
  const candidates = [targetRel];
  if (!path.extname(targetRel)) {
    candidates.push(`${targetRel}.html`);
    candidates.push(`${targetRel}_2.html`);
  }
  trySendFiles(candidates, res, 0, reqHeaders).catch(() => {});
}

console.log("[ADVIN_DIAG] boot build=v23 hasDbUrl=" + Boolean(process.env.DATABASE_URL));
const server = http.createServer(async (req, res) => {
  const rawPath = (req.url || "/").split("?")[0];

  const urlPath = rawPath.length > 1 && rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;

  if (
    urlPath === "/api/login" ||
    urlPath === "/api/friends" ||
    urlPath === "/api/users/search" ||
    urlPath === "/api/friends/request" ||
    urlPath === "/api/friends/add" ||
    urlPath === "/api/friends/respond"
  ) {
    if (process.env.ADVIN_DIAG_REQ === "1") {
      const hasAuth = Boolean(req.headers?.authorization);
      console.log(`[ADVIN_DIAG] req method=${req.method} path=${urlPath} auth=${hasAuth} reqId=${req.headers?.["x-railway-request-id"] || "-"}`);
    }
  }

  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("x-advin-build", "v23");
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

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

  if (urlPath === "/api/friends" || urlPath === "/api/users/search" || urlPath.startsWith("/api/friends/") || urlPath === "/api/roster" || urlPath.startsWith("/api/roster/") || urlPath === "/api/groups" || urlPath.startsWith("/api/groups/")) {
    if (req.method === "HEAD") {
      return sendJson(res, 200, { ok: true });
    }
    try {
      await handleApiRoute(req, res, urlPath);
    } catch (err) {
      sendJson(res, 500, { error: "خطای داخلی سرور در بخش دوستان." });
    }
    return;
  }

  if (quizAdminGuard && quizAdminRoutes && urlPath === quizAdminGuard.config?.adminPath) {
    quizAdminRoutes.serveAdminHtml(res, QUIZ_ADMIN_HTML_FILE);
    return;
  }

  if (urlPath.startsWith("/api/quiz-admin/")) {
    if (!quizAdminRoutes) {
      return sendJson(res, 503, { error: "ماژول امنیتی مدیریت سؤالات کوییز فعال نیست." });
    }
    await quizAdminRoutes.handleQuizAdminApi(req, res, urlPath);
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

  serveStaticFile(req.url, res, req.headers || {});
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

function sendRaw(ws, raw) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(raw);
  }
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
        isBot: false,
        isAdmin: false,
        ws: null,
      };
    }
  }
  return seats;
}


// ===================== HOKM 4-PLAYER ENGINE (rebuilt, server-authoritative) =====================
const HOKM4_TRICK_RESOLVE_MS = hokmCore.TRICK_RESOLVE_MS;
// Pause after the last trick of a round so the 4 hands can be revealed (like hokm2).
const HOKM4_ROUND_END_PAUSE_MS = 2600;
const HOKM4_RULES = ["normal", "nars", "tak_nars", "saras"];

function hokm4NormalizeSpecials(spRaw) {
  const sp = spRaw || {};
  const out = {
    normal: sp.normal !== false,
    nars: sp.nars !== false,
    tak_nars: sp.tak_nars !== false,
    saras: sp.saras !== false,
  };
  if (!out.normal && !out.nars && !out.tak_nars && !out.saras) out.normal = true;
  return out;
}

function buildAiSeatsForHost(host, creatorName, creatorWs) {
  const seats = [null, null, null, null];
  const botNames = Array.isArray(host.botNames) ? host.botNames : [];
  const usedHumanSeats = new Set();
  for (const p of host.players || []) {
    if (!p) continue;
    const s = Number(p.seat);
    if (!Number.isInteger(s) || s < 0 || s > 3 || usedHumanSeats.has(s)) continue;
    usedHumanSeats.add(s);
    seats[s] = {
      seat: s,
      name: String(p.name || `بازیکن ${s + 1}`).trim() || `بازیکن ${s + 1}`,
      isBot: false,
      isAdmin: isAdminUser(p.name),
      ws: p.ws || null,
    };
  }
  // Every seat without a real human is filled with a bot — no empty seats.
  let bi = 0;
  for (let s = 0; s < 4; s++) {
    if (seats[s]) continue;
    seats[s] = { seat: s, name: botNames[bi] || `بات ${s + 1}`, isBot: true, isAdmin: false, ws: null };
    bi++;
  }
  return seats;
}

function startAiHostMatch(room, host, ws, name, msg = {}) {
  if (!room || !host) return null;
  cancelHostCleanup(room, host.code);
  const playersIn = [];
  const usedSeats = new Set();
  for (const p of host.players || []) {
    if (!p) continue;
    const s = Number(p.seat);
    if (!Number.isInteger(s) || s < 0 || s > 3 || usedSeats.has(s)) continue;
    usedSeats.add(s);
    playersIn.push(p);
  }
  host.players = playersIn;
  if (!host.players.length) {
    if (ws) send(ws, { type: "ERROR", code: "HOKM_SEAT_REQUIRED", message: "برای شروع بازی ابتدا روی یکی از صندلی‌ها بنشینید و «آماده‌ام» را بزنید." });
    return null;
  }
  if (!host.players.every((p) => Boolean(p.ready))) {
    if (ws) send(ws, { type: "ERROR", code: "HOKM_NOT_READY", message: "همهٔ بازیکنان داخل هاست باید ابتدا «آماده‌ام» را بزنند." });
    return null;
  }
  host.isAiHost = true;

  // AI match: humans keep their chosen seats; all remaining seats become bots.
  const botSeats = [];
  for (let s = 0; s < 4; s++) if (!usedSeats.has(s)) botSeats.push(s);
  host.botSeats = botSeats;
  host.botCount = botSeats.length;
  host.humanSlots = Math.max(1, 4 - botSeats.length);
  host.botNames = botSeats.length ? pickRandomBotNames(botSeats.length, host.hostName || name || host.owner) : [];
  while (host.botNames.length < botSeats.length) host.botNames.push(`بات ${host.botNames.length + 1}`);

  const ownerName = String(host.owner || host.creator || name || host.hostName || "بازیکن").trim() || "بازیکن";
  const seats = buildAiSeatsForHost(host, ownerName, ws);
  Object.assign(host, { botSeats: host.botSeats, botCount: host.botSeats.length, isAiHost: true });
  const match = createHokm4Match(room, host, {
    targetScore: msg.targetScore,
    turnSec: msg.turnSec,
    specials: msg.specials,
    isAiMatch: true,
    seats,
    hakem: 0,
  });

  const startBase = {
    type: "MATCH_START",
    aiMode: true,
    roomId: room.id,
    hostCode: host.code,
    role: "player",
    bots: host.botSeats.length,
    aiNames: host.botNames || [],
    targetScore: match.targetScore,
    turnSec: match.turnSec,
    specials: match.specials,
  };
  for (const p of host.players || []) {
    if (p && p.ws) send(p.ws, Object.assign({}, startBase, { seat: Number(p.seat ?? 0) }));
  }
  for (const obs of host.observers || []) {
    if (obs && obs.ws) send(obs.ws, Object.assign({}, startBase, { role: "observer", seat: -1 }));
  }

  dealMatchRound(room, host, match);
  broadcastRoomState(room);
  return match;
}

function createHokm4Match(room, host, opts = {}) {
  const targetScore = [3, 5, 7].includes(Number(opts.targetScore)) ? Number(opts.targetScore) : 7;
  const turnSec = Math.max(3, Math.min(120, Number(opts.turnSec) || 30));
  const specials = hokm4NormalizeSpecials(opts.specials);
  const isAiMatch = Boolean(opts.isAiMatch);
  const seats = Array.isArray(opts.seats) ? opts.seats : buildSeatsForHost(host);
  const hakem = Number.isInteger(opts.hakem)
    ? ((opts.hakem % 4) + 4) % 4
    : Math.floor(Math.random() * 4);
  clearMatchTimer(host.match);
  const match = {
    roomId: room.id,
    hostCode: host.code,
    game: "hokm",
    isAiMatch,
    targetScore,
    turnSec,
    turnDeadline: 0,
    specials,
    seats,
    teamA: 0,
    teamB: 0,
    hakem,
    phase: "trump",
    rule: "normal",
    trump: null,
    hands: [[], [], [], []],
    deckRest: [],
    trick: [],
    lead: null,
    turn: hakem,
    tricksA: 0,
    tricksB: 0,
    tricksP: [0, 0, 0, 0],
    totalTricksP: [0, 0, 0, 0],
    roundTricksP: [0, 0, 0, 0],
    roundWinnerSeat: null,
    winnerTeam: null,
    isKot: false,
    xpSummary: null,
    xpAwardedOnce: false,
    botProfiles: {},
    statusText: "۵ برگ پخش شد؛ حکم بزنید",
    botTimer: null,
    turnSeq: 0,
    cancelVotes: new Set(),
    roundNo: 0,
    pendingKind: "",
    pendingSeat: null,
    roundEndReveal: null,
    playedCards: [],
    voids: [{}, {}, {}, {}],
    trickNo: 0,
    lastBroadcastBytes: 0,
    lastBroadcastMs: 0,
  };
  host.match = match;
  return match;
}

function createMatchForHost(room, host, opts = {}) {
  const match = createHokm4Match(room, host, {
    targetScore: opts.targetScore,
    turnSec: opts.turnSec,
    specials: opts.specials,
    isAiMatch: false,
    seats: buildSeatsForHost(host),
  });
  dealMatchRound(room, host, match);
  return match;
}

const CANCEL_VOTES_REQUIRED = 3;
const LEAVE_PENALTY_POINTS = 50;

function applyLeaveMatchPenalty(room, host, leaverName) {
  if (!room || !host || !host.match) return;
  const match = host.match;
  // Advin Quiz: leaving counts as a loss (ladder -5 in PvP only) with no extra -50 penalty.
  if (match.game === "quiz") {
    if (quizEngine) quizEngine.forfeitSeat(room, host, leaverName);
    return;
  }
  // Backgammon: leaving counts as a loss at the current stake (-20 in PvP only); AI rooms change nothing.
  if (match.game === "backgammon") {
    if (backgammonEngine) backgammonEngine.forfeitSeat(room, host, leaverName);
    return;
  }
  // Tic-Tac-Toe: leaving forfeits the game (-8 ladder in PvP only); AI rooms change nothing.
  if (match.game === "ttt") {
    if (tttEngine) tttEngine.forfeitSeat(room, host, leaverName);
    return;
  }
  if (isMsFamilyGame(match.game)) {
    const msEng = msEngineForGame(match.game);
    if (msEng) msEng.forfeitSeat(room, host, leaverName);
    return;
  }
  // Chess: leaving forfeits the game (-12 ladder in PvP only); AI rooms change nothing.
  if (match.game === GAME_MODE_CHESS) {
    if (chessEngine) chessEngine.forfeitSeat(room, host, leaverName);
    return;
  }
  // Morris (دوز مهره‌برداری): leaving forfeits the game (-8 ladder in PvP only).
  if (match.game === GAME_MODE_MORRIS) {
    if (morrisEngine) morrisEngine.forfeitSeat(room, host, leaverName);
    return;
  }
  // Minesweeper Duel (مین‌روب رقابتی): leaving forfeits the game (-8 ladder in PvP only).
  if (match.game === GAME_MODE_MSDUEL) {
    if (msduelEngine) msduelEngine.forfeitSeat(room, host, leaverName);
    return;
  }
  // 3-Player Hokm (حکم سه نفره): leaving forfeits the game to the best remaining seat.
  if (match.game === GAME_MODE_HOKM3) {
    if (hokm3Engine) hokm3Engine.forfeitSeat(room, host, leaverName);
    return;
  }
  if (match.phase === "ended" || match.penaltyAppliedOnce) return;
  match.penaltyAppliedOnce = true;
  match.phase = "ended";
  clearMatchTimer(match);

  const isAiMatch = Boolean(match.isAiMatch || match.aiRoom);
  const penaltyPoints = isAiMatch ? 0 : LEAVE_PENALTY_POINTS;
  const key = normalizeUserKey(leaverName);
  if (key && !isAiMatch) {
    withUsersLock(() => {
      const store = loadUsersStore();
      const user = store.users?.[key];
      if (user) {
        const ladders = ensureUserGameLadders(user);
        const ladderGame = roomGameMode(room) === GAME_MODE_HOKM2 ? GAME_MODE_HOKM2 : GAME_MODE_HOKM;
        const modeLadder = ladders[ladderGame];
        modeLadder.points = (Number(modeLadder.points) || 1000) - LEAVE_PENALTY_POINTS;
        if (ladderGame === GAME_MODE_HOKM) user.ladderPoints = modeLadder.points;
        saveUsersStore(store);
      }
    }).catch(() => {});
  }

  const payload = {
    type: "PLAYER_LEFT_PENALTY",
    roomId: room.id,
    hostCode: host.code,
    leftPlayer: leaverName,
    penalty: penaltyPoints,
    ladderApplied: !isAiMatch,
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
  if (match && match.game === "quiz" && quizEngine) {
    quizEngine.clearTimers(match);
  }
  if (match && match.game === "backgammon" && backgammonEngine) {
    backgammonEngine.clearTimers(match);
  }
  if (match && match.game === "ttt" && tttEngine) {
    tttEngine.clearTimers(match);
  }
  if (match && isMsFamilyGame(match.game)) {
    const msEng = msEngineForGame(match.game);
    if (msEng) msEng.clearTimers(match);
  }
  if (match && match.game === GAME_MODE_CHESS && chessEngine) {
    chessEngine.clearTimers(match);
  }
  if (match && match.game === GAME_MODE_MORRIS && morrisEngine) {
    morrisEngine.clearTimers(match);
  }
  if (match && match.game === GAME_MODE_MSDUEL && msduelEngine) {
    msduelEngine.clearTimers(match);
  }
  if (match && match.game === GAME_MODE_HOKM3 && hokm3Engine) {
    hokm3Engine.clearTimers(match);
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
  if (host.match && (host.match.game === "quiz" || host.match.game === "backgammon" || host.match.game === "ttt" || isMsFamilyGame(host.match.game) || host.match.game === GAME_MODE_CHESS || host.match.game === GAME_MODE_MORRIS || host.match.game === GAME_MODE_MSDUEL || host.match.game === GAME_MODE_HOKM3)) {
    if (host.match.game === "quiz" && quizEngine) quizEngine.cancelMatch(host.match);
    if (host.match.game === "backgammon" && backgammonEngine) backgammonEngine.cancelMatch(host.match);
    if (host.match.game === "ttt" && tttEngine) tttEngine.cancelMatch(host.match);
    if (isMsFamilyGame(host.match.game)) {
      const msEng = msEngineForGame(host.match.game);
      if (msEng) msEng.cancelMatch(host.match);
    }
    if (host.match.game === GAME_MODE_CHESS && chessEngine) chessEngine.cancelMatch(host.match);
    if (host.match.game === GAME_MODE_MORRIS && morrisEngine) morrisEngine.cancelMatch(host.match);
    if (host.match.game === GAME_MODE_MSDUEL && msduelEngine) msduelEngine.cancelMatch(host.match);
    if (host.match.game === GAME_MODE_HOKM3 && hokm3Engine) hokm3Engine.cancelMatch(host.match);
    const cancelPayload = {
      type: "MATCH_CANCELLED",
      roomId: room.id,
      hostCode: host.code,
      message: "میز بسته شد؛ بازی لغو شد و هیچ امتیازی ثبت نشد.",
    };
    for (const p of host.players || []) send(p.ws, cancelPayload);
    for (const obs of host.observers || []) send(obs.ws, cancelPayload);
  }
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

// Grace window before a host with no attached humans is auto-closed. Covers the
// gap between lobby → host page navigation and mobile reload/reconnect latency,
// so a freshly created (or reloading) host is not deleted before its page joins.
const HOST_CLEANUP_GRACE_PREMATCH_MS = 20000;
const HOST_CLEANUP_GRACE_MATCH_MS = 30000;

function scheduleHostCleanup(room, host, delayMs = HOST_CLEANUP_GRACE_PREMATCH_MS) {
  const key = `${room.id}:${host.code}`;
  if (hostCleanupTimers.has(key)) {
    clearTimeout(hostCleanupTimers.get(key));
  }
  const timer = setTimeout(() => {
    hostCleanupTimers.delete(key);
    const currentRoom = rooms.get(room.id);
    const currentHost = findHostInRoom(currentRoom, host.code);
    if (!currentHost) return;
    const isConnectedHuman = (entry) =>
      Boolean(entry && !entry.isBot && entry.ws && entry.ws.readyState === WebSocket.OPEN);
    const hasConnectedPlayer = (currentHost.players || []).some(isConnectedHuman);
    const hasConnectedObserver = (currentHost.observers || []).some(isConnectedHuman);
    // Keep the host alive while any human is still attached (seated player or
    // standing member on the host page); only close when nobody is left.
    if (!hasConnectedPlayer && !hasConnectedObserver) {
      closeHostNow(currentRoom, currentHost);
    }
  }, Math.max(1000, Number(delayMs) || HOST_CLEANUP_GRACE_PREMATCH_MS));
  hostCleanupTimers.set(key, timer);
}

function cancelHostCleanup(room, code) {
  const key = `${room.id}:${code}`;
  if (hostCleanupTimers.has(key)) {
    clearTimeout(hostCleanupTimers.get(key));
    hostCleanupTimers.delete(key);
  }
}

function hokm4AllowedCards(match, seat) {
  return hokmCore.allowedCards(match.hands[seat] || [], match.lead);
}

function hokm4BotTrumpPick(match, hakem) {
  return hokmCore.chooseTrump(match.hands[hakem] || [], match.specials || { normal: true });
}

function hokm4BotCard(match, seat) {
  return hokmCore.botPlayCard({
    hand: match.hands[seat] || [],
    trick: match.trick || [],
    lead: match.lead || null,
    trump: match.trump || null,
    rule: match.rule || "normal",
    seat,
    played: match.playedCards || [],
    voids: match.voids || null,
    handCounts: (match.hands || []).map((h) => (h || []).length),
    trickNo: Number(match.trickNo) || 0,
    hakem: match.hakem,
    tricksA: match.tricksA,
    tricksB: match.tricksB,
  });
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
  const playableIds = isMyTurn ? hokmCore.allowedCards(myHand, match.lead).map((c) => c.id) : [];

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
      pendingKind: match.pendingKind || "",
      pendingSeat: typeof match.pendingSeat === "number" ? match.pendingSeat : -1,
      roundTricksP: Array.isArray(match.roundTricksP) ? match.roundTricksP.slice() : [0, 0, 0, 0],
      roundWinnerSeat: match.roundWinnerSeat == null ? null : match.roundWinnerSeat,
      roundEndReveal: match.pendingKind === "round_wait" && Array.isArray(match.roundEndReveal)
        ? match.roundEndReveal.map((hand) => (Array.isArray(hand) ? hand.slice() : []))
        : null,
      winnerTeam: match.winnerTeam,
      isKot: Boolean(match.isKot),
      aiMatch: Boolean(match.isAiMatch || match.aiRoom),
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
  if (!match || !seatObj || seatObj.isBot || !seatObj.ws || seatObj.ws.readyState !== WebSocket.OPEN) return 0;
  const raw = JSON.stringify(buildMatchPayloadFor(room, host, seatObj.seat, "player"));
  seatObj.ws.send(raw);
  return raw.length;
}

// Sends one MATCH_STATE per connected human/observer. Returns total bytes sent.
function broadcastMatchState(room, host) {
  const match = host && host.match;
  if (!match) return 0;
  let bytes = 0;
  if (match.game === "hokm2" || match.game === "quiz" || match.game === "backgammon" || match.game === "ttt" || isMsFamilyGame(match.game) || match.game === GAME_MODE_CHESS || match.game === GAME_MODE_MORRIS || match.game === GAME_MODE_MSDUEL || match.game === GAME_MODE_HOKM3) {
    for (const s of match.seats) bytes += sendMatchStateToSeat(room, host, s);
    let obsRaw = null;
    for (const obs of host.observers || []) {
      if (!obs || !obs.ws || obs.ws.readyState !== WebSocket.OPEN) continue;
      if (obsRaw === null) obsRaw = JSON.stringify(buildMatchPayloadFor(room, host, -1, "observer"));
      obs.ws.send(obsRaw);
      bytes += obsRaw.length;
    }
    markActive("match_broadcast", { roomId: room.id, hostCode: host.code, detail: `${match.game}:${match.phase}` });
    match.lastBroadcastBytes = bytes;
    return bytes;
  }
  for (const s of match.seats) {
    if (!s || s.isBot || !s.ws || s.ws.readyState !== WebSocket.OPEN) continue;
    const raw = JSON.stringify(buildPublicMatchPayload(room, host, s.seat, "player"));
    s.ws.send(raw);
    bytes += raw.length;
  }
  const observers = host.observers || [];
  if (observers.length) {
    let obsRaw = null;
    for (const obs of observers) {
      if (!obs || !obs.ws || obs.ws.readyState !== WebSocket.OPEN) continue;
      if (obsRaw === null) obsRaw = JSON.stringify(buildPublicMatchPayload(room, host, -1, "observer"));
      obs.ws.send(obsRaw);
      bytes += obsRaw.length;
    }
  }
  markActive("match_broadcast", {
    roomId: room.id,
    hostCode: host.code,
    detail: `${match.phase}:turn${match.turn}:trick${(match.trick || []).length}`,
  });
  return bytes;
}

function hokm4Broadcast(room, host, match) {
  const t0 = perfDiag.nowNs();
  const bytes = broadcastMatchState(room, host);
  const ms = perfDiag.elapsedMs(t0);
  if (match) {
    match.lastBroadcastBytes = bytes;
    match.lastBroadcastMs = ms;
  }
  return bytes;
}

// Single entry point for arming the next 4P timer. Deadline/status are set
// BEFORE the one broadcast so each action produces exactly one state update.
function hokm4CommitTurn(room, host, match, opts = {}) {
  clearMatchTimer(match);
  const seq = (match.turnSeq = (match.turnSeq || 0) + 1);
  const delay = Math.max(0, Number(opts.delay) || 0);

  if (delay > 0) {
    match.turnDeadline = 0;
    if (opts.statusText) match.statusText = opts.statusText;
    hokm4Broadcast(room, host, match);
    match.botTimer = setTimeout(() => {
      match.botTimer = null;
      if (!host.match || host.match !== match || match.turnSeq !== seq) return;
      if (typeof opts.onTimer === "function") opts.onTimer();
    }, delay);
    return;
  }

  if (match.phase === "trump") {
    const hakemSeat = match.seats[match.hakem];
    if (!hakemSeat) return;
    const autoPick = () => {
      if (!host.match || host.match !== match || match.turnSeq !== seq || match.phase !== "trump") return;
      const seatNow = match.hakem;
      const t0 = perfDiag.nowNs();
      const pick = hokm4BotTrumpPick(match, seatNow);
      const decisionMs = perfDiag.elapsedMs(t0);
      markActive("bot_trump", { roomId: room.id, hostCode: host.code, detail: `seat${seatNow}:${pick.rule}` });
      applyTrumpPick(room, host, seatNow, pick.rule, pick.suit);
      perfDiag.timing("ai_turn", t0, {
        game: "hokm",
        roomId: room.id,
        hostCode: host.code,
        seat: seatNow,
        kind: "pick_trump",
        rule: pick.rule,
        suit: pick.suit || "",
        thinkMs: delayMs,
        decisionMs,
        broadcastBytes: match.lastBroadcastBytes || 0,
        broadcastMs: match.lastBroadcastMs || 0,
        handlerMs: perfDiag.elapsedMs(t0),
      });
    };
    const delayMs = hakemSeat.isBot ? hokmCore.botDelayMs("trump") : Math.max(3000, (Number(match.turnSec) || 30) * 1000);
    match.turnDeadline = hakemSeat.isBot ? 0 : Date.now() + delayMs;
    if (opts.statusText) match.statusText = opts.statusText;
    hokm4Broadcast(room, host, match);
    match.botTimer = setTimeout(() => {
      match.botTimer = null;
      autoPick();
    }, delayMs);
    return;
  }

  if (match.phase === "playing") {
    const curSeat = match.seats[match.turn];
    const curHand = match.hands[match.turn] || [];
    if (!curSeat || !curHand.length) return;
    const autoPlay = () => {
      if (!host.match || host.match !== match || match.turnSeq !== seq || match.phase !== "playing") return;
      const seatNow = match.turn;
      const handNow = match.hands[seatNow];
      if (!handNow || !handNow.length) return;
      const t0 = perfDiag.nowNs();
      const card = hokm4BotCard(match, seatNow);
      const decisionMs = perfDiag.elapsedMs(t0);
      markActive("bot_play", { roomId: room.id, hostCode: host.code, detail: `seat${seatNow}:${card ? card.id : "none"}` });
      if (card) {
        applyPlayCard(room, host, seatNow, card.id);
        perfDiag.timing("ai_turn", t0, {
          game: "hokm",
          roomId: room.id,
          hostCode: host.code,
          seat: seatNow,
          kind: "play_card",
          cardId: card.id,
          thinkMs: delayMs,
          decisionMs,
          broadcastBytes: match.lastBroadcastBytes || 0,
          broadcastMs: match.lastBroadcastMs || 0,
          handlerMs: perfDiag.elapsedMs(t0),
        });
      }
    };
    const delayMs = curSeat.isBot ? hokmCore.botDelayMs("play") : Math.max(3000, (Number(match.turnSec) || 30) * 1000);
    match.turnDeadline = curSeat.isBot ? 0 : Date.now() + delayMs;
    if (opts.statusText) match.statusText = opts.statusText;
    hokm4Broadcast(room, host, match);
    match.botTimer = setTimeout(() => {
      match.botTimer = null;
      autoPlay();
    }, delayMs);
    return;
  }

  if (match.phase === "ended") {
    match.turnDeadline = 0;
    if (opts.statusText) match.statusText = opts.statusText;
    hokm4Broadcast(room, host, match);
  }
}

function dealMatchRound(room, host, match) {
  clearMatchTimer(match);
  const dealt = hokmCore.dealInitial(hokmCore.makeDeck());
  match.hands = dealt.hands;
  match.deckRest = dealt.deckRest;
  match.rule = "normal";
  match.trump = null;
  match.trick = [];
  match.lead = null;
  match.tricksA = 0;
  match.tricksB = 0;
  match.tricksP = [0, 0, 0, 0];
  match.roundTricksP = [0, 0, 0, 0];
  match.roundWinnerSeat = null;
  match.phase = "trump";
  match.turn = match.hakem;
  match.turnDeadline = 0;
  match.pendingKind = "";
  match.pendingSeat = null;
  match.roundEndReveal = null;
  match.playedCards = [];
  match.voids = [{}, {}, {}, {}];
  match.trickNo = 0;
  const hakemName = (match.seats[match.hakem] && match.seats[match.hakem].name) || "حاکم";
  const isOpeningAi = Boolean(match.isAiMatch) && !match.roundNo;
  match.roundNo = (match.roundNo || 0) + 1;
  match.statusText = isOpeningAi
    ? `میز AI آماده است؛ ${hakemName} حکم خود را انتخاب کنید`
    : `حاکم این دست: ${hakemName} · ۵ برگ پخش شد؛ حکم بزنید`;
  hokm4CommitTurn(room, host, match);
}

function applyTrumpPick(room, host, seat, rule, suit) {
  const match = host && host.match;
  if (!match || match.phase !== "trump") return;
  if (match.hakem !== seat) return;

  const validRule = HOKM4_RULES.includes(rule) ? rule : "normal";
  if (!match.specials || !match.specials[validRule]) return;

  match.rule = validRule;
  match.trump = validRule === "normal" && hokmCore.SUITS.includes(suit) ? suit : null;

  const deckRest = match.deckRest || [];
  for (let i = 0; i < 4; i++) {
    const extra = deckRest.splice(0, 8);
    match.hands[i] = hokmCore.sortHand((match.hands[i] || []).concat(extra), match.rule);
  }
  match.deckRest = deckRest;

  match.phase = "playing";
  match.turn = match.hakem;
  match.trick = [];
  match.lead = null;
  match.pendingKind = "";
  match.pendingSeat = null;
  match.roundEndReveal = null;
  match.statusText = `نوبت ${(match.seats[match.turn] && match.seats[match.turn].name) || "بازیکن"}`;
  hokm4CommitTurn(room, host, match);
}

function applyPlayCard(room, host, seat, cardId) {
  const match = host && host.match;
  if (!match || match.phase !== "playing" || match.turn !== seat) return;
  if (match.trick.length >= 4) return;
  // Between rounds the hands are on show; no card may be played during the pause.
  if (match.pendingKind === "round_wait") return;

  const hand = match.hands[seat] || [];
  const idx = hand.findIndex((c) => c.id === cardId);
  if (idx === -1) return;
  const card = hand[idx];
  if (match.lead && card.suit !== match.lead && hand.some((c) => c.suit === match.lead)) return;

  hand.splice(idx, 1);
  if (!match.lead) match.lead = card.suit;
  match.trick.push({ player: seat, card });
  // Card memory for the bot AI: played cards this round + who showed void in
  // which suit (a player who does not follow the led suit is void in it).
  if (!Array.isArray(match.playedCards)) match.playedCards = [];
  match.playedCards.push(card.id);
  if (!Array.isArray(match.voids)) match.voids = [{}, {}, {}, {}];
  if (card.suit !== match.lead) {
    match.voids[seat] = match.voids[seat] || {};
    match.voids[seat][match.lead] = true;
  }

  if (match.trick.length < 4) {
    match.turn = (match.turn + 1) % 4;
    match.statusText = `نوبت ${(match.seats[match.turn] && match.seats[match.turn].name) || "بازیکن"}`;
    hokm4CommitTurn(room, host, match);
    return;
  }

  hokm4CommitTurn(room, host, match, {
    delay: HOKM4_TRICK_RESOLVE_MS,
    statusText: "جمع کردن دست...",
    onTimer: () => resolveHokm4Trick(room, host, match),
  });
}

function resolveHokm4Trick(room, host, match) {
  if (!host || host.match !== match || match.phase !== "playing" || match.trick.length < 4) return;
  const win = hokmCore.trickWinner(match.trick, { rule: match.rule, trump: match.trump, lead: match.lead });
  if (!win) return;
  match.tricksP[win.player] = (match.tricksP[win.player] || 0) + 1;
  if (!Array.isArray(match.roundTricksP)) match.roundTricksP = [0, 0, 0, 0];
  match.roundTricksP[win.player] = (match.roundTricksP[win.player] || 0) + 1;
  if (!Array.isArray(match.totalTricksP)) match.totalTricksP = [0, 0, 0, 0];
  match.totalTricksP[win.player] = (match.totalTricksP[win.player] || 0) + 1;
  if (win.player % 2 === 0) match.tricksA++;
  else match.tricksB++;
  match.trick = [];
  match.lead = null;
  match.trickNo = (Number(match.trickNo) || 0) + 1;

  const totalTricks = match.tricksA + match.tricksB;
  if (match.tricksA >= 7 || match.tricksB >= 7 || totalTricks >= 13) {
    const outcome = hokmCore.roundOutcome(match.tricksA, match.tricksB, match.hakem);
    match.teamA += outcome.addA;
    match.teamB += outcome.addB;
    match.hakem = outcome.hakemNext;
    const roundWinnerName = (match.seats[win.player] && match.seats[win.player].name) || "بازیکن";
    match.roundWinnerSeat = win.player;
    if (match.teamA >= match.targetScore || match.teamB >= match.targetScore) {
      endHokm4Match(room, host, match);
      return;
    }
    // Pause between rounds like Hokm 2P's round_wait: show the cards left in
    // all four hands, then deal the next round.
    match.pendingKind = "round_wait";
    match.pendingSeat = null;
    match.roundEndReveal = [0, 1, 2, 3].map((si) => (Array.isArray(match.hands[si]) ? match.hands[si].slice() : []));
    match.statusText = `پایان دست · نمایش برگ‌های باقی‌مانده (برندهٔ دست: ${roundWinnerName})`;
    hokm4CommitTurn(room, host, match, {
      delay: HOKM4_ROUND_END_PAUSE_MS,
      statusText: match.statusText,
      onTimer: () => {
        if (!host.match || host.match !== match || match.phase !== "playing") return;
        dealMatchRound(room, host, match);
      },
    });
    return;
  }

  match.turn = win.player;
  match.statusText = `نوبت ${(match.seats[match.turn] && match.seats[match.turn].name) || "بازیکن"}`;
  hokm4CommitTurn(room, host, match);
}

async function endHokm4Match(room, host, match) {
  match.phase = "ended";
  match.winnerTeam = match.teamA >= match.targetScore ? "A" : "B";
  match.isKot = false;
  match.turnDeadline = 0;
  clearMatchTimer(match);
  match.turnSeq = (match.turnSeq || 0) + 1;
  match.statusText = match.winnerTeam === "A" ? "تیم شما برنده شد" : "تیم حریف برنده شد";
  let xpSummary = null;
  try {
    xpSummary = await awardMatchXpToSeats(match, match.winnerTeam, false);
  } catch (err) {
    appendAppErrorLog("hokm4_xp", err, { roomId: room.id, hostCode: host.code });
  }
  match.xpSummary = xpSummary || null;
  if (host.match === match) {
    saveMatchHistoryRecords(room, host, match, match.xpSummary).catch(() => {});
    broadcastMatchState(room, host);
    broadcastRoomState(room);
  }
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
    if (!seats[s]) seats[s] = { seat: s, name: `بازیکن ${s + 1}`, isBot: false, isAdmin: false, ws: null };
  }
  return seats;
}

function refreshMatchSeatsForHost(host) {
  if (!host || !host.match) return;
  if (host.match.game === "quiz") {
    if (quizEngine) quizEngine.refreshSeats(host);
    return;
  }
  if (host.match.game === "backgammon") {
    if (backgammonEngine) backgammonEngine.refreshSeats(host);
    return;
  }
  if (host.match.game === "ttt") {
    if (tttEngine) tttEngine.refreshSeats(host);
    return;
  }
  if (isMsFamilyGame(host.match.game)) {
    const msEng = msEngineForGame(host.match.game);
    if (msEng) msEng.refreshSeats(host);
    return;
  }
  if (host.match.game === GAME_MODE_CHESS) {
    if (chessEngine) chessEngine.refreshSeats(host);
    return;
  }
  if (host.match.game === GAME_MODE_MORRIS) {
    if (morrisEngine) morrisEngine.refreshSeats(host);
    return;
  }
  if (host.match.game === GAME_MODE_MSDUEL) {
    if (msduelEngine) msduelEngine.refreshSeats(host);
    return;
  }
  if (host.match.game === GAME_MODE_HOKM3) {
    if (hokm3Engine) hokm3Engine.refreshSeats(host);
    return;
  }
  if (host.match.game === "hokm2") host.match.seats = buildSeatsForHost2(host);
  else host.match.seats = buildSeatsForHost(host);
}

function buildMatchPayloadFor(room, host, seatIndex, role) {
  const match = host && host.match;
  if (match && match.game === "quiz") return quizEngine.publicPayload(room, host, seatIndex, role || "player");
  if (match && match.game === "backgammon") return backgammonEngine.publicPayload(room, host, seatIndex, role || "player");
  if (match && match.game === "ttt") return tttEngine.publicPayload(room, host, seatIndex, role || "player");
  if (match && isMsFamilyGame(match.game)) {
    const msEng = msEngineForGame(match.game) || minesweeperEngine;
    if (msEng) return msEng.publicPayload(room, host, seatIndex, role || "player");
  }
  if (match && match.game === GAME_MODE_CHESS) return chessEngine.publicPayload(room, host, seatIndex, role || "player");
  if (match && match.game === GAME_MODE_MORRIS) return morrisEngine.publicPayload(room, host, seatIndex, role || "player");
  if (match && match.game === GAME_MODE_MSDUEL) return msduelEngine.publicPayload(room, host, seatIndex, role || "player");
  if (match && match.game === GAME_MODE_HOKM3) return hokm3Engine.publicPayload(room, host, seatIndex, role || "player");
  if (match && match.game === "hokm2") return buildHokm2PublicPayload(room, host, seatIndex, role || "player");
  return buildPublicMatchPayload(room, host, seatIndex, role || "player");
}

function maxSeatsForHost(host) {
  if (!host) return 4;
  if (host.game === "quiz") return Math.max(1, Math.min(8, Number(host.maxPlayers) || 4));
  if (host.game === "hokm2") return 2;
  if (host.game === "backgammon") return 2;
  if (host.game === "ttt") return 2;
  if (host.game === GAME_MODE_CHESS) return 2;
  if (host.game === GAME_MODE_MORRIS || host.game === GAME_MODE_MSDUEL) return 2;
  if (host.game === GAME_MODE_HOKM3) return 3;
  if (host.game === GAME_MODE_MINESWEEPER) return 2;
  if (host.game === GAME_MODE_MINESWEEPER4 || host.game === GAME_MODE_MINESWEEPER_TEAM) return 4;
  return Math.max(1, Math.min(4, Number(host.maxPlayers) || 4));
}

// Advin Quiz engine (third gameMode: "quiz"). Hokm 4P / 2P paths never go through it.
quizEngine = createQuizEngine(
  createEngineDepsWithGameLevel("quiz", {
    OPEN: WebSocket.OPEN,
    send,
    broadcastMatchState,
    broadcastRoomState,
    cancelHostCleanup,
    withUsersLock,
    loadUsersStore,
    saveUsersStore,
    ensureUserGameLadders,
    normalizeUserKey,
    isAdminUser,
    isRoomAiMode,
    applyXpGain,
    getQuizQuestions: quizQuestionStore.getQuizQuestions,
    logError: (err) => appendAppErrorLog("quiz_engine", err),
  })
);

// Backgammon engine (fourth gameMode: "backgammon").
backgammonEngine = createBackgammonEngine(
  createEngineDepsWithGameLevel("backgammon", {
    OPEN: WebSocket.OPEN,
    send,
    broadcastMatchState,
    broadcastRoomState,
    cancelHostCleanup,
    withUsersLock,
    loadUsersStore,
    saveUsersStore,
    ensureUserGameLadders,
    normalizeUserKey,
    isAdminUser,
    isRoomAiMode,
    applyXpGain,
    logError: (err) => appendAppErrorLog("backgammon_engine", err),
  })
);

// Tic-Tac-Toe engine (fifth gameMode: "ttt").
tttEngine = createTttEngine(
  createEngineDepsWithGameLevel("ttt", {
    OPEN: WebSocket.OPEN,
    send,
    broadcastMatchState,
    broadcastRoomState,
    cancelHostCleanup,
    withUsersLock,
    loadUsersStore,
    saveUsersStore,
    ensureUserGameLadders,
    normalizeUserKey,
    isAdminUser,
    isRoomAiMode,
    applyXpGain,
    logError: (err) => appendAppErrorLog("ttt_engine", err),
  })
);

// Minesweeper engine (sixth gameMode: "minesweeper").
minesweeperEngine = createMinesweeperEngine(
  createEngineDepsWithGameLevel("minesweeper", {
    OPEN: WebSocket.OPEN,
    send,
    broadcastMatchState,
    broadcastRoomState,
    cancelHostCleanup,
    withUsersLock,
    loadUsersStore,
    saveUsersStore,
    ensureUserGameLadders,
    normalizeUserKey,
    isAdminUser,
    isRoomAiMode,
    applyXpGain,
    logError: (err) => appendAppErrorLog("minesweeper_engine", err),
  })
);

// Standalone 4-player Minesweeper games: "minesweeper4" (FFA) and
// "minesweeper_team" (2x2 Team). Each has its own ladder/XP and fixed mode.
minesweeper4Engine = createMinesweeperSplitEngine(
  createEngineDepsWithGameLevel("minesweeper4", {
    OPEN: WebSocket.OPEN,
    send,
    broadcastMatchState,
    broadcastRoomState,
    cancelHostCleanup,
    withUsersLock,
    loadUsersStore,
    saveUsersStore,
    ensureUserGameLadders,
    normalizeUserKey,
    isAdminUser,
    isRoomAiMode,
    applyXpGain,
    logError: (err) => appendAppErrorLog("minesweeper4_engine", err),
  }),
  GAME_MODE_MINESWEEPER4,
  "ffa4"
);
minesweeperTeamEngine = createMinesweeperSplitEngine(
  createEngineDepsWithGameLevel("minesweeper_team", {
    OPEN: WebSocket.OPEN,
    send,
    broadcastMatchState,
    broadcastRoomState,
    cancelHostCleanup,
    withUsersLock,
    loadUsersStore,
    saveUsersStore,
    ensureUserGameLadders,
    normalizeUserKey,
    isAdminUser,
    isRoomAiMode,
    applyXpGain,
    logError: (err) => appendAppErrorLog("minesweeper_team_engine", err),
  }),
  GAME_MODE_MINESWEEPER_TEAM,
  "team2v2"
);

// Chess engine (seventh gameMode: "chess") — server-authoritative via chess.js.
chessEngine = createChessEngine(
  createEngineDepsWithGameLevel("chess", {
    OPEN: WebSocket.OPEN,
    send,
    broadcastMatchState,
    broadcastRoomState,
    cancelHostCleanup,
    withUsersLock,
    loadUsersStore,
    saveUsersStore,
    ensureUserGameLadders,
    normalizeUserKey,
    isAdminUser,
    isRoomAiMode,
    applyXpGain,
    logError: (err) => appendAppErrorLog("chess_engine", err),
  })
);

// Morris (دوز مهره‌برداری) engine (eighth gameMode: "morris") — placement +
// movement/removal on 3x3, reusing ttt-core for board/line logic.
morrisEngine = createMorrisEngine(
  createEngineDepsWithGameLevel("morris", {
    OPEN: WebSocket.OPEN,
    send,
    broadcastMatchState,
    broadcastRoomState,
    cancelHostCleanup,
    withUsersLock,
    loadUsersStore,
    saveUsersStore,
    ensureUserGameLadders,
    normalizeUserKey,
    isAdminUser,
    isRoomAiMode,
    applyXpGain,
    logError: (err) => appendAppErrorLog("morris_engine", err),
  })
);

// Minesweeper Duel (مین‌روب رقابتی) engine (ninth gameMode: "msduel") — turn-based
// shared board duel reusing minesweeper-core for generation/flood/bot/view.
msduelEngine = createMsDuelEngine(
  createEngineDepsWithGameLevel("msduel", {
    OPEN: WebSocket.OPEN,
    send,
    broadcastMatchState,
    broadcastRoomState,
    cancelHostCleanup,
    withUsersLock,
    loadUsersStore,
    saveUsersStore,
    ensureUserGameLadders,
    normalizeUserKey,
    isAdminUser,
    isRoomAiMode,
    applyXpGain,
    logError: (err) => appendAppErrorLog("msduel_engine", err),
  })
);

// 3-Player Hokm engine (tenth gameMode: "hokm3") — standalone three-player
// free-for-all trick-taking game with its own deck/deal/trick validation,
// Kot/6-6-5 scoring, dedicated ladder and per-game XP level. Mobile-only game.
hokm3Engine = createHokm3Engine(
  createEngineDepsWithGameLevel("hokm3", {
    OPEN: WebSocket.OPEN,
    send,
    broadcastMatchState,
    broadcastRoomState,
    cancelHostCleanup,
    withUsersLock,
    loadUsersStore,
    saveUsersStore,
    ensureUserGameLadders,
    normalizeUserKey,
    isAdminUser,
    isRoomAiMode,
    applyXpGain,
    logError: (err) => appendAppErrorLog("hokm3_engine", err),
  })
);

// Starts a 2P match with strict PvP/AI separation:
// - AI room: the bot takes the first free seat among [0,1] (seat 1 when the
//   creator sits on seat 0). If both seats are taken by humans, no bot is used.
// - Normal room: never any bot; both seats must already hold real humans.
function startHokm2HostMatch(room, host, msg = {}, opts = {}) {
  if (!room || !host) return null;
  cancelHostCleanup(room, host.code);
  const aiRoom = Boolean(opts.aiRoom);
  if (!Array.isArray(host.players)) host.players = [];
  if (aiRoom) {
    const occupied = new Set(
      host.players.map((p) => Number(p.seat)).filter((s) => s === 0 || s === 1)
    );
    const freeSeats = [0, 1].filter((s) => !occupied.has(s));
    host.botSeats = freeSeats.length ? [freeSeats[0]] : [];
    host.botCount = host.botSeats.length;
    host.isAiHost = true;
    if (!Array.isArray(host.botNames) || host.botNames.length < host.botSeats.length) {
      const cur = Array.isArray(host.botNames) ? host.botNames.slice(0, host.botSeats.length) : [];
      const extra = pickRandomBotNames(host.botSeats.length - cur.length, host.hostName);
      host.botNames = cur.concat(extra);
    } else {
      host.botNames = host.botNames.slice(0, host.botSeats.length);
    }
  } else {
    host.botSeats = [];
    host.botCount = 0;
    host.botNames = [];
    host.isAiHost = false;
  }
  host.humanSlots = Math.max(1, (Number(host.maxPlayers) || 2) - host.botCount);

  const reuseExisting2 = Boolean(host.match && host.match.phase !== "ended" && !msg.forceNew);
  const match2 = reuseExisting2
    ? host.match
    : createHokm2Match(room, host, {
        targetScore: msg.targetScore,
        turnSec: msg.turnSec,
        aiRoom,
      });
  if (reuseExisting2) match2.aiRoom = Boolean(aiRoom || match2.aiRoom);
  const matchStartBase = {
    type: "MATCH_START",
    roomId: room.id,
    hostCode: host.code,
    game: "hokm2",
    aiMode: host.botCount > 0,
    bots: host.botCount,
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
  // A fresh match already broadcast its first state from startHokm2Round; only
  // resuming an existing match needs an extra broadcast here.
  if (reuseExisting2) broadcastMatchState(room, host);
  broadcastRoomState(room);
  return match2;
}

function jitterDelay(minMs, maxMs) {
  return Math.round(minMs + Math.random() * Math.max(0, maxMs - minMs));
}

// Human-like pacing for 2P bots (was fixed 750-1200ms ticks that felt robotic).
function hokm2BotDelayMs(kind) {
  if (kind === "trump") return jitterDelay(2000, 3400);
  if (kind === "discard") return jitterDelay(1300, 2400);
  if (kind === "draft_choose") return jitterDelay(1300, 2400);
  if (kind === "draft_last") return jitterDelay(1600, 2800);
  return jitterDelay(1400, 2700);
}

function setHokm2Pending(match, kind, seat) {
  match.pendingKind = kind;
  match.pendingSeat = typeof seat === "number" ? seat : null;
  if (typeof seat === "number") match.turn = seat;
}

function createHokm2Match(room, host, opts = {}) {
  const targetScore = [3, 5, 7].includes(Number(opts.targetScore)) ? Number(opts.targetScore) : 7;
  const turnSec = Math.max(3, Math.min(120, Number(opts.turnSec) || 30));
  const aiRoom = Boolean(opts.aiRoom);
  const first = hokm2Core.decideFirstHakem();
  const match = {
    game: "hokm2",
    roomId: room.id,
    hostCode: host.code,
    aiRoom,
    isAiMatch: aiRoom,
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
  match.draft = { step: null, pendingSeat: null, pendingFirst: null, turnsDone: 0, lastResult: null, lastResults: [null, null] };
  setHokm2Pending(match, "trump", match.hakem);
  const hakemName = (match.seats[match.hakem] && match.seats[match.hakem].name) || "حاکم";
  if (match.roundNumber === 1 && Array.isArray(match.firstHakemDraw) && match.firstHakemDraw.length === 2) {
    const seat0Name = (match.seats[0] && match.seats[0].name) || "بازیکن ۱";
    const seat1Name = (match.seats[1] && match.seats[1].name) || "بازیکن ۲";
    match.statusText = `قرعه حکم: ${seat0Name} «${hokm2Core.cardLabel(match.firstHakemDraw[0])}» و ${seat1Name} «${hokm2Core.cardLabel(match.firstHakemDraw[1])}» — ${hakemName} حاکم شد · ۵ برگ پخش شد؛ حکم را انتخاب کند`;
  } else {
    match.statusText = `راند ${match.roundNumber} · حاکم: ${hakemName} · ۵ برگ پخش شد؛ حکم را انتخاب کند`;
  }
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
    scheduleHokm2BotIfNeeded(room, host);
    return;
  }
  match.phase = "draft";
  match.draft = { step: null, pendingSeat: null, pendingFirst: null, turnsDone: 0, lastResult: null, lastResults: [null, null] };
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
    setHokm2Pending(match, "draft_last", match.hakem);
    const hakemName = (match.seats[match.hakem] && match.seats[match.hakem].name) || "حاکم";
    match.statusText = `دو کارت آخر بانک: ${hakemName} (حاکم) هر دو را می‌بیند و هر دو را کنار می‌گذارد`;
    scheduleHokm2BotIfNeeded(room, host);
    return;
  }
  const turnSeat = (Number(match.draft.turnsDone) || 0) % 2 === 0 ? match.hakem : (1 - match.hakem);
  match.draft.pendingFirst = bank.shift();
  match.draft.step = "choose";
  match.draft.pendingSeat = turnSeat;
  setHokm2Pending(match, "draft_choose", turnSeat);
  const turnName = (match.seats[turnSeat] && match.seats[turnSeat].name) || "بازیکن";
  match.statusText = `نوبت انتخاب ${turnName}: کارت اول بانک را ببیند (بانک: ${bank.length + 1} برگ · برداشت‌شده: ${match.draftedCount[0] || 0} و ${match.draftedCount[1] || 0})`;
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
    result = { seat, mode: "keep", taken: first, discarded: second };
  } else {
    match.hands[seat] = hokm2Core.sortHand((match.hands[seat] || []).concat([second]));
    match.discards[seat] = (match.discards[seat] || []).concat([first]);
    result = { seat, mode: "pass", taken: second, discarded: first };
  }
  match.draftedCount = Array.isArray(match.draftedCount) ? match.draftedCount : [0, 0];
  match.draftedCount[seat] = (Number(match.draftedCount[seat]) || 0) + 1;
  d.pendingFirst = null;
  d.step = null;
  d.pendingSeat = null;
  d.turnsDone = (Number(d.turnsDone) || 0) + 1;
  d.lastResult = result;
  d.lastResults = Array.isArray(d.lastResults) ? d.lastResults : [null, null];
  d.lastResults[seat] = result;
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
    scheduleHokm2BotIfNeeded(room, host);
  }, hokm2Core.TRICK_RESOLVE_MS);
}

// Single MATCH_STATE broadcast point for 2P transitions; callers must not broadcast before calling.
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
    const t0 = perfDiag.nowNs();
    markActive("bot2_" + kind, { roomId: room.id, hostCode: host.code, detail: `seat${seat}` });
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
    perfDiag.timing("ai_turn", t0, {
      game: "hokm2",
      roomId: room.id,
      hostCode: host.code,
      seat,
      kind,
      thinkMs: seatObj.isBot ? delayMs : 0,
      broadcastBytes: match.lastBroadcastBytes || 0,
      handlerMs: perfDiag.elapsedMs(t0),
    });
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
  const lastRes = !isObserver && Array.isArray(d.lastResults)
    ? (d.lastResults[viewerSeat] || null)
    : null;
  let myLastDraftCard = null;
  let myLastDraftDiscardedCard = null;
  if (lastRes && lastRes.taken) myLastDraftCard = lastRes.taken;
  if (lastRes && lastRes.discarded) myLastDraftDiscardedCard = lastRes.discarded;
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
      roundEndReveal: match.pendingKind === "round_wait"
        ? (Array.isArray(match.hands) ? match.hands.map((hand) => (Array.isArray(hand) ? hand.slice() : [])) : [])
        : null,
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
        myLastDraftDiscardedCard,
      },
      winnerTeam: match.winnerTeam,
      isKot: false,
      aiMatch: Boolean(match.isAiMatch || match.aiRoom),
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
    title:
      h.game === "hokm2"
        ? (h.title || `میز حکم دو نفره ${hostNameVal || ""}`)
        : h.game === "quiz"
        ? (h.title || `میز ادوین کوییز ${hostNameVal || ""}`)
        : h.game === GAME_MODE_BACKGAMMON
        ? (h.title || (h.isAiHost ? `میز AI تخته نرد ${hostNameVal || ""}` : `میز تخته نرد ${hostNameVal || ""}`))
        : h.game === GAME_MODE_TTT
        ? (h.title || (h.isAiHost ? `میز AI دوز ${hostNameVal || ""}` : `میز دوز ${hostNameVal || ""}`))
        : h.game === GAME_MODE_MINESWEEPER
        ? (h.title || (h.isAiHost ? `میز AI مین‌روب ${hostNameVal || ""}` : `میز مین‌روب ${hostNameVal || ""}`))
        : h.game === GAME_MODE_MINESWEEPER4
        ? (h.title || (h.isAiHost ? `میز AI مین‌روب ۴ نفره ${hostNameVal || ""}` : `میز مین‌روب ۴ نفره ${hostNameVal || ""}`))
        : h.game === GAME_MODE_MINESWEEPER_TEAM
        ? (h.title || (h.isAiHost ? `میز AI مین‌روب تیمی ${hostNameVal || ""}` : `میز مین‌روب تیمی ${hostNameVal || ""}`))
        : h.game === GAME_MODE_CHESS
        ? (h.title || (h.isAiHost ? `میز AI شطرنج ${hostNameVal || ""}` : `میز شطرنج ${hostNameVal || ""}`))
        : h.game === GAME_MODE_MORRIS
        ? (h.title || (h.isAiHost ? `میز AI دوز مهره‌برداری ${hostNameVal || ""}` : `میز دوز مهره‌برداری ${hostNameVal || ""}`))
        : h.game === GAME_MODE_MSDUEL
        ? (h.title || (h.isAiHost ? `میز AI مین‌روب رقابتی ${hostNameVal || ""}` : `میز مین‌روب رقابتی ${hostNameVal || ""}`))
        : h.game === GAME_MODE_HOKM3
        ? (h.title || (h.isAiHost ? `میز AI حکم سه نفره ${hostNameVal || ""}` : `میز حکم سه نفره ${hostNameVal || ""}`))
        : `هاست ${hostNameVal || ""}`,
    game: h.game,
    hostName: hostNameVal,
    count: h.players.length,
    maxPlayers: h.maxPlayers,
    humanSlots,
    botCount,
    botSeats,
    isAiHost: Boolean(h.isAiHost || botCount > 0),
    matchActive: Boolean(h.match && h.match.phase !== "ended"),
    status: h.players.length >= humanSlots ? "پر" : "در انتظار",
    botNames: h.botNames || [],
    observers: observers.map((o) => ({
      name: o.name,
      isAdmin: isAdminUser(o.name),
    })),
    hostOwner: h.owner || h.creator || h.hostName || "",
    targetScore: h.match?.targetScore ?? h.targetScore ?? 7,
    turnSec: h.match?.turnSec ?? h.turnSec ?? 30,
    specials: h.match?.specials || h.specials || null,
    quizConfig: h.game === "quiz" ? (h.quizConfig || h.match?.config || null) : null,
    backgammonConfig:
      h.game === GAME_MODE_BACKGAMMON ? (h.backgammonConfig || h.match?.config || null) : null,
    tttConfig: h.game === GAME_MODE_TTT ? (h.tttConfig || h.match?.config || null) : null,
    msMode: isMsFamilyGame(h.game) ? (h.msMode || fixedMsModeForGame(h.game) || "") : null,
    minesweeperConfig:
      isMsFamilyGame(h.game) ? (h.minesweeperConfig || h.match?.config || null) : null,
    chessConfig: h.game === GAME_MODE_CHESS ? (h.chessConfig || h.match?.config || null) : null,
    morrisConfig: h.game === GAME_MODE_MORRIS ? (h.morrisConfig || h.match?.config || null) : null,
    msduelConfig: h.game === GAME_MODE_MSDUEL ? (h.msduelConfig || h.match?.config || null) : null,
    hokm3Config: h.game === GAME_MODE_HOKM3 ? (h.hokm3Config || h.match?.config || null) : null,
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
    const profile = buildUserProfile(
      acc || { level: info.level, xp: 0, onlinePoints: 0, ladderPoints: 1000 },
      roomGameMode(room)
    );
    list.push({
      name: info.name,
      uid: acc?.uid ?? null,
      level: profile.level,
      xp: profile.xp,
      nextLevelXp: profile.nextLevelXp,
      xpPct: profile.xpPct,
      onlinePoints: profile.onlinePoints,
      ladderPoints: profile.ladderPoints,
      ladderPointsHokm2: profile.ladderPointsHokm2,
      ladderPointsQuiz: profile.ladderPointsQuiz,
      ladderPointsBackgammon: profile.ladderPointsBackgammon,
      ladderPointsTtt: profile.ladderPointsTtt,
      ladderPointsChess: profile.ladderPointsChess,
      ladderPointsMinesweeper: profile.ladderPointsMinesweeper,
      ladderPointsMinesweeper4: profile.ladderPointsMinesweeper4,
      ladderPointsMinesweeperTeam2v2: profile.ladderPointsMinesweeperTeam2v2,
      ladderPointsMorris: profile.ladderPointsMorris,
      ladderPointsMsDuel: profile.ladderPointsMsDuel,
      ladderPointsHokm3: profile.ladderPointsHokm3,
      ladders: profile.ladderByGame,
      gameLevels: profile.gameLevels,
      levelsByGame: profile.levelsByGame,
      ready: info.ready,
      isAdmin: isAdminUser(info.name),
      hostCode: info.hostCode || null,
      connected: clientWs.readyState === WebSocket.OPEN,
    });
  }
  return list;
}

function countActiveHosts() {
  let n = 0;
  for (const room of rooms.values()) n += getAllHostsInRoom(room).length;
  return n;
}

function getLobbyRoomsSummary(gameFilter) {
  const filter = gameFilter ? normalizeGameMode(gameFilter) : null;
  const list = [];
  for (const room of rooms.values()) {
    const mode = roomGameMode(room);
    if (filter && mode !== filter) continue;
    list.push({
      id: room.id,
      name: room.name,
      continent: room.continent,
      subregion: room.subregion,
      country: room.country,
      gameMode: mode,
      msMode: isMsFamilyGame(mode) ? fixedMsModeForGame(mode) : "",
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

function buildLobbyRoomsPayloads() {
  const all = getLobbyRoomsSummary();
  const hokm = all.filter((r) => r.gameMode === GAME_MODE_HOKM);
  const hokm2 = all.filter((r) => r.gameMode === GAME_MODE_HOKM2);
  const quiz = all.filter((r) => r.gameMode === GAME_MODE_QUIZ);
  const backgammon = all.filter((r) => r.gameMode === GAME_MODE_BACKGAMMON);
  const ttt = all.filter((r) => r.gameMode === GAME_MODE_TTT);
  const minesweeper = all.filter((r) => r.gameMode === GAME_MODE_MINESWEEPER);
  const minesweeper4 = all.filter((r) => r.gameMode === GAME_MODE_MINESWEEPER4);
  const minesweeperTeam = all.filter((r) => r.gameMode === GAME_MODE_MINESWEEPER_TEAM);
  const chess = all.filter((r) => r.gameMode === GAME_MODE_CHESS);
  const morris = all.filter((r) => r.gameMode === GAME_MODE_MORRIS);
  const msduel = all.filter((r) => r.gameMode === GAME_MODE_MSDUEL);
  const hokm3 = all.filter((r) => r.gameMode === GAME_MODE_HOKM3);
  return {
    counts: { all: all.length, hokm: hokm.length, hokm2: hokm2.length, hokm3: hokm3.length, quiz: quiz.length, backgammon: backgammon.length, ttt: ttt.length, minesweeper: minesweeper.length, minesweeper4: minesweeper4.length, minesweeper_team: minesweeperTeam.length, chess: chess.length, morris: morris.length, msduel: msduel.length },
    all: JSON.stringify({ type: "LOBBY_ROOMS", rooms: all }),
    hokm: JSON.stringify({ type: "LOBBY_ROOMS", rooms: hokm }),
    hokm2: JSON.stringify({ type: "LOBBY_ROOMS", rooms: hokm2 }),
    quiz: JSON.stringify({ type: "LOBBY_ROOMS", rooms: quiz }),
    backgammon: JSON.stringify({ type: "LOBBY_ROOMS", rooms: backgammon }),
    ttt: JSON.stringify({ type: "LOBBY_ROOMS", rooms: ttt }),
    minesweeper: JSON.stringify({ type: "LOBBY_ROOMS", rooms: minesweeper }),
    minesweeper4: JSON.stringify({ type: "LOBBY_ROOMS", rooms: minesweeper4 }),
    minesweeper_team: JSON.stringify({ type: "LOBBY_ROOMS", rooms: minesweeperTeam }),
    chess: JSON.stringify({ type: "LOBBY_ROOMS", rooms: chess }),
    morris: JSON.stringify({ type: "LOBBY_ROOMS", rooms: morris }),
    msduel: JSON.stringify({ type: "LOBBY_ROOMS", rooms: msduel }),
    hokm3: JSON.stringify({ type: "LOBBY_ROOMS", rooms: hokm3 }),
  };
}

// Each socket subscribes to one game's lobby list (ws.meta.lobbyGame); sockets
// that never subscribed still receive the full list.
function sendLobbyRoomsTo(ws, payloads) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  const game = ws.meta && ws.meta.lobbyGame;
  if (game === GAME_MODE_HOKM2) ws.send(payloads.hokm2);
  else if (game === GAME_MODE_QUIZ) ws.send(payloads.quiz);
  else if (game === GAME_MODE_BACKGAMMON) ws.send(payloads.backgammon);
  else if (game === GAME_MODE_TTT) ws.send(payloads.ttt);
  else if (game === GAME_MODE_MINESWEEPER) ws.send(payloads.minesweeper);
  else if (game === GAME_MODE_MINESWEEPER4) ws.send(payloads.minesweeper4);
  else if (game === GAME_MODE_MINESWEEPER_TEAM) ws.send(payloads.minesweeper_team);
  else if (game === GAME_MODE_CHESS) ws.send(payloads.chess);
  else if (game === GAME_MODE_MORRIS) ws.send(payloads.morris);
  else if (game === GAME_MODE_MSDUEL) ws.send(payloads.msduel);
  else if (game === GAME_MODE_HOKM3) ws.send(payloads.hokm3);
  else if (game === GAME_MODE_HOKM) ws.send(payloads.hokm);
  else ws.send(payloads.all);
  return true;
}

const lobbyRoomsBroadcast = { timer: null };

function broadcastLobbyRoomsNow() {
  if (lobbyRoomsBroadcast.timer) {
    clearTimeout(lobbyRoomsBroadcast.timer);
    lobbyRoomsBroadcast.timer = null;
  }
  if (!wss) return;
  const t0 = perfDiag.nowNs();
  const payloads = buildLobbyRoomsPayloads();
  let clients = 0;
  for (const client of wss.clients) {
    if (sendLobbyRoomsTo(client, payloads)) clients++;
  }
  perfDiag.timing(
    "lobby_rooms_broadcast",
    t0,
    { rooms: payloads.counts.all, hokm: payloads.counts.hokm, hokm2: payloads.counts.hokm2, quiz: payloads.counts.quiz, backgammon: payloads.counts.backgammon, clients, bytes: payloads.all.length },
    3
  );
}

// Coalesces bursts of room/host changes into a single broadcast (40ms window)
// instead of re-serializing and fanning out the full room list per event.
function broadcastLobbyRooms() {
  if (!wss) return;
  if (lobbyRoomsBroadcast.timer) return;
  lobbyRoomsBroadcast.timer = setTimeout(() => {
    lobbyRoomsBroadcast.timer = null;
    broadcastLobbyRoomsNow();
  }, 40);
  if (lobbyRoomsBroadcast.timer && typeof lobbyRoomsBroadcast.timer.unref === "function") {
    lobbyRoomsBroadcast.timer.unref();
  }
}

function broadcastLobbyConfig() {
  if (!wss) return;
  const payload = JSON.stringify(lobbyConfigMessage());
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  }
}

// Serializes the room once and sends a compact JSON string per member. The
// activeHost object is serialized at most once per host code (was: full
// object re-serialization via send() for every member on every join/leave).
function broadcastRoomState(room) {
  if (!room) return 0;
  const t0 = perfDiag.nowNs();
  const members = serializeRoomMembers(room);
  const hosts = serializeRoomHosts(room);
  const base = {
    type: "ROOM_STATE",
    roomId: room.id,
    roomName: room.name,
    continent: room.continent,
    subregion: room.subregion,
    country: room.country,
    gameMode: roomGameMode(room),
    msMode: isMsFamilyGame(roomGameMode(room)) ? fixedMsModeForGame(roomGameMode(room)) : "",
    isAiRoom: Boolean(room.isAiRoom),
    locked: Boolean(room.passwordHash),
    maxPlayers: room.maxPlayers,
    minLevel: clampRoomLevel(room.minLevel, 1),
    members,
    hosts,
  };
  const hostCache = new Map();
  const rawCache = new Map();
  let maxBytes = 0;
  for (const [clientWs, info] of room.members.entries()) {
    if (!clientWs || clientWs.readyState !== WebSocket.OPEN) continue;
    const code = info.hostCode || "";
    let raw = rawCache.get(code);
    if (raw === undefined) {
      let activeHost = null;
      if (code) {
        if (hostCache.has(code)) {
          activeHost = hostCache.get(code);
        } else {
          const h = findHostInRoom(room, code);
          activeHost = h ? serializeHost(h) : null;
          hostCache.set(code, activeHost);
        }
      }
      raw = JSON.stringify({ ...base, activeHost });
      rawCache.set(code, raw);
    }
    if (raw.length > maxBytes) maxBytes = raw.length;
    clientWs.send(raw);
  }
  perfDiag.timing(
    "room_state_broadcast",
    t0,
    { roomId: room.id, gameMode: roomGameMode(room), members: room.members.size, hosts: hosts.length, bytes: maxBytes },
    4
  );
  return maxBytes;
}

function removeFromHost(room, ws) {
  const member = room.members.get(ws);
  if (!member || !member.hostCode) return;
  const host = findHostInRoom(room, member.hostCode);
  member.hostCode = null;
  if (!host) return;

  const wasPlayer = host.players.some((p) => p.ws === ws);
  const wasObserver = (host.observers || []).some((o) => o.ws === ws);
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
  if (matchActive) {
    // Keep pre-start observers bound by name while the match is live so they
    // can re-attach after a reload; nobody new is allowed to become an observer.
    for (const o of host.observers || []) {
      if (o.ws === ws) o.ws = null;
    }
  } else {
    host.observers = (host.observers || []).filter((o) => o.ws !== ws);
  }

  if (wasPlayer) {
    const hasConnectedHuman = host.players.some((p) => p && p.ws && p.ws.readyState === 1);
    const hasConnectedObserver = (host.observers || []).some((o) => o && o.ws && o.ws.readyState === 1);
    if (!hasConnectedHuman && (matchActive || !hasConnectedObserver)) {
      scheduleHostCleanup(room, host, matchActive ? HOST_CLEANUP_GRACE_MATCH_MS : HOST_CLEANUP_GRACE_PREMATCH_MS);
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
  if (!wasPlayer && (wasObserver || host.players.length === 0)) {
    const hasConnectedHuman = host.players.some((p) => p && p.ws && p.ws.readyState === 1);
    const hasConnectedObserver = (host.observers || []).some((o) => o && o.ws && o.ws.readyState === 1);
    if (!hasConnectedHuman && !hasConnectedObserver) {
      scheduleHostCleanup(room, host, matchActive ? HOST_CLEANUP_GRACE_MATCH_MS : HOST_CLEANUP_GRACE_PREMATCH_MS);
    }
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

// Everything needed to seat a socket in a room once access checks (kick/ban/
// level/password) have passed. Password verification is async (scrypt off the
// event loop), so the WS handler calls this after it resolves.
function finishEnterRoom(room, ws, name, adminFlag, profile, startedNs) {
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

  // Being inside a room makes that room's game mode the lobby subscription,
  // so the LOBBY_ROOMS broadcasts fired on entry/leave carry the right list.
  if (ws.meta) ws.meta.lobbyGame = roomGameMode(room);

  if (room.members.has(ws)) {
    const existingMember = room.members.get(ws);
    existingMember.name = name;
    existingMember.isAdmin = adminFlag;
    existingMember.level = profile.level;
    existingMember.xp = profile.xp;
    existingMember.xpPct = profile.xpPct;
    existingMember.onlinePoints = profile.onlinePoints;
    existingMember.ladderPoints = profile.ladderPoints;
    existingMember.ladderPointsHokm2 = profile.ladderPointsHokm2;
    existingMember.ladderPointsQuiz = profile.ladderPointsQuiz;
    existingMember.ladderPointsBackgammon = profile.ladderPointsBackgammon;
    existingMember.ladderPointsTtt = profile.ladderPointsTtt;
    existingMember.ladderPointsMinesweeper = profile.ladderPointsMinesweeper;
    existingMember.ladderPointsMinesweeper4 = profile.ladderPointsMinesweeper4;
    existingMember.ladderPointsMinesweeperTeam2v2 = profile.ladderPointsMinesweeperTeam2v2;
    existingMember.ladderPointsMorris = profile.ladderPointsMorris;
    existingMember.ladderPointsMsDuel = profile.ladderPointsMsDuel;
    existingMember.ladderPointsHokm3 = profile.ladderPointsHokm3;
    existingMember.ladders = profile.ladderByGame;
    existingMember.gameLevels = profile.gameLevels;
    existingMember.levelsByGame = profile.levelsByGame;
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
    ladderPointsHokm2: profile.ladderPointsHokm2,
    ladderPointsQuiz: profile.ladderPointsQuiz,
    ladderPointsBackgammon: profile.ladderPointsBackgammon,
    ladderPointsTtt: profile.ladderPointsTtt,
    ladderPointsMinesweeper: profile.ladderPointsMinesweeper,
    ladders: profile.ladderByGame,
    gameLevels: profile.gameLevels,
    levelsByGame: profile.levelsByGame,
    ready: false,
    isAdmin: adminFlag,
    hostCode: null,
    joinedAt: Date.now(),
  });
  ws.meta.roomId = room.id;

  broadcastRoomState(room);
  broadcastLobbyRooms();
  perfDiag.timing("enter_room", startedNs, {
    roomId: room.id,
    gameMode: roomGameMode(room),
    members: room.members.size,
    user: name,
    handlerMs: perfDiag.elapsedMs(startedNs),
  });
}

wss.on("connection", (ws, req) => {
  let authedUsername = "";
  let invalidSessionToken = false;
  try {
    const reqUrl = new URL(req?.url || "/", "http://localhost");
    const token = String(reqUrl.searchParams.get("token") || "").trim();
    const sess = token ? sessions.get(token) : null;
    if (sess && sess.username) {
      authedUsername = sess.username;
    } else if (token) {
      invalidSessionToken = true;
    }
  } catch {}

  ws.meta = {
    roomId: null,
    username: authedUsername || "بازیکن",
    isAuthed: Boolean(authedUsername),
    isAdmin: authedUsername ? isAdminUser(authedUsername) : false,
    lobbyGame: null,
    level: 1,
    xp: 0,
    xpPct: 0,
    onlinePoints: 0,
    ladderPoints: 1000,
  };
  if (invalidSessionToken) {
    try { ws.close(4001, "Session replaced"); } catch {}
    return;
  }
  send(ws, lobbyConfigMessage());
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
    if (!msg || typeof msg !== "object") return;

    // Heartbeat is isolated from AUTH/ban/name/room logic so PONG RTT reflects
    // event-loop responsiveness rather than unrelated handler work.
    if (msg.type === "PING") {
      return send(ws, { type: "PONG", t: msg.t || Date.now(), srv: Date.now() });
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

    ws.meta.username = name;
    ws.meta.isAdmin = adminFlag;
    touchOnlineUser(name);
    markActive("ws:" + String(msg.type || ""), { roomId: ws.meta.roomId || "", detail: name });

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
      const t0 = perfDiag.nowNs();
      // Socket subscribes to one game's lobby list; pushes (broadcastLobbyRooms)
      // are filtered per subscription so 2P/4P rooms never mix in a client.
      if (msg.game !== undefined && msg.game !== null && msg.game !== "") {
        ws.meta.lobbyGame = normalizeGameMode(msg.game);
      }
      const gameFilter = ws.meta.lobbyGame || null;
      const tCfg = perfDiag.nowNs();
      send(ws, lobbyConfigMessage());
      const cfgMs = perfDiag.elapsedMs(tCfg);
      const tRooms = perfDiag.nowNs();
      const roomsList = getLobbyRoomsSummary(gameFilter);
      const rawRooms = JSON.stringify({ type: "LOBBY_ROOMS", rooms: roomsList });
      sendRaw(ws, rawRooms);
      perfDiag.timing("list_rooms", t0, {
        game: gameFilter || "all",
        rooms: roomsList.length,
        bytes: rawRooms.length,
        cfgMs,
        roomsMs: perfDiag.elapsedMs(tRooms),
        handlerMs: perfDiag.elapsedMs(t0),
        roomId: ws.meta.roomId || "",
      });
      return;
    }

    if (msg.type === "SET_ROOM_CAPACITY" || msg.type === "SET_ROOM_LEVEL") {
      return send(ws, {
        type: "ERROR",
        message: "تغییر لول و ظرفیت روم فقط از پنل ادمین امکان‌پذیر است.",
      });
    }

    if (msg.type === "ENTER_ROOM" || msg.type === "JOIN_ROOM") {
      const t0 = perfDiag.nowNs();
      const targetId = String(msg.roomId || msg.roomCode || "").trim();
      const room = rooms.get(targetId);
      if (!room) {
        return send(ws, { type: "ERROR", message: "روم پیدا نشد." });
      }
      // Room isolation: when the client states which game it is browsing, the
      // room's gameMode must match (2P rooms reject 4P entry and vice versa).
      if (msg.game !== undefined && msg.game !== null && msg.game !== "") {
        const wantMode = normalizeGameMode(msg.game);
        if (wantMode !== roomGameMode(room)) {
          return send(ws, {
            type: "ERROR",
            code: "ROOM_GAME_MISMATCH",
            message:
              roomGameMode(room) === GAME_MODE_QUIZ
                ? "این روم مخصوص «ادوین کوییز» است؛ از بخش «ادوین کوییز» وارد شو."
                : roomGameMode(room) === GAME_MODE_BACKGAMMON
                ? "این روم مخصوص «تخته نرد» است؛ از بخش «تخته نرد» وارد شو."
                : roomGameMode(room) === GAME_MODE_TTT
                ? "این روم مخصوص «دوز» است؛ از بخش «دوز» وارد شو."
                : roomGameMode(room) === GAME_MODE_MINESWEEPER
                ? "این روم مخصوص «مین‌روب» است؛ از بخش «مین‌روب» وارد شو."
                : roomGameMode(room) === GAME_MODE_MINESWEEPER4
                ? "این روم مخصوص «مین‌روب ۴ نفره» است؛ از بخش «مین‌روب ۴ نفره» وارد شو."
                : roomGameMode(room) === GAME_MODE_MINESWEEPER_TEAM
                ? "این روم مخصوص «مین‌روب تیمی ۲×۲» است؛ از بخش «مین‌روب تیمی» وارد شو."
                : roomGameMode(room) === GAME_MODE_CHESS
                ? "این روم مخصوص «شطرنج» است؛ از بخش «شطرنج» وارد شو."
                : roomGameMode(room) === GAME_MODE_MORRIS
                ? "این روم مخصوص «دوز مهره‌برداری» است؛ از بخش «دوز مهره‌برداری» وارد شو."
                : roomGameMode(room) === GAME_MODE_MSDUEL
                ? "این روم مخصوص «مین‌روب رقابتی» است؛ از بخش «مین‌روب رقابتی» وارد شو."
                : roomGameMode(room) === GAME_MODE_HOKM3
                ? "این روم مخصوص «حکم سه نفره» است؛ از بخش «حکم سه نفره» وارد شو."
                : roomGameMode(room) === GAME_MODE_HOKM2
                ? "این روم مخصوص «حکم دو نفره» است؛ از بخش «حکم دو نفره» وارد شو."
                : "این روم مخصوص «حکم چهار نفره» است؛ از بخش «حکم» وارد شو.",
          });
        }
      }
      const roomStore = loadUsersStore();
      const roomAcc = roomStore.users?.[normalizeUserKey(name)] || null;
      const profile = buildUserProfile(
        roomAcc || {
          level: ws.meta.level ?? 1,
          xp: ws.meta.xp ?? 0,
          onlinePoints: ws.meta.onlinePoints ?? 0,
          ladderPoints: ws.meta.ladderPoints ?? 1000,
        },
        roomGameMode(room)
      );

      // Access pre-checks (before prompting for / verifying the room password).
      const preKick = !adminFlag ? getActiveRoomKick(room.id, name) : null;
      if (preKick) {
        const rem = formatRemainingFa(preKick.expiresAt);
        return send(ws, { type: "ERROR", message: `${preKick.reason || "شما از این روم اخراج شده‌اید."}${rem}` });
      }
      const preAllBan = !adminFlag ? getActiveAllRoomsBan(name || ws.meta?.username || "") : null;
      if (preAllBan) {
        const rem = formatRemainingFa(preAllBan.expiresAt);
        return send(ws, {
          type: "ERROR",
          message: `${preAllBan.reason || "ورود به همه روم‌ها برای شما مسدود شده است."}${rem}`,
        });
      }
      const preLvl = clampRoomLevel(room.minLevel, 1);
      if (!adminFlag && profile.level < preLvl) {
        return send(ws, { type: "ERROR", message: `ورود به این روم نیازمند لول ${preLvl} یا بالاتر است.` });
      }

      if (!adminFlag && room.passwordHash && !room.members.has(ws)) {
        const pwd = String(msg.password || "");
        const storedHash = room.passwordHash;
        verifyRoomPasswordAsync(pwd, storedHash)
          .then((ok) => {
            if (!ws || ws.readyState !== WebSocket.OPEN) return;
            if (!rooms.has(room.id) || rooms.get(room.id) !== room) return;
            if (room.members.has(ws)) return;
            if (!ok) {
              send(ws, {
                type: "ROOM_PASSWORD_REQUIRED",
                roomId: room.id,
                message: pwd ? "رمز عبور روم اشتباه است." : "این روم دارای رمز عبور است.",
              });
              return;
            }
            finishEnterRoom(room, ws, name, adminFlag, profile, t0);
          })
          .catch(() => {});
        return;
      }

      finishEnterRoom(room, ws, name, adminFlag, profile, t0);
      return;
    }

    if (msg.type === "LEAVE_ROOM") {
      const leavingRoom = ws.meta.roomId ? rooms.get(ws.meta.roomId) : null;
      const leavingMode = leavingRoom ? roomGameMode(leavingRoom) : null;
      const requestedMode =
        msg.game !== undefined && msg.game !== null && msg.game !== "" ? normalizeGameMode(msg.game) : null;
      const nextLobbyGame = leavingMode || requestedMode || ws.meta.lobbyGame || GAME_MODE_HOKM;
      if (ws.meta) ws.meta.lobbyGame = nextLobbyGame;
      const leftRoomId = leavingRoom ? leavingRoom.id : "";
      removeFromCurrentRoom(ws);
      send(ws, { type: "LEFT_ROOM", roomId: leftRoomId, gameMode: nextLobbyGame });
      return;
    }

    const roomId = ws.meta.roomId;
    if (!roomId || !rooms.has(roomId)) return;
    const activeKick = !adminFlag ? getActiveRoomKick(roomId, name) : null;
    if (activeKick) {
      const kickRoom = rooms.get(roomId);
      const kickMode = kickRoom ? roomGameMode(kickRoom) : (ws.meta.lobbyGame || GAME_MODE_HOKM);
      if (ws.meta) ws.meta.lobbyGame = kickMode;
      removeFromCurrentRoom(ws);
      send(ws, {
        type: "KICKED_FROM_ROOM",
        roomId,
        gameMode: kickMode,
        expiresAt: Number(activeKick.expiresAt || 0),
        reason: activeKick.reason || "شما از این روم اخراج شده‌اید.",
      });
      send(ws, { type: "LEFT_ROOM", roomId, gameMode: kickMode, forced: true });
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
      const tCreate = perfDiag.nowNs();
      const roomMode = roomGameMode(room);
      // Room isolation: the room itself decides the game; a 4P room never hosts
      // a 2P table (and a 2P room never hosts a 4P/AI table).
      if (msg.game !== undefined && msg.game !== null && String(msg.game).trim() !== "") {
        const wantGame = normalizeGameMode(msg.game || msg.gameType);
        if (wantGame !== roomMode) {
          return send(ws, {
            type: "ERROR",
            code: "ROOM_GAME_MISMATCH",
            message:
              roomMode === GAME_MODE_QUIZ
                ? "این روم مخصوص «ادوین کوییز» است؛ میز کوییز اینجا ساخته می‌شود."
                : roomMode === GAME_MODE_BACKGAMMON
                ? "این روم مخصوص «تخته نرد» است؛ میز تخته نرد اینجا ساخته می‌شود."
                : roomMode === GAME_MODE_TTT
                ? "این روم مخصوص «دوز» است؛ میز دوز اینجا ساخته می‌شود."
                : roomMode === GAME_MODE_MINESWEEPER
                ? "این روم مخصوص «مین‌روب» است؛ میز مین‌روب اینجا ساخته می‌شود."
                : roomMode === GAME_MODE_MINESWEEPER4
                ? "این روم مخصوص «مین‌روب ۴ نفره» است؛ میز مین‌روب ۴ نفره اینجا ساخته می‌شود."
                : roomMode === GAME_MODE_MINESWEEPER_TEAM
                ? "این روم مخصوص «مین‌روب تیمی ۲×۲» است؛ میز مین‌روب تیمی اینجا ساخته می‌شود."
                : roomMode === GAME_MODE_CHESS
                ? "این روم مخصوص «شطرنج» است؛ میز شطرنج اینجا ساخته می‌شود."
                : roomMode === GAME_MODE_MORRIS
                ? "این روم مخصوص «دوز مهره‌برداری» است؛ میز دوز مهره‌برداری اینجا ساخته می‌شود."
                : roomMode === GAME_MODE_MSDUEL
                ? "این روم مخصوص «مین‌روب رقابتی» است؛ میز مین‌روب رقابتی اینجا ساخته می‌شود."
                : roomMode === GAME_MODE_HOKM3
                ? "این روم مخصوص «حکم سه نفره» است؛ میز حکم سه نفره اینجا ساخته می‌شود."
                : roomMode === GAME_MODE_HOKM2
                ? "این روم مخصوص «حکم دو نفره» است؛ میز دو نفره اینجا ساخته می‌شود."
                : "در این روم فقط میز حکم چهار نفره ساخته می‌شود؛ برای حکم دو نفره از بخش «حکم دو نفره» وارد شو.",
          });
        }
      }
      const roomAiMode = isRoomAiMode(room);
      removeFromHost(room, ws);
      let code = makeCode();
      while (findHostInRoom(room, code)) code = makeCode();

      const requestedGame = roomMode;
      if (requestedGame === GAME_MODE_QUIZ) {
        const qCfg = quizEngine.normalizeQuizConfig(msg, {});
        const defaultQuizTitle = roomAiMode ? `میز AI ادوین کوییز ${name}` : `میز ادوین کوییز ${name}`;
        const qTitle = String(msg.title || msg.roomName || defaultQuizTitle).trim().slice(0, 28) || defaultQuizTitle;
        const host = {
          code,
          title: qTitle,
          game: GAME_MODE_QUIZ,
          hostName: name,
          owner: name,
          creator: name,
          maxPlayers: qCfg.playerCount,
          humanSlots: qCfg.playerCount,
          botCount: 0,
          botSeats: [],
          isAiHost: roomAiMode,
          botNames: [],
          quizConfig: qCfg,
          players: [],
          observers: [],
          kicked: new Set(),
          match: null,
        };
        if (roomAiMode) reserveAiHostBots(room, host, msg.botCount);
        getHostStore(room, host.isAiHost).set(code, host);
        cancelHostCleanup(room, code);
        member.hostCode = code;
        member.ready = false;
        send(ws, {
          type: "HOST_CREATED",
          roomId: room.id,
          hostCode: code,
          host: serializeHost(host),
        });
        broadcastRoomState(room);
        broadcastLobbyRooms();
        perfDiag.timing("create_host", tCreate, {
          roomId: room.id,
          hostCode: code,
          game: requestedGame,
          botCount: host.botCount,
          handlerMs: perfDiag.elapsedMs(tCreate),
        });
        return;
      }
      if (requestedGame === GAME_MODE_BACKGAMMON) {
        const bgCfg = backgammonEngine.normalizeBackgammonConfig(msg, {});
        const defaultBgTitle = roomAiMode ? `میز AI تخته نرد ${name}` : `میز تخته نرد ${name}`;
        const bgTitle = String(msg.title || msg.roomName || defaultBgTitle).trim().slice(0, 28) || defaultBgTitle;
        const host = {
          code,
          title: bgTitle,
          game: GAME_MODE_BACKGAMMON,
          hostName: name,
          owner: name,
          creator: name,
          maxPlayers: 2,
          humanSlots: 2,
          botCount: 0,
          botSeats: [],
          isAiHost: roomAiMode,
          botNames: [],
          backgammonConfig: bgCfg,
          players: [],
          observers: [],
          kicked: new Set(),
          match: null,
        };
        if (roomAiMode) reserveAiHostBots(room, host, msg.botCount);
        getHostStore(room, host.isAiHost).set(code, host);
        cancelHostCleanup(room, code);
        member.hostCode = code;
        member.ready = false;
        send(ws, {
          type: "HOST_CREATED",
          roomId: room.id,
          hostCode: code,
          host: serializeHost(host),
        });
        broadcastRoomState(room);
        broadcastLobbyRooms();
        perfDiag.timing("create_host", tCreate, {
          roomId: room.id,
          hostCode: code,
          game: requestedGame,
          botCount: host.botCount,
          handlerMs: perfDiag.elapsedMs(tCreate),
        });
        return;
      }
      if (requestedGame === GAME_MODE_TTT) {
        const tttCfg = tttEngine
          ? tttEngine.normalizeTttConfig(msg, {})
          : { turnSec: 30, botDifficulty: "medium" };
        const defaultTttTitle = roomAiMode ? `میز AI دوز ${name}` : `میز دوز ${name}`;
        const tttTitle =
          String(msg.title || msg.roomName || defaultTttTitle).trim().slice(0, 28) || defaultTttTitle;
        const tttHost = {
          code,
          title: tttTitle,
          game: GAME_MODE_TTT,
          hostName: name,
          owner: name,
          creator: name,
          maxPlayers: 2,
          humanSlots: 2,
          botCount: 0,
          botSeats: [],
          isAiHost: roomAiMode,
          botNames: [],
          tttConfig: tttCfg,
          players: [],
          observers: [],
          kicked: new Set(),
          match: null,
        };
        if (roomAiMode) reserveAiHostBots(room, tttHost, msg.botCount);
        getHostStore(room, tttHost.isAiHost).set(code, tttHost);
        cancelHostCleanup(room, code);
        member.hostCode = code;
        member.ready = false;
        send(ws, {
          type: "HOST_CREATED",
          roomId: room.id,
          hostCode: code,
          host: serializeHost(tttHost),
        });
        broadcastRoomState(room);
        broadcastLobbyRooms();
        perfDiag.timing("create_host", tCreate, {
          roomId: room.id,
          hostCode: code,
          game: requestedGame,
          botCount: tttHost.botCount,
          handlerMs: perfDiag.elapsedMs(tCreate),
        });
        return;
      }
      if (requestedGame === GAME_MODE_CHESS) {
        const chessCfg = chessEngine
          ? chessEngine.normalizeChessConfig(msg, {})
          : { turnSec: 60, botDifficulty: "medium" };
        const defaultChessTitle = roomAiMode ? `میز AI شطرنج ${name}` : `میز شطرنج ${name}`;
        const chessTitle =
          String(msg.title || msg.roomName || defaultChessTitle).trim().slice(0, 28) || defaultChessTitle;
        const chessHost = {
          code,
          title: chessTitle,
          game: GAME_MODE_CHESS,
          hostName: name,
          owner: name,
          creator: name,
          maxPlayers: 2,
          humanSlots: 2,
          botCount: 0,
          botSeats: [],
          isAiHost: roomAiMode,
          botNames: [],
          chessConfig: chessCfg,
          players: [],
          observers: [],
          kicked: new Set(),
          match: null,
        };
        if (roomAiMode) reserveAiHostBots(room, chessHost, msg.botCount);
        getHostStore(room, chessHost.isAiHost).set(code, chessHost);
        cancelHostCleanup(room, code);
        member.hostCode = code;
        member.ready = false;
        send(ws, {
          type: "HOST_CREATED",
          roomId: room.id,
          hostCode: code,
          host: serializeHost(chessHost),
        });
        broadcastRoomState(room);
        broadcastLobbyRooms();
        perfDiag.timing("create_host", tCreate, {
          roomId: room.id,
          hostCode: code,
          game: requestedGame,
          botCount: chessHost.botCount,
          handlerMs: perfDiag.elapsedMs(tCreate),
        });
        return;
      }
      if (requestedGame === GAME_MODE_MORRIS) {
        const morrisCfg = morrisEngine
          ? morrisEngine.normalizeMorrisConfig(msg, {})
          : { pieces: 3, phase2: "move", turnSec: 20, timeout: "pass", botDifficulty: "medium" };
        const defaultMorrisTitle = roomAiMode ? `میز AI دوز مهره‌برداری ${name}` : `میز دوز مهره‌برداری ${name}`;
        const morrisTitle =
          String(msg.title || msg.roomName || defaultMorrisTitle).trim().slice(0, 28) || defaultMorrisTitle;
        const morrisHost = {
          code,
          title: morrisTitle,
          game: GAME_MODE_MORRIS,
          hostName: name,
          owner: name,
          creator: name,
          maxPlayers: 2,
          humanSlots: 2,
          botCount: 0,
          botSeats: [],
          isAiHost: roomAiMode,
          botNames: [],
          morrisConfig: morrisCfg,
          players: [],
          observers: [],
          kicked: new Set(),
          match: null,
        };
        if (roomAiMode) reserveAiHostBots(room, morrisHost, msg.botCount);
        getHostStore(room, morrisHost.isAiHost).set(code, morrisHost);
        cancelHostCleanup(room, code);
        member.hostCode = code;
        member.ready = false;
        send(ws, {
          type: "HOST_CREATED",
          roomId: room.id,
          hostCode: code,
          host: serializeHost(morrisHost),
        });
        broadcastRoomState(room);
        broadcastLobbyRooms();
        perfDiag.timing("create_host", tCreate, {
          roomId: room.id,
          hostCode: code,
          game: requestedGame,
          botCount: morrisHost.botCount,
          handlerMs: perfDiag.elapsedMs(tCreate),
        });
        return;
      }
      if (requestedGame === GAME_MODE_HOKM3) {
        const hokm3Cfg = hokm3Engine
          ? hokm3Engine.normalizeHokm3Config(msg, {})
          : { turnSec: 20, timeout: "auto", matchTarget: 2, botDifficulty: "medium", tieBreaker: "fewest_total" };
        const defaultHokm3Title = roomAiMode ? `میز AI حکم سه نفره ${name}` : `میز حکم سه نفره ${name}`;
        const hokm3Title =
          String(msg.title || msg.roomName || defaultHokm3Title).trim().slice(0, 28) || defaultHokm3Title;
        const hokm3Host = {
          code,
          title: hokm3Title,
          game: GAME_MODE_HOKM3,
          hostName: name,
          owner: name,
          creator: name,
          maxPlayers: 3,
          humanSlots: 3,
          botCount: 0,
          botSeats: [],
          isAiHost: roomAiMode,
          botNames: [],
          hokm3Config: hokm3Cfg,
          players: [],
          observers: [],
          kicked: new Set(),
          match: null,
        };
        if (roomAiMode) reserveAiHostBots(room, hokm3Host, msg.botCount);
        getHostStore(room, hokm3Host.isAiHost).set(code, hokm3Host);
        cancelHostCleanup(room, code);
        member.hostCode = code;
        member.ready = false;
        send(ws, {
          type: "HOST_CREATED",
          roomId: room.id,
          hostCode: code,
          host: serializeHost(hokm3Host),
        });
        broadcastRoomState(room);
        broadcastLobbyRooms();
        perfDiag.timing("create_host", tCreate, {
          roomId: room.id,
          hostCode: code,
          game: requestedGame,
          botCount: hokm3Host.botCount,
          handlerMs: perfDiag.elapsedMs(tCreate),
        });
        return;
      }
      if (requestedGame === GAME_MODE_MSDUEL) {
        const msduelCfg = msduelEngine
          ? msduelEngine.normalizeMsDuelConfig(msg, {})
          : { difficulty: "medium", lives: 3, turnSec: 20, timeout: "pass", botDifficulty: "medium" };
        const defaultMsDuelTitle = roomAiMode ? `میز AI مین‌روب رقابتی ${name}` : `میز مین‌روب رقابتی ${name}`;
        const msduelTitle =
          String(msg.title || msg.roomName || defaultMsDuelTitle).trim().slice(0, 28) || defaultMsDuelTitle;
        const msduelHost = {
          code,
          title: msduelTitle,
          game: GAME_MODE_MSDUEL,
          hostName: name,
          owner: name,
          creator: name,
          maxPlayers: 2,
          humanSlots: 2,
          botCount: 0,
          botSeats: [],
          isAiHost: roomAiMode,
          botNames: [],
          msduelConfig: msduelCfg,
          players: [],
          observers: [],
          kicked: new Set(),
          match: null,
        };
        if (roomAiMode) reserveAiHostBots(room, msduelHost, msg.botCount);
        getHostStore(room, msduelHost.isAiHost).set(code, msduelHost);
        cancelHostCleanup(room, code);
        member.hostCode = code;
        member.ready = false;
        send(ws, {
          type: "HOST_CREATED",
          roomId: room.id,
          hostCode: code,
          host: serializeHost(msduelHost),
        });
        broadcastRoomState(room);
        broadcastLobbyRooms();
        perfDiag.timing("create_host", tCreate, {
          roomId: room.id,
          hostCode: code,
          game: requestedGame,
          botCount: msduelHost.botCount,
          handlerMs: perfDiag.elapsedMs(tCreate),
        });
        return;
      }
      if (isMsFamilyGame(requestedGame)) {
        const msEng = msEngineForGame(requestedGame) || minesweeperEngine;
        // Simple Minesweeper is 2P-only; the two standalone 4P games have a fixed mode.
        const msMode = fixedMsModeForGame(requestedGame);
        const msSeats = msSeatsForGame(requestedGame);
        const msCfg = msEng
          ? msEng.normalizeMinesweeperConfig(msg, {})
          : { difficulty: "medium", durationSec: 180 };
        const msLabel =
          requestedGame === GAME_MODE_MINESWEEPER4
            ? "مین‌روب ۴ نفره"
            : requestedGame === GAME_MODE_MINESWEEPER_TEAM
            ? "مین‌روب تیمی"
            : "مین‌روب";
        const defaultMsTitle = roomAiMode ? `میز AI ${msLabel} ${name}` : `میز ${msLabel} ${name}`;
        const msTitle =
          String(msg.title || msg.roomName || defaultMsTitle).trim().slice(0, 28) || defaultMsTitle;
        const msHost = {
          code,
          title: msTitle,
          game: requestedGame,
          hostName: name,
          owner: name,
          creator: name,
          maxPlayers: msSeats,
          humanSlots: msSeats,
          botCount: 0,
          botSeats: [],
          isAiHost: roomAiMode,
          botNames: [],
          msMode,
          minesweeperConfig: msCfg,
          players: [],
          observers: [],
          kicked: new Set(),
          match: null,
        };
        if (roomAiMode) reserveAiHostBots(room, msHost, msg.botCount);
        getHostStore(room, msHost.isAiHost).set(code, msHost);
        cancelHostCleanup(room, code);
        member.hostCode = code;
        member.ready = false;
        send(ws, {
          type: "HOST_CREATED",
          roomId: room.id,
          hostCode: code,
          host: serializeHost(msHost),
        });
        broadcastRoomState(room);
        broadcastLobbyRooms();
        perfDiag.timing("create_host", tCreate, {
          roomId: room.id,
          hostCode: code,
          game: requestedGame,
          botCount: msHost.botCount,
          handlerMs: perfDiag.elapsedMs(tCreate),
        });
        return;
      }
      const isTwoPlayerHost = requestedGame === "hokm2";
      const rawBotCount = Math.floor(Number(msg.botCount));
      // Strict PvP/AI separation: bots only exist inside AI rooms. In AI rooms
      // the creator picks 1..(players - 1) bots (4P: 1..3, 2P: always 1); a
      // missing or zero value falls back to the maximum, same as other games.
      const botCount = roomAiMode
        ? (isTwoPlayerHost ? 1 : (Number.isFinite(rawBotCount) && rawBotCount > 0 ? Math.min(3, rawBotCount) : 3))
        : 0;
      const botSeats = roomAiMode
        ? (isTwoPlayerHost ? [1] : defaultBotSeatsForCount(botCount))
        : [];
      const maxPlayers = isTwoPlayerHost ? 2 : 4;
      const humanSlots = Math.max(1, maxPlayers - botCount);
      const defaultTitle = isTwoPlayerHost
        ? (botCount > 0 ? `میز AI حکم دو نفره ${name}` : `میز حکم دو نفره ${name}`)
        : (botCount > 0 ? `میز AI (${botCount} بات)` : `هاست ${name}`);
      const title =
        String(msg.title || msg.roomName || defaultTitle)
          .trim()
          .slice(0, 28) || defaultTitle;
      const botNames = botCount > 0 ? pickRandomBotNames(botCount, name) : [];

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
        isAiHost: botCount > 0,
        botNames,
        players: [],
        observers: [],
        kicked: new Set(),
        match: null,
      };
      getHostStore(room, host.isAiHost).set(code, host);
      cancelHostCleanup(room, code);
      member.hostCode = code;
      member.ready = false;

      send(ws, {
        type: "HOST_CREATED",
        roomId: room.id,
        hostCode: code,
        host: serializeHost(host),
      });

      broadcastRoomState(room);
      broadcastLobbyRooms();
      perfDiag.timing("create_host", tCreate, {
        roomId: room.id,
        hostCode: code,
        game: requestedGame,
        botCount,
        handlerMs: perfDiag.elapsedMs(tCreate),
      });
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

      if (host.match && host.match.phase !== "ended") {
        return send(ws, {
          type: "ERROR",
          code: LIVE_OBSERVER_BLOCKED_CODE,
          message: LIVE_OBSERVER_BLOCKED_MESSAGE,
        });
      }

      // No auto-seating: every joiner (including the host creator) enters the
      // host as a standing member first and chooses a seat via SET_SEAT.
      removeFromHost(room, ws);
      host.observers = Array.isArray(host.observers) ? host.observers : [];
      const dupObserver = host.observers.find(
        (o) => o.ws === ws || normalizeUserKey(o.name) === normalizeUserKey(name)
      );
      if (dupObserver) {
        dupObserver.ws = ws;
      } else {
        host.observers.push({ name, ws });
      }
      member.hostCode = code;
      member.ready = false;

      if (host.match) {
        send(ws, buildMatchPayloadFor(room, host, -1, "observer"));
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

      if (host.match && host.match.phase !== "ended") {
        return send(ws, {
          type: "ERROR",
          code: LIVE_OBSERVER_BLOCKED_CODE,
          message: LIVE_OBSERVER_BLOCKED_MESSAGE,
        });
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
      const maxSeats = maxSeatsForHost(host);
      let targetSeat = Math.max(0, Math.min(maxSeats - 1, Number(msg.seat)));
      if (host.game === GAME_MODE_BACKGAMMON && isRoomAiMode(room)) {
        const bgOwnerKey = normalizeUserKey(host.owner || host.creator || host.hostName || "");
        if (normalizeUserKey(name) !== bgOwnerKey || targetSeat !== 0) {
          return send(ws, {
            type: "ERROR",
            message: "در میز AI تخته نرد فقط سازندهٔ میز روی صندلی اول می‌نشیند و صندلی دیگر مخصوص بات است.",
          });
        }
      }
      if (host.game === GAME_MODE_QUIZ) {
        const qCap = Math.max(1, Number(host.quizConfig && host.quizConfig.playerCount) || Number(host.maxPlayers) || 4);
        targetSeat = Math.min(targetSeat, qCap - 1);
      }
      const targetKey = normalizeUserKey(name);
      const meBeforeSeat = host.players.find((p) => p.ws === ws || normalizeUserKey(p.name) === targetKey);
      if (!meBeforeSeat && host.match && host.match.phase !== "ended") {
        return send(ws, {
          type: "ERROR",
          code: LIVE_OBSERVER_BLOCKED_CODE,
          message: LIVE_OBSERVER_BLOCKED_MESSAGE,
        });
      }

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
        host.isAiHost = host.botCount > 0;
        host.humanSlots = Math.max(1, (Number(host.maxPlayers) || 4) - host.botCount);
      }

      if (!me) {
        me = { seat: targetSeat, name, ws, ready: false };
        host.players.push(me);
      } else {
        me.seat = targetSeat;
        me.ws = ws;
        me.ready = false;
      }
      member.hostCode = code;
      member.ready = false;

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
      if (host.game === GAME_MODE_BACKGAMMON) {
        return send(ws, { type: "ERROR", message: "در تخته نرد، بات هنگام شروع بازی به‌صورت خودکار صندلی خالی را پر می‌کند." });
      }
      if (isMsFamilyGame(host.game)) {
        return send(ws, { type: "ERROR", message: "در مین‌روب، بات‌ها هنگام شروع بازی به‌صورت خودکار صندلی‌های خالی را پر می‌کنند." });
      }
      if (host.game === GAME_MODE_CHESS) {
        return send(ws, { type: "ERROR", message: "در شطرنج، بات هنگام شروع بازی به‌صورت خودکار صندلی خالی را پر می‌کند." });
      }
      if (host.game === GAME_MODE_MORRIS) {
        return send(ws, { type: "ERROR", message: "در دوز مهره‌برداری، بات هنگام شروع بازی به‌صورت خودکار صندلی خالی را پر می‌کند." });
      }
      if (host.game === GAME_MODE_MSDUEL) {
        return send(ws, { type: "ERROR", message: "در مین‌روب رقابتی، بات هنگام شروع بازی به‌صورت خودکار صندلی خالی را پر می‌کند." });
      }
      if (host.game === GAME_MODE_HOKM3) {
        return send(ws, { type: "ERROR", message: "در حکم سه نفره، بات‌ها هنگام شروع بازی به‌صورت خودکار صندلی‌های خالی را پر می‌کنند." });
      }
      const isAiRoom = isRoomAiMode(room);
      const isHokm2 = isHokm2Host(host);
      if (!isAiRoom) {
        return send(ws, { type: "ERROR", message: "قرار دادن یا حذف بات فقط در اتاق‌های AI مجاز است." });
      }
      const isQuizHost = host.game === GAME_MODE_QUIZ;
      const maxSeats = isQuizHost
        ? Math.max(2, Math.min(8, Number(host.quizConfig && host.quizConfig.playerCount) || Number(host.maxPlayers) || 4))
        : Math.max(2, Math.min(isHokm2 ? 2 : 4, Number(host.maxPlayers) || (isHokm2 ? 2 : 4)));
      const maxBots = Math.max(1, maxSeats - 1);
      const targetSeat = Math.max(0, Math.min(maxSeats - 1, Number(msg.seat)));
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
        if (host.botSeats.length >= maxBots) {
          return send(ws, {
            type: "ERROR",
            code: "BOT_LIMIT_REACHED",
            message: `حداکثر ${maxBots} بات در بازی ${maxSeats} نفره مجاز است (${maxSeats} منهای یک)؛ حداقل یک صندلی باید برای بازیکن واقعی خالی بماند.`,
          });
        }
        host.botSeats.push(targetSeat);
        host.botSeats.sort((a, b) => a - b);
        if (host.botNames.length < host.botSeats.length) {
          const extra = pickRandomBotNames(host.botSeats.length - host.botNames.length, host.hostName);
          host.botNames = host.botNames.concat(extra);
        }
      }

      host.botCount = host.botSeats.length;
      host.isAiHost = host.botCount > 0;
      host.humanSlots = Math.max(1, (isQuizHost ? maxSeats : (Number(host.maxPlayers) || (isHokm2 ? 2 : 4))) - host.botCount);

      if (host.match) {
        refreshMatchSeatsForHost(host);
        broadcastMatchState(room, host);
      }
      broadcastRoomState(room);
      return;
    }

    if (msg.type === "SET_QUIZ_CONFIG") {
      const code = String(msg.hostCode || member.hostCode || "").trim();
      const host = findHostInRoom(room, code);
      if (!host) {
        return send(ws, { type: "ERROR", code: "QUIZ_HOST_NOT_FOUND", message: "هاست پیدا نشد." });
      }
      if (host.game !== GAME_MODE_QUIZ) {
        return send(ws, { type: "ERROR", message: "این میز ادوین کوییز نیست." });
      }
      if (!isHostCreator(host, ws, name)) {
        return send(ws, { type: "ERROR", message: "فقط سازندهٔ میز می‌تواند تنظیمات بازی را تغییر دهد." });
      }
      if (host.match && host.match.phase !== "ended") {
        return send(ws, { type: "ERROR", message: "تا پایان بازی فعلی نمی‌توانی تنظیمات میز را تغییر دهی." });
      }
      const prevBots = Array.isArray(host.botSeats) ? host.botSeats.length : 0;
      const cfg = quizEngine.normalizeQuizConfig(msg, host.quizConfig || {});
      quizEngine.applyHostConfig(room, host, cfg);
      if (isRoomAiMode(room)) {
        const aiSeats = Math.max(2, Number(host.maxPlayers) || cfg.playerCount || 4);
        reserveAiHostBots(room, host, Math.max(prevBots, aiSeats - 1));
      }
      broadcastRoomState(room);
      return;
    }

    if (msg.type === "SET_BACKGAMMON_CONFIG") {
      const code = String(msg.hostCode || member.hostCode || "").trim();
      const host = findHostInRoom(room, code);
      if (!host) {
        return send(ws, { type: "ERROR", code: "BG_HOST_NOT_FOUND", message: "هاست پیدا نشد." });
      }
      if (host.game !== GAME_MODE_BACKGAMMON) {
        return send(ws, { type: "ERROR", message: "این میز تخته نرد نیست." });
      }
      if (!isHostCreator(host, ws, name)) {
        return send(ws, { type: "ERROR", message: "فقط سازندهٔ میز می‌تواند تنظیمات بازی را تغییر دهد." });
      }
      if (host.match && host.match.phase !== "ended") {
        return send(ws, { type: "ERROR", message: "تا پایان بازی فعلی نمی‌توانی تنظیمات میز را تغییر دهی." });
      }
      const prevBots = Array.isArray(host.botSeats) ? host.botSeats.length : 0;
      const bgCfg = backgammonEngine.normalizeBackgammonConfig(msg, host.backgammonConfig || {});
      backgammonEngine.applyHostConfig(room, host, bgCfg);
      if (isRoomAiMode(room)) reserveAiHostBots(room, host, prevBots);
      broadcastRoomState(room);
      return;
    }

    if (msg.type === "SET_TTT_CONFIG") {
      const code = String(msg.hostCode || member.hostCode || "").trim();
      const host = findHostInRoom(room, code);
      if (!host) {
        return send(ws, { type: "ERROR", code: "TTT_HOST_NOT_FOUND", message: "هاست پیدا نشد." });
      }
      if (host.game !== GAME_MODE_TTT) {
        return send(ws, { type: "ERROR", message: "این میز دوز نیست." });
      }
      if (!isHostCreator(host, ws, name)) {
        return send(ws, { type: "ERROR", message: "فقط سازندهٔ میز می‌تواند تنظیمات بازی را تغییر دهد." });
      }
      if (host.match && host.match.phase !== "ended") {
        return send(ws, { type: "ERROR", message: "تا پایان بازی فعلی نمی‌توانی تنظیمات میز را تغییر دهی." });
      }
      const prevBots = Array.isArray(host.botSeats) ? host.botSeats.length : 0;
      const tttCfg = tttEngine.normalizeTttConfig(msg, host.tttConfig || {});
      tttEngine.applyHostConfig(room, host, tttCfg);
      if (isRoomAiMode(room)) reserveAiHostBots(room, host, prevBots);
      broadcastRoomState(room);
      return;
    }

    if (msg.type === "SET_MINESWEEPER_CONFIG") {
      const code = String(msg.hostCode || member.hostCode || "").trim();
      const host = findHostInRoom(room, code);
      if (!host) {
        return send(ws, { type: "ERROR", code: "MS_HOST_NOT_FOUND", message: "هاست پیدا نشد." });
      }
      if (!isMsFamilyGame(host.game)) {
        return send(ws, { type: "ERROR", message: "این میز مین‌روب نیست." });
      }
      if (!isHostCreator(host, ws, name)) {
        return send(ws, { type: "ERROR", message: "فقط سازندهٔ میز می‌تواند تنظیمات بازی را تغییر دهد." });
      }
      if (host.match && host.match.phase !== "ended") {
        return send(ws, { type: "ERROR", message: "تا پایان بازی فعلی نمی‌توانی تنظیمات میز را تغییر دهی." });
      }
      const prevBots = Array.isArray(host.botSeats) ? host.botSeats.length : 0;
      const msEngCfg = msEngineForGame(host.game) || minesweeperEngine;
      const msCfg = msEngCfg.normalizeMinesweeperConfig(msg, host.minesweeperConfig || {});
      msEngCfg.applyHostConfig(room, host, msCfg);
      if (isRoomAiMode(room)) reserveAiHostBots(room, host, prevBots);
      broadcastRoomState(room);
      return;
    }

    if (msg.type === "SET_CHESS_CONFIG") {
      const code = String(msg.hostCode || member.hostCode || "").trim();
      const host = findHostInRoom(room, code);
      if (!host) {
        return send(ws, { type: "ERROR", code: "CHESS_HOST_NOT_FOUND", message: "هاست پیدا نشد." });
      }
      if (host.game !== GAME_MODE_CHESS) {
        return send(ws, { type: "ERROR", message: "این میز شطرنج نیست." });
      }
      if (!isHostCreator(host, ws, name)) {
        return send(ws, { type: "ERROR", message: "فقط سازندهٔ میز می‌تواند تنظیمات بازی را تغییر دهد." });
      }
      if (host.match && host.match.phase !== "ended") {
        return send(ws, { type: "ERROR", message: "تا پایان بازی فعلی نمی‌توانی تنظیمات میز را تغییر دهی." });
      }
      const prevBots = Array.isArray(host.botSeats) ? host.botSeats.length : 0;
      const chessCfg = chessEngine.normalizeChessConfig(msg, host.chessConfig || {});
      chessEngine.applyHostConfig(room, host, chessCfg);
      if (isRoomAiMode(room)) reserveAiHostBots(room, host, prevBots);
      broadcastRoomState(room);
      return;
    }

    if (msg.type === "SET_MORRIS_CONFIG") {
      const code = String(msg.hostCode || member.hostCode || "").trim();
      const host = findHostInRoom(room, code);
      if (!host) {
        return send(ws, { type: "ERROR", code: "MORRIS_HOST_NOT_FOUND", message: "هاست پیدا نشد." });
      }
      if (host.game !== GAME_MODE_MORRIS) {
        return send(ws, { type: "ERROR", message: "این میز دوز مهره‌برداری نیست." });
      }
      if (!isHostCreator(host, ws, name)) {
        return send(ws, { type: "ERROR", message: "فقط سازندهٔ میز می‌تواند تنظیمات بازی را تغییر دهد." });
      }
      if (host.match && host.match.phase !== "ended") {
        return send(ws, { type: "ERROR", message: "تا پایان بازی فعلی نمی‌توانی تنظیمات میز را تغییر دهی." });
      }
      const prevBots = Array.isArray(host.botSeats) ? host.botSeats.length : 0;
      const morrisCfg = morrisEngine.normalizeMorrisConfig(msg, host.morrisConfig || {});
      morrisEngine.applyHostConfig(room, host, morrisCfg);
      if (isRoomAiMode(room)) reserveAiHostBots(room, host, prevBots);
      broadcastRoomState(room);
      return;
    }

    if (msg.type === "SET_MSDUEL_CONFIG") {
      const code = String(msg.hostCode || member.hostCode || "").trim();
      const host = findHostInRoom(room, code);
      if (!host) {
        return send(ws, { type: "ERROR", code: "MSDUEL_HOST_NOT_FOUND", message: "هاست پیدا نشد." });
      }
      if (host.game !== GAME_MODE_MSDUEL) {
        return send(ws, { type: "ERROR", message: "این میز مین‌روب رقابتی نیست." });
      }
      if (!isHostCreator(host, ws, name)) {
        return send(ws, { type: "ERROR", message: "فقط سازندهٔ میز می‌تواند تنظیمات بازی را تغییر دهد." });
      }
      if (host.match && host.match.phase !== "ended") {
        return send(ws, { type: "ERROR", message: "تا پایان بازی فعلی نمی‌توانی تنظیمات میز را تغییر دهی." });
      }
      const prevBots = Array.isArray(host.botSeats) ? host.botSeats.length : 0;
      const msduelCfg = msduelEngine.normalizeMsDuelConfig(msg, host.msduelConfig || {});
      msduelEngine.applyHostConfig(room, host, msduelCfg);
      if (isRoomAiMode(room)) reserveAiHostBots(room, host, prevBots);
      broadcastRoomState(room);
      return;
    }

    if (msg.type === "SET_HOKM3_CONFIG") {
      const code = String(msg.hostCode || member.hostCode || "").trim();
      const host = findHostInRoom(room, code);
      if (!host) {
        return send(ws, { type: "ERROR", code: "HOKM3_HOST_NOT_FOUND", message: "هاست پیدا نشد." });
      }
      if (host.game !== GAME_MODE_HOKM3) {
        return send(ws, { type: "ERROR", message: "این میز حکم سه نفره نیست." });
      }
      if (!isHostCreator(host, ws, name)) {
        return send(ws, { type: "ERROR", message: "فقط سازندهٔ میز می‌تواند تنظیمات بازی را تغییر دهد." });
      }
      if (host.match && host.match.phase !== "ended") {
        return send(ws, { type: "ERROR", message: "تا پایان بازی فعلی نمی‌توانی تنظیمات میز را تغییر دهی." });
      }
      const prevBots = Array.isArray(host.botSeats) ? host.botSeats.length : 0;
      const hokm3Cfg = hokm3Engine.normalizeHokm3Config(msg, host.hokm3Config || {});
      hokm3Engine.applyHostConfig(room, host, hokm3Cfg);
      if (isRoomAiMode(room)) reserveAiHostBots(room, host, prevBots);
      broadcastRoomState(room);
      return;
    }

    if (msg.type === "LEAVE_HOST") {
      const leavingCode = member.hostCode ? String(member.hostCode).trim() : "";
      const leavingHost = leavingCode ? findHostInRoom(room, leavingCode) : null;
      removeFromHost(room, ws);
      member.ready = false;
      if (leavingHost) {
        // Explicit "back to lobby" by the creator does not need the cleanup
        // grace: close right away unless another seated human keeps it alive.
        const isOwner = normalizeUserKey(name) === resolveHostOwnerKey(leavingHost);
        const matchLive = Boolean(leavingHost.match && leavingHost.match.phase !== "ended");
        const hasConnectedHumanPlayer = (leavingHost.players || []).some(
          (p) => p && !p.isBot && p.ws && p.ws.readyState === WebSocket.OPEN
        );
        if (isOwner && !matchLive && !hasConnectedHumanPlayer) {
          closeHostNow(room, leavingHost);
          return;
        }
      }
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
      if (!isRoomAiMode(room)) {
        return send(ws, {
          type: "ERROR",
          code: "AI_ROOM_ONLY",
          message: "بازی با هوش مصنوعی فقط در روم‌های AI مجاز است.",
        });
      }
      if (!Array.isArray(host.players) || !host.players.length) {
        return send(ws, { type: "ERROR", code: "HOST_SEAT_REQUIRED", message: "برای شروع بازی ابتدا روی یکی از صندلی‌ها بنشینید و «آماده‌ام» را بزنید." });
      }
      if (host.game === GAME_MODE_QUIZ) {
        if (!isHostCreator(host, ws, name)) {
          return send(ws, { type: "ERROR", message: "فقط سازندهٔ هاست می‌تواند بازی را استارت بزند." });
        }
        const creatorQ = (host.players || []).find(
          (p) => p.ws === ws || normalizeUserKey(p.name) === normalizeUserKey(name)
        );
        if (creatorQ) {
          creatorQ.ws = ws;
          creatorQ.ready = true;
        }
        const res = quizEngine.startHostMatch(room, host, {}, { aiRoom: true });
        if (!res.ok) return send(ws, { type: "ERROR", code: res.code, message: res.message });
        return;
      }
      if (host.game === GAME_MODE_BACKGAMMON) {
        if (!isHostCreator(host, ws, name)) {
          return send(ws, { type: "ERROR", message: "فقط سازندهٔ هاست می‌تواند بازی را استارت بزند." });
        }
        const creatorBg = (host.players || []).find(
          (p) => p.ws === ws || normalizeUserKey(p.name) === normalizeUserKey(name)
        );
        if (creatorBg) {
          creatorBg.ws = ws;
          creatorBg.ready = true;
        }
        const res = backgammonEngine.startHostMatch(room, host, {}, { aiRoom: true });
        if (!res.ok) return send(ws, { type: "ERROR", code: res.code, message: res.message });
        return;
      }
      if (host.game === GAME_MODE_TTT) {
        if (!isHostCreator(host, ws, name)) {
          return send(ws, { type: "ERROR", message: "فقط سازندهٔ هاست می‌تواند بازی را استارت بزند." });
        }
        const creatorT = (host.players || []).find(
          (p) => p.ws === ws || normalizeUserKey(p.name) === normalizeUserKey(name)
        );
        if (creatorT) {
          creatorT.ws = ws;
          creatorT.ready = true;
        }
        const res = tttEngine.startHostMatch(room, host, {}, { aiRoom: true });
        if (!res.ok) return send(ws, { type: "ERROR", code: res.code, message: res.message });
        return;
      }
      if (host.game === GAME_MODE_CHESS) {
        if (!isHostCreator(host, ws, name)) {
          return send(ws, { type: "ERROR", message: "فقط سازندهٔ هاست می‌تواند بازی را استارت بزند." });
        }
        const creatorC = (host.players || []).find(
          (p) => p.ws === ws || normalizeUserKey(p.name) === normalizeUserKey(name)
        );
        if (creatorC) {
          creatorC.ws = ws;
          creatorC.ready = true;
        }
        const res = chessEngine.startHostMatch(room, host, {}, { aiRoom: true });
        if (!res.ok) return send(ws, { type: "ERROR", code: res.code, message: res.message });
        return;
      }
      if (host.game === GAME_MODE_MORRIS) {
        if (!isHostCreator(host, ws, name)) {
          return send(ws, { type: "ERROR", message: "فقط سازندهٔ هاست می‌تواند بازی را استارت بزند." });
        }
        const creatorMo = (host.players || []).find(
          (p) => p.ws === ws || normalizeUserKey(p.name) === normalizeUserKey(name)
        );
        if (creatorMo) {
          creatorMo.ws = ws;
          creatorMo.ready = true;
        }
        const res = morrisEngine.startHostMatch(room, host, {}, { aiRoom: true });
        if (!res.ok) return send(ws, { type: "ERROR", code: res.code, message: res.message });
        return;
      }
      if (host.game === GAME_MODE_MSDUEL) {
        if (!isHostCreator(host, ws, name)) {
          return send(ws, { type: "ERROR", message: "فقط سازندهٔ هاست می‌تواند بازی را استارت بزند." });
        }
        const creatorMd = (host.players || []).find(
          (p) => p.ws === ws || normalizeUserKey(p.name) === normalizeUserKey(name)
        );
        if (creatorMd) {
          creatorMd.ws = ws;
          creatorMd.ready = true;
        }
        const res = msduelEngine.startHostMatch(room, host, {}, { aiRoom: true });
        if (!res.ok) return send(ws, { type: "ERROR", code: res.code, message: res.message });
        return;
      }
      if (host.game === GAME_MODE_HOKM3) {
        if (!isHostCreator(host, ws, name)) {
          return send(ws, { type: "ERROR", message: "فقط سازندهٔ هاست می‌تواند بازی را استارت بزند." });
        }
        const creatorH3 = (host.players || []).find(
          (p) => p.ws === ws || normalizeUserKey(p.name) === normalizeUserKey(name)
        );
        if (creatorH3) {
          creatorH3.ws = ws;
          creatorH3.ready = true;
        }
        const res = hokm3Engine.startHostMatch(room, host, {}, { aiRoom: true });
        if (!res.ok) return send(ws, { type: "ERROR", code: res.code, message: res.message });
        return;
      }
      if (isMsFamilyGame(host.game)) {
        if (!isHostCreator(host, ws, name)) {
          return send(ws, { type: "ERROR", message: "فقط سازندهٔ هاست می‌تواند بازی را استارت بزند." });
        }
        const creatorMs = (host.players || []).find(
          (p) => p.ws === ws || normalizeUserKey(p.name) === normalizeUserKey(name)
        );
        if (creatorMs) {
          creatorMs.ws = ws;
          creatorMs.ready = true;
        }
        const msEngAi = msEngineForGame(host.game) || minesweeperEngine;
        const res = msEngAi.startHostMatch(room, host, {}, { aiRoom: true });
        if (!res.ok) return send(ws, { type: "ERROR", code: res.code, message: res.message });
        return;
      }
      if (isHokm2Host(host)) {
        if (!isHostCreator(host, ws, name)) {
          return send(ws, { type: "ERROR", message: "فقط سازندهٔ هاست می‌تواند بازی را استارت بزند." });
        }
        cancelHostCleanup(room, code);
        const creatorSeat0 =
          (host.players || []).find(
            (p) => p.ws === ws || normalizeUserKey(p.name) === normalizeUserKey(name)
          ) || null;
        if (creatorSeat0) {
          creatorSeat0.ws = ws;
          creatorSeat0.ready = true;
        }
        startHokm2HostMatch(room, host, msg, { aiRoom: true });
        return;
      }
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
      const seatedInAi = isAiRoomHost && Array.isArray(host.players) && host.players.some((p) => normalizeUserKey(p.name) === normalizeUserKey(name));
      if (!isHostCreator(host, ws, name) && !seatedInAi) {
        return send(ws, { type: "ERROR", message: "فقط سازندهٔ هاست می‌تواند بازی را استارت بزند." });
      }
      if (isAiRoomHost && !(Array.isArray(host.players) && host.players.length)) {
        return send(ws, { type: "ERROR", code: "HOST_SEAT_REQUIRED", message: "برای شروع بازی ابتدا روی یکی از صندلی‌ها بنشینید و «آماده‌ام» را بزنید." });
      }

      if (host.game === GAME_MODE_QUIZ) {
        const res = quizEngine.startHostMatch(room, host, {}, { aiRoom: isRoomAiMode(room) });
        if (!res.ok) return send(ws, { type: "ERROR", code: res.code, message: res.message });
        return;
      }

      if (host.game === GAME_MODE_BACKGAMMON) {
        const aiRoomBg = isRoomAiMode(room);
        if (aiRoomBg) {
          const creatorBg = (host.players || []).find(
            (p) => p.ws === ws || normalizeUserKey(p.name) === normalizeUserKey(name)
          );
          if (creatorBg) {
            creatorBg.ws = ws;
            creatorBg.ready = true;
          }
        }
        const res = backgammonEngine.startHostMatch(room, host, {}, { aiRoom: aiRoomBg });
        if (!res.ok) return send(ws, { type: "ERROR", code: res.code, message: res.message });
        return;
      }

      if (host.game === GAME_MODE_TTT) {
        const aiRoomT = isRoomAiMode(room);
        if (aiRoomT) {
          const creatorT = (host.players || []).find(
            (p) => p.ws === ws || normalizeUserKey(p.name) === normalizeUserKey(name)
          );
          if (creatorT) {
            creatorT.ws = ws;
            creatorT.ready = true;
          }
        }
        const res = tttEngine.startHostMatch(room, host, msg, { aiRoom: aiRoomT });
        if (!res.ok) return send(ws, { type: "ERROR", code: res.code, message: res.message });
        return;
      }

      if (host.game === GAME_MODE_CHESS) {
        const aiRoomChess = isRoomAiMode(room);
        if (aiRoomChess) {
          const creatorC = (host.players || []).find(
            (p) => p.ws === ws || normalizeUserKey(p.name) === normalizeUserKey(name)
          );
          if (creatorC) {
            creatorC.ws = ws;
            creatorC.ready = true;
          }
        }
        const res = chessEngine.startHostMatch(room, host, msg, { aiRoom: aiRoomChess });
        if (!res.ok) return send(ws, { type: "ERROR", code: res.code, message: res.message });
        return;
      }

      if (host.game === GAME_MODE_MORRIS) {
        const aiRoomMo = isRoomAiMode(room);
        if (aiRoomMo) {
          const creatorMo = (host.players || []).find(
            (p) => p.ws === ws || normalizeUserKey(p.name) === normalizeUserKey(name)
          );
          if (creatorMo) {
            creatorMo.ws = ws;
            creatorMo.ready = true;
          }
        }
        const res = morrisEngine.startHostMatch(room, host, msg, { aiRoom: aiRoomMo });
        if (!res.ok) return send(ws, { type: "ERROR", code: res.code, message: res.message });
        return;
      }

      if (host.game === GAME_MODE_MSDUEL) {
        const aiRoomMd = isRoomAiMode(room);
        if (aiRoomMd) {
          const creatorMd = (host.players || []).find(
            (p) => p.ws === ws || normalizeUserKey(p.name) === normalizeUserKey(name)
          );
          if (creatorMd) {
            creatorMd.ws = ws;
            creatorMd.ready = true;
          }
        }
        const res = msduelEngine.startHostMatch(room, host, msg, { aiRoom: aiRoomMd });
        if (!res.ok) return send(ws, { type: "ERROR", code: res.code, message: res.message });
        return;
      }

      if (host.game === GAME_MODE_HOKM3) {
        const aiRoomH3 = isRoomAiMode(room);
        if (aiRoomH3) {
          const creatorH3 = (host.players || []).find(
            (p) => p.ws === ws || normalizeUserKey(p.name) === normalizeUserKey(name)
          );
          if (creatorH3) {
            creatorH3.ws = ws;
            creatorH3.ready = true;
          }
        }
        const res = hokm3Engine.startHostMatch(room, host, msg, { aiRoom: aiRoomH3 });
        if (!res.ok) return send(ws, { type: "ERROR", code: res.code, message: res.message });
        return;
      }

      if (isMsFamilyGame(host.game)) {
        const aiRoomMs = isRoomAiMode(room);
        if (aiRoomMs) {
          const creatorMs = (host.players || []).find(
            (p) => p.ws === ws || normalizeUserKey(p.name) === normalizeUserKey(name)
          );
          if (creatorMs) {
            creatorMs.ws = ws;
            creatorMs.ready = true;
          }
        }
        const msEngStart = msEngineForGame(host.game) || minesweeperEngine;
        const res = msEngStart.startHostMatch(room, host, msg, { aiRoom: aiRoomMs });
        if (!res.ok) return send(ws, { type: "ERROR", code: res.code, message: res.message });
        return;
      }

      if (isHokm2Host(host)) {
        if (isRoomAiMode(room)) {
          const allHumansReady2 = host.players.length >= 1 && host.players.every((p) => Boolean(p.ready));
          if (!allHumansReady2) {
            return send(ws, { type: "ERROR", message: "همهٔ بازیکنان داخل هاست باید ابتدا «آماده‌ام» را بزنند." });
          }
          startHokm2HostMatch(room, host, msg, { aiRoom: true });
          return;
        }
        // Normal 2P room: human PvP only — no bots, both seats must be real humans.
        const seated2 = new Set((host.players || []).map((p) => Number(p.seat)));
        if ((host.players || []).length < 2 || !seated2.has(0) || !seated2.has(1)) {
          return send(ws, {
            type: "ERROR",
            code: "HOKM2_NEEDS_TWO_HUMANS",
            message: "برای شروع حکم دو نفره باید دو بازیکن واقعی روی هر دو صندلی نشسته باشند؛ بات در روم عادی مجاز نیست.",
          });
        }
        const allHumansReady2 = host.players.every((p) => Boolean(p.ready));
        if (!allHumansReady2) {
          return send(ws, { type: "ERROR", message: "همهٔ بازیکنان داخل هاست باید ابتدا «آماده‌ام» را بزنند." });
        }
        startHokm2HostMatch(room, host, msg, { aiRoom: false });
        return;
      }

      if (isRoomAiMode(room)) {
        startAiHostMatch(room, host, ws, name, msg);
        return;
      }
      // Normal 4P room: human PvP only — no bots, all four seats must be real humans.
      host.botSeats = [];
      host.botCount = 0;
      host.botNames = [];
      host.isAiHost = false;
      host.humanSlots = Math.max(1, Number(host.maxPlayers) || 4);
      const seated4 = new Set((host.players || []).map((p) => Number(p.seat)));
      const allFourSeated = [0, 1, 2, 3].every((s) => seated4.has(s));
      if ((host.players || []).length < 4 || !allFourSeated) {
        return send(ws, {
          type: "ERROR",
          code: "HOKM_NEEDS_FOUR_HUMANS",
          message: "برای شروع حکم چهار نفره باید هر ۴ صندلی با بازیکن واقعی پر شده باشد؛ بات در روم عادی مجاز نیست.",
        });
      }
      const allHumansReady = host.players.every((p) => Boolean(p.ready));
      if (!allHumansReady) {
        return send(ws, { type: "ERROR", message: "همهٔ بازیکنان داخل هاست باید ابتدا «آماده‌ام» را بزنند." });
      }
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
      if (!host.match) {
        if (isMsFamilyGame(host.game)) {
          const msEngLobby = msEngineForGame(host.game) || minesweeperEngine;
          return send(
            ws,
            msEngLobby.buildLobbyPayload(
              room,
              host,
              !ho && hp ? Number(hp.seat) : -1,
              !ho && hp ? "player" : "observer"
            )
          );
        }
        if (host.game === GAME_MODE_CHESS) {
          return send(
            ws,
            chessEngine.buildLobbyPayload(
              room,
              host,
              !ho && hp ? Number(hp.seat) : -1,
              !ho && hp ? "player" : "observer"
            )
          );
        }
        if (host.game === GAME_MODE_MORRIS) {
          return send(
            ws,
            morrisEngine.buildLobbyPayload(
              room,
              host,
              !ho && hp ? Number(hp.seat) : -1,
              !ho && hp ? "player" : "observer"
            )
          );
        }
        if (host.game === GAME_MODE_MSDUEL) {
          return send(
            ws,
            msduelEngine.buildLobbyPayload(
              room,
              host,
              !ho && hp ? Number(hp.seat) : -1,
              !ho && hp ? "player" : "observer"
            )
          );
        }
        if (host.game === GAME_MODE_HOKM3) {
          return send(
            ws,
            hokm3Engine.buildLobbyPayload(
              room,
              host,
              !ho && hp ? Number(hp.seat) : -1,
              !ho && hp ? "player" : "observer"
            )
          );
        }
        if (host.game === GAME_MODE_TTT) {
          return send(
            ws,
            tttEngine.buildLobbyPayload(
              room,
              host,
              !ho && hp ? Number(hp.seat) : -1,
              !ho && hp ? "player" : "observer"
            )
          );
        }
        if (host.game === GAME_MODE_BACKGAMMON) {
          return send(
            ws,
            backgammonEngine.buildLobbyPayload(
              room,
              host,
              !ho && hp ? Number(hp.seat) : -1,
              !ho && hp ? "player" : "observer"
            )
          );
        }
        if (host.game === GAME_MODE_QUIZ) {
          return send(
            ws,
            quizEngine.buildLobbyPayload(
              room,
              host,
              !ho && hp ? Number(hp.seat) : -1,
              !ho && hp ? "player" : "observer"
            )
          );
        }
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
        if (host.match && host.match.phase !== "ended") {
          return send(ws, {
            type: "ERROR",
            code: LIVE_OBSERVER_BLOCKED_CODE,
            message: LIVE_OBSERVER_BLOCKED_MESSAGE,
          });
        }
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
      const requiredVotes =
        host.match.game === GAME_MODE_QUIZ
          ? quizEngine.cancelVotesRequired(host.match)
          : host.match.game === GAME_MODE_BACKGAMMON
          ? backgammonEngine.cancelVotesRequired(host.match)
          : host.match.game === GAME_MODE_MINESWEEPER && minesweeperEngine
          ? minesweeperEngine.cancelVotesRequired(host.match)
          : isMsFamilyGame(host.match.game) && msEngineForGame(host.match.game)
          ? msEngineForGame(host.match.game).cancelVotesRequired(host.match)
          : host.match.game === GAME_MODE_CHESS
          ? chessEngine.cancelVotesRequired(host.match)
          : host.match.game === GAME_MODE_MORRIS && morrisEngine
          ? morrisEngine.cancelVotesRequired(host.match)
          : host.match.game === GAME_MODE_MSDUEL && msduelEngine
          ? msduelEngine.cancelVotesRequired(host.match)
          : host.match.game === GAME_MODE_HOKM3 && hokm3Engine
          ? hokm3Engine.cancelVotesRequired(host.match)
          : host.match.game === "hokm2"
          ? HOKM2_CANCEL_VOTES_REQUIRED
          : CANCEL_VOTES_REQUIRED;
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
        if (host.match.game === GAME_MODE_QUIZ && quizEngine) {
          quizEngine.cancelMatch(host.match);
          quizEngine.resetHostAfterCancel(host, host.match);
        }
        if (host.match.game === GAME_MODE_BACKGAMMON && backgammonEngine) {
          backgammonEngine.cancelMatch(host.match);
          backgammonEngine.resetHostAfterCancel(host, host.match);
        }
        if (host.match.game === GAME_MODE_TTT && tttEngine) {
          tttEngine.cancelMatch(host.match);
          tttEngine.resetHostAfterCancel(host, host.match);
        }
        if (host.match.game === GAME_MODE_MINESWEEPER && minesweeperEngine) {
          minesweeperEngine.cancelMatch(host.match);
          minesweeperEngine.resetHostAfterCancel(host, host.match);
        }
        if (isMsFamilyGame(host.match.game) && msEngineForGame(host.match.game)) {
          const msEngCancel = msEngineForGame(host.match.game);
          msEngCancel.cancelMatch(host.match);
          msEngCancel.resetHostAfterCancel(host, host.match);
        }
        if (host.match.game === GAME_MODE_CHESS && chessEngine) {
          chessEngine.cancelMatch(host.match);
          chessEngine.resetHostAfterCancel(host, host.match);
        }
        if (host.match.game === GAME_MODE_MORRIS && morrisEngine) {
          morrisEngine.cancelMatch(host.match);
          morrisEngine.resetHostAfterCancel(host, host.match);
        }
        if (host.match.game === GAME_MODE_MSDUEL && msduelEngine) {
          msduelEngine.cancelMatch(host.match);
          msduelEngine.resetHostAfterCancel(host, host.match);
        }
        if (host.match.game === GAME_MODE_HOKM3 && hokm3Engine) {
          hokm3Engine.cancelMatch(host.match);
          hokm3Engine.resetHostAfterCancel(host, host.match);
        }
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
          if (host.match.game === GAME_MODE_QUIZ) quizEngine.forfeitSeat(room, host, name);
          else if (host.match.game === GAME_MODE_TTT && tttEngine) tttEngine.forfeitSeat(room, host, name);
          else if (host.match.game === GAME_MODE_MINESWEEPER && minesweeperEngine) minesweeperEngine.forfeitSeat(room, host, name);
          else if (isMsFamilyGame(host.match.game) && msEngineForGame(host.match.game)) msEngineForGame(host.match.game).forfeitSeat(room, host, name);
          else if (host.match.game === GAME_MODE_CHESS && chessEngine) chessEngine.forfeitSeat(room, host, name);
          else applyLeaveMatchPenalty(room, host, name);
        }
      }
      removeFromHost(room, ws);
      broadcastRoomState(room);
      return;
    }

    if (msg.type === "MATCH_ACTION") {
      const tAction = perfDiag.nowNs();
      const code = String(msg.hostCode || member.hostCode || "").trim();
      const host = findHostInRoom(room, code);
      if (!host || !host.match) return;
      cancelHostCleanup(room, code);

      if (isObserverOnHost(host, ws, name)) {
        return send(ws, { type: "ERROR", message: "ناظر اجازهٔ حکم دادن یا بازی کردن ندارد." });
      }

      let hp = host.players.find((p) => p.ws === ws || normalizeUserKey(p.name) === normalizeUserKey(name));
      if (!hp) return;
      hp.ws = ws;

      const action = msg.action || {};
      // Server-side timing: receive -> handler duration -> broadcast size.
      const logPlayerAction = (kind, extra, fallbackGame) => {
        const m = host.match;
        perfDiag.timing("player_action", tAction, {
          game: (m && m.game) || fallbackGame || "hokm",
          kind,
          roomId: room.id,
          hostCode: host.code,
          seat: hp.seat,
          ...(extra || {}),
          broadcastBytes: (m && m.lastBroadcastBytes) || 0,
          broadcastMs: (m && m.lastBroadcastMs) || 0,
          handlerMs: perfDiag.elapsedMs(tAction),
        });
      };
      if (host.match.game === GAME_MODE_QUIZ) {
        if (action.type === "answer") {
          quizEngine.applyHumanAnswer(room, host, Number(hp.seat), action.option);
          logPlayerAction("answer", { option: String(action.option ?? "") }, "quiz");
        } else if (action.type === "new_match") {
          if (isHostCreator(host, ws, name)) {
            const res = quizEngine.startHostMatch(room, host, {}, { aiRoom: isRoomAiMode(room), forceNew: true });
            logPlayerAction("new_match", res && res.ok ? null : { error: (res && res.code) || "failed" }, "quiz");
          }
        }
        return;
      }
      if (host.match.game === GAME_MODE_BACKGAMMON) {
        if (action.type === "new_match") {
          if (isHostCreator(host, ws, name)) {
            const res = backgammonEngine.startHostMatch(room, host, {}, { aiRoom: isRoomAiMode(room), forceNew: true });
            logPlayerAction("new_match", res && res.ok ? null : { error: (res && res.code) || "failed" }, "backgammon");
          }
        } else if (["roll", "move", "offer_double", "accept_double", "decline_double"].includes(action.type)) {
          const res = backgammonEngine.applyHumanAction(room, host, Number(hp.seat), action);
          if (!res || !res.ok) {
            logPlayerAction(String(action.type), { error: (res && res.code) || "failed" }, "backgammon");
            return send(ws, { type: "ERROR", code: (res && res.code) || "BG_ERROR", message: (res && res.message) || "حرکت نامعتبر است." });
          }
          logPlayerAction(String(action.type), null, "backgammon");
        }
        return;
      }
      if (host.match.game === GAME_MODE_TTT) {
        const seatT = Number(hp.seat);
        if (seatT !== 0 && seatT !== 1) return;
        if (action.type === "new_match") {
          if (isHostCreator(host, ws, name)) {
            const res = tttEngine.startHostMatch(room, host, {}, { aiRoom: isRoomAiMode(room), forceNew: true });
            logPlayerAction("new_match", res && res.ok ? null : { error: (res && res.code) || "failed" }, "ttt");
          }
        } else if (action.type === "move" || action.type === "resign") {
          const res = tttEngine.applyHumanAction(room, host, seatT, action);
          if (!res || !res.ok) {
            logPlayerAction(String(action.type), { error: (res && res.code) || "failed" }, "ttt");
            return send(ws, { type: "ERROR", code: (res && res.code) || "TTT_ERROR", message: (res && res.message) || "حرکت نامعتبر است." });
          }
          logPlayerAction(String(action.type), null, "ttt");
        }
        return;
      }
      if (host.match.game === GAME_MODE_CHESS) {
        const seatC = Number(hp.seat);
        if (seatC !== 0 && seatC !== 1) return;
        if (action.type === "new_match") {
          if (isHostCreator(host, ws, name)) {
            const res = chessEngine.startHostMatch(room, host, {}, { aiRoom: isRoomAiMode(room), forceNew: true });
            logPlayerAction("new_match", res && res.ok ? null : { error: (res && res.code) || "failed" }, "chess");
          }
        } else if (
          action.type === "move" ||
          action.type === "resign" ||
          action.type === "offer_draw" ||
          action.type === "accept_draw" ||
          action.type === "decline_draw"
        ) {
          const res = chessEngine.applyHumanAction(room, host, seatC, action);
          if (!res || !res.ok) {
            logPlayerAction(String(action.type), { error: (res && res.code) || "failed" }, "chess");
            return send(ws, { type: "ERROR", code: (res && res.code) || "CHESS_ERROR", message: (res && res.message) || "حرکت نامعتبر است." });
          }
          logPlayerAction(String(action.type), null, "chess");
        }
        return;
      }
      if (host.match.game === GAME_MODE_MORRIS) {
        const seatMo = Number(hp.seat);
        if (seatMo !== 0 && seatMo !== 1) return;
        if (action.type === "new_match") {
          if (isHostCreator(host, ws, name)) {
            const res = morrisEngine.startHostMatch(room, host, {}, { aiRoom: isRoomAiMode(room), forceNew: true });
            logPlayerAction("new_match", res && res.ok ? null : { error: (res && res.code) || "failed" }, "morris");
          }
        } else if (action.type === "place" || action.type === "move" || action.type === "remove" || action.type === "resign") {
          const res = morrisEngine.applyHumanAction(room, host, seatMo, action);
          if (!res || !res.ok) {
            logPlayerAction(String(action.type), { error: (res && res.code) || "failed" }, "morris");
            return send(ws, { type: "ERROR", code: (res && res.code) || "MORRIS_ERROR", message: (res && res.message) || "حرکت نامعتبر است." });
          }
          logPlayerAction(String(action.type), null, "morris");
        }
        return;
      }
      if (host.match.game === GAME_MODE_MSDUEL) {
        const seatMd = Number(hp.seat);
        if (seatMd !== 0 && seatMd !== 1) return;
        if (action.type === "new_match") {
          if (isHostCreator(host, ws, name)) {
            const res = msduelEngine.startHostMatch(room, host, {}, { aiRoom: isRoomAiMode(room), forceNew: true });
            logPlayerAction("new_match", res && res.ok ? null : { error: (res && res.code) || "failed" }, "msduel");
          }
        } else if (action.type === "reveal" || action.type === "flag" || action.type === "resign") {
          const res = msduelEngine.applyHumanAction(room, host, seatMd, action);
          if (!res || !res.ok) {
            logPlayerAction(String(action.type), { error: (res && res.code) || "failed" }, "msduel");
            return send(ws, { type: "ERROR", code: (res && res.code) || "MSDUEL_ERROR", message: (res && res.message) || "حرکت نامعتبر است." });
          }
          logPlayerAction(String(action.type), null, "msduel");
        }
        return;
      }
      if (host.match.game === GAME_MODE_HOKM3) {
        const seatH3 = Number(hp.seat);
        if (!Number.isInteger(seatH3) || seatH3 < 0 || seatH3 > 2) return;
        if (action.type === "new_match") {
          if (isHostCreator(host, ws, name)) {
            const res = hokm3Engine.startHostMatch(room, host, {}, { aiRoom: isRoomAiMode(room), forceNew: true });
            logPlayerAction("new_match", res && res.ok ? null : { error: (res && res.code) || "failed" }, "hokm3");
          }
        } else if (
          action.type === "pick_trump" ||
          action.type === "trump" ||
          action.type === "play_card" ||
          action.type === "play" ||
          action.type === "resign"
        ) {
          const res = hokm3Engine.applyHumanAction(room, host, seatH3, action);
          if (!res || !res.ok) {
            logPlayerAction(String(action.type), { error: (res && res.code) || "failed" }, "hokm3");
            return send(ws, { type: "ERROR", code: (res && res.code) || "HOKM3_ERROR", message: (res && res.message) || "حرکت نامعتبر است." });
          }
          logPlayerAction(String(action.type), null, "hokm3");
        }
        return;
      }
      if (isMsFamilyGame(host.match.game)) {
        const msGame = host.match.game;
        const msEngAct = msEngineForGame(msGame) || minesweeperEngine;
        const seatMs = Number(hp.seat);
        const msMaxSeats = msSeatsForGame(msGame);
        if (!Number.isInteger(seatMs) || seatMs < 0 || seatMs >= msMaxSeats) return;
        if (action.type === "new_match") {
          if (isHostCreator(host, ws, name)) {
            const res = msEngAct.startHostMatch(room, host, {}, { aiRoom: isRoomAiMode(room), forceNew: true });
            logPlayerAction("new_match", res && res.ok ? null : { error: (res && res.code) || "failed" }, msGame);
          }
        } else if (action.type === "reveal" || action.type === "flag" || action.type === "chord" || action.type === "resign") {
          const res = msEngAct.applyHumanAction(room, host, seatMs, action);
          if (!res || !res.ok) {
            logPlayerAction(String(action.type), { error: (res && res.code) || "failed" }, msGame);
            return send(ws, { type: "ERROR", code: (res && res.code) || "MS_ERROR", message: (res && res.message) || "حرکت نامعتبر است." });
          }
          logPlayerAction(String(action.type), null, msGame);
        }
        return;
      }
      if (host.match.game === "hokm2") {
        const seat2 = Number(hp.seat);
        if (seat2 !== 0 && seat2 !== 1) return;
        if (action.type === "pick_trump") {
          applyHokm2TrumpPick(room, host, seat2, action.suit);
          logPlayerAction("pick_trump", { suit: action.suit || "" }, "hokm2");
        } else if (action.type === "discard_cards") {
          applyHokm2Discard(room, host, seat2, action.cardIds || action.cards);
          logPlayerAction("discard_cards", null, "hokm2");
        } else if (action.type === "draft_choice") {
          applyHokm2DraftChoice(room, host, seat2, action.choice);
          logPlayerAction("draft_choice", { choice: action.choice || "" }, "hokm2");
        } else if (action.type === "draft_discard_last") {
          applyHokm2DraftDiscardLast(room, host, seat2);
          logPlayerAction("draft_discard_last", null, "hokm2");
        } else if (action.type === "play_card") {
          applyHokm2PlayCard(room, host, seat2, action.cardId);
          logPlayerAction("play_card", { cardId: action.cardId || "" }, "hokm2");
        } else if (action.type === "new_match") {
          if (isHostCreator(host, ws, name)) {
            createHokm2Match(room, host, {
              targetScore: action.targetScore || host.match.targetScore,
              turnSec: action.turnSec || host.match.turnSec,
            });
            broadcastRoomState(room);
            logPlayerAction("new_match", null, "hokm2");
          }
        }
        return;
      }
      if (action.type === "pick_trump") {
        applyTrumpPick(room, host, hp.seat, action.rule, action.suit);
        logPlayerAction("pick_trump", { rule: action.rule || "", suit: action.suit || "" });
      } else if (action.type === "play_card") {
        applyPlayCard(room, host, hp.seat, action.cardId);
        logPlayerAction("play_card", { cardId: action.cardId || "" });
      } else if (action.type === "new_match") {
        if (isHostCreator(host, ws, name)) {
          createMatchForHost(room, host, {
            targetScore: action.targetScore || host.match.targetScore,
            turnSec: action.turnSec || host.match.turnSec,
            specials: action.specials || host.match.specials,
          });
          logPlayerAction("new_match", null);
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

// Persist any debounced JSON writes still pending when the process exits.
process.on("exit", () => {
  try { profileLevels.flush(); } catch (_) {}
  for (const store of jsonStores.values()) {
    try {
      store.flushSyncOnExit();
    } catch (_) {}
  }
});

server.listen(PORT, async () => {
  ensureUsersStore();
  perfDiag.startLagMonitor();
  perfDiag.log("boot", {
    port: Number(PORT),
    rooms: rooms.size,
    hokmRooms: getLobbyRoomsSummary(GAME_MODE_HOKM).length,
    hokm2Rooms: getLobbyRoomsSummary(GAME_MODE_HOKM2).length,
    quizRooms: getLobbyRoomsSummary(GAME_MODE_QUIZ).length,
    backgammonRooms: getLobbyRoomsSummary(GAME_MODE_BACKGAMMON).length,
    tttRooms: getLobbyRoomsSummary(GAME_MODE_TTT).length,
    minesweeperRooms: getLobbyRoomsSummary(GAME_MODE_MINESWEEPER).length,
    minesweeper4Rooms: getLobbyRoomsSummary(GAME_MODE_MINESWEEPER4).length,
    minesweeperTeamRooms: getLobbyRoomsSummary(GAME_MODE_MINESWEEPER_TEAM).length,
    chessRooms: getLobbyRoomsSummary(GAME_MODE_CHESS).length,
    morrisRooms: getLobbyRoomsSummary(GAME_MODE_MORRIS).length,
    msduelRooms: getLobbyRoomsSummary(GAME_MODE_MSDUEL).length,
    hokm3Rooms: getLobbyRoomsSummary(GAME_MODE_HOKM3).length,
    usersLoaded: Object.keys(loadUsersStore().users || {}).length,
  });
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