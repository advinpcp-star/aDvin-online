// Shared room catalog + gameMode helpers (Hokm 4-player, Hokm 2-player, Advin Quiz, Backgammon).
// A room belongs to exactly one game mode; hosts/tables inherit the room mode,
// so rooms of different games never leak into each other's lobby list.

const GAME_MODE_HOKM = "hokm";
const GAME_MODE_HOKM2 = "hokm2";
const GAME_MODE_QUIZ = "quiz";
const GAME_MODE_BACKGAMMON = "backgammon";
const GAME_MODE_TTT = "ttt";
const GAME_MODE_MINESWEEPER = "minesweeper";
const GAME_MODE_MINESWEEPER4 = "minesweeper4";
const GAME_MODE_MINESWEEPER_TEAM = "minesweeper_team";
const GAME_MODE_CHESS = "chess";
const GAME_MODE_MORRIS = "morris";
const GAME_MODE_MSDUEL = "msduel";
const GAME_MODE_HOKM3 = "hokm3";

function normalizeGameMode(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (
    raw === GAME_MODE_HOKM3 ||
    raw === "hokm_3" ||
    raw === "hokm-3" ||
    raw === "hokm 3" ||
    raw === "hokm3p" ||
    raw === "3p" ||
    raw === "3" ||
    raw === "3player" ||
    raw === "3-player" ||
    raw === "three player" ||
    raw === "حکم سه نفره" ||
    raw === "حکم ۳ نفره" ||
    raw === "۳ نفره" ||
    raw === "سه نفره"
  ) {
    return GAME_MODE_HOKM3;
  }
  if (raw === GAME_MODE_HOKM2) return GAME_MODE_HOKM2;
  if (
    raw === GAME_MODE_MSDUEL ||
    raw === "ms_duel" ||
    raw === "ms-duel" ||
    raw === "minesweeper_duel" ||
    raw === "minesweeper-duel" ||
    raw === "duel_minesweeper" ||
    raw === "mineduel" ||
    raw === "مین روب رقابتی" ||
    raw === "مین‌روب رقابتی" ||
    raw === "دوئل مین" ||
    raw === "دوئل مین‌روب"
  ) {
    return GAME_MODE_MSDUEL;
  }
  if (
    raw === GAME_MODE_MORRIS ||
    raw === "morris_game" ||
    raw === "morris-game" ||
    raw === "nine_mens_morris" ||
    raw === "three_mens_morris" ||
    raw === "مهره برداری" ||
    raw === "مهره‌برداری" ||
    raw === "دوز مهره" ||
    raw === "دوز مهره‌برداری" ||
    raw === "دوز موریس" ||
    raw === "موریس"
  ) {
    return GAME_MODE_MORRIS;
  }
  if (
    raw === GAME_MODE_MINESWEEPER4 ||
    raw === "minesweeper_4" ||
    raw === "minesweeper-4" ||
    raw === "minesweeper_4p" ||
    raw === "minesweeper-4p" ||
    raw === "minesweeper 4p" ||
    raw === "minesweeper4p" ||
    raw === "minesweeper_ffa" ||
    raw === "minesweeper-ffa" ||
    raw === "minesweeper ffa" ||
    raw === "ms_4" ||
    raw === "ms-4" ||
    raw === "ms4" ||
    raw === "ffa4" ||
    raw === "مین روب 4 نفره" ||
    raw === "مین روب ۴ نفره" ||
    raw === "مین‌روب 4 نفره" ||
    raw === "مین‌روب ۴ نفره" ||
    raw === "مین روب 4نفره" ||
    raw === "مین‌روب ۴نفره" ||
    raw === "مین روب چهار نفره" ||
    raw === "مین‌روب چهار نفره" ||
    raw === "مین یاب ۴ نفره" ||
    raw === "مین‌یاب ۴ نفره"
  ) {
    return GAME_MODE_MINESWEEPER4;
  }
  if (
    raw === GAME_MODE_MINESWEEPER_TEAM ||
    raw === "minesweeper-team" ||
    raw === "minesweeper team" ||
    raw === "minesweeperteam" ||
    raw === "minesweeper_2v2" ||
    raw === "minesweeper-2v2" ||
    raw === "minesweeper 2v2" ||
    raw === "minesweeper_2x2" ||
    raw === "minesweeper-2x2" ||
    raw === "minesweeper 2x2" ||
    raw === "minesweeper_team2v2" ||
    raw === "minesweeper team2v2" ||
    raw === "ms_team" ||
    raw === "ms-team" ||
    raw === "ms team" ||
    raw === "msteam" ||
    raw === "team2v2" ||
    raw === "مین روب تیمی" ||
    raw === "مین‌روب تیمی" ||
    raw === "مین یاب تیمی" ||
    raw === "مین‌یاب تیمی" ||
    raw === "مین روب 2x2" ||
    raw === "مین‌روب 2x2" ||
    raw === "مین‌روب ۲×۲" ||
    raw === "مین‌روب 2×2" ||
    raw === "مین روب ۲×۲"
  ) {
    return GAME_MODE_MINESWEEPER_TEAM;
  }
  if (
    raw === GAME_MODE_MINESWEEPER ||
    raw === "mine_sweeper" ||
    raw === "mine-sweeper" ||
    raw === "mines" ||
    raw === "مین روب" ||
    raw === "مین‌روب" ||
    raw === "مین یاب" ||
    raw === "مین‌یاب"
  ) {
    return GAME_MODE_MINESWEEPER;
  }
  if (
    raw === GAME_MODE_CHESS ||
    raw === "chessboard" ||
    raw === "chess_board" ||
    raw === "chess-board" ||
    raw === "shatranj" ||
    raw === "شطرنج"
  ) {
    return GAME_MODE_CHESS;
  }
  if (
    raw === GAME_MODE_QUIZ ||
    raw === "advin_quiz" ||
    raw === "advin-quiz" ||
    raw === "advinquiz" ||
    raw === "quiz2" ||
    raw === "کوییز" ||
    raw === "کوئیز"
  ) {
    return GAME_MODE_QUIZ;
  }
  if (
    raw === GAME_MODE_TTT ||
    raw === "tic_tac_toe" ||
    raw === "tic-tac-toe" ||
    raw === "tictactoe" ||
    raw === "tic tac toe" ||
    raw === "doz" ||
    raw === "دوز" ||
    raw === "x_o" ||
    raw === "xo"
  ) {
    return GAME_MODE_TTT;
  }
  if (
    raw === GAME_MODE_BACKGAMMON ||
    raw === "back_gammon" ||
    raw === "back-gammon" ||
    raw === "takhteh" ||
    raw === "takhteh_nard" ||
    raw === "takhteh-nard" ||
    raw === "nard" ||
    raw === "تخته نرد" ||
    raw === "تخته‌نرد" ||
    raw === "نرد"
  ) {
    return GAME_MODE_BACKGAMMON;
  }
  return GAME_MODE_HOKM;
}

