// Advin Morris — Placement & Removal Tic-Tac-Toe (gameMode: "morris").
// Reuses the shared Tic-Tac-Toe core (public/ttt-core.js) for the 3×3 board,
// win-line detection, seat symbols and placement AI, and adds the two-phase
// Morris rules on top: placement of up to `pieces` (3 or 4) per side, then a
// movement phase ("move": slide to an 8-adjacent empty cell) or a
// movement+removal phase ("move_remove": slide then remove one opponent piece;
// an opponent left with fewer than 3 pieces loses immediately). No legal move
// on your turn loses; 3-fold repetition or 60 plies without a capture (or win)
// is a draw. Everything is server-authoritative; the existing TTT engine and
// its pages are untouched.

const crypto = require("crypto");
const tttCore = require("./public/ttt-core.js");

const MORRIS_BOARD_SIZE = 3;
const MORRIS_TURN_SEC = 20;
const MORRIS_TURN_SEC_MIN = 15;
const MORRIS_TURN_SEC_MAX = 30;
const MORRIS_PIECES_CHOICES = [3, 4];
const MORRIS_PHASE2_MODES = ["move", "move_remove"];
const MORRIS_TIMEOUT_MODES = ["pass", "forfeit"];
const MORRIS_BOT_DIFFICULTIES = ["easy", "medium", "hard"];
const MORRIS_DEFAULT_CONFIG = {
  pieces: 3,
  phase2: "move",
  turnSec: MORRIS_TURN_SEC,
  timeout: "pass",
  botDifficulty: "medium",
};
const MORRIS_MAX_CONSECUTIVE_TIMEOUTS = 3;
const MORRIS_REPETITION_LIMIT = 3;
const MORRIS_MAX_PLIES_NO_PROGRESS = 60;
const MORRIS_LADDER_WIN = 20;
const MORRIS_LADDER_LOSS = -8;
const MORRIS_LADDER_DRAW = 2;
const MORRIS_XP_WIN = 100;
const MORRIS_XP_LOSS = 25;
const MORRIS_XP_DRAW = 50;
const MORRIS_BOT_NAME_POOL = [
  "بات موریس",
  "استاد مهره",
  "مهره‌باز",
  "پهلوان مهره",
  "مهره‌آموز",
  "کدخدا مهره",
  "مهره‌دان",
  "هم‌مهره",
];

function faNum(n) {
  return String(n).replace(/\d/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[Number(d)]);
}

function normalizeMorrisConfig(raw, base) {
  const r = raw && typeof raw === "object" ? raw : {};
  const b = base && typeof base === "object" ? base : {};
  const rawPhase2 = String(
    r.phase2 != null ? r.phase2 : b.phase2 != null ? b.phase2 : MORRIS_DEFAULT_CONFIG.phase2
  )
    .trim()
    .toLowerCase();
  const phase2 = MORRIS_PHASE2_MODES.includes(rawPhase2) ? rawPhase2 : MORRIS_DEFAULT_CONFIG.phase2;
  const rawPieces = Number(r.pieces != null ? r.pieces : b.pieces);
  let pieces = MORRIS_PIECES_CHOICES.includes(rawPieces) ? rawPieces : MORRIS_DEFAULT_CONFIG.pieces;
  // move_remove needs enough spare pieces to keep both sides above the 3-piece
  // threshold, so that mode always uses 4 pieces per side.
  if (phase2 === "move_remove") pieces = 4;
  const rawTurn = Number(r.turnSec != null ? r.turnSec : b.turnSec);
  const turnSec = Number.isFinite(rawTurn)
    ? Math.max(MORRIS_TURN_SEC_MIN, Math.min(MORRIS_TURN_SEC_MAX, Math.round(rawTurn)))
    : MORRIS_DEFAULT_CONFIG.turnSec;
  const rawTimeout = String(
    r.timeout != null ? r.timeout : b.timeout != null ? b.timeout : MORRIS_DEFAULT_CONFIG.timeout
  )
    .trim()
    .toLowerCase();
  const timeout = MORRIS_TIMEOUT_MODES.includes(rawTimeout) ? rawTimeout : MORRIS_DEFAULT_CONFIG.timeout;
  const rawDiff = String(
    r.botDifficulty != null ? r.botDifficulty : b.botDifficulty != null ? b.botDifficulty : MORRIS_DEFAULT_CONFIG.botDifficulty
  )
    .trim()
    .toLowerCase();
  const botDifficulty = MORRIS_BOT_DIFFICULTIES.includes(rawDiff) ? rawDiff : MORRIS_DEFAULT_CONFIG.botDifficulty;
  return { pieces, phase2, turnSec, timeout, botDifficulty };
}

function neighborsOf(index) {
  const r = Math.floor(index / MORRIS_BOARD_SIZE);
  const c = index % MORRIS_BOARD_SIZE;
  const out = [];
  for (let dr = -1; dr <= 1; dr++) {
    for (let dc = -1; dc <= 1; dc++) {
      if (!dr && !dc) continue;
      const nr = r + dr;
      const nc = c + dc;
      if (nr >= 0 && nr < MORRIS_BOARD_SIZE && nc >= 0 && nc < MORRIS_BOARD_SIZE) out.push(nr * MORRIS_BOARD_SIZE + nc);
    }
  }
  return out;
}

