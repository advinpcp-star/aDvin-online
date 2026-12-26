// Advin 3-Player Hokm (gameMode: "hokm3").
// Free-for-all three-player trick-taking card game with a 51-card deck
// (a standard 52-card deck with one random "2" removed server-side), 17 cards
// per player, a 5-card opening deal, server-side Hakim trump declaration and a
// 4+4+4 second deal. The first player to reach 7 tricks wins the hand; if all
// 17 tricks are played without a 7-trick winner and the tricks split 6-6-5 the
// player with 5 tricks is declared the winner. Ties are resolved by the
// configured tie-breaker (fewest total tricks by default). If the Hakim wins
// the hand while both opponents have zero tricks (Kot) the Hakim scores 2 hand
// points instead of 1. The hand winner becomes the next Hakim and the dealer
// rotates every hand. Everything (deck order, hands, validation, timers, bots,
// scoring) lives strictly on the server and only the requesting player's own
// hand is ever exposed. This module is self-contained and leaves all existing
// game engines untouched.

const crypto = require("crypto");

const HOKM3_SUITS = ["spade", "heart", "club", "diamond"];
const HOKM3_SUIT_FA = { spade: "پیک", heart: "دل", club: "خاج", diamond: "خشت" };
const HOKM3_RANKS = [14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2];
const HOKM3_RANK_LABEL = { 14: "A", 13: "K", 12: "Q", 11: "J" };
const HOKM3_HAND_SIZE = 17;
const HOKM3_INITIAL_DEAL = 5;
const HOKM3_EXTRA_BATCHES = 3;
const HOKM3_EXTRA_PER_BATCH = 4;
const HOKM3_TOTAL_TRICKS = 17;
const HOKM3_WIN_TRICKS = 7;
const HOKM3_SEATS = 3;

const HOKM3_TURN_SEC = 20;
const HOKM3_TURN_SEC_MIN = 10;
const HOKM3_TURN_SEC_MAX = 60;
const HOKM3_TURN_OPTIONS = [15, 20, 25, 30];
const HOKM3_TIMEOUT_MODES = ["auto", "forfeit"];
const HOKM3_MATCH_TARGET_CHOICES = [1, 2, 3];
const HOKM3_MATCH_TARGET_MIN = 1;
const HOKM3_MATCH_TARGET_MAX = 5;
const HOKM3_TIE_BREAKERS = ["fewest_total", "more_total", "lowest_seat"];
const HOKM3_BOT_DIFFICULTIES = ["easy", "medium", "hard"];
const HOKM3_DEFAULT_CONFIG = {
  turnSec: HOKM3_TURN_SEC,
  timeout: "auto",
  matchTarget: 2,
  botDifficulty: "medium",
  tieBreaker: "fewest_total",
};
const HOKM3_MAX_CONSECUTIVE_TIMEOUTS = 3;
const HOKM3_ROUND_PAUSE_MS = 3200;
const HOKM3_LADDER_WIN = 20;
const HOKM3_LADDER_SECOND = 2;
const HOKM3_LADDER_LOSS = -8;
const HOKM3_XP_WIN = 100;
const HOKM3_XP_SECOND = 50;
const HOKM3_XP_LOSS = 25;
const HOKM3_BOT_NAME_POOL = [
  "بات حکم",
  "استاد حکم",
  "حکم‌باز",
  "پهلوان حکم",
  "شاه حکم",
  "کدخدا حکم",
  "حکم‌دان",
  "هم‌دست",
];

function faNum(n) {
  return String(n).replace(/\d/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[Number(d)]);
}

function normalizeHokm3Config(raw, base) {
  const r = raw && typeof raw === "object" ? raw : {};
  const b = base && typeof base === "object" ? base : {};
  const rawTurn = Number(r.turnSec != null ? r.turnSec : b.turnSec);
  const turnSec = Number.isFinite(rawTurn)
    ? Math.max(HOKM3_TURN_SEC_MIN, Math.min(HOKM3_TURN_SEC_MAX, Math.round(rawTurn)))
    : HOKM3_DEFAULT_CONFIG.turnSec;
  const rawTimeout = String(
    r.timeout != null ? r.timeout : b.timeout != null ? b.timeout : HOKM3_DEFAULT_CONFIG.timeout
  )
    .trim()
    .toLowerCase();
  const timeout = HOKM3_TIMEOUT_MODES.includes(rawTimeout) ? rawTimeout : HOKM3_DEFAULT_CONFIG.timeout;
  const rawTarget = Number(r.matchTarget != null ? r.matchTarget : b.matchTarget);
  const matchTarget = Number.isFinite(rawTarget)
    ? Math.max(HOKM3_MATCH_TARGET_MIN, Math.min(HOKM3_MATCH_TARGET_MAX, Math.round(rawTarget)))
    : HOKM3_DEFAULT_CONFIG.matchTarget;
  const rawDiff = String(
    r.botDifficulty != null
      ? r.botDifficulty
      : b.botDifficulty != null
      ? b.botDifficulty
      : HOKM3_DEFAULT_CONFIG.botDifficulty
  )
    .trim()
    .toLowerCase();
  const botDifficulty = HOKM3_BOT_DIFFICULTIES.includes(rawDiff) ? rawDiff : HOKM3_DEFAULT_CONFIG.botDifficulty;
  const rawTie = String(
    r.tieBreaker != null ? r.tieBreaker : b.tieBreaker != null ? b.tieBreaker : HOKM3_DEFAULT_CONFIG.tieBreaker
  )
    .trim()
    .toLowerCase();
  const tieBreaker = HOKM3_TIE_BREAKERS.includes(rawTie) ? rawTie : HOKM3_DEFAULT_CONFIG.tieBreaker;
  return { turnSec, timeout, matchTarget, botDifficulty, tieBreaker };
}

function cardLabel(card) {
  if (!card) return "";
  const rank = HOKM3_RANK_LABEL[card.rank] || String(card.rank);
  return `${rank} ${HOKM3_SUIT_FA[card.suit] || card.suit}`;
}

function cardPublic(card) {
  return { suit: card.suit, rank: card.rank, id: card.id };
}

function makeShuffledDeck() {
  const deck = [];
  for (const suit of HOKM3_SUITS) {
    for (const rank of HOKM3_RANKS) deck.push({ suit, rank, id: `${suit}_${rank}` });
  }
  const twos = [];
  deck.forEach((c, i) => {
    if (c.rank === 2) twos.push(i);
  });
  const removeIdx = twos[crypto.randomInt(0, twos.length)];
  const removed = deck.splice(removeIdx, 1)[0];
  for (let i = deck.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    const tmp = deck[i];
    deck[i] = deck[j];
    deck[j] = tmp;
  }
  return { deck, removed };
}

function sortHand(cards) {
  const suitOrder = { spade: 0, heart: 1, club: 2, diamond: 3 };
  return cards.slice().sort((a, b) => {
    if (a.suit !== b.suit) return (suitOrder[a.suit] || 0) - (suitOrder[b.suit] || 0);
    return b.rank - a.rank;
  });
}

