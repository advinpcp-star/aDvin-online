// Advin Quiz server-authoritative engine (third gameMode: "quiz").
// Designed as an isolated module: server.js only calls into it for quiz hosts,
// so the Hokm 4P / 2P engines stay untouched.

const quizQuestions = require("./quiz_questions.js");

const QUIZ_TIME_SEC = 20;
const QUIZ_BASE_POINTS = 100;
const QUIZ_SPEED_BONUS_MAX = 50;
const QUIZ_START_DELAY_MS = 3000;
const QUIZ_REVEAL_DELAY_MS = 4500;
const QUIZ_LADDER_WIN = 10;
const QUIZ_LADDER_LOSS = -5;
// PvP-only XP (same base as Hokm: winner 100, loser 25). AI rooms award 0 XP.
const QUIZ_XP_WIN = 100;
const QUIZ_XP_LOSS = 25;
const QUIZ_PLAYER_COUNTS = [2, 4, 6, 8];
const QUIZ_QUESTION_COUNTS = [5, 10, 15];
const QUIZ_BOT_DIFFICULTIES = ["easy", "medium", "hard"];

const QUIZ_BOT_PROFILES = {
  easy: { accuracy: 0.35, minMs: 6500, maxMs: 15000 },
  medium: { accuracy: 0.6, minMs: 4500, maxMs: 10500 },
  hard: { accuracy: 0.85, minMs: 2500, maxMs: 6500 },
};

const QUIZ_BOT_NAME_POOL = [
  "بات آوا",
  "بات دارا",
  "بات سام",
  "بات رها",
  "بات نیما",
  "بات آرش",
  "بات کیان",
  "بات مهر",
  "بات تارا",
  "بات یاس",
  "بات پویا",
  "بات هانا",
];

function normalizeQuizConfig(raw, base) {
  const r = raw && typeof raw === "object" ? raw : {};
  const b = base && typeof base === "object" ? base : {};
  const rawPlayers = Number(r.playerCount ?? r.maxPlayers ?? b.playerCount ?? b.maxPlayers);
  const playerCount = QUIZ_PLAYER_COUNTS.includes(rawPlayers) ? rawPlayers : 4;
  const category = quizQuestions.normalizeQuizCategory(r.category ?? b.category ?? "all");
  const rawCount = Number(r.questionCount ?? b.questionCount);
  const questionCount = QUIZ_QUESTION_COUNTS.includes(rawCount) ? rawCount : 10;
  const rawDiff = String(r.botDifficulty ?? b.botDifficulty ?? "medium").trim().toLowerCase();
  const botDifficulty = QUIZ_BOT_DIFFICULTIES.includes(rawDiff) ? rawDiff : "medium";
  return {
    playerCount,
    category,
    questionCount,
    timeSec: QUIZ_TIME_SEC,
    botDifficulty,
  };
}

