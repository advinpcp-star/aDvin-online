// Advin Tic-Tac-Toe (دوز) server-authoritative engine (fifth gameMode: "ttt").
// Rules are shared with the browser through public/ttt-core.js (UMD), which
// follows the reference implementation (tic-tac-toe-main: gameBoard module with
// rows/columns/diagonals + checkWinner). Everything that decides a result —
// turn order, cell ownership, win/draw detection, timers, ladder and XP — lives
// here, so the client can never claim a win it did not earn.
// Isolated module: server.js only calls into it for ttt hosts, so Hokm 4P / 2P /
// Quiz / Backgammon engines stay untouched.

const crypto = require("crypto");
const tttCore = require("./public/ttt-core.js");

const TTT_LADDER_WIN = 20;
const TTT_LADDER_LOSS = -8;
const TTT_LADDER_DRAW = 2;
const TTT_XP_WIN = 100;
const TTT_XP_LOSS = 25;
const TTT_XP_DRAW = 50;
const TTT_TURN_SEC = 30;
const TTT_TURN_SEC_MIN = 10;
const TTT_TURN_SEC_MAX = 120;
// Two consecutive timeouts on the same turn seat forfeit the game.
const TTT_MAX_CONSECUTIVE_TIMEOUTS = 2;
const TTT_BOT_DIFFICULTIES = ["easy", "medium", "hard"];
const TTT_BOT_LABELS = { easy: "آسان", medium: "متوسط", hard: "سخت" };
const TTT_DEFAULT_CONFIG = { turnSec: TTT_TURN_SEC, botDifficulty: "medium" };
const TTT_BOT_NAME_POOL = [
  "بات دوز",
  "استاد دوز",
  "دوزباز",
  "پهلوان دوز",
  "دوزآموز",
  "کدخدا دوز",
  "دوزدان",
  "هم‌دوز",
];