function allowedCards(st, seat) {
  const hand = (st.hands && st.hands[seat]) || [];
  if (!st.trick || !st.trick.length) return hand.slice();
  const leadSuit = st.trick[0].card.suit;
  const follow = hand.filter((c) => c.suit === leadSuit);
  return follow.length ? follow : hand.slice();
}

function trickWinner(trick, trump) {
  if (!trick || !trick.length) return -1;
  const leadSuit = trick[0].card.suit;
  const trumps = trick.filter((p) => p.card.suit === trump);
  const pool = trumps.length ? trumps : trick.filter((p) => p.card.suit === leadSuit);
  let best = pool[0];
  for (const p of pool) {
    if (p.card.rank > best.card.rank) best = p;
  }
  return best.seat;
}

// Would `card` currently beat the cards already played in st.trick?
function cardBeatsTrick(card, trick, trump) {
  if (!trick || !trick.length) return true;
  const leadSuit = trick[0].card.suit;
  const trumps = trick.filter((p) => p.card.suit === trump);
  if (card.suit === trump) {
    const bestTrump = trumps.length ? Math.max(...trumps.map((p) => p.card.rank)) : 0;
    return card.rank > bestTrump;
  }
  if (trumps.length) return false;
  if (card.suit !== leadSuit) return false;
  const bestLead = Math.max(...trick.filter((p) => p.card.suit === leadSuit).map((p) => p.card.rank));
  return card.rank > bestLead;
}

