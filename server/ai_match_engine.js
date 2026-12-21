// Flexible AI / Co-op Room Match Engine (supports 1, 2, or 3 bots)
// bots=3 -> Solo AI (seat 0 human; seats 1,2,3 bots)
// bots=2 -> Co-op Team A (seats 0,2 humans; seats 1,3 bots)
// bots=1 -> 3 humans + 1 bot (seat 3 bot, or seats 0,1,2 humans)

function isAiRoomObj(room) {
  if (!room) return false;
  return Boolean(room.isAiRoom) || /\b(ai|coop|co-op)\b/i.test(String(room.id || "") + " " + String(room.name || ""));
}

function ensureAiHostStore(room) {
  if (!room.aiHosts) room.aiHosts = new Map();
  return room.aiHosts;
}

function computeBotSeats(botsCount) {
  const n = Math.max(1, Math.min(3, Number(botsCount || 3)));
  if (n === 3) return [1, 2, 3]; // Solo vs 3 bots
  if (n === 2) return [1, 3];    // Co-op: seats 0 & 2 humans, seats 1 & 3 bots
  return [3];                   // 3 humans + 1 bot
}

function buildFlexibleSeats(host, creatorName, creatorWs, botNames, opts = {}) {
  const botsCount = Math.max(1, Math.min(3, Number(opts.bots || host.botCount || 3)));
  const botSeatSet = new Set(computeBotSeats(botsCount));
  const ownerName = String(creatorName || host.owner || host.hostName || "بازیکن").trim() || "بازیکن";
  const partnerMap = opts.humanPlayers || {}; // seat -> { name, ws }
  const defaultBotNames = ["بات ۱", "بات ۲", "بات ۳"];

  const seats = [];
  let bi = 0;
  for (let s = 0; s < 4; s++) {
    const team = s % 2 === 0 ? "A" : "B";
    if (s === 0) {
      seats.push({
        seat: 0,
        team,
        name: ownerName,
        isBot: false,
        isHuman: true,
        isAi: false,
        slotType: "human",
        placedByHost: true,
        ws: creatorWs || null,
      });
    } else if (botSeatSet.has(s)) {
      const bName = (Array.isArray(botNames) && botNames[bi]) || defaultBotNames[bi] || `بات ${s}`;
      bi++;
      seats.push({
        seat: s,
        team,
        name: bName,
        isBot: true,
        isHuman: false,
        isAi: true,
        slotType: "ai_bot",
        placedByHost: true,
        ws: null,
      });
    } else {
      const hp = partnerMap[s];
      seats.push({
        seat: s,
        team,
        name: hp && hp.name ? hp.name : `صندلی بازیکن ${s + 1} (منتظر)`,
        isBot: false,
        isHuman: true,
        isAi: false,
        slotType: "human",
        placedByHost: true,
        ws: hp ? hp.ws : null,
        waitingForPartner: !(hp && hp.ws),
      });
    }
  }
  return seats;
}

