// Dedicated AI Room Match Engine (isolated from human PvP rooms)
function isAiRoomObj(room) {
  if (!room) return false;
  return Boolean(room.isAiRoom) || /\bai\b/i.test(String(room.id || "") + " " + String(room.name || ""));
}

function ensureAiHostStore(room) {
  if (!room.aiHosts) room.aiHosts = new Map();
  return room.aiHosts;
}

function buildAiSeats(host, creatorName, creatorWs, botNames, defaultBotSeats) {
  const seats = [null, null, null, null];
  const ownerName = String(creatorName || host.owner || host.hostName || "بازیکن").trim() || "بازیکن";
  // Prefer the live ws from host.players if available
  let liveWs = creatorWs || null;
  if (!liveWs && Array.isArray(host.players)) {
    const p0 = host.players.find((p) => Number(p.seat) === 0);
    if (p0 && p0.ws) liveWs = p0.ws;
  }
  seats[0] = {
    seat: 0,
    name: ownerName,
    isBot: false,
    isAdmin: false,
    ws: liveWs,
  };
  const botSet = new Set(Array.isArray(defaultBotSeats) && defaultBotSeats.length ? defaultBotSeats : [1, 2, 3]);
  let bi = 0;
  for (let s = 1; s < 4; s++) {
    if (botSet.has(s)) {
      seats[s] = {
        seat: s,
        name: (Array.isArray(botNames) && botNames[bi]) || `بات ${s + 1}`,
        isBot: true,
        isAdmin: false,
        ws: null,
      };
      bi++;
    } else {
      seats[s] = {
        seat: s,
        name: `صندلی ${s + 1}`,
        isBot: true,
        isAdmin: false,
        ws: null,
      };
    }
  }
  return seats;
}

function createAiIsolatedMatch(room, host, ws, name, opts, helpers) {
  const {
    makeUniqueDeck,
    powerOf,
    defaultBotSeatsForCount,
    pickRandomBotNames,
    clearMatchTimer,
    cancelHostCleanup,
    broadcastMatchState,
    broadcastRoomState,
    send,
  } = helpers;

  cancelHostCleanup(room, host.code);
  host.isAiHost = true;

  const botCount = Math.max(1, Math.min(3, Number(opts.bots || host.botCount || 3)));
  host.botSeats = Array.isArray(host.botSeats) && host.botSeats.length
    ? Array.from(new Set(host.botSeats.map((s) => Number(s)).filter((s) => s >= 1 && s <= 3))).sort((a, b) => a - b)
    : defaultBotSeatsForCount(botCount);
  host.botCount = host.botSeats.length;

  if (!Array.isArray(host.botNames) || host.botNames.length < host.botSeats.length) {
    const cur = Array.isArray(host.botNames) ? host.botNames.slice() : [];
    const extra = pickRandomBotNames(host.botSeats.length - cur.length, host.hostName || name);
    host.botNames = cur.concat(extra);
  }

  const ownerName = String(name || host.owner || host.hostName || "بازیکن").trim();
  const existingCreator = (host.players || []).find((p) => Number(p.seat) === 0);
  if (existingCreator) {
    existingCreator.ws = ws || existingCreator.ws;
    existingCreator.name = ownerName;
    existingCreator.ready = true;
  } else if (ws) {
    host.players = [{ seat: 0, name: ownerName, ready: true, ws }];
  } else if (!Array.isArray(host.players) || !host.players.length) {
    host.players = [{ seat: 0, name: ownerName, ready: true, ws: null }];
  }
  // Always ensure the human seat 0 has the latest ws
  if (ws && Array.isArray(host.players)) {
    const p0 = host.players.find((p) => Number(p.seat) === 0);
    if (p0) p0.ws = ws;
  }

  const targetScore = [3, 5, 7].includes(Number(opts.targetScore)) ? Number(opts.targetScore) : 7;
  const turnSec = Math.max(3, Math.min(120, Number(opts.turnSec) || 30));
  const spRaw = opts.specials || {};
  const specials = {
    normal: spRaw.normal !== false,
    nars: spRaw.nars !== false,
    tak_nars: spRaw.tak_nars !== false,
    saras: spRaw.saras !== false,
  };
  if (!specials.normal && !specials.nars && !specials.tak_nars && !specials.saras) {
    specials.normal = true;
  }

  const deck = makeUniqueDeck();
  const match = {
    roomId: room.id,
    hostCode: host.code,
    isAiMatch: true,
    targetScore,
    turnSec,
    turnDeadline: 0,
    specials,
    seats: buildAiSeats(host, ownerName, ws, host.botNames, host.botSeats),
    teamA: 0,
    teamB: 0,
    hakem: 0,
    phase: "trump",
    rule: "normal",
    trump: null,
    hands: [deck.slice(0, 5), deck.slice(5, 10), deck.slice(10, 15), deck.slice(15, 20)],
    deckRest: deck.slice(20, 52),
    trick: [],
    lead: null,
    turn: 0,
    tricksA: 0,
    tricksB: 0,
    tricksP: [0, 0, 0, 0],
    totalTricksP: [0, 0, 0, 0],
    winnerTeam: null,
    isKot: false,
    xpSummary: null,
    xpAwardedOnce: false,
    botProfiles: {},
    statusText: `میز AI آماده است؛ ${ownerName} حکم خود را انتخاب کنید`,
    botTimer: null,
    cancelVotes: new Set(),
  };

  clearMatchTimer(host.match);
  host.match = match;

  for (const p of host.players || []) {
    if (p && p.ws) {
      send(p.ws, {
        type: "MATCH_START",
        aiMode: true,
        roomId: room.id,
        hostCode: host.code,
        role: "player",
        seat: Number(p.seat ?? 0),
        bots: host.botSeats.length,
        aiNames: host.botNames,
        targetScore,
        turnSec,
        specials,
      });
    }
  }

  broadcastMatchState(room, host);
  broadcastRoomState(room);
  return match;
}

module.exports = {
  isAiRoomObj,
  ensureAiHostStore,
  buildAiSeats,
  createAiIsolatedMatch,
};
