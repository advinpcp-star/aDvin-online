const http = require("http");
const fs = require("fs");
const path = require("path");
const { WebSocketServer } = require("ws");
const { createAiIsolatedMatch, computeBotSeats } = require("./ai_match_engine");

const PORT = Number(process.env.AI_PORT || process.env.PORT || 4010);
const SUITS = ["diamond", "heart", "spade", "club"];
const RANKS = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14];
const RANK_LABEL = { 11: "J", 12: "Q", 13: "K", 14: "A" };
const NARS_ORDER = { 2: 14, 3: 12, 4: 11, 5: 10, 6: 9, 7: 8, 8: 7, 9: 6, 10: 5, 11: 4, 12: 3, 13: 1, 14: 2 };
const TAK_NARS_ORDER = { 14: 14, 2: 13, 3: 12, 4: 11, 5: 10, 6: 9, 7: 8, 8: 7, 9: 6, 10: 5, 11: 4, 12: 3, 13: 1 };

const BOT_NAMES = ["بات ۱", "بات ۲", "بات ۳"];

function norm(s) {
  return String(s || "").trim().toLowerCase();
}

function powerOf(rule, rank) {
  if (rule === "nars") return NARS_ORDER[rank] || rank;
  if (rule === "tak_nars") return TAK_NARS_ORDER[rank] || rank;
  return rank;
}