function isHokm3Text(text) {
  return /hokm\s*3|hokm3|hokm[\s_-]*3|حکم\s*[3۳]\s*نفره|حکم\s*سه\s*نفره|(?:^|\s)سه[\s-]*نفره(?:\s|$)|\b3\s*-?\s*player|three\s*-?\s*player/i.test(
    String(text || "")
  );
}

function isHokm2Text(text) {
  return /hokm\s*2|hokm2|\b2\s*-?\s*p\b|2\s*-?\s*player|two\s*-?\s*player|دو\s*نفره|۲\s*نفره/i.test(String(text || ""));
}

function isQuizText(text) {
  return /quiz|advin\s*quiz|کوییز|کوئیز/i.test(String(text || ""));
}

function isBackgammonText(text) {
  return /backgammon|takhteh|takh?te\s*nard|\bnard\b|تخته\s*نرد|تخته‌نرد|نرد/i.test(String(text || ""));
}

function isTttText(text) {
  return /tic\s*-?\s*tac\s*-?\s*toe|tictactoe|\bttt\b|دوز|xo game/i.test(String(text || ""));
}

function isMinesweeperText(text) {
  return /minesweeper|mine[\s_-]*sweeper|مین[\s_-]*(روب|یاب)|مین‌(روب|یاب)/i.test(String(text || ""));
}

function isMinesweeperTeamText(text) {
  const s = String(text || "");
  if (/\bms[\s_-]*team\b|minesweeper[\s_-]*team\b|minesweeper[\s_-]*2\s*[vx×]\s*2/i.test(s)) return true;
  return isMinesweeperText(s) && /team|2\s*[vx×]\s*2|۲\s*[×vx]\s*۲|تیم/i.test(s);
}

function isMinesweeper4Text(text) {
  const s = String(text || "");
  if (/\bms[\s_-]*(?:4|4p|ffa)\b|minesweeper[\s_-]*(?:4|4p|ffa)\b/i.test(s)) return true;
  if (isMinesweeperTeamText(s)) return false;
  return isMinesweeperText(s) && /ffa|free[\s_-]*for[\s_-]*all|\b4\s*-?\s*p\b|۴\s*نفره|4\s*نفره|چهار\s*نفره/i.test(s);
}

function isChessText(text) {
  return /chess|shatranj|شطرنج/i.test(String(text || ""));
}

function isMorrisText(text) {
  return /morris|موریس|مهره[\s_-]*برداری|مهره‌برداری|سه\s*مهره/i.test(String(text || ""));
}

function isMsDuelText(text) {
  return /msduel|ms[\s_-]*duel|minesweeper[\s_-]*duel|duel[\s_-]*minesweeper|مین‌?[\s_-]*روب[\s_-]*رقابتی|دوئل\s*مین/i.test(String(text || ""));
}

// Minesweeper room sub-modes: "2p" (PvP duo) · "ffa4" (4P free-for-all) · "team2v2" (4P teams).
const MINESWEEPER_MODES = ["2p", "ffa4", "team2v2"];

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