function faNum(n) {
  return String(n).replace(/\d/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[Number(d)]);
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

function normalizeTttConfig(raw, base) {
  const r = raw && typeof raw === "object" ? raw : {};
  const b = base && typeof base === "object" ? base : {};
  const rawTurn = r.turnSec != null ? Number(r.turnSec) : Number(b.turnSec);
  const turnSec = Number.isFinite(rawTurn)
    ? Math.max(TTT_TURN_SEC_MIN, Math.min(TTT_TURN_SEC_MAX, Math.round(rawTurn)))
    : TTT_TURN_SEC;
  const rawDiff = String(
    r.botDifficulty != null ? r.botDifficulty : b.botDifficulty != null ? b.botDifficulty : TTT_DEFAULT_CONFIG.botDifficulty
  )
    .trim()
    .toLowerCase();
  const botDifficulty = TTT_BOT_DIFFICULTIES.includes(rawDiff) ? rawDiff : TTT_DEFAULT_CONFIG.botDifficulty;
  return { turnSec, botDifficulty };
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

function createTttEngine(deps) {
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
    const pool = TTT_BOT_NAME_POOL.filter((n) => !used.has(normalizeKey(n)));
    for (let i = pool.length - 1; i > 0; i--) {
      const j = crypto.randomInt(0, i + 1);
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    const out = [];
    for (let i = 0; i < count; i++) {
      let name = pool[i] || `بات دوز ${i + 1}`;
      let suffix = 2;
      while (used.has(normalizeKey(name))) name = `${pool[i] || `بات دوز ${i + 1}`} ${suffix++}`;
      used.add(normalizeKey(name));
      out.push(name);
    }
    return out;
  }

  // Builds the two seats exactly like the Backgammon engine: PvP needs two real
  // players who are both ready; an AI room fills the free seat with a bot.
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
          code: "TTT_NEEDS_PLAYERS",
          message: "برای شروع دوز دونفره باید هر دو صندلی با بازیکن واقعی پر شود؛ برای بازی با بات از میز AI استفاده کن.",
        };
      }
    }
    const allReady = humans.length > 0 && humans.every((p) => Boolean(p.ready));
    if (!allReady) {
      return {
        ok: false,
        code: "TTT_NOT_READY",
        message: "همهٔ بازیکنان داخل میز باید ابتدا «آماده‌ام» را بزنند.",
      };
    }
    const botSeats = [];
    const botNames = [];
    if (aiRoom) {
      if (!humans.length) {
        return {
          ok: false,
          code: "TTT_NEEDS_PLAYERS",
          message: "برای شروع بازی حداقل یک بازیکن باید داخل میز باشد.",
        };
      }
      const freeSeats = [];
      for (let s = 0; s < N; s++) if (!seats[s]) freeSeats.push(s);
      if (freeSeats.length) {
        const names = pickBotNames(freeSeats.length, humans.map((p) => p.name));
        freeSeats.forEach((s, idx) => {
          const botName = names[idx] || `بات دوز ${idx + 1}`;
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

  // A match is played in rounds: it starts on 3×3 and a drawn round grows the
  // board to the next odd size (3×3 → 5×5 → 7×7, capped) with a longer winning
  // line on each size (3 → 4 → 5 in a row). After MAX_ROUNDS rounds a final draw
  // ends the match as a draw (+2 ladder, +50 XP); any win (line, timeout, resign,
  // left) ends it earlier as usual.
  function createTttState(firstSeat) {
    const size = tttCore.MIN_BOARD_SIZE;
    return {
      board: tttCore.emptyBoard(size),
      boardSize: size,
      round: 1,
      roundHistory: [],
      turn: firstSeat === 1 ? 1 : 0,
      movesCount: 0,
      lastMove: null,
      consecutiveTimeouts: [0, 0],
      awarded: false,
      finalizing: false,
      cancelled: false,
      results: null,
      winnerSeat: null,
      winningLine: null,
      reason: null,
    };
  }

  // Called when a round ends in a draw: grow the board (capped) and reset the
  // cells/turn so the same match continues. Balance rules: the first mover
  // alternates between rounds (3×3 starts with seat 0, 5×5 with seat 1, 7×7
  // with seat 0, ...), and once the last allowed round (second 7×7) is also
  // drawn the match itself ends as a draw instead of replaying forever.
  function advanceRound(room, host, match) {
    const st = match.ttt;
    const prevSize = tttCore.normalizeBoardSize(st.boardSize);
    const prevRound = Number(st.round) || 1;
    if (!Array.isArray(st.roundHistory)) st.roundHistory = [];
    st.roundHistory.push({ round: prevRound, size: prevSize, result: "draw", at: Date.now() });
    if (prevRound >= tttCore.MAX_ROUNDS) {
      match.statusText = "مساوی شد! بازی در دور آخر هم مساوی ماند.";
      finalizeMatch(room, host, match, { winnerSeat: null, reason: "draw" }).catch((err) => {
        if (deps.logError) deps.logError(err);
      });
      return { ok: true, draw: true, matchDraw: true, boardSize: prevSize, round: prevRound };
    }
    const nextSize = tttCore.nextBoardSize(prevSize);
    const nextRound = prevRound + 1;
    const nextK = tttCore.winLengthForSize(nextSize);
    const firstSeat = nextRound % 2 === 0 ? 1 : 0;
    st.boardSize = nextSize;
    st.round = nextRound;
    st.board = tttCore.emptyBoard(nextSize);
    st.movesCount = 0;
    st.lastMove = null;
    st.winningLine = null;
    st.consecutiveTimeouts = [0, 0];
    st.turn = firstSeat;
    const starter = match.seats[firstSeat];
    match.statusText =
      `مساوی شد! صفحه به ${faNum(nextSize)}×${faNum(nextSize)} بزرگ شد؛ شرط برد این دور ${faNum(nextK)} مهره در یک ردیف است` +
      `${nextRound === tttCore.MAX_ROUNDS ? " (آخرین دور)" : ""} — دور ${faNum(nextRound)}؛ شروع این دور: ${starter.name} (${tttCore.symbolForSeat(firstSeat)}).`;
    driveMatch(room, host, match);
    return { ok: true, draw: true, boardSize: nextSize, round: nextRound };
  }

  function sendMatchStart(room, host, match) {
    const totalBots = match.seats.filter((s) => s.isBot).length;
    const startSize = Number(match.ttt && match.ttt.boardSize) || tttCore.MIN_BOARD_SIZE;
    const base = {
      type: "MATCH_START",
      roomId: room.id,
      hostCode: host.code,
      game: "ttt",
      aiMode: totalBots > 0,
      aiRoom: Boolean(match.aiRoom),
      bots: totalBots,
      aiNames: match.seats.filter((s) => s.isBot).map((s) => s.name),
      targetScore: 0,
      turnSec: match.config.turnSec,
      specials: null,
      tttConfig: Object.assign({}, match.config),
      boardSize: startSize,
      winLength: tttCore.winLengthForSize(startSize),
      maxRounds: tttCore.MAX_ROUNDS,
      round: Number(match.ttt && match.ttt.round) || 1,
    };
    for (const p of host.players || []) {
      deps.send(p.ws, Object.assign({}, base, { role: "player", seat: Number(p.seat) }));
    }
    for (const obs of host.observers || []) {
      deps.send(obs.ws, Object.assign({}, base, { role: "observer", seat: -1 }));
    }
  }

  function describeMove(seat, index) {
    return `${seat.name} خانهٔ ${faNum(index + 1)} را زد.`;
  }

  function driveMatch(room, host, match) {
    if (!match || host.match !== match) return;
    const st = match.ttt;
    if (!st || st.cancelled || match.phase !== "playing") {
      match.turnDeadline = 0;
      sendState(room, host);
      return;
    }
    clearActorTimers(match);
    const actorSeat = match.seats[st.turn];
    const sec = Number(match.config.turnSec) || TTT_TURN_SEC;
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

  // Applies one move for `seat` after full validation. Returns { ok, win, draw }.
  function applySeatMove(room, host, match, seat, index) {
    const st = match.ttt;
    const seatObj = match.seats[seat];
    if (!seatObj || seatObj.isBot || seatObj.left) {
      return { ok: false, code: "TTT_NOT_SEATED", message: "شما بازیکن این میز نیستید." };
    }
    if (st.turn !== seat) {
      return { ok: false, code: "TTT_NOT_YOUR_TURN", message: "نوبت شما نیست." };
    }
    const size = tttCore.normalizeBoardSize(st.boardSize);
    const check = tttCore.validateMove(st.board, seat, index, size);
    if (!check.ok) {
      if (check.code === "GAME_OVER") return { ok: false, code: "TTT_GAME_OVER", message: "بازی تمام شده است." };
      if (check.code === "CELL_TAKEN") return { ok: false, code: "TTT_CELL_TAKEN", message: "این خانه قبلاً پر شده است." };
      return { ok: false, code: "TTT_BAD_MOVE", message: "حرکت نامعتبر است." };
    }
    st.board = tttCore.applyMove(st.board, index, check.symbol, size);
    st.movesCount = (Number(st.movesCount) || 0) + 1;
    st.lastMove = { seat, index, symbol: check.symbol };
    st.consecutiveTimeouts[seat] = 0;
    match.statusText = describeMove(seatObj, index);
    const res = tttCore.checkResult(st.board, size);
    if (res.status === "won") {
      finalizeMatch(room, host, match, { winnerSeat: seat, reason: "line", line: res.line, boardSize: size }).catch((err) => {
        if (deps.logError) deps.logError(err);
      });
      return { ok: true, win: true, draw: false, line: res.line };
    }
    if (res.status === "draw") {
      // Draw grows the board instead of ending the match.
      return advanceRound(room, host, match);
    }
    st.turn = seat === 0 ? 1 : 0;
    driveMatch(room, host, match);
    return { ok: true, win: false, draw: false };
  }

  function runBotStep(room, host, match) {
    if (!match || host.match !== match || match.phase !== "playing") return;
    const st = match.ttt;
    if (!st || st.cancelled || st.awarded || st.finalizing) return;
    const botSeat = match.seats[st.turn];
    if (!botSeat || !botSeat.isBot) {
      driveMatch(room, host, match);
      return;
    }
    const difficulty = (match.config && match.config.botDifficulty) || "medium";
    const symbol = tttCore.symbolForSeat(st.turn);
    const size = tttCore.normalizeBoardSize(st.boardSize);
    const index = tttCore.aiChooseMove(st.board, symbol, difficulty, null, size);
    if (index === null || index === undefined) {
      driveMatch(room, host, match);
      return;
    }
    const check = tttCore.validateMove(st.board, st.turn, index, size);
    if (!check.ok) {
      driveMatch(room, host, match);
      return;
    }
    st.board = tttCore.applyMove(st.board, index, check.symbol, size);
    st.movesCount = (Number(st.movesCount) || 0) + 1;
    st.lastMove = { seat: st.turn, index, symbol: check.symbol };
    st.consecutiveTimeouts[st.turn] = 0;
    match.statusText = describeMove(botSeat, index);
    const res = tttCore.checkResult(st.board, size);
    if (res.status === "won") {
      finalizeMatch(room, host, match, { winnerSeat: st.turn, reason: "line", line: res.line, boardSize: size }).catch((err) => {
        if (deps.logError) deps.logError(err);
      });
      return;
    }
    if (res.status === "draw") {
      advanceRound(room, host, match);
      return;
    }
    st.turn = st.turn === 0 ? 1 : 0;
    driveMatch(room, host, match);
  }

  function handleHumanTimeout(room, host, match) {
    if (!match || host.match !== match || match.phase !== "playing") return;
    const st = match.ttt;
    if (!st || st.cancelled || st.awarded || st.finalizing) return;
    const seat = st.turn;
    const seatObj = match.seats[seat];
    if (!seatObj || seatObj.isBot || seatObj.left) {
      driveMatch(room, host, match);
      return;
    }
    st.consecutiveTimeouts[seat] = (Number(st.consecutiveTimeouts[seat]) || 0) + 1;
    if (st.consecutiveTimeouts[seat] >= TTT_MAX_CONSECUTIVE_TIMEOUTS) {
      match.statusText = `${seatObj.name} دو بار پشت‌سرهم نوبتش را از دست داد و بازی را باخت.`;
      finalizeMatch(room, host, match, { winnerSeat: seat === 0 ? 1 : 0, reason: "timeout" }).catch((err) => {
        if (deps.logError) deps.logError(err);
      });
      return;
    }
    match.statusText = `زمان نوبت ${seatObj.name} تمام شد (${faNum(st.consecutiveTimeouts[seat])}/${faNum(
      TTT_MAX_CONSECUTIVE_TIMEOUTS
    )})؛ یک بار دیگر نوبت را از دست بدهد بازی را می‌بازد.`;
    st.turn = seat === 0 ? 1 : 0;
    driveMatch(room, host, match);
  }

  function startHostMatch(room, host, msg = {}, opts = {}) {
    if (!room || !host || host.game !== "ttt") {
      return { ok: false, code: "TTT_HOST_NOT_FOUND", message: "میز دوز پیدا نشد." };
    }
    deps.cancelHostCleanup(room, host.code);
    const aiRoom = Boolean(opts.aiRoom);
    const forceNew = Boolean(opts.forceNew || msg.forceNew);
    const config = normalizeTttConfig(
      Object.assign({}, host.tttConfig || {}, msg || {}),
      host.tttConfig || {}
    );
    host.tttConfig = config;
    if (!Array.isArray(host.players)) host.players = [];

    if (host.match && host.match.phase !== "ended") {
      if (!forceNew) {
        sendState(room, host);
        return { ok: true, match: host.match, reused: true };
      }
      if (host.match.ttt) {
        host.match.ttt.cancelled = true;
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
    // Round 1 starts on seat 0 (X); later rounds alternate the first mover.
    const st = createTttState(0);
    const match = {
      game: "ttt",
      phase: "playing",
      createdAt: now,
      targetScore: 0,
      turnSec: config.turnSec,
      turnDeadline: 0,
      specials: null,
      seats: built.seats,
      aiRoom,
      config: Object.assign({}, config),
      ttt: st,
      cancelVotes: new Set(),
      xpSummary: null,
      penaltyAppliedOnce: false,
      botTimer: null,
      turnTimer: null,
      lastBroadcastBytes: 0,
      statusText: `بازی شروع شد؛ نوبت ${built.seats[0].name} (X) است.`,
    };
    host.match = match;

    sendMatchStart(room, host, match);
    driveMatch(room, host, match);
    deps.broadcastRoomState(room);
    return { ok: true, match };
  }

  function applyHumanAction(room, host, seatIndex, action) {
    const match = host && host.match;
    if (!match || match.game !== "ttt" || match.phase !== "playing") {
      return { ok: false, code: "TTT_NOT_PLAYING", message: "بازی در جریان نیست." };
    }
    const st = match.ttt;
    if (!st || st.cancelled || st.awarded || st.finalizing) {
      return { ok: false, code: "TTT_NOT_PLAYING", message: "بازی در جریان نیست." };
    }
    const seat = Number(seatIndex);
    if (seat !== 0 && seat !== 1) {
      return { ok: false, code: "TTT_NOT_SEATED", message: "شما بازیکن این میز نیستید." };
    }
    const type = String((action && action.type) || "");
    if (type === "move") {
      return applySeatMove(room, host, match, seat, Number(action.index != null ? action.index : action.cell));
    }
    if (type === "resign") {
      const seatObj = match.seats[seat];
      if (!seatObj || seatObj.isBot || seatObj.left) {
        return { ok: false, code: "TTT_NOT_SEATED", message: "شما بازیکن این میز نیستید." };
      }
      match.statusText = `${seatObj.name} بازی را واگذار کرد.`;
      finalizeMatch(room, host, match, { winnerSeat: seat === 0 ? 1 : 0, reason: "resign" }).catch((err) => {
        if (deps.logError) deps.logError(err);
      });
      return { ok: true, resigned: true };
    }
    return { ok: false, code: "TTT_UNKNOWN_ACTION", message: "درخواست نامعتبر است." };
  }

  async function finalizeMatch(room, host, match, outcome = {}) {
    if (!match || match.game !== "ttt" || !match.ttt) return;
    const st = match.ttt;
    if (st.finalizing || st.awarded) return;
    if (st.cancelled) return;
    st.finalizing = true;
    clearTimers(match);

    const reason = String(outcome.reason || "line");
    const isDraw = reason === "draw" || outcome.winnerSeat === null || outcome.winnerSeat === undefined;
    const winnerSeat = isDraw ? null : Number(outcome.winnerSeat) === 1 ? 1 : 0;
    const aiRoom = Boolean(match.aiRoom);
    // Anti-abuse: PvP rewards need at least two distinct human participants.
    const humanKeys = new Set(
      match.seats
        .filter((s) => s && !s.isBot)
        .map((s) => normalizeKey(s.name))
        .filter(Boolean)
    );
    const rewardsApplied = !aiRoom && humanKeys.size >= 2;

    const perSeat = match.seats.map((s) => {
      const isBot = Boolean(s.isBot);
      const isWinner = !isDraw && s.seat === winnerSeat;
      const isLoser = !isDraw && !isWinner;
      let ladderDelta = 0;
      let xpDelta = 0;
      if (rewardsApplied && !isBot) {
        if (isDraw) {
          ladderDelta = TTT_LADDER_DRAW;
          xpDelta = TTT_XP_DRAW;
        } else {
          ladderDelta = isWinner ? TTT_LADDER_WIN : TTT_LADDER_LOSS;
          xpDelta = isWinner ? TTT_XP_WIN : TTT_XP_LOSS;
        }
      }
      return {
        seat: s.seat,
        name: s.name,
        symbol: tttCore.symbolForSeat(s.seat),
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
              const tl = ladders.ttt;
              if (rewardsApplied) {
                tl.points = (Number(tl.points) || 1000) + row.ladderDelta;
                if (row.draw) tl.draws = (Number(tl.draws) || 0) + 1;
                else if (row.won) tl.wins = (Number(tl.wins) || 0) + 1;
                else tl.losses = (Number(tl.losses) || 0) + 1;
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
              row.ladderPoints = tl.points;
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
      // AI room: no ladder/XP change at all, but keep the personal AI record
      // separate (ladders.ttt.ai) so the client can show AI stats without ever
      // touching the PvP ladder.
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
            const ai = ladders.ttt.ai;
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
    st.winningLine = Array.isArray(outcome.line) ? outcome.line.slice() : null;
    st.reason = reason;
    match.phase = "ended";
    match.turnDeadline = 0;
    resetHostBots(host, match);

    const winnerRow = winnerSeat === null ? null : perSeat.find((r) => r.seat === winnerSeat);
    const winnerName = winnerRow ? winnerRow.name : "";
    let message;
    if (isDraw) {
      message = aiRoom
        ? "مساوی شد! بازی دوستانه با هوش مصنوعی بود و لدر و تجربه تغییری نکرد."
        : `مساوی شد! بازی پس از ${faNum(Number(st.round) || 1)} دور مساوی اعلام شد.`;
    } else if (aiRoom) {
      message = `${winnerName} برنده شد؛ بازی دوستانه با هوش مصنوعی بود و لدر و تجربه تغییری نکرد.`;
    } else if (reason === "resign") {
      message = `${winnerName} برنده شد (حریف بازی را واگذار کرد).`;
    } else if (reason === "left") {
      message = `${winnerName} برنده شد (حریف بازی را ترک کرد).`;
    } else if (reason === "timeout") {
      message = `${winnerName} برنده شد (حریف دو بار پشت‌سرهم نوبتش را از دست داد).`;
    } else {
      message = `${winnerName} برنده شد!`;
    }
    match.statusText = "پایان بازی";
    st.results = {
      finishedAt: Date.now(),
      winnerSeat,
      winnerName,
      draw: isDraw,
      reason,
      boardSize: Number(st.boardSize) || tttCore.MIN_BOARD_SIZE,
      winLength: tttCore.winLengthForSize(Number(st.boardSize) || tttCore.MIN_BOARD_SIZE),
      maxRounds: tttCore.MAX_ROUNDS,
      round: Number(st.round) || 1,
      rounds: Array.isArray(st.roundHistory) ? st.roundHistory.slice() : [],
      winningLine: st.winningLine,
      ladderApplied: rewardsApplied,
      ladderWin: rewardsApplied ? TTT_LADDER_WIN : 0,
      ladderLoss: rewardsApplied ? TTT_LADDER_LOSS : 0,
      ladderDraw: rewardsApplied ? TTT_LADDER_DRAW : 0,
      xpApplied: rewardsApplied,
      xpWin: rewardsApplied ? TTT_XP_WIN : 0,
      xpLoss: rewardsApplied ? TTT_XP_LOSS : 0,
      xpDraw: rewardsApplied ? TTT_XP_DRAW : 0,
      rankings: perSeat.slice().sort((a, b) => {
        if (a.won !== b.won) return a.won ? -1 : 1;
        return a.seat - b.seat;
      }),
      message,
    };
    sendState(room, host);
    deps.broadcastRoomState(room);
  }

  function forfeitSeat(room, host, name) {
    const match = host && host.match;
    if (!match || match.game !== "ttt" || match.phase === "ended") return false;
    const st = match.ttt;
    if (!st || st.cancelled || st.awarded || st.finalizing) return false;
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
    finalizeMatch(room, host, match, { winnerSeat: seat.seat === 0 ? 1 : 0, reason: "left" }).catch((err) => {
      if (deps.logError) deps.logError(err);
    });
    return true;
  }

  function cancelMatch(match) {
    if (!match || match.game !== "ttt" || !match.ttt) return;
    match.ttt.cancelled = true;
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
    if (!match || match.game !== "ttt") return;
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
    if (!host || host.game !== "ttt") return;
    const cfg = normalizeTttConfig(config, host.tttConfig || {});
    host.tttConfig = cfg;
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
      symbol: tttCore.symbolForSeat(s.seat),
      isBot: Boolean(s.isBot),
      isAdmin: Boolean(s.isAdmin),
      connected: s.isBot ? true : isOpenWs(s.ws),
      left: Boolean(s.left),
    }));
  }

  function publicPayload(room, host, seatIndex, role = "player") {
    const match = host.match;
    const st = match.ttt;
    const config = match.config || TTT_DEFAULT_CONFIG;
    const isObserver = role === "observer" || Number(seatIndex) < 0;
    const mySeat = isObserver ? -1 : Number(seatIndex);
    const now = Date.now();
    const playing = match.phase === "playing";
    const myTurn = Boolean(playing && mySeat >= 0 && st.turn === mySeat);
    const state = {
      game: "ttt",
      phase: match.phase,
      config: Object.assign({}, config),
      aiRoom: Boolean(match.aiRoom),
      seats: buildSeatsPublic(match),
      mySeat,
      mySymbol: mySeat === 0 ? "X" : mySeat === 1 ? "O" : null,
      board: Array.isArray(st.board) ? st.board.slice() : tttCore.emptyBoard(st.boardSize),
      boardSize: tttCore.normalizeBoardSize(st.boardSize),
      winLength: tttCore.winLengthForSize(st.boardSize),
      maxRounds: tttCore.MAX_ROUNDS,
      round: Number(st.round) || 1,
      roundHistory: Array.isArray(st.roundHistory) ? st.roundHistory.slice() : [],
      turn: st.turn,
      turnSeat: st.turn,
      myTurn,
      movesCount: st.movesCount || 0,
      lastMove: st.lastMove ? Object.assign({}, st.lastMove) : null,
      winningLine: Array.isArray(st.winningLine) ? st.winningLine.slice() : null,
      winnerSeat: st.winnerSeat,
      consecutiveTimeouts: Array.isArray(st.consecutiveTimeouts) ? st.consecutiveTimeouts.slice() : [0, 0],
      maxConsecutiveTimeouts: TTT_MAX_CONSECUTIVE_TIMEOUTS,
      timeSec: Number(config.turnSec) || TTT_TURN_SEC,
      turnDeadline: match.turnDeadline || 0,
      finalResults: match.phase === "ended" ? st.results : null,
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
    const config = normalizeTttConfig(host.tttConfig || {}, {});
    const isObserver = role === "observer" || Number(seatIndex) < 0;
    const mySeat = isObserver ? -1 : Number(seatIndex);
    const seats = [];
    const players = Array.isArray(host.players) ? host.players : [];
    for (let s = 0; s < 2; s++) {
      const p = players.find((pl) => Number(pl.seat) === s);
      seats.push({
        seat: s,
        name: p ? p.name : `صندلی ${s + 1}`,
        symbol: tttCore.symbolForSeat(s),
        isBot: false,
        isAdmin: p ? Boolean(deps.isAdminUser(p.name)) : false,
        connected: p ? isOpenWs(p.ws) : false,
        left: false,
        empty: !p,
      });
    }
    return {
      type: "MATCH_STATE",
      roomId: room.id,
      hostCode: host.code,
      role: isObserver ? "observer" : "player",
      mySeat,
      state: {
        game: "ttt",
        phase: "lobby",
        config,
        aiRoom: Boolean(deps.isRoomAiMode(room)),
        seats,
        mySeat,
        mySymbol: mySeat === 0 ? "X" : mySeat === 1 ? "O" : null,
        board: tttCore.emptyBoard(tttCore.MIN_BOARD_SIZE),
        boardSize: tttCore.MIN_BOARD_SIZE,
        winLength: tttCore.winLengthForSize(tttCore.MIN_BOARD_SIZE),
        maxRounds: tttCore.MAX_ROUNDS,
        round: 1,
        roundHistory: [],
        turn: 0,
        turnSeat: 0,
        myTurn: false,
        movesCount: 0,
        lastMove: null,
        winningLine: null,
        winnerSeat: null,
        consecutiveTimeouts: [0, 0],
        maxConsecutiveTimeouts: TTT_MAX_CONSECUTIVE_TIMEOUTS,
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
    normalizeTttConfig,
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
  createTttEngine,
  normalizeTttConfig,
  TTT_LADDER_WIN,
  TTT_LADDER_LOSS,
  TTT_LADDER_DRAW,
  TTT_XP_WIN,
  TTT_XP_LOSS,
  TTT_XP_DRAW,
  TTT_TURN_SEC,
  TTT_MAX_CONSECUTIVE_TIMEOUTS,
  TTT_BOT_DIFFICULTIES,
  TTT_BOT_LABELS,
  TTT_DEFAULT_CONFIG,
};
