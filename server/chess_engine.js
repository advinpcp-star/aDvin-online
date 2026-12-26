// Advin Chess (شطرنج) server-authoritative engine (seventh gameMode: "chess").
// Move legality, check / checkmate / stalemate / draw detection, turn timers and
// ladder/XP awards are all decided here through chess.js (0.10.2, shipped in
// public/chess.js), so a client can never claim an illegal win. The browser client
// reuses the same chess.js for instant local legal-move hints, and web boards are
// drawn with chessboard.js (public/chess/chessboard.js). Isolated module:
// server.js only calls into it for chess hosts, so every other engine stays
// untouched.

const crypto = require("crypto");
const { Chess } = require("./public/chess.js");

const CHESS_LADDER_WIN = 30;
const CHESS_LADDER_LOSS = -12;
const CHESS_LADDER_DRAW = 5;
const CHESS_XP_WIN = 150;
const CHESS_XP_LOSS = 40;
const CHESS_XP_DRAW = 80;
const CHESS_TURN_SEC = 60;
const CHESS_TURN_SEC_MIN = 15;
const CHESS_TURN_SEC_MAX = 180;
// Two consecutive timeouts on the same turn seat forfeit the game.
const CHESS_MAX_CONSECUTIVE_TIMEOUTS = 2;
const CHESS_BOT_DIFFICULTIES = ["easy", "medium", "hard"];
const CHESS_BOT_LABELS = { easy: "آسان", medium: "متوسط", hard: "سخت" };
const CHESS_DEFAULT_CONFIG = { turnSec: CHESS_TURN_SEC, botDifficulty: "medium" };
const CHESS_BOT_NAME_POOL = [
  "بات شطرنج",
  "استاد شطرنج",
  "شطرنج‌باز",
  "پهلوان شطرنج",
  "رخ و وزیر",
  "کیش‌مات",
  "شاه‌باز",
  "اسب‌سوار",
];
const START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
const COLOR_LABELS = { w: "سفید", b: "سیاه" };
const DRAW_REASONS = ["stalemate", "insufficient", "threefold", "fifty", "agreement"];
const PROMOTION_PIECES = ["q", "r", "b", "n"];

function faNum(n) {
  return String(n).replace(/\d/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[Number(d)]);
}

function colorForSeat(seat) {
  return Number(seat) === 1 ? "b" : "w";
}

function seatForColor(color) {
  return color === "b" ? 1 : 0;
}

function colorLabel(seat) {
  return COLOR_LABELS[colorForSeat(seat)];
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

function normalizeChessConfig(raw, base) {
  const r = raw && typeof raw === "object" ? raw : {};
  const b = base && typeof base === "object" ? base : {};
  const rawTurn = r.turnSec != null ? Number(r.turnSec) : Number(b.turnSec);
  const turnSec = Number.isFinite(rawTurn)
    ? Math.max(CHESS_TURN_SEC_MIN, Math.min(CHESS_TURN_SEC_MAX, Math.round(rawTurn)))
    : CHESS_TURN_SEC;
  const rawDiff = String(
    r.botDifficulty != null ? r.botDifficulty : b.botDifficulty != null ? b.botDifficulty : CHESS_DEFAULT_CONFIG.botDifficulty
  )
    .trim()
    .toLowerCase();
  const botDifficulty = CHESS_BOT_DIFFICULTIES.includes(rawDiff) ? rawDiff : CHESS_DEFAULT_CONFIG.botDifficulty;
  return { turnSec, botDifficulty };
}

// ---------------------------------------------------------------------------
// Bot AI — lightweight material + piece-activity search (no external engine).
// ---------------------------------------------------------------------------

const PIECE_VALUES = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };

