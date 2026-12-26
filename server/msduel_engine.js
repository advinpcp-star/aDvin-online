// Advin Competitive Minesweeper — Turn-Based Duel (gameMode: "msduel").
// Reuses the shared Minesweeper core (public/minesweeper-core.js) for board
// generation, flood-fill reveal, bot deduction, view encoding and the final
// solution map, and layers the duel rules on top: two players share one
// server-generated board, mines stay server-side until revealed or match end,
// flagging is a free action, each hit costs the acting player one life
// (3/5/10, default 3, locked by the server at match start), reaching 0 lives
// loses immediately, and if every safe cell is revealed the server resolves
// the winner by score (lives×5 + safe cells revealed by that player), then
// revealed count, then fewer hits, otherwise a draw. The existing Minesweeper
// engine, core and pages are untouched.

const crypto = require("crypto");
const msCore = require("./public/minesweeper-core.js");

const MSDUEL_TURN_SEC = 20;
const MSDUEL_TURN_SEC_MIN = 15;
const MSDUEL_TURN_SEC_MAX = 30;
const MSDUEL_LIVES_CHOICES = [3, 5, 10];
const MSDUEL_TIMEOUT_MODES = ["pass", "forfeit"];
const MSDUEL_BOT_DIFFICULTIES = ["easy", "medium", "hard"];
const MSDUEL_DEFAULT_CONFIG = {
  difficulty: "medium",
  lives: 3,
  turnSec: MSDUEL_TURN_SEC,
  timeout: "pass",
  botDifficulty: "medium",
};
const MSDUEL_MAX_CONSECUTIVE_TIMEOUTS = 3;
const MSDUEL_LADDER_WIN = 20;
const MSDUEL_LADDER_LOSS = -8;
const MSDUEL_LADDER_DRAW = 2;
const MSDUEL_XP_WIN = 100;
const MSDUEL_XP_LOSS = 25;
const MSDUEL_XP_DRAW = 50;
const MSDUEL_LIFE_SCORE = 5;
const MSDUEL_BOT_NAME_POOL = [
  "بات مین‌روب",
  "استاد مین",
  "مین‌یاب",
  "پهلوان مین",
  "مین‌آموز",
  "کدخدا مین",
  "مین‌دان",
  "هم‌مین",
];

function faNum(n) {
  return String(n).replace(/\d/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[Number(d)]);
}

function normalizeMsDuelConfig(raw, base) {
  const r = raw && typeof raw === "object" ? raw : {};
  const b = base && typeof base === "object" ? base : {};
  const difficulty = msCore.normalizeDifficulty(
    r.difficulty != null ? r.difficulty : b.difficulty != null ? b.difficulty : MSDUEL_DEFAULT_CONFIG.difficulty
  );
  const rawLives = Number(r.lives != null ? r.lives : b.lives);
  const lives = MSDUEL_LIVES_CHOICES.includes(rawLives) ? rawLives : MSDUEL_DEFAULT_CONFIG.lives;
  const rawTurn = Number(r.turnSec != null ? r.turnSec : b.turnSec);
  const turnSec = Number.isFinite(rawTurn)
    ? Math.max(MSDUEL_TURN_SEC_MIN, Math.min(MSDUEL_TURN_SEC_MAX, Math.round(rawTurn)))
    : MSDUEL_DEFAULT_CONFIG.turnSec;
  const rawTimeout = String(
    r.timeout != null ? r.timeout : b.timeout != null ? b.timeout : MSDUEL_DEFAULT_CONFIG.timeout
  )
    .trim()
    .toLowerCase();
  const timeout = MSDUEL_TIMEOUT_MODES.includes(rawTimeout) ? rawTimeout : MSDUEL_DEFAULT_CONFIG.timeout;
  const rawDiff = String(
    r.botDifficulty != null ? r.botDifficulty : b.botDifficulty != null ? b.botDifficulty : MSDUEL_DEFAULT_CONFIG.botDifficulty
  )
    .trim()
    .toLowerCase();
  const botDifficulty = MSDUEL_BOT_DIFFICULTIES.includes(rawDiff) ? rawDiff : MSDUEL_DEFAULT_CONFIG.botDifficulty;
  return { difficulty, lives, turnSec, timeout, botDifficulty };
}

