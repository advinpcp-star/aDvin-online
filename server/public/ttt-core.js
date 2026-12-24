// Shared rules + bot AI for Tic-Tac-Toe (دوز).
// UMD: works in Node (require) and browser (window.TttCore).
// Modelled on the reference implementation (tic-tac-toe-main: gameBoard module
// with rows/columns/diagonals + checkWinner) but pure, side-effect free and
// server-authoritative: the server calls these helpers to validate every move.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.TttCore = factory();
})(typeof self !== "undefined" ? self : this, function () {
  var SYMBOLS = ["X", "O"];
  // A match starts on 3×3. A drawn round grows the board to the next odd size
  // (3×3 → 5×5 → 7×7) and play continues with a fresh board until one player
  // wins. Each board size also needs a longer line to win, so a bigger board
  // stays balanced instead of being won trivially with three in a row:
  // 3×3 → 3 in a row, 5×5 → 4 in a row, 7×7 → 5 in a row.
  var BOARD_SIZES = [3, 5, 7];
  var MIN_BOARD_SIZE = BOARD_SIZES[0];
  var MAX_BOARD_SIZE = BOARD_SIZES[BOARD_SIZES.length - 1];
  var WIN_LENGTHS = { 3: 3, 5: 4, 7: 5 };
  var WIN_LENGTH = WIN_LENGTHS[MIN_BOARD_SIZE];
  // Round 1: 3×3, round 2: 5×5, round 3: 7×7, round 4: 7×7. If the last round
  // is drawn as well the match ends as a draw instead of replaying forever.
  var MAX_ROUNDS = 4;
  var BOARD_SIZE = MIN_BOARD_SIZE * MIN_BOARD_SIZE;
  var WIN_LINES = buildWinLines(MIN_BOARD_SIZE, WIN_LENGTH);
  var DIFFICULTIES = ["easy", "medium", "hard"];

  // Next board size after a drawn round. Odd sizes only, capped at 7×7.
  function nextBoardSize(size) {
    var n = normalizeBoardSize(size);
    for (var i = 0; i < BOARD_SIZES.length; i++) {
      if (BOARD_SIZES[i] > n) return BOARD_SIZES[i];
    }
    return MAX_BOARD_SIZE;
  }

  function normalizeBoardSize(size) {
    var n = Number(size);
    if (!isFinite(n)) return MIN_BOARD_SIZE;
    n = Math.floor(n);
    if (BOARD_SIZES.indexOf(n) === -1) return MIN_BOARD_SIZE;
    return n;
  }

  function winLengthForSize(size) {
    var n = normalizeBoardSize(size);
    return WIN_LENGTHS[n] || WIN_LENGTH;
  }

  function cellsForSize(size) {
    var n = normalizeBoardSize(size);
    return n * n;
  }

  // Every straight run of the board's win length (3 on 3×3, 4 on 5×5, 5 on 7×7)
  // on an n×n board: rows, columns and both diagonals, each one a winning line.
  function buildWinLines(size, winLen) {
    var n = normalizeBoardSize(size);
    var k = Number(winLen) > 0 ? Number(winLen) : winLengthForSize(n);
    var lines = [];
    var r, c, i, line;
    for (r = 0; r < n; r++) {
      for (c = 0; c + k <= n; c++) {
        line = [];
        for (i = 0; i < k; i++) line.push(r * n + c + i);
        lines.push(line);
      }
    }
    for (c = 0; c < n; c++) {
      for (r = 0; r + k <= n; r++) {
        line = [];
        for (i = 0; i < k; i++) line.push((r + i) * n + c);
        lines.push(line);
      }
    }
    for (r = 0; r + k <= n; r++) {
      for (c = 0; c + k <= n; c++) {
        line = [];
        for (i = 0; i < k; i++) line.push((r + i) * n + c + i);
        lines.push(line);
      }
      for (c = k - 1; c < n; c++) {
        line = [];
        for (i = 0; i < k; i++) line.push((r + i) * n + (c - i));
        lines.push(line);
      }
    }
    return lines;
  }

  function winLinesForSize(size) {
    var n = normalizeBoardSize(size);
    if (n === MIN_BOARD_SIZE) return WIN_LINES;
    return buildWinLines(n, winLengthForSize(n));
  }

  function emptyBoard(size) {
    var total = cellsForSize(size);
    var out = [];
    for (var i = 0; i < total; i++) out.push(null);
    return out;
  }

  function normalizeBoard(board, size) {
    var n = normalizeBoardSize(size);
    var total = n * n;
    var out = [];
    for (var i = 0; i < total; i++) {
      var v = Array.isArray(board) ? board[i] : null;
      out[i] = v === "X" || v === "O" ? v : null;
    }
    return out;
  }

  function isSymbol(v) {
    return v === "X" || v === "O";
  }

  function isValidIndex(idx, size) {
    var total = size == null ? BOARD_SIZE : cellsForSize(size);
    return Number.isInteger(idx) && idx >= 0 && idx < total;
  }

  function symbolForSeat(seat) {
    return Number(seat) === 1 ? "O" : "X";
  }

  function seatForSymbol(symbol) {
    return symbol === "O" ? 1 : 0;
  }

  // Returns { status: "playing"|"won"|"draw", winner: "X"|"O"|null, line: [...]|null }
  // `size` selects the board geometry and the win length (3/4/5 in a row).
  function checkResult(board, size) {
    var n = normalizeBoardSize(size);
    var b = normalizeBoard(board, n);
    var lines = winLinesForSize(n);
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var first = b[line[0]];
      if (first === null || first === undefined) continue;
      var allSame = true;
      for (var k = 1; k < line.length; k++) {
        if (b[line[k]] !== first) { allSame = false; break; }
      }
      if (allSame) return { status: "won", winner: first, line: line.slice() };
    }
    for (var j = 0; j < b.length; j++) {
      if (b[j] === null) return { status: "playing", winner: null, line: null };
    }
    return { status: "draw", winner: null, line: null };
  }

  function legalMoves(board, size) {
    var b = normalizeBoard(board, size);
    var out = [];
    for (var i = 0; i < b.length; i++) if (b[i] === null) out.push(i);
    return out;
  }

  // Server-side move validation. Never trusts the client: the caller passes the
  // authoritative board, the seat that is supposed to move and the claimed index.
  function validateMove(board, seat, index, size) {
    var n = normalizeBoardSize(size);
    if (seat !== 0 && seat !== 1) return { ok: false, code: "BAD_SEAT" };
    if (!isValidIndex(index, n)) return { ok: false, code: "BAD_INDEX" };
    var b = normalizeBoard(board, n);
    var res = checkResult(b, n);
    if (res.status !== "playing") return { ok: false, code: "GAME_OVER" };
    if (b[index] !== null) return { ok: false, code: "CELL_TAKEN" };
    return { ok: true, symbol: symbolForSeat(seat) };
  }

  function applyMove(board, index, symbol, size) {
    var n = normalizeBoardSize(size);
    var b = normalizeBoard(board, n);
    if (!isValidIndex(index, n) || b[index] !== null) return b;
    if (!isSymbol(symbol)) return b;
    b[index] = symbol;
    return b;
  }

  function pickRandom(list, rng) {
    if (!list || !list.length) return null;
    var r = typeof rng === "function" ? rng : Math.random;
    return list[Math.floor(r() * list.length)];
  }

  // Win-now / block-now helper: returns the index that completes a line for
  // `symbol`, or null when there is none.
  function findWinningMove(board, symbol, size) {
    var n = normalizeBoardSize(size);
    var moves = legalMoves(board, n);
    for (var i = 0; i < moves.length; i++) {
      var b = normalizeBoard(board, n);
      b[moves[i]] = symbol;
      if (checkResult(b, n).status === "won") return moves[i];
    }
    return null;
  }

  function other(symbol) {
    return symbol === "X" ? "O" : "X";
  }

  // Minimax with depth preference: faster wins score higher, slower losses lower.
  // Only used on 3×3 (perfect play); larger boards use the heuristic below.
  function minimax(board, turn, me, depth, size) {
    var n = normalizeBoardSize(size);
    var res = checkResult(board, n);
    if (res.status === "won") return res.winner === me ? 10 - depth : depth - 10;
    if (res.status === "draw") return 0;
    var moves = legalMoves(board, n);
    var best = turn === me ? -Infinity : Infinity;
    for (var i = 0; i < moves.length; i++) {
      var b = normalizeBoard(board, n);
      b[moves[i]] = turn;
      var score = minimax(b, other(turn), me, depth + 1, n);
      if (turn === me) {
        if (score > best) best = score;
      } else {
        if (score < best) best = score;
      }
    }
    return best;
  }

  function bestMinimaxMove(board, symbol, rng, size) {
    var n = normalizeBoardSize(size);
    var moves = legalMoves(board, n);
    if (!moves.length) return null;
    var bestScore = -Infinity;
    var bestMoves = [];
    for (var i = 0; i < moves.length; i++) {
      var b = normalizeBoard(board, n);
      b[moves[i]] = symbol;
      var score = minimax(b, other(symbol), symbol, 1, n);
      if (score > bestScore) {
        bestScore = score;
        bestMoves = [moves[i]];
      } else if (score === bestScore) {
        bestMoves.push(moves[i]);
      }
    }
    // Deterministic tie-break: lowest index, so hard difficulty is reproducible.
    if (typeof rng === "function") return pickRandom(bestMoves, rng);
    return bestMoves[0];
  }

  // Heuristic for 5×5 and 7×7 (minimax would be too slow there): score every
  // empty cell by the lines it takes part in — for my own symbol (offence) and
  // for the opponent's (defence). The weight of a line grows superlinearly with
  // how many stones of one symbol already sit in it (1, 2, 6, 24, 120), so a
  // near-complete threat always outranks scattered stones, and the weights work
  // for every win length (4 on 5×5, 5 on 7×7).
  function lineWeight(count) {
    var w = 1;
    for (var i = 0; i < count; i++) w *= i + 2;
    return w;
  }

  function heuristicMove(board, symbol, size) {
    var n = normalizeBoardSize(size);
    var b = normalizeBoard(board, n);
    var lines = winLinesForSize(n);
    var moves = legalMoves(b, n);
    if (!moves.length) return null;
    var opp = other(symbol);
    var scores = {};
    for (var m = 0; m < moves.length; m++) scores[moves[m]] = 0;
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var mine = 0;
      var theirs = 0;
      for (var k = 0; k < line.length; k++) {
        var v = b[line[k]];
        if (v === symbol) mine++;
        else if (v === opp) theirs++;
      }
      if (mine > 0 && theirs > 0) continue;
      var add = 0;
      if (mine === 0 && theirs === 0) add = 1;
      else if (theirs === 0) add = lineWeight(mine) * 2;
      else add = lineWeight(theirs) * 2 - 1;
      for (var e = 0; e < line.length; e++) {
        if (b[line[e]] === null) scores[line[e]] += add;
      }
    }
    var bestScore = -Infinity;
    var best = [];
    for (var j = 0; j < moves.length; j++) {
      var sc = scores[moves[j]] || 0;
      if (sc > bestScore) { bestScore = sc; best = [moves[j]]; }
      else if (sc === bestScore) best.push(moves[j]);
    }
    return best[0];
  }

  // Bot move for the three difficulties.
  //  easy   : random empty cell.
  //  medium : win if possible, else block, else random (3×3) / heuristic (5×5, 7×7).
  //  hard   : minimax on 3×3 (perfect play), heuristic on larger boards.
  function aiChooseMove(board, symbol, difficulty, rng, size) {
    var n = normalizeBoardSize(size);
    var b = normalizeBoard(board, n);
    var moves = legalMoves(b, n);
    if (!moves.length) return null;
    var diff = String(difficulty || "medium").toLowerCase();
    if (DIFFICULTIES.indexOf(diff) === -1) diff = "medium";
    var sym = isSymbol(symbol) ? symbol : "X";
    if (diff === "easy") return pickRandom(moves, rng);
    var winMove = findWinningMove(b, sym, n);
    if (winMove !== null) return winMove;
    var blockMove = findWinningMove(b, other(sym), n);
    if (blockMove !== null) return blockMove;
    if (n > MIN_BOARD_SIZE) return heuristicMove(b, sym, n);
    if (diff === "medium") return pickRandom(moves, rng);
    return bestMinimaxMove(b, sym, null, n);
  }

  return {
    SYMBOLS: SYMBOLS,
    BOARD_SIZE: BOARD_SIZE,
    BOARD_SIZES: BOARD_SIZES,
    MIN_BOARD_SIZE: MIN_BOARD_SIZE,
    MAX_BOARD_SIZE: MAX_BOARD_SIZE,
    WIN_LENGTH: WIN_LENGTH,
    WIN_LENGTHS: WIN_LENGTHS,
    MAX_ROUNDS: MAX_ROUNDS,
    WIN_LINES: WIN_LINES,
    DIFFICULTIES: DIFFICULTIES,
    nextBoardSize: nextBoardSize,
    normalizeBoardSize: normalizeBoardSize,
    winLengthForSize: winLengthForSize,
    cellsForSize: cellsForSize,
    winLinesForSize: winLinesForSize,
    emptyBoard: emptyBoard,
    normalizeBoard: normalizeBoard,
    isSymbol: isSymbol,
    isValidIndex: isValidIndex,
    symbolForSeat: symbolForSeat,
    seatForSymbol: seatForSymbol,
    checkResult: checkResult,
    legalMoves: legalMoves,
    validateMove: validateMove,
    applyMove: applyMove,
    findWinningMove: findWinningMove,
    aiChooseMove: aiChooseMove,
  };
});