function countPieces(board, symbol) {
  let n = 0;
  for (let i = 0; i < 9; i++) if (board[i] === symbol) n++;
  return n;
}

function legalPieceMoves(board, symbol) {
  const out = [];
  for (let i = 0; i < 9; i++) {
    if (board[i] !== symbol) continue;
    for (const to of neighborsOf(i)) {
      if (board[to] === null) out.push({ from: i, to });
    }
  }
  return out;
}

function moveLine(board, from, to, symbol) {
  const b = board.slice();
  b[to] = symbol;
  b[from] = null;
  const res = tttCore.checkResult(b, MORRIS_BOARD_SIZE);
  return res.status === "won" && res.winner === symbol ? res.line || [] : null;
}

function boardWithLine(board, from, to, symbol) {
  const b = board.slice();
  b[to] = symbol;
  b[from] = null;
  return b;
}

function createMorrisEngine(deps) {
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
    const pool = MORRIS_BOT_NAME_POOL.filter((n) => !used.has(normalizeKey(n)));
    for (let i = pool.length - 1; i > 0; i--) {
      const j = crypto.randomInt(0, i + 1);
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    const out = [];
    for (let i = 0; i < count; i++) {
      let name = pool[i] || `بات موریس ${i + 1}`;
      let suffix = 2;
      while (used.has(normalizeKey(name))) name = `${pool[i] || `بات موریس ${i + 1}`} ${suffix++}`;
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
          code: "MORRIS_NEEDS_PLAYERS",
          message: "برای شروع دوز مهره‌برداری باید هر دو صندلی با بازیکن واقعی پر شود؛ برای بازی با بات از میز AI استفاده کن.",
        };
      }
    }
    const allReady = humans.length > 0 && humans.every((p) => Boolean(p.ready));
    if (!allReady) {
      return {
        ok: false,
        code: "MORRIS_NOT_READY",
        message: "همهٔ بازیکنان داخل میز باید ابتدا «آماده‌ام» را بزنند.",
      };
    }
    const botSeats = [];
    const botNames = [];
    if (aiRoom) {
      if (!humans.length) {
        return {
          ok: false,
          code: "MORRIS_NEEDS_PLAYERS",
          message: "برای شروع بازی حداقل یک بازیکن باید داخل میز باشد.",
        };
      }
      const freeSeats = [];
      for (let s = 0; s < N; s++) if (!seats[s]) freeSeats.push(s);
      if (freeSeats.length) {
        const names = pickBotNames(freeSeats.length, humans.map((p) => p.name));
        freeSeats.forEach((s, idx) => {
          const botName = names[idx] || `بات موریس ${idx + 1}`;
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

  function createMorrisState(config, firstSeat) {
    return {
      board: tttCore.emptyBoard(MORRIS_BOARD_SIZE),
      stage: "place",
      turn: firstSeat === 1 ? 1 : 0,
      placed: [0, 0],
      moveCount: 0,
      lastAction: null,
      positionCounts: {},
      pliesWithoutProgress: 0,
      consecutiveTimeouts: [0, 0],
      awarded: false,
      finalizing: false,
      cancelled: false,
      results: null,
      winnerSeat: null,
      winningLine: null,
      reason: null,
      draw: false,
      config: Object.assign({}, config),
    };
  }

  function sendMatchStart(room, host, match) {
    const totalBots = match.seats.filter((s) => s.isBot).length;
    const base = {
      type: "MATCH_START",
      roomId: room.id,
      hostCode: host.code,
      game: "morris",
      aiMode: totalBots > 0,
      aiRoom: Boolean(match.aiRoom),
      bots: totalBots,
      aiNames: match.seats.filter((s) => s.isBot).map((s) => s.name),
      targetScore: 0,
      turnSec: match.config.turnSec,
      specials: null,
      morrisConfig: Object.assign({}, match.config),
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
    const st = match.morris;
    if (!st || st.cancelled || match.phase !== "playing") {
      match.turnDeadline = 0;
      sendState(room, host);
      return;
    }
    clearActorTimers(match);
    const actorSeat = match.seats[st.turn];
    const sec = Number(match.config.turnSec) || MORRIS_TURN_SEC;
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

  function positionKey(board, seat) {
    return board.map((v) => (v === "X" ? "X" : v === "O" ? "O" : ".")).join("") + ":" + seat;
  }

  // Ends the placement phase and starts the movement phase. The seat to move is
  // still st.turn (after 6 or 8 placements that is always seat 0 / X), and the
  // starting position is counted toward the repetition draw rule.
  function beginMoveStage(room, host, match) {
    const st = match.morris;
    const cfg = st.config || match.config || MORRIS_DEFAULT_CONFIG;
    st.stage = "move";
    st.pliesWithoutProgress = 0;
    st.positionCounts = {};
    const key = positionKey(st.board, st.turn);
    st.positionCounts[key] = 1;
    const seatObj = match.seats[st.turn];
    match.statusText =
      cfg.phase2 === "move_remove"
        ? `فاز جای‌گذاری تمام شد؛ حالا هر بازیکن یک مهره را به خانهٔ مجاور خالی می‌برد و سپس یک مهره از حریف حذف می‌کند. نوبت: ${seatObj ? seatObj.name : ""}.`
        : `فاز جای‌گذاری تمام شد؛ حالا هر بازیکن یک مهره را به خانهٔ مجاور خالی می‌برد و سه‌تایی می‌سازد. نوبت: ${seatObj ? seatObj.name : ""}.`;
    if (!legalPieceMoves(st.board, tttCore.symbolForSeat(st.turn)).length) {
      const other = st.turn === 0 ? 1 : 0;
      finalizeAsync(room, host, match, { winnerSeat: other, reason: "no_moves" });
      return;
    }
    driveMatch(room, host, match);
  }

  // Advances the turn (or ends the match) after a completed action. Checks the
  // no-legal-move loss, repetition draw and stagnation draw rules.
  function advanceTurn(room, host, match) {
    const st = match.morris;
    const next = st.turn === 0 ? 1 : 0;
    if (st.stage === "move") {
      const key = positionKey(st.board, next);
      st.positionCounts[key] = (Number(st.positionCounts[key]) || 0) + 1;
      if (st.positionCounts[key] >= MORRIS_REPETITION_LIMIT) {
        match.statusText = "بازی به تکرار سه‌بارهٔ وضعیت رسید و مساوی اعلام شد.";
        finalizeAsync(room, host, match, { winnerSeat: null, reason: "repetition" });
        return;
      }
      if (st.pliesWithoutProgress >= MORRIS_MAX_PLIES_NO_PROGRESS) {
        match.statusText = "بازی بدون پیشرفت طولانی شد و مساوی اعلام شد.";
        finalizeAsync(room, host, match, { winnerSeat: null, reason: "stagnation" });
        return;
      }
      if (!legalPieceMoves(st.board, tttCore.symbolForSeat(next)).length) {
        const seatObj = match.seats[next];
        match.statusText = `${seatObj ? seatObj.name : "بازیکن"} هیچ حرکت قانونی ندارد و باخت.`;
        finalizeAsync(room, host, match, { winnerSeat: st.turn, reason: "no_moves" });
        return;
      }
    }
    st.turn = next;
    driveMatch(room, host, match);
  }

  function applyPlaceInternal(room, host, match, seat, index) {
    const st = match.morris;
    const seatObj = match.seats[seat];
    if (!seatObj) return { ok: false, code: "MORRIS_NOT_SEATED", message: "شما بازیکن این میز نیستید." };
    if (match.phase !== "playing" || st.cancelled || st.awarded || st.finalizing) {
      return { ok: false, code: "MORRIS_NOT_PLAYING", message: "بازی در جریان نیست." };
    }
    if (st.turn !== seat) return { ok: false, code: "MORRIS_NOT_YOUR_TURN", message: "نوبت شما نیست." };
    if (st.stage !== "place") return { ok: false, code: "MORRIS_BAD_STAGE", message: "فاز جای‌گذاری تمام شده است." };
    const idx = Number(index);
    if (!Number.isInteger(idx) || idx < 0 || idx > 8) {
      return { ok: false, code: "MORRIS_BAD_CELL", message: "خانهٔ انتخاب‌شده نامعتبر است." };
    }
    if (st.board[idx] !== null) return { ok: false, code: "MORRIS_CELL_TAKEN", message: "این خانه قبلاً پر شده است." };
    const cfg = st.config || match.config || MORRIS_DEFAULT_CONFIG;
    if (st.placed[seat] >= cfg.pieces) {
      return { ok: false, code: "MORRIS_NO_PIECES_LEFT", message: "همهٔ مهره‌هایت را جای‌گذاری کرده‌ای." };
    }
    const symbol = tttCore.symbolForSeat(seat);
    st.board = tttCore.applyMove(st.board, idx, symbol, MORRIS_BOARD_SIZE);
    st.placed[seat] = (Number(st.placed[seat]) || 0) + 1;
    st.moveCount = (Number(st.moveCount) || 0) + 1;
    st.lastAction = { type: "place", seat, index: idx, symbol };
    st.consecutiveTimeouts[seat] = 0;
    match.statusText = `${seatObj.name} مهرهٔ ${symbol} را در خانهٔ ${faNum(idx + 1)} گذاشت.`;
    const res = tttCore.checkResult(st.board, MORRIS_BOARD_SIZE);
    if (res.status === "won") {
      finalizeAsync(room, host, match, {
        winnerSeat: res.winner === symbol ? seat : seat === 0 ? 1 : 0,
        reason: "line",
        line: res.line,
      });
      return { ok: true, win: true };
    }
    if (st.placed[0] >= cfg.pieces && st.placed[1] >= cfg.pieces) {
      st.turn = seat === 0 ? 1 : 0;
      beginMoveStage(room, host, match);
      return { ok: true };
    }
    if (res.status === "draw") {
      st.turn = seat === 0 ? 1 : 0;
      beginMoveStage(room, host, match);
      return { ok: true };
    }
    st.turn = seat === 0 ? 1 : 0;
    driveMatch(room, host, match);
    return { ok: true };
  }

  function applyMoveInternal(room, host, match, seat, action) {
    const st = match.morris;
    const seatObj = match.seats[seat];
    if (!seatObj) return { ok: false, code: "MORRIS_NOT_SEATED", message: "شما بازیکن این میز نیستید." };
    if (match.phase !== "playing" || st.cancelled || st.awarded || st.finalizing) {
      return { ok: false, code: "MORRIS_NOT_PLAYING", message: "بازی در جریان نیست." };
    }
    if (st.turn !== seat) return { ok: false, code: "MORRIS_NOT_YOUR_TURN", message: "نوبت شما نیست." };
    if (st.stage !== "move") return { ok: false, code: "MORRIS_BAD_STAGE", message: "الان نوبت جابه‌جایی مهره نیست." };
    const from = Number(action.from != null ? action.from : action.fromIndex);
    const to = Number(action.to != null ? action.to : action.toIndex);
    if (!Number.isInteger(from) || from < 0 || from > 8 || !Number.isInteger(to) || to < 0 || to > 8) {
      return { ok: false, code: "MORRIS_BAD_CELL", message: "خانهٔ انتخاب‌شده نامعتبر است." };
    }
    const symbol = tttCore.symbolForSeat(seat);
    if (st.board[from] !== symbol) return { ok: false, code: "MORRIS_NOT_YOUR_PIECE", message: "این مهره متعلق به تو نیست." };
    if (st.board[to] !== null) return { ok: false, code: "MORRIS_CELL_TAKEN", message: "خانهٔ مقصد پر است." };
    if (!neighborsOf(from).includes(to)) {
      return { ok: false, code: "MORRIS_NOT_ADJACENT", message: "مهره را فقط می‌توان به خانهٔ مجاورِ خالی برد." };
    }
    const cfg = st.config || match.config || MORRIS_DEFAULT_CONFIG;
    st.board = boardWithLine(st.board, from, to, symbol);
    st.moveCount = (Number(st.moveCount) || 0) + 1;
    st.lastAction = { type: "move", seat, from, to, symbol };
    st.consecutiveTimeouts[seat] = 0;
    const line = (() => {
      const b = st.board.slice();
      b[to] = symbol;
      b[from] = null;
      const r = tttCore.checkResult(b, MORRIS_BOARD_SIZE);
      return r.status === "won" && r.winner === symbol ? r.line || [] : null;
    })();
    const res = tttCore.checkResult(st.board, MORRIS_BOARD_SIZE);
    if (res.status === "won" && res.winner === symbol) {
      match.statusText = `${seatObj.name} مهره را از خانهٔ ${faNum(from + 1)} به خانهٔ ${faNum(to + 1)} برد و سه‌تایی ساخت.`;
      finalizeAsync(room, host, match, { winnerSeat: seat, reason: "line", line: res.line || line });
      return { ok: true, win: true };
    }
    st.pliesWithoutProgress = (Number(st.pliesWithoutProgress) || 0) + 1;
    if (cfg.phase2 === "move_remove") {
      st.stage = "remove";
      st.lastAction = { type: "move", seat, from, to, symbol, pendingRemoval: true };
      match.statusText = `${seatObj.name} مهره را از خانهٔ ${faNum(from + 1)} به خانهٔ ${faNum(to + 1)} برد؛ حالا یک مهرهٔ حریف را حذف کند.`;
      driveMatch(room, host, match);
      return { ok: true, pendingRemoval: true };
    }
    match.statusText = `${seatObj.name} مهره را از خانهٔ ${faNum(from + 1)} به خانهٔ ${faNum(to + 1)} برد.`;
    advanceTurn(room, host, match);
    return { ok: true };
  }

  function applyRemoveInternal(room, host, match, seat, index) {
    const st = match.morris;
    const seatObj = match.seats[seat];
    if (!seatObj) return { ok: false, code: "MORRIS_NOT_SEATED", message: "شما بازیکن این میز نیستید." };
    if (match.phase !== "playing" || st.cancelled || st.awarded || st.finalizing) {
      return { ok: false, code: "MORRIS_NOT_PLAYING", message: "بازی در جریان نیست." };
    }
    if (st.turn !== seat) return { ok: false, code: "MORRIS_NOT_YOUR_TURN", message: "نوبت شما نیست." };
    if (st.stage !== "remove") return { ok: false, code: "MORRIS_BAD_STAGE", message: "الان نوبت حذف مهره نیست." };
    const idx = Number(index);
    if (!Number.isInteger(idx) || idx < 0 || idx > 8) {
      return { ok: false, code: "MORRIS_BAD_CELL", message: "خانهٔ انتخاب‌شده نامعتبر است." };
    }
    const oppSeat = seat === 0 ? 1 : 0;
    const oppSym = tttCore.symbolForSeat(oppSeat);
    if (st.board[idx] !== oppSym) {
      return { ok: false, code: "MORRIS_NOT_OPPONENT_PIECE", message: "فقط می‌توانی مهرهٔ حریف را حذف کنی." };
    }
    st.board = st.board.slice();
    st.board[idx] = null;
    st.moveCount = (Number(st.moveCount) || 0) + 1;
    st.lastAction = { type: "remove", seat, index: idx, symbol: oppSym };
    st.stage = "move";
    st.pliesWithoutProgress = 0;
    st.positionCounts = {};
    const left = countPieces(st.board, oppSym);
    match.statusText = `${seatObj.name} یک مهرهٔ حریف را حذف کرد.`;
    if (left < 3) {
      const oppObj = match.seats[oppSeat];
      match.statusText = `${seatObj.name} یک مهرهٔ حریف را حذف کرد؛ ${oppObj ? oppObj.name : "حریف"} کمتر از سه مهره دارد و باخت.`;
      finalizeAsync(room, host, match, { winnerSeat: seat, reason: "fewer_pieces" });
      return { ok: true, win: true };
    }
    advanceTurn(room, host, match);
    return { ok: true };
  }

  // ---- bot ----

  function botPlacementMove(board, seat, difficulty) {
    const symbol = tttCore.symbolForSeat(seat);
    const idx = tttCore.aiChooseMove(board, symbol, difficulty, null, MORRIS_BOARD_SIZE);
    return Number.isInteger(idx) ? idx : null;
  }

  function botMoveChoice(board, seat, difficulty) {
    const symbol = tttCore.symbolForSeat(seat);
    const oppSym = tttCore.symbolForSeat(seat === 0 ? 1 : 0);
    const moves = legalPieceMoves(board, symbol);
    if (!moves.length) return null;
    const rand = (list) => list[Math.floor(Math.random() * list.length)];
    if (difficulty === "easy") return rand(moves);
    const wins = [];
    for (const mv of moves) {
      const b = boardWithLine(board, mv.from, mv.to, symbol);
      const r = tttCore.checkResult(b, MORRIS_BOARD_SIZE);
      if (r.status === "won" && r.winner === symbol) wins.push(mv);
    }
    if (wins.length) return rand(wins);
    const scored = moves.map((mv) => {
      const b = boardWithLine(board, mv.from, mv.to, symbol);
      let oppWins = 0;
      for (const om of legalPieceMoves(b, oppSym)) {
        const b2 = boardWithLine(b, om.from, om.to, oppSym);
        const r2 = tttCore.checkResult(b2, MORRIS_BOARD_SIZE);
        if (r2.status === "won" && r2.winner === oppSym) oppWins++;
      }
      let threats = 0;
      if (oppWins === 0) {
        for (const m2 of legalPieceMoves(b, symbol)) {
          const b2 = boardWithLine(b, m2.from, m2.to, symbol);
          const r2 = tttCore.checkResult(b2, MORRIS_BOARD_SIZE);
          if (r2.status === "won" && r2.winner === symbol) threats++;
        }
      }
      const score = (oppWins === 0 ? 100 : -oppWins * 10) + threats * 5;
      return { mv, score };
    });
    scored.sort((a, b) => b.score - a.score);
    if (difficulty === "medium" && Math.random() < 0.25) return rand(moves);
    const top = scored.filter((s) => s.score === scored[0].score);
    return rand(top).mv;
  }

  function botRemovalChoice(board, seat, difficulty) {
    const oppSym = tttCore.symbolForSeat(seat === 0 ? 1 : 0);
    const cands = [];
    for (let i = 0; i < 9; i++) if (board[i] === oppSym) cands.push(i);
    if (!cands.length) return null;
    const rand = (list) => list[Math.floor(Math.random() * list.length)];
    if (difficulty === "easy") return rand(cands);
    let best = [];
    let bestScore = Infinity;
    for (const idx of cands) {
      const b = board.slice();
      b[idx] = null;
      let oppWins = 0;
      for (const om of legalPieceMoves(b, oppSym)) {
        const b2 = boardWithLine(b, om.from, om.to, oppSym);
        const r2 = tttCore.checkResult(b2, MORRIS_BOARD_SIZE);
        if (r2.status === "won" && r2.winner === oppSym) oppWins++;
      }
      if (oppWins < bestScore) {
        bestScore = oppWins;
        best = [idx];
      } else if (oppWins === bestScore) {
        best.push(idx);
      }
    }
    return rand(best);
  }

  function runBotStep(room, host, match) {
    if (!match || host.match !== match || match.phase !== "playing") return;
    const st = match.morris;
    if (!st || st.cancelled || st.awarded || st.finalizing) return;
    const botSeat = match.seats[st.turn];
    if (!botSeat || !botSeat.isBot) {
      driveMatch(room, host, match);
      return;
    }
    const difficulty = (match.config && match.config.botDifficulty) || "medium";
    const seat = st.turn;
    if (st.stage === "place") {
      const idx = botPlacementMove(st.board, seat, difficulty);
      if (idx === null) {
        driveMatch(room, host, match);
        return;
      }
      applyPlaceInternal(room, host, match, seat, idx);
      return;
    }
    if (st.stage === "move") {
      const mv = botMoveChoice(st.board, seat, difficulty);
      if (!mv) {
        const other = seat === 0 ? 1 : 0;
        finalizeAsync(room, host, match, { winnerSeat: other, reason: "no_moves" });
        return;
      }
      applyMoveInternal(room, host, match, seat, { from: mv.from, to: mv.to });
      return;
    }
    if (st.stage === "remove") {
      const idx = botRemovalChoice(st.board, seat, difficulty);
      if (idx === null) {
        st.stage = "move";
        advanceTurn(room, host, match);
        return;
      }
      applyRemoveInternal(room, host, match, seat, idx);
      return;
    }
    driveMatch(room, host, match);
  }

  function handleHumanTimeout(room, host, match) {
    if (!match || host.match !== match || match.phase !== "playing") return;
    const st = match.morris;
    if (!st || st.cancelled || st.awarded || st.finalizing) return;
    const seat = st.turn;
    const seatObj = match.seats[seat];
    if (!seatObj || seatObj.isBot || seatObj.left) {
      driveMatch(room, host, match);
      return;
    }
    const cfg = st.config || match.config || MORRIS_DEFAULT_CONFIG;
    if (cfg.timeout === "forfeit") {
      match.statusText = `زمان نوبت ${seatObj.name} تمام شد و بازی را باخت.`;
      finalizeAsync(room, host, match, { winnerSeat: seat === 0 ? 1 : 0, reason: "timeout" });
      return;
    }
    st.consecutiveTimeouts[seat] = (Number(st.consecutiveTimeouts[seat]) || 0) + 1;
    if (st.consecutiveTimeouts[seat] >= MORRIS_MAX_CONSECUTIVE_TIMEOUTS) {
      match.statusText = `${seatObj.name} ${faNum(MORRIS_MAX_CONSECUTIVE_TIMEOUTS)} بار پشت‌سرهم نوبتش را از دست داد و بازی را باخت.`;
      finalizeAsync(room, host, match, { winnerSeat: seat === 0 ? 1 : 0, reason: "timeout" });
      return;
    }
    match.statusText = `زمان نوبت ${seatObj.name} تمام شد؛ نوبت به حریف منتقل شد (${faNum(st.consecutiveTimeouts[seat])}/${faNum(
      MORRIS_MAX_CONSECUTIVE_TIMEOUTS
    )}).`;
    if (st.stage === "remove") {
      st.stage = "move";
      st.pliesWithoutProgress = (Number(st.pliesWithoutProgress) || 0) + 1;
    }
    if (st.stage === "move") {
      const next = seat === 0 ? 1 : 0;
      const key = positionKey(st.board, next);
      st.positionCounts[key] = (Number(st.positionCounts[key]) || 0) + 1;
      if (st.positionCounts[key] >= MORRIS_REPETITION_LIMIT) {
        finalizeAsync(room, host, match, { winnerSeat: null, reason: "repetition" });
        return;
      }
      if (st.pliesWithoutProgress >= MORRIS_MAX_PLIES_NO_PROGRESS) {
        finalizeAsync(room, host, match, { winnerSeat: null, reason: "stagnation" });
        return;
      }
      if (!legalPieceMoves(st.board, tttCore.symbolForSeat(next)).length) {
        const nextObj = match.seats[next];
        match.statusText = `${nextObj ? nextObj.name : "بازیکن"} هیچ حرکت قانونی ندارد و باخت.`;
        finalizeAsync(room, host, match, { winnerSeat: seat, reason: "no_moves" });
        return;
      }
    }
    st.turn = seat === 0 ? 1 : 0;
    driveMatch(room, host, match);
  }

  function startHostMatch(room, host, msg = {}, opts = {}) {
    if (!room || !host || host.game !== "morris") {
      return { ok: false, code: "MORRIS_HOST_NOT_FOUND", message: "میز دوز مهره‌برداری پیدا نشد." };
    }
    deps.cancelHostCleanup(room, host.code);
    const aiRoom = Boolean(opts.aiRoom);
    const forceNew = Boolean(opts.forceNew || msg.forceNew);
    const config = normalizeMorrisConfig(Object.assign({}, host.morrisConfig || {}, msg || {}), host.morrisConfig || {});
    host.morrisConfig = config;
    if (!Array.isArray(host.players)) host.players = [];

    if (host.match && host.match.phase !== "ended") {
      if (!forceNew) {
        sendState(room, host);
        return { ok: true, match: host.match, reused: true };
      }
      if (host.match.morris) {
        host.match.morris.cancelled = true;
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
    const st = createMorrisState(config, 0);
    const match = {
      game: "morris",
      phase: "playing",
      createdAt: now,
      targetScore: 0,
      turnSec: config.turnSec,
      turnDeadline: 0,
      specials: null,
      seats: built.seats,
      aiRoom,
      config: Object.assign({}, config),
      morris: st,
      cancelVotes: new Set(),
      xpSummary: null,
      penaltyAppliedOnce: false,
      botTimer: null,
      turnTimer: null,
      lastBroadcastBytes: 0,
      statusText: `بازی شروع شد؛ فاز جای‌گذاری — نوبت ${built.seats[0].name} (X) است.`,
    };
    host.match = match;

    sendMatchStart(room, host, match);
    driveMatch(room, host, match);
    deps.broadcastRoomState(room);
    return { ok: true, match };
  }

  function applyHumanAction(room, host, seatIndex, action) {
    const match = host && host.match;
    if (!match || match.game !== "morris" || match.phase !== "playing") {
      return { ok: false, code: "MORRIS_NOT_PLAYING", message: "بازی در جریان نیست." };
    }
    const st = match.morris;
    if (!st || st.cancelled || st.awarded || st.finalizing) {
      return { ok: false, code: "MORRIS_NOT_PLAYING", message: "بازی در جریان نیست." };
    }
    const seat = Number(seatIndex);
    if (seat !== 0 && seat !== 1) {
      return { ok: false, code: "MORRIS_NOT_SEATED", message: "شما بازیکن این میز نیستید." };
    }
    const seatObj = match.seats[seat];
    if (!seatObj || seatObj.isBot || seatObj.left) {
      return { ok: false, code: "MORRIS_NOT_SEATED", message: "شما بازیکن این میز نیستید." };
    }
    const type = String((action && action.type) || "");
    if (type === "place") {
      return applyPlaceInternal(room, host, match, seat, Number(action.index != null ? action.index : action.cell));
    }
    if (type === "move") return applyMoveInternal(room, host, match, seat, action);
    if (type === "remove") {
      return applyRemoveInternal(room, host, match, seat, Number(action.index != null ? action.index : action.cell));
    }
    if (type === "resign") {
      match.statusText = `${seatObj.name} بازی را واگذار کرد.`;
      finalizeAsync(room, host, match, { winnerSeat: seat === 0 ? 1 : 0, reason: "resign" });
      return { ok: true, resigned: true };
    }
    return { ok: false, code: "MORRIS_UNKNOWN_ACTION", message: "درخواست نامعتبر است." };
  }

  async function finalizeMatch(room, host, match, outcome = {}) {
    if (!match || match.game !== "morris" || !match.morris) return;
    const st = match.morris;
    if (st.finalizing || st.awarded) return;
    if (st.cancelled) return;
    st.finalizing = true;
    clearTimers(match);

    const reason = String(outcome.reason || "line");
    const drawReasons = ["draw", "repetition", "stagnation"];
    const isDraw = drawReasons.includes(reason) || outcome.winnerSeat === null || outcome.winnerSeat === undefined;
    const winnerSeat = isDraw ? null : Number(outcome.winnerSeat) === 1 ? 1 : 0;
    const aiRoom = Boolean(match.aiRoom);
    const humanKeys = new Set(
      match.seats
        .filter((s) => s && !s.isBot)
        .map((s) => normalizeKey(s.name))
        .filter(Boolean)
    );
    const rewardsApplied = !aiRoom && humanKeys.size >= 2;
    const cfg = st.config || match.config || MORRIS_DEFAULT_CONFIG;

    const perSeat = match.seats.map((s) => {
      const isBot = Boolean(s.isBot);
      const isWinner = !isDraw && s.seat === winnerSeat;
      let ladderDelta = 0;
      let xpDelta = 0;
      if (rewardsApplied && !isBot) {
        if (isDraw) {
          ladderDelta = MORRIS_LADDER_DRAW;
          xpDelta = MORRIS_XP_DRAW;
        } else {
          ladderDelta = isWinner ? MORRIS_LADDER_WIN : MORRIS_LADDER_LOSS;
          xpDelta = isWinner ? MORRIS_XP_WIN : MORRIS_XP_LOSS;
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
              if (!ladders.morris || typeof ladders.morris !== "object") {
                ladders.morris = { points: 1000, wins: 0, losses: 0, draws: 0, season: 1, ai: { wins: 0, losses: 0, draws: 0 } };
              }
              const ml = ladders.morris;
              if (!ml.ai || typeof ml.ai !== "object") ml.ai = { wins: 0, losses: 0, draws: 0 };
              if (rewardsApplied) {
                ml.points = (Number(ml.points) || 1000) + row.ladderDelta;
                if (row.draw) ml.draws = (Number(ml.draws) || 0) + 1;
                else if (row.won) ml.wins = (Number(ml.wins) || 0) + 1;
                else ml.losses = (Number(ml.losses) || 0) + 1;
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
              row.ladderPoints = ml.points;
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
            if (!ladders.morris || typeof ladders.morris !== "object") {
              ladders.morris = { points: 1000, wins: 0, losses: 0, draws: 0, season: 1, ai: { wins: 0, losses: 0, draws: 0 } };
            }
            if (!ladders.morris.ai || typeof ladders.morris.ai !== "object") {
              ladders.morris.ai = { wins: 0, losses: 0, draws: 0 };
            }
            const ai = ladders.morris.ai;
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
        : reason === "repetition"
        ? "مساوی شد! وضعیت بازی سه بار تکرار شد."
        : reason === "stagnation"
        ? "مساوی شد! بازی بدون پیشرفت طولانی شد."
        : "مساوی شد!";
    } else if (aiRoom) {
      message = `${winnerName} برنده شد؛ بازی دوستانه با هوش مصنوعی بود و لدر و تجربه تغییری نکرد.`;
    } else if (reason === "resign") {
      message = `${winnerName} برنده شد (حریف بازی را واگذار کرد).`;
    } else if (reason === "left") {
      message = `${winnerName} برنده شد (حریف بازی را ترک کرد).`;
    } else if (reason === "timeout") {
      message = `${winnerName} برنده شد (زمان نوبت حریف تمام شد).`;
    } else if (reason === "no_moves") {
      message = `${winnerName} برنده شد (حریف حرکت قانونی نداشت).`;
    } else if (reason === "fewer_pieces") {
      message = `${winnerName} برنده شد (مهره‌های حریف کمتر از سه شد).`;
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
      pieces: cfg.pieces,
      phase2: cfg.phase2,
      timeout: cfg.timeout,
      turnSec: cfg.turnSec,
      board: st.board.slice(),
      winningLine: st.winningLine,
      moveCount: Number(st.moveCount) || 0,
      ladderApplied: rewardsApplied,
      ladderWin: rewardsApplied ? MORRIS_LADDER_WIN : 0,
      ladderLoss: rewardsApplied ? MORRIS_LADDER_LOSS : 0,
      ladderDraw: rewardsApplied ? MORRIS_LADDER_DRAW : 0,
      xpApplied: rewardsApplied,
      xpWin: rewardsApplied ? MORRIS_XP_WIN : 0,
      xpLoss: rewardsApplied ? MORRIS_XP_LOSS : 0,
      xpDraw: rewardsApplied ? MORRIS_XP_DRAW : 0,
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
    if (!match || match.game !== "morris" || match.phase === "ended") return false;
    const st = match.morris;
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
    if (!match || match.game !== "morris" || !match.morris) return;
    match.morris.cancelled = true;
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
    if (!match || match.game !== "morris") return;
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
    if (!host || host.game !== "morris") return;
    const cfg = normalizeMorrisConfig(config, host.morrisConfig || {});
    host.morrisConfig = cfg;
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
    const st = match.morris;
    const config = st.config || match.config || MORRIS_DEFAULT_CONFIG;
    const isObserver = role === "observer" || Number(seatIndex) < 0;
    const mySeat = isObserver ? -1 : Number(seatIndex);
    const playing = match.phase === "playing";
    const myTurn = Boolean(playing && mySeat >= 0 && st.turn === mySeat);
    const state = {
      game: "morris",
      phase: match.phase,
      config: Object.assign({}, config),
      aiRoom: Boolean(match.aiRoom),
      seats: buildSeatsPublic(match),
      mySeat,
      mySymbol: mySeat === 0 ? "X" : mySeat === 1 ? "O" : null,
      board: Array.isArray(st.board) ? st.board.slice() : tttCore.emptyBoard(MORRIS_BOARD_SIZE),
      boardSize: MORRIS_BOARD_SIZE,
      stage: st.stage,
      turn: st.turn,
      turnSeat: st.turn,
      myTurn,
      placed: Array.isArray(st.placed) ? st.placed.slice() : [0, 0],
      pieces: Number(config.pieces) || 3,
      phase2: config.phase2,
      timeout: config.timeout,
      moveCount: st.moveCount || 0,
      lastAction: st.lastAction ? Object.assign({}, st.lastAction) : null,
      winningLine: Array.isArray(st.winningLine) ? st.winningLine.slice() : null,
      winnerSeat: st.winnerSeat,
      draw: Boolean(st.draw),
      reason: st.reason || null,
      consecutiveTimeouts: Array.isArray(st.consecutiveTimeouts) ? st.consecutiveTimeouts.slice() : [0, 0],
      maxConsecutiveTimeouts: MORRIS_MAX_CONSECUTIVE_TIMEOUTS,
      timeSec: Number(config.turnSec) || MORRIS_TURN_SEC,
      turnDeadline: match.turnDeadline || 0,
      finalResults: match.phase === "ended" ? st.results : null,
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
    const config = normalizeMorrisConfig(host.morrisConfig || {}, {});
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
        game: "morris",
        phase: "lobby",
        config,
        aiRoom: Boolean(deps.isRoomAiMode(room)),
        seats,
        mySeat,
        mySymbol: mySeat === 0 ? "X" : mySeat === 1 ? "O" : null,
        board: tttCore.emptyBoard(MORRIS_BOARD_SIZE),
        boardSize: MORRIS_BOARD_SIZE,
        stage: "place",
        turn: 0,
        turnSeat: 0,
        myTurn: false,
        placed: [0, 0],
        pieces: Number(config.pieces) || 3,
        phase2: config.phase2,
        timeout: config.timeout,
        moveCount: 0,
        lastAction: null,
        winningLine: null,
        winnerSeat: null,
        draw: false,
        reason: null,
        consecutiveTimeouts: [0, 0],
        maxConsecutiveTimeouts: MORRIS_MAX_CONSECUTIVE_TIMEOUTS,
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
    normalizeMorrisConfig,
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
  createMorrisEngine,
  normalizeMorrisConfig,
  MORRIS_LADDER_WIN,
  MORRIS_LADDER_LOSS,
  MORRIS_LADDER_DRAW,
  MORRIS_XP_WIN,
  MORRIS_XP_LOSS,
  MORRIS_XP_DRAW,
  MORRIS_TURN_SEC,
  MORRIS_TURN_SEC_MIN,
  MORRIS_TURN_SEC_MAX,
  MORRIS_PIECES_CHOICES,
  MORRIS_PHASE2_MODES,
  MORRIS_TIMEOUT_MODES,
  MORRIS_MAX_CONSECUTIVE_TIMEOUTS,
  MORRIS_BOT_DIFFICULTIES,
  MORRIS_DEFAULT_CONFIG,
};
