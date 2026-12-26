// Advin Backgammon (Takhteh Nard) server-authoritative engine (fourth gameMode: "backgammon").
// Pure rules, AI heuristics and board layout are ported and cleaned from
// "backgammon-html-main" (Copyright (C) 2025 Fatih — GPL-3.0).
// Isolated module: server.js only calls into it for backgammon hosts, so the
// Hokm 4P / 2P / Quiz engines stay untouched.

const crypto = require("crypto");

const BG_LADDER_WIN = 50;
const BG_LADDER_LOSS = -20;
const BG_XP_WIN = 100;
const BG_XP_LOSS = 25;
const BG_TURN_SEC = 30;
const BG_TURN_SEC_MIN = 15;
const BG_TURN_SEC_MAX = 60;
const BG_MAX_CUBE = 64;
const BG_BOT_DIFFICULTIES = ["easy", "medium", "hard", "brutal"];
const BG_DEFAULT_CONFIG = {
  turnSec: BG_TURN_SEC,
  botDifficulty: "medium",
  gammonEnabled: true,
  cubeEnabled: false,
};
const BG_BOT_NAME_POOL = [
  "بات نرد",
  "استاد نرد",
  "تاس‌باز",
  "نردبان",
  "سردار نرد",
  "پهلوان نرد",
  "کدخدا نرد",
  "نردآموز",
];

// ---------------------------------------------------------------------------
// Pure rules
// ---------------------------------------------------------------------------

function otherColor(color) {
  return color === "w" ? "b" : "w";
}

function colorToSeat(color) {
  return color === "w" ? 0 : 1;
}

function faNum(n) {
  return String(n).replace(/\d/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[Number(d)]);
}

function createInitialBoard() {
  const points = Array.from({ length: 24 }, () => []);
  // White (seat 0) moves 0 -> 23, home board 18..23.
  points[0] = ["w", "w"];
  points[11] = ["w", "w", "w", "w", "w"];
  points[16] = ["w", "w", "w"];
  points[18] = ["w", "w", "w", "w", "w"];
  // Black (seat 1) moves 23 -> 0, home board 0..5.
  points[5] = ["b", "b", "b", "b", "b"];
  points[7] = ["b", "b", "b"];
  points[12] = ["b", "b", "b", "b", "b"];
  points[23] = ["b", "b"];
  return { points, bar: { w: 0, b: 0 }, off: { w: 0, b: 0 } };
}

function createBoardFromPoints(pointsArr, bar, off) {
  const points = (pointsArr || []).map((n) => {
    const count = Math.abs(Number(n) || 0);
    const color = Number(n) > 0 ? "w" : "b";
    return new Array(count).fill(color);
  });
  while (points.length < 24) points.push([]);
  return {
    points: points.slice(0, 24),
    bar: { w: Number(bar && bar.w) || 0, b: Number(bar && bar.b) || 0 },
    off: { w: Number(off && off.w) || 0, b: Number(off && off.b) || 0 },
  };
}

function canLand(bg, color, to) {
  if (!Number.isInteger(to) || to < 0 || to > 23) return false;
  const st = bg.points[to];
  if (!st.length) return true;
  if (st[st.length - 1] === color) return true;
  return st.length === 1; // enemy blot can be hit
}

function isHomeReady(bg, color) {
  if (bg.bar[color] > 0) return false;
  const lo = color === "w" ? 18 : 0;
  const hi = color === "w" ? 23 : 5;
  for (let i = 0; i < 24; i++) {
    if (i >= lo && i <= hi) continue;
    const st = bg.points[i];
    if (st.length && st[st.length - 1] === color) return false;
  }
  return true;
}

function isHomeIndex(color, idx) {
  return color === "w" ? idx >= 18 && idx <= 23 : idx >= 0 && idx <= 5;
}

// Standard bear-off rule: exact die, or a larger die only for the checker
// that is furthest from the edge of the board.
function canBearOff(bg, color, idx, die) {
  if (!isHomeReady(bg, color)) return false;
  if (!Number.isInteger(idx) || idx < 0 || idx > 23) return false;
  const st = bg.points[idx];
  if (!st.length || st[st.length - 1] !== color) return false;
  const need = color === "w" ? 24 - idx : idx + 1;
  if (die === need) return true;
  if (die < need) return false;
  if (color === "w") {
    for (let i = 18; i < idx; i++) {
      const s = bg.points[i];
      if (s.length && s[s.length - 1] === "w") return false;
    }
    return true;
  }
  for (let i = idx + 1; i <= 5; i++) {
    const s = bg.points[i];
    if (s.length && s[s.length - 1] === "b") return false;
  }
  return true;
}

function rawLegalMoves(bg, color, diceList) {
  const moves = [];
  const dice = Array.isArray(diceList) ? diceList : [];
  if (!dice.length) return moves;
  const uniqDice = Array.from(new Set(dice)).sort((a, b) => a - b);
  if (bg.bar[color] > 0) {
    // Checkers on the bar must re-enter first.
    for (const die of uniqDice) {
      const to = color === "w" ? die - 1 : 24 - die;
      if (canLand(bg, color, to)) moves.push({ from: "bar", to, die });
    }
    return moves;
  }
  const seen = new Set();
  for (let i = 0; i < 24; i++) {
    const st = bg.points[i];
    if (!st.length || st[st.length - 1] !== color) continue;
    for (const die of uniqDice) {
      const to = color === "w" ? i + die : i - die;
      if (to >= 0 && to <= 23) {
        if (canLand(bg, color, to)) {
          const key = `${i}>${to}`;
          if (!seen.has(key)) {
            seen.add(key);
            moves.push({ from: i, to, die });
          }
        }
      } else if (canBearOff(bg, color, i, die)) {
        const key = `${i}>off`;
        if (!seen.has(key)) {
          seen.add(key);
          moves.push({ from: i, to: "off", die });
        }
      }
    }
  }
  return moves;
}

function cloneBgForSearch(bg) {
  return {
    points: bg.points.map((st) => st.slice()),
    bar: { w: bg.bar.w, b: bg.bar.b },
    off: { w: bg.off.w, b: bg.off.b },
    dice: [],
    movesCount: 0,
  };
}

function canPlayDiceSequence(bg, color, diceLeft) {
  if (!diceLeft.length) return true;
  const moves = rawLegalMoves(bg, color, diceLeft);
  for (const mv of moves) {
    const die = Number(mv.die);
    const nb = cloneBgForSearch(bg);
    const res = applyMoveCore(nb, color, mv, die);
    if (!res.ok) continue;
    if (res.win) return true;
    const rest = diceLeft.slice();
    rest.splice(rest.indexOf(die), 1);
    if (canPlayDiceSequence(nb, color, rest)) return true;
  }
  return false;
}

