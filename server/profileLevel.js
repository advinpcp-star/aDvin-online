// profileLevel.js — standalone profile leveling system (badge "LV n" in the profile header).
// Independent from the match/client level system: its own XP, its own JSON file, its own curve.
//
// Rules:
//   - +50 XP for every full minute a user is actively online (awarded by the server tick).
//   - Level 1..100 (100 is the cap).
//   - xpNeededForNextLevel(L) comes from the explicit LEVEL_XP_TABLE below (L = 1..99).
//
// Data file: <DATA_DIR>/profile_levels.json  ->  { version, users: { [userKey]: { xp, updatedAt } } }

"use strict";

const fs = require("fs");
const path = require("path");

const MAX_LEVEL = 100;
const XP_PER_ONLINE_MINUTE = 50;

// Explicit step-by-step XP table: LEVEL_XP_TABLE[L] = XP needed to go from level L to L+1.
const LEVEL_XP_TABLE = {
  1: 500,
  2: 750,
  3: 1000,
  4: 1250,
  5: 1500,
  6: 1800,
  7: 2100,
  8: 2400,
  9: 2700,
  10: 3000,
  11: 3400,
  12: 3800,
  13: 4200,
  14: 4600,
  15: 5000,
  16: 5500,
  17: 6000,
  18: 6500,
  19: 7000,
  20: 7500,
  21: 8100,
  22: 8700,
  23: 9300,
  24: 9900,
  25: 10500,
  26: 11200,
  27: 11900,
  28: 12600,
  29: 13300,
  30: 14000,
  31: 14800,
  32: 15600,
  33: 16400,
  34: 17200,
  35: 18000,
  36: 18900,
  37: 19800,
  38: 20700,
  39: 21600,
  40: 22500,
  41: 23500,
  42: 24500,
  43: 25500,
  44: 26500,
  45: 27500,
  46: 28600,
  47: 29700,
  48: 30800,
  49: 31900,
  50: 33000,
  51: 34200,
  52: 35400,
  53: 36600,
  54: 37800,
  55: 39000,
  56: 40300,
  57: 41600,
  58: 42900,
  59: 44200,
  60: 45500,
  61: 46900,
  62: 48300,
  63: 49700,
  64: 51100,
  65: 52500,
  66: 54000,
  67: 55500,
  68: 57000,
  69: 58500,
  70: 60000,
  71: 61600,
  72: 63200,
  73: 64800,
  74: 66400,
  75: 68000,
  76: 69700,
  77: 71400,
  78: 73100,
  79: 74800,
  80: 76500,
  81: 78300,
  82: 80100,
  83: 81900,
  84: 83700,
  85: 85600,
  86: 87500,
  87: 89400,
  88: 91300,
  89: 93200,
  90: 95200,
  91: 97200,
  92: 99200,
  93: 101200,
  94: 103200,
  95: 105300,
  96: 107400,
  97: 109500,
  98: 111600,
  99: 113800,
};

function xpNeededForNextLevel(level) {
  const L = Math.floor(Number(level) || 1);
  if (L < 1) return LEVEL_XP_TABLE[1];
  if (L >= MAX_LEVEL) return 0; // capped: nothing left to earn
  return LEVEL_XP_TABLE[L];
}

// Total XP needed to reach `level` from level 1 (level 1 => 0).
function totalXpForLevel(level) {
  const L = Math.max(1, Math.min(MAX_LEVEL, Math.floor(Number(level) || 1)));
  let sum = 0;
  for (let i = 1; i < L; i++) sum += xpNeededForNextLevel(i);
  return sum;
}