function shuffle(list) {
  const arr = list.slice();
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function createQuizEngine(deps) {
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
    if (!match || !match.quiz) return;
    const timers = match.quiz.timers || [];
    for (const id of timers) {
      try {
        clearTimeout(id);
      } catch (_) {}
    }
    match.quiz.timers = [];
    if (match.botTimer) {
      try {
        clearTimeout(match.botTimer);
      } catch (_) {}
      match.botTimer = null;
    }
  }

  function addTimer(match, fn, delayMs) {
    if (!match.quiz) return null;
    const id = setTimeout(() => {
      try {
        fn();
      } catch (err) {
        if (deps.logError) deps.logError(err);
      }
    }, Math.max(0, Number(delayMs) || 0));
    match.quiz.timers.push(id);
    return id;
  }

  function pickBotNames(count, excludeNames) {
    const used = new Set((excludeNames || []).map((n) => normalizeKey(n)));
    const pool = shuffle(QUIZ_BOT_NAME_POOL).filter((n) => !used.has(normalizeKey(n)));
    const out = [];
    for (let i = 0; i < count; i++) {
      let name = pool[i];
      if (!name) name = `بات ${i + 1}`;
      let suffix = 2;
      while (used.has(normalizeKey(name))) {
        name = `${pool[i] || `بات ${i + 1}`} ${suffix++}`;
      }
      used.add(normalizeKey(name));
      out.push(name);
    }
    return out;
  }

  function buildSeatsAndFill(host, config, aiRoom) {
    const n = config.playerCount;
    const humans = (host.players || []).filter((p) => {
      if (!p) return false;
      const s = Number(p.seat);
      return Number.isInteger(s) && s >= 0 && s < n;
    });
    const seats = new Array(n).fill(null);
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
      if (!filled || humans.length !== n) {
        return {
          ok: false,
          code: "QUIZ_NEEDS_PLAYERS",
          message: `برای شروع ادوین کوییز باید هر ${n} صندلی با بازیکن واقعی پر شود؛ برای بازی با بات از اتاق AI استفاده کن.`,
        };
      }
    }
    const seatedHumans = (host.players || []).filter((p) => {
      const s = Number(p && p.seat);
      return Number.isInteger(s) && s >= 0 && s < n;
    });
    const allReady = seatedHumans.length > 0 && seatedHumans.every((p) => Boolean(p.ready));
    if (!allReady) {
      return {
        ok: false,
        code: "QUIZ_NOT_READY",
        message: "همهٔ بازیکنان داخل هاست باید ابتدا «آماده‌ام» را بزنند.",
      };
    }
    const botSeats = [];
    const botNames = [];
    const botCount = aiRoom ? Math.max(0, n - seatedHumans.length) : 0;
    if (botCount > 0) {
      const names = pickBotNames(botCount, seatedHumans.map((p) => p.name));
      let idx = 0;
      for (let s = 0; s < n; s++) {
        if (seats[s]) continue;
        const botName = names[idx] || `بات ${idx + 1}`;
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
        idx++;
      }
    } else if (aiRoom) {
      const stillEmpty = seats.findIndex((s) => !s);
      if (stillEmpty !== -1) {
        return {
          ok: false,
          code: "QUIZ_NEEDS_PLAYERS",
          message: "صندلی‌های خالی قابل پر شدن نیستند؛ لطفاً تنظیمات میز را بررسی کن.",
        };
      }
    }
    return { ok: true, seats, botSeats, botNames };
  }

  function selectQuestions(category, count) {
    const bank = deps.getQuizQuestions(category);
    const shuffled = shuffle(bank);
    const total = Math.max(1, Math.min(Number(count) || 10, shuffled.length));
    return shuffled.slice(0, total);
  }

  function pickTiebreakQuestion(match) {
    const qz = match.quiz;
    const asked = new Set((qz.questions || []).map((q) => q.id));
    const catBank = deps.getQuizQuestions(match.config.category);
    const unusedInCat = catBank.filter((q) => !asked.has(q.id));
    if (unusedInCat.length) return shuffle(unusedInCat)[0];
    const allBank = deps.getQuizQuestions("all");
    const unusedAll = allBank.filter((q) => !asked.has(q.id));
    if (unusedAll.length) return shuffle(unusedAll)[0];
    return shuffle(catBank.length ? catBank : allBank)[0] || null;
  }

  function sendMatchStart(room, host, match) {
    const totalBots = match.seats.filter((s) => s.isBot).length;
    const base = {
      type: "MATCH_START",
      roomId: room.id,
      hostCode: host.code,
      game: "quiz",
      aiMode: totalBots > 0,
      aiRoom: Boolean(match.aiRoom),
      bots: totalBots,
      aiNames: match.seats.filter((s) => s.isBot).map((s) => s.name),
      targetScore: 0,
      turnSec: match.config.timeSec,
      specials: null,
      quizConfig: Object.assign({}, match.config),
    };
    for (const p of host.players || []) {
      deps.send(p.ws, Object.assign({}, base, { role: "player", seat: Number(p.seat) }));
    }
    for (const obs of host.observers || []) {
      deps.send(obs.ws, Object.assign({}, base, { role: "observer", seat: -1 }));
    }
  }

  function startHostMatch(room, host, msg = {}, opts = {}) {
    if (!room || !host || host.game !== "quiz") {
      return { ok: false, code: "QUIZ_HOST_NOT_FOUND", message: "میز ادوین کوییز پیدا نشد." };
    }
    deps.cancelHostCleanup(room, host.code);
    const aiRoom = Boolean(opts.aiRoom);
    const config = normalizeQuizConfig(Object.assign({}, host.quizConfig || {}, msg || {}), host.quizConfig || {});
    host.quizConfig = config;
    if (!Array.isArray(host.players)) host.players = [];

    if (host.match && host.match.phase !== "ended") {
      if (!msg.forceNew) {
        sendState(room, host);
        return { ok: true, match: host.match, reused: true };
      }
      if (host.match.quiz) {
        host.match.quiz.cancelled = true;
        clearTimers(host.match);
      }
    }

    const built = buildSeatsAndFill(host, config, aiRoom);
    if (!built.ok) return built;

    const questions = selectQuestions(config.category, config.questionCount);
    if (!questions.length) {
      return { ok: false, code: "QUIZ_NO_QUESTIONS", message: "برای این دسته سؤالی پیدا نشد." };
    }

    host.maxPlayers = config.playerCount;
    host.botSeats = built.botSeats.slice();
    host.botCount = built.botSeats.length;
    host.botNames = built.botNames.slice();
    host.isAiHost = aiRoom;
    host.humanSlots = Math.max(1, config.playerCount - built.botSeats.length);

    const now = Date.now();
    const match = {
      game: "quiz",
      phase: "starting",
      createdAt: now,
      targetScore: 0,
      turnSec: config.timeSec,
      turnDeadline: now + QUIZ_START_DELAY_MS,
      specials: null,
      seats: built.seats,
      aiRoom,
      config: Object.assign({}, config),
      quiz: {
        questions,
        qIndex: -1,
        currentQuestion: null,
        tiebreak: false,
        tiebreakSeats: null,
        tiebreakQuestion: null,
        tiebreakWinner: null,
        questionStartedAt: 0,
        questionDeadline: 0,
        startAt: now + QUIZ_START_DELAY_MS,
        answers: new Map(),
        scores: built.seats.map(() => 0),
        timers: [],
        lastReveal: null,
        revealDeadline: 0,
        awarded: false,
        finalizing: false,
        cancelled: false,
        results: null,
        forcedEnd: false,
        forceWinnerSeat: null,
      },
      cancelVotes: new Set(),
      xpSummary: null,
      penaltyAppliedOnce: false,
      botTimer: null,
      lastBroadcastBytes: 0,
      statusText: "بازی به‌زودی شروع می‌شود...",
    };
    host.match = match;

    sendMatchStart(room, host, match);
    sendState(room, host);
    deps.broadcastRoomState(room);

    addTimer(match, () => {
      if (host.match !== match || match.quiz.cancelled || match.phase !== "starting") return;
      beginQuestion(room, host, match, 0, false);
    }, QUIZ_START_DELAY_MS);

    return { ok: true, match };
  }

  function beginQuestion(room, host, match, index, isTiebreak) {
    if (!host || host.match !== match || match.phase === "ended") return;
    const qz = match.quiz;
    if (qz.cancelled) return;
    clearTimers(match);

    let question = null;
    if (isTiebreak) {
      qz.tiebreakSeats = (qz.tiebreakSeats || []).filter((seat) => match.seats[seat] && !match.seats[seat].left);
      if (!qz.tiebreakSeats.length || !qz.tiebreakQuestion) {
        finalizeMatch(room, host, match);
        return;
      }
      question = qz.tiebreakQuestion;
    } else {
      const askedCount = qz.questions.length;
      if (index < 0 || index >= askedCount) {
        finalizeMatch(room, host, match);
        return;
      }
      qz.qIndex = index;
      question = qz.questions[index];
    }
    if (!question) {
      finalizeMatch(room, host, match);
      return;
    }

    qz.tiebreak = Boolean(isTiebreak);
    qz.currentQuestion = question;
    qz.answers = new Map();
    qz.lastReveal = null;
    qz.questionStartedAt = Date.now();
    const totalMs = (Number(match.config.timeSec) || QUIZ_TIME_SEC) * 1000;
    qz.questionDeadline = qz.questionStartedAt + totalMs;
    match.phase = "question";
    match.turnDeadline = qz.questionDeadline;
    match.statusText = isTiebreak
      ? "سؤال تایی‌بریک برای تعیین برنده..."
      : `سؤال ${index + 1} از ${qz.questions.length}`;

    for (const seat of match.seats) {
      if (!seat.isBot) continue;
      if (isTiebreak && !(qz.tiebreakSeats || []).includes(seat.seat)) continue;
      const profile =
        QUIZ_BOT_PROFILES[seat.botDifficulty || match.config.botDifficulty] || QUIZ_BOT_PROFILES.medium;
      const minMs = Math.min(profile.minMs, Math.max(600, totalMs - 1200));
      const maxMs = Math.min(profile.maxMs, Math.max(minMs, totalMs - 400));
      const delay = Math.round(minMs + Math.random() * Math.max(0, maxMs - minMs));
      addTimer(match, () => {
        if (host.match !== match || qz.cancelled) return;
        if (match.phase !== "question" || qz.currentQuestion !== question) return;
        if (qz.answers.has(seat.seat)) return;
        const isCorrect = Math.random() < profile.accuracy;
        let option = question.correct;
        if (!isCorrect) {
          const wrongs = question.options.map((_, i) => i).filter((i) => i !== question.correct);
          option = wrongs.length ? wrongs[Math.floor(Math.random() * wrongs.length)] : question.correct;
        }
        const ok = recordAnswer(room, host, match, seat.seat, option, Date.now());
        if (!ok) return;
        const revealed = maybeRevealIfAllAnswered(room, host, match);
        if (!revealed) sendState(room, host);
      }, delay);
    }

    addTimer(match, () => {
      if (host.match !== match || qz.cancelled) return;
      if (match.phase !== "question" || qz.currentQuestion !== question) return;
      doReveal(room, host, match);
    }, totalMs);

    sendState(room, host);
  }

  function recordAnswer(room, host, match, seatIdx, option, atMs) {
    const qz = match.quiz;
    const q = qz.currentQuestion;
    const seat = match.seats[seatIdx];
    if (!q || !seat) return false;
    if (match.phase !== "question" || qz.cancelled) return false;
    if (qz.answers.has(seatIdx)) return false;
    if (seat.left) return false;
    if (qz.tiebreak && !(qz.tiebreakSeats || []).includes(seatIdx)) return false;
    const opt = Number(option);
    if (!Number.isInteger(opt) || opt < 0 || opt >= q.options.length) return false;
    const totalMs = (Number(match.config.timeSec) || QUIZ_TIME_SEC) * 1000;
    const ms = Math.max(0, Math.min(totalMs, Number(atMs) - qz.questionStartedAt));
    const correct = opt === q.correct;
    let points = 0;
    if (!qz.tiebreak && correct) {
      points = QUIZ_BASE_POINTS + Math.round((QUIZ_SPEED_BONUS_MAX * Math.max(0, totalMs - ms)) / totalMs);
    }
    if (!qz.tiebreak) {
      qz.scores[seatIdx] = (Number(qz.scores[seatIdx]) || 0) + points;
    }
    qz.answers.set(seatIdx, { option: opt, at: Number(atMs), ms, correct, points });
    return true;
  }

  function connectedHumanParticipants(match) {
    const qz = match.quiz;
    return match.seats.filter((s) => {
      if (s.isBot || s.left) return false;
      if (qz.tiebreak && !(qz.tiebreakSeats || []).includes(s.seat)) return false;
      return isOpenWs(s.ws);
    });
  }

  function maybeRevealIfAllAnswered(room, host, match) {
    if (!host || host.match !== match || match.phase !== "question") return false;
    const qz = match.quiz;
    if (qz.cancelled) return false;
    const humans = connectedHumanParticipants(match);
    if (!humans.length) return false;
    const pending = humans.filter((s) => !qz.answers.has(s.seat));
    if (pending.length > 0) return false;
    doReveal(room, host, match);
    return true;
  }

  function applyHumanAnswer(room, host, seatIdx, option) {
    const match = host && host.match;
    if (!match || match.game !== "quiz" || match.phase !== "question") return false;
    const seat = match.seats[seatIdx];
    if (!seat || seat.isBot || seat.left) return false;
    if (match.quiz.answers.has(seatIdx)) return false;
    if (match.quiz.tiebreak && !(match.quiz.tiebreakSeats || []).includes(seatIdx)) return false;
    const ok = recordAnswer(room, host, match, seatIdx, option, Date.now());
    if (!ok) return false;
    const revealed = maybeRevealIfAllAnswered(room, host, match);
    if (!revealed) sendState(room, host);
    return true;
  }

  function doReveal(room, host, match) {
    if (!host || host.match !== match || match.phase !== "question") return;
    const qz = match.quiz;
    if (qz.cancelled || qz.finalizing || qz.awarded) return;
    const q = qz.currentQuestion;
    if (!q) return;
    clearTimers(match);

    const participants = qz.tiebreak
      ? (qz.tiebreakSeats || []).slice()
      : match.seats.map((s) => s.seat);
    const results = match.seats.map((s) => {
      const a = qz.answers.get(s.seat) || null;
      return {
        seat: s.seat,
        name: s.name,
        isBot: s.isBot,
        left: Boolean(s.left),
        participating: participants.includes(s.seat),
        answered: Boolean(a),
        option: a ? a.option : null,
        correct: Boolean(a && a.correct),
        ms: a ? a.ms : null,
        points: a ? a.points : 0,
      };
    });

    let nextAction = "finalize";
    let nextIndex = -1;
    if (qz.tiebreak) {
      const corrects = results
        .filter((r) => r.participating && !r.left && r.correct)
        .sort((a, b) => (a.ms ?? 1e9) - (b.ms ?? 1e9) || a.seat - b.seat);
      qz.tiebreakWinner = corrects.length ? corrects[0].seat : null;
      nextAction = "finalize";
    } else if (qz.qIndex + 1 < qz.questions.length) {
      nextAction = "next";
      nextIndex = qz.qIndex + 1;
    } else {
      const active = match.seats.filter((s) => !s.left);
      let top = -1;
      for (const s of active) {
        const sc = Number(qz.scores[s.seat]) || 0;
        if (sc > top) top = sc;
      }
      const tied = top >= 0 ? active.filter((s) => (Number(qz.scores[s.seat]) || 0) === top) : [];
      if (tied.length >= 2 && match.config.playerCount >= 4) {
        qz.tiebreakSeats = tied.map((s) => s.seat);
        qz.tiebreakQuestion = pickTiebreakQuestion(match);
        if (qz.tiebreakQuestion) {
          nextAction = "tiebreak";
        } else {
          nextAction = "finalize";
        }
      } else {
        nextAction = "finalize";
      }
    }

    const revealMs = QUIZ_REVEAL_DELAY_MS;
    qz.revealDeadline = Date.now() + revealMs;
    match.phase = "reveal";
    match.turnDeadline = qz.revealDeadline;
    qz.lastReveal = {
      questionIndex: qz.qIndex,
      isTiebreak: Boolean(qz.tiebreak),
      correctIndex: q.correct,
      explanation: q.explanation || "",
      results,
      nextAction,
      nextIndex,
      tiebreakSeats: qz.tiebreak ? (qz.tiebreakSeats || []).slice() : null,
      tiebreakPending: nextAction === "tiebreak",
    };
    if (nextAction === "tiebreak") {
      match.statusText = "تساوی در امتیاز! سؤال تایی‌بریک...";
    } else if (nextAction === "next") {
      match.statusText = `پاسخ درست مشخص شد؛ سؤال بعدی...`;
    } else {
      match.statusText = "پاسخ درست مشخص شد؛ در حال محاسبهٔ نتیجه...";
    }

    sendState(room, host);

    addTimer(match, () => {
      if (host.match !== match || qz.cancelled) return;
      if (match.phase !== "reveal") return;
      if (nextAction === "next") beginQuestion(room, host, match, nextIndex, false);
      else if (nextAction === "tiebreak") beginQuestion(room, host, match, -1, true);
      else finalizeMatch(room, host, match);
    }, revealMs);
  }

  async function finalizeMatch(room, host, match) {
    if (!match || match.game !== "quiz" || !match.quiz) return;
    const qz = match.quiz;
    if (qz.finalizing || qz.awarded) return;
    if (qz.cancelled) return;
    qz.finalizing = true;
    clearTimers(match);

    const active = match.seats.filter((s) => !s.left);
    let winners = [];
    if (qz.forcedEnd) {
      winners = qz.forceWinnerSeat != null && match.seats[qz.forceWinnerSeat] && !match.seats[qz.forceWinnerSeat].left
        ? [qz.forceWinnerSeat]
        : [];
    } else if (qz.tiebreak) {
      if (qz.tiebreakWinner != null) {
        winners = [qz.tiebreakWinner];
      } else {
        // Nobody answered the tie-breaker correctly -> shared win for tied seats.
        winners = (qz.tiebreakSeats || []).filter((seat) => match.seats[seat] && !match.seats[seat].left);
      }
    } else {
      let top = -1;
      for (const s of active) {
        const sc = Number(qz.scores[s.seat]) || 0;
        if (sc > top) top = sc;
      }
      if (top >= 0 && active.length) {
        winners = active.filter((s) => (Number(qz.scores[s.seat]) || 0) === top).map((s) => s.seat);
      }
    }
    const winnerSet = new Set(winners);
    const sharedWin = winners.length > 1;
    const ladderApplied = !match.aiRoom;
    // XP is PvP-only and needs at least two distinct registered-capable humans.
    const humanKeys = new Set(
      match.seats
        .filter((s) => !s.isBot)
        .map((s) => normalizeKey(s.name))
        .filter(Boolean)
    );
    const xpApplied = ladderApplied && humanKeys.size >= 2;
    const perSeat = match.seats.map((s) => {
      const isWinner = winnerSet.has(s.seat);
      const left = Boolean(s.left);
      const ladderDelta = ladderApplied ? (isWinner ? QUIZ_LADDER_WIN : QUIZ_LADDER_LOSS) : 0;
      const xpDelta = xpApplied && !s.isBot ? (isWinner ? QUIZ_XP_WIN : QUIZ_XP_LOSS) : 0;
      return {
        seat: s.seat,
        name: s.name,
        isBot: Boolean(s.isBot),
        isAdmin: Boolean(s.isAdmin),
        left,
        score: Number(qz.scores[s.seat]) || 0,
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
      };
    });

    if (ladderApplied) {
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
              const ql = ladders.quiz;
              ql.points = (Number(ql.points) || 1000) + row.ladderDelta;
              ql.wins = (Number(ql.wins) || 0) + (row.won ? 1 : 0);
              ql.losses = (Number(ql.losses) || 0) + (row.won ? 0 : 1);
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
              row.ladderPoints = ql.points;
              row.uid = user.uid ?? null;
              changed = true;
            } else {
              row.ladderPoints = 1000 + row.ladderDelta;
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

    qz.awarded = true;
    qz.finalizing = false;
    match.phase = "ended";
    match.turnDeadline = 0;
    match.statusText = "پایان بازی";
    resetHostBots(host, match);
    const humanLeader = perSeat
      .filter((r) => r.won)
      .sort((a, b) => b.score - a.score || a.seat - b.seat);
    let message = "بازی تمام شد.";
    if (match.aiRoom) {
      message = "بازی دوستانه با هوش مصنوعی تمام شد؛ لدر تغییری نکرد.";
    } else if (sharedWin) {
      message = "بازی تمام شد؛ تساوی در صدر جدول — برد مشترک!";
    } else if (humanLeader.length === 1) {
      const w = humanLeader[0];
      message = `بازی تمام شد؛ ${w.name} برنده شد!`;
    } else {
      message = "بازی تمام شد.";
    }
    qz.results = {
      finishedAt: Date.now(),
      winners: winners.slice(),
      sharedWin,
      tiebreakUsed: Boolean(qz.tiebreak),
      tiebreakWinner: qz.tiebreakWinner ?? null,
      ladderApplied,
      ladderWin: ladderApplied ? QUIZ_LADDER_WIN : 0,
      ladderLoss: ladderApplied ? QUIZ_LADDER_LOSS : 0,
      xpApplied,
      xpWin: xpApplied ? QUIZ_XP_WIN : 0,
      xpLoss: xpApplied ? QUIZ_XP_LOSS : 0,
      rankings: perSeat.slice().sort((a, b) => {
        if (a.won !== b.won) return a.won ? -1 : 1;
        if (b.score !== a.score) return b.score - a.score;
        if (a.left !== b.left) return a.left ? 1 : -1;
        return a.seat - b.seat;
      }),
      message,
    };
    sendState(room, host);
    deps.broadcastRoomState(room);
  }

  function forfeitSeat(room, host, name) {
    const match = host && host.match;
    if (!match || match.game !== "quiz" || match.phase === "ended") return false;
    const qz = match.quiz;
    if (!qz || qz.cancelled || qz.awarded || qz.finalizing) return false;
    const key = normalizeKey(name);
    const seat = match.seats.find((s) => !s.isBot && normalizeKey(s.name) === key);
    if (!seat || seat.left) return false;
    seat.left = true;
    seat.ws = null;
    if (Array.isArray(host.players)) {
      host.players = host.players.filter(
        (p) => !(p && Number(p.seat) === seat.seat && normalizeKey(p.name) === key)
      );
    }
    if (Array.isArray(qz.tiebreakSeats)) {
      qz.tiebreakSeats = qz.tiebreakSeats.filter((s) => s !== seat.seat);
    }
    const remainingHumans = match.seats.filter((s) => !s.isBot && !s.left);
    if (remainingHumans.length <= 1) {
      qz.forcedEnd = true;
      qz.forceWinnerSeat = remainingHumans.length === 1 ? remainingHumans[0].seat : null;
      finalizeMatch(room, host, match).catch((err) => {
        if (deps.logError) deps.logError(err);
      });
      return true;
    }
    const revealed = maybeRevealIfAllAnswered(room, host, match);
    if (!revealed) sendState(room, host);
    return true;
  }

  function cancelMatch(match) {
    if (!match || match.game !== "quiz" || !match.quiz) return;
    match.quiz.cancelled = true;
    clearTimers(match);
  }

  function resetHostAfterCancel(host, match) {
    resetHostBots(host, match);
  }

  function refreshSeats(host) {
    const match = host && host.match;
    if (!match || match.game !== "quiz") return;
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
    if (!host || host.game !== "quiz") return;
    const cfg = normalizeQuizConfig(config, host.quizConfig || {});
    host.quizConfig = cfg;
    host.maxPlayers = cfg.playerCount;
    host.botSeats = [];
    host.botCount = 0;
    host.botNames = [];
    host.humanSlots = Math.max(1, cfg.playerCount);
    const players = Array.isArray(host.players) ? host.players : [];
    const overflow = players.filter((p) => Number(p.seat) >= cfg.playerCount);
    if (overflow.length) {
      host.players = players.filter((p) => Number(p.seat) < cfg.playerCount);
      host.observers = Array.isArray(host.observers) ? host.observers : [];
      for (const p of overflow) {
        const k = normalizeKey(p.name);
        if (!host.observers.some((o) => normalizeKey(o.name) === k)) {
          host.observers.push({ name: p.name, ws: p.ws || null });
        }
        if (room && p.ws && room.members) {
          const m = room.members.get(p.ws);
          if (m) m.ready = false;
        }
      }
      host.humanSlots = Math.max(1, cfg.playerCount);
    }
    return cfg;
  }

  function resetHostBots(host, match) {
    if (!host) return;
    host.botSeats = [];
    host.botCount = 0;
    host.botNames = [];
    const playerCount = Number(host.maxPlayers) || Number(match && match.config && match.config.playerCount) || 4;
    host.humanSlots = Math.max(1, playerCount);
  }

  function buildSeatsPublic(match) {
    const qz = match.quiz;
    return match.seats.map((s) => ({
      seat: s.seat,
      name: s.name,
      isBot: Boolean(s.isBot),
      isAdmin: Boolean(s.isAdmin),
      connected: s.isBot ? true : isOpenWs(s.ws),
      left: Boolean(s.left),
      answered: qz.answers ? qz.answers.has(s.seat) : false,
      score: Number(qz.scores ? qz.scores[s.seat] : 0) || 0,
    }));
  }

  function cancelVotesRequired(match) {
    const n = Number(match && match.config && match.config.playerCount) || 4;
    return n <= 2 ? 2 : 3;
  }

  function publicPayload(room, host, seatIndex, role = "player") {
    const match = host.match;
    const qz = match.quiz;
    const config = match.config;
    const isObserver = role === "observer" || Number(seatIndex) < 0;
    const mySeat = isObserver ? -1 : Number(seatIndex);
    const now = Date.now();
    const seats = buildSeatsPublic(match);
    const remaining =
      match.phase === "starting"
        ? Math.max(0, (qz.startAt || now) - now)
        : match.phase === "question" || match.phase === "reveal"
        ? Math.max(0, (match.turnDeadline || now) - now)
        : 0;
    const state = {
      game: "quiz",
      phase: match.phase,
      config: Object.assign({}, config),
      aiRoom: Boolean(match.aiRoom),
      seats,
      scores: match.seats.map((s) => ({ seat: s.seat, score: Number(qz.scores[s.seat]) || 0 })),
      questionIndex: qz.tiebreak ? null : qz.qIndex + 1,
      questionTotal: qz.questions.length,
      isTiebreak: Boolean(qz.tiebreak),
      tiebreakSeats: qz.tiebreakSeats ? qz.tiebreakSeats.slice() : null,
      timeSec: config.timeSec,
      timeLeftMs: remaining,
      turnDeadline: match.turnDeadline || 0,
      question: null,
      reveal: null,
      finalResults: match.phase === "ended" ? qz.results : null,
      myAnswer: null,
      statusText: match.statusText || "",
      observersCount: (host.observers || []).length,
      cancelVotesCount: (match.cancelVotes && match.cancelVotes.size) || 0,
      cancelVotesRequired: cancelVotesRequired(match),
      cancelVotesSeats: match.cancelVotes
        ? match.seats.filter((s) => match.cancelVotes.has(normalizeKey(s.name))).map((s) => s.seat)
        : [],
      serverTime: now,
    };
    const q = qz.currentQuestion;
    if (match.phase === "question" && q) {
      state.question = {
        id: q.id,
        category: q.category,
        text: q.text,
        options: q.options.slice(),
        index: qz.tiebreak ? null : qz.qIndex + 1,
        total: qz.questions.length,
        isTiebreak: Boolean(qz.tiebreak),
      };
      const mine = mySeat >= 0 ? qz.answers.get(mySeat) : null;
      state.myAnswer = mine ? { option: mine.option, ms: mine.ms } : null;
      state.answeredCount = qz.answers.size;
    } else if (match.phase === "reveal" && q && qz.lastReveal) {
      const rv = qz.lastReveal;
      state.question = {
        id: q.id,
        category: q.category,
        text: q.text,
        options: q.options.slice(),
        index: qz.tiebreak ? null : qz.qIndex + 1,
        total: qz.questions.length,
        isTiebreak: Boolean(qz.tiebreak),
      };
      state.reveal = {
        correctIndex: rv.correctIndex,
        explanation: rv.explanation,
        results: rv.results,
        nextAction: rv.nextAction,
        tiebreakPending: rv.tiebreakPending,
        tiebreakSeats: rv.tiebreakSeats,
        questionIndex: rv.questionIndex,
        isTiebreak: rv.isTiebreak,
        timeLeftMs: Math.max(0, (qz.revealDeadline || now) - now),
      };
      const mineRow = mySeat >= 0 ? rv.results.find((r) => r.seat === mySeat) : null;
      state.myAnswer = mineRow
        ? {
            option: mineRow.option,
            ms: mineRow.ms,
            correct: mineRow.correct,
            points: mineRow.points,
            participating: mineRow.participating,
          }
        : null;
    }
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
    const config = normalizeQuizConfig(host.quizConfig || {}, {});
    const isObserver = role === "observer" || Number(seatIndex) < 0;
    const mySeat = isObserver ? -1 : Number(seatIndex);
    const seats = [];
    const players = Array.isArray(host.players) ? host.players : [];
    for (let s = 0; s < config.playerCount; s++) {
      const p = players.find((pl) => Number(pl.seat) === s);
      seats.push({
        seat: s,
        name: p ? p.name : `صندلی ${s + 1}`,
        isBot: false,
        isAdmin: p ? Boolean(deps.isAdminUser(p.name)) : false,
        connected: p ? isOpenWs(p.ws) : false,
        left: false,
        answered: false,
        score: 0,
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
        game: "quiz",
        phase: "lobby",
        config,
        aiRoom: Boolean(deps.isRoomAiMode(room)),
        seats,
        scores: seats.map((s) => ({ seat: s.seat, score: 0 })),
        questionIndex: 0,
        questionTotal: 0,
        isTiebreak: false,
        tiebreakSeats: null,
        timeSec: config.timeSec,
        timeLeftMs: 0,
        turnDeadline: 0,
        question: null,
        reveal: null,
        finalResults: null,
        myAnswer: null,
        statusText: "در انتظار شروع بازی توسط هاست...",
        observersCount: (host.observers || []).length,
        cancelVotesCount: 0,
        cancelVotesRequired: config.playerCount <= 2 ? 2 : 3,
        cancelVotesSeats: [],
        serverTime: Date.now(),
      },
    };
  }

  return {
    normalizeQuizConfig,
    startHostMatch,
    applyHumanAnswer,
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
  createQuizEngine,
  normalizeQuizConfig,
  QUIZ_TIME_SEC,
  QUIZ_BASE_POINTS,
  QUIZ_SPEED_BONUS_MAX,
  QUIZ_START_DELAY_MS,
  QUIZ_REVEAL_DELAY_MS,
  QUIZ_LADDER_WIN,
  QUIZ_LADDER_LOSS,
  QUIZ_XP_WIN,
  QUIZ_XP_LOSS,
  QUIZ_PLAYER_COUNTS,
  QUIZ_QUESTION_COUNTS,
  QUIZ_BOT_DIFFICULTIES,
};