// Standard dice-use obligation: both dice must be played when possible; when only
// one die can be played, the larger one must be used (if it is playable).
function getLegalMoves(bg, color) {
  const dice = Array.isArray(bg.dice) ? bg.dice : [];
  if (!dice.length) return [];
  const moves = rawLegalMoves(bg, color, dice);
  if (moves.length <= 1) return moves;
  if (canPlayDiceSequence(bg, color, dice.slice())) return moves;
  const uniqDice = Array.from(new Set(dice)).sort((a, b) => a - b);
  if (uniqDice.length > 1) {
    const maxDie = uniqDice[uniqDice.length - 1];
    const larger = moves.filter((m) => m.die === maxDie);
    if (larger.length) return larger;
  }
  return moves;
}

function hasAnyLegalMove(bg, color) {
  return getLegalMoves(bg, color).length > 0;
}

function passTurn(bg) {
  bg.turn = otherColor(bg.turn);
  bg.roll = null;
  bg.dice = [];
}

function rollFor(bg) {
  const d1 = 1 + crypto.randomInt(0, 6);
  const d2 = 1 + crypto.randomInt(0, 6);
  bg.roll = [d1, d2];
  bg.dice = d1 === d2 ? [d1, d1, d1, d1] : [d1, d2];
  const passed = !hasAnyLegalMove(bg, bg.turn);
  if (passed) passTurn(bg);
  return { roll: [d1, d2], passed, doubles: d1 === d2 };
}

function findMove(bg, color, from, to) {
  const legal = getLegalMoves(bg, color);
  const normFrom = from === "bar" ? "bar" : Number(from);
  const normTo = to === "off" ? "off" : Number(to);
  const matches = legal.filter((m) => m.from === normFrom && m.to === normTo);
  if (!matches.length) return null;
  if (matches.length === 1) return matches[0];
  if (normTo === "off" && normFrom !== "bar") {
    const need = color === "w" ? 24 - normFrom : normFrom + 1;
    const exact = matches.find((m) => m.die === need);
    if (exact) return exact;
    return matches.slice().sort((a, b) => a.die - b.die)[0];
  }
  return matches[0];
}

function applyMoveCore(bg, color, mv, die) {
  const enemy = otherColor(color);
  let hit = false;
  if (mv.from === "bar") {
    if (!bg.bar[color]) return { ok: false };
    const to = Number(mv.to);
    if (!Number.isInteger(to) || to < 0 || to > 23) return { ok: false };
    if (to !== (color === "w" ? die - 1 : 24 - die)) return { ok: false };
    if (!canLand(bg, color, to)) return { ok: false };
    bg.bar[color] -= 1;
    if (bg.points[to].length === 1 && bg.points[to][0] === enemy) {
      bg.points[to] = [];
      bg.bar[enemy] += 1;
      hit = true;
    }
    bg.points[to].push(color);
  } else if (mv.to === "off") {
    const from = Number(mv.from);
    if (!Number.isInteger(from) || from < 0 || from > 23) return { ok: false };
    const st = bg.points[from];
    if (!st.length || st[st.length - 1] !== color) return { ok: false };
    if (!canBearOff(bg, color, from, die)) return { ok: false };
    st.pop();
    bg.off[color] += 1;
  } else {
    const from = Number(mv.from);
    const to = Number(mv.to);
    if (!Number.isInteger(from) || !Number.isInteger(to) || to < 0 || to > 23) return { ok: false };
    const st = bg.points[from];
    if (!st.length || st[st.length - 1] !== color) return { ok: false };
    const dist = color === "w" ? to - from : from - to;
    if (dist !== die) return { ok: false };
    if (!canLand(bg, color, to)) return { ok: false };
    st.pop();
    if (bg.points[to].length === 1 && bg.points[to][0] === enemy) {
      bg.points[to] = [];
      bg.bar[enemy] += 1;
      hit = true;
    }
    bg.points[to].push(color);
  }
  bg.movesCount = (bg.movesCount || 0) + 1;
  bg.lastMove = { from: mv.from, to: mv.to, die, hit, color };
  const win = (Number(bg.off && bg.off[color]) || 0) >= 15;
  return { ok: true, die, hit, win };
}

function applyMove(bg, color, mv) {
  if (!bg || !mv || bg.cancelled) return { ok: false };
  const die = Number(mv.die);
  if (!Number.isInteger(die) || die < 1 || die > 6) return { ok: false };
  const dieIdx = Array.isArray(bg.dice) ? bg.dice.indexOf(die) : -1;
  if (dieIdx === -1) return { ok: false };
  const res = applyMoveCore(bg, color, mv, die);
  if (!res.ok) return { ok: false };
  bg.dice.splice(dieIdx, 1);
  if (res.win) return { ok: true, die, hit: res.hit, win: true, passed: false };
  let passed = false;
  if (bg.dice.length === 0 || !hasAnyLegalMove(bg, color)) {
    passTurn(bg);
    passed = true;
  }
  return { ok: true, die, hit: res.hit, win: false, passed };
}

// ---------------------------------------------------------------------------
// AI heuristics (ported from the client-side source, made server-side)
// ---------------------------------------------------------------------------

function shotsOpponentHasOn(bg, color, targetIndex) {
  const enemy = otherColor(color);
  let shots = 0;
  for (let d = 1; d <= 6; d++) {
    const from = color === "w" ? targetIndex + d : targetIndex - d;
    if (from < 0 || from > 23) continue;
    const st = bg.points[from];
    if (st.length && st[st.length - 1] === enemy) shots++;
  }
  return shots;
}

function anyContactExists(bg) {
  let minWhite = 24;
  let maxBlack = -1;
  for (let i = 0; i < 24; i++) {
    const st = bg.points[i];
    if (!st.length) continue;
    const top = st[st.length - 1];
    if (top === "w") minWhite = Math.min(minWhite, i);
    else maxBlack = Math.max(maxBlack, i);
  }
  return !(minWhite > maxBlack);
}

function phaseWeights(bg, difficulty) {
  const race = !anyContactExists(bg);
  const w = {
    progress: race ? 5 : 3,
    makePoint: race ? 1 : 8,
    hit: race ? 1 : 35,
    blotSrc: race ? -2 : -10,
    blotDst: race ? -4 : -8,
    shots: race ? -1 : -4,
    homePref: race ? 8 : 3,
    bearoffBias: race ? 10 : 4,
  };
  if (difficulty === "medium") {
    w.hit *= 0.8;
    w.shots *= 1.2;
    w.blotDst *= 1.2;
    w.homePref *= 1.2;
    w.bearoffBias *= 1.1;
  } else if (difficulty === "hard") {
    w.hit *= 0.7;
    w.shots *= 1.4;
    w.blotDst *= 1.4;
    w.progress *= 1.1;
    w.bearoffBias *= 1.25;
  } else if (difficulty === "brutal") {
    w.hit *= 0.6;
    w.shots *= 1.6;
    w.blotDst *= 1.6;
    w.progress *= 1.2;
    w.bearoffBias *= 1.35;
    w.makePoint *= 1.1;
  }
  return w;
}