function createMsDuelEngine(deps) {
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
    const pool = MSDUEL_BOT_NAME_POOL.filter((n) => !used.has(normalizeKey(n)));
    for (let i = pool.length - 1; i > 0; i--) {
      const j = crypto.randomInt(0, i + 1);
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    const out = [];
    for (let i = 0; i < count; i++) {
      let name = pool[i] || `بات مین‌روب ${i + 1}`;
      let suffix = 2;
      while (used.has(normalizeKey(name))) name = `${pool[i] || `بات مین‌روب ${i + 1}`} ${suffix++}`;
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
          code: "MSDUEL_NEEDS_PLAYERS",
          message: "برای شروع مین‌روب رقابتی باید هر دو صندلی با بازیکن واقعی پر شود؛ برای بازی با بات از میز AI استفاده کن.",
        };
      }
    }
    const allReady = humans.length > 0 && humans.every((p) => Boolean(p.ready));
    if (!allReady) {
      return {
        ok: false,
        code: "MSDUEL_NOT_READY",
        message: "همهٔ بازیکنان داخل میز باید ابتدا «آماده‌ام» را بزنند.",
      };
    }
    const botSeats = [];
    const botNames = [];
    if (aiRoom) {
      if (!humans.length) {
        return {
          ok: false,
          code: "MSDUEL_NEEDS_PLAYERS",
          message: "برای شروع بازی حداقل یک بازیکن باید داخل میز باشد.",
        };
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
            botDifficulty: config.botDifficulty,
          };
          botSeats.push(s);
          botNames.push(botName);
        });
      }
    }
    return { ok: true, seats, botSeats, botNames };
  }

  function scoreFor(st, seat) {
    return (Number(st.revealedBy[seat]) || 0) + (Number(st.lives[seat]) || 0) * MSDUEL_LIFE_SCORE;
  }

  function createMsDuelState(config, firstSeat) {
    const seed = crypto.randomBytes(8).toString("hex");
    const board = msCore.generateBoard(seed, config.difficulty);
    return {
      seed,
      board,
      shared: msCore.createSharedState(board),
      flags: new Array(board.total).fill(false),
      flagCount: 0,
      livesMax: config.lives,
      lives: [config.lives, config.lives],
      hits: [0, 0],
      revealedBy: [0, 0],
      turn: firstSeat === 1 ? 1 : 0,
      moveCount: 0,
      lastAction: null,
      consecutiveTimeouts: [0, 0],
      awarded: false,
      finalizing: false,
      cancelled: false,
      results: null,
      winnerSeat: null,
      reason: null,
      draw: false,
      config: Object.assign({}, config),
    };
  }

  function buildView(st) {
    let out = "";
    for (let i = 0; i < st.board.total; i++) {
      if (st.shared.open[i]) out += String(st.board.adj[i]);
      else if (st.shared.found[i]) out += "X";
      else if (st.flags[i]) out += "F";
      else out += "?";
    }
    return out;
  }

  function sendMatchStart(room, host, match) {
    const totalBots = match.seats.filter((s) => s.isBot).length;
    const base = {
      type: "MATCH_START",
      roomId: room.id,
      hostCode: host.code,
      game: "msduel",
      aiMode: totalBots > 0,
      aiRoom: Boolean(match.aiRoom),
      bots: totalBots,
      aiNames: match.seats.filter((s) => s.isBot).map((s) => s.name),
      targetScore: 0,
      turnSec: match.config.turnSec,
      specials: null,
      msduelConfig: Object.assign({}, match.config),
    };
    for (const p of host.players || []) {
      deps.send(p.ws, Object.assign({}, base, { role: "player", seat: Number(p.seat) }));
    }
    for (const obs of host.observers || []) {
      deps.send(obs.ws, Object.assign({}, base, { role: "observer", seat: -1 }));
    }
  }

  function driveMatch(room, host, match) {
    if (!match || host.match !== match) return;
    const st = match.msduel;
    if (!st || st.cancelled || match.phase !== "playing") {
      match.turnDeadline = 0;
      sendState(room, host);
      return;
    }
    clearActorTimers(match);
    const actorSeat = match.seats[st.turn];
    const sec = Number(match.config.turnSec) || MSDUEL_TURN_SEC;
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
      }, 650 + crypto.randomInt(0, 350));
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

  function finalizeAsync(room, host, match, outcome) {
    finalizeMatch(room, host, match, outcome).catch((err) => {
      if (deps.logError) deps.logError(err);
    });
  }

  function resolveCleared(st) {
    const s0 = scoreFor(st, 0);
    const s1 = scoreFor(st, 1);
    if (s0 !== s1) return s0 > s1 ? 0 : 1;
    if (st.revealedBy[0] !== st.revealedBy[1]) return st.revealedBy[0] > st.revealedBy[1] ? 0 : 1;
    if (st.lives[0] !== st.lives[1]) return st.lives[0] > st.lives[1] ? 0 : 1;
    if (st.hits[0] !== st.hits[1]) return st.hits[0] < st.hits[1] ? 0 : 1;
    return null;
  }

  function advanceTurn(room, host, match) {
    const st = match.msduel;
    st.turn = st.turn === 0 ? 1 : 0;
    driveMatch(room, host, match);
  }

  function applyRevealInternal(room, host, match, seat, index) {
    const st = match.msduel;
    const seatObj = match.seats[seat];
    if (!seatObj) return { ok: false, code: "MSDUEL_NOT_SEATED", message: "شما بازیکن این میز نیستید." };
    if (match.phase !== "playing" || st.cancelled || st.awarded || st.finalizing) {
      return { ok: false, code: "MSDUEL_NOT_PLAYING", message: "بازی در جریان نیست." };
    }
    if (st.turn !== seat) return { ok: false, code: "MSDUEL_NOT_YOUR_TURN", message: "نوبت شما نیست." };
    const total = st.board.total;
    const idx = Number(index);
    if (!Number.isInteger(idx) || idx < 0 || idx >= total) {
      return { ok: false, code: "MSDUEL_BAD_CELL", message: "خانهٔ انتخاب‌شده نامعتبر است." };
    }
    if (st.shared.open[idx] || st.shared.found[idx]) {
      return { ok: false, code: "MSDUEL_ALREADY_OPEN", message: "این خانه قبلاً باز شده است." };
    }
    if (st.flags[idx]) {
      return { ok: false, code: "MSDUEL_FLAGGED", message: "این خانه پرچم دارد؛ ابتدا پرچم را بردار." };
    }
    const pick = msCore.applySharedPick(st.shared, st.board, idx);
    if (!pick.ok) {
      return { ok: false, code: "MSDUEL_" + String(pick.code || "BAD_MOVE"), message: pick.message || "حرکت نامعتبر است." };
    }
    st.moveCount = (Number(st.moveCount) || 0) + 1;
    st.consecutiveTimeouts[seat] = 0;
    const base = {
      seat,
      index: idx,
      row: Math.floor(idx / st.board.cols),
      col: idx % st.board.cols,
      symbol: seat === 0 ? "X" : "O",
    };
    if (pick.kind === "bomb") {
      st.hits[seat] = (Number(st.hits[seat]) || 0) + 1;
      st.lives[seat] = Math.max(0, (Number(st.lives[seat]) || 0) - 1);
      st.lastAction = Object.assign({}, base, {
        type: "reveal",
        kind: "bomb",
        livesLeft: st.lives[seat],
        revealed: 0,
      });
      match.statusText = `${seatObj.name} روی مین زد! یک جان از دست داد (${faNum(st.lives[seat])} جان باقی مانده).`;
      if (st.lives[seat] <= 0) {
        match.statusText = `${seatObj.name} روی مین زد و هر ${faNum(st.livesMax)} جانش را از دست داد؛ باخت.`;
        finalizeAsync(room, host, match, { winnerSeat: seat === 0 ? 1 : 0, reason: "lives" });
        return { ok: true, kind: "bomb", livesLeft: 0, ended: true };
      }
      advanceTurn(room, host, match);
      return { ok: true, kind: "bomb", livesLeft: st.lives[seat] };
    }
    const revealed = Number(pick.revealed) || 0;
    st.revealedBy[seat] = (Number(st.revealedBy[seat]) || 0) + revealed;
    st.lastAction = Object.assign({}, base, { type: "reveal", kind: "safe", revealed });
    match.statusText = `${seatObj.name} خانهٔ ${faNum(idx + 1)} را باز کرد (${faNum(revealed)} خانه).`;
    const safe = msCore.safeTotal(st.board);
    if (st.shared.revealedCount >= safe) {
      const winnerSeat = resolveCleared(st);
      const s0 = scoreFor(st, 0);
      const s1 = scoreFor(st, 1);
      match.statusText = `همهٔ خانه‌های امن باز شدند؛ امتیاز: ${faNum(s0)} در برابر ${faNum(s1)}.`;
      finalizeAsync(room, host, match, { winnerSeat, reason: "cleared" });
      return { ok: true, kind: "safe", revealed, ended: true };
    }
    advanceTurn(room, host, match);
    return { ok: true, kind: "safe", revealed };
  }

  function applyFlagInternal(room, host, match, seat, index) {
    const st = match.msduel;
    const seatObj = match.seats[seat];
    if (!seatObj) return { ok: false, code: "MSDUEL_NOT_SEATED", message: "شما بازیکن این میز نیستید." };
    if (match.phase !== "playing" || st.cancelled || st.awarded || st.finalizing) {
      return { ok: false, code: "MSDUEL_NOT_PLAYING", message: "بازی در جریان نیست." };
    }
    const total = st.board.total;
    const idx = Number(index);
    if (!Number.isInteger(idx) || idx < 0 || idx >= total) {
      return { ok: false, code: "MSDUEL_BAD_CELL", message: "خانهٔ انتخاب‌شده نامعتبر است." };
    }
    if (st.shared.open[idx] || st.shared.found[idx]) {
      return { ok: false, code: "MSDUEL_ALREADY_OPEN", message: "خانه‌های بازشده را نمی‌توان پرچم‌گذاری کرد." };
    }
    const next = !st.flags[idx];
    st.flags[idx] = next;
    st.flagCount = Math.max(0, (Number(st.flagCount) || 0) + (next ? 1 : -1));
    st.lastAction = {
      type: "flag",
      seat,
      index: idx,
      flagged: next,
      symbol: seat === 0 ? "X" : "O",
    };
    match.statusText = next
      ? `${seatObj.name} روی خانهٔ ${faNum(idx + 1)} پرچم گذاشت.`
      : `${seatObj.name} پرچم خانهٔ ${faNum(idx + 1)} را برداشت.`;
    return { ok: true, flagged: next, flagCount: st.flagCount };
  }

  // ---- bot ----

  function botPickCell(st, difficulty) {
    const total = st.board.total;
    const hidden = [];
    for (let i = 0; i < total; i++) {
      if (!st.shared.open[i] && !st.shared.found[i] && !st.flags[i]) hidden.push(i);
    }
    if (!hidden.length) return null;
    const useDeduction = difficulty === "hard" || (difficulty === "medium" && Math.random() < 0.6);
    if (useDeduction) {
      const rng = msCore.makeRng(`${st.seed}:bot:${st.moveCount}:${st.turn}`);
      for (let attempt = 0; attempt < 12; attempt++) {
        const pick = msCore.pickBotBombMove(st.shared, st.board, rng);
        if (pick != null && hidden.includes(pick)) return pick;
      }
    }
    return hidden[Math.floor(Math.random() * hidden.length)];
  }

  function runBotStep(room, host, match) {
    if (!match || host.match !== match || match.phase !== "playing") return;
    const st = match.msduel;
    if (!st || st.cancelled || st.awarded || st.finalizing) return;
    const botSeat = match.seats[st.turn];
    if (!botSeat || !botSeat.isBot) {
      driveMatch(room, host, match);
      return;
    }
    const difficulty = (match.config && match.config.botDifficulty) || "medium";
    const idx = botPickCell(st, difficulty);
    if (idx === null) {
      const other = st.turn === 0 ? 1 : 0;
      finalizeAsync(room, host, match, { winnerSeat: other, reason: "cleared" });
      return;
    }
    applyRevealInternal(room, host, match, st.turn, idx);
  }

  function handleHumanTimeout(room, host, match) {
    if (!match || host.match !== match || match.phase !== "playing") return;
    const st = match.msduel;
    if (!st || st.cancelled || st.awarded || st.finalizing) return;
    const seat = st.turn;
    const seatObj = match.seats[seat];
    if (!seatObj || seatObj.isBot || seatObj.left) {
      driveMatch(room, host, match);
      return;
    }
    const cfg = st.config || match.config || MSDUEL_DEFAULT_CONFIG;
    if (cfg.timeout === "forfeit") {
      match.statusText = `زمان نوبت ${seatObj.name} تمام شد و بازی را باخت.`;
      finalizeAsync(room, host, match, { winnerSeat: seat === 0 ? 1 : 0, reason: "timeout" });
      return;
    }
    st.consecutiveTimeouts[seat] = (Number(st.consecutiveTimeouts[seat]) || 0) + 1;
    if (st.consecutiveTimeouts[seat] >= MSDUEL_MAX_CONSECUTIVE_TIMEOUTS) {
      match.statusText = `${seatObj.name} ${faNum(MSDUEL_MAX_CONSECUTIVE_TIMEOUTS)} بار پشت‌سرهم نوبتش را از دست داد و بازی را باخت.`;
      finalizeAsync(room, host, match, { winnerSeat: seat === 0 ? 1 : 0, reason: "timeout" });
      return;
    }
    match.statusText = `زمان نوبت ${seatObj.name} تمام شد؛ نوبت به حریف منتقل شد (${faNum(st.consecutiveTimeouts[seat])}/${faNum(
      MSDUEL_MAX_CONSECUTIVE_TIMEOUTS
    )}).`;
    st.turn = seat === 0 ? 1 : 0;
    driveMatch(room, host, match);
  }

  function startHostMatch(room, host, msg = {}, opts = {}) {
    if (!room || !host || host.game !== "msduel") {
      return { ok: false, code: "MSDUEL_HOST_NOT_FOUND", message: "میز مین‌روب رقابتی پیدا نشد." };
    }
    deps.cancelHostCleanup(room, host.code);
    const aiRoom = Boolean(opts.aiRoom);
    const forceNew = Boolean(opts.forceNew || msg.forceNew);
    const config = normalizeMsDuelConfig(
      Object.assign({}, host.msduelConfig || {}, msg || {}),
      host.msduelConfig || {}
    );
    host.msduelConfig = config;
    if (!Array.isArray(host.players)) host.players = [];

    if (host.match && host.match.phase !== "ended") {
      if (!forceNew) {
        sendState(room, host);
        return { ok: true, match: host.match, reused: true };
      }
      if (host.match.msduel) {
        host.match.msduel.cancelled = true;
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
    const st = createMsDuelState(config, 0);
    const match = {
      game: "msduel",
      phase: "playing",
      createdAt: now,
      targetScore: 0,
      turnSec: config.turnSec,
      turnDeadline: 0,
      specials: null,
      seats: built.seats,
      aiRoom,
      config: Object.assign({}, config),
      msduel: st,
      cancelVotes: new Set(),
      xpSummary: null,
      penaltyAppliedOnce: false,
      botTimer: null,
      turnTimer: null,
      lastBroadcastBytes: 0,
      statusText: `بازی شروع شد؛ هر بازیکن ${faNum(config.lives)} جان دارد. نوبت ${built.seats[0].name} است.`,
    };
    host.match = match;

    sendMatchStart(room, host, match);
    driveMatch(room, host, match);
    deps.broadcastRoomState(room);
    return { ok: true, match };
  }

  function applyHumanAction(room, host, seatIndex, action) {
    const match = host && host.match;
    if (!match || match.game !== "msduel" || match.phase !== "playing") {
      return { ok: false, code: "MSDUEL_NOT_PLAYING", message: "بازی در جریان نیست." };
    }
    const st = match.msduel;
    if (!st || st.cancelled || st.awarded || st.finalizing) {
      return { ok: false, code: "MSDUEL_NOT_PLAYING", message: "بازی در جریان نیست." };
    }
    const seat = Number(seatIndex);
    if (seat !== 0 && seat !== 1) {
      return { ok: false, code: "MSDUEL_NOT_SEATED", message: "شما بازیکن این میز نیستید." };
    }
    const seatObj = match.seats[seat];
    if (!seatObj || seatObj.isBot || seatObj.left) {
      return { ok: false, code: "MSDUEL_NOT_SEATED", message: "شما بازیکن این میز نیستید." };
    }
    const type = String((action && action.type) || "");
    if (type === "reveal") {
      return applyRevealInternal(room, host, match, seat, Number(action.index != null ? action.index : action.cell));
    }
    if (type === "flag") {
      const res = applyFlagInternal(room, host, match, seat, Number(action.index != null ? action.index : action.cell));
      if (res.ok) sendState(room, host);
      return res;
    }
    if (type === "resign") {
      match.statusText = `${seatObj.name} بازی را واگذار کرد.`;
      finalizeAsync(room, host, match, { winnerSeat: seat === 0 ? 1 : 0, reason: "resign" });
      return { ok: true, resigned: true };
    }
    return { ok: false, code: "MSDUEL_UNKNOWN_ACTION", message: "درخواست نامعتبر است." };
  }

  async function finalizeMatch(room, host, match, outcome = {}) {
    if (!match || match.game !== "msduel" || !match.msduel) return;
    const st = match.msduel;
    if (st.finalizing || st.awarded) return;
    if (st.cancelled) return;
    st.finalizing = true;
    clearTimers(match);

    const reason = String(outcome.reason || "lives");
    const isDraw = outcome.winnerSeat === null || outcome.winnerSeat === undefined;
    const winnerSeat = isDraw ? null : Number(outcome.winnerSeat) === 1 ? 1 : 0;
    const aiRoom = Boolean(match.aiRoom);
    const humanKeys = new Set(
      match.seats
        .filter((s) => s && !s.isBot)
        .map((s) => normalizeKey(s.name))
        .filter(Boolean)
    );
    const rewardsApplied = !aiRoom && humanKeys.size >= 2;
    const cfg = st.config || match.config || MSDUEL_DEFAULT_CONFIG;

    const perSeat = match.seats.map((s) => {
      const isBot = Boolean(s.isBot);
      const isWinner = !isDraw && s.seat === winnerSeat;
      let ladderDelta = 0;
      let xpDelta = 0;
      if (rewardsApplied && !isBot) {
        if (isDraw) {
          ladderDelta = MSDUEL_LADDER_DRAW;
          xpDelta = MSDUEL_XP_DRAW;
        } else {
          ladderDelta = isWinner ? MSDUEL_LADDER_WIN : MSDUEL_LADDER_LOSS;
          xpDelta = isWinner ? MSDUEL_XP_WIN : MSDUEL_XP_LOSS;
        }
      }
      return {
        seat: s.seat,
        name: s.name,
        symbol: s.seat === 0 ? "X" : "O",
        isBot,
        isAdmin: Boolean(s.isAdmin),
        left: Boolean(s.left),
        won: isWinner,
        draw: isDraw,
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
        livesLeft: Number(st.lives[s.seat]) || 0,
        livesMax: Number(st.livesMax) || cfg.lives,
        hits: Number(st.hits[s.seat]) || 0,
        revealedCount: Number(st.revealedBy[s.seat]) || 0,
        score: scoreFor(st, s.seat),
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
              if (!ladders.msduel || typeof ladders.msduel !== "object") {
                ladders.msduel = { points: 1000, wins: 0, losses: 0, draws: 0, season: 1, ai: { wins: 0, losses: 0, draws: 0 } };
              }
              const dl = ladders.msduel;
              if (!dl.ai || typeof dl.ai !== "object") dl.ai = { wins: 0, losses: 0, draws: 0 };
              if (rewardsApplied) {
                dl.points = (Number(dl.points) || 1000) + row.ladderDelta;
                if (row.draw) dl.draws = (Number(dl.draws) || 0) + 1;
                else if (row.won) dl.wins = (Number(dl.wins) || 0) + 1;
                else dl.losses = (Number(dl.losses) || 0) + 1;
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
              row.ladderPoints = dl.points;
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
    } else {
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
            if (!ladders.msduel || typeof ladders.msduel !== "object") {
              ladders.msduel = { points: 1000, wins: 0, losses: 0, draws: 0, season: 1, ai: { wins: 0, losses: 0, draws: 0 } };
            }
            if (!ladders.msduel.ai || typeof ladders.msduel.ai !== "object") {
              ladders.msduel.ai = { wins: 0, losses: 0, draws: 0 };
            }
            const ai = ladders.msduel.ai;
            if (row.draw) ai.draws = (Number(ai.draws) || 0) + 1;
            else if (row.won) ai.wins = (Number(ai.wins) || 0) + 1;
            else ai.losses = (Number(ai.losses) || 0) + 1;
            row.uid = user.uid ?? null;
            changed = true;
          }
          if (changed) deps.saveUsersStore(store);
        });
      } catch (err) {
        if (deps.logError) deps.logError(err);
      }
    }

    st.awarded = true;
    st.finalizing = false;
    st.winnerSeat = winnerSeat;
    st.reason = reason;
    st.draw = isDraw;
    match.phase = "ended";
    match.turnDeadline = 0;
    resetHostBots(host, match);

    const winnerRow = winnerSeat === null ? null : perSeat.find((r) => r.seat === winnerSeat);
    const winnerName = winnerRow ? winnerRow.name : "";
    let message;
    if (isDraw) {
      message = aiRoom
        ? "مساوی شد! بازی دوستانه با هوش مصنوعی بود و لدر و تجربه تغییری نکرد."
        : "مساوی شد! امتیاز هر دو بازیکن برابر شد.";
    } else if (aiRoom) {
      message = `${winnerName} برنده شد؛ بازی دوستانه با هوش مصنوعی بود و لدر و تجربه تغییری نکرد.`;
    } else if (reason === "resign") {
      message = `${winnerName} برنده شد (حریف بازی را واگذار کرد).`;
    } else if (reason === "left") {
      message = `${winnerName} برنده شد (حریف بازی را ترک کرد).`;
    } else if (reason === "timeout") {
      message = `${winnerName} برنده شد (زمان نوبت حریف تمام شد).`;
    } else if (reason === "cleared") {
      message = `${winnerName} برنده شد (همهٔ خانه‌های امن باز شد و امتیاز بیشتری داشت).`;
    } else {
      message = `${winnerName} برنده شد (حریف همهٔ جان‌هایش را از دست داد).`;
    }
    match.statusText = "پایان بازی";
    st.results = {
      finishedAt: Date.now(),
      winnerSeat,
      winnerName,
      draw: isDraw,
      reason,
      difficulty: st.board.difficulty,
      rows: st.board.rows,
      cols: st.board.cols,
      mines: st.board.mines,
      minesCount: st.board.mines,
      livesMax: Number(st.livesMax) || cfg.lives,
      turnSec: cfg.turnSec,
      timeout: cfg.timeout,
      revealedCount: st.shared.revealedCount,
      safeTotal: msCore.safeTotal(st.board),
      flagCount: st.flagCount,
      seed: st.seed,
      solution: msCore.encodeSolution(st.board),
      ladderApplied: rewardsApplied,
      ladderWin: rewardsApplied ? MSDUEL_LADDER_WIN : 0,
      ladderLoss: rewardsApplied ? MSDUEL_LADDER_LOSS : 0,
      ladderDraw: rewardsApplied ? MSDUEL_LADDER_DRAW : 0,
      xpApplied: rewardsApplied,
      xpWin: rewardsApplied ? MSDUEL_XP_WIN : 0,
      xpLoss: rewardsApplied ? MSDUEL_XP_LOSS : 0,
      xpDraw: rewardsApplied ? MSDUEL_XP_DRAW : 0,
      rankings: perSeat.slice().sort((a, b) => {
        if (a.won !== b.won) return a.won ? -1 : 1;
        if (b.score !== a.score) return b.score - a.score;
        if (b.revealedCount !== a.revealedCount) return b.revealedCount - a.revealedCount;
        return a.seat - b.seat;
      }),
      message,
    };
    sendState(room, host);
    deps.broadcastRoomState(room);
  }

  function forfeitSeat(room, host, name) {
    const match = host && host.match;
    if (!match || match.game !== "msduel" || match.phase === "ended") return false;
    const st = match.msduel;
    if (!st || st.cancelled || st.awarded || st.finalizing) return false;
    const key = normalizeKey(name);
    const seat = match.seats.find((s) => s && !s.isBot && normalizeKey(s.name) === key);
    if (!seat || seat.left) return false;
    seat.left = true;
    seat.ws = null;
    if (Array.isArray(host.players)) {
      host.players = host.players.filter((p) => !(p && Number(p.seat) === seat.seat && normalizeKey(p.name) === key));
    }
    finalizeAsync(room, host, match, { winnerSeat: seat.seat === 0 ? 1 : 0, reason: "left" });
    return true;
  }

  function cancelMatch(match) {
    if (!match || match.game !== "msduel" || !match.msduel) return;
    match.msduel.cancelled = true;
    clearTimers(match);
  }

  function resetHostBots(host) {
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
    if (!match || match.game !== "msduel") return;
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
    if (!host || host.game !== "msduel") return;
    const cfg = normalizeMsDuelConfig(config, host.msduelConfig || {});
    host.msduelConfig = cfg;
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
      symbol: s.seat === 0 ? "X" : "O",
      isBot: Boolean(s.isBot),
      isAdmin: Boolean(s.isAdmin),
      connected: s.isBot ? true : isOpenWs(s.ws),
      left: Boolean(s.left),
    }));
  }

  function publicPayload(room, host, seatIndex, role = "player") {
    const match = host.match;
    const st = match.msduel;
    const config = st.config || match.config || MSDUEL_DEFAULT_CONFIG;
    const isObserver = role === "observer" || Number(seatIndex) < 0;
    const mySeat = isObserver ? -1 : Number(seatIndex);
    const playing = match.phase === "playing";
    const myTurn = Boolean(playing && mySeat >= 0 && st.turn === mySeat);
    const ended = match.phase === "ended";
    const state = {
      game: "msduel",
      phase: match.phase,
      config: Object.assign({}, config),
      aiRoom: Boolean(match.aiRoom),
      seats: buildSeatsPublic(match),
      mySeat,
      mySymbol: mySeat === 0 ? "X" : mySeat === 1 ? "O" : null,
      rows: st.board.rows,
      cols: st.board.cols,
      total: st.board.total,
      difficulty: st.board.difficulty,
      minesCount: st.board.mines,
      view: buildView(st),
      lives: [Number(st.lives[0]) || 0, Number(st.lives[1]) || 0],
      livesMax: Number(st.livesMax) || config.lives,
      hits: [Number(st.hits[0]) || 0, Number(st.hits[1]) || 0],
      revealedBy: [Number(st.revealedBy[0]) || 0, Number(st.revealedBy[1]) || 0],
      scores: [scoreFor(st, 0), scoreFor(st, 1)],
      turn: st.turn,
      turnSeat: st.turn,
      myTurn,
      flagCount: Number(st.flagCount) || 0,
      revealedCount: Number(st.shared.revealedCount) || 0,
      safeTotal: msCore.safeTotal(st.board),
      moveCount: Number(st.moveCount) || 0,
      lastAction: st.lastAction ? Object.assign({}, st.lastAction) : null,
      winnerSeat: st.winnerSeat,
      draw: Boolean(st.draw),
      reason: st.reason || null,
      consecutiveTimeouts: Array.isArray(st.consecutiveTimeouts) ? st.consecutiveTimeouts.slice() : [0, 0],
      maxConsecutiveTimeouts: MSDUEL_MAX_CONSECUTIVE_TIMEOUTS,
      timeSec: Number(config.turnSec) || MSDUEL_TURN_SEC,
      turnDeadline: match.turnDeadline || 0,
      finalResults: ended ? st.results : null,
      solution: ended ? msCore.encodeSolution(st.board) : null,
      seed: ended ? st.seed : null,
      statusText: match.statusText || "",
      observersCount: (host.observers || []).length,
      cancelVotesCount: (match.cancelVotes && match.cancelVotes.size) || 0,
      cancelVotesRequired: 2,
      cancelVotesSeats: match.cancelVotes
        ? match.seats.filter((s) => match.cancelVotes.has(normalizeKey(s.name))).map((s) => s.seat)
        : [],
      serverTime: Date.now(),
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
    const config = normalizeMsDuelConfig(host.msduelConfig || {}, {});
    const isObserver = role === "observer" || Number(seatIndex) < 0;
    const mySeat = isObserver ? -1 : Number(seatIndex);
    const seats = [];
    const players = Array.isArray(host.players) ? host.players : [];
    for (let s = 0; s < 2; s++) {
      const p = players.find((pl) => Number(pl.seat) === s);
      seats.push({
        seat: s,
        name: p ? p.name : `صندلی ${s + 1}`,
        symbol: s === 0 ? "X" : "O",
        isBot: false,
        isAdmin: p ? Boolean(deps.isAdminUser(p.name)) : false,
        connected: p ? isOpenWs(p.ws) : false,
        left: false,
        empty: !p,
      });
    }
    const spec = msCore.difficultySpec(config.difficulty);
    return {
      type: "MATCH_STATE",
      roomId: room.id,
      hostCode: host.code,
      role: isObserver ? "observer" : "player",
      mySeat,
      state: {
        game: "msduel",
        phase: "lobby",
        config,
        aiRoom: Boolean(deps.isRoomAiMode(room)),
        seats,
        mySeat,
        mySymbol: mySeat === 0 ? "X" : mySeat === 1 ? "O" : null,
        rows: spec.rows,
        cols: spec.cols,
        total: spec.rows * spec.cols,
        difficulty: spec.key,
        minesCount: spec.mines,
        view: "",
        lives: [config.lives, config.lives],
        livesMax: config.lives,
        hits: [0, 0],
        revealedBy: [0, 0],
        scores: [config.lives * MSDUEL_LIFE_SCORE, config.lives * MSDUEL_LIFE_SCORE],
        turn: 0,
        turnSeat: 0,
        myTurn: false,
        flagCount: 0,
        revealedCount: 0,
        safeTotal: spec.rows * spec.cols - spec.mines,
        moveCount: 0,
        lastAction: null,
        winnerSeat: null,
        draw: false,
        reason: null,
        consecutiveTimeouts: [0, 0],
        maxConsecutiveTimeouts: MSDUEL_MAX_CONSECUTIVE_TIMEOUTS,
        timeSec: config.turnSec,
        turnDeadline: 0,
        finalResults: null,
        solution: null,
        seed: null,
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
    normalizeMsDuelConfig,
    startHostMatch,
    applyHumanAction,
    forfeitSeat,
    cancelMatch,
    cancelVotesRequired: () => 2,
    resetHostAfterCancel,
    clearTimers,
    refreshSeats,
    applyHostConfig,
    publicPayload,
    buildLobbyPayload,
  };
}

module.exports = {
  createMsDuelEngine,
  normalizeMsDuelConfig,
  MSDUEL_LADDER_WIN,
  MSDUEL_LADDER_LOSS,
  MSDUEL_LADDER_DRAW,
  MSDUEL_XP_WIN,
  MSDUEL_XP_LOSS,
  MSDUEL_XP_DRAW,
  MSDUEL_TURN_SEC,
  MSDUEL_TURN_SEC_MIN,
  MSDUEL_TURN_SEC_MAX,
  MSDUEL_LIVES_CHOICES,
  MSDUEL_TIMEOUT_MODES,
  MSDUEL_MAX_CONSECUTIVE_TIMEOUTS,
  MSDUEL_BOT_DIFFICULTIES,
  MSDUEL_DEFAULT_CONFIG,
};