function makeUniqueDeck() {
  const deck = [];
  for (const suit of SUITS) {
    for (const rank of RANKS) {
      deck.push({
        id: `${suit}_${rank}`,
        suit,
        rank,
        label: RANK_LABEL[rank] || String(rank),
      });
    }
  }
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function send(ws, obj) {
  if (!ws || ws.readyState !== 1) return;
  try {
    ws.send(JSON.stringify(obj));
  } catch (_) {}
}

function isBotSeat(seatObj) {
  return Boolean(seatObj && seatObj.isBot === true && !seatObj.isHuman);
}

const aiRooms = new Map();
const aiBotTimers = new Map();

function ensureDefaultAiRooms() {
  const defaults = [
    { id: "ai-room-1", name: "سالن AI ۱", maxPlayers: 16 },
    { id: "ai-room-2", name: "سالن AI ۲", maxPlayers: 16 },
  ];
  for (const d of defaults) {
    if (!aiRooms.has(d.id)) {
      aiRooms.set(d.id, {
        id: d.id,
        name: d.name,
        mode: "ai_flexible",
        isAiRoom: true,
        maxPlayers: d.maxPlayers,
        members: new Map(),
        hosts: new Map(),
      });
    }
  }
}

function getOrCreateAiRoom(roomId) {
  ensureDefaultAiRooms();
  const key = String(roomId || "ai-room-1").trim() || "ai-room-1";
  if (!aiRooms.has(key)) {
    aiRooms.set(key, {
      id: key,
      name: key,
      mode: "ai_flexible",
      isAiRoom: true,
      maxPlayers: 16,
      members: new Map(),
      hosts: new Map(),
    });
  }
  return aiRooms.get(key);
}

function serializeRooms() {
  ensureDefaultAiRooms();
  return Array.from(aiRooms.values()).map((r) => ({
    id: r.id,
    name: r.name,
    online: r.members.size,
    maxPlayers: r.maxPlayers,
    hostsCount: r.hosts.size,
    mode: "ai_flexible",
    isAiRoom: true,
  }));
}

function broadcastRooms() {
  const payload = { type: "AI_LOBBY_ROOMS", rooms: serializeRooms() };
  for (const r of aiRooms.values()) {
    for (const ws of r.members.keys()) send(ws, payload);
  }
}

function clearBotTimer(code) {
  const t = aiBotTimers.get(code);
  if (t) {
    clearTimeout(t);
    aiBotTimers.delete(code);
  }
}

function computePlayableIds(match, seat) {
  const hand = match.hands[seat] || [];
  if (!match.trick.length) return hand.map((c) => c.id);
  const leadSuit = match.trick[0].card.suit;
  const sameSuit = hand.filter((c) => c.suit === leadSuit);
  return (sameSuit.length ? sameSuit : hand).map((c) => c.id);
}

function serializeMatchForPlayer(room, host, seat) {
  const m = host.match;
  if (!m) return null;
  return {
    mode: m.mode,
    coopMode: m.coopMode,
    botCount: m.botCount,
    botSeats: m.botSeats,
    phase: m.phase,
    targetScore: m.targetScore,
    turnSec: m.turnSec,
    specials: m.specials,
    rule: m.rule,
    trump: m.trump,
    hakem: m.hakem,
    turn: m.turn,
    teamA: m.teamA,
    teamB: m.teamB,
    tricksA: m.tricksA,
    tricksB: m.tricksB,
    tricksP: m.tricksP,
    totalTricksP: m.totalTricksP,
    seats: (m.seats || []).map((s) => ({
      ...s,
      ws: undefined,
      placedByHost: true,
    })),
    trick: m.trick,
    myHand: seat >= 0 ? (m.hands[seat] || []) : [],
    playableIds: seat >= 0 && m.phase === "playing" && m.turn === seat ? computePlayableIds(m, seat) : [],
    statusText: m.statusText,
    winnerTeam: m.winnerTeam || null,
    isAiMatch: true,
  };
}

function broadcastAiMatch(room, host) {
  if (!host || !host.match) return;
  for (const p of host.players || []) {
    if (!p.ws || p.ws.readyState !== 1) continue;
    send(p.ws, {
      type: "MATCH_STATE",
      mode: host.match.mode,
      coopMode: host.match.coopMode,
      botCount: host.match.botCount,
      roomId: room.id,
      hostCode: host.code,
      role: "player",
      mySeat: p.seat,
      team: p.seat % 2 === 0 ? "A" : "B",
      state: serializeMatchForPlayer(room, host, p.seat),
    });
  }
}

function createAiHost(room, ownerName, opts = {}) {
  const code = String(Math.floor(100000 + Math.random() * 900000));
  const bots = Math.max(1, Math.min(3, Number(opts.bots ?? opts.botCount ?? 3)));
  const botSeats = computeBotSeats(bots);
  const targetScore = [3, 5, 7].includes(Number(opts.targetScore)) ? Number(opts.targetScore) : 7;
  const turnSec = Math.max(10, Math.min(120, Number(opts.turnSec || 30)));
  const specials = {
    normal: opts.normal !== false,
    nars: opts.nars !== false,
    tak_nars: opts.tak_nars !== false,
    saras: opts.saras !== false,
  };

  const host = {
    code,
    roomId: room.id,
    owner: String(ownerName || "بازیکن").trim() || "بازیکن",
    botCount: bots,
    botSeats,
    coopMode: bots === 2,
    targetScore,
    turnSec,
    specials,
    isAiHost: true,
    players: [],
    match: null,
    createdAt: Date.now(),
  };

  room.hosts.set(code, host);
  return host;
}

function hostPlaceHumanInSeat(room, host, ws, playerName, preferredSeat = null) {
  const cleanName = String(playerName || "بازیکن").trim() || "بازیکن";
  const botSeats = Array.isArray(host.botSeats) && host.botSeats.length
    ? host.botSeats
    : computeBotSeats(host.botCount || 3);
  const botSet = new Set(botSeats);
  const humanOrder = [0, 1, 2, 3].filter((s) => !botSet.has(s));

  host.players = Array.isArray(host.players) ? host.players : [];
  let existing = host.players.find(
    (p) => p.ws === ws || (p.name && norm(p.name) === norm(cleanName))
  );

  let targetSeat = existing && !botSet.has(Number(existing.seat)) ? Number(existing.seat) : null;
  if (targetSeat === null || Number.isNaN(targetSeat)) {
    if (preferredSeat !== null && humanOrder.includes(Number(preferredSeat))) {
      const taken = host.players.some((p) => Number(p.seat) === Number(preferredSeat) && p.ws && p.ws !== ws && p.ws.readyState === 1);
      targetSeat = taken ? (humanOrder.find((s) => !host.players.some((p) => Number(p.seat) === s && p.ws && p.ws.readyState === 1)) ?? humanOrder[0]) : Number(preferredSeat);
    } else {
      targetSeat = humanOrder.find((s) => !host.players.some((p) => Number(p.seat) === s && p.ws && p.ws.readyState === 1)) ?? 0;
    }
  }

  host.players = host.players.filter(
    (p) => p.ws !== ws && (!p.name || norm(p.name) !== norm(cleanName) || Number(p.seat) === targetSeat)
  );

  const entry = {
    seat: targetSeat,
    team: targetSeat % 2 === 0 ? "A" : "B",
    name: cleanName,
    ready: true,
    isHuman: true,
    placedByHost: true,
    ws,
  };
  const idx = host.players.findIndex((p) => Number(p.seat) === targetSeat);
  if (idx >= 0) host.players[idx] = entry;
  else host.players.push(entry);

  if (host.match && Array.isArray(host.match.seats) && host.match.seats[targetSeat]) {
    const s = host.match.seats[targetSeat];
    s.name = cleanName;
    s.ws = ws;
    s.isBot = false;
    s.isHuman = true;
    s.isAi = false;
    s.slotType = "human";
    s.placedByHost = true;
    s.waitingForPartner = false;
  }

  return targetSeat;
}

function startAiMatch(room, host, ws, playerName) {
  const cleanName = String(playerName || host.owner || "بازیکن").trim() || "بازیکن";
  host.owner = cleanName;
  const bots = Math.max(1, Math.min(3, Number(host.botCount || 3)));

  host.match = createAiIsolatedMatch(
    room,
    host,
    ws,
    cleanName,
    {
      bots,
      targetScore: host.targetScore || 7,
      turnSec: host.turnSec || 30,
      specials: host.specials,
      makeUniqueDeck,
      powerOf,
      botNames: BOT_NAMES,
    },
    {
      makeUniqueDeck,
      powerOf,
      cancelHostCleanup: () => {},
      clearMatchTimer: (m) => { if (m && m.botTimer) clearTimeout(m.botTimer); },
      broadcastMatchState: (r, h) => broadcastAiMatch(r, h),
      broadcastRoomState: () => broadcastRooms(),
      send,
    }
  );

  scheduleAiBotTurn(room, host);
}

function trickWinnerSeat(match) {
  const rule = match.rule || "normal";
  const trump = match.trump;
  const leadSuit = match.trick[0].card.suit;
  const noCut = rule === "nars" || rule === "tak_nars" || rule === "saras";

  let win = match.trick[0];
  for (let i = 1; i < match.trick.length; i++) {
    const cur = match.trick[i];
    if (noCut) {
      if (cur.card.suit === leadSuit && (win.card.suit !== leadSuit || powerOf(rule, cur.card.rank) > powerOf(rule, win.card.rank))) {
        win = cur;
      }
    } else {
      const curT = cur.card.suit === trump;
      const winT = win.card.suit === trump;
      if (curT && !winT) win = cur;
      else if (!curT && winT) {}
      else if (cur.card.suit === win.card.suit && powerOf(rule, cur.card.rank) > powerOf(rule, win.card.rank)) {
        win = cur;
      }
    }
  }
  return win.player;
}

function applyAiTrumpPick(room, host, seat, rule, suit) {
  const m = host.match;
  if (!m || m.phase !== "trump") return;
  if (isBotSeat(m.seats[seat])) return;
  if (m.hakem !== seat && !isBotSeat(m.seats[m.hakem])) return;

  const validRule = ["normal", "nars", "tak_nars", "saras"].includes(rule) ? rule : "normal";
  if (validRule === "normal" && !m.specials.normal) return;
  if (validRule === "nars" && !m.specials.nars) return;
  if (validRule === "tak_nars" && !m.specials.tak_nars) return;
  if (validRule === "saras" && !m.specials.saras) return;

  m.hakem = seat;
  m.rule = validRule;
  m.trump = validRule === "normal" && SUITS.includes(suit) ? suit : "spade";

  for (let i = 0; i < 4; i++) {
    const extra = m.deckRest.splice(0, 8);
    m.hands[i] = m.hands[i].concat(extra).sort((a, b) =>
      (SUITS.indexOf(a.suit) - SUITS.indexOf(b.suit)) || (powerOf(m.rule, a.rank) - powerOf(m.rule, b.rank))
    );
  }

  m.phase = "playing";
  m.turn = m.hakem;
  m.statusText = `نوبت ${m.seats[m.turn]?.name || "بازیکن"}`;
  broadcastAiMatch(room, host);
  scheduleAiBotTurn(room, host);
}

function applyAiPlayCard(room, host, seat, cardId) {
  const m = host.match;
  if (!m || m.phase !== "playing" || m.turn !== seat) return;
  const hand = m.hands[seat] || [];
  const idx = hand.findIndex((c) => c.id === cardId);
  if (idx === -1) return;

  const playable = computePlayableIds(m, seat);
  if (!playable.includes(cardId)) return;

  const [card] = hand.splice(idx, 1);
  m.trick.push({ player: seat, card });

  if (m.trick.length < 4) {
    m.turn = (seat + 1) % 4;
    m.statusText = `نوبت ${m.seats[m.turn]?.name || "بازیکن"}`;
    broadcastAiMatch(room, host);
    scheduleAiBotTurn(room, host);
    return;
  }

  const winSeat = trickWinnerSeat(m);
  m.tricksP[winSeat] = (m.tricksP[winSeat] || 0) + 1;
  m.totalTricksP[winSeat] = (m.totalTricksP[winSeat] || 0) + 1;
  if (winSeat % 2 === 0) m.tricksA += 1;
  else m.tricksB += 1;

  broadcastAiMatch(room, host);
  clearBotTimer(host.code);

  const timer = setTimeout(() => {
    if (!host.match || host.match !== m) return;
    m.trick = [];

    if (m.tricksA >= 7 || m.tricksB >= 7) {
      const hakemTeam = m.hakem % 2 === 0 ? "A" : "B";
      const trickWinnerTeam = m.tricksA >= 7 ? "A" : "B";
      let pts = 1;
      if (trickWinnerTeam === hakemTeam) {
        pts = (hakemTeam === "A" ? m.tricksB : m.tricksA) === 0 ? 2 : 1;
      } else {
        pts = (hakemTeam === "A" ? m.tricksA : m.tricksB) === 0 ? 3 : 2;
      }
      if (trickWinnerTeam === "A") m.teamA += pts;
      else m.teamB += pts;

      if (m.teamA >= m.targetScore || m.teamB >= m.targetScore) {
        m.phase = "ended";
        m.winnerTeam = m.teamA >= m.targetScore ? "A" : "B";
        m.statusText = m.winnerTeam === "A" ? "تیم شما برنده شد!" : "تیم بات‌ها برنده شد!";
        broadcastAiMatch(room, host);
        return;
      }

      const prevHakem = m.hakem;
      const nextHakem = trickWinnerTeam === hakemTeam ? prevHakem : (prevHakem + 1) % 4;
      const deck = makeUniqueDeck();
      m.hands = [deck.splice(0, 5), deck.splice(0, 5), deck.splice(0, 5), deck.splice(0, 5)];
      m.deckRest = deck;
      m.tricksA = 0;
      m.tricksB = 0;
      m.tricksP = [0, 0, 0, 0];
      m.hakem = nextHakem;
      m.turn = nextHakem;
      m.phase = "trump";
      m.rule = "normal";
      m.trump = null;
      m.statusText = isBotSeat(m.seats[nextHakem])
        ? "بات در حال انتخاب حکم است..."
        : `${m.seats[nextHakem]?.name || "بازیکن"} حکم را انتخاب کنید`;
      broadcastAiMatch(room, host);
      scheduleAiBotTurn(room, host);
      return;
    }

    m.turn = winSeat;
    m.statusText = `نوبت ${m.seats[winSeat]?.name || "بازیکن"}`;
    broadcastAiMatch(room, host);
    scheduleAiBotTurn(room, host);
  }, 850);

  aiBotTimers.set(host.code, timer);
}

function scheduleAiBotTurn(room, host) {
  clearBotTimer(host.code);
  const m = host.match;
  if (!m) return;

  if (m.phase === "trump") {
    const hakemSeat = m.seats[m.hakem];
    if (isBotSeat(hakemSeat)) {
      const t = setTimeout(() => {
        const suit = SUITS[Math.floor(Math.random() * SUITS.length)];
        m.rule = "normal";
        m.trump = suit;
        for (let i = 0; i < 4; i++) {
          const extra = m.deckRest.splice(0, 8);
          m.hands[i] = m.hands[i].concat(extra).sort((a, b) =>
            (SUITS.indexOf(a.suit) - SUITS.indexOf(b.suit)) || (powerOf(m.rule, a.rank) - powerOf(m.rule, b.rank))
          );
        }
        m.phase = "playing";
        m.turn = m.hakem;
        m.statusText = `نوبت ${m.seats[m.turn]?.name || "بازیکن"}`;
        broadcastAiMatch(room, host);
        scheduleAiBotTurn(room, host);
      }, 600);
      aiBotTimers.set(host.code, t);
    }
    return;
  }

  if (m.phase === "playing") {
    const curSeat = m.seats[m.turn];
    if (isBotSeat(curSeat)) {
      const t = setTimeout(() => {
        const playable = computePlayableIds(m, m.turn);
        const cardId = playable[0];
        if (cardId) applyAiPlayCard(room, host, m.turn, cardId);
      }, 450);
      aiBotTimers.set(host.code, t);
    }
  }
}

const server = http.createServer((req, res) => {
  const urlPath = (req.url || "/").split("?")[0];
  if (urlPath === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ ok: true, mode: "ai-flexible-1-2-3-bots", rooms: serializeRooms() }));
  }
  if (urlPath === "/ai-rooms") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ rooms: serializeRooms() }));
  }

  const fileMap = {
    "/": "host_ai.html",
    "/host_ai.html": "host_ai.html",
    "/hokm_ai.html": "hokm_ai.html",
  };
  const targetFile = fileMap[urlPath];
  if (targetFile) {
    const fullPath = path.join(__dirname, targetFile);
    if (fs.existsSync(fullPath)) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return fs.createReadStream(fullPath).pipe(res);
    }
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("AI Server: Not Found");
});