// Legacy rooms saved before gameMode existed: infer 2P from id/name, else 4P.
function inferGameModeForRoom(room) {
  if (!room) return GAME_MODE_HOKM;
  const explicit = String(room.gameMode || "").trim().toLowerCase();
  if (explicit === GAME_MODE_HOKM2 || explicit === GAME_MODE_HOKM || explicit === GAME_MODE_QUIZ) return explicit;
  if (explicit === GAME_MODE_BACKGAMMON) return GAME_MODE_BACKGAMMON;
  if (explicit === GAME_MODE_TTT) return GAME_MODE_TTT;
  if (explicit === GAME_MODE_MINESWEEPER4 || explicit === GAME_MODE_MINESWEEPER_TEAM) return explicit;
  if (explicit === GAME_MODE_MINESWEEPER) {
    // Standalone 4P FFA / 4P Team games: rooms saved with the legacy shared
    // "minesweeper" gameMode migrate in place to their own game by sub-mode.
    const inferred = inferMinesweeperMode(room);
    if (inferred === "ffa4") return GAME_MODE_MINESWEEPER4;
    if (inferred === "team2v2") return GAME_MODE_MINESWEEPER_TEAM;
    return GAME_MODE_MINESWEEPER;
  }
  if (explicit === GAME_MODE_CHESS) return GAME_MODE_CHESS;
  if (explicit === GAME_MODE_MORRIS) return GAME_MODE_MORRIS;
  if (explicit === GAME_MODE_MSDUEL) return GAME_MODE_MSDUEL;
  if (explicit === GAME_MODE_HOKM3) return GAME_MODE_HOKM3;
  const label = `${room.id || ""} ${room.name || ""}`;
  if (isMsDuelText(label)) return GAME_MODE_MSDUEL;
  if (isHokm3Text(label)) return GAME_MODE_HOKM3;
  if (isMorrisText(label)) return GAME_MODE_MORRIS;
  if (isChessText(label)) return GAME_MODE_CHESS;
  if (isMinesweeperTeamText(label)) return GAME_MODE_MINESWEEPER_TEAM;
  if (isMinesweeper4Text(label)) return GAME_MODE_MINESWEEPER4;
  if (isMinesweeperText(label)) return GAME_MODE_MINESWEEPER;
  if (isQuizText(label)) return GAME_MODE_QUIZ;
  if (isBackgammonText(label)) return GAME_MODE_BACKGAMMON;
  if (isTttText(label)) return GAME_MODE_TTT;
  return isHokm2Text(label) ? GAME_MODE_HOKM2 : GAME_MODE_HOKM;
}

const REGION_TREE = [
  {
    id: "Asia",
    label: "Asia (آسیا)",
    open: true,
    children: [
      {
        id: "Middle East",
        label: "Middle East (خاورمیانه)",
        open: true,
        countries: [
          { id: "Iran", label: "Iran (ایران)" },
          { id: "UAE", label: "UAE (امارات)" },
        ],
      },
      {
        id: "East Asia",
        label: "East Asia (شرق آسیا)",
        open: false,
        countries: [{ id: "Japan", label: "Japan (ژاپن)" }],
      },
    ],
  },
  {
    id: "Europe",
    label: "Europe (اروپا)",
    open: true,
    children: [
      {
        id: "Central & West",
        label: "Central & West",
        open: true,
        countries: [
          { id: "Germany", label: "Germany (آلمان)" },
          { id: "France", label: "France (فرانسه)" },
          { id: "UK", label: "UK (بریتانیا)" },
        ],
      },
    ],
  },
  {
    id: "Americas",
    label: "Americas (آمریکا)",
    open: false,
    children: [
      {
        id: "North America",
        label: "North America",
        open: false,
        countries: [
          { id: "USA", label: "USA" },
          { id: "Canada", label: "Canada" },
        ],
      },
    ],
  },
];

// Advin Quiz has its own country list; default quiz rooms live under "Global".
const QUIZ_REGION_TREE = [
  {
    id: "Quiz",
    label: "Quiz (کوییز)",
    open: true,
    children: [
      {
        id: "Global",
        label: "Global (جهانی)",
        open: true,
        countries: [{ id: "Global", label: "Global (جهانی)" }],
      },
    ],
  },
];

