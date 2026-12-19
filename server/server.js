const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const WebSocket = require("ws");

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.resolve(__dirname, "..", "public");
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, "data");
const USERS_FILE = path.join(DATA_DIR, "users.json");

const ADMIN_USERS = new Set(
  String(process.env.ADMIN_USERS || "advin,kamyar,admin")
    .split(",")
    .map((u) => u.trim().toLowerCase())
    .filter(Boolean)
);

const BOT_NAME_POOL = [
  "Ali Bot",
  "Nova Bot",
  "Rex Bot",
  "Zed Bot",
  "Kilo Bot",
  "Vex Bot",
  "بات آوا",
  "بات دارا",
  "بات سام",
  "بات رها",
  "بات نیما",
  "بات آرش",
];

function pickRandomBotNames(count = 3, excludeName = "") {
  const safeCount = Math.max(0, Math.min(3, Number(count) || 0));
  if (safeCount === 0) return [];
  const ex = String(excludeName || "").trim().toLowerCase();
  const pool = BOT_NAME_POOL.filter((n) => n.toLowerCase() !== ex);
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, safeCount);
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
};

const DEFAULT_ROOMS = [
  { id: "Iran Room 01", name: "Iran Room 01", continent: "Asia", subregion: "Middle East", country: "Iran", maxPlayers: 12, isAiRoom: false },
  { id: "Iran Room 02", name: "Iran Room 02", continent: "Asia", subregion: "Middle East", country: "Iran", maxPlayers: 12, isAiRoom: false },
  { id: "Tehran VIP 01", name: "Tehran VIP 01", continent: "Asia", subregion: "Middle East", country: "Iran", maxPlayers: 12, isAiRoom: false },
  { id: "Iran AI 01", name: "Iran AI 01", continent: "Asia", subregion: "Middle East", country: "Iran", maxPlayers: 48, isAiRoom: true },

  { id: "Dubai Hokm 01", name: "Dubai Hokm 01", continent: "Asia", subregion: "Middle East", country: "UAE", maxPlayers: 12, isAiRoom: false },
  { id: "UAE AI 01", name: "UAE AI 01", continent: "Asia", subregion: "Middle East", country: "UAE", maxPlayers: 48, isAiRoom: true },

  { id: "Tokyo Room 01", name: "Tokyo Room 01", continent: "Asia", subregion: "East Asia", country: "Japan", maxPlayers: 12, isAiRoom: false },
  { id: "Japan AI 01", name: "Japan AI 01", continent: "Asia", subregion: "East Asia", country: "Japan", maxPlayers: 48, isAiRoom: true },

  { id: "Germany Room 01", name: "Germany Room 01", continent: "Europe", subregion: "Central & West", country: "Germany", maxPlayers: 12, isAiRoom: false },
  { id: "Berlin VIP 01", name: "Berlin VIP 01", continent: "Europe", subregion: "Central & West", country: "Germany", maxPlayers: 12, isAiRoom: false },
  { id: "Germany AI 01", name: "Germany AI 01", continent: "Europe", subregion: "Central & West", country: "Germany", maxPlayers: 48, isAiRoom: true },

  { id: "France Room 01", name: "France Room 01", continent: "Europe", subregion: "Central & West", country: "France", maxPlayers: 12, isAiRoom: false },
  { id: "France AI 01", name: "France AI 01", continent: "Europe", subregion: "Central & West", country: "France", maxPlayers: 48, isAiRoom: true },

  { id: "London Room 01", name: "London Room 01", continent: "Europe", subregion: "Central & West", country: "UK", maxPlayers: 12, isAiRoom: false },
  { id: "UK AI 01", name: "UK AI 01", continent: "Europe", subregion: "Central & West", country: "UK", maxPlayers: 48, isAiRoom: true },

  { id: "USA Room 01", name: "USA Room 01", continent: "Americas", subregion: "North America", country: "USA", maxPlayers: 12, isAiRoom: false },
  { id: "USA AI 01", name: "USA AI 01", continent: "Americas", subregion: "North America", country: "USA", maxPlayers: 48, isAiRoom: true },

  { id: "Canada Room 01", name: "Canada Room 01", continent: "Americas", subregion: "North America", country: "Canada", maxPlayers: 12, isAiRoom: false },
  { id: "Canada AI 01", name: "Canada AI 01", continent: "Americas", subregion: "North America", country: "Canada", maxPlayers: 48, isAiRoom: true },
];

