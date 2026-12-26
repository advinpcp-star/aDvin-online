// Advin Minesweeper (مین‌روب) server-authoritative engine (sixth gameMode: "minesweeper").
// Shared board rules live in public/minesweeper-core.js (UMD). Everything that
// decides a result — seeded layout, reveal/chord/flag validation, lives and
// lockouts, scores, ranking, timers, ladder and XP — lives here, so a client
// can never reveal a cell or claim points it did not earn.
// Modes (per dedicated room, host.msMode):
//   "2p"      : 2 seats, one private unit per seat
//   "ffa4"    : 4 seats, one private unit per seat
//   "team2v2" : 4 seats, shared unit per team (Team A = seats 0,2 · Team B = seats 1,3)
// Isolated module: server.js only calls into it for minesweeper hosts, so
// Hokm 4P / 2P / Quiz / Backgammon / TTT engines stay untouched.

const crypto = require("crypto");
const msCore = require("./public/minesweeper-core.js");

const MS_LADDER_WIN = 20;
const MS_LADDER_LOSS = -8;
// Free-for-all ranking deltas by final rank (1st → 4th).
const MS_LADDER_DELTAS_FFA = [20, 5, -8, -15];
const MS_XP_WIN = 100;
const MS_XP_LOSS = 25;
const MS_XP_DELTAS_FFA = [100, 60, 40, 25];
const MS_LIVES = msCore.LIVES;
const MS_HIT_PENALTY = msCore.HIT_PENALTY;
const MS_CLEAR_BONUS = msCore.CLEAR_BONUS;
const MS_LOCK_MS = msCore.LOCK_MS;
const MS_DEFAULT_CONFIG = { difficulty: "medium", durationSec: msCore.DEFAULT_DURATION_SEC };
const MS_MODE_LABELS = {
  "2p": "دو نفره (PvP)",
  "ffa4": "چهار نفره آزاد (FFA)",
  "team2v2": "تیمی ۲×۲",
};
const MS_AI_MODE_LABELS = {
  "2p": "دو نفره با هوش مصنوعی",
  "ffa4": "چهار نفره آزاد با هوش مصنوعی",
  "team2v2": "تیمی ۲×۲ با هوش مصنوعی",
};
function modeDisplayLabel(mode, aiRoom) {
  if (aiRoom) return MS_AI_MODE_LABELS[mode] || MS_AI_MODE_LABELS["2p"];
  return MS_MODE_LABELS[mode] || mode;
}
// Each play mode keeps its own ladder entry under ladders.minesweeper.modes
// ("2p" / "ffa4" / "team2v2") so 2-player, 4-player and team ladders never mix.
function msLadderModeKey(mode) {
  if (mode === "ffa4") return "ffa4";
  if (mode === "team2v2") return "team2v2";
  return "2p";
}
function ensureMsModeLadder(ml, mode) {
  if (!ml || typeof ml !== "object") return null;
  if (!ml.modes || typeof ml.modes !== "object") ml.modes = {};
  const key = msLadderModeKey(mode);
  const cur = ml.modes[key] && typeof ml.modes[key] === "object" ? ml.modes[key] : {};
  ml.modes[key] = {
    points: Number.isFinite(Number(cur.points)) ? Number(cur.points) : 1000,
    wins: Math.max(0, Number(cur.wins) || 0),
    losses: Math.max(0, Number(cur.losses) || 0),
    season: Math.max(1, Number(cur.season) || 1),
  };
  return ml.modes[key];
}
const MS_BOT_NAME_POOL = [
  "بات مین‌روب",
  "استاد مین‌روب",
  "مین‌یاب",
  "پهلوان مین‌روب",
  "کاوشگر",
  "سافری",
  "مین‌دان",
  "مین‌روب‌باز",
  "کارشناس بمب",
  "کاشف معدن",
];

function faNum(n) {
  return String(n).replace(/\d/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[Number(d)]);
}

// ---------------------------------------------------------------------------
// Modes & config
// ---------------------------------------------------------------------------

function normalizeMinesweeperMode(value, fallback) {
  const fb = fallback === undefined ? "2p" : fallback;
  const raw = String(value == null ? "" : value).trim().toLowerCase();
  if (!raw) return fb;
  if (raw === "2p" || raw === "2" || raw === "1v1" || raw === "duo") return "2p";
  if (raw === "ffa4" || raw === "ffa" || raw === "4p" || raw === "4" || raw === "free-for-all") return "ffa4";
  if (raw === "team2v2" || raw === "team" || raw === "2v2" || raw === "تیمی") return "team2v2";
  return fb;
}

function inferMinesweeperMode(room) {
  if (room) {
    const explicit = normalizeMinesweeperMode(room.msMode, "");
    if (explicit) return explicit;
    const label = `${room.id || ""} ${room.name || ""}`;
    if (/2\s*[vx×]\s*2|team|تیم/i.test(label)) return "team2v2";
    if (/ffa|free[\s_-]*for[\s_-]*all|\b4\s*-?\s*p\b|۴\s*نفره|4\s*نفره/i.test(label)) return "ffa4";
  }
  return "2p";
}

function playersForMode(mode) {
  return normalizeMinesweeperMode(mode, "2p") === "2p" ? 2 : 4;
}