const HOKM_ROOMS = [
  { id: "Iran Room 01", name: "Iran Room 01", continent: "Asia", subregion: "Middle East", country: "Iran", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Iran Room 02", name: "Iran Room 02", continent: "Asia", subregion: "Middle East", country: "Iran", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Tehran VIP 01", name: "Tehran VIP 01", continent: "Asia", subregion: "Middle East", country: "Iran", maxPlayers: 12, minLevel: 2, isAiRoom: false },
  { id: "Iran AI 01", name: "Iran AI 01", continent: "Asia", subregion: "Middle East", country: "Iran", maxPlayers: 48, minLevel: 1, isAiRoom: true },

  { id: "Dubai Hokm 01", name: "Dubai Hokm 01", continent: "Asia", subregion: "Middle East", country: "UAE", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "UAE AI 01", name: "UAE AI 01", continent: "Asia", subregion: "Middle East", country: "UAE", maxPlayers: 48, minLevel: 1, isAiRoom: true },

  { id: "Tokyo Room 01", name: "Tokyo Room 01", continent: "Asia", subregion: "East Asia", country: "Japan", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Japan AI 01", name: "Japan AI 01", continent: "Asia", subregion: "East Asia", country: "Japan", maxPlayers: 48, minLevel: 1, isAiRoom: true },

  { id: "Germany Room 01", name: "Germany Room 01", continent: "Europe", subregion: "Central & West", country: "Germany", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Berlin VIP 01", name: "Berlin VIP 01", continent: "Europe", subregion: "Central & West", country: "Germany", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Germany AI 01", name: "Germany AI 01", continent: "Europe", subregion: "Central & West", country: "Germany", maxPlayers: 48, minLevel: 1, isAiRoom: true },

  { id: "France Room 01", name: "France Room 01", continent: "Europe", subregion: "Central & West", country: "France", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "France AI 01", name: "France AI 01", continent: "Europe", subregion: "Central & West", country: "France", maxPlayers: 48, minLevel: 1, isAiRoom: true },

  { id: "London Room 01", name: "London Room 01", continent: "Europe", subregion: "Central & West", country: "UK", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "UK AI 01", name: "UK AI 01", continent: "Europe", subregion: "Central & West", country: "UK", maxPlayers: 48, minLevel: 1, isAiRoom: true },

  { id: "USA Room 01", name: "USA Room 01", continent: "Americas", subregion: "North America", country: "USA", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "USA AI 01", name: "USA AI 01", continent: "Americas", subregion: "North America", country: "USA", maxPlayers: 48, minLevel: 1, isAiRoom: true },

  { id: "Canada Room 01", name: "Canada Room 01", continent: "Americas", subregion: "North America", country: "Canada", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Canada AI 01", name: "Canada AI 01", continent: "Americas", subregion: "North America", country: "Canada", maxPlayers: 48, minLevel: 1, isAiRoom: true },
];

// Dedicated 2-player rooms per country (PvP and AI are separate rooms; never mixed).
const HOKM2_ROOMS = [
  { id: "Iran 2P Room 01", name: "Iran 2P Room 01", continent: "Asia", subregion: "Middle East", country: "Iran", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Iran 2P Room 02", name: "Iran 2P Room 02", continent: "Asia", subregion: "Middle East", country: "Iran", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Iran 2P AI 01", name: "Iran 2P AI 01", continent: "Asia", subregion: "Middle East", country: "Iran", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "UAE 2P Room 01", name: "UAE 2P Room 01", continent: "Asia", subregion: "Middle East", country: "UAE", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "UAE 2P AI 01", name: "UAE 2P AI 01", continent: "Asia", subregion: "Middle East", country: "UAE", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "Japan 2P Room 01", name: "Japan 2P Room 01", continent: "Asia", subregion: "East Asia", country: "Japan", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Japan 2P AI 01", name: "Japan 2P AI 01", continent: "Asia", subregion: "East Asia", country: "Japan", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "Germany 2P Room 01", name: "Germany 2P Room 01", continent: "Europe", subregion: "Central & West", country: "Germany", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Germany 2P AI 01", name: "Germany 2P AI 01", continent: "Europe", subregion: "Central & West", country: "Germany", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "France 2P Room 01", name: "France 2P Room 01", continent: "Europe", subregion: "Central & West", country: "France", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "France 2P AI 01", name: "France 2P AI 01", continent: "Europe", subregion: "Central & West", country: "France", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "UK 2P Room 01", name: "UK 2P Room 01", continent: "Europe", subregion: "Central & West", country: "UK", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "UK 2P AI 01", name: "UK 2P AI 01", continent: "Europe", subregion: "Central & West", country: "UK", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "USA 2P Room 01", name: "USA 2P Room 01", continent: "Americas", subregion: "North America", country: "USA", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "USA 2P AI 01", name: "USA 2P AI 01", continent: "Americas", subregion: "North America", country: "USA", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "Canada 2P Room 01", name: "Canada 2P Room 01", continent: "Americas", subregion: "North America", country: "Canada", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Canada 2P AI 01", name: "Canada 2P AI 01", continent: "Americas", subregion: "North America", country: "Canada", maxPlayers: 48, minLevel: 1, isAiRoom: true },
];

// Advin Quiz rooms: no country split, only PvP and AI rooms.
const QUIZ_ROOMS = [
  { id: "Advin Quiz Room 01", name: "Advin Quiz Room 01", continent: "Quiz", subregion: "Global", country: "Global", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Advin Quiz Room 02", name: "Advin Quiz Room 02", continent: "Quiz", subregion: "Global", country: "Global", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Advin Quiz AI 01", name: "Advin Quiz AI 01", continent: "Quiz", subregion: "Global", country: "Global", maxPlayers: 48, minLevel: 1, isAiRoom: true },
];

// Backgammon rooms: dedicated 2-player PvP and AI rooms per country (never mixed).
const BACKGAMMON_ROOMS = [
  { id: "Iran Backgammon Room 01", name: "Iran Backgammon Room 01", continent: "Asia", subregion: "Middle East", country: "Iran", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Iran Backgammon Room 02", name: "Iran Backgammon Room 02", continent: "Asia", subregion: "Middle East", country: "Iran", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Iran Backgammon AI 01", name: "Iran Backgammon AI 01", continent: "Asia", subregion: "Middle East", country: "Iran", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "UAE Backgammon Room 01", name: "UAE Backgammon Room 01", continent: "Asia", subregion: "Middle East", country: "UAE", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "UAE Backgammon AI 01", name: "UAE Backgammon AI 01", continent: "Asia", subregion: "Middle East", country: "UAE", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "Japan Backgammon Room 01", name: "Japan Backgammon Room 01", continent: "Asia", subregion: "East Asia", country: "Japan", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Japan Backgammon AI 01", name: "Japan Backgammon AI 01", continent: "Asia", subregion: "East Asia", country: "Japan", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "Germany Backgammon Room 01", name: "Germany Backgammon Room 01", continent: "Europe", subregion: "Central & West", country: "Germany", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Germany Backgammon AI 01", name: "Germany Backgammon AI 01", continent: "Europe", subregion: "Central & West", country: "Germany", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "France Backgammon Room 01", name: "France Backgammon Room 01", continent: "Europe", subregion: "Central & West", country: "France", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "France Backgammon AI 01", name: "France Backgammon AI 01", continent: "Europe", subregion: "Central & West", country: "France", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "UK Backgammon Room 01", name: "UK Backgammon Room 01", continent: "Europe", subregion: "Central & West", country: "UK", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "UK Backgammon AI 01", name: "UK Backgammon AI 01", continent: "Europe", subregion: "Central & West", country: "UK", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "USA Backgammon Room 01", name: "USA Backgammon Room 01", continent: "Americas", subregion: "North America", country: "USA", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "USA Backgammon AI 01", name: "USA Backgammon AI 01", continent: "Americas", subregion: "North America", country: "USA", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "Canada Backgammon Room 01", name: "Canada Backgammon Room 01", continent: "Americas", subregion: "North America", country: "Canada", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Canada Backgammon AI 01", name: "Canada Backgammon AI 01", continent: "Americas", subregion: "North America", country: "Canada", maxPlayers: 48, minLevel: 1, isAiRoom: true },
];

// Tic-Tac-Toe rooms: dedicated 2-player PvP and AI rooms per country (never mixed).
const TTT_ROOMS = [
  { id: "Iran TicTacToe Room 01", name: "Iran TicTacToe Room 01", continent: "Asia", subregion: "Middle East", country: "Iran", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Iran TicTacToe Room 02", name: "Iran TicTacToe Room 02", continent: "Asia", subregion: "Middle East", country: "Iran", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Iran TicTacToe AI 01", name: "Iran TicTacToe AI 01", continent: "Asia", subregion: "Middle East", country: "Iran", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "UAE TicTacToe Room 01", name: "UAE TicTacToe Room 01", continent: "Asia", subregion: "Middle East", country: "UAE", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "UAE TicTacToe AI 01", name: "UAE TicTacToe AI 01", continent: "Asia", subregion: "Middle East", country: "UAE", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "Japan TicTacToe Room 01", name: "Japan TicTacToe Room 01", continent: "Asia", subregion: "East Asia", country: "Japan", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Japan TicTacToe AI 01", name: "Japan TicTacToe AI 01", continent: "Asia", subregion: "East Asia", country: "Japan", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "Germany TicTacToe Room 01", name: "Germany TicTacToe Room 01", continent: "Europe", subregion: "Central & West", country: "Germany", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Germany TicTacToe AI 01", name: "Germany TicTacToe AI 01", continent: "Europe", subregion: "Central & West", country: "Germany", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "France TicTacToe Room 01", name: "France TicTacToe Room 01", continent: "Europe", subregion: "Central & West", country: "France", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "France TicTacToe AI 01", name: "France TicTacToe AI 01", continent: "Europe", subregion: "Central & West", country: "France", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "UK TicTacToe Room 01", name: "UK TicTacToe Room 01", continent: "Europe", subregion: "Central & West", country: "UK", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "UK TicTacToe AI 01", name: "UK TicTacToe AI 01", continent: "Europe", subregion: "Central & West", country: "UK", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "USA TicTacToe Room 01", name: "USA TicTacToe Room 01", continent: "Americas", subregion: "North America", country: "USA", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "USA TicTacToe AI 01", name: "USA TicTacToe AI 01", continent: "Americas", subregion: "North America", country: "USA", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "Canada TicTacToe Room 01", name: "Canada TicTacToe Room 01", continent: "Americas", subregion: "North America", country: "Canada", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Canada TicTacToe AI 01", name: "Canada TicTacToe AI 01", continent: "Americas", subregion: "North America", country: "Canada", maxPlayers: 48, minLevel: 1, isAiRoom: true },
];


// Chess rooms: dedicated 2-player PvP and AI rooms per country (never mixed).
const CHESS_ROOMS = [
  { id: "Iran Chess Room 01", name: "Iran Chess Room 01", continent: "Asia", subregion: "Middle East", country: "Iran", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Iran Chess Room 02", name: "Iran Chess Room 02", continent: "Asia", subregion: "Middle East", country: "Iran", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Iran Chess AI 01", name: "Iran Chess AI 01", continent: "Asia", subregion: "Middle East", country: "Iran", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "UAE Chess Room 01", name: "UAE Chess Room 01", continent: "Asia", subregion: "Middle East", country: "UAE", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "UAE Chess AI 01", name: "UAE Chess AI 01", continent: "Asia", subregion: "Middle East", country: "UAE", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "Japan Chess Room 01", name: "Japan Chess Room 01", continent: "Asia", subregion: "East Asia", country: "Japan", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Japan Chess AI 01", name: "Japan Chess AI 01", continent: "Asia", subregion: "East Asia", country: "Japan", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "Germany Chess Room 01", name: "Germany Chess Room 01", continent: "Europe", subregion: "Central & West", country: "Germany", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Germany Chess AI 01", name: "Germany Chess AI 01", continent: "Europe", subregion: "Central & West", country: "Germany", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "France Chess Room 01", name: "France Chess Room 01", continent: "Europe", subregion: "Central & West", country: "France", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "France Chess AI 01", name: "France Chess AI 01", continent: "Europe", subregion: "Central & West", country: "France", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "UK Chess Room 01", name: "UK Chess Room 01", continent: "Europe", subregion: "Central & West", country: "UK", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "UK Chess AI 01", name: "UK Chess AI 01", continent: "Europe", subregion: "Central & West", country: "UK", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "USA Chess Room 01", name: "USA Chess Room 01", continent: "Americas", subregion: "North America", country: "USA", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "USA Chess AI 01", name: "USA Chess AI 01", continent: "Americas", subregion: "North America", country: "USA", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "Canada Chess Room 01", name: "Canada Chess Room 01", continent: "Americas", subregion: "North America", country: "Canada", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Canada Chess AI 01", name: "Canada Chess AI 01", continent: "Americas", subregion: "North America", country: "Canada", maxPlayers: 48, minLevel: 1, isAiRoom: true },
];

// Placement & Removal Tic-Tac-Toe (Morris) rooms: dedicated 2-player PvP and AI
// rooms per country (PvP and AI rooms never mix).
const MORRIS_ROOMS = [
  { id: "Iran Morris Room 01", name: "Iran Morris Room 01", continent: "Asia", subregion: "Middle East", country: "Iran", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Iran Morris Room 02", name: "Iran Morris Room 02", continent: "Asia", subregion: "Middle East", country: "Iran", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Iran Morris AI 01", name: "Iran Morris AI 01", continent: "Asia", subregion: "Middle East", country: "Iran", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "UAE Morris Room 01", name: "UAE Morris Room 01", continent: "Asia", subregion: "Middle East", country: "UAE", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "UAE Morris AI 01", name: "UAE Morris AI 01", continent: "Asia", subregion: "Middle East", country: "UAE", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "Japan Morris Room 01", name: "Japan Morris Room 01", continent: "Asia", subregion: "East Asia", country: "Japan", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Japan Morris AI 01", name: "Japan Morris AI 01", continent: "Asia", subregion: "East Asia", country: "Japan", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "Germany Morris Room 01", name: "Germany Morris Room 01", continent: "Europe", subregion: "Central & West", country: "Germany", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Germany Morris AI 01", name: "Germany Morris AI 01", continent: "Europe", subregion: "Central & West", country: "Germany", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "France Morris Room 01", name: "France Morris Room 01", continent: "Europe", subregion: "Central & West", country: "France", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "France Morris AI 01", name: "France Morris AI 01", continent: "Europe", subregion: "Central & West", country: "France", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "UK Morris Room 01", name: "UK Morris Room 01", continent: "Europe", subregion: "Central & West", country: "UK", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "UK Morris AI 01", name: "UK Morris AI 01", continent: "Europe", subregion: "Central & West", country: "UK", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "USA Morris Room 01", name: "USA Morris Room 01", continent: "Americas", subregion: "North America", country: "USA", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "USA Morris AI 01", name: "USA Morris AI 01", continent: "Americas", subregion: "North America", country: "USA", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "Canada Morris Room 01", name: "Canada Morris Room 01", continent: "Americas", subregion: "North America", country: "Canada", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Canada Morris AI 01", name: "Canada Morris AI 01", continent: "Americas", subregion: "North America", country: "Canada", maxPlayers: 48, minLevel: 1, isAiRoom: true },
];

// Competitive Minesweeper Duel rooms: dedicated 2-player PvP and AI rooms per country.
const MSDUEL_ROOMS = [
  { id: "Iran Minesweeper Duel Room 01", name: "Iran Minesweeper Duel Room 01", continent: "Asia", subregion: "Middle East", country: "Iran", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Iran Minesweeper Duel Room 02", name: "Iran Minesweeper Duel Room 02", continent: "Asia", subregion: "Middle East", country: "Iran", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Iran Minesweeper Duel AI 01", name: "Iran Minesweeper Duel AI 01", continent: "Asia", subregion: "Middle East", country: "Iran", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "UAE Minesweeper Duel Room 01", name: "UAE Minesweeper Duel Room 01", continent: "Asia", subregion: "Middle East", country: "UAE", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "UAE Minesweeper Duel AI 01", name: "UAE Minesweeper Duel AI 01", continent: "Asia", subregion: "Middle East", country: "UAE", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "Japan Minesweeper Duel Room 01", name: "Japan Minesweeper Duel Room 01", continent: "Asia", subregion: "East Asia", country: "Japan", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Japan Minesweeper Duel AI 01", name: "Japan Minesweeper Duel AI 01", continent: "Asia", subregion: "East Asia", country: "Japan", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "Germany Minesweeper Duel Room 01", name: "Germany Minesweeper Duel Room 01", continent: "Europe", subregion: "Central & West", country: "Germany", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Germany Minesweeper Duel AI 01", name: "Germany Minesweeper Duel AI 01", continent: "Europe", subregion: "Central & West", country: "Germany", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "France Minesweeper Duel Room 01", name: "France Minesweeper Duel Room 01", continent: "Europe", subregion: "Central & West", country: "France", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "France Minesweeper Duel AI 01", name: "France Minesweeper Duel AI 01", continent: "Europe", subregion: "Central & West", country: "France", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "UK Minesweeper Duel Room 01", name: "UK Minesweeper Duel Room 01", continent: "Europe", subregion: "Central & West", country: "UK", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "UK Minesweeper Duel AI 01", name: "UK Minesweeper Duel AI 01", continent: "Europe", subregion: "Central & West", country: "UK", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "USA Minesweeper Duel Room 01", name: "USA Minesweeper Duel Room 01", continent: "Americas", subregion: "North America", country: "USA", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "USA Minesweeper Duel AI 01", name: "USA Minesweeper Duel AI 01", continent: "Americas", subregion: "North America", country: "USA", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "Canada Minesweeper Duel Room 01", name: "Canada Minesweeper Duel Room 01", continent: "Americas", subregion: "North America", country: "Canada", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Canada Minesweeper Duel AI 01", name: "Canada Minesweeper Duel AI 01", continent: "Americas", subregion: "North America", country: "Canada", maxPlayers: 48, minLevel: 1, isAiRoom: true },
];

// 3-Player Hokm rooms: dedicated three-player PvP and AI rooms per country.
const HOKM3_ROOMS = [
  { id: "Iran Hokm3 Room 01", name: "Iran Hokm3 Room 01", continent: "Asia", subregion: "Middle East", country: "Iran", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Iran Hokm3 Room 02", name: "Iran Hokm3 Room 02", continent: "Asia", subregion: "Middle East", country: "Iran", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Iran Hokm3 AI 01", name: "Iran Hokm3 AI 01", continent: "Asia", subregion: "Middle East", country: "Iran", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "UAE Hokm3 Room 01", name: "UAE Hokm3 Room 01", continent: "Asia", subregion: "Middle East", country: "UAE", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "UAE Hokm3 AI 01", name: "UAE Hokm3 AI 01", continent: "Asia", subregion: "Middle East", country: "UAE", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "Japan Hokm3 Room 01", name: "Japan Hokm3 Room 01", continent: "Asia", subregion: "East Asia", country: "Japan", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Japan Hokm3 AI 01", name: "Japan Hokm3 AI 01", continent: "Asia", subregion: "East Asia", country: "Japan", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "Germany Hokm3 Room 01", name: "Germany Hokm3 Room 01", continent: "Europe", subregion: "Central & West", country: "Germany", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Germany Hokm3 AI 01", name: "Germany Hokm3 AI 01", continent: "Europe", subregion: "Central & West", country: "Germany", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "France Hokm3 Room 01", name: "France Hokm3 Room 01", continent: "Europe", subregion: "Central & West", country: "France", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "France Hokm3 AI 01", name: "France Hokm3 AI 01", continent: "Europe", subregion: "Central & West", country: "France", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "UK Hokm3 Room 01", name: "UK Hokm3 Room 01", continent: "Europe", subregion: "Central & West", country: "UK", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "UK Hokm3 AI 01", name: "UK Hokm3 AI 01", continent: "Europe", subregion: "Central & West", country: "UK", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "USA Hokm3 Room 01", name: "USA Hokm3 Room 01", continent: "Americas", subregion: "North America", country: "USA", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "USA Hokm3 AI 01", name: "USA Hokm3 AI 01", continent: "Americas", subregion: "North America", country: "USA", maxPlayers: 48, minLevel: 1, isAiRoom: true },
  { id: "Canada Hokm3 Room 01", name: "Canada Hokm3 Room 01", continent: "Americas", subregion: "North America", country: "Canada", maxPlayers: 12, minLevel: 1, isAiRoom: false },
  { id: "Canada Hokm3 AI 01", name: "Canada Hokm3 AI 01", continent: "Americas", subregion: "North America", country: "Canada", maxPlayers: 48, minLevel: 1, isAiRoom: true },
];

// Minesweeper family rooms: per country, simple Minesweeper only has 2P PvP and
// 2P AI rooms; 4P FFA ("minesweeper4") and 2v2 Team ("minesweeper_team") are
// standalone games with their own rooms. Existing room IDs are reused so saved
// rooms migrate in place to the new game modes. PvP and AI rooms never mix.
const MINESWEEPER_COUNTRY_DEFS = [
  { country: "Iran", continent: "Asia", subregion: "Middle East" },
  { country: "UAE", continent: "Asia", subregion: "Middle East" },
  { country: "Japan", continent: "Asia", subregion: "East Asia" },
  { country: "Germany", continent: "Europe", subregion: "Central & West" },
  { country: "France", continent: "Europe", subregion: "Central & West" },
  { country: "UK", continent: "Europe", subregion: "Central & West" },
  { country: "USA", continent: "Americas", subregion: "North America" },
  { country: "Canada", continent: "Americas", subregion: "North America" },
];
const MINESWEEPER_ROOM_DEFS = [
  { slug: "2P", msMode: "2p", isAiRoom: false, maxPlayers: 12 },
  { slug: "AI 2P", msMode: "2p", isAiRoom: true, maxPlayers: 48 },
];
const MINESWEEPER4_ROOM_DEFS = [
  { slug: "FFA", msMode: "ffa4", isAiRoom: false, maxPlayers: 12 },
  { slug: "AI FFA", msMode: "ffa4", isAiRoom: true, maxPlayers: 48 },
];
const MINESWEEPER_TEAM_ROOM_DEFS = [
  { slug: "Team", msMode: "team2v2", isAiRoom: false, maxPlayers: 12 },
  { slug: "AI Team", msMode: "team2v2", isAiRoom: true, maxPlayers: 48 },
];
function buildMsRooms(defs) {
  const out = [];
  for (const c of MINESWEEPER_COUNTRY_DEFS) {
    for (const m of defs) {
      const id = `${c.country} Minesweeper ${m.slug} 01`;
      out.push({
        id,
        name: id,
        continent: c.continent,
        subregion: c.subregion,
        country: c.country,
        maxPlayers: m.maxPlayers,
        minLevel: 1,
        isAiRoom: m.isAiRoom,
        msMode: m.msMode,
      });
    }
  }
  return out;
}
const MINESWEEPER_ROOMS = buildMsRooms(MINESWEEPER_ROOM_DEFS);
const MINESWEEPER4_ROOMS = buildMsRooms(MINESWEEPER4_ROOM_DEFS);
const MINESWEEPER_TEAM_ROOMS = buildMsRooms(MINESWEEPER_TEAM_ROOM_DEFS);

function buildDefaultRooms() {
  return [
    ...HOKM_ROOMS.map((r) => ({ ...r, gameMode: GAME_MODE_HOKM })),
    ...HOKM2_ROOMS.map((r) => ({ ...r, gameMode: GAME_MODE_HOKM2 })),
    ...QUIZ_ROOMS.map((r) => ({ ...r, gameMode: GAME_MODE_QUIZ })),
    ...BACKGAMMON_ROOMS.map((r) => ({ ...r, gameMode: GAME_MODE_BACKGAMMON })),
    ...TTT_ROOMS.map((r) => ({ ...r, gameMode: GAME_MODE_TTT })),
    ...CHESS_ROOMS.map((r) => ({ ...r, gameMode: GAME_MODE_CHESS })),
    ...MINESWEEPER_ROOMS.map((r) => ({ ...r, gameMode: GAME_MODE_MINESWEEPER })),
    ...MINESWEEPER4_ROOMS.map((r) => ({ ...r, gameMode: GAME_MODE_MINESWEEPER4 })),
    ...MINESWEEPER_TEAM_ROOMS.map((r) => ({ ...r, gameMode: GAME_MODE_MINESWEEPER_TEAM })),
    ...MORRIS_ROOMS.map((r) => ({ ...r, gameMode: GAME_MODE_MORRIS })),
    ...MSDUEL_ROOMS.map((r) => ({ ...r, gameMode: GAME_MODE_MSDUEL })),
    ...HOKM3_ROOMS.map((r) => ({ ...r, gameMode: GAME_MODE_HOKM3 })),
  ];
}

function buildDefaultRegionTree() {
  return JSON.parse(JSON.stringify(REGION_TREE));
}

function buildDefaultRegionTrees() {
  return {
    hokm: buildDefaultRegionTree(),
    hokm2: buildDefaultRegionTree(),
    quiz: JSON.parse(JSON.stringify(QUIZ_REGION_TREE)),
    backgammon: buildDefaultRegionTree(),
    ttt: buildDefaultRegionTree(),
    chess: buildDefaultRegionTree(),
    minesweeper: buildDefaultRegionTree(),
    minesweeper4: buildDefaultRegionTree(),
    minesweeper_team: buildDefaultRegionTree(),
    morris: buildDefaultRegionTree(),
    msduel: buildDefaultRegionTree(),
    hokm3: buildDefaultRegionTree(),
  };
}

module.exports = {
  GAME_MODE_HOKM,
  GAME_MODE_HOKM2,
  GAME_MODE_QUIZ,
  GAME_MODE_BACKGAMMON,
  GAME_MODE_TTT,
  GAME_MODE_MINESWEEPER,
  GAME_MODE_MINESWEEPER4,
  GAME_MODE_MINESWEEPER_TEAM,
  GAME_MODE_CHESS,
  GAME_MODE_MORRIS,
  GAME_MODE_MSDUEL,
  GAME_MODE_HOKM3,
  normalizeGameMode,
  isHokm3Text,
  isHokm2Text,
  isQuizText,
  isBackgammonText,
  isTttText,
  isMinesweeperText,
  isMinesweeper4Text,
  isMinesweeperTeamText,
  isChessText,
  isMorrisText,
  isMsDuelText,
  MINESWEEPER_MODES,
  normalizeMinesweeperMode,
  inferMinesweeperMode,
  inferGameModeForRoom,
  buildDefaultRooms,
  buildDefaultRegionTree,
  buildDefaultRegionTrees,
  REGION_TREE,
  QUIZ_REGION_TREE,
  HOKM_ROOMS,
  HOKM2_ROOMS,
  QUIZ_ROOMS,
  BACKGAMMON_ROOMS,
  TTT_ROOMS,
  CHESS_ROOMS,
  MINESWEEPER_ROOMS,
  MINESWEEPER4_ROOMS,
  MINESWEEPER_TEAM_ROOMS,
  MORRIS_ROOMS,
  MSDUEL_ROOMS,
  HOKM3_ROOMS,
};