function evaluatePosition(g) {
  if (g.in_checkmate()) return g.turn() === "w" ? -100000 : 100000;
  if (g.in_stalemate() || g.in_draw()) return 0;
  let score = 0;
  const squares = g.SQUARES || [];
  for (let i = 0; i < squares.length; i++) {
    const cell = g.get(squares[i]);
      if (!cell) continue;
      const r = Math.floor(i / 8);
      const c = i % 8;
      const v = PIECE_VALUES[cell.type] || 0;
      const adv = cell.color === "w" ? 7 - r : r;
      const center = c >= 2 && c <= 5;
      let bonus = 0;
      if (cell.type === "p") bonus = adv * 8 + (center ? 8 : 0);
      else if (cell.type === "n" || cell.type === "b") bonus = (center ? 12 : 0) + adv * 2;
      else if (cell.type === "r") bonus = adv;
      else if (cell.type === "q") bonus = adv;
      else if (cell.type === "k") bonus = center ? -12 : 0;
      score += (cell.color === "w" ? 1 : -1) * (v + bonus);
  }
  return score;
}

function searchPosition(g, depth, alpha, beta) {
  const moves = g.moves({ verbose: true });
  if (!moves.length) {
    if (g.in_check()) return g.turn() === "w" ? -100000 - depth : 100000 + depth;
    return 0;
  }
  if (depth <= 0) return evaluatePosition(g);
  moves.sort((a, b) => {
    const ca = (a.captured ? PIECE_VALUES[a.captured] || 0 : 0) + (a.promotion ? 800 : 0);
    const cb = (b.captured ? PIECE_VALUES[b.captured] || 0 : 0) + (b.promotion ? 800 : 0);
    return cb - ca;
  });
  if (g.turn() === "w") {
    let best = -Infinity;
    for (const m of moves) {
      g.move(m);
      const sc = searchPosition(g, depth - 1, alpha, beta);
      g.undo();
      if (sc > best) best = sc;
      if (best > alpha) alpha = best;
      if (alpha >= beta) break;
    }
    return best;
  }
  let best = Infinity;
  for (const m of moves) {
    g.move(m);
    const sc = searchPosition(g, depth - 1, alpha, beta);
    g.undo();
    if (sc < best) best = sc;
    if (best < beta) beta = best;
    if (alpha >= beta) break;
  }
  return best;
}