function createAiIsolatedMatch(room, host, ws, name, opts = {}, helpers = {}) {
  const safeRoom = room || { id: host?.roomId || "ai-room-1" };
  const safeHelpers = helpers || {};
  const makeUniqueDeck = safeHelpers.makeUniqueDeck || opts.makeUniqueDeck;
  const powerOf = safeHelpers.powerOf || opts.powerOf || ((_, r) => r);
  const cancelHostCleanup = safeHelpers.cancelHostCleanup || (() => {});
  const clearMatchTimer = safeHelpers.clearMatchTimer || ((m) => { if (m && m.botTimer) clearTimeout(m.botTimer); });
  const broadcastMatchState = safeHelpers.broadcastMatchState || (() => {});
  const broadcastRoomState = safeHelpers.broadcastRoomState || (() => {});
  const send = safeHelpers.send || ((w, obj) => {
    if (w && w.readyState === 1) {
      try { w.send(JSON.stringify(obj)); } catch (_) {}
    }
  });

  if (typeof makeUniqueDeck !== "function") {
    throw new Error("makeUniqueDeck helper is required for createAiIsolatedMatch");
  }

  cancelHostCleanup(safeRoom, host.code);

  const botsCount = Math.max(1, Math.min(3, Number(opts.bots ?? opts.botCount ?? host.botCount ?? 3)));
  const botSeats = computeBotSeats(botsCount);
  host.isAiHost = true;
  host.botCount = botsCount;
  host.botSeats = botSeats;
  host.gameMode = botsCount === 3 ? "solo_ai" : botsCount === 2 ? "coop" : "mixed_ai";
  host.coopMode = botsCount === 2;

  const botNames = Array.isArray(opts.botNames) && opts.botNames.length >= botsCount
    ? opts.botNames.slice(0, botsCount)
    : ["بات ۱", "بات ۲", "بات ۳"].slice(0, botsCount);
  host.botNames = botNames;

  const ownerName = String(name || host.owner || host.hostName || "بازیکن").trim() || "بازیکن";
  const humanPlayers = {};
  const players = [];

  players.push({
    seat: 0,
    team: "A",
    name: ownerName,
    ready: true,
    isHuman: true,
    ws: ws || null,
  });
  humanPlayers[0] = { name: ownerName, ws: ws || null };

  for (const p of host.players || []) {
    const s = Number(p.seat);
    if (s > 0 && s < 4 && !botSeats.includes(s) && p.ws) {
      players.push({
        seat: s,
        team: s % 2 === 0 ? "A" : "B",
        name: p.name || `بازیکن ${s + 1}`,
        ready: true,
        isHuman: true,
        ws: p.ws,
      });
      humanPlayers[s] = { name: p.name || `بازیکن ${s + 1}`, ws: p.ws };
    }
  }
  host.players = players;

  const targetScore = [3, 5, 7].includes(Number(opts.targetScore)) ? Number(opts.targetScore) : 7;
  const turnSec = Math.max(5, Math.min(120, Number(opts.turnSec) || 30));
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
  const seats = buildFlexibleSeats(host, ownerName, ws, botNames, { bots: botsCount, humanPlayers });

  const match = {
    roomId: safeRoom.id,
    hostCode: host.code,
    mode: host.gameMode,
    coopMode: botsCount === 2,
    botCount: botsCount,
    botSeats,
    isAiMatch: true,
    hostManagedSeats: true,
    targetScore,
    turnSec,
    turnDeadline: 0,
    specials,
    seats,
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
    statusText: botsCount === 3
      ? `تک‌نفره با ۳ بات آماده است؛ ${ownerName} حکم را انتخاب کنید`
      : botsCount === 2
        ? `Co-op (۲ بات) آماده است؛ ${ownerName} حکم را انتخاب کنید`
        : `میز با ۱ بات آماده است؛ ${ownerName} حکم را انتخاب کنید`,
    botTimer: null,
    cancelVotes: new Set(),
  };

  clearMatchTimer(host.match);
  host.match = match;

  for (const p of host.players || []) {
    if (p && p.ws) {
      send(p.ws, {
        type: "MATCH_START",
        mode: host.gameMode,
        coopMode: botsCount === 2,
        aiMode: true,
        roomId: safeRoom.id,
        hostCode: host.code,
        role: "player",
        seat: Number(p.seat ?? 0),
        bots: botsCount,
        botSeats,
        aiNames: botNames,
        targetScore,
        turnSec,
        specials,
      });
    }
  }

  broadcastMatchState(safeRoom, host);
  broadcastRoomState(safeRoom);
  return match;
}

module.exports = {
  isAiRoomObj,
  ensureAiHostStore,
  computeBotSeats,
  buildFlexibleSeats,
  buildAiSeats: buildFlexibleSeats,
  createAiIsolatedMatch,
};
