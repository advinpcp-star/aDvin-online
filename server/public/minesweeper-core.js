// Shared rules for aDvin Minesweeper (مین‌روب).
// UMD: works in Node (require) and browser (window.MinesweeperCore).
// Board layout, flood-fill reveal and cell view encoding are shared with the
// browser, but every decision is made server-side: the seed and mine layout
// never leave the server until the match has ended.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.MinesweeperCore = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // Difficulty presets: grid + mine count (~12% / ~17% / ~19% density).
  var DIFFICULTIES = {
    easy: { key: "easy", label: "آسان", rows: 9, cols: 9, mines: 10 },
    medium: { key: "medium", label: "متوسط", rows: 12, cols: 12, mines: 24 },
    hard: { key: "hard", label: "سخت", rows: 16, cols: 16, mines: 48 },
  };
  var DIFFICULTY_KEYS = ["easy", "medium", "hard"];
  var DURATION_CHOICES = [60, 90, 120, 180, 240, 300];
  var DEFAULT_DURATION_SEC = 180;

  var LIVES = 3;
  var HIT_PENALTY = -5;
  var CLEAR_BONUS = 10;
  var LOCK_MS = 5000;
  var CELL_POINT = 1;

  function faNum(n) {
    return String(n).replace(/\d/g, function (d) { return "۰۱۲۳۴۵۶۷۸۹"[Number(d)]; });
  }

  function normalizeDifficulty(value) {
    var raw = String(value == null ? "" : value).trim().toLowerCase();
    if (raw === "آسان" || raw === "easy" || raw === "1") return "easy";
    if (raw === "سخت" || raw === "hard" || raw === "3") return "hard";
    if (raw === "متوسط" || raw === "medium" || raw === "normal" || raw === "2") return "medium";
    return "medium";
  }

  function difficultySpec(value) {
    var key = normalizeDifficulty(value);
    var d = DIFFICULTIES[key];
    return { key: d.key, label: d.label, rows: d.rows, cols: d.cols, mines: d.mines };
  }

  function normalizeDurationSec(value) {
    var n = Number(value);
    if (!isFinite(n) || n <= 0) return DEFAULT_DURATION_SEC;
    n = Math.round(n);
    if (n < 30) n = 30;
    if (n > 600) n = 600;
    return n;
  }

  // -------------------------------------------------------------------------
  // Deterministic PRNG (xmur3 string hash + mulberry32): the same seed always
  // produces the same board, so every seat/team plays the exact same layout.
  // -------------------------------------------------------------------------
  function makeRng(seedStr) {
    var str = String(seedStr == null ? "" : seedStr);
    var h = 1779033703 ^ str.length;
    for (var i = 0; i < str.length; i++) {
      h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
      h = (h << 13) | (h >>> 19);
    }
    function nextSeed() {
      h = Math.imul(h ^ (h >>> 16), 2246822507);
      h = Math.imul(h ^ (h >>> 13), 3266489909);
      h ^= h >>> 16;
      return h >>> 0;
    }
    var a = nextSeed();
    return function () {
      a = (a + 0x6D2B79F5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function neighbors(index, rows, cols) {
    var r = Math.floor(index / cols);
    var c = index % cols;
    var out = [];
    for (var dr = -1; dr <= 1; dr++) {
      for (var dc = -1; dc <= 1; dc++) {
        if (!dr && !dc) continue;
        var nr = r + dr;
        var nc = c + dc;
        if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) continue;
        out.push(nr * cols + nc);
      }
    }
    return out;
  }

  // Generates a board: the opening cell is picked deterministically inside the
  // interior and its whole 3×3 zone is mine-free (adj = 0), which guarantees a
  // safe, neutral first open for every unit.
  function generateBoard(seed, difficulty) {
    var spec = difficultySpec(difficulty);
    var rows = spec.rows;
    var cols = spec.cols;
    var total = rows * cols;
    var mines = Math.max(1, Math.min(total - 9, spec.mines));
    var rng = makeRng(seed);

    var interior = [];
    for (var r = 1; r < rows - 1; r++) {
      for (var c = 1; c < cols - 1; c++) interior.push(r * cols + c);
    }
    var opening = interior[Math.floor(rng() * interior.length)];
    if (opening == null) opening = Math.floor(total / 2);

    var blocked = {};
    blocked[opening] = true;
    var openNeighbors = neighbors(opening, rows, cols);
    for (var k = 0; k < openNeighbors.length; k++) blocked[openNeighbors[k]] = true;

    var candidates = [];
    for (var i = 0; i < total; i++) if (!blocked[i]) candidates.push(i);
    for (var s = candidates.length - 1; s > 0; s--) {
      var j = Math.floor(rng() * (s + 1));
      var tmp = candidates[s];
      candidates[s] = candidates[j];
      candidates[j] = tmp;
    }
    var mine = new Array(total);
    for (var m = 0; m < total; m++) mine[m] = false;
    for (var x = 0; x < mines; x++) mine[candidates[x]] = true;

    var adj = new Array(total);
    for (var idx = 0; idx < total; idx++) {
      var count = 0;
      var ns = neighbors(idx, rows, cols);
      for (var n = 0; n < ns.length; n++) if (mine[ns[n]]) count++;
      adj[idx] = count;
    }
    return {
      seed: String(seed),
      difficulty: spec.key,
      rows: rows,
      cols: cols,
      total: total,
      mines: mines,
      mine: mine,
      adj: adj,
      opening: opening,
    };
  }

  // -------------------------------------------------------------------------
  // Unit state: one per seat (2P / FFA) or one shared per team (2v2).
  // -------------------------------------------------------------------------
  function createUnit(board) {
    var total = board.total;
    return {
      open: new Array(total).fill(false),
      flags: new Array(total).fill(false),
      boom: new Array(total).fill(false),
      score: 0,
      hits: 0,
      lives: LIVES,
      eliminated: false,
      finished: false,
      finishedAt: 0,
      flagCount: 0,
      revealedCount: 0,
      clearBonus: 0,
      lockUntil: 0,
    };
  }

  function safeTotal(board) {
    return board.total - board.mines;
  }

  function floodReveal(unit, board, start) {
    var total = board.total;
    var count = 0;
    var stack = [start];
    while (stack.length) {
      var i = stack.pop();
      if (i < 0 || i >= total) continue;
      if (unit.open[i] || unit.flags[i] || board.mine[i]) continue;
      unit.open[i] = true;
      count++;
      if (board.adj[i] === 0) {
        var ns = neighbors(i, board.rows, board.cols);
        for (var k = 0; k < ns.length; k++) {
          var j = ns[k];
          if (!unit.open[j] && !unit.flags[j] && !board.mine[j]) stack.push(j);
        }
      }
    }
    return count;
  }

  // Neutral first open: flood-fills the 3×3 mine-free opening zone with no score.
  function autoOpen(unit, board) {
    var n = floodReveal(unit, board, board.opening);
    unit.revealedCount += n;
    return n;
  }

  function unitDoneError(unit) {
    if (!unit) return { ok: false, code: "MS_NO_UNIT", message: "تختهٔ این بازیکن پیدا نشد." };
    if (unit.eliminated) return { ok: false, code: "MS_ELIMINATED", message: "شما هر ۳ جان را از دست دادید و از بازی حذف شده‌اید." };
    if (unit.finished) return { ok: false, code: "MS_FINISHED", message: "تختهٔ شما تمام شده است." };
    return null;
  }

  function lockError(unit, now) {
    if (unit.lockUntil && now < unit.lockUntil) {
      var remainMs = unit.lockUntil - now;
      var sec = Math.max(1, Math.ceil(remainMs / 1000));
      return {
        ok: false,
        code: "MS_LOCKED",
        message: "پس از برخورد با مین، " + faNum(sec) + " ثانیه صبر کنید.",
        retryMs: remainMs,
      };
    }
    return null;
  }

  function applyMineHit(unit, index, now) {
    unit.hits += 1;
    unit.lives = Math.max(0, unit.lives - 1);
    unit.score += HIT_PENALTY;
    unit.boom[index] = true;
    if (unit.lives <= 0) {
      unit.eliminated = true;
      unit.finished = true;
      unit.finishedAt = now;
      unit.lockUntil = 0;
    } else {
      unit.lockUntil = now + LOCK_MS;
    }
    return unit.eliminated;
  }

  function checkCleared(unit, board, now) {
    if (!unit.finished && unit.revealedCount >= safeTotal(board)) {
      unit.finished = true;
      unit.finishedAt = now;
      unit.clearBonus = CLEAR_BONUS;
      unit.score += CLEAR_BONUS;
      unit.lockUntil = 0;
      return true;
    }
    return false;
  }

  function validIndex(board, index) {
    var i = Number(index);
    if (!isFinite(i)) return -1;
    i = Math.floor(i);
    if (i < 0 || i >= board.total) return -1;
    return i;
  }

  function applyReveal(unit, board, index, now) {
    var doneErr = unitDoneError(unit);
    if (doneErr) return doneErr;
    var idx = validIndex(board, index);
    if (idx < 0) return { ok: false, code: "MS_BAD_CELL", message: "خانهٔ انتخاب‌شده نامعتبر است." };
    if (unit.open[idx]) return { ok: false, code: "MS_ALREADY_OPEN", message: "این خانه قبلاً باز شده است." };
    if (unit.flags[idx]) return { ok: false, code: "MS_FLAGGED", message: "این خانه پرچم دارد؛ ابتدا پرچم را بردارید." };
    var lockErr = lockError(unit, now);
    if (lockErr) return lockErr;

    if (board.mine[idx]) {
      var eliminated = applyMineHit(unit, idx, now);
      return {
        ok: true,
        kind: "mine",
        hit: true,
        revealed: 0,
        delta: HIT_PENALTY,
        eliminated,
        cleared: false,
        lockedMs: eliminated ? 0 : LOCK_MS,
      };
    }
    var n = floodReveal(unit, board, idx);
    unit.revealedCount += n;
    unit.score += n * CELL_POINT;
    var cleared = checkCleared(unit, board, now);
    return {
      ok: true,
      kind: cleared ? "clear" : "safe",
      hit: false,
      revealed: n,
      delta: n * CELL_POINT + (cleared ? CLEAR_BONUS : 0),
      eliminated: false,
      cleared,
      lockedMs: 0,
    };
  }

  function applyFlag(unit, board, index) {
    var doneErr = unitDoneError(unit);
    if (doneErr) return doneErr;
    var idx = validIndex(board, index);
    if (idx < 0) return { ok: false, code: "MS_BAD_CELL", message: "خانهٔ انتخاب‌شده نامعتبر است." };
    if (unit.open[idx]) return { ok: false, code: "MS_ALREADY_OPEN", message: "خانه‌های بازشده را نمی‌توان پرچم‌گذاری کرد." };
    if (!unit.flags[idx] && unit.flagCount >= board.mines) {
      return {
        ok: false,
        code: "MS_FLAG_LIMIT",
        message: "تعداد پرچم‌ها به سقف (" + faNum(board.mines) + ") رسیده است.",
      };
    }
    if (unit.flags[idx]) {
      unit.flags[idx] = false;
      unit.flagCount = Math.max(0, unit.flagCount - 1);
      return { ok: true, flagged: false, flagCount: unit.flagCount };
    }
    unit.flags[idx] = true;
    unit.flagCount += 1;
    return { ok: true, flagged: true, flagCount: unit.flagCount };
  }

  // Chord: on an opened number cell whose flagged neighbors equal its number,
  // opens every remaining hidden, unflagged neighbor. Any mine among them is a
  // normal mine hit (−5 score, −1 life, 5s lock).
  function applyChord(unit, board, index, now) {
    var doneErr = unitDoneError(unit);
    if (doneErr) return doneErr;
    var idx = validIndex(board, index);
    if (idx < 0) return { ok: false, code: "MS_BAD_CELL", message: "خانهٔ انتخاب‌شده نامعتبر است." };
    var lockErr = lockError(unit, now);
    if (lockErr) return lockErr;
    if (!unit.open[idx] || board.adj[idx] <= 0) {
      return { ok: false, code: "MS_CHORD_INVALID", message: "پردازش فقط روی خانه‌های بازشدهٔ عددی ممکن است." };
    }
    var ns = neighbors(idx, board.rows, board.cols);
    var flagN = 0;
    var targets = [];
    for (var k = 0; k < ns.length; k++) {
      var j = ns[k];
      if (unit.flags[j]) flagN++;
      else if (!unit.open[j]) targets.push(j);
    }
    if (flagN !== board.adj[idx]) {
      return {
        ok: false,
        code: "MS_CHORD_NOT_READY",
        message: "تعداد پرچم‌های اطراف با عدد این خانه (" + faNum(board.adj[idx]) + ") یکی نیست.",
      };
    }
    var revealed = 0;
    var hitsAdded = 0;
    var eliminated = false;
    for (var t = 0; t < targets.length; t++) {
      var cell = targets[t];
      if (board.mine[cell]) {
        hitsAdded += 1;
        eliminated = applyMineHit(unit, cell, now);
        if (eliminated) break;
      } else {
        revealed += floodReveal(unit, board, cell);
      }
    }
    unit.revealedCount += revealed;
    unit.score += revealed * CELL_POINT;
    var cleared = eliminated ? false : checkCleared(unit, board, now);
    return {
      ok: true,
      kind: hitsAdded > 0 ? "mine" : cleared ? "clear" : "safe",
      hit: hitsAdded > 0,
      revealed,
      delta: revealed * CELL_POINT + hitsAdded * HIT_PENALTY + (cleared ? CLEAR_BONUS : 0),
      eliminated,
      cleared,
      lockedMs: hitsAdded > 0 && !eliminated ? LOCK_MS : 0,
    };
  }

  // Bot move picker: uses only already-visible information (opened numbers and
  // flags) to deduce safe / forbidden cells, then falls back to a random hidden
  // unflagged cell. `rng` defaults to Math.random so gameplay is not predictable.
  function pickBotMove(unit, board, rng) {
    if (!unit || unit.eliminated || unit.finished) return null;
    var rand = typeof rng === "function" ? rng : Math.random;
    var total = board.total;
    var hidden = [];
    var i;
    for (i = 0; i < total; i++) if (!unit.open[i] && !unit.flags[i]) hidden.push(i);
    if (!hidden.length) return null;

    var safe = {};
    var forbidden = {};
    for (i = 0; i < total; i++) {
      if (!unit.open[i]) continue;
      var a = board.adj[i];
      if (a <= 0) continue;
      var ns = neighbors(i, board.rows, board.cols);
      var flagsN = 0;
      var unknown = [];
      for (var k = 0; k < ns.length; k++) {
        var j = ns[k];
        if (unit.flags[j]) flagsN++;
        else if (!unit.open[j]) unknown.push(j);
      }
      if (!unknown.length) continue;
      if (flagsN === a) {
        for (var s = 0; s < unknown.length; s++) safe[unknown[s]] = true;
      } else if (a - flagsN === unknown.length) {
        for (var f = 0; f < unknown.length; f++) forbidden[unknown[f]] = true;
      }
    }
    var safeList = hidden.filter(function (cell) { return safe[cell]; });
    if (safeList.length) return safeList[Math.floor(rand() * safeList.length)];
    var cand = hidden.filter(function (cell) { return !forbidden[cell]; });
    if (!cand.length) cand = hidden;
    return cand[Math.floor(rand() * cand.length)];
  }

  // -------------------------------------------------------------------------
  // Turn-based "find the bombs" shared-board rules.
  // One shared board for every side: safe picks open numbers (flood-filled),
  // bomb picks are recorded as found for the acting side. The match ends when
  // every bomb is found; no lives, locks or eliminations are involved.
  // -------------------------------------------------------------------------
  function createSharedState(board) {
    var total = board.total;
    return {
      open: new Array(total).fill(false),
      found: new Array(total).fill(false),
      foundCount: 0,
      revealedCount: 0,
    };
  }

  function sharedFloodReveal(shared, board, start) {
    var total = board.total;
    var count = 0;
    var stack = [start];
    while (stack.length) {
      var i = stack.pop();
      if (i < 0 || i >= total) continue;
      if (shared.open[i] || shared.found[i] || board.mine[i]) continue;
      shared.open[i] = true;
      count++;
      if (board.adj[i] === 0) {
        var ns = neighbors(i, board.rows, board.cols);
        for (var k = 0; k < ns.length; k++) {
          var j = ns[k];
          if (!shared.open[j] && !shared.found[j] && !board.mine[j]) stack.push(j);
        }
      }
    }
    return count;
  }

  function applySharedPick(shared, board, index) {
    var idx = validIndex(board, index);
    if (idx < 0) return { ok: false, code: "MS_BAD_CELL", message: "خانهٔ انتخاب‌شده نامعتبر است." };
    if (shared.found[idx]) {
      return { ok: false, code: "MS_ALREADY_OPEN", message: "این بمب قبلاً پیدا شده است." };
    }
    if (shared.open[idx]) {
      return { ok: false, code: "MS_ALREADY_OPEN", message: "این خانه قبلاً باز شده است." };
    }
    if (board.mine[idx]) {
      shared.found[idx] = true;
      shared.foundCount += 1;
      var remaining = Math.max(0, board.mines - shared.foundCount);
      return {
        ok: true,
        kind: "bomb",
        bomb: true,
        revealed: 0,
        foundCount: shared.foundCount,
        remaining: remaining,
        allFound: remaining === 0,
      };
    }
    var n = sharedFloodReveal(shared, board, idx);
    shared.revealedCount += n;
    var remainingSafe = Math.max(0, board.mines - shared.foundCount);
    return {
      ok: true,
      kind: "safe",
      bomb: false,
      revealed: n,
      foundCount: shared.foundCount,
      remaining: remainingSafe,
      allFound: remainingSafe === 0,
    };
  }

  // Bot move picker for the shared board: deduces certain bomb cells and
  // certain safe cells from the opened numbers plus already found bombs.
  // Prefers a deduced bomb, otherwise risks a hidden cell not known to be safe.
  function pickBotBombMove(shared, board, rng) {
    var rand = typeof rng === "function" ? rng : Math.random;
    var total = board.total;
    var hidden = [];
    var i;
    for (i = 0; i < total; i++) {
      if (!shared.open[i] && !shared.found[i]) hidden.push(i);
    }
    if (!hidden.length) return null;
    var bombs = {};
    var safe = {};
    for (i = 0; i < total; i++) {
      if (!shared.open[i]) continue;
      var a = board.adj[i];
      if (a <= 0) continue;
      var ns = neighbors(i, board.rows, board.cols);
      var foundN = 0;
      var unknown = [];
      for (var k = 0; k < ns.length; k++) {
        var j = ns[k];
        if (shared.found[j]) foundN++;
        else if (!shared.open[j]) unknown.push(j);
      }
      if (!unknown.length) continue;
      var need = a - foundN;
      if (need <= 0) {
        for (var s = 0; s < unknown.length; s++) safe[unknown[s]] = true;
      } else if (need >= unknown.length) {
        for (var b = 0; b < unknown.length; b++) bombs[unknown[b]] = true;
      }
    }
    var bombList = hidden.filter(function (cell) { return bombs[cell] && !safe[cell]; });
    if (bombList.length) return bombList[Math.floor(rand() * bombList.length)];
    var cand = hidden.filter(function (cell) { return !safe[cell]; });
    if (!cand.length) cand = hidden;
    return cand[Math.floor(rand() * cand.length)];
  }

  // View string for the shared board: '?' hidden, 'X' found bomb,
  // '0'..'8' opened safe cell with its adjacent bomb count.
  function encodeSharedView(shared, board) {
    var out = "";
    for (var i = 0; i < board.total; i++) {
      if (shared.found[i]) out += "X";
      else if (shared.open[i]) out += String(board.adj[i]);
      else out += "?";
    }
    return out;
  }

  // View string sent to clients: '?' hidden, 'F' flag, 'X' exploded mine,
  // '0'..'8' revealed number.
  function encodeView(unit, board) {
    var out = "";
    for (var i = 0; i < board.total; i++) {
      if (unit.open[i]) out += String(board.adj[i]);
      else if (unit.boom[i]) out += "X";
      else if (unit.flags[i]) out += "F";
      else out += "?";
    }
    return out;
  }

  // Full board layout, exposed only after the match has ended:
  // 'B' mine, '0'..'8' adjacent mine count.
  function encodeSolution(board) {
    var out = "";
    for (var i = 0; i < board.total; i++) out += board.mine[i] ? "B" : String(board.adj[i]);
    return out;
  }

  function unitSummary(unit) {
    return {
      score: unit.score,
      lives: unit.lives,
      hits: unit.hits,
      eliminated: Boolean(unit.eliminated),
      cleared: Boolean(unit.finished && !unit.eliminated),
      finished: Boolean(unit.finished),
      finishedAt: unit.finishedAt || 0,
      flagCount: unit.flagCount,
      revealedCount: unit.revealedCount,
      clearBonus: unit.clearBonus || 0,
      lockUntil: unit.lockUntil || 0,
    };
  }

  return {
    DIFFICULTIES: DIFFICULTIES,
    DIFFICULTY_KEYS: DIFFICULTY_KEYS,
    DURATION_CHOICES: DURATION_CHOICES,
    DEFAULT_DURATION_SEC: DEFAULT_DURATION_SEC,
    LIVES: LIVES,
    HIT_PENALTY: HIT_PENALTY,
    CLEAR_BONUS: CLEAR_BONUS,
    LOCK_MS: LOCK_MS,
    CELL_POINT: CELL_POINT,
    normalizeDifficulty: normalizeDifficulty,
    difficultySpec: difficultySpec,
    normalizeDurationSec: normalizeDurationSec,
    makeRng: makeRng,
    neighbors: neighbors,
    generateBoard: generateBoard,
    createUnit: createUnit,
    autoOpen: autoOpen,
    safeTotal: safeTotal,
    applyReveal: applyReveal,
    applyFlag: applyFlag,
    applyChord: applyChord,
    pickBotMove: pickBotMove,
    createSharedState: createSharedState,
    applySharedPick: applySharedPick,
    pickBotBombMove: pickBotBombMove,
    encodeSharedView: encodeSharedView,
    encodeView: encodeView,
    encodeSolution: encodeSolution,
    unitSummary: unitSummary,
    faNum: faNum,
  };
});