// -> { level, xpIntoLevel, xpForNext, totalXp, progress, isMax }
function calculateLevelFromXp(totalXp) {
  let xp = Math.max(0, Math.floor(Number(totalXp) || 0));
  let level = 1;
  let remaining = xp;
  while (level < MAX_LEVEL) {
    const need = xpNeededForNextLevel(level);
    if (remaining < need) break;
    remaining -= need;
    level += 1;
  }
  const isMax = level >= MAX_LEVEL;
  const xpForNext = isMax ? 0 : xpNeededForNextLevel(level);
  return {
    level,
    xpIntoLevel: remaining,
    xpForNext,
    totalXp: xp,
    progress: isMax ? 1 : (xpForNext > 0 ? remaining / xpForNext : 0),
    isMax,
  };
}

function normalizeKey(userId) {
  return String(userId || "").trim().toLowerCase();
}

function createProfileLevelStore(options = {}) {
  const dataDir = options.dataDir || path.resolve(process.cwd(), "data");
  const file = options.file || path.join(dataDir, "profile_levels.json");
  let cache = null;

  function load() {
    if (cache) return cache;
    try {
      const raw = fs.readFileSync(file, "utf8");
      const parsed = JSON.parse(raw);
      cache = {
        version: 1,
        users: (parsed && typeof parsed.users === "object" && parsed.users) || {},
      };
    } catch {
      cache = { version: 1, users: {} };
    }
    return cache;
  }

  let saveTimer = null;
  function flush() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = file + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(cache || { version: 1, users: {} }, null, 2), "utf8");
      fs.renameSync(tmp, file);
    } catch (_) {}
  }
  function scheduleSave() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      flush();
    }, 300);
    if (saveTimer.unref) saveTimer.unref();
  }

  // addOnlineXp(userId, minutes) -> awards 50 XP per minute, returns the new snapshot.
  function addOnlineXp(userId, minutes) {
    const key = normalizeKey(userId);
    const mins = Math.floor(Number(minutes) || 0);
    if (!key || mins <= 0) return getProfileLevel(userId);
    const store = load();
    const rec = store.users[key] || (store.users[key] = { xp: 0, updatedAt: 0 });
    const before = calculateLevelFromXp(rec.xp);
    if (before.level < MAX_LEVEL) {
      rec.xp = Math.max(0, Math.floor(Number(rec.xp) || 0)) + mins * XP_PER_ONLINE_MINUTE;
    }
    rec.updatedAt = Date.now();
    scheduleSave();
    return getProfileLevel(userId);
  }

  // getProfileLevel(userId) -> { userId, level, xp, xpIntoLevel, xpForNext, totalXp, progress, isMax }
  function getProfileLevel(userId) {
    const key = normalizeKey(userId);
    const store = load();
    const rec = (key && store.users[key]) || { xp: 0 };
    const calc = calculateLevelFromXp(rec.xp);
    return {
      userId: key,
      level: calc.level,
      xp: calc.xpIntoLevel,       // xp inside the current level
      xpIntoLevel: calc.xpIntoLevel,
      xpForNext: calc.xpForNext,
      totalXp: calc.totalXp,
      progress: calc.progress,
      isMax: calc.isMax,
    };
  }

  function setXp(userId, totalXp) {
    const key = normalizeKey(userId);
    if (!key) return null;
    const store = load();
    const rec = store.users[key] || (store.users[key] = { xp: 0, updatedAt: 0 });
    rec.xp = Math.max(0, Math.floor(Number(totalXp) || 0));
    rec.updatedAt = Date.now();
    scheduleSave();
    return getProfileLevel(userId);
  }

  function allUsers() {
    return load().users;
  }

  return {
    file,
    MAX_LEVEL,
    XP_PER_ONLINE_MINUTE,
    xpNeededForNextLevel,
    totalXpForLevel,
    calculateLevelFromXp,
    addOnlineXp,
    getProfileLevel,
    setXp,
    allUsers,
    flush,
  };
}

module.exports = {
  MAX_LEVEL,
  XP_PER_ONLINE_MINUTE,
  xpNeededForNextLevel,
  totalXpForLevel,
  calculateLevelFromXp,
  createProfileLevelStore,
};