function evaluateMove(bg, color, mv, w) {
  const enemy = otherColor(color);
  let score = 0;
  if (mv.to === "off") {
    score += 60 + w.bearoffBias * 2 + (color === "w" ? Number(mv.from) - 18 : 5 - Number(mv.from)) * 0.5;
    return score;
  }
  const to = Number(mv.to);
  const dest = bg.points[to];
  if (mv.from === "bar") {
    score += (color === "w" ? to : 23 - to) * w.progress;
  } else {
    const from = Number(mv.from);
    const src = bg.points[from];
    score += (color === "w" ? to - from : from - to) * w.progress;
    const srcAfter = src.length - 1;
    if (srcAfter === 1) {
      const shots = shotsOpponentHasOn(bg, color, from);
      if (isHomeIndex(color, from)) score += w.blotSrc * 1.6 + w.shots * shots;
      else score += w.blotSrc + w.shots * (shots * 0.5);
    } else if (srcAfter === 0) {
      score -= 1;
    }
  }
  if (dest.length === 1 && dest[0] === enemy) score += w.hit;
  if (dest.length >= 1 && dest[dest.length - 1] === color) score += w.makePoint;
  if (dest.length === 0) {
    const shots = shotsOpponentHasOn(bg, color, to);
    if (isHomeIndex(color, to)) score += w.blotDst + w.shots * shots - 6;
    else score += w.blotDst * 0.8 + w.shots * (shots * 0.6);
  }
  if (isHomeReady(bg, color)) {
    if (isHomeIndex(color, to)) score += w.homePref;
    score += (color === "w" ? to - 18 : 5 - to) * w.bearoffBias * 0.2;
  }
  return score;
}