const wss = new WebSocketServer({ server });

wss.on("connection", (ws) => {
  ensureDefaultAiRooms();
  const defaultRoom = getOrCreateAiRoom("ai-room-1");
  defaultRoom.members.set(ws, { name: "بازیکن", hostCode: "", seat: 0 });
  send(ws, { type: "AI_LOBBY_ROOMS", rooms: serializeRooms() });

  ws.on("message", (raw) => {
    let msg;
    try { msg = JSON.parse(String(raw || "")); } catch (_) { return; }
    if (!msg || !msg.type) return;

    const room = getOrCreateAiRoom(msg.roomId || "ai-room-1");
    let member = room.members.get(ws);
    if (!member) {
      member = { name: String(msg.name || "بازیکن").trim() || "بازیکن", hostCode: "", seat: 0 };
      room.members.set(ws, member);
    }
    if (msg.name) member.name = String(msg.name).trim() || member.name;

    if (msg.type === "ENTER_ROOM") {
      room.members.set(ws, member);
      send(ws, {
        type: "ROOM_STATE",
        roomId: room.id,
        roomName: room.name,
        mode: "ai_flexible",
        hosts: Array.from(room.hosts.values()).map((h) => ({
          code: h.code,
          owner: h.owner,
          botCount: h.botCount,
          botSeats: h.botSeats,
          targetScore: h.targetScore,
          turnSec: h.turnSec,
          isAiHost: true,
        })),
      });
      broadcastRooms();
      return;
    }

    if (msg.type === "CREATE_AI_HOST" || msg.type === "CREATE_HOST") {
      const host = createAiHost(room, member.name, msg);
      member.hostCode = host.code;
      member.seat = 0;
      startAiMatch(room, host, ws, member.name);
      send(ws, { type: "HOST_CREATED", roomId: room.id, code: host.code, botCount: host.botCount, host });
      return;
    }

    if (msg.type === "JOIN_HOST" || msg.type === "SYNC_MATCH") {
      const code = String(msg.code || msg.hostCode || member.hostCode || "").trim();
      let host = room.hosts.get(code);
      if (!host && code) {
        host = createAiHost(room, member.name, msg);
        host.code = code;
        room.hosts.set(code, host);
      }
      if (!host) return send(ws, { type: "ERROR", message: "میز AI پیدا نشد." });
      member.hostCode = host.code;

      const preferredSeat = (msg.seat >= 0 && msg.seat <= 3) ? Number(msg.seat) : null;
      if (!host.match) {
        startAiMatch(room, host, ws, member.name);
        member.seat = hostPlaceHumanInSeat(room, host, ws, member.name, preferredSeat ?? 0);
        broadcastAiMatch(room, host);
      } else {
        member.seat = hostPlaceHumanInSeat(room, host, ws, member.name, preferredSeat);
        broadcastAiMatch(room, host);
      }
      return;
    }

    if (msg.type === "MATCH_ACTION") {
      const code = String(msg.hostCode || member.hostCode || "").trim();
      const host = room.hosts.get(code);
      if (!host || !host.match) return;
      const seat = Number(member.seat ?? 0);
      const action = msg.action || {};
      if (action.type === "pick_trump") {
        applyAiTrumpPick(room, host, seat, action.rule, action.suit);
      } else if (action.type === "play_card") {
        applyAiPlayCard(room, host, seat, action.cardId);
      } else if (action.type === "new_match") {
        startAiMatch(room, host, ws, member.name);
      }
      return;
    }

    if (msg.type === "GAME_CHAT") {
      const code = String(msg.hostCode || member.hostCode || "").trim();
      const host = room.hosts.get(code);
      if (!host) return;
      const payload = {
        type: "GAME_CHAT",
        roomId: room.id,
        hostCode: host.code,
        from: member.name,
        text: String(msg.text || "").slice(0, 240),
        seat: Number(member.seat ?? 0),
      };
      for (const p of host.players || []) send(p.ws, payload);
    }
  });

  ws.on("close", () => {
    for (const r of aiRooms.values()) {
      r.members.delete(ws);
    }
    broadcastRooms();
  });
});

server.listen(PORT, () => {
  ensureDefaultAiRooms();
  console.log(`Flexible AI Server (1/2/3 bots) listening on port ${PORT}`);
});
