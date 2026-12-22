// Shared room catalog + gameMode helpers (Hokm 4-player, Hokm 2-player, Advin Quiz).
// A room belongs to exactly one game mode; hosts/tables inherit the room mode,
// so rooms of different games never leak into each other's lobby list.

const GAME_MODE_HOKM = "hokm";
const GAME_MODE_HOKM2 = "hokm2";
const GAME_MODE_QUIZ = "quiz";

function normalizeGameMode(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (raw === GAME_MODE_HOKM2) return GAME_MODE_HOKM2;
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
  return GAME_MODE_HOKM;
}

function isHokm2Text(text) {
  return /hokm\s*2|hokm2|\b2\s*-?\s*p\b|2\s*-?\s*player|two\s*-?\s*player|دو\s*نفره|۲\s*نفره/i.test(String(text || ""));
}

function isQuizText(text) {
  return /quiz|advin\s*quiz|کوییز|کوئیز/i.test(String(text || ""));
}

// Legacy rooms saved before gameMode existed: infer 2P from id/name, else 4P.
function inferGameModeForRoom(room) {
  if (!room) return GAME_MODE_HOKM;
  const explicit = String(room.gameMode || "").trim().toLowerCase();
  if (explicit === GAME_MODE_HOKM2 || explicit === GAME_MODE_HOKM || explicit === GAME_MODE_QUIZ) return explicit;
  const label = `${room.id || ""} ${room.name || ""}`;
  if (isQuizText(label)) return GAME_MODE_QUIZ;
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

function buildDefaultRooms() {
  return [
    ...HOKM_ROOMS.map((r) => ({ ...r, gameMode: GAME_MODE_HOKM })),
    ...HOKM2_ROOMS.map((r) => ({ ...r, gameMode: GAME_MODE_HOKM2 })),
    ...QUIZ_ROOMS.map((r) => ({ ...r, gameMode: GAME_MODE_QUIZ })),
  ];
}

function buildDefaultRegionTree() {
  return JSON.parse(JSON.stringify(REGION_TREE));
}

module.exports = {
  GAME_MODE_HOKM,
  GAME_MODE_HOKM2,
  GAME_MODE_QUIZ,
  normalizeGameMode,
  isHokm2Text,
  isQuizText,
  inferGameModeForRoom,
  buildDefaultRooms,
  buildDefaultRegionTree,
  HOKM_ROOMS,
  HOKM2_ROOMS,
  QUIZ_ROOMS,
};