function chooseBotMove(bg, color, difficulty) {
  const moves = getLegalMoves(bg, color);
  if (!moves.length) return null;
  const diff = BG_BOT_DIFFICULTIES.includes(difficulty) ? difficulty : "medium";
  if (diff === "easy" && crypto.randomInt(0, 100) < 45) {
    const off = moves.filter((m) => m.to === "off");
    if (off.length && crypto.randomInt(0, 100) < 70) return off[crypto.randomInt(0, off.length)];
    return moves[crypto.randomInt(0, moves.length)];
  }
  const w = phaseWeights(bg, diff);
  const noise = diff === "easy" || diff === "medium" ? 1.6 : diff === "hard" ? 0.5 : 0;
  let best = moves[0];
  let bestScore = -Infinity;
  for (const mv of moves) {
    let sc = evaluateMove(bg, color, mv, w);
    if (noise) sc += (crypto.randomInt(0, 1000) / 1000) * noise;
    if (sc > bestScore) {
      bestScore = sc;
      best = mv;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

function normalizeBackgammonConfig(raw, base) {
  const r = raw && typeof raw === "object" ? raw : {};
  const b = base && typeof base === "object" ? base : {};
  const pickBool = (key) => {
    if (typeof r[key] === "boolean") return r[key];
    if (typeof b[key] === "boolean") return b[key];
    return BG_DEFAULT_CONFIG[key];
  };
  const rawTurn = r.turnSec != null ? Number(r.turnSec) : Number(b.turnSec);
  const turnSec = Number.isFinite(rawTurn)
    ? Math.max(BG_TURN_SEC_MIN, Math.min(BG_TURN_SEC_MAX, Math.round(rawTurn)))
    : BG_TURN_SEC;
  const rawDiff = String(
    r.botDifficulty != null ? r.botDifficulty : b.botDifficulty != null ? b.botDifficulty : BG_DEFAULT_CONFIG.botDifficulty
  )
    .trim()
    .toLowerCase();
  const botDifficulty = BG_BOT_DIFFICULTIES.includes(rawDiff) ? rawDiff : BG_DEFAULT_CONFIG.botDifficulty;
  return {
    turnSec,
    botDifficulty,
    gammonEnabled: pickBool("gammonEnabled"),
    cubeEnabled: pickBool("cubeEnabled"),
  };
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

function createBackgammonEngine(deps) {
  const OPEN = deps.OPEN;
  const normalizeKey = (v) => deps.normalizeUserKey(v);

  function isOpenWs(ws) {
    return Boolean(ws && ws.readyState === OPEN);
  }

  function sendState(room, host) {
    try {
      deps.broadcastMatchState(room, host);
    } catch (err) {
      if (deps.logError) deps.logError(err);
    }
  }

  function clearActorTimers(match) {
    if (!match) return;
    if (match.botTimer) {
      try {
        clearTimeout(match.botTimer);
      } catch (_) {}
      match.botTimer = null;
    }
    if (match.turnTimer) {
      try {
        clearTimeout(match.turnTimer);
      } catch (_) {}
      match.turnTimer = null;
    }
  }

  function clearTimers(match) {
    clearActorTimers(match);
  }

  function pickBotNames(count, excludeNames) {
    const used = new Set((excludeNames || []).map((n) => normalizeKey(n)));
    const pool = BG_BOT_NAME_POOL.filter((n) => !used.has(normalizeKey(n)));
    for (let i = pool.length - 1; i > 0; i--) {
      const j = crypto.randomInt(0, i + 1);
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    const out = [];
    for (let i = 0; i < count; i++) {
      let name = pool[i] || `بات نرد ${i + 1}`;
      let suffix = 2;
      while (used.has(normalizeKey(name))) name = `${pool[i] || `بات نرد ${i + 1}`} ${suffix++}`;
      used.add(normalizeKey(name));
      out.push(name);
    }
    return out;
  }

  function buildSeatsAndFill(host, config, aiRoom) {
    const N = 2;
    const humans = (host.players || []).filter((p) => {
      if (!p) return false;
      const s = Number(p.seat);
      return Number.isInteger(s) && s >= 0 && s < N;
    });
    const seats = new Array(N).fill(null);
    for (const p of humans) {
      const s = Number(p.seat);
      if (seats[s]) continue;
      seats[s] = {
        seat: s,
        name: String(p.name || `بازیکن ${s + 1}`),
        isBot: false,
        isAdmin: Boolean(deps.isAdminUser(p.name)),
        ws: p.ws || null,
        left: false,
        botDifficulty: null,
      };
    }
    if (!aiRoom) {
      const filled = seats.every(Boolean);
      if (!filled || humans.length !== N) {
        return {
          ok: false,
          code: "BG_NEEDS_PLAYERS",
          message: "برای شروع تخته نرد دونفره باید هر دو صندلی با بازیکن واقعی پر شود؛ برای بازی با بات از میز AI استفاده کن.",
        };
      }
    }
    const allReady = humans.length > 0 && humans.every((p) => Boolean(p.ready));
    if (!allReady) {
      return {
        ok: false,
        code: "BG_NOT_READY",
        message: "همهٔ بازیکنان داخل میز باید ابتدا «آماده‌ام» را بزنند.",
      };
    }
    const botSeats = [];
    const botNames = [];
    if (aiRoom) {
      if (!humans.length) {
        return {
          ok: false,
          code: "BG_NEEDS_PLAYERS",
          message: "برای شروع بازی حداقل یک بازیکن باید داخل میز باشد.",
        };
      }
      const freeSeats = [];
      for (let s = 0; s < N; s++) if (!seats[s]) freeSeats.push(s);
      if (freeSeats.length) {
        const names = pickBotNames(freeSeats.length, humans.map((p) => p.name));
        freeSeats.forEach((s, idx) => {
          const botName = names[idx] || `بات نرد ${idx + 1}`;
          seats[s] = {
            seat: s,
            name: botName,
            isBot: true,
            isAdmin: false,
            ws: null,
            left: false,
            botDifficulty: config.botDifficulty,
          };
          botSeats.push(s);
          botNames.push(botName);
        });
      }
    }
    return { ok: true, seats, botSeats, botNames };
  }

  function createBgState() {
    const board = createInitialBoard();
    return {
      points: board.points,
      bar: board.bar,
      off: board.off,
      turn: crypto.randomInt(0, 2) === 0 ? "w" : "b",
      dice: [],
      roll: null,
      cubeValue: 1,
      cubeOwner: null,
      pendingDouble: null,
      movesCount: 0,
      lastMove: null,
      awarded: false,
      finalizing: false,
      cancelled: false,
      results: null,
      winnerColor: null,
      reason: null,
    };
  }

  function describeMove(name, mv, res) {
    if (mv.to === "off") {
      return `${name} با تاس ${faNum(res.die)} یک مهره را از زمین خارج کرد.${res.win ? " بازی تمام شد!" : ""}`;
    }
    if (mv.from === "bar") {
      return `${name} مهره را از بار با تاس ${faNum(res.die)} وارد زمین کرد.${res.hit ? " مهره حریف را زد!" : ""}`;
    }
    return `${name} با تاس ${faNum(res.die)} مهره را جابه‌جا کرد.${res.hit ? " مهره حریف را زد!" : ""}`;
  }

  function sendMatchStart(room, host, match) {
    const totalBots = match.seats.filter((s) => s.isBot).length;
    const base = {
      type: "MATCH_START",
      roomId: room.id,
      hostCode: host.code,
      game: "backgammon",
      aiMode: totalBots > 0,
      aiRoom: Boolean(match.aiRoom),
      bots: totalBots,
      aiNames: match.seats.filter((s) => s.isBot).map((s) => s.name),
      targetScore: 0,
      turnSec: match.config.turnSec,
      specials: null,
      backgammonConfig: Object.assign({}, match.config),
    };
    for (const p of host.players || []) {
      deps.send(p.ws, Object.assign({}, base, { role: "player", seat: Number(p.seat) }));
    }
    for (const obs of host.observers || []) {
      deps.send(obs.ws, Object.assign({}, base, { role: "observer", seat: -1 }));
    }
  }

  function getMatchSeat(match, color) {
    return match.seats[colorToSeat(color)] || null;
  }

  function canOfferDouble(bg, color, config) {
    if (!config || !config.cubeEnabled) return false;
    if (bg.pendingDouble) return false;
    if (bg.roll != null || (Array.isArray(bg.dice) && bg.dice.length)) return false;
    if (bg.cubeValue >= BG_MAX_CUBE) return false;
    if (bg.cubeOwner && bg.cubeOwner !== color) return false;
    return true;
  }

  function driveMatch(room, host, match) {
    if (!match || host.match !== match) return;
    const bg = match.bg;
    if (!bg || bg.cancelled || match.phase !== "playing") {
      match.turnDeadline = 0;
      sendState(room, host);
      return;
    }
    clearActorTimers(match);
    const actorColor = bg.pendingDouble ? otherColor(bg.pendingDouble.by) : bg.turn;
    const actorSeat = getMatchSeat(match, actorColor);
    const sec = Number(match.config.turnSec) || BG_TURN_SEC;
    if (actorSeat && actorSeat.isBot) {
      match.turnDeadline = 0;
      sendState(room, host);
      match.botTimer = setTimeout(() => {
        match.botTimer = null;
        try {
          runBotStep(room, host, match);
        } catch (err) {
          if (deps.logError) deps.logError(err);
        }
      }, 750 + crypto.randomInt(0, 400));
    } else if (actorSeat && !actorSeat.left) {
      match.turnDeadline = Date.now() + sec * 1000;
      sendState(room, host);
      match.turnTimer = setTimeout(() => {
        match.turnTimer = null;
        try {
          handleHumanTimeout(room, host, match);
        } catch (err) {
          if (deps.logError) deps.logError(err);
        }
      }, sec * 1000);
    } else {
      match.turnDeadline = 0;
      sendState(room, host);
    }
  }

  function acceptDoubleInternal(room, host, match, responderColor, responderName) {
    const bg = match.bg;
    const p = bg.pendingDouble;
    if (!p) return;
    bg.cubeValue = Math.min(BG_MAX_CUBE, Number(p.value) || bg.cubeValue * 2);
    bg.cubeOwner = responderColor;
    bg.pendingDouble = null;
    const seat = getMatchSeat(match, responderColor);
    match.statusText = `${responderName || (seat && seat.name) || "بازیکن"} پیشنهاد دوبرابر را پذیرفت؛ امتیاز این دست ×${faNum(
      bg.cubeValue
    )} شد.`;
    driveMatch(room, host, match);
  }

  function declineDoubleInternal(room, host, match, responderColor, responderName) {
    const bg = match.bg;
    const p = bg.pendingDouble;
    if (!p) return;
    const winnerColor = p.by;
    bg.pendingDouble = null;
    const seat = getMatchSeat(match, responderColor);
    const name = responderName || (seat && seat.name) || "بازیکن";
    match.statusText = `${name} پیشنهاد دوبرابر را رد کرد و دست را واگذار کرد.`;
    finalizeMatch(room, host, match, { winnerColor, reason: "resign" }).catch((err) => {
      if (deps.logError) deps.logError(err);
    });
  }

  function runBotStep(room, host, match) {
    if (!match || host.match !== match || match.phase !== "playing") return;
    const bg = match.bg;
    if (!bg || bg.cancelled || bg.awarded || bg.finalizing) return;
    const config = match.config || BG_DEFAULT_CONFIG;

    if (bg.pendingDouble) {
      const responderColor = otherColor(bg.pendingDouble.by);
      const responderSeat = getMatchSeat(match, responderColor);
      if (!responderSeat || !responderSeat.isBot) {
        driveMatch(room, host, match);
        return;
      }
      const value = Number(bg.pendingDouble.value) || bg.cubeValue * 2;
      const accept = value <= 4 && crypto.randomInt(0, 100) < 72;
      if (accept) acceptDoubleInternal(room, host, match, responderColor, responderSeat.name);
      else declineDoubleInternal(room, host, match, responderColor, responderSeat.name);
      return;
    }

    const botColor = bg.turn;
    const botSeat = getMatchSeat(match, botColor);
    if (!botSeat || !botSeat.isBot) {
      driveMatch(room, host, match);
      return;
    }
    const difficulty = config.botDifficulty || "medium";

    if (bg.roll == null && bg.dice.length === 0) {
      if (canOfferDouble(bg, botColor, config) && bg.cubeValue <= 2 && crypto.randomInt(0, 100) < 16) {
        bg.pendingDouble = { by: botColor, value: bg.cubeValue * 2 };
        match.statusText = `${botSeat.name} پیشنهاد دوبرابر کردن امتیاز (×${faNum(bg.pendingDouble.value)}) را داد؛ منتظر پاسخ شما...`;
        driveMatch(room, host, match);
        return;
      }
      const rolled = rollFor(bg);
      if (rolled.passed) {
        match.statusText = `${botSeat.name} تاس ${faNum(rolled.roll[0])} و ${faNum(rolled.roll[1])} را آورد ولی حرکتی ممکن نبود؛ نوبت عوض شد.`;
      } else {
        match.statusText = `${botSeat.name} تاس ریخت: ${faNum(rolled.roll[0])} و ${faNum(rolled.roll[1])}${
          rolled.doubles ? " (دابل!)" : ""
        }`;
      }
      driveMatch(room, host, match);
      return;
    }

    const mv = chooseBotMove(bg, botColor, difficulty);
    if (!mv) {
      passTurn(bg);
      driveMatch(room, host, match);
      return;
    }
    const res = applyMove(bg, botColor, mv);
    if (!res.ok) {
      passTurn(bg);
      driveMatch(room, host, match);
      return;
    }
    match.statusText = describeMove(botSeat.name, mv, res);
    if (res.win) {
      finalizeMatch(room, host, match, { winnerColor: botColor, reason: "bearoff" }).catch((err) => {
        if (deps.logError) deps.logError(err);
      });
      return;
    }
    driveMatch(room, host, match);
  }

  function handleHumanTimeout(room, host, match) {
    if (!match || host.match !== match || match.phase !== "playing") return;
    const bg = match.bg;
    if (!bg || bg.cancelled || bg.awarded || bg.finalizing) return;

    if (bg.pendingDouble) {
      const responderColor = otherColor(bg.pendingDouble.by);
      const seat = getMatchSeat(match, responderColor);
      if (seat && !seat.isBot && !seat.left) {
        declineDoubleInternal(room, host, match, responderColor, seat.name);
        return;
      }
    }

    const color = bg.turn;
    const seat = getMatchSeat(match, color);
    if (!seat || seat.isBot || seat.left) {
      driveMatch(room, host, match);
      return;
    }

    if (bg.roll == null || bg.dice.length === 0) {
      const rolled = rollFor(bg);
      if (rolled.passed) {
        match.statusText = `زمان نوبت ${seat.name} تمام شد؛ تاس ${faNum(rolled.roll[0])} و ${faNum(
          rolled.roll[1]
        )} را آورد ولی حرکتی ممکن نبود و نوبت عوض شد.`;
        driveMatch(room, host, match);
        return;
      }
    }

    let guard = 0;
    while (match.phase === "playing" && !bg.cancelled && bg.turn === color && bg.dice.length > 0 && guard++ < 8) {
      const mv = chooseBotMove(bg, color, "medium");
      if (!mv) {
        passTurn(bg);
        break;
      }
      const res = applyMove(bg, color, mv);
      if (!res.ok) {
        passTurn(bg);
        break;
      }
      if (res.win) {
        match.statusText = `زمان نوبت ${seat.name} تمام شد و حرکت خودکار او بازی را برد.`;
        finalizeMatch(room, host, match, { winnerColor: color, reason: "bearoff" }).catch((err) => {
          if (deps.logError) deps.logError(err);
        });
        return;
      }
    }
    match.statusText = `زمان نوبت ${seat.name} تمام شد؛ حرکت خودکار انجام شد.`;
    driveMatch(room, host, match);
  }

  function startHostMatch(room, host, msg = {}, opts = {}) {
    if (!room || !host || host.game !== "backgammon") {
      return { ok: false, code: "BG_HOST_NOT_FOUND", message: "میز تخته نرد پیدا نشد." };
    }
    deps.cancelHostCleanup(room, host.code);
    const aiRoom = Boolean(opts.aiRoom);
    const forceNew = Boolean(opts.forceNew || msg.forceNew);
    const config = normalizeBackgammonConfig(
      Object.assign({}, host.backgammonConfig || {}, msg || {}),
      host.backgammonConfig || {}
    );
    host.backgammonConfig = config;
    if (!Array.isArray(host.players)) host.players = [];

    if (host.match && host.match.phase !== "ended") {
      if (!forceNew) {
        sendState(room, host);
        return { ok: true, match: host.match, reused: true };
      }
      if (host.match.bg) {
        host.match.bg.cancelled = true;
        clearTimers(host.match);
      }
    }

    const built = buildSeatsAndFill(host, config, aiRoom);
    if (!built.ok) return built;

    host.maxPlayers = 2;
    host.botSeats = built.botSeats.slice();
    host.botCount = built.botSeats.length;
    host.botNames = built.botNames.slice();
    host.isAiHost = aiRoom;
    host.humanSlots = Math.max(1, 2 - built.botSeats.length);

    const now = Date.now();
    const bg = createBgState();
    const match = {
      game: "backgammon",
      phase: "playing",
      createdAt: now,
      targetScore: 0,
      turnSec: config.turnSec,
      turnDeadline: 0,
      specials: null,
      seats: built.seats,
      aiRoom,
      config: Object.assign({}, config),
      bg,
      cancelVotes: new Set(),
      xpSummary: null,
      penaltyAppliedOnce: false,
      botTimer: null,
      turnTimer: null,
      lastBroadcastBytes: 0,
      statusText: `بازی شروع شد؛ نوبت ${bg.turn === "w" ? "سفید" : "سیاه"} است.`,
    };
    host.match = match;

    sendMatchStart(room, host, match);
    driveMatch(room, host, match);
    deps.broadcastRoomState(room);
    return { ok: true, match };
  }

  function applyHumanAction(room, host, seatIndex, action) {
    const match = host && host.match;
    if (!match || match.game !== "backgammon" || match.phase !== "playing") {
      return { ok: false, code: "BG_NOT_PLAYING", message: "بازی در جریان نیست." };
    }
    const bg = match.bg;
    if (!bg || bg.cancelled || bg.awarded || bg.finalizing) {
      return { ok: false, code: "BG_NOT_PLAYING", message: "بازی در جریان نیست." };
    }
    const seat = match.seats[seatIndex];
    if (!seat || seat.isBot || seat.left) {
      return { ok: false, code: "BG_NOT_SEATED", message: "شما بازیکن این میز نیستید." };
    }
    const color = seatIndex === 0 ? "w" : "b";
    const type = String((action && action.type) || "");
    const config = match.config || BG_DEFAULT_CONFIG;

    if (type === "roll") {
      if (bg.pendingDouble) return { ok: false, code: "BG_PENDING_DOUBLE", message: "منتظر پاسخ پیشنهاد دوبرابر بمان." };
      if (bg.turn !== color) return { ok: false, code: "BG_NOT_YOUR_TURN", message: "نوبت شما نیست." };
      if (bg.roll != null || bg.dice.length > 0) {
        return { ok: false, code: "BG_ALREADY_ROLLED", message: "تاس این نوبت را قبلاً ریخته‌اید." };
      }
      const rolled = rollFor(bg);
      match.statusText = rolled.passed
        ? `${seat.name} تاس ${faNum(rolled.roll[0])} و ${faNum(rolled.roll[1])} را آورد ولی حرکتی ممکن نبود؛ نوبت عوض شد.`
        : `${seat.name} تاس ریخت: ${faNum(rolled.roll[0])} و ${faNum(rolled.roll[1])}${rolled.doubles ? " (دابل!)" : ""}`;
      driveMatch(room, host, match);
      return { ok: true, roll: rolled.roll };
    }

    if (type === "move") {
      if (bg.pendingDouble) return { ok: false, code: "BG_PENDING_DOUBLE", message: "منتظر پاسخ پیشنهاد دوبرابر بمان." };
      if (bg.turn !== color) return { ok: false, code: "BG_NOT_YOUR_TURN", message: "نوبت شما نیست." };
      if (bg.roll == null || bg.dice.length === 0) return { ok: false, code: "BG_NO_DICE", message: "اول تاس بریز." };
      const from = action.from === "bar" ? "bar" : Number(action.from);
      const to = action.to === "off" ? "off" : Number(action.to);
      const mv = findMove(bg, color, from, to);
      if (!mv) return { ok: false, code: "BG_ILLEGAL_MOVE", message: "این حرکت مجاز نیست." };
      const res = applyMove(bg, color, mv);
      if (!res.ok) return { ok: false, code: "BG_ILLEGAL_MOVE", message: "این حرکت مجاز نیست." };
      match.statusText = describeMove(seat.name, mv, res);
      if (res.win) {
        finalizeMatch(room, host, match, { winnerColor: color, reason: "bearoff" }).catch((err) => {
          if (deps.logError) deps.logError(err);
        });
        return { ok: true, win: true };
      }
      driveMatch(room, host, match);
      return { ok: true };
    }

    if (type === "offer_double") {
      if (!config.cubeEnabled) return { ok: false, code: "BG_CUBE_OFF", message: "دابلینگ کیوب در این میز فعال نیست." };
      if (bg.pendingDouble) return { ok: false, code: "BG_PENDING_DOUBLE", message: "یک پیشنهاد دوبرابر در جریان است." };
      if (bg.turn !== color) return { ok: false, code: "BG_NOT_YOUR_TURN", message: "نوبت شما نیست." };
      if (bg.roll != null || bg.dice.length > 0) {
        return { ok: false, code: "BG_ALREADY_ROLLED", message: "فقط قبل از ریختن تاس می‌توان پیشنهاد دوبرابر داد." };
      }
      if (!canOfferDouble(bg, color, config)) {
        return { ok: false, code: "BG_CUBE_LOCKED", message: "الان امکان دوبرابر کردن امتیاز نیست." };
      }
      bg.pendingDouble = { by: color, value: bg.cubeValue * 2 };
      match.statusText = `${seat.name} پیشنهاد دوبرابر کردن امتیاز (×${faNum(bg.pendingDouble.value)}) را داد؛ منتظر پاسخ حریف...`;
      driveMatch(room, host, match);
      return { ok: true };
    }

    if (type === "accept_double") {
      if (!bg.pendingDouble) return { ok: false, code: "BG_NO_PENDING_DOUBLE", message: "پیشنهاد دوبرابری وجود ندارد." };
      if (bg.pendingDouble.by === color) return { ok: false, code: "BG_NOT_RESPONDER", message: "شما پیشنهاددهنده هستید." };
      acceptDoubleInternal(room, host, match, color, seat.name);
      return { ok: true };
    }

    if (type === "decline_double") {
      if (!bg.pendingDouble) return { ok: false, code: "BG_NO_PENDING_DOUBLE", message: "پیشنهاد دوبرابری وجود ندارد." };
      if (bg.pendingDouble.by === color) return { ok: false, code: "BG_NOT_RESPONDER", message: "شما پیشنهاددهنده هستید." };
      declineDoubleInternal(room, host, match, color, seat.name);
      return { ok: true };
    }

    return { ok: false, code: "BG_UNKNOWN_ACTION", message: "درخواست نامعتبر است." };
  }

  async function finalizeMatch(room, host, match, outcome = {}) {
    if (!match || match.game !== "backgammon" || !match.bg) return;
    const bg = match.bg;
    if (bg.finalizing || bg.awarded) return;
    if (bg.cancelled) return;
    bg.finalizing = true;
    clearTimers(match);

    const config = match.config || BG_DEFAULT_CONFIG;
    const winnerColor = outcome.winnerColor === "b" ? "b" : "w";
    const reason = String(outcome.reason || "bearoff");
    const winnerSeat = colorToSeat(winnerColor);
    const loserColor = otherColor(winnerColor);
    const loserSeat = colorToSeat(loserColor);
    const cubeValue = Math.max(1, Math.min(BG_MAX_CUBE, Number(bg.cubeValue) || 1));
    const loserOff = Number(bg.off[loserColor]) || 0;
    const loserBar = Number(bg.bar[loserColor]) || 0;
    let loserInWinnerHome = false;
    for (let i = 0; i < 24; i++) {
      if (!isHomeIndex(winnerColor, i)) continue;
      const stp = bg.points[i];
      if (stp.length && stp[stp.length - 1] === loserColor) {
        loserInWinnerHome = true;
        break;
      }
    }
    const gammon = Boolean(config.gammonEnabled) && reason === "bearoff" && loserOff === 0;
    const backgammon = gammon && (loserBar > 0 || loserInWinnerHome);
    const multiplier = cubeValue * (backgammon ? 3 : gammon ? 2 : 1);
    const aiRoom = Boolean(match.aiRoom);
    // Anti-abuse: PvP rewards need at least two distinct human participants.
    const humanKeys = new Set(
      match.seats
        .filter((s) => s && !s.isBot)
        .map((s) => normalizeKey(s.name))
        .filter(Boolean)
    );
    const rewardsApplied = !aiRoom && humanKeys.size >= 2;
    const winPoints = BG_LADDER_WIN * multiplier;
    const lossPoints = BG_LADDER_LOSS * multiplier;

    const perSeat = match.seats.map((s) => {
      const isWinner = s.seat === winnerSeat;
      const isBot = Boolean(s.isBot);
      let ladderDelta = 0;
      let xpDelta = 0;
      if (rewardsApplied && !isBot) {
        ladderDelta = isWinner ? winPoints : lossPoints;
        xpDelta = isWinner ? BG_XP_WIN : BG_XP_LOSS;
      }
      return {
        seat: s.seat,
        name: s.name,
        color: s.seat === 0 ? "w" : "b",
        isBot,
        isAdmin: Boolean(s.isAdmin),
        left: Boolean(s.left),
        won: isWinner,
        ladderDelta,
        ladderPoints: null,
        xpDelta,
        xpAwarded: 0,
        level: null,
        xp: null,
        nextLevelXp: null,
        xpPct: null,
        levelBefore: null,
        xpBefore: null,
        uid: null,
        isGuest: false,
        checkersOff: Number(bg.off[s.seat === 0 ? "w" : "b"]) || 0,
      };
    });

    if (!aiRoom) {
      try {
        await deps.withUsersLock(() => {
          const store = deps.loadUsersStore();
          let changed = false;
          for (const row of perSeat) {
            if (row.isBot) continue;
            const key = normalizeKey(row.name);
            const user = store.users ? store.users[key] : null;
            if (user) {
              const ladders = deps.ensureUserGameLadders(user);
              const bl = ladders.backgammon;
              if (rewardsApplied) {
                bl.points = (Number(bl.points) || 1000) + row.ladderDelta;
                bl.wins = (Number(bl.wins) || 0) + (row.won ? 1 : 0);
                bl.losses = (Number(bl.losses) || 0) + (row.won ? 0 : 1);
                if (row.xpDelta > 0 && deps.applyXpGain) {
                  const beforeLevel = Math.max(1, Number(user.level) || 1);
                  const beforeXp = Math.max(0, Number(user.xp) || 0);
                  const updated = deps.applyXpGain(beforeLevel, beforeXp, row.xpDelta);
                  user.level = updated.level;
                  user.xp = updated.xp;
                  row.levelBefore = beforeLevel;
                  row.xpBefore = beforeXp;
                  row.level = updated.level;
                  row.xp = updated.xp;
                  row.nextLevelXp = updated.nextLevelXp;
                  row.xpPct = updated.xpPct;
                  row.xpAwarded = row.xpDelta;
                }
              }
              row.ladderPoints = bl.points;
              row.uid = user.uid ?? null;
              changed = true;
            } else {
              row.ladderPoints = rewardsApplied ? 1000 + row.ladderDelta : null;
              row.uid = "مهمان";
              row.isGuest = true;
            }
          }
          if (changed) deps.saveUsersStore(store);
        });
      } catch (err) {
        if (deps.logError) deps.logError(err);
      }
    }

    bg.awarded = true;
    bg.finalizing = false;
    bg.winnerColor = winnerColor;
    bg.reason = reason;
    match.phase = "ended";
    match.turnDeadline = 0;
    resetHostBots(host, match);

    const winnerRow = perSeat.find((r) => r.seat === winnerSeat);
    const winnerName = winnerRow ? winnerRow.name : winnerColor === "w" ? "سفید" : "سیاه";
    let message;
    if (aiRoom) {
      message = `${winnerName} برنده شد؛ بازی دوستانه با هوش مصنوعی بود و لدر و تجربه تغییری نکرد.`;
    } else if (backgammon) {
      message = `${winnerName} با مارس کامل / بک‌گیمون (×${faNum(multiplier)}) برنده شد!`;
    } else if (gammon) {
      message = `${winnerName} با مارش (×${faNum(multiplier)}) برنده شد!`;
    } else if (reason === "resign") {
      message = `${winnerName} برنده شد (حریف پیشنهاد دوبرابر را رد کرد).`;
    } else if (reason === "left") {
      message = `${winnerName} برنده شد (حریف بازی را ترک کرد).`;
    } else {
      message = `${winnerName} برنده شد!`;
    }
    match.statusText = "پایان بازی";
    bg.results = {
      finishedAt: Date.now(),
      winnerSeat,
      winnerColor,
      winnerName,
      loserSeat,
      reason,
      gammon,
      backgammon,
      cubeValue,
      multiplier,
      gammonEnabled: Boolean(config.gammonEnabled),
      cubeEnabled: Boolean(config.cubeEnabled),
      ladderApplied: rewardsApplied,
      ladderWin: rewardsApplied ? winPoints : 0,
      ladderLoss: rewardsApplied ? lossPoints : 0,
      xpApplied: rewardsApplied,
      xpWin: rewardsApplied ? BG_XP_WIN : 0,
      xpLoss: rewardsApplied ? BG_XP_LOSS : 0,
      rankings: perSeat.slice().sort((a, b) => (a.won === b.won ? a.seat - b.seat : a.won ? -1 : 1)),
      message,
    };
    sendState(room, host);
    deps.broadcastRoomState(room);
  }

  function forfeitSeat(room, host, name) {
    const match = host && host.match;
    if (!match || match.game !== "backgammon" || match.phase === "ended") return false;
    const bg = match.bg;
    if (!bg || bg.cancelled || bg.awarded || bg.finalizing) return false;
    const key = normalizeKey(name);
    const seat = match.seats.find((s) => s && !s.isBot && normalizeKey(s.name) === key);
    if (!seat || seat.left) return false;
    seat.left = true;
    seat.ws = null;
    if (Array.isArray(host.players)) {
      host.players = host.players.filter(
        (p) => !(p && Number(p.seat) === seat.seat && normalizeKey(p.name) === key)
      );
    }
    const leaverColor = seat.seat === 0 ? "w" : "b";
    finalizeMatch(room, host, match, { winnerColor: otherColor(leaverColor), reason: "left" }).catch((err) => {
      if (deps.logError) deps.logError(err);
    });
    return true;
  }

  function cancelMatch(match) {
    if (!match || match.game !== "backgammon" || !match.bg) return;
    match.bg.cancelled = true;
    clearTimers(match);
  }

  function resetHostBots(host, match) {
    if (!host) return;
    host.botSeats = [];
    host.botCount = 0;
    host.botNames = [];
    host.humanSlots = Math.max(1, Number(host.maxPlayers) || 2);
  }

  function resetHostAfterCancel(host, match) {
    resetHostBots(host, match);
  }

  function refreshSeats(host) {
    const match = host && host.match;
    if (!match || match.game !== "backgammon") return;
    const players = Array.isArray(host.players) ? host.players : [];
    for (const s of match.seats) {
      if (s.isBot) continue;
      const player =
        players.find((p) => Number(p.seat) === s.seat && normalizeKey(p.name) === normalizeKey(s.name)) ||
        players.find((p) => Number(p.seat) === s.seat);
      s.ws = player ? player.ws || null : null;
      if (player) s.name = player.name;
      s.isAdmin = Boolean(deps.isAdminUser(s.name));
    }
  }

  function applyHostConfig(room, host, config) {
    if (!host || host.game !== "backgammon") return;
    const cfg = normalizeBackgammonConfig(config, host.backgammonConfig || {});
    host.backgammonConfig = cfg;
    host.maxPlayers = 2;
    host.botSeats = [];
    host.botCount = 0;
    host.botNames = [];
    host.humanSlots = 2;
    return cfg;
  }

  function buildSeatsPublic(match) {
    return match.seats.map((s) => ({
      seat: s.seat,
      name: s.name,
      color: s.seat === 0 ? "w" : "b",
      isBot: Boolean(s.isBot),
      isAdmin: Boolean(s.isAdmin),
      connected: s.isBot ? true : isOpenWs(s.ws),
      left: Boolean(s.left),
    }));
  }

  function cancelVotesRequired() {
    return 2;
  }

  function publicPayload(room, host, seatIndex, role = "player") {
    const match = host.match;
    const bg = match.bg;
    const config = match.config || BG_DEFAULT_CONFIG;
    const isObserver = role === "observer" || Number(seatIndex) < 0;
    const mySeat = isObserver ? -1 : Number(seatIndex);
    const myColor = mySeat === 0 ? "w" : mySeat === 1 ? "b" : null;
    const now = Date.now();
    const playing = match.phase === "playing";
    const pending = bg.pendingDouble || null;
    const legalMoves =
      playing && !pending && myColor && bg.turn === myColor && bg.dice.length > 0
        ? getLegalMoves(bg, myColor).map((m) => ({ from: m.from, to: m.to }))
        : [];
    const canRoll = Boolean(playing && !pending && myColor && bg.turn === myColor && bg.roll == null && bg.dice.length === 0);
    const canOfferDoubleNow = Boolean(playing && !pending && myColor && canOfferDouble(bg, myColor, config));
    const canRespondDouble = Boolean(playing && pending && myColor && pending.by !== myColor);
    const state = {
      game: "backgammon",
      phase: match.phase,
      config: Object.assign({}, config),
      aiRoom: Boolean(match.aiRoom),
      seats: buildSeatsPublic(match),
      mySeat,
      myColor,
      points: bg.points.map((st) => (st.length ? (st[0] === "w" ? st.length : -st.length) : 0)),
      bar: { w: bg.bar.w, b: bg.bar.b },
      off: { w: bg.off.w, b: bg.off.b },
      turn: bg.turn,
      roll: bg.roll ? bg.roll.slice() : null,
      diceLeft: bg.dice ? bg.dice.slice() : [],
      diceLeftCount: bg.dice ? bg.dice.length : 0,
      cube: {
        enabled: Boolean(config.cubeEnabled),
        value: bg.cubeValue,
        owner: bg.cubeOwner || null,
        max: BG_MAX_CUBE,
        pending: pending ? { by: pending.by, value: pending.value, bySeat: colorToSeat(pending.by) } : null,
      },
      legalMoves,
      canRoll,
      canOfferDouble: canOfferDoubleNow,
      canRespondDouble,
      movesCount: bg.movesCount || 0,
      timeSec: Number(config.turnSec) || BG_TURN_SEC,
      turnDeadline: match.turnDeadline || 0,
      finalResults: match.phase === "ended" ? bg.results : null,
      statusText: match.statusText || "",
      observersCount: (host.observers || []).length,
      cancelVotesCount: (match.cancelVotes && match.cancelVotes.size) || 0,
      cancelVotesRequired: 2,
      cancelVotesSeats: match.cancelVotes
        ? match.seats.filter((s) => match.cancelVotes.has(normalizeKey(s.name))).map((s) => s.seat)
        : [],
      serverTime: now,
    };
    return {
      type: "MATCH_STATE",
      roomId: room.id,
      hostCode: host.code,
      role: isObserver ? "observer" : "player",
      mySeat,
      state,
    };
  }

  function buildLobbyPayload(room, host, seatIndex, role = "player") {
    const config = normalizeBackgammonConfig(host.backgammonConfig || {}, {});
    const isObserver = role === "observer" || Number(seatIndex) < 0;
    const mySeat = isObserver ? -1 : Number(seatIndex);
    const seats = [];
    const players = Array.isArray(host.players) ? host.players : [];
    for (let s = 0; s < 2; s++) {
      const p = players.find((pl) => Number(pl.seat) === s);
      seats.push({
        seat: s,
        name: p ? p.name : `صندلی ${s + 1}`,
        color: s === 0 ? "w" : "b",
        isBot: false,
        isAdmin: p ? Boolean(deps.isAdminUser(p.name)) : false,
        connected: p ? isOpenWs(p.ws) : false,
        left: false,
        empty: !p,
      });
    }
    const initial = createInitialBoard();
    return {
      type: "MATCH_STATE",
      roomId: room.id,
      hostCode: host.code,
      role: isObserver ? "observer" : "player",
      mySeat,
      state: {
        game: "backgammon",
        phase: "lobby",
        config,
        aiRoom: Boolean(deps.isRoomAiMode(room)),
        seats,
        mySeat,
        myColor: mySeat === 0 ? "w" : mySeat === 1 ? "b" : null,
        points: initial.points.map((st) => (st.length ? (st[0] === "w" ? st.length : -st.length) : 0)),
        bar: { w: 0, b: 0 },
        off: { w: 0, b: 0 },
        turn: "w",
        roll: null,
        diceLeft: [],
        diceLeftCount: 0,
        cube: { enabled: Boolean(config.cubeEnabled), value: 1, owner: null, max: BG_MAX_CUBE, pending: null },
        legalMoves: [],
        canRoll: false,
        canOfferDouble: false,
        canRespondDouble: false,
        movesCount: 0,
        timeSec: config.turnSec,
        turnDeadline: 0,
        finalResults: null,
        statusText: "در انتظار شروع بازی توسط هاست...",
        observersCount: (host.observers || []).length,
        cancelVotesCount: 0,
        cancelVotesRequired: 2,
        cancelVotesSeats: [],
        serverTime: Date.now(),
      },
    };
  }

  return {
    normalizeBackgammonConfig,
    startHostMatch,
    applyHumanAction,
    forfeitSeat,
    cancelMatch,
    cancelVotesRequired,
    resetHostAfterCancel,
    clearTimers,
    refreshSeats,
    applyHostConfig,
    publicPayload,
    buildLobbyPayload,
  };
}

module.exports = {
  createBackgammonEngine,
  normalizeBackgammonConfig,
  createInitialBoard,
  createBoardFromPoints,
  getLegalMoves,
  hasAnyLegalMove,
  applyMove,
  findMove,
  canBearOff,
  isHomeReady,
  isHomeIndex,
  canLand,
  passTurn,
  rollFor,
  chooseBotMove,
  evaluateMove,
  phaseWeights,
  shotsOpponentHasOn,
  anyContactExists,
  otherColor,
  colorToSeat,
  BG_LADDER_WIN,
  BG_LADDER_LOSS,
  BG_XP_WIN,
  BG_XP_LOSS,
  BG_TURN_SEC,
  BG_MAX_CUBE,
  BG_BOT_DIFFICULTIES,
  BG_DEFAULT_CONFIG,
};