function chooseBotMove(fen, difficulty) {
  let g;
  try {
    g = new Chess(fen);
  } catch (_) {
    return null;
  }
  const moves = g.moves({ verbose: true });
  if (!moves.length) return null;
  const pick = (m) => ({ from: m.from, to: m.to, promotion: m.promotion || null });
  if (difficulty === "easy") {
    const tactical = moves.filter((m) => m.captured || m.san.includes("+"));
    const pool = tactical.length && crypto.randomInt(0, 100) < 35 ? tactical : moves;
    return pick(pool[crypto.randomInt(0, pool.length)]);
  }
  if (difficulty === "medium") {
    const scored = moves.map((m) => {
      g.move(m);
      let sc = evaluatePosition(g);
      if (g.in_checkmate()) sc = 100000;
      g.undo();
      return { m, sc: sc + crypto.randomInt(-14, 15) };
    });
    scored.sort((a, b) => b.sc - a.sc);
    const top = scored[0].sc;
    const near = scored.filter((x) => x.sc >= top - 18);
    return pick(near[crypto.randomInt(0, near.length)].m);
  }
  // hard: 2-ply alpha-beta search from the bot's side.
  const botIsWhite = g.turn() === "w";
  const scored = moves.map((m) => {
    g.move(m);
    const sc = searchPosition(g, 1, -Infinity, Infinity);
    g.undo();
    return { m, sc };
  });
  scored.sort((a, b) => (botIsWhite ? b.sc - a.sc : a.sc - b.sc));
  const top = scored[0].sc;
  const near = scored.filter((x) => (botIsWhite ? x.sc >= top - 8 : x.sc <= top + 8));
  return pick(near[crypto.randomInt(0, near.length)].m);
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

function createChessEngine(deps) {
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

  function clearTimers(match) {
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

  function pickBotNames(count, excludeNames) {
    const used = new Set((excludeNames || []).map((n) => normalizeKey(n)));
    const pool = CHESS_BOT_NAME_POOL.filter((n) => !used.has(normalizeKey(n)));
    for (let i = pool.length - 1; i > 0; i--) {
      const j = crypto.randomInt(0, i + 1);
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    const out = [];
    for (let i = 0; i < count; i++) {
      let name = pool[i] || `بات شطرنج ${i + 1}`;
      let suffix = 2;
      while (used.has(normalizeKey(name))) name = `${pool[i] || `بات شطرنج ${i + 1}`} ${suffix++}`;
      used.add(normalizeKey(name));
      out.push(name);
    }
    return out;
  }

  // Seat 0 plays white (سفید) and seat 1 plays black (سیاه). PvP needs two real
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
        color: colorForSeat(s),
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
          code: "CHESS_NEEDS_PLAYERS",
          message: "برای شروع شطرنج دو نفره باید هر دو صندلی (سفید و سیاه) با بازیکن واقعی پر شود؛ برای بازی با بات از میز AI استفاده کن.",
        };
      }
    }
    const allReady = humans.length > 0 && humans.every((p) => Boolean(p.ready));
    if (!allReady) {
      return {
        ok: false,
        code: "CHESS_NOT_READY",
        message: "همهٔ بازیکنان داخل میز باید ابتدا «آماده‌ام» را بزنند.",
      };
    }
    const botSeats = [];
    const botNames = [];
    if (aiRoom) {
      if (!humans.length) {
        return {
          ok: false,
          code: "CHESS_NEEDS_PLAYERS",
          message: "برای شروع بازی حداقل یک بازیکن باید داخل میز باشد.",
        };
      }
      const freeSeats = [];
      for (let s = 0; s < N; s++) if (!seats[s]) freeSeats.push(s);
      if (freeSeats.length) {
        const names = pickBotNames(freeSeats.length, humans.map((p) => p.name));
        freeSeats.forEach((s, idx) => {
          const botName = names[idx] || `بات شطرنج ${idx + 1}`;
          seats[s] = {
            seat: s,
            name: botName,
            color: colorForSeat(s),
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

  function createChessState() {
    return {
      fen: START_FEN,
      turn: "w",
      turnSeat: 0,
      movesCount: 0,
      lastMove: null,
      history: [],
      inCheck: false,
      checkSquare: null,
      consecutiveTimeouts: [0, 0],
      drawOffer: null,
      awarded: false,
      finalizing: false,
      cancelled: false,
      results: null,
      winnerSeat: null,
      reason: null,
    };
  }

  function findKingSquare(g) {
    const turn = g.turn();
    for (const sq of g.SQUARES || []) {
      const cell = g.get(sq);
      if (cell && cell.type === "k" && cell.color === turn) return sq;
    }
    return null;
  }

  function sendMatchStart(room, host, match) {
    const totalBots = match.seats.filter((s) => s.isBot).length;
    const base = {
      type: "MATCH_START",
      roomId: room.id,
      hostCode: host.code,
      game: "chess",
      aiMode: totalBots > 0,
      aiRoom: Boolean(match.aiRoom),
      bots: totalBots,
      aiNames: match.seats.filter((s) => s.isBot).map((s) => s.name),
      targetScore: 0,
      turnSec: match.config.turnSec,
      specials: null,
      chessConfig: Object.assign({}, match.config),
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
    const st = match.chess;
    if (!st || st.cancelled || match.phase !== "playing") {
      match.turnDeadline = 0;
      sendState(room, host);
      return;
    }
    clearTimers(match);
    const actorSeat = match.seats[st.turnSeat];
    const sec = Number(match.config.turnSec) || CHESS_TURN_SEC;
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
      }, 700 + crypto.randomInt(0, 400));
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

  // Validates and applies a move (from/to/promotion) for `seat`. Shared by human
  // actions and the bot so both go through the exact same chess.js rules.
  function performMove(room, host, match, seat, from, to, promotion, opts = {}) {
    const st = match.chess;
    const seatObj = match.seats[seat];
    if (!seatObj || (!opts.bot && (seatObj.isBot || seatObj.left))) {
      return { ok: false, code: "CHESS_NOT_SEATED", message: "شما بازیکن این میز نیستید." };
    }
    if (st.turnSeat !== seat) {
      return { ok: false, code: "CHESS_NOT_YOUR_TURN", message: "نوبت شما نیست." };
    }
    const f = String(from || "").trim().toLowerCase();
    const t = String(to || "").trim().toLowerCase();
    if (!/^[a-h][1-8]$/.test(f) || !/^[a-h][1-8]$/.test(t)) {
      return { ok: false, code: "CHESS_BAD_MOVE", message: "خانهٔ مبدأ یا مقصد نامعتبر است." };
    }
    let g;
    try {
      g = new Chess(st.fen);
    } catch (_) {
      return { ok: false, code: "CHESS_BAD_STATE", message: "وضعیت صفحه نامعتبر است." };
    }
    if (g.turn() !== colorForSeat(seat)) {
      return { ok: false, code: "CHESS_NOT_YOUR_TURN", message: "نوبت شما نیست." };
    }
    const legal = g.moves({ verbose: true }).filter((m) => m.from === f && m.to === t);
    if (!legal.length) {
      return { ok: false, code: "CHESS_ILLEGAL_MOVE", message: "این حرکت طبق قوانین شطرنج مجاز نیست." };
    }
    let mv = null;
    const needsPromo = legal.some((m) => m.promotion);
    if (needsPromo) {
      const promo = String(promotion || "").trim().toLowerCase();
      if (!PROMOTION_PIECES.includes(promo)) {
        return {
          ok: false,
          code: "CHESS_PROMOTION_REQUIRED",
          message: "برای ارتقای سرباز، مهرهٔ جایگزین (وزیر، رخ، فیل یا اسب) را انتخاب کن.",
        };
      }
      if (!legal.some((m) => m.promotion === promo)) {
        return { ok: false, code: "CHESS_ILLEGAL_MOVE", message: "این حرکت طبق قوانین شطرنج مجاز نیست." };
      }
      mv = g.move({ from: f, to: t, promotion: promo });
    } else {
      mv = g.move({ from: f, to: t });
    }
    if (!mv) {
      return { ok: false, code: "CHESS_ILLEGAL_MOVE", message: "این حرکت طبق قوانین شطرنج مجاز نیست." };
    }
    st.fen = g.fen();
    st.movesCount = (Number(st.movesCount) || 0) + 1;
    st.lastMove = {
      from: mv.from,
      to: mv.to,
      san: mv.san,
      seat,
      color: mv.color,
      promotion: mv.promotion || null,
      captured: mv.captured || null,
    };
    if (!Array.isArray(st.history)) st.history = [];
    st.history.push({
      from: mv.from,
      to: mv.to,
      san: mv.san,
      color: mv.color,
      promotion: mv.promotion || null,
      captured: mv.captured || null,
    });
    st.consecutiveTimeouts[seat] = 0;
    st.drawOffer = null;

    if (g.in_checkmate()) {
      st.inCheck = true;
      st.checkSquare = findKingSquare(g);
      st.turn = g.turn();
      st.turnSeat = seatForColor(g.turn());
      match.statusText = `${seatObj.name} (${colorLabel(seat)}) با کیش‌ومات برد!`;
      finalizeMatch(room, host, match, { winnerSeat: seat, reason: "checkmate" }).catch((err) => {
        if (deps.logError) deps.logError(err);
      });
      return { ok: true, win: true, draw: false, san: mv.san };
    }
    let drawReason = null;
    if (g.in_stalemate()) drawReason = "stalemate";
    else if (g.insufficient_material()) drawReason = "insufficient";
    else if (g.in_threefold_repetition()) drawReason = "threefold";
    else if (g.in_draw()) drawReason = "fifty";
    if (drawReason) {
      st.inCheck = g.in_check();
      st.checkSquare = st.inCheck ? findKingSquare(g) : null;
      st.turn = g.turn();
      st.turnSeat = seatForColor(g.turn());
      finalizeMatch(room, host, match, { winnerSeat: null, reason: drawReason }).catch((err) => {
        if (deps.logError) deps.logError(err);
      });
      return { ok: true, win: false, draw: true, san: mv.san };
    }
    st.inCheck = g.in_check();
    st.checkSquare = st.inCheck ? findKingSquare(g) : null;
    st.turn = g.turn();
    st.turnSeat = seatForColor(g.turn());
    const nextObj = match.seats[st.turnSeat];
    match.statusText =
      `${seatObj.name}: ${mv.san}` +
      (st.inCheck ? " — کیش!" : "") +
      ` — نوبت ${nextObj ? nextObj.name : "حریف"} (${colorLabel(st.turnSeat)})`;
    driveMatch(room, host, match);
    return { ok: true, win: false, draw: false, san: mv.san };
  }

  function applySeatMove(room, host, match, seat, from, to, promotion) {
    return performMove(room, host, match, seat, from, to, promotion, { bot: false });
  }

  function runBotStep(room, host, match) {
    if (!match || host.match !== match || match.phase !== "playing") return;
    const st = match.chess;
    if (!st || st.cancelled || st.awarded || st.finalizing) return;
    const botSeat = match.seats[st.turnSeat];
    if (!botSeat || !botSeat.isBot) {
      driveMatch(room, host, match);
      return;
    }
    const difficulty = (match.config && match.config.botDifficulty) || "medium";
    const move = chooseBotMove(st.fen, difficulty);
    if (!move) {
      driveMatch(room, host, match);
      return;
    }
    const res = performMove(room, host, match, st.turnSeat, move.from, move.to, move.promotion, { bot: true });
    if (!res.ok) driveMatch(room, host, match);
  }

  function handleHumanTimeout(room, host, match) {
    if (!match || host.match !== match || match.phase !== "playing") return;
    const st = match.chess;
    if (!st || st.cancelled || st.awarded || st.finalizing) return;
    const seat = st.turnSeat;
    const seatObj = match.seats[seat];
    if (!seatObj || seatObj.isBot || seatObj.left) {
      driveMatch(room, host, match);
      return;
    }
    st.consecutiveTimeouts[seat] = (Number(st.consecutiveTimeouts[seat]) || 0) + 1;
    if (st.consecutiveTimeouts[seat] >= CHESS_MAX_CONSECUTIVE_TIMEOUTS) {
      match.statusText = `${seatObj.name} دو بار پشت‌سرهم نوبتش را از دست داد و بازی را باخت.`;
      finalizeMatch(room, host, match, { winnerSeat: seat === 0 ? 1 : 0, reason: "timeout" }).catch((err) => {
        if (deps.logError) deps.logError(err);
      });
      return;
    }
    const nextSeat = seat === 0 ? 1 : 0;
    const nextObj = match.seats[nextSeat];
    match.statusText = `زمان نوبت ${seatObj.name} تمام شد (${faNum(st.consecutiveTimeouts[seat])}/${faNum(
      CHESS_MAX_CONSECUTIVE_TIMEOUTS
    )})؛ یک بار دیگر نوبت را از دست بدهد بازی را می‌بازد — نوبت ${nextObj ? nextObj.name : "حریف"}.`;
    st.drawOffer = null;
    st.turnSeat = nextSeat;
    st.turn = colorForSeat(nextSeat);
    driveMatch(room, host, match);
  }

  function startHostMatch(room, host, msg = {}, opts = {}) {
    if (!room || !host || host.game !== "chess") {
      return { ok: false, code: "CHESS_HOST_NOT_FOUND", message: "میز شطرنج پیدا نشد." };
    }
    deps.cancelHostCleanup(room, host.code);
    const aiRoom = Boolean(opts.aiRoom);
    const forceNew = Boolean(opts.forceNew || msg.forceNew);
    const config = normalizeChessConfig(
      Object.assign({}, host.chessConfig || {}, msg || {}),
      host.chessConfig || {}
    );
    host.chessConfig = config;
    if (!Array.isArray(host.players)) host.players = [];

    if (host.match && host.match.phase !== "ended") {
      if (!forceNew) {
        sendState(room, host);
        return { ok: true, match: host.match, reused: true };
      }
      if (host.match.chess) {
        host.match.chess.cancelled = true;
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
    const st = createChessState();
    const match = {
      game: "chess",
      phase: "playing",
      createdAt: now,
      targetScore: 0,
      turnSec: config.turnSec,
      turnDeadline: 0,
      specials: null,
      seats: built.seats,
      aiRoom,
      config: Object.assign({}, config),
      chess: st,
      cancelVotes: new Set(),
      xpSummary: null,
      penaltyAppliedOnce: false,
      botTimer: null,
      turnTimer: null,
      lastBroadcastBytes: 0,
      statusText: `بازی شطرنج شروع شد؛ نوبت ${built.seats[0].name} (سفید) است.`,
    };
    host.match = match;

    sendMatchStart(room, host, match);
    driveMatch(room, host, match);
    deps.broadcastRoomState(room);
    return { ok: true, match };
  }

  function applyHumanAction(room, host, seatIndex, action) {
    const match = host && host.match;
    if (!match || match.game !== "chess" || match.phase !== "playing") {
      return { ok: false, code: "CHESS_NOT_PLAYING", message: "بازی در جریان نیست." };
    }
    const st = match.chess;
    if (!st || st.cancelled || st.awarded || st.finalizing) {
      return { ok: false, code: "CHESS_NOT_PLAYING", message: "بازی در جریان نیست." };
    }
    const seat = Number(seatIndex);
    if (seat !== 0 && seat !== 1) {
      return { ok: false, code: "CHESS_NOT_SEATED", message: "شما بازیکن این میز نیستید." };
    }
    const seatObj = match.seats[seat];
    const type = String((action && action.type) || "");
    if (type === "move") {
      return applySeatMove(room, host, match, seat, action.from, action.to, action.promotion);
    }
    if (type === "resign") {
      if (!seatObj || seatObj.isBot || seatObj.left) {
        return { ok: false, code: "CHESS_NOT_SEATED", message: "شما بازیکن این میز نیستید." };
      }
      match.statusText = `${seatObj.name} بازی را واگذار کرد.`;
      finalizeMatch(room, host, match, { winnerSeat: seat === 0 ? 1 : 0, reason: "resign" }).catch((err) => {
        if (deps.logError) deps.logError(err);
      });
      return { ok: true, resigned: true };
    }
    if (type === "offer_draw") {
      if (!seatObj || seatObj.isBot || seatObj.left) {
        return { ok: false, code: "CHESS_NOT_SEATED", message: "شما بازیکن این میز نیستید." };
      }
      if (st.drawOffer === seat) {
        st.drawOffer = null;
        match.statusText = `${seatObj.name} پیشنهاد مساوی را پس گرفت.`;
      } else {
        st.drawOffer = seat;
        const other = match.seats[seat === 0 ? 1 : 0];
        match.statusText = `${seatObj.name} پیشنهاد مساوی داد؛ منتظر پاسخ ${other ? other.name : "حریف"}...`;
      }
      sendState(room, host);
      return { ok: true, drawOffer: st.drawOffer };
    }
    if (type === "accept_draw" || type === "decline_draw") {
      if (!seatObj || seatObj.isBot || seatObj.left) {
        return { ok: false, code: "CHESS_NOT_SEATED", message: "شما بازیکن این میز نیستید." };
      }
      if (st.drawOffer === null || st.drawOffer === seat) {
        return { ok: false, code: "CHESS_NO_DRAW_OFFER", message: "پیشنهاد مساوی فعالی وجود ندارد." };
      }
      const offerer = match.seats[st.drawOffer];
      if (type === "accept_draw") {
        match.statusText = `${seatObj.name} با مساوی موافقت کرد.`;
        finalizeMatch(room, host, match, { winnerSeat: null, reason: "agreement" }).catch((err) => {
          if (deps.logError) deps.logError(err);
        });
        return { ok: true, draw: true };
      }
      st.drawOffer = null;
      match.statusText = `${seatObj.name} پیشنهاد مساوی ${offerer ? offerer.name : "حریف"} را رد کرد.`;
      sendState(room, host);
      return { ok: true, drawOffer: null };
    }
    return { ok: false, code: "CHESS_UNKNOWN_ACTION", message: "درخواست نامعتبر است." };
  }

  function drawReasonMessage(reason, isDraw) {
    if (!isDraw) return "";
    if (reason === "stalemate") return "پات (Stalemate) — شاه حریف حرکت قانونی ندارد.";
    if (reason === "insufficient") return "مهره‌های کافی برای کیش‌ومات روی صفحه نیست.";
    if (reason === "threefold") return "وضعیت صفحه برای بار سوم تکرار شد.";
    if (reason === "fifty") return "قانون ۵۰ حرکت بدون حرکت سرباز یا گرفتن مهره.";
    if (reason === "agreement") return "هر دو بازیکن با مساوی موافقت کردند.";
    return "";
  }

  async function finalizeMatch(room, host, match, outcome = {}) {
    if (!match || match.game !== "chess" || !match.chess) return;
    const st = match.chess;
    if (st.finalizing || st.awarded) return;
    if (st.cancelled) return;
    st.finalizing = true;
    clearTimers(match);

    const reason = String(outcome.reason || "checkmate");
    const isDraw = DRAW_REASONS.includes(reason) || outcome.winnerSeat === null || outcome.winnerSeat === undefined;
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
      let ladderDelta = 0;
      let xpDelta = 0;
      if (rewardsApplied && !isBot) {
        if (isDraw) {
          ladderDelta = CHESS_LADDER_DRAW;
          xpDelta = CHESS_XP_DRAW;
        } else {
          ladderDelta = isWinner ? CHESS_LADDER_WIN : CHESS_LADDER_LOSS;
          xpDelta = isWinner ? CHESS_XP_WIN : CHESS_XP_LOSS;
        }
      }
      return {
        seat: s.seat,
        name: s.name,
        color: colorForSeat(s.seat),
        symbol: s.seat === 0 ? "♔" : "♚",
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
              const cl = ladders.chess;
              if (rewardsApplied) {
                cl.points = (Number(cl.points) || 1000) + row.ladderDelta;
                if (row.draw) cl.draws = (Number(cl.draws) || 0) + 1;
                else if (row.won) cl.wins = (Number(cl.wins) || 0) + 1;
                else cl.losses = (Number(cl.losses) || 0) + 1;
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
              row.ladderPoints = cl.points;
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
      // separate (ladders.chess.ai) so the client can show AI stats without ever
      // touching the PvP chess ladder.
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
            const ai = ladders.chess.ai;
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
    match.phase = "ended";
    match.turnDeadline = 0;
    resetHostBots(host, match);

    const winnerRow = winnerSeat === null ? null : perSeat.find((r) => r.seat === winnerSeat);
    const winnerName = winnerRow ? winnerRow.name : "";
    let message;
    if (isDraw) {
      const detail = drawReasonMessage(reason, true);
      if (aiRoom) {
        message = `مساوی شد! ${detail} بازی دوستانه با هوش مصنوعی بود و لدر و تجربه تغییری نکرد.`;
      } else if (reason === "agreement") {
        message = `مساوی شد! ${detail}`;
      } else {
        message = `مساوی شد! ${detail}`;
      }
    } else if (aiRoom) {
      message = `${winnerName} برنده شد؛ بازی دوستانه با هوش مصنوعی بود و لدر و تجربه تغییری نکرد.`;
    } else if (reason === "resign") {
      message = `${winnerName} برنده شد (حریف بازی را واگذار کرد).`;
    } else if (reason === "left") {
      message = `${winnerName} برنده شد (حریف بازی را ترک کرد).`;
    } else if (reason === "timeout") {
      message = `${winnerName} برنده شد (حریف دو بار پشت‌سرهم نوبتش را از دست داد).`;
    } else if (reason === "checkmate") {
      message = `${winnerName} با کیش‌ومات برنده شد!`;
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
      reasonText: isDraw ? drawReasonMessage(reason, true) : "",
      finalFen: st.fen,
      movesCount: Number(st.movesCount) || 0,
      ladderApplied: rewardsApplied,
      ladderWin: rewardsApplied ? CHESS_LADDER_WIN : 0,
      ladderLoss: rewardsApplied ? CHESS_LADDER_LOSS : 0,
      ladderDraw: rewardsApplied ? CHESS_LADDER_DRAW : 0,
      xpApplied: rewardsApplied,
      xpWin: rewardsApplied ? CHESS_XP_WIN : 0,
      xpLoss: rewardsApplied ? CHESS_XP_LOSS : 0,
      xpDraw: rewardsApplied ? CHESS_XP_DRAW : 0,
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
    if (!match || match.game !== "chess" || match.phase === "ended") return false;
    const st = match.chess;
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
    if (!match || match.game !== "chess" || !match.chess) return;
    match.chess.cancelled = true;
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
    if (!match || match.game !== "chess") return;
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
    if (!host || host.game !== "chess") return;
    const cfg = normalizeChessConfig(config, host.chessConfig || {});
    host.chessConfig = cfg;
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
      color: colorForSeat(s.seat),
      symbol: s.seat === 0 ? "♔" : "♚",
      isBot: Boolean(s.isBot),
      isAdmin: Boolean(s.isAdmin),
      connected: s.isBot ? true : isOpenWs(s.ws),
      left: Boolean(s.left),
    }));
  }

  function publicPayload(room, host, seatIndex, role = "player") {
    const match = host.match;
    const st = match.chess;
    const config = match.config || CHESS_DEFAULT_CONFIG;
    const isObserver = role === "observer" || Number(seatIndex) < 0;
    const mySeat = isObserver ? -1 : Number(seatIndex);
    const now = Date.now();
    const playing = match.phase === "playing";
    const myTurn = Boolean(playing && mySeat >= 0 && st.turnSeat === mySeat);
    const state = {
      game: "chess",
      phase: match.phase,
      config: Object.assign({}, config),
      aiRoom: Boolean(match.aiRoom),
      seats: buildSeatsPublic(match),
      mySeat,
      myColor: mySeat === 0 ? "w" : mySeat === 1 ? "b" : null,
      fen: st.fen || START_FEN,
      turn: st.turn || "w",
      turnSeat: Number(st.turnSeat) || 0,
      myTurn,
      movesCount: Number(st.movesCount) || 0,
      lastMove: st.lastMove ? Object.assign({}, st.lastMove) : null,
      history: Array.isArray(st.history) ? st.history.map((m) => Object.assign({}, m)) : [],
      inCheck: Boolean(st.inCheck),
      checkSquare: st.checkSquare || null,
      startFen: START_FEN,
      drawOffer: st.drawOffer === 0 || st.drawOffer === 1 ? st.drawOffer : null,
      drawOfferByMe: st.drawOffer !== null && st.drawOffer === mySeat,
      consecutiveTimeouts: Array.isArray(st.consecutiveTimeouts) ? st.consecutiveTimeouts.slice() : [0, 0],
      maxConsecutiveTimeouts: CHESS_MAX_CONSECUTIVE_TIMEOUTS,
      timeSec: Number(config.turnSec) || CHESS_TURN_SEC,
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
    const config = normalizeChessConfig(host.chessConfig || {}, {});
    const isObserver = role === "observer" || Number(seatIndex) < 0;
    const mySeat = isObserver ? -1 : Number(seatIndex);
    const seats = [];
    const players = Array.isArray(host.players) ? host.players : [];
    for (let s = 0; s < 2; s++) {
      const p = players.find((pl) => Number(pl.seat) === s);
      seats.push({
        seat: s,
        name: p ? p.name : `صندلی ${s + 1}`,
        color: colorForSeat(s),
        symbol: s === 0 ? "♔" : "♚",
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
        game: "chess",
        phase: "lobby",
        config,
        aiRoom: Boolean(deps.isRoomAiMode(room)),
        seats,
        mySeat,
        myColor: mySeat === 0 ? "w" : mySeat === 1 ? "b" : null,
        fen: START_FEN,
        turn: "w",
        turnSeat: 0,
        myTurn: false,
        movesCount: 0,
        lastMove: null,
        history: [],
        inCheck: false,
        checkSquare: null,
        startFen: START_FEN,
        drawOffer: null,
        drawOfferByMe: false,
        consecutiveTimeouts: [0, 0],
        maxConsecutiveTimeouts: CHESS_MAX_CONSECUTIVE_TIMEOUTS,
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
    normalizeChessConfig,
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
  createChessEngine,
  normalizeChessConfig,
  CHESS_LADDER_WIN,
  CHESS_LADDER_LOSS,
  CHESS_LADDER_DRAW,
  CHESS_XP_WIN,
  CHESS_XP_LOSS,
  CHESS_XP_DRAW,
  CHESS_TURN_SEC,
  CHESS_MAX_CONSECUTIVE_TIMEOUTS,
  CHESS_BOT_DIFFICULTIES,
  CHESS_BOT_LABELS,
  CHESS_DEFAULT_CONFIG,
  START_FEN,
};