function createHokm3Engine(deps) {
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
    if (match && match.roundTimer) {
      try {
        clearTimeout(match.roundTimer);
      } catch (_) {}
      match.roundTimer = null;
    }
  }

  function pickBotNames(count, excludeNames) {
    const used = new Set((excludeNames || []).map((n) => normalizeKey(n)));
    const pool = HOKM3_BOT_NAME_POOL.filter((n) => !used.has(normalizeKey(n)));
    for (let i = pool.length - 1; i > 0; i--) {
      const j = crypto.randomInt(0, i + 1);
      const tmp = pool[i];
      pool[i] = pool[j];
      pool[j] = tmp;
    }
    const out = [];
    for (let i = 0; i < count; i++) {
      const baseName = pool[i] || `بات حکم ${i + 1}`;
      let name = baseName;
      let suffix = 2;
      while (used.has(normalizeKey(name))) name = `${baseName} ${suffix++}`;
      used.add(normalizeKey(name));
      out.push(name);
    }
    return out;
  }

  function buildSeatsAndFill(host, config, aiRoom) {
    const N = HOKM3_SEATS;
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
          code: "HOKM3_NEEDS_PLAYERS",
          message: "برای شروع حکم سه نفره باید هر سه صندلی با بازیکن واقعی پر شود؛ برای بازی با بات از میز AI استفاده کن.",
        };
      }
    }
    const allReady = humans.length > 0 && humans.every((p) => Boolean(p.ready));
    if (!allReady) {
      return {
        ok: false,
        code: "HOKM3_NOT_READY",
        message: "همهٔ بازیکنان داخل میز باید ابتدا «آماده‌ام» را بزنند.",
      };
    }
    const botSeats = [];
    const botNames = [];
    if (aiRoom) {
      if (!humans.length) {
        return {
          ok: false,
          code: "HOKM3_NEEDS_PLAYERS",
          message: "برای شروع بازی حداقل یک بازیکن باید داخل میز باشد.",
        };
      }
      const freeSeats = [];
      for (let s = 0; s < N; s++) if (!seats[s]) freeSeats.push(s);
      if (freeSeats.length) {
        const names = pickBotNames(freeSeats.length, humans.map((p) => p.name));
        freeSeats.forEach((s, idx) => {
          const botName = names[idx] || `بات حکم ${idx + 1}`;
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

  function createHokm3State(config) {
    const dealer = crypto.randomInt(0, HOKM3_SEATS);
    const hakem = crypto.randomInt(0, HOKM3_SEATS);
    return {
      stage: "trump",
      hands: [[], [], []],
      deck: [],
      removedCard: null,
      dealer,
      hakem,
      trump: null,
      trick: [],
      lead: null,
      lastTrick: null,
      turn: hakem,
      pendingSeat: hakem,
      pendingKind: "trump",
      tricksP: [0, 0, 0],
      totalTricksP: [0, 0, 0],
      handsPoints: [0, 0, 0],
      roundNumber: 1,
      roundWinnerSeat: null,
      roundReason: null,
      roundPoints: 0,
      isKot: false,
      lastRoundSummary: null,
      roundHistory: [],
      consecutiveTimeouts: [0, 0, 0],
      awarded: false,
      finalizing: false,
      cancelled: false,
      results: null,
      xpSummary: null,
      winnerSeat: null,
      reason: null,
      draw: false,
      config: Object.assign({}, config),
    };
  }

  function beginRound(st) {
    const { deck, removed } = makeShuffledDeck();
    st.removedCard = removed;
    st.hands = [[], [], []];
    let idx = 0;
    const start = (st.dealer + 1) % HOKM3_SEATS;
    for (let r = 0; r < HOKM3_INITIAL_DEAL; r++) {
      for (let k = 0; k < HOKM3_SEATS; k++) {
        const seat = (start + k) % HOKM3_SEATS;
        st.hands[seat].push(deck[idx++]);
      }
    }
    st.deck = deck.slice(idx);
    st.trump = null;
    st.trick = [];
    st.lead = null;
    st.lastTrick = null;
    st.tricksP = [0, 0, 0];
    st.roundWinnerSeat = null;
    st.roundReason = null;
    st.roundPoints = 0;
    st.isKot = false;
    st.stage = "trump";
    st.turn = st.hakem;
    st.pendingSeat = st.hakem;
    st.pendingKind = "trump";
  }

  function completeDeal(st) {
    const deck = st.deck || [];
    let idx = 0;
    const start = (st.dealer + 1) % HOKM3_SEATS;
    for (let r = 0; r < HOKM3_EXTRA_BATCHES; r++) {
      for (let k = 0; k < HOKM3_SEATS; k++) {
        const seat = (start + k) % HOKM3_SEATS;
        for (let c = 0; c < HOKM3_EXTRA_PER_BATCH; c++) {
          if (idx < deck.length) st.hands[seat].push(deck[idx++]);
        }
      }
    }
    st.deck = [];
    st.stage = "playing";
    st.trick = [];
    st.lead = null;
    st.turn = (st.hakem + 1) % HOKM3_SEATS;
    st.pendingSeat = st.turn;
    st.pendingKind = "playing";
  }

  function sendMatchStart(room, host, match) {
    const totalBots = match.seats.filter((s) => s.isBot).length;
    const base = {
      type: "MATCH_START",
      roomId: room.id,
      hostCode: host.code,
      game: "hokm3",
      aiMode: totalBots > 0,
      aiRoom: Boolean(match.aiRoom),
      bots: totalBots,
      aiNames: match.seats.filter((s) => s.isBot).map((s) => s.name),
      targetScore: match.config.matchTarget,
      turnSec: match.config.turnSec,
      specials: null,
      hokm3Config: Object.assign({}, match.config),
    };
    for (const p of host.players || []) {
      deps.send(p.ws, Object.assign({}, base, { role: "player", seat: Number(p.seat) }));
    }
    for (const obs of host.observers || []) {
      deps.send(obs.ws, Object.assign({}, base, { role: "observer", seat: -1 }));
    }
  }

  function seatName(match, seat) {
    const s = match.seats && match.seats[seat];
    return s ? s.name : `بازیکن ${faNum(Number(seat) + 1)}`;
  }

  function driveMatch(room, host, match) {
    if (!match || host.match !== match) return;
    const st = match.hokm3;
    if (!st || st.cancelled || match.phase !== "playing") {
      match.turnDeadline = 0;
      sendState(room, host);
      return;
    }
    clearActorTimers(match);
    const sec = Number(match.config.turnSec) || HOKM3_TURN_SEC;
    if (st.stage === "round_wait" || st.stage === "ended") {
      match.turnDeadline = 0;
      sendState(room, host);
      return;
    }
    const actorSeat = st.stage === "trump" ? match.seats[st.hakem] : match.seats[st.turn];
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

  function finalizeAsync(room, host, match, outcome) {
    finalizeMatch(room, host, match, outcome).catch((err) => {
      if (deps.logError) deps.logError(err);
    });
  }

  function chooseTrump(st, seat) {
    const hand = (st.hands && st.hands[seat]) || [];
    const counts = { spade: 0, heart: 0, club: 0, diamond: 0 };
    const strength = { spade: 0, heart: 0, club: 0, diamond: 0 };
    for (const c of hand) {
      counts[c.suit] = (counts[c.suit] || 0) + 1;
      strength[c.suit] = (strength[c.suit] || 0) + c.rank;
    }
    let best = HOKM3_SUITS[0];
    for (const suit of HOKM3_SUITS) {
      if (
        counts[suit] > counts[best] ||
        (counts[suit] === counts[best] && strength[suit] > strength[best])
      ) {
        best = suit;
      }
    }
    return best;
  }

  function pickBotCard(st, seat, difficulty) {
    const allowed = allowedCards(st, seat);
    if (!allowed.length) return null;
    if (difficulty === "easy") {
      return allowed[crypto.randomInt(0, allowed.length)].id;
    }
    const trump = st.trump;
    const byLow = allowed.slice().sort((a, b) => a.rank - b.rank);
    const nonTrump = byLow.filter((c) => c.suit !== trump);
    if (!st.trick || !st.trick.length) {
      const highFirst = allowed.slice().sort((a, b) => b.rank - a.rank);
      const leadNonTrump = highFirst.find((c) => c.suit !== trump);
      if (leadNonTrump) return leadNonTrump.id;
      return (nonTrump[0] || byLow[0]).id;
    }
    const winners = allowed.filter((c) => cardBeatsTrick(c, st.trick, trump));
    if (winners.length) {
      const sorted = winners.slice().sort((a, b) => {
        const at = a.suit === trump ? 1 : 0;
        const bt = b.suit === trump ? 1 : 0;
        if (at !== bt) return at - bt;
        return a.rank - b.rank;
      });
      if (difficulty === "hard" || sorted.length === 1) return sorted[0].id;
      const lowWin = sorted[0];
      if (lowWin.rank <= 9 || winners.length === allowed.length) return lowWin.id;
      return sorted[0].id;
    }
    const lowNonTrump = byLow.find((c) => c.suit !== trump);
    return (lowNonTrump || byLow[0]).id;
  }

  function pickAutoCard(st, seat) {
    const allowed = allowedCards(st, seat);
    if (!allowed.length) return null;
    const trump = st.trump;
    const sorted = allowed.slice().sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      const at = a.suit === trump ? 1 : 0;
      const bt = b.suit === trump ? 1 : 0;
      return at - bt;
    });
    return sorted[0].id;
  }

  function pickRemainingWinner(st, excludeSeat) {
    const rest = [];
    for (let s = 0; s < HOKM3_SEATS; s++) if (s !== excludeSeat) rest.push(s);
    rest.sort((a, b) => {
      if (st.tricksP[b] !== st.tricksP[a]) return st.tricksP[b] - st.tricksP[a];
      if (st.totalTricksP[b] !== st.totalTricksP[a]) return st.totalTricksP[b] - st.totalTricksP[a];
      if (st.handsPoints[b] !== st.handsPoints[a]) return st.handsPoints[b] - st.handsPoints[a];
      return a - b;
    });
    return rest[0];
  }

  function resolveTieWinner(st, tiedSeats) {
    const cfg = st.config || HOKM3_DEFAULT_CONFIG;
    const mode = cfg.tieBreaker || "fewest_total";
    const seats = tiedSeats.slice();
    seats.sort((a, b) => {
      if (mode === "more_total") {
        if (st.totalTricksP[b] !== st.totalTricksP[a]) return st.totalTricksP[b] - st.totalTricksP[a];
      } else if (mode === "lowest_seat") {
        return a - b;
      } else {
        if (st.totalTricksP[a] !== st.totalTricksP[b]) return st.totalTricksP[a] - st.totalTricksP[b];
      }
      return a - b;
    });
    return seats[0];
  }

  function applyTrumpInternal(room, host, match, seat, suit, opts = {}) {
    const st = match.hokm3;
    const seatObj = match.seats[seat];
    if (!seatObj) return { ok: false, code: "HOKM3_NOT_SEATED", message: "شما بازیکن این میز نیستید." };
    if (match.phase !== "playing" || st.cancelled || st.awarded || st.finalizing) {
      return { ok: false, code: "HOKM3_NOT_PLAYING", message: "بازی در جریان نیست." };
    }
    if (st.stage !== "trump") {
      return { ok: false, code: "HOKM3_BAD_STAGE", message: "زمان انتخاب حکم تمام شده است." };
    }
    if (seat !== st.hakem) {
      return { ok: false, code: "HOKM3_NOT_HAKEM", message: "فقط حکم می‌تواند خال حکم را انتخاب کند." };
    }
    const s = String(suit || "").trim().toLowerCase();
    if (!HOKM3_SUITS.includes(s)) {
      return { ok: false, code: "HOKM3_BAD_SUIT", message: "خال حکم نامعتبر است." };
    }
    if (!opts.auto) st.consecutiveTimeouts[seat] = 0;
    st.trump = s;
    completeDeal(st);
    const leaderName = seatName(match, st.turn);
    const prefix = opts.auto ? `زمان انتخاب حکم ${seatObj.name} تمام شد؛ حکم به‌صورت خودکار ${HOKM3_SUIT_FA[s]} انتخاب شد.` : `${seatObj.name} حکم را ${HOKM3_SUIT_FA[s]} انتخاب کرد.`;
    match.statusText = `${prefix} ${leaderName} شروع می‌کند.`;
    driveMatch(room, host, match);
    return { ok: true, trump: s };
  }

  function finishRound(room, host, match, outcome = {}) {
    const st = match.hokm3;
    const winnerSeat = Number(outcome.winnerSeat);
    const reason = String(outcome.reason || "seven");
    clearActorTimers(match);
    st.stage = "round_wait";
    st.pendingKind = "round_wait";
    st.pendingSeat = -1;
    st.turn = -1;
    match.turnDeadline = 0;
    st.roundWinnerSeat = winnerSeat;
    st.roundReason = reason;
    const opponents = [0, 1, 2].filter((s) => s !== winnerSeat);
    const isKot = winnerSeat === st.hakem && opponents.every((s) => (Number(st.tricksP[s]) || 0) === 0);
    st.isKot = isKot;
    const points = isKot ? 2 : 1;
    st.roundPoints = points;
    st.handsPoints[winnerSeat] = (Number(st.handsPoints[winnerSeat]) || 0) + points;
    const winnerName = seatName(match, winnerSeat);
    const summary = {
      round: st.roundNumber,
      winnerSeat,
      winnerName,
      winnerId: normalizeKey(winnerName),
      points,
      kot: isKot,
      reason,
      tricks: st.tricksP.slice(),
      handsPoints: st.handsPoints.slice(),
    };
    st.lastRoundSummary = summary;
    st.roundHistory.push({
      round: st.roundNumber,
      winnerSeat,
      winnerName,
      winnerId: summary.winnerId,
      points,
      kot: isKot,
      reason,
      tricks: st.tricksP.slice(),
    });
    const reasonFa =
      reason === "six_six_five"
        ? "با قانون ۶-۶-۵ برنده شد"
        : reason === "tie_break"
        ? "با قانون تساوی برنده شد"
        : "دست را برد";
    match.statusText = isKot
      ? `${winnerName} ${reasonFa} — کوت! ${faNum(points)} امتیاز دست گرفت (دست‌ها: ${faNum(st.handsPoints[0])}، ${faNum(st.handsPoints[1])}، ${faNum(st.handsPoints[2])}).`
      : `${winnerName} ${reasonFa} (+${faNum(points)} امتیاز) — دست‌ها: ${faNum(st.handsPoints[0])}، ${faNum(st.handsPoints[1])}، ${faNum(st.handsPoints[2])}.`;
    const cfg = st.config || match.config || HOKM3_DEFAULT_CONFIG;
    if ((Number(st.handsPoints[winnerSeat]) || 0) >= Number(cfg.matchTarget)) {
      finalizeAsync(room, host, match, { winnerSeat, reason });
      return;
    }
    sendState(room, host);
    match.roundTimer = setTimeout(() => {
      match.roundTimer = null;
      try {
        if (!match || host.match !== match || match.phase !== "playing") return;
        if (!st || st.cancelled || st.awarded || st.finalizing) return;
        st.dealer = (st.dealer + 1) % HOKM3_SEATS;
        st.hakem = st.roundWinnerSeat;
        st.roundNumber = (Number(st.roundNumber) || 1) + 1;
        beginRound(st);
        match.statusText = `دست ${faNum(st.roundNumber)}: ${seatName(match, st.hakem)} حکم جدید است و باید خال حکم را انتخاب کند.`;
        driveMatch(room, host, match);
      } catch (err) {
        if (deps.logError) deps.logError(err);
      }
    }, HOKM3_ROUND_PAUSE_MS);
  }

  function applyPlayInternal(room, host, match, seat, cardId, opts = {}) {
    const st = match.hokm3;
    const seatObj = match.seats[seat];
    if (!seatObj) return { ok: false, code: "HOKM3_NOT_SEATED", message: "شما بازیکن این میز نیستید." };
    if (match.phase !== "playing" || st.cancelled || st.awarded || st.finalizing) {
      return { ok: false, code: "HOKM3_NOT_PLAYING", message: "بازی در جریان نیست." };
    }
    if (st.stage !== "playing") {
      return { ok: false, code: "HOKM3_BAD_STAGE", message: "الان زمان بازی کارت نیست." };
    }
    if (st.turn !== seat) return { ok: false, code: "HOKM3_NOT_YOUR_TURN", message: "نوبت شما نیست." };
    const hand = st.hands[seat] || [];
    const id = String(cardId || "");
    const card = hand.find((c) => c.id === id);
    if (!card) return { ok: false, code: "HOKM3_BAD_CARD", message: "این کارت در دست شما نیست." };
    const allowed = allowedCards(st, seat);
    if (!allowed.some((c) => c.id === id)) {
      return { ok: false, code: "HOKM3_MUST_FOLLOW", message: "باید از خال مشترک بازی کنی." };
    }
    if (!opts.auto) st.consecutiveTimeouts[seat] = 0;
    st.hands[seat] = hand.filter((c) => c.id !== id);
    if (!st.trick.length) st.lead = card.suit;
    st.trick.push({ seat, card });
    if (st.trick.length < HOKM3_SEATS) {
      st.turn = (seat + 1) % HOKM3_SEATS;
      st.pendingSeat = st.turn;
      match.statusText = `${seatObj.name} کارت ${cardLabel(card)} را بازی کرد. نوبت ${seatName(match, st.turn)} است.`;
      driveMatch(room, host, match);
      return { ok: true, played: id, trickDone: false };
    }
    const winner = trickWinner(st.trick, st.trump);
    const leadSuit = st.lead;
    st.tricksP[winner] = (Number(st.tricksP[winner]) || 0) + 1;
    st.totalTricksP[winner] = (Number(st.totalTricksP[winner]) || 0) + 1;
    st.lastTrick = {
      winnerSeat: winner,
      lead: leadSuit,
      cards: st.trick.map((p) => ({ seat: p.seat, player: p.seat, card: cardPublic(p.card) })),
    };
    st.trick = [];
    st.lead = null;
    const sumTricks =
      (Number(st.tricksP[0]) || 0) + (Number(st.tricksP[1]) || 0) + (Number(st.tricksP[2]) || 0);
    // The 17th (last) trick must be resolved with the end-of-round rules first:
    // 6-6-5 and two-way ties are only decidable once all 17 tricks are played.
    if (sumTricks >= HOKM3_TOTAL_TRICKS) {
      const counts = [0, 1, 2].map((s) => ({ s, t: Number(st.tricksP[s]) || 0 }));
      const maxT = Math.max(...counts.map((c) => c.t));
      const maxSeats = counts.filter((c) => c.t === maxT).map((c) => c.s);
      let roundWinner;
      let roundReason;
      const sortedCounts = counts
        .map((c) => c.t)
        .slice()
        .sort((a, b) => b - a);
      if (sortedCounts[0] === 6 && sortedCounts[1] === 6 && sortedCounts[2] === 5) {
        roundWinner = counts.find((c) => c.t === 5).s;
        roundReason = "six_six_five";
      } else if (maxSeats.length > 1) {
        roundWinner = resolveTieWinner(st, maxSeats);
        roundReason = "tie_break";
      } else {
        roundWinner = maxSeats[0];
        roundReason = maxT >= HOKM3_WIN_TRICKS ? "seven" : "seven_tricks";
      }
      finishRound(room, host, match, { winnerSeat: roundWinner, reason: roundReason });
      return { ok: true, played: id, trickDone: true, trickWinner: winner, roundWinner };
    }
    if ((Number(st.tricksP[winner]) || 0) >= HOKM3_WIN_TRICKS) {
      finishRound(room, host, match, { winnerSeat: winner, reason: "seven" });
      return { ok: true, played: id, trickDone: true, trickWinner: winner };
    }
    st.turn = winner;
    st.pendingSeat = winner;
    st.pendingKind = "playing";
    match.statusText = `${seatName(match, winner)} دست را برد (${faNum(st.tricksP[winner])} از ۷) و دست بعدی را شروع می‌کند.`;
    driveMatch(room, host, match);
    return { ok: true, played: id, trickDone: true, trickWinner: winner };
  }

  function runBotStep(room, host, match) {
    if (!match || host.match !== match || match.phase !== "playing") return;
    const st = match.hokm3;
    if (!st || st.cancelled || st.awarded || st.finalizing) return;
    const difficulty = (match.config && match.config.botDifficulty) || "medium";
    if (st.stage === "trump") {
      const hakemSeat = match.seats[st.hakem];
      if (!hakemSeat || !hakemSeat.isBot) {
        driveMatch(room, host, match);
        return;
      }
      const suit = chooseTrump(st, st.hakem);
      applyTrumpInternal(room, host, match, st.hakem, suit, { auto: true });
      return;
    }
    if (st.stage !== "playing") {
      driveMatch(room, host, match);
      return;
    }
    const botSeat = match.seats[st.turn];
    if (!botSeat || !botSeat.isBot) {
      driveMatch(room, host, match);
      return;
    }
    const cardId = pickBotCard(st, st.turn, difficulty);
    if (!cardId) {
      driveMatch(room, host, match);
      return;
    }
    applyPlayInternal(room, host, match, st.turn, cardId, { auto: true });
  }

  function handleHumanTimeout(room, host, match) {
    if (!match || host.match !== match || match.phase !== "playing") return;
    const st = match.hokm3;
    if (!st || st.cancelled || st.awarded || st.finalizing) return;
    if (st.stage !== "trump" && st.stage !== "playing") {
      driveMatch(room, host, match);
      return;
    }
    const seat = st.stage === "trump" ? st.hakem : st.turn;
    const seatObj = match.seats[seat];
    if (!seatObj || seatObj.isBot || seatObj.left) {
      driveMatch(room, host, match);
      return;
    }
    const cfg = st.config || match.config || HOKM3_DEFAULT_CONFIG;
    if (cfg.timeout === "forfeit") {
      match.statusText = `زمان نوبت ${seatObj.name} تمام شد و بازی را باخت.`;
      forfeitInternal(room, host, match, seat, "timeout");
      return;
    }
    st.consecutiveTimeouts[seat] = (Number(st.consecutiveTimeouts[seat]) || 0) + 1;
    if (st.consecutiveTimeouts[seat] >= HOKM3_MAX_CONSECUTIVE_TIMEOUTS) {
      match.statusText = `${seatObj.name} ${faNum(HOKM3_MAX_CONSECUTIVE_TIMEOUTS)} بار پشت‌سرهم نوبتش را از دست داد و بازی را باخت.`;
      forfeitInternal(room, host, match, seat, "timeout");
      return;
    }
    const note = `(${faNum(st.consecutiveTimeouts[seat])}/${faNum(HOKM3_MAX_CONSECUTIVE_TIMEOUTS)})`;
    if (st.stage === "trump") {
      const suit = chooseTrump(st, seat);
      const res = applyTrumpInternal(room, host, match, seat, suit, { auto: true });
      if (res.ok) {
        match.statusText = `زمان انتخاب حکم ${seatObj.name} تمام شد؛ حکم به‌صورت خودکار ${HOKM3_SUIT_FA[suit]} انتخاب شد ${note}. ${seatName(
          match,
          st.turn
        )} شروع می‌کند.`;
        sendState(room, host);
      }
      return;
    }
    const cardId = pickAutoCard(st, seat);
    if (!cardId) {
      driveMatch(room, host, match);
      return;
    }
    match.statusText = `زمان نوبت ${seatObj.name} تمام شد؛ کارت به‌صورت خودکار بازی شد ${note}.`;
    applyPlayInternal(room, host, match, seat, cardId, { auto: true });
  }

  function forfeitInternal(room, host, match, seat, reason) {
    const st = match.hokm3;
    const seatObj = match.seats[seat];
    // Only a disconnected leaver loses the socket; resign/timeout players stay wired
    // so the final result (and the new-match button) still reaches them.
    const dropped = reason === "left";
    if (seatObj) {
      seatObj.left = true;
      if (dropped) seatObj.ws = null;
    }
    if (dropped && seatObj && Array.isArray(host.players)) {
      const key = normalizeKey(seatObj.name);
      host.players = host.players.filter(
        (p) => !(p && Number(p.seat) === seat && normalizeKey(p.name) === key)
      );
    }
    const winnerSeat = pickRemainingWinner(st, seat);
    finalizeAsync(room, host, match, { winnerSeat, reason, forfeitedSeat: seat });
  }

  function startHostMatch(room, host, msg = {}, opts = {}) {
    if (!room || !host || host.game !== "hokm3") {
      return { ok: false, code: "HOKM3_HOST_NOT_FOUND", message: "میز حکم سه نفره پیدا نشد." };
    }
    deps.cancelHostCleanup(room, host.code);
    const aiRoom = Boolean(opts.aiRoom);
    const forceNew = Boolean(opts.forceNew || msg.forceNew);
    const config = normalizeHokm3Config(
      Object.assign({}, host.hokm3Config || {}, msg || {}),
      host.hokm3Config || {}
    );
    host.hokm3Config = config;
    if (!Array.isArray(host.players)) host.players = [];

    if (host.match && host.match.phase !== "ended") {
      if (!forceNew) {
        sendState(room, host);
        return { ok: true, match: host.match, reused: true };
      }
      if (host.match.hokm3) {
        host.match.hokm3.cancelled = true;
        clearTimers(host.match);
      }
    }

    const built = buildSeatsAndFill(host, config, aiRoom);
    if (!built.ok) return built;

    host.maxPlayers = HOKM3_SEATS;
    host.botSeats = built.botSeats.slice();
    host.botCount = built.botSeats.length;
    host.botNames = built.botNames.slice();
    host.isAiHost = aiRoom;
    host.humanSlots = Math.max(1, HOKM3_SEATS - built.botSeats.length);

    const now = Date.now();
    const st = createHokm3State(config);
    beginRound(st);
    const match = {
      game: "hokm3",
      phase: "playing",
      createdAt: now,
      targetScore: config.matchTarget,
      turnSec: config.turnSec,
      turnDeadline: 0,
      specials: null,
      seats: built.seats,
      aiRoom,
      config: Object.assign({}, config),
      hokm3: st,
      cancelVotes: new Set(),
      xpSummary: null,
      penaltyAppliedOnce: false,
      botTimer: null,
      turnTimer: null,
      roundTimer: null,
      lastBroadcastBytes: 0,
      statusText: `قرعه‌کشی انجام شد؛ ${built.seats[st.hakem].name} حکم است و باید خال حکم را انتخاب کند.`,
    };
    host.match = match;

    sendMatchStart(room, host, match);
    driveMatch(room, host, match);
    deps.broadcastRoomState(room);
    return { ok: true, match };
  }

  function applyHumanAction(room, host, seatIndex, action) {
    const match = host && host.match;
    if (!match || match.game !== "hokm3" || match.phase !== "playing") {
      return { ok: false, code: "HOKM3_NOT_PLAYING", message: "بازی در جریان نیست." };
    }
    const st = match.hokm3;
    if (!st || st.cancelled || st.awarded || st.finalizing) {
      return { ok: false, code: "HOKM3_NOT_PLAYING", message: "بازی در جریان نیست." };
    }
    const seat = Number(seatIndex);
    if (!Number.isInteger(seat) || seat < 0 || seat >= HOKM3_SEATS) {
      return { ok: false, code: "HOKM3_NOT_SEATED", message: "شما بازیکن این میز نیستید." };
    }
    const seatObj = match.seats[seat];
    if (!seatObj || seatObj.isBot || seatObj.left) {
      return { ok: false, code: "HOKM3_NOT_SEATED", message: "شما بازیکن این میز نیستید." };
    }
    const type = String((action && action.type) || "");
    if (type === "pick_trump" || type === "trump") {
      return applyTrumpInternal(room, host, match, seat, action.suit, { auto: false });
    }
    if (type === "play_card" || type === "play") {
      return applyPlayInternal(room, host, match, seat, action.cardId || action.card, { auto: false });
    }
    if (type === "resign") {
      match.statusText = `${seatObj.name} بازی را واگذار کرد.`;
      forfeitInternal(room, host, match, seat, "resign");
      return { ok: true, resigned: true };
    }
    return { ok: false, code: "HOKM3_UNKNOWN_ACTION", message: "درخواست نامعتبر است." };
  }

  async function finalizeMatch(room, host, match, outcome = {}) {
    if (!match || match.game !== "hokm3" || !match.hokm3) return;
    const st = match.hokm3;
    if (st.finalizing || st.awarded) return;
    if (st.cancelled) return;
    st.finalizing = true;
    clearTimers(match);

    const reason = String(outcome.reason || "match");
    const isDraw = outcome.winnerSeat === null || outcome.winnerSeat === undefined;
    const winnerSeat = isDraw ? null : Number(outcome.winnerSeat);
    const forfeitedSeat =
      outcome.forfeitedSeat === null || outcome.forfeitedSeat === undefined ? -1 : Number(outcome.forfeitedSeat);
    const aiRoom = Boolean(match.aiRoom);
    const humanKeys = new Set(
      match.seats
        .filter((s) => s && !s.isBot)
        .map((s) => normalizeKey(s.name))
        .filter(Boolean)
    );
    const rewardsApplied = !aiRoom && humanKeys.size >= 2;
    const cfg = st.config || match.config || HOKM3_DEFAULT_CONFIG;

    const others = [0, 1, 2].filter((s) => s !== winnerSeat);
    others.sort((a, b) => {
      const sa = match.seats[a];
      const sb = match.seats[b];
      const la = sa && (sa.left || a === forfeitedSeat) ? 1 : 0;
      const lb = sb && (sb.left || b === forfeitedSeat) ? 1 : 0;
      if (la !== lb) return la - lb;
      if ((st.tricksP[b] || 0) !== (st.tricksP[a] || 0)) return (st.tricksP[b] || 0) - (st.tricksP[a] || 0);
      if ((st.totalTricksP[b] || 0) !== (st.totalTricksP[a] || 0))
        return (st.totalTricksP[b] || 0) - (st.totalTricksP[a] || 0);
      if ((st.handsPoints[b] || 0) !== (st.handsPoints[a] || 0))
        return (st.handsPoints[b] || 0) - (st.handsPoints[a] || 0);
      return a - b;
    });
    const placementOrder = isDraw ? [0, 1, 2] : [winnerSeat].concat(others);
    const placementOf = (seat) => placementOrder.indexOf(seat) + 1;

    const perSeat = match.seats.map((s) => {
      const isBot = Boolean(s.isBot);
      const place = placementOf(s.seat);
      const isWinner = !isDraw && s.seat === winnerSeat;
      let ladderDelta = 0;
      let xpDelta = 0;
      if (rewardsApplied && !isBot) {
        if (isDraw) {
          ladderDelta = HOKM3_LADDER_SECOND;
          xpDelta = HOKM3_XP_SECOND;
        } else if (place === 1) {
          ladderDelta = HOKM3_LADDER_WIN;
          xpDelta = HOKM3_XP_WIN;
        } else if (place === 2) {
          ladderDelta = HOKM3_LADDER_SECOND;
          xpDelta = HOKM3_XP_SECOND;
        } else {
          ladderDelta = HOKM3_LADDER_LOSS;
          xpDelta = HOKM3_XP_LOSS;
        }
      }
      return {
        seat: s.seat,
        name: s.name,
        symbol: s.seat === 0 ? "X" : s.seat === 1 ? "O" : "Z",
        isBot,
        isAdmin: Boolean(s.isAdmin),
        left: Boolean(s.left) || s.seat === forfeitedSeat,
        placement: place,
        won: isWinner,
        draw: isDraw,
        second: !isDraw && !isWinner && place === 2,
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
        tricks: Number(st.tricksP[s.seat]) || 0,
        totalTricks: Number(st.totalTricksP[s.seat]) || 0,
        handsPoints: Number(st.handsPoints[s.seat]) || 0,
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
              if (!ladders.hokm3 || typeof ladders.hokm3 !== "object") {
                ladders.hokm3 = { points: 1000, wins: 0, losses: 0, draws: 0, season: 1, ai: { wins: 0, losses: 0, draws: 0 } };
              }
              const hl = ladders.hokm3;
              if (!hl.ai || typeof hl.ai !== "object") hl.ai = { wins: 0, losses: 0, draws: 0 };
              if (rewardsApplied) {
                hl.points = (Number(hl.points) || 1000) + row.ladderDelta;
                if (row.draw || row.second) hl.draws = (Number(hl.draws) || 0) + 1;
                else if (row.won) hl.wins = (Number(hl.wins) || 0) + 1;
                else hl.losses = (Number(hl.losses) || 0) + 1;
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
              row.ladderPoints = hl.points;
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
            if (!ladders.hokm3 || typeof ladders.hokm3 !== "object") {
              ladders.hokm3 = { points: 1000, wins: 0, losses: 0, draws: 0, season: 1, ai: { wins: 0, losses: 0, draws: 0 } };
            }
            if (!ladders.hokm3.ai || typeof ladders.hokm3.ai !== "object") {
              ladders.hokm3.ai = { wins: 0, losses: 0, draws: 0 };
            }
            const ai = ladders.hokm3.ai;
            if (row.draw || row.second) ai.draws = (Number(ai.draws) || 0) + 1;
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
    st.stage = "ended";
    st.pendingKind = "";
    st.pendingSeat = -1;
    st.draw = isDraw;
    st.removedCard = null;
    match.phase = "ended";
    match.turnDeadline = 0;
    resetHostBots(host, match);

    const winnerRow = winnerSeat === null ? null : perSeat.find((r) => r.seat === winnerSeat);
    const winnerName = winnerRow ? winnerRow.name : "";
    const winnerId = winnerRow ? winnerRow.uid || normalizeKey(winnerName) : null;
    const lastRound = st.lastRoundSummary || null;
    const winnerPoints = Number(st.handsPoints[winnerSeat]) || 0;
    const hadKot = Boolean(lastRound && lastRound.kot) || st.roundHistory.some((r) => r && r.kot);
    let message;
    if (isDraw) {
      message = aiRoom
        ? "مساوی شد! بازی دوستانه با هوش مصنوعی بود و لدر و تجربه تغییری نکرد."
        : "مساوی شد!";
    } else if (aiRoom) {
      message = `${winnerName} برنده شد؛ بازی دوستانه با هوش مصنوعی بود و لدر و تجربه تغییری نکرد.`;
    } else if (reason === "resign") {
      message = `${winnerName} برنده شد (حریف بازی را واگذار کرد).`;
    } else if (reason === "left") {
      message = `${winnerName} برنده شد (حریف بازی را ترک کرد).`;
    } else if (reason === "timeout") {
      message = `${winnerName} برنده شد (زمان نوبت حریف تمام شد).`;
    } else if (reason === "kot") {
      message = `${winnerName} برنده شد (با کوت و ${faNum(winnerPoints)} امتیاز دست).`;
    } else {
      message = `${winnerName} برنده شد (${faNum(winnerPoints)} امتیاز دست).`;
    }
    const xpSummary = {
      isKot: hadKot,
      ladderApplied: rewardsApplied,
      winnerTeam: null,
      players: perSeat.map((r) => ({
        name: r.name,
        uid: r.uid || "-",
        isBot: r.isBot,
        seat: r.seat,
        level: r.level || 1,
        won: r.won,
        deltaXp: r.xpAwarded,
        ladderDelta: r.ladderDelta,
        ladderPoints: r.ladderPoints == null ? 1000 : r.ladderPoints,
        xp: r.xp || 0,
        nextLevelXp: r.nextLevelXp || 0,
        xpPct: r.xpPct || 0,
        onlinePoints: null,
        matchEarnedScore: null,
        totalTricks: r.totalTricks,
      })),
    };
    st.xpSummary = xpSummary;
    match.xpSummary = xpSummary;
    st.results = {
      finishedAt: Date.now(),
      winnerSeat,
      winnerName,
      winnerId,
      draw: isDraw,
      reason,
      forfeitedSeat: forfeitedSeat >= 0 ? forfeitedSeat : null,
      matchTarget: Number(cfg.matchTarget) || HOKM3_DEFAULT_CONFIG.matchTarget,
      handsPoints: st.handsPoints.slice(),
      totalTricksP: st.totalTricksP.slice(),
      roundNumber: st.roundNumber,
      roundHistory: st.roundHistory.slice(),
      lastRound: lastRound ? Object.assign({}, lastRound) : null,
      lastRoundKot: Boolean(lastRound && lastRound.kot),
      anyKot: hadKot,
      turnSec: cfg.turnSec,
      timeout: cfg.timeout,
      botDifficulty: cfg.botDifficulty,
      ladderApplied: rewardsApplied,
      ladderWin: rewardsApplied ? HOKM3_LADDER_WIN : 0,
      ladderSecond: rewardsApplied ? HOKM3_LADDER_SECOND : 0,
      ladderLoss: rewardsApplied ? HOKM3_LADDER_LOSS : 0,
      xpApplied: rewardsApplied,
      xpWin: rewardsApplied ? HOKM3_XP_WIN : 0,
      xpSecond: rewardsApplied ? HOKM3_XP_SECOND : 0,
      xpLoss: rewardsApplied ? HOKM3_XP_LOSS : 0,
      rankings: placementOrder.map((s) => perSeat.find((r) => r.seat === s)).filter(Boolean),
      message,
    };
    match.statusText = "پایان بازی";
    sendState(room, host);
    deps.broadcastRoomState(room);
  }

  function forfeitSeat(room, host, name) {
    const match = host && host.match;
    if (!match || match.game !== "hokm3" || match.phase === "ended") return false;
    const st = match.hokm3;
    if (!st || st.cancelled || st.awarded || st.finalizing) return false;
    const key = normalizeKey(name);
    const seat = match.seats.find((s) => s && !s.isBot && normalizeKey(s.name) === key);
    if (!seat || seat.left) return false;
    forfeitInternal(room, host, match, seat.seat, "left");
    return true;
  }

  function cancelMatch(match) {
    if (!match || match.game !== "hokm3" || !match.hokm3) return;
    match.hokm3.cancelled = true;
    clearTimers(match);
  }

  function resetHostBots(host) {
    if (!host) return;
    host.botSeats = [];
    host.botCount = 0;
    host.botNames = [];
    host.humanSlots = Math.max(1, Number(host.maxPlayers) || HOKM3_SEATS);
  }

  function resetHostAfterCancel(host, match) {
    if (match) match.phase = "ended";
    resetHostBots(host, match);
  }

  function refreshSeats(host) {
    const match = host && host.match;
    if (!match || match.game !== "hokm3") return;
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
    if (!host || host.game !== "hokm3") return;
    const cfg = normalizeHokm3Config(config, host.hokm3Config || {});
    host.hokm3Config = cfg;
    host.maxPlayers = HOKM3_SEATS;
    host.botSeats = [];
    host.botCount = 0;
    host.botNames = [];
    host.humanSlots = HOKM3_SEATS;
    return cfg;
  }

  function buildSeatsPublic(match, st) {
    return match.seats.map((s) => ({
      seat: s.seat,
      name: s.name,
      symbol: s.seat === 0 ? "X" : s.seat === 1 ? "O" : "Z",
      isBot: Boolean(s.isBot),
      isAdmin: Boolean(s.isAdmin),
      connected: s.isBot ? true : isOpenWs(s.ws),
      left: Boolean(s.left),
      handCount: st && st.hands && st.hands[s.seat] ? st.hands[s.seat].length : 0,
    }));
  }

  function publicPayload(room, host, seatIndex, role = "player") {
    const match = host.match;
    const st = match.hokm3;
    const config = st.config || match.config || HOKM3_DEFAULT_CONFIG;
    const isObserver = role === "observer" || Number(seatIndex) < 0;
    const mySeat = isObserver ? -1 : Number(seatIndex);
    const ended = match.phase === "ended";
    const stage = ended ? "ended" : st.stage;
    const myHand = mySeat >= 0 && st.hands && st.hands[mySeat] ? sortHand(st.hands[mySeat]) : [];
    const canPlayNow =
      !ended && stage === "playing" && st.pendingKind === "playing" && mySeat >= 0 && st.turn === mySeat;
    const playableIds = canPlayNow ? allowedCards(st, mySeat).map((c) => c.id) : [];
    const activeTurnSeat = ended ? -1 : st.stage === "trump" ? st.hakem : st.stage === "playing" ? st.turn : -1;
    const lastTrick = st.lastTrick
      ? {
          winnerSeat: st.lastTrick.winnerSeat,
          lead: st.lastTrick.lead || null,
          cards: (st.lastTrick.cards || []).map((p) => ({
            seat: p.seat,
            player: p.seat,
            card: cardPublic(p.card),
          })),
        }
      : null;
    const state = {
      game: "hokm3",
      phase: stage,
      stage,
      aiRoom: Boolean(match.aiRoom),
      config: Object.assign({}, config),
      matchTarget: Number(config.matchTarget) || HOKM3_DEFAULT_CONFIG.matchTarget,
      targetScore: Number(config.matchTarget) || HOKM3_DEFAULT_CONFIG.matchTarget,
      turnSec: Number(config.turnSec) || HOKM3_TURN_SEC,
      timeout: config.timeout,
      botDifficulty: config.botDifficulty,
      tieBreaker: config.tieBreaker,
      seats: buildSeatsPublic(match, st),
      mySeat,
      myHand: myHand.map(cardPublic),
      playableIds,
      hakem: st.hakem,
      dealer: st.dealer,
      trump: st.trump || null,
      trick: st.trick.map((p) => ({ seat: p.seat, player: p.seat, card: cardPublic(p.card) })),
      lead: st.lead || null,
      lastTrick,
      turn: activeTurnSeat,
      turnSeat: activeTurnSeat,
      pendingSeat: st.pendingSeat,
      pendingKind: st.pendingKind || "",
      tricksP: st.tricksP.slice(),
      totalTricksP: st.totalTricksP.slice(),
      handsPoints: st.handsPoints.slice(),
      rounds: st.handsPoints.slice(),
      roundNumber: st.roundNumber,
      roundWinnerSeat: st.roundWinnerSeat,
      roundReason: st.roundReason || null,
      roundPoints: Number(st.roundPoints) || 0,
      isKot: Boolean(st.isKot),
      lastRound: st.lastRoundSummary ? Object.assign({}, st.lastRoundSummary) : null,
      roundHistory: st.roundHistory.slice(),
      consecutiveTimeouts: st.consecutiveTimeouts.slice(),
      maxConsecutiveTimeouts: HOKM3_MAX_CONSECUTIVE_TIMEOUTS,
      turnDeadline: match.turnDeadline || 0,
      timeSec: Number(config.turnSec) || HOKM3_TURN_SEC,
      winnerSeat: ended ? st.winnerSeat : null,
      draw: ended ? Boolean(st.draw) : false,
      reason: ended ? st.reason || null : null,
      finalResults: ended ? st.results : null,
      xpSummary: ended ? st.xpSummary || null : null,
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
    const config = normalizeHokm3Config(host.hokm3Config || {}, {});
    const isObserver = role === "observer" || Number(seatIndex) < 0;
    const mySeat = isObserver ? -1 : Number(seatIndex);
    const seats = [];
    const players = Array.isArray(host.players) ? host.players : [];
    for (let s = 0; s < HOKM3_SEATS; s++) {
      const p = players.find((pl) => Number(pl.seat) === s);
      seats.push({
        seat: s,
        name: p ? p.name : `صندلی ${faNum(s + 1)}`,
        symbol: s === 0 ? "X" : s === 1 ? "O" : "Z",
        isBot: false,
        isAdmin: p ? Boolean(deps.isAdminUser(p.name)) : false,
        connected: p ? isOpenWs(p.ws) : false,
        left: false,
        empty: !p,
        handCount: 0,
      });
    }
    return {
      type: "MATCH_STATE",
      roomId: room.id,
      hostCode: host.code,
      role: isObserver ? "observer" : "player",
      mySeat,
      state: {
        game: "hokm3",
        phase: "lobby",
        stage: "lobby",
        aiRoom: Boolean(deps.isRoomAiMode(room)),
        config,
        matchTarget: config.matchTarget,
        targetScore: config.matchTarget,
        turnSec: config.turnSec,
        timeout: config.timeout,
        botDifficulty: config.botDifficulty,
        tieBreaker: config.tieBreaker,
        seats,
        mySeat,
        myHand: [],
        playableIds: [],
        hakem: -1,
        dealer: -1,
        trump: null,
        trick: [],
        lead: null,
        lastTrick: null,
        turn: -1,
        turnSeat: -1,
        pendingSeat: -1,
        pendingKind: "",
        tricksP: [0, 0, 0],
        totalTricksP: [0, 0, 0],
        handsPoints: [0, 0, 0],
        rounds: [0, 0, 0],
        roundNumber: 0,
        roundWinnerSeat: null,
        roundReason: null,
        roundPoints: 0,
        isKot: false,
        lastRound: null,
        roundHistory: [],
        consecutiveTimeouts: [0, 0, 0],
        maxConsecutiveTimeouts: HOKM3_MAX_CONSECUTIVE_TIMEOUTS,
        turnDeadline: 0,
        timeSec: config.turnSec,
        winnerSeat: null,
        draw: false,
        reason: null,
        finalResults: null,
        xpSummary: null,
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
    normalizeHokm3Config,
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
  createHokm3Engine,
  normalizeHokm3Config,
  HOKM3_SUITS,
  HOKM3_HAND_SIZE,
  HOKM3_WIN_TRICKS,
  HOKM3_TOTAL_TRICKS,
  HOKM3_TURN_SEC,
  HOKM3_TURN_SEC_MIN,
  HOKM3_TURN_SEC_MAX,
  HOKM3_TURN_OPTIONS,
  HOKM3_TIMEOUT_MODES,
  HOKM3_MATCH_TARGET_CHOICES,
  HOKM3_BOT_DIFFICULTIES,
  HOKM3_DEFAULT_CONFIG,
  HOKM3_MAX_CONSECUTIVE_TIMEOUTS,
  HOKM3_LADDER_WIN,
  HOKM3_LADDER_SECOND,
  HOKM3_LADDER_LOSS,
  HOKM3_XP_WIN,
  HOKM3_XP_SECOND,
  HOKM3_XP_LOSS,
  HOKM3_BOT_NAME_POOL,
};
