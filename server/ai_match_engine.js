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
  const players = Array.isArray(host.players) ? host.players : [];
  for (const p of players) {
    if (!p) continue;
    const s = Number(p.seat);
    if (!Number.isInteger(s) || s < 0 || s > 3 || seats[s]) continue;
    seats[s] = {
      seat: s,
      name: String(p.name || ownerName || `بازیکن ${s + 1}`).trim(),
      isBot: false,
      isAdmin: false,
      ws: p.ws || null,
    };
  }
  if (!seats[0]) {
    seats[0] = {
      seat: 0,
      name: ownerName,
      isBot: false,
      isAdmin: false,
      ws: creatorWs || null,
    };
  }
  const botSet = new Set(Array.isArray(defaultBotSeats) ? defaultBotSeats : []);
  let bi = 0;
  for (let s = 1; s < 4; s++) {
    if (seats[s]) continue;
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

  const occupiedHumanSeats = new Set(
    (Array.isArray(host.players) ? host.players : [])
      .map((p) => Number(p && p.seat))
      .filter((s) => Number.isInteger(s) && s >= 0 && s <= 3)
  );
  const explicitBots = opts.bots !== undefined && opts.bots !== null && opts.bots !== "";
  const rawBotCount = explicitBots ? Number(opts.bots) : Number(host.botCount ?? 3);
  const botCount = Math.max(0, Math.min(3, Number.isFinite(rawBotCount) ? rawBotCount : 3));
  const hadBotSeats = Array.isArray(host.botSeats) && host.botSeats.length > 0;
  let botSeats = hadBotSeats
    ? Array.from(new Set(host.botSeats.map((s) => Number(s)).filter((s) => s >= 1 && s <= 3 && !occupiedHumanSeats.has(s)))).sort((a, b) => a - b)
    : [];
  if (!botSeats.length && !hadBotSeats && botCount > 0) {
    const freeSeats = [1, 2, 3].filter((s) => !occupiedHumanSeats.has(s));
    botSeats = defaultBotSeatsForCount(botCount).filter((s) => freeSeats.includes(s));
    for (const s of freeSeats) {
      if (botSeats.length >= botCount) break;
      if (!botSeats.includes(s)) botSeats.push(s);
    }
    botSeats.sort((a, b) => a - b);
  }
  host.botSeats = botSeats;
  host.botCount = host.botSeats.length;

  if (!Array.isArray(host.botNames) || host.botNames.length < host.botSeats.length) {
    const cur = Array.isArray(host.botNames) ? host.botNames.slice() : [];
    const extra = pickRandomBotNames(host.botSeats.length - cur.length, host.hostName || name);
    host.botNames = cur.concat(extra);
  }

  const ownerName = String(host.owner || host.creator || name || host.hostName || "بازیکن").trim() || "بازیکن";
  if (!Array.isArray(host.players)) host.players = [];
  const existingCreator = host.players.find((p) => Number(p.seat) === 0);
  if (existingCreator) {
    if (ws) existingCreator.ws = ws;
    if (!existingCreator.name) existingCreator.name = ownerName;
    existingCreator.ready = true;
  } else if (ws) {
    host.players.unshift({ seat: 0, name: ownerName, ready: true, ws });
  } else if (!host.players.length) {
    host.players = [{ seat: 0, name: ownerName, ready: true, ws: null }];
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
    botMemory: { played: [], voids: [{}, {}, {}, {}] },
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

  for (const obs of host.observers || []) {
    if (obs && obs.ws) {
      send(obs.ws, {
        type: "MATCH_START",
        aiMode: true,
        roomId: room.id,
        hostCode: host.code,
        role: "observer",
        seat: -1,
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