function normalizeMinesweeperConfig(raw, base) {
  const r = raw && typeof raw === "object" ? raw : {};
  const b = base && typeof base === "object" ? base : {};
  const difficulty = msCore.normalizeDifficulty(
    r.difficulty != null ? r.difficulty : b.difficulty != null ? b.difficulty : MS_DEFAULT_CONFIG.difficulty
  );
  const rawDur = r.durationSec != null ? Number(r.durationSec) : b.durationSec != null ? Number(b.durationSec) : NaN;
  const durationSec = Number.isFinite(rawDur) && rawDur > 0
    ? msCore.normalizeDurationSec(rawDur)
    : MS_DEFAULT_CONFIG.durationSec;
  return { difficulty, durationSec };
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

function createMinesweeperEngine(deps) {
  const OPEN = deps.OPEN;
  const normalizeKey = (v) => deps.normalizeUserKey(v);

  function logErr(err) {
    if (deps.logError) deps.logError(err);
  }

  function isOpenWs(ws) {
    return Boolean(ws && ws.readyState === OPEN);
  }

  function sendState(room, host) {
    try {
      deps.broadcastMatchState(room, host);
    } catch (err) {
      logErr(err);
    }
  }

  // Sockets detached by a forfeit (resigner or forfeited teammate) still get
  // the state while the match goes on, and the final results once it ends.
  function sendStateToLeftSeats(room, host, match) {
    const st = match && match.ms;
    if (!st || !st.leftSockets) return;
    for (const k of Object.keys(st.leftSockets)) {
      const sock = st.leftSockets[k];
      if (!sock || (deps.OPEN && sock.readyState !== deps.OPEN)) continue;
      try {
        deps.send(sock, publicPayload(room, host, Number(k), "player"));
      } catch (err) {
        logErr(err);
      }
    }
  }

  function clearTimers(match) {
    if (!match) return;
    if (match.endTimer) {
      try { clearTimeout(match.endTimer); } catch (_) {}
      match.endTimer = null;
    }
    if (match.botTimers && typeof match.botTimers.forEach === "function") {
      try {
        match.botTimers.forEach((t) => clearTimeout(t));
        match.botTimers.clear();
      } catch (_) {}
    }
  }

  function pickBotNames(count, excludeNames) {
    const used = new Set((excludeNames || []).map((n) => normalizeKey(n)));
    const pool = MS_BOT_NAME_POOL.filter((n) => !used.has(normalizeKey(n)));
    for (let i = pool.length - 1; i > 0; i--) {
      const j = crypto.randomInt(0, i + 1);
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    const out = [];
    for (let i = 0; i < count; i++) {
      const base = pool[i] || `بات مین‌روب ${i + 1}`;
      let name = base;
      let suffix = 2;
      while (used.has(normalizeKey(name))) name = `${base} ${suffix++}`;
      used.add(normalizeKey(name));
      out.push(name);
    }
    return out;
  }

  function modeError(message) {
    return { ok: false, code: "MS_NEEDS_PLAYERS", message };
  }

  // Builds the N seats: PvP needs all N seats filled with real humans who are
  // all ready; an AI room fills every free seat with a bot (at least one human).
  function buildSeatsAndFill(host, config, aiRoom, N) {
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
      };
    }
    if (!aiRoom) {
      const filled = seats.every(Boolean);
      if (!filled || humans.length !== N) {
        if (N === 2) {
          return modeError("برای شروع مین‌روب دو نفره باید هر دو صندلی با بازیکن واقعی پر شود؛ برای بازی با بات از میز AI استفاده کن.");
        }
        if (N === 4 && normalizeMinesweeperMode(host.msMode, "2p") === "team2v2") {
          return modeError("برای شروع بازی تیمی ۲×۲ باید هر ۴ صندلی با بازیکن واقعی پر شود؛ برای بازی با بات از میز AI استفاده کن.");
        }
        return modeError("برای شروع مین‌روب چهار نفره باید هر ۴ صندلی با بازیکن واقعی پر شود؛ برای بازی با بات از میز AI استفاده کن.");
      }
    }
    const allReady = humans.length > 0 && humans.every((p) => Boolean(p.ready));
    if (!allReady) {
      return { ok: false, code: "MS_NOT_READY", message: "همهٔ بازیکنان داخل میز باید ابتدا «آماده‌ام» را بزنند." };
    }
    const botSeats = [];
    const botNames = [];
    if (aiRoom) {
      if (!humans.length) {
        return modeError("برای شروع بازی حداقل یک بازیکن باید داخل میز باشد.");
      }
      const freeSeats = [];
      for (let s = 0; s < N; s++) if (!seats[s]) freeSeats.push(s);
      if (freeSeats.length) {
        const names = pickBotNames(freeSeats.length, humans.map((p) => p.name));
        freeSeats.forEach((s, idx) => {
          const botName = names[idx] || `بات مین‌روب ${idx + 1}`;
          seats[s] = {
            seat: s,
            name: botName,
            isBot: true,
            isAdmin: false,
            ws: null,
            left: false,
          };
          botSeats.push(s);
          botNames.push(botName);
        });
      }
    }
    return { ok: true, seats, botSeats, botNames };
  }

  function makeTurnUnit(id, seats, label) {
    return {
      id,
      seats: seats.slice(),
      label,
      bombsFound: 0,
      misses: 0,
      turns: 0,
      lastBombAt: 0,
      score: 0,
      finished: false,
      finishedAt: 0,
    };
  }

  function createMinesweeperState(host, seats, config, now) {
    const mode = normalizeMinesweeperMode(host.msMode, "2p");
    const N = seats.length;
    const seed = crypto.randomBytes(8).toString("hex");
    const board = msCore.generateBoard(seed, config.difficulty);
    const shared = msCore.createSharedState(board);
    const unitMode = mode === "team2v2" ? "team" : "seat";
    const units = [];
    const seatUnit = new Array(N).fill(-1);
    if (unitMode === "team") {
      // Team A = seats 0,2 · Team B = seats 1,3.
      for (let u = 0; u < 2; u++) {
        const teamSeats = [];
        for (let s = 0; s < N; s++) {
          if ((s % 2) === u) {
            teamSeats.push(s);
            seatUnit[s] = u;
          }
        }
        units.push(makeTurnUnit(u, teamSeats, `تیم ${u === 0 ? "A" : "B"}`));
      }
    } else {
      for (let s = 0; s < N; s++) {
        seatUnit[s] = s;
        units.push(makeTurnUnit(s, [s], (seats[s] && seats[s].name) || `بازیکن ${s + 1}`));
      }
    }
    return {
      mode,
      unitMode,
      seed,
      board,
      shared,
      units,
      seatUnit,
      turnUnit: units.length ? units[0].id : -1,
      turnStartedAt: now,
      turnPicked: {},
      turnPickCell: {},
      lastPicks: {},
      cellOwners: {},
      forfeited: {},
      forfeitedUnit: {},
      startedAt: now,
      endsAt: now + config.durationSec * 1000,
      awarded: false,
      finalizing: false,
      cancelled: false,
      results: null,
      reason: null,
      finishedAt: 0,
    };
  }

  function activeUnitCount(st) {
    let n = 0;
    for (const u of st.units) {
      if (u.finished || u.eliminated) continue;
      if (st.forfeitedUnit && st.forfeitedUnit[u.id]) continue;
      n++;
    }
    return n;
  }

  function sendMatchStart(room, host, match) {
    const totalBots = match.seats.filter((s) => s.isBot).length;
    const base = {
      type: "MATCH_START",
      roomId: room.id,
      hostCode: host.code,
      game: "minesweeper",
      msMode: match.msMode,
      aiMode: totalBots > 0,
      aiRoom: Boolean(match.aiRoom),
      bots: totalBots,
      aiNames: match.seats.filter((s) => s.isBot).map((s) => s.name),
      targetScore: 0,
      turnSec: 0,
      specials: null,
      minesweeperConfig: Object.assign({}, match.config),
      durationSec: Number(match.config && match.config.durationSec) || MS_DEFAULT_CONFIG.durationSec,
      difficulty: (match.config && match.config.difficulty) || MS_DEFAULT_CONFIG.difficulty,
    };
    for (const p of host.players || []) {
      deps.send(p.ws, Object.assign({}, base, { role: "player", seat: Number(p.seat) }));
    }
    for (const obs of host.observers || []) {
      deps.send(obs.ws, Object.assign({}, base, { role: "observer", seat: -1 }));
    }
  }

  function unitIsForfeited(st, unitId) {
    return Boolean(st.forfeitedUnit && st.forfeitedUnit[unitId]);
  }

  function unitIsAlive(st, unitId) {
    const u = st.units[unitId];
    if (!u || u.finished || u.eliminated) return false;
    return !unitIsForfeited(st, unitId);
  }

  // A unit is controlled by a human when it still has at least one seated,
  // non-left human. Bots never act for such a unit (no auto-play ahead, even
  // when a human shares a 2v2 team with a bot teammate).
  function unitHasHuman(match, st, unitId) {
    const unit = st.units[unitId];
    if (!unit) return false;
    return unit.seats.some((si) => {
      const s = match.seats[si];
      return s && !s.isBot && !s.left && !(st.forfeited && st.forfeited[si]);
    });
  }

  function seatActiveInUnit(match, st, seatIdx) {
    const s = match && match.seats ? match.seats[seatIdx] : null;
    return Boolean(s && !s.left && !(st.forfeited && st.forfeited[seatIdx]));
  }

  // Seats of a unit that still owe a pick in the current turn. In 2v2 every
  // teammate (human or bot) picks exactly one cell per team turn.
  function unitPendingSeats(match, st, unit) {
    if (!unit) return [];
    if (!st.turnPicked) st.turnPicked = {};
    return unit.seats.filter((si) => seatActiveInUnit(match, st, si) && !st.turnPicked[si]);
  }

  function unitPendingBotSeats(match, st, unit) {
    return unitPendingSeats(match, st, unit).filter((si) => {
      const s = match.seats[si];
      return Boolean(s && s.isBot);
    });
  }

  function nextActiveUnitId(st, fromId) {
    const U = st.units.length;
    if (!U) return -1;
    const start = Number.isInteger(fromId) && fromId >= 0 && fromId < U ? fromId : -1;
    for (let step = 1; step <= U; step++) {
      const id = (start + step + U) % U;
      if (unitIsAlive(st, id)) return id;
    }
    return start >= 0 && unitIsAlive(st, start) ? start : -1;
  }

  function effectiveTurnUnit(st) {
    if (!st.units.length) return -1;
    if (unitIsAlive(st, st.turnUnit)) return st.turnUnit;
    for (let id = 0; id < st.units.length; id++) {
      if (unitIsAlive(st, id)) return id;
    }
    return -1;
  }

  function ensureActiveTurn(st, now) {
    const cur = st.turnUnit;
    if (cur >= 0 && cur < st.units.length && unitIsAlive(st, cur)) return st.turnUnit;
    // The unit that owned the turn is no longer active (forfeit/leave): pass
    // the turn forward to the next active unit after it.
    let next = cur >= 0 && cur < st.units.length ? nextActiveUnitId(st, cur) : -1;
    if (next < 0) {
      for (let id = 0; id < st.units.length; id++) {
        if (unitIsAlive(st, id)) { next = id; break; }
      }
    }
    if (next >= 0) {
      st.turnUnit = next;
      st.turnStartedAt = now;
      st.turnPicked = {};
      st.turnPickCell = {};
    }
    return st.turnUnit;
  }

  function advanceTurn(st, now) {
    const cur = effectiveTurnUnit(st);
    const next = nextActiveUnitId(st, cur);
    st.turnUnit = next >= 0 ? next : cur;
    st.turnStartedAt = now;
    st.turnPicked = {};
    st.turnPickCell = {};
    return st.turnUnit;
  }

  function actorName(match, st, unit) {
    const names = unit.seats
      .map((si) => (match.seats[si] && match.seats[si].name) || "")
      .filter(Boolean)
      .join(" و ");
    if (st.unitMode === "team") return names ? `${unit.label} (${names})` : unit.label;
    return names || unit.label;
  }

  function pickerLabel(match, st, unit, seatIdx) {
    const so = match.seats[seatIdx];
    const name = (so && so.name) || "";
    if (st.unitMode === "team") return name ? `${name} از ${unit.label}` : unit.label;
    return name || unit.label;
  }

  function applyPickStats(unit, res, now) {
    unit.turns = (Number(unit.turns) || 0) + 1;
    if (res.bomb) {
      unit.bombsFound = (Number(unit.bombsFound) || 0) + 1;
      unit.lastBombAt = now;
      unit.score = unit.bombsFound;
    } else {
      unit.misses = (Number(unit.misses) || 0) + 1;
    }
  }

  function describePick(who, res, st) {
    const total = faNum(st.board.mines);
    if (res.bomb) {
      if (res.allFound) return `${who} آخرین بمب را پیدا کرد! همهٔ ${total} بمب پیدا شد.`;
      return `${who} یک بمب پیدا کرد! (${faNum(res.foundCount)} از ${total})`;
    }
    if (res.revealed > 0) return `${who} خانه‌ای امن باز کرد (+${faNum(res.revealed)} خانه).`;
    return `${who} خانه‌ای امن انتخاب کرد.`;
  }

  function scheduleTurnBot(room, host, match) {
    if (!match || host.match !== match || match.phase !== "playing") return;
    const st = match.ms;
    if (!st || st.cancelled || st.awarded || st.finalizing) return;
    const unitId = effectiveTurnUnit(st);
    if (unitId < 0 || !unitIsAlive(st, unitId)) return;
    // Bots only ever play their own seat pick; a bot teammate in 2v2 waits for
    // its own pick while the human teammate picks separately.
    const botUnit = st.units[unitId];
    if (!unitPendingBotSeats(match, st, botUnit).length) return;
    if (!match.botTimers) match.botTimers = new Set();
    const delay = 900 + crypto.randomInt(0, 700);
    const handle = setTimeout(() => {
      try { match.botTimers.delete(handle); } catch (_) {}
      if (!match || host.match !== match) return;
      try {
        runBotTurn(room, host, match);
      } catch (err) {
        logErr(err);
      }
    }, delay);
    match.botTimers.add(handle);
  }

  function driveMatch(room, host, match, opts = {}) {
    if (!match || host.match !== match) return;
    const st = match.ms;
    if (!st || st.cancelled || st.awarded || st.finalizing || match.phase !== "playing") return;
    clearTimers(match);
    const now = Date.now();
    ensureActiveTurn(st, now);
    const remain = Math.max(0, (Number(st.endsAt) || now) - now);
    match.endTimer = setTimeout(() => {
      match.endTimer = null;
      if (!match || host.match !== match || match.phase !== "playing") return;
      const stNow = match.ms;
      if (!stNow || stNow.cancelled || stNow.awarded || stNow.finalizing) return;
      finalizeMatch(room, host, match, { reason: "time" }).catch(logErr);
    }, remain);
    scheduleTurnBot(room, host, match);
    sendState(room, host);
    sendStateToLeftSeats(room, host, match);
    if (opts.roomState) deps.broadcastRoomState(room);
  }

  // A bot seat makes its own pick for the active unit. The turn only passes on
  // once every seat of the unit has picked (2 picks per team turn in 2v2).
  function runBotTurn(room, host, match) {
    if (!match || host.match !== match || match.phase !== "playing") return;
    const st = match.ms;
    if (!st || st.cancelled || st.awarded || st.finalizing) return;
    const unitId = effectiveTurnUnit(st);
    if (unitId < 0 || !unitIsAlive(st, unitId)) return;
    const unit = st.units[unitId];
    const botSeats = unitPendingBotSeats(match, st, unit);
    if (!botSeats.length) return;
    const botSeat = botSeats[0];
    const now = Date.now();
    if (!st.turnPicked) st.turnPicked = {};
    const index = msCore.pickBotBombMove(st.shared, st.board, null);
    const res = index == null ? null : msCore.applySharedPick(st.shared, st.board, index);
    if (!res || !res.ok) {
      st.turnPicked[botSeat] = true;
      if (!unitPendingSeats(match, st, unit).length) advanceTurn(st, now);
      continueOrFinalize(room, host, match, "finished");
      return;
    }
    applyPickStats(unit, res, now);
    if (!st.turnPickCell) st.turnPickCell = {};
    if (!st.lastPicks) st.lastPicks = {};
    st.turnPicked[botSeat] = true;
    st.turnPickCell[botSeat] = index;
    st.lastPicks[botSeat] = index;
    if (!st.cellOwners) st.cellOwners = {};
    st.cellOwners[index] = botSeat;
    const pendingAfter = unitPendingSeats(match, st, unit);
    let text = describePick(pickerLabel(match, st, unit, botSeat), res, st);
    if (pendingAfter.length) text += " نوبت انتخاب هم‌تیمی است.";
    match.statusText = text;
    if (!pendingAfter.length) advanceTurn(st, now);
    continueOrFinalize(room, host, match, res.allFound ? "all_found" : "finished");
  }

  function continueOrFinalize(room, host, match, reason, opts = {}) {
    const st = match.ms;
    if (!st || st.cancelled || st.awarded || st.finalizing) return true;
    if (st.shared.foundCount >= st.board.mines) {
      finalizeMatch(room, host, match, { reason: "all_found" }).catch(logErr);
      return true;
    }
    const humansRemaining = st.units.some((u) => unitIsAlive(st, u.id) && unitHasHuman(match, st, u.id));
    if (activeUnitCount(st) <= 1 || !humansRemaining) {
      finalizeMatch(room, host, match, { reason: reason || "finished" }).catch(logErr);
      return true;
    }
    driveMatch(room, host, match, opts);
    return false;
  }

  // Marks a seat (and, in 2v2, its whole team unit) as forfeited. In 2v2 the
  // shared unit cannot continue without the leaving teammate, so the team
  // forfeits; in 2P/FFA only the leaver's own unit stops.
  function markSeatForfeit(host, match, seatIdx, reason) {
    const st = match.ms;
    const seat = match.seats[seatIdx];
    if (!seat || !st) return;
    const ui = st.seatUnit[seatIdx];
    const unit = st.units[ui];
    if (!st.forfeited) st.forfeited = {};
    if (!st.forfeitedUnit) st.forfeitedUnit = {};
    st.forfeited[seatIdx] = reason;
    st.forfeitedUnit[ui] = reason;
    const dropSeats = st.unitMode === "team" ? unit.seats.slice() : [seatIdx];
    for (const si of dropSeats) {
      st.forfeited[si] = reason;
      const so = match.seats[si];
      if (so) {
        // Keep the detached socket so the resigner / forfeited teammate still
        // receives the updated state (and the final results screen).
        if (so.ws && (!deps.OPEN || so.ws.readyState === deps.OPEN)) {
          st.leftSockets = st.leftSockets || {};
          st.leftSockets[si] = so.ws;
        }
        so.left = true;
        so.ws = null;
      }
    }
    if (Array.isArray(host.players)) {
      host.players = host.players.filter((p) => !(p && dropSeats.includes(Number(p.seat))));
    }
    unit.finished = true;
    unit.finishedAt = Date.now();
    unit.lockUntil = 0;
  }

  function applyHumanAction(room, host, seatIndex, action) {
    const match = host && host.match;
    if (!match || match.game !== "minesweeper" || match.phase !== "playing") {
      return { ok: false, code: "MS_NOT_PLAYING", message: "بازی در جریان نیست." };
    }
    const st = match.ms;
    if (!st || st.cancelled || st.awarded || st.finalizing) {
      return { ok: false, code: "MS_NOT_PLAYING", message: "بازی در جریان نیست." };
    }
    const seat = Number(seatIndex);
    const N = match.seats.length;
    if (!Number.isInteger(seat) || seat < 0 || seat >= N) {
      return { ok: false, code: "MS_NOT_SEATED", message: "شما بازیکن این میز نیستید." };
    }
    const seatObj = match.seats[seat];
    if (!seatObj || seatObj.isBot || seatObj.left || seatObj.forfeited || (st.forfeited && st.forfeited[seat])) {
      return { ok: false, code: "MS_NOT_SEATED", message: "شما بازیکن این میز نیستید." };
    }
    const type = String((action && action.type) || "");
    if (type === "resign") {
      markSeatForfeit(host, match, seat, "resign");
      ensureActiveTurn(st, Date.now());
      match.statusText = `${seatObj.name} بازی را واگذار کرد.`;
      continueOrFinalize(room, host, match, "resign", { roomState: true });
      return { ok: true, resigned: true };
    }
    if (type === "flag" || type === "chord") {
      return { ok: false, code: "MS_UNKNOWN_ACTION", message: "در حالت پیدا کردن بمب‌ها فقط انتخاب خانه مجاز است." };
    }
    if (type !== "reveal") {
      return { ok: false, code: "MS_UNKNOWN_ACTION", message: "درخواست نامعتبر است." };
    }
    ensureActiveTurn(st, Date.now());
    const ui = st.seatUnit[seat];
    if (ui !== st.turnUnit) {
      return { ok: false, code: "MS_NOT_YOUR_TURN", message: "نوبت شما نیست؛ منتظر نوبت بعدی بمانید." };
    }
    const unit = st.units[ui];
    if (!unit || !unitIsAlive(st, ui)) {
      return { ok: false, code: "MS_NOT_PLAYING", message: "این سمت در بازی فعال نیست." };
    }
    if (st.turnPicked && st.turnPicked[seat]) {
      return { ok: false, code: "MS_ALREADY_PICKED", message: "در این نوبت سهم خودت را انتخاب کردی؛ منتظر انتخاب هم‌تیمی‌ات بمان." };
    }
    const index = Number(action && action.index != null ? action.index : action && action.cell);
    const now = Date.now();
    const res = msCore.applySharedPick(st.shared, st.board, index);
    if (!res.ok) return res;
    applyPickStats(unit, res, now);
    if (!st.turnPicked) st.turnPicked = {};
    if (!st.turnPickCell) st.turnPickCell = {};
    if (!st.lastPicks) st.lastPicks = {};
    st.turnPicked[seat] = true;
    st.turnPickCell[seat] = index;
    st.lastPicks[seat] = index;
    if (!st.cellOwners) st.cellOwners = {};
    st.cellOwners[index] = seat;
    const pendingAfter = unitPendingSeats(match, st, unit);
    let text = describePick(pickerLabel(match, st, unit, seat), res, st);
    if (pendingAfter.length) text += " نوبت انتخاب هم‌تیمی است.";
    match.statusText = text;
    if (!pendingAfter.length) advanceTurn(st, now);
    continueOrFinalize(room, host, match, res.allFound ? "all_found" : "finished");
    return res;
  }

  // -----------------------------------------------------------------------
  // Finalization, ladder, XP, AI stats
  // -----------------------------------------------------------------------

  function unitRankRows(st) {
    return st.units.map((u) => {
      const forfeited = Boolean(st.forfeitedUnit && st.forfeitedUnit[u.id]);
      return {
        id: u.id,
        // Tier 0 = still in the match · Tier 1 = forfeited (always ranked last).
        tier: forfeited ? 1 : 0,
        score: Number(u.bombsFound) || 0,
        bombsFound: Number(u.bombsFound) || 0,
        misses: Number(u.misses) || 0,
        turns: Number(u.turns) || 0,
        lastBombAt: Number(u.lastBombAt) || 0,
        finishedAt: u.finishedAt || 0,
        hits: 0,
        forfeited,
        eliminated: false,
        cleared: false,
        seats: u.seats.slice(),
      };
    });
  }

  // Ranking for "find the bombs" (and the tie-breaker):
  // 1) more bombs found  2) fewer safe picks (misses)
  // 3) earlier last-bomb find time  4) fewer turns  5) lower unit/seat order.
  function cmpUnitRank(a, b) {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.bombsFound !== b.bombsFound) return b.bombsFound - a.bombsFound;
    if (a.misses !== b.misses) return a.misses - b.misses;
    const la = a.lastBombAt || Infinity;
    const lb = b.lastBombAt || Infinity;
    if (la !== lb) return la < lb ? -1 : 1;
    if (a.turns !== b.turns) return a.turns - b.turns;
    return a.id - b.id;
  }

  async function finalizeMatch(room, host, match, outcome = {}) {
    if (!match || match.game !== "minesweeper" || !match.ms) return;
    const st = match.ms;
    if (st.finalizing || st.awarded || st.cancelled) return;
    st.finalizing = true;
    clearTimers(match);

    const reason = String(outcome.reason || "time");
    const aiRoom = Boolean(match.aiRoom);
    const config = match.config || MS_DEFAULT_CONFIG;
    // Anti-abuse: PvP rewards need at least two distinct human participants.
    const humanKeys = new Set(
      match.seats
        .filter((s) => s && !s.isBot)
        .map((s) => normalizeKey(s.name))
        .filter(Boolean)
    );
    const rewardsApplied = !aiRoom && humanKeys.size >= 2;

    const unitInfo = unitRankRows(st);
    const order = unitInfo.slice().sort(cmpUnitRank);
    const unitRank = {};
    // Forfeited units always take the last place (worst reward tier), even
    // when several players quit; active units fill ranks 1..N in order.
    const lastRank = order.length;
    order.forEach((ur, idx) => {
      unitRank[ur.id] = ur.tier === 1 ? lastRank : idx + 1;
    });

    const perSeat = match.seats.map((s) => {
      const isBot = Boolean(s.isBot);
      const ui = st.seatUnit[s.seat];
      const unit = st.units[ui];
      const ur = unitInfo.find((r) => r.id === ui) || unitInfo[0];
      const rank = unitRank[ui] || 1;
      const won = rank === 1;
      let ladderDelta = 0;
      let xpDelta = 0;
      if (rewardsApplied && !isBot) {
        if (st.mode === "ffa4") {
          const ri = Math.min(Math.max(rank, 1), MS_LADDER_DELTAS_FFA.length) - 1;
          ladderDelta = MS_LADDER_DELTAS_FFA[ri];
          xpDelta = MS_XP_DELTAS_FFA[ri];
        } else {
          // 2P and 2v2: winner(s) +20 / +100 XP, loser(s) −8 / +25 XP.
          ladderDelta = won ? MS_LADDER_WIN : MS_LADDER_LOSS;
          xpDelta = won ? MS_XP_WIN : MS_XP_LOSS;
        }
      }
      return {
        seat: s.seat,
        name: s.name,
        isBot,
        isAdmin: Boolean(s.isAdmin),
        left: Boolean(s.left) || Boolean(st.forfeited && st.forfeited[s.seat]),
        unitId: ui,
        team: st.unitMode === "team" ? (ui === 0 ? "A" : "B") : null,
        teamLabel: st.unitMode === "team" ? unit.label : "",
        rank,
        tier: ur.tier,
        won,
        draw: false,
        cleared: false,
        eliminated: false,
        forfeited: Boolean(st.forfeitedUnit && st.forfeitedUnit[ui]),
        score: Number(unit.bombsFound) || 0,
        bombsFound: Number(unit.bombsFound) || 0,
        misses: Number(unit.misses) || 0,
        turns: Number(unit.turns) || 0,
        lastBombAt: Number(unit.lastBombAt) || 0,
        lives: 0,
        hits: 0,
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
              const ml = ladders.minesweeper;
              const modeLadder = ensureMsModeLadder(ml, st.mode);
              if (rewardsApplied) {
                ml.points = (Number(ml.points) || 1000) + row.ladderDelta;
                if (row.won) ml.wins = (Number(ml.wins) || 0) + 1;
                else ml.losses = (Number(ml.losses) || 0) + 1;
                if (modeLadder) {
                  modeLadder.points = (Number(modeLadder.points) || 1000) + row.ladderDelta;
                  if (row.won) modeLadder.wins = (Number(modeLadder.wins) || 0) + 1;
                  else modeLadder.losses = (Number(modeLadder.losses) || 0) + 1;
                }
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
              row.ladderPoints = modeLadder ? modeLadder.points : ml.points;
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
        logErr(err);
      }
    } else {
      // AI room: no ladder/XP change at all, only the isolated AI record
      // (ladders.minesweeper.ai) so PvP ladder and anti-abuse XP rules never move.
      try {
        await deps.withUsersLock(() => {
          const store = deps.loadUsersStore();
          let changed = false;
          for (const row of perSeat) {
            if (row.isBot) continue;
            const key = normalizeKey(row.name);
            const user = store.users ? store.users[key] : null;
            if (!user) continue;
            const ladders = deps.ensureUserGameLadders(user);
            const ai = ladders.minesweeper.ai;
            if (row.won) ai.wins = (Number(ai.wins) || 0) + 1;
            else ai.losses = (Number(ai.losses) || 0) + 1;
            row.uid = user.uid ?? null;
            changed = true;
          }
          if (changed) deps.saveUsersStore(store);
        });
      } catch (err) {
        logErr(err);
      }
    }

    st.awarded = true;
    st.finalizing = false;
    st.finishedAt = Date.now();
    st.reason = reason;
    match.phase = "ended";
    match.turnDeadline = 0;
    resetHostBots(host, match);

    const topUnit = order[0];
    const topRows = perSeat.filter((r) => r.unitId === topUnit.id);
    const topNames = topRows.map((r) => r.name).join(" و ");
    const winnerTeam = st.mode === "team2v2" ? topUnit.id : null;
    const winnerName = winnerTeam === null ? (topRows[0] ? topRows[0].name : "") : `${topNames} (تیم ${winnerTeam === 0 ? "A" : "B"})`;

    let suffix = "";
    if (reason === "all_found") suffix = " (همهٔ بمب‌ها پیدا شد)";
    else if (reason === "time") suffix = " (زمان بازی تمام شد)";
    else if (reason === "resign") suffix = " (واگذاری)";
    else if (reason === "left") suffix = " (ترک بازی)";
    else if (reason === "eliminated") suffix = " (حذف رقبا)";

    const topBombs = Number(topUnit.bombsFound) || 0;
    let message;
    if (winnerTeam !== null) {
      message = `تیم ${winnerTeam === 0 ? "A" : "B"} (${topNames}) با ${faNum(topBombs)} بمب پیدا شده برنده شد${suffix}!`;
    } else if (st.mode === "ffa4") {
      message = `${winnerName} با ${faNum(topBombs)} بمب پیدا شده اول شد${suffix}!`;
    } else {
      message = `${winnerName} با ${faNum(topBombs)} بمب پیدا شده برنده شد${suffix}!`;
    }
    if (aiRoom) message += " 🤖 بازی دوستانه با هوش مصنوعی بود و لدر و تجربه تغییری نکرد.";

    const sortedRows = perSeat.slice().sort((a, b) => (a.rank - b.rank) || (a.seat - b.seat));
    match.statusText = "پایان بازی";
    st.results = {
      finishedAt: st.finishedAt,
      mode: st.mode,
      unitMode: st.unitMode,
      ruleset: "find_bombs",
      aiRoom,
      reason,
      totalBombs: st.board.mines,
      bombsFoundTotal: st.shared.foundCount,
      winnerSeat: topUnit.seats[0],
      winnerSeats: topUnit.seats.slice(),
      winnerName,
      winnerUnit: topUnit.id,
      winnerTeam,
      winnerScore: topBombs,
      winnerBombs: topBombs,
      draw: false,
      difficulty: config.difficulty,
      durationSec: Number(config.durationSec) || MS_DEFAULT_CONFIG.durationSec,
      ladderApplied: rewardsApplied,
      ladderWin: rewardsApplied ? MS_LADDER_WIN : 0,
      ladderLoss: rewardsApplied ? MS_LADDER_LOSS : 0,
      ladderDeltasFfa: rewardsApplied && st.mode === "ffa4" ? MS_LADDER_DELTAS_FFA.slice() : null,
      xpApplied: rewardsApplied,
      xpWin: rewardsApplied ? MS_XP_WIN : 0,
      xpLoss: rewardsApplied ? MS_XP_LOSS : 0,
      xpDeltasFfa: rewardsApplied && st.mode === "ffa4" ? MS_XP_DELTAS_FFA.slice() : null,
      rankings: sortedRows,
      message,
    };
    sendState(room, host);
    sendStateToLeftSeats(room, host, match);
    st.leftSockets = null;
    deps.broadcastRoomState(room);
  }

  function forfeitSeat(room, host, name) {
    const match = host && host.match;
    if (!match || match.game !== "minesweeper" || match.phase === "ended") return false;
    const st = match.ms;
    if (!st || st.cancelled || st.awarded || st.finalizing) return false;
    const key = normalizeKey(name);
    const seat = match.seats.find((s) => s && !s.isBot && normalizeKey(s.name) === key);
    if (!seat || seat.left || (st.forfeited && st.forfeited[seat.seat])) return false;
    markSeatForfeit(host, match, seat.seat, "left");
    ensureActiveTurn(st, Date.now());
    match.statusText = `${seat.name} بازی را ترک کرد.`;
    continueOrFinalize(room, host, match, "left", { roomState: true });
    return true;
  }

  function cancelMatch(match) {
    if (!match || match.game !== "minesweeper" || !match.ms) return;
    match.ms.cancelled = true;
    clearTimers(match);
  }

  function resetHostBots(host, match) {
    if (!host) return;
    const mode = (match && match.ms && match.ms.mode) || normalizeMinesweeperMode(host.msMode, "2p");
    host.botSeats = [];
    host.botCount = 0;
    host.botNames = [];
    host.humanSlots = Math.max(1, playersForMode(mode));
  }

  function resetHostAfterCancel(host, match) {
    resetHostBots(host, match);
  }

  function refreshSeats(host) {
    const match = host && host.match;
    if (!match || match.game !== "minesweeper") return;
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
    const st = match.ms;
    if (st && st.unitMode !== "team") {
      for (const u of st.units) {
        if (u.seats.length === 1) {
          const so = match.seats[u.seats[0]];
          if (so) u.label = so.name;
        }
      }
    }
  }

  function applyHostConfig(room, host, config) {
    if (!host || host.game !== "minesweeper") return;
    if (host.match && host.match.phase !== "ended") {
      return host.minesweeperConfig || normalizeMinesweeperConfig({}, {});
    }
    const cfg = normalizeMinesweeperConfig(config, host.minesweeperConfig || {});
    host.minesweeperConfig = cfg;
    const N = playersForMode(host.msMode);
    host.maxPlayers = N;
    host.humanSlots = N;
    host.botSeats = [];
    host.botCount = 0;
    host.botNames = [];
    return cfg;
  }

  function cancelVotesRequiredFor(match) {
    const mode = match && (match.msMode || (match.ms && match.ms.mode));
    return normalizeMinesweeperMode(mode, "2p") === "2p" ? 2 : 4;
  }

  function startHostMatch(room, host, msg = {}, opts = {}) {
    if (!room || !host || host.game !== "minesweeper") {
      return { ok: false, code: "MS_HOST_NOT_FOUND", message: "میز مین‌روب پیدا نشد." };
    }
    deps.cancelHostCleanup(room, host.code);
    const aiRoom = Boolean(opts.aiRoom);
    const forceNew = Boolean(opts.forceNew || msg.forceNew);
    let mode = normalizeMinesweeperMode(host.msMode || (room && room.msMode), "");
    if (!mode) mode = inferMinesweeperMode(room);
    host.msMode = mode;
    const N = playersForMode(mode);
    const config = normalizeMinesweeperConfig(
      Object.assign({}, host.minesweeperConfig || {}, msg || {}),
      host.minesweeperConfig || {}
    );
    host.minesweeperConfig = config;
    if (!Array.isArray(host.players)) host.players = [];

    if (host.match && host.match.phase !== "ended") {
      if (!forceNew) {
        sendState(room, host);
        return { ok: true, match: host.match, reused: true };
      }
      if (host.match.ms) {
        host.match.ms.cancelled = true;
        clearTimers(host.match);
      }
    }

    const built = buildSeatsAndFill(host, config, aiRoom, N);
    if (!built.ok) return built;

    host.maxPlayers = N;
    host.botSeats = built.botSeats.slice();
    host.botCount = built.botSeats.length;
    host.botNames = built.botNames.slice();
    host.isAiHost = aiRoom;
    host.humanSlots = Math.max(1, N - built.botSeats.length);

    const now = Date.now();
    const st = createMinesweeperState(host, built.seats, config, now);
    const match = {
      game: "minesweeper",
      phase: "playing",
      createdAt: now,
      targetScore: 0,
      turnSec: 0,
      turnDeadline: 0,
      specials: null,
      seats: built.seats,
      aiRoom,
      msMode: mode,
      config: Object.assign({}, config),
      ms: st,
      cancelVotes: new Set(),
      xpSummary: null,
      penaltyAppliedOnce: false,
      botTimers: new Set(),
      endTimer: null,
      lastBroadcastBytes: 0,
      statusText: `بازی مین‌روب نوبتی «پیدا کردن بمب‌ها» (${modeDisplayLabel(mode, aiRoom)}) شروع شد؛ ${faNum(config.durationSec)} ثانیه فرصت دارید و نوبت اول با ${(st.units[st.turnUnit] && st.units[st.turnUnit].label) || "بازیکن اول"} است.${mode === "team2v2" ? " در هر نوبت هر دو هم‌تیمی یک خانه را برای تیم خود انتخاب می‌کنند." : ""}`,
    };
    host.match = match;

    sendMatchStart(room, host, match);
    driveMatch(room, host, match);
    deps.broadcastRoomState(room);
    return { ok: true, match };
  }

  // -----------------------------------------------------------------------
  // Public payloads
  // -----------------------------------------------------------------------

  function buildSeatsPublic(match, ended) {
    const st = match.ms;
    return match.seats.map((s) => {
      const ui = st.seatUnit[s.seat];
      const u = st.units[ui];
      const forfeited = Boolean(st.forfeited && st.forfeited[s.seat]) || Boolean(st.forfeitedUnit && st.forfeitedUnit[ui]);
      return {
        seat: s.seat,
        name: s.name,
        isBot: Boolean(s.isBot),
        isAdmin: Boolean(s.isAdmin),
        connected: s.isBot ? true : isOpenWs(s.ws),
        left: Boolean(s.left) || forfeited,
        forfeited,
        unitId: ui,
        score: Number(u.bombsFound) || 0,
        bombsFound: Number(u.bombsFound) || 0,
        misses: Number(u.misses) || 0,
        lives: 0,
        hits: 0,
        eliminated: false,
        cleared: false,
        lockUntil: 0,
      };
    });
  }

  function buildUnitsPublic(match, ended) {
    const st = match.ms;
    const turnId = ended ? -1 : effectiveTurnUnit(st);
    return st.units.map((u) => {
      const forfeited = Boolean(st.forfeitedUnit && st.forfeitedUnit[u.id]);
      return {
        id: u.id,
        seats: u.seats.slice(),
        label: u.label,
        score: Number(u.bombsFound) || 0,
        bombsFound: Number(u.bombsFound) || 0,
        misses: Number(u.misses) || 0,
        turns: Number(u.turns) || 0,
        lastBombAt: Number(u.lastBombAt) || 0,
        activeTurn: !forfeited && turnId === u.id,
        lives: 0,
        hits: 0,
        eliminated: false,
        cleared: false,
        forfeited,
        finishedAt: u.finishedAt || 0,
        lockUntil: 0,
        flagCount: 0,
        revealedCount: 0,
        clearBonus: 0,
      };
    });
  }

  function publicPayload(room, host, seatIndex, role = "player") {
    const match = host.match;
    const st = match.ms;
    const config = match.config || MS_DEFAULT_CONFIG;
    const isObserver = role === "observer" || Number(seatIndex) < 0;
    const mySeat = isObserver ? -1 : Number(seatIndex);
    const now = Date.now();
    const phase = match.phase;
    const ended = phase === "ended";
    const myUnitId = mySeat >= 0 && st.seatUnit[mySeat] != null ? st.seatUnit[mySeat] : -1;
    const myUnit = myUnitId >= 0 ? st.units[myUnitId] : null;
    const sharedView = msCore.encodeSharedView(st.shared, st.board);
    const turnUnitId = ended ? -1 : effectiveTurnUnit(st);
    const turnUnitObj = turnUnitId >= 0 ? st.units[turnUnitId] : null;
    const turnSeats = turnUnitObj ? turnUnitObj.seats.slice() : [];
    const turnPickedSeats = ended ? [] : turnSeats.filter((si) => Boolean(st.turnPicked && st.turnPicked[si]));
    const turnPickCells = st.turnPickCell || {};
    const turnPicks = ended
      ? []
      : turnSeats
          .filter((si) => Number.isInteger(turnPickCells[si]))
          .map((si) => ({ seat: si, index: turnPickCells[si] }));
    const lastPickCells = st.lastPicks || {};
    const lastPicks = Object.keys(lastPickCells)
      .map((k) => ({ seat: Number(k), index: lastPickCells[k] }))
      .filter((x) => Number.isInteger(x.seat) && Number.isInteger(x.index))
      .sort((a, b) => a.seat - b.seat);
    const ownerCells = st.cellOwners || {};
    const cellOwners = Object.keys(ownerCells)
      .map((k) => ({ seat: Number(ownerCells[k]), index: Number(k) }))
      .filter((x) => Number.isInteger(x.seat) && Number.isInteger(x.index))
      .sort((a, b) => a.index - b.index);
    const turnIsBot = Boolean(turnUnitObj && !unitHasHuman(match, st, turnUnitObj.id));
    const mySeatObj = mySeat >= 0 && mySeat < match.seats.length ? match.seats[mySeat] : null;
    const myPicked = !ended && mySeat >= 0 && Boolean(st.turnPicked && st.turnPicked[mySeat]);
    const myTurn = Boolean(
      !ended &&
      !isObserver &&
      mySeat >= 0 &&
      st.seatUnit[mySeat] === turnUnitId &&
      mySeatObj &&
      !mySeatObj.left &&
      !(st.forfeited && st.forfeited[mySeat]) &&
      !myPicked
    );
    const myUnitPublic = myUnit
      ? {
          id: myUnit.id,
          label: myUnit.label,
          seats: myUnit.seats.slice(),
          view: sharedView,
          score: Number(myUnit.bombsFound) || 0,
          bombsFound: Number(myUnit.bombsFound) || 0,
          misses: Number(myUnit.misses) || 0,
          turns: Number(myUnit.turns) || 0,
          lastBombAt: Number(myUnit.lastBombAt) || 0,
          lives: 0,
          hits: 0,
          eliminated: false,
          cleared: false,
          finished: Boolean(myUnit.finished),
          finishedAt: myUnit.finishedAt || 0,
          flagCount: 0,
          revealedCount: 0,
          clearBonus: 0,
          lockUntil: 0,
        }
      : null;

    const state = {
      game: "minesweeper",
      phase,
      mode: st.mode,
      unitMode: st.unitMode,
      ruleset: "find_bombs",
      turnBased: true,
      config: Object.assign({}, config),
      aiRoom: Boolean(match.aiRoom),
      seats: buildSeatsPublic(match, ended),
      units: buildUnitsPublic(match, ended),
      mySeat,
      myUnitId,
      myUnit: myUnitPublic,
      view: sharedView,
      turnUnit: turnUnitId,
      turnSeats,
      turnPickedSeats,
      turnPicks,
      lastPicks,
      cellOwners,
      turnUnitLabel: turnUnitObj ? turnUnitObj.label : "",
      turnIsBot,
      myPicked,
      myTurn,
      bombsFoundTotal: st.shared.foundCount,
      totalBombs: st.board.mines,
      board: {
        rows: st.board.rows,
        cols: st.board.cols,
        total: st.board.total,
        mines: st.board.mines,
        difficulty: st.board.difficulty || config.difficulty,
        opening: st.board.opening,
      },
      // Full layout + seed are only exposed once the match has ended.
      solution: ended ? msCore.encodeSolution(st.board) : null,
      seed: ended ? st.seed : null,
      maxLives: 0,
      flagLimit: st.board.mines,
      hitPenalty: 0,
      clearBonus: 0,
      lockMs: 0,
      durationSec: Number(config.durationSec) || MS_DEFAULT_CONFIG.durationSec,
      startedAt: st.startedAt || 0,
      endsAt: st.endsAt || 0,
      finalResults: ended ? st.results : null,
      statusText: match.statusText || "",
      observersCount: (host.observers || []).length,
      cancelVotesCount: (match.cancelVotes && match.cancelVotes.size) || 0,
      cancelVotesRequired: cancelVotesRequiredFor(match),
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
    const isObserver = role === "observer" || Number(seatIndex) < 0;
    const mySeat = isObserver ? -1 : Number(seatIndex);
    let mode = normalizeMinesweeperMode(host.msMode || (room && room.msMode), "");
    if (!mode) mode = inferMinesweeperMode(room);
    const N = playersForMode(mode);
    const config = normalizeMinesweeperConfig(host.minesweeperConfig || {}, {});
    const spec = msCore.difficultySpec(config.difficulty);
    const seats = [];
    const players = Array.isArray(host.players) ? host.players : [];
    for (let s = 0; s < N; s++) {
      const p = players.find((pl) => Number(pl.seat) === s);
      seats.push({
        seat: s,
        name: p ? p.name : `صندلی ${s + 1}`,
        isBot: false,
        isAdmin: p ? Boolean(deps.isAdminUser(p.name)) : false,
        connected: p ? isOpenWs(p.ws) : false,
        left: false,
        empty: !p,
        team: mode === "team2v2" ? (s % 2 === 0 ? "A" : "B") : null,
      });
    }
    return {
      type: "MATCH_STATE",
      roomId: room.id,
      hostCode: host.code,
      role: isObserver ? "observer" : "player",
      mySeat,
      state: {
        game: "minesweeper",
        phase: "lobby",
        mode,
        unitMode: mode === "team2v2" ? "team" : "seat",
        ruleset: "find_bombs",
        turnBased: true,
        config,
        aiRoom: Boolean(deps.isRoomAiMode(room)),
        seats,
        units: [],
        mySeat,
        myUnitId: -1,
        myUnit: null,
        view: null,
        turnUnit: -1,
        turnSeats: [],
        turnPickedSeats: [],
        turnPicks: [],
        lastPicks: [],
        cellOwners: [],
        turnUnitLabel: "",
        turnIsBot: false,
        myPicked: false,
        myTurn: false,
        bombsFoundTotal: 0,
        totalBombs: spec.mines,
        board: {
          rows: spec.rows,
          cols: spec.cols,
          total: spec.rows * spec.cols,
          mines: spec.mines,
          difficulty: spec.key,
          opening: -1,
        },
        solution: null,
        seed: null,
        maxLives: 0,
        flagLimit: spec.mines,
        hitPenalty: 0,
        clearBonus: 0,
        lockMs: 0,
        durationSec: config.durationSec,
        startedAt: 0,
        endsAt: 0,
        finalResults: null,
        statusText: "در انتظار شروع بازی نوبتی «پیدا کردن بمب‌ها» توسط هاست...",
        observersCount: (host.observers || []).length,
        cancelVotesCount: 0,
        cancelVotesRequired: mode === "2p" ? 2 : 4,
        cancelVotesSeats: [],
        serverTime: Date.now(),
      },
    };
  }

  return {
    normalizeMinesweeperConfig,
    playersForMode,
    inferRoomMode: inferMinesweeperMode,
    normalizeMode: normalizeMinesweeperMode,
    modeOfHost: (host) => normalizeMinesweeperMode(host && host.msMode, "2p"),
    startHostMatch,
    applyHumanAction,
    forfeitSeat,
    cancelMatch,
    cancelVotesRequired: (match) => cancelVotesRequiredFor(match),
    resetHostAfterCancel,
    clearTimers,
    refreshSeats,
    applyHostConfig,
    publicPayload,
    buildLobbyPayload,
  };
}

module.exports = {
  createMinesweeperEngine,
  normalizeMinesweeperConfig,
  normalizeMinesweeperMode,
  inferMinesweeperMode,
  playersForMode,
  MS_LADDER_WIN,
  MS_LADDER_LOSS,
  MS_LADDER_DELTAS_FFA,
  MS_XP_WIN,
  MS_XP_LOSS,
  MS_XP_DELTAS_FFA,
  MS_LIVES,
  MS_HIT_PENALTY,
  MS_CLEAR_BONUS,
  MS_LOCK_MS,
  MS_DEFAULT_CONFIG,
  MS_MODE_LABELS,
  MS_AI_MODE_LABELS,
  MS_BOT_NAME_POOL,
};