const rooms = new Map();
const sessions = new Map();

function clampRoomCapacity(val, fallback = 12) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(48, Math.max(4, Math.round(n)));
}

function clampHostCapacity(val, fallback = 4) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(8, Math.max(2, Math.round(n)));
}

function initDefaultRooms() {
  for (const cfg of DEFAULT_ROOMS) {
    if (!rooms.has(cfg.id)) {
      rooms.set(cfg.id, {
        id: cfg.id,
        name: cfg.name,
        continent: cfg.continent,
        subregion: cfg.subregion,
        country: cfg.country,
        maxPlayers: cfg.maxPlayers,
        isAiRoom: Boolean(cfg.isAiRoom),
        members: new Map(),
        hosts: new Map(),
      });
    }
  }
}

initDefaultRooms();

function ensureUsersStore() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(USERS_FILE)) {
    fs.writeFileSync(USERS_FILE, JSON.stringify({ users: {} }, null, 2), "utf8");
  }
}

function loadUsers() {
  ensureUsersStore();
  try {
    const parsed = JSON.parse(fs.readFileSync(USERS_FILE, "utf8"));
    return parsed && typeof parsed.users === "object" ? parsed.users : {};
  } catch {
    return {};
  }
}

function saveUsers(users) {
  ensureUsersStore();
  const tmpFile = `${USERS_FILE}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify({ users }, null, 2), "utf8");
  fs.renameSync(tmpFile, USERS_FILE);
}

function normalizeUserKey(username) {
  return String(username || "").trim().toLowerCase();
}

function isAdminUser(username) {
  return ADMIN_USERS.has(normalizeUserKey(username));
}

function normalizeAnswer(ans) {
  return String(ans || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function hashSecret(secret) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(String(secret), salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

function verifySecret(secret, stored) {
  if (typeof stored !== "string" || !stored.includes(":")) return false;
  const [salt, expectedHex] = stored.split(":");
  const actualBuf = crypto.scryptSync(String(secret), salt, 64);
  const expectedBuf = Buffer.from(expectedHex, "hex");
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function issueToken(username) {
  const token = crypto.randomBytes(32).toString("hex");
  sessions.set(token, { username, createdAt: Date.now() });
  return token;
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    let aborted = false;

    req.on("data", (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > maxBytes) {
        aborted = true;
        reject(new Error("BODY_TOO_LARGE"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (aborted) return;
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("INVALID_JSON"));
      }
    });

    req.on("error", (err) => {
      if (!aborted) reject(err);
    });
  });
}

function getBearerToken(req) {
  const auth = String(req.headers.authorization || "");
  if (!auth.startsWith("Bearer ")) return "";
  return auth.slice(7).trim();
}

async function handleApiRoute(req, res, urlPath) {
  if (req.method === "GET" && urlPath === "/api/me") {
    const token = getBearerToken(req);
    const sess = sessions.get(token);
    if (!sess) {
      return sendJson(res, 401, { error: "نشست معتبر نیست." });
    }
    return sendJson(res, 200, {
      username: sess.username,
      isAdmin: isAdminUser(sess.username),
    });
  }

  if (req.method !== "POST") {
    return sendJson(res, 405, { error: "متد مجاز نیست." });
  }

  if (urlPath === "/api/logout") {
    const token = getBearerToken(req);
    if (token) sessions.delete(token);
    return sendJson(res, 200, { ok: true });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    if (err.message === "BODY_TOO_LARGE") {
      return sendJson(res, 413, { error: "حجم درخواست بیش از حد مجاز است." });
    }
    return sendJson(res, 400, { error: "فرمت JSON نامعتبر است." });
  }

  if (urlPath === "/api/register") {
    const username = String(body?.username || "").trim();
    const password = String(body?.password || "");
    const answers = Array.isArray(body?.answers) ? body.answers : [];

    if (username.length < 2 || username.length > 20) {
      return sendJson(res, 400, { error: "نام کاربری باید بین ۲ تا ۲۰ کاراکتر باشد." });
    }
    if (password.length < 4) {
      return sendJson(res, 400, { error: "رمز عبور باید حداقل ۴ کاراکتر باشد." });
    }

    const normAnswers = answers.slice(0, 3).map(normalizeAnswer);
    if (normAnswers.length < 3 || normAnswers.some((a) => a.length < 1)) {
      return sendJson(res, 400, { error: "هر ۳ سوال امنیتی را باید جواب بدهید." });
    }

    const users = loadUsers();
    const key = normalizeUserKey(username);
    if (users[key]) {
      return sendJson(res, 409, { error: "این نام کاربری قبلاً ثبت شده است." });
    }

    users[key] = {
      username,
      passwordHash: hashSecret(password),
      answerHashes: normAnswers.map(hashSecret),
      failedRecoveries: 0,
      lockUntil: 0,
      createdAt: new Date().toISOString(),
    };
    saveUsers(users);

    const token = issueToken(username);
    return sendJson(res, 201, { username, token, isAdmin: isAdminUser(username) });
  }

  if (urlPath === "/api/login") {
    const usernameInput = String(body?.username || "").trim();
    const password = String(body?.password || "");
    const key = normalizeUserKey(usernameInput);

    const users = loadUsers();
    const user = users[key];
    if (!user || !verifySecret(password, user.passwordHash)) {
      return sendJson(res, 401, { error: "نام کاربری یا رمز عبور اشتباه است." });
    }

    const token = issueToken(user.username);
    return sendJson(res, 200, {
      username: user.username,
      token,
      isAdmin: isAdminUser(user.username),
    });
  }

  if (urlPath === "/api/recover") {
    const usernameInput = String(body?.username || "").trim();
    const answers = Array.isArray(body?.answers) ? body.answers : [];
    const newPassword = String(body?.newPassword || "");
    const key = normalizeUserKey(usernameInput);

    if (newPassword.length < 4) {
      return sendJson(res, 400, { error: "رمز عبور جدید باید حداقل ۴ کاراکتر باشد." });
    }

    const users = loadUsers();
    const user = users[key];
    if (!user || !Array.isArray(user.answerHashes) || user.answerHashes.length < 3) {
      return sendJson(res, 404, { error: "اکانت یا سوال‌های امنیتی یافت نشد." });
    }

    const now = Date.now();
    if (user.lockUntil && now < user.lockUntil) {
      return sendJson(res, 429, { error: "تلاش‌های ناموفق زیاد بود؛ چند دقیقه دیگر امتحان کنید." });
    }

    const normAnswers = answers.slice(0, 3).map(normalizeAnswer);
    const allMatch =
      normAnswers.length === 3 &&
      normAnswers.every((ans, i) => verifySecret(ans, user.answerHashes[i]));

    if (!allMatch) {
      user.failedRecoveries = (user.failedRecoveries || 0) + 1;
      if (user.failedRecoveries >= 5) {
        user.lockUntil = now + 10 * 60 * 1000;
        user.failedRecoveries = 0;
      }
      saveUsers(users);
      return sendJson(res, 401, { error: "جواب یک یا چند سوال امنیتی اشتباه است." });
    }

    user.passwordHash = hashSecret(newPassword);
    user.failedRecoveries = 0;
    user.lockUntil = 0;
    saveUsers(users);

    for (const [tok, sess] of sessions.entries()) {
      if (normalizeUserKey(sess.username) === key) sessions.delete(tok);
    }

    return sendJson(res, 200, { ok: true });
  }

  return sendJson(res, 404, { error: "مسیر پیدا نشد." });
}

function serveStaticFile(reqPath, res) {
  let cleanPath;
  try {
    cleanPath = decodeURIComponent((reqPath || "/").split("?")[0]);
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Bad Request");
    return;
  }

  const targetRel = cleanPath === "/" ? "index.html" : cleanPath.replace(/^\/+/, "");
  const filePath = path.resolve(PUBLIC_DIR, targetRel);

  if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== PUBLIC_DIR) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Forbidden");
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || "application/octet-stream";
    res.writeHead(200, { "Content-Type": contentType });
    fs.createReadStream(filePath).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || "/").split("?")[0];

  if (urlPath === "/health") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size }));
    return;
  }

  if (urlPath === "/status") {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("aDvin Online WebSocket Server is running");
    return;
  }

  if (urlPath.startsWith("/api/")) {
    await handleApiRoute(req, res, urlPath);
    return;
  }

  serveStaticFile(req.url, res);
});

const wss = new WebSocket.Server({ server });

function makeCode() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function send(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function serializeRoomHosts(room) {
  const out = [];
  for (const h of room.hosts.values()) {
    const botCount = Number(h.botCount || 0);
    const humanSlots = Math.max(1, h.maxPlayers - botCount);
    out.push({
      code: h.code,
      title: h.title,
      game: h.game,
      hostName: h.hostName,
      count: h.players.length,
      maxPlayers: h.maxPlayers,
      humanSlots,
      botCount,
      isAiHost: Boolean(h.isAiHost || botCount > 0),
      status: h.players.length >= humanSlots ? "پر" : "در انتظار",
      botNames: h.botNames || [],
      players: h.players.map((p) => ({
        seat: p.seat,
        name: p.name,
        ready: p.ready,
        isAdmin: isAdminUser(p.name),
      })),
    });
  }
  return out;
}

function serializeRoomMembers(room) {
  const list = [];
  for (const [clientWs, info] of room.members.entries()) {
    list.push({
      name: info.name,
      ready: info.ready,
      isAdmin: isAdminUser(info.name),
      hostCode: info.hostCode || null,
      connected: clientWs.readyState === WebSocket.OPEN,
    });
  }
  return list;
}

function getLobbyRoomsSummary() {
  const list = [];
  for (const room of rooms.values()) {
    list.push({
      id: room.id,
      name: room.name,
      continent: room.continent,
      subregion: room.subregion,
      country: room.country,
      count: room.members.size,
      maxPlayers: room.maxPlayers,
      hostsCount: room.hosts.size,
      isAiRoom: Boolean(room.isAiRoom),
      status: room.members.size >= room.maxPlayers ? "پر" : "باز",
    });
  }
  return list;
}

function broadcastLobbyRooms() {
  const payload = JSON.stringify({ type: "LOBBY_ROOMS", rooms: getLobbyRoomsSummary() });
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  }
}

function broadcastRoomState(room) {
  const members = serializeRoomMembers(room);
  const hosts = serializeRoomHosts(room);

  for (const [clientWs, info] of room.members.entries()) {
    const activeHost = info.hostCode ? room.hosts.get(info.hostCode) : null;
    const botCount = activeHost ? Number(activeHost.botCount || 0) : 0;
    const humanSlots = activeHost ? Math.max(1, activeHost.maxPlayers - botCount) : 4;
    send(clientWs, {
      type: "ROOM_STATE",
      roomId: room.id,
      roomName: room.name,
      continent: room.continent,
      subregion: room.subregion,
      country: room.country,
      isAiRoom: Boolean(room.isAiRoom),
      maxPlayers: room.maxPlayers,
      members,
      hosts,
      activeHost: activeHost
        ? {
            code: activeHost.code,
            title: activeHost.title,
            game: activeHost.game,
            hostName: activeHost.hostName,
            maxPlayers: activeHost.maxPlayers,
            humanSlots,
            botCount,
            isAiHost: Boolean(activeHost.isAiHost || botCount > 0),
            botNames: activeHost.botNames || [],
            players: activeHost.players.map((p) => ({
              seat: p.seat,
              name: p.name,
              ready: p.ready,
              isAdmin: isAdminUser(p.name),
            })),
          }
        : null,
    });
  }
}

function removeFromHost(room, ws) {
  const member = room.members.get(ws);
  if (!member || !member.hostCode) return;
  const host = room.hosts.get(member.hostCode);
  member.hostCode = null;
  if (!host) return;

  host.players = host.players.filter((p) => p.ws !== ws);
  if (host.players.length === 0) {
    room.hosts.delete(host.code);
  } else {
    host.hostName = host.players[0].name;
  }
}

function removeFromCurrentRoom(ws) {
  const roomId = ws.meta?.roomId;
  if (!roomId || !rooms.has(roomId)) {
    ws.meta.roomId = null;
    return;
  }
  const room = rooms.get(roomId);
  removeFromHost(room, ws);
  room.members.delete(ws);
  ws.meta.roomId = null;

  broadcastRoomState(room);
  broadcastLobbyRooms();
}

wss.on("connection", (ws) => {
  ws.meta = { roomId: null, username: "بازیکن", isAdmin: false };
  send(ws, { type: "LOBBY_ROOMS", rooms: getLobbyRoomsSummary() });

  ws.on("error", () => {});

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return send(ws, { type: "ERROR", message: "فرمت پیام نامعتبر است" });
    }

    const name =
      String(msg.name || ws.meta.username || "بازیکن")
        .trim()
        .slice(0, 20) || "بازیکن";
    const adminFlag = isAdminUser(name);
    ws.meta.username = name;
    ws.meta.isAdmin = adminFlag;

    if (msg.type === "PING") {
      return send(ws, { type: "PONG", t: msg.t || Date.now() });
    }

    if (msg.type === "LIST_ROOMS") {
      return send(ws, { type: "LOBBY_ROOMS", rooms: getLobbyRoomsSummary() });
    }

    if (msg.type === "SET_ROOM_CAPACITY") {
      if (!adminFlag) {
        return send(ws, { type: "ERROR", message: "فقط ادمین می‌تواند ظرفیت روم را تغییر دهد." });
      }
      const targetId = String(msg.roomId || ws.meta.roomId || "").trim();
      const room = rooms.get(targetId);
      if (!room) {
        return send(ws, { type: "ERROR", message: "روم پیدا نشد." });
      }
      const nextCap = clampRoomCapacity(msg.maxPlayers, 12);
      room.maxPlayers = Math.max(nextCap, room.members.size);
      broadcastRoomState(room);
      broadcastLobbyRooms();
      return;
    }

    if (msg.type === "ENTER_ROOM" || msg.type === "JOIN_ROOM") {
      const targetId = String(msg.roomId || msg.roomCode || "").trim();
      const room = rooms.get(targetId);
      if (!room) {
        return send(ws, { type: "ERROR", message: "روم پیدا نشد." });
      }
      if (room.members.has(ws)) {
        ws.meta.roomId = room.id;
        return broadcastRoomState(room);
      }
      if (room.members.size >= room.maxPlayers) {
        return send(ws, { type: "ERROR", message: "ظرفیت این روم پر است؛ روم دیگری را انتخاب کن." });
      }

      removeFromCurrentRoom(ws);
      room.members.set(ws, {
        name,
        ready: false,
        isAdmin: adminFlag,
        hostCode: null,
        joinedAt: Date.now(),
      });
      ws.meta.roomId = room.id;

      broadcastRoomState(room);
      broadcastLobbyRooms();
      return;
    }

    if (msg.type === "LEAVE_ROOM") {
      removeFromCurrentRoom(ws);
      send(ws, { type: "LEFT_ROOM" });
      return;
    }

    const roomId = ws.meta.roomId;
    if (!roomId || !rooms.has(roomId)) return;
    const room = rooms.get(roomId);
    const member = room.members.get(ws);
    if (!member) return;

    if (msg.type === "ROOM_CHAT") {
      const text = String(msg.text || "").trim().slice(0, 200);
      if (!text) return;
      for (const clientWs of room.members.keys()) {
        send(clientWs, {
          type: "ROOM_CHAT",
          roomId: room.id,
          from: name,
          isAdmin: adminFlag,
          text,
        });
      }
      return;
    }

    if (msg.type === "CREATE_HOST") {
      removeFromHost(room, ws);
      let code = makeCode();
      while (room.hosts.has(code)) code = makeCode();

      const botCount = Math.max(0, Math.min(3, Number(msg.botCount) || 0));
      const maxPlayers = botCount > 0 ? 4 : clampHostCapacity(msg.maxPlayers, 4);
      const humanSlots = Math.max(1, maxPlayers - botCount);
      const title =
        String(msg.title || msg.roomName || (botCount > 0 ? `میز AI (${botCount} بات)` : `هاست ${name}`))
          .trim()
          .slice(0, 28) || `هاست ${name}`;
      const botNames = pickRandomBotNames(botCount, name);

      const host = {
        code,
        title,
        game: "hokm",
        hostName: name,
        maxPlayers,
        humanSlots,
        botCount,
        isAiHost: botCount > 0,
        botNames,
        players: [{ seat: 0, name, ready: true, ws }],
      };
      room.hosts.set(code, host);
      member.hostCode = code;
      member.ready = true;

      broadcastRoomState(room);
      broadcastLobbyRooms();
      return;
    }

    if (msg.type === "JOIN_HOST") {
      const code = String(msg.code || msg.hostCode || "").trim();
      const host = room.hosts.get(code);
      if (!host) {
        return send(ws, { type: "ERROR", message: "این هاست در این روم وجود ندارد." });
      }
      if (host.players.some((p) => p.ws === ws)) {
        member.hostCode = code;
        return broadcastRoomState(room);
      }
      const botCount = Number(host.botCount || 0);
      const humanSlots = Math.max(1, host.maxPlayers - botCount);
      if (host.players.length >= humanSlots) {
        return send(ws, { type: "ERROR", message: "ظرفیت بازیکنان واقعی این هاست پر است." });
      }

      removeFromHost(room, ws);
      const taken = new Set(host.players.map((p) => p.seat));
      let seat = -1;
      for (let s = 0; s < humanSlots; s++) {
        if (!taken.has(s)) {
          seat = s;
          break;
        }
      }
      if (seat === -1) {
        return send(ws, { type: "ERROR", message: "صندلی خالی در هاست نیست." });
      }

      host.players.push({ seat, name, ready: false, ws });
      member.hostCode = code;

      broadcastRoomState(room);
      return;
    }

    if (msg.type === "LEAVE_HOST") {
      removeFromHost(room, ws);
      member.ready = false;
      broadcastRoomState(room);
      broadcastLobbyRooms();
      return;
    }

    if (msg.type === "SET_READY") {
      const readyVal = Boolean(msg.ready);
      member.ready = readyVal;
      if (member.hostCode && room.hosts.has(member.hostCode)) {
        const host = room.hosts.get(member.hostCode);
        const hp = host.players.find((p) => p.ws === ws);
        if (hp) hp.ready = readyVal;
      }
      broadcastRoomState(room);
    }
  });

  ws.on("close", () => {
    removeFromCurrentRoom(ws);
  });
});

server.listen(PORT, () => {
  ensureUsersStore();
  console.log(`Server listening on port ${PORT} (DATA_DIR=${DATA_DIR})`);
});