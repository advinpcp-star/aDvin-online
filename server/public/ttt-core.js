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
  var BOARD_SIZE = 9;
  var WIN_LINES = [
    [0, 1, 2],
    [3, 4, 5],
    [6, 7, 8],
    [0, 3, 6],
    [1, 4, 7],
    [2, 5, 8],
    [0, 4, 8],
    [2, 4, 6],
  ];
  var DIFFICULTIES = ["easy", "medium", "hard"];

  function emptyBoard() {
    return [null, null, null, null, null, null, null, null, null];
  }

  function normalizeBoard(board) {
    var out = emptyBoard();
    if (!Array.isArray(board)) return out;
    for (var i = 0; i < BOARD_SIZE; i++) {
      var v = board[i];
      out[i] = v === "X" || v === "O" ? v : null;
    }
    return out;
  }

  function isSymbol(v) {
    return v === "X" || v === "O";
  }

  function isValidIndex(idx) {
    return Number.isInteger(idx) && idx >= 0 && idx < BOARD_SIZE;
  }

  function symbolForSeat(seat) {
    return Number(seat) === 1 ? "O" : "X";
  }

  function seatForSymbol(symbol) {
    return symbol === "O" ? 1 : 0;
  }

  // Rows, columns and diagonals exactly as in the reference gameBoard module.
  function getRows(board) {
    return [
      [board[0], board[1], board[2]],
      [board[3], board[4], board[5]],
      [board[6], board[7], board[8]],
    ];
  }

  function getColumns(board) {
    return [
      [board[0], board[3], board[6]],
      [board[1], board[4], board[7]],
      [board[2], board[5], board[8]],
    ];
  }

  function getDiagonals(board) {
    return [
      [board[0], board[4], board[8]],
      [board[2], board[4], board[6]],
    ];
  }

  function allEqual(arr) {
    if (!arr || arr.length !== 3) return false;
    if (arr[0] === null || arr[0] === undefined) return false;
    return arr[0] === arr[1] && arr[1] === arr[2];
  }

  // Returns { status: "playing"|"won"|"draw", winner: "X"|"O"|null, line: [a,b,c]|null }
  function checkResult(board) {
    var b = normalizeBoard(board);
    var combos = getRows(b).concat(getColumns(b)).concat(getDiagonals(b));
    var lines = [
      WIN_LINES[0], WIN_LINES[1], WIN_LINES[2],
      WIN_LINES[3], WIN_LINES[4], WIN_LINES[5],
      WIN_LINES[6], WIN_LINES[7],
    ];
    for (var i = 0; i < combos.length; i++) {
      if (allEqual(combos[i])) {
        return { status: "won", winner: combos[i][0], line: lines[i].slice() };
      }
    }
    for (var j = 0; j < b.length; j++) {
      if (b[j] === null) return { status: "playing", winner: null, line: null };
    }
    return { status: "draw", winner: null, line: null };
  }

  function legalMoves(board) {
    var b = normalizeBoard(board);
    var out = [];
    for (var i = 0; i < b.length; i++) if (b[i] === null) out.push(i);
    return out;
  }

  // Server-side move validation. Never trusts the client: the caller passes the
  // authoritative board, the seat that is supposed to move and the claimed index.
  function validateMove(board, seat, index) {
    if (seat !== 0 && seat !== 1) return { ok: false, code: "BAD_SEAT" };
    if (!isValidIndex(index)) return { ok: false, code: "BAD_INDEX" };
    var b = normalizeBoard(board);
    var res = checkResult(b);
    if (res.status !== "playing") return { ok: false, code: "GAME_OVER" };
    if (b[index] !== null) return { ok: false, code: "CELL_TAKEN" };
    return { ok: true, symbol: symbolForSeat(seat) };
  }

  function applyMove(board, index, symbol) {
    var b = normalizeBoard(board);
    if (!isValidIndex(index) || b[index] !== null) return b;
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
  function findWinningMove(board, symbol) {
    var moves = legalMoves(board);
    for (var i = 0; i < moves.length; i++) {
      var b = normalizeBoard(board);
      b[moves[i]] = symbol;
      if (checkResult(b).status === "won") return moves[i];
    }
    return null;
  }

  function other(symbol) {
    return symbol === "X" ? "O" : "X";
  }

  // Minimax with depth preference: faster wins score higher, slower losses lower.
  function minimax(board, turn, me, depth) {
    var res = checkResult(board);
    if (res.status === "won") return res.winner === me ? 10 - depth : depth - 10;
    if (res.status === "draw") return 0;
    var moves = legalMoves(board);
    var best = turn === me ? -Infinity : Infinity;
    for (var i = 0; i < moves.length; i++) {
      var b = normalizeBoard(board);
      b[moves[i]] = turn;
      var score = minimax(b, other(turn), me, depth + 1);
      if (turn === me) {
        if (score > best) best = score;
      } else {
        if (score < best) best = score;
      }
    }
    return best;
  }

  function bestMinimaxMove(board, symbol, rng) {
    var moves = legalMoves(board);
    if (!moves.length) return null;
    var bestScore = -Infinity;
    var bestMoves = [];
    for (var i = 0; i < moves.length; i++) {
      var b = normalizeBoard(board);
      b[moves[i]] = symbol;
      var score = minimax(b, other(symbol), symbol, 1);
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

  // Bot move for the three difficulties.
  //  easy   : random empty cell.
  //  medium : win if possible, else block, else random.
  //  hard   : perfect play (minimax).
  function aiChooseMove(board, symbol, difficulty, rng) {
    var b = normalizeBoard(board);
    var moves = legalMoves(b);
    if (!moves.length) return null;
    var diff = String(difficulty || "medium").toLowerCase();
    if (DIFFICULTIES.indexOf(diff) === -1) diff = "medium";
    var sym = isSymbol(symbol) ? symbol : "X";
    if (diff === "easy") return pickRandom(moves, rng);
    var winMove = findWinningMove(b, sym);
    if (winMove !== null) return winMove;
    var blockMove = findWinningMove(b, other(sym));
    if (blockMove !== null) return blockMove;
    if (diff === "medium") return pickRandom(moves, rng);
    return bestMinimaxMove(b, sym, null);
  }

  return {
    SYMBOLS: SYMBOLS,
    BOARD_SIZE: BOARD_SIZE,
    WIN_LINES: WIN_LINES,
    DIFFICULTIES: DIFFICULTIES,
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
