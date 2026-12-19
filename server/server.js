const http = require("http");
const fs = require("fs");
const path = require("path");
const WebSocket = require("ws");

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.resolve(__dirname, "..", "public");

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

const rooms = new Map();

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

const server = http.createServer((req, res) => {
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

function getLobbyList() {
  const list = [];
  for (const room of rooms.values()) {
    list.push({
      code: room.code,
      name: room.name,
      game: room.game,
      region: room.region,
      hostName: room.hostName,
      count: room.players.length,
      maxPlayers: 4,
      status: room.players.length >= 4 ? "پر" : "در انتظار",
    });
  }
  return list;
}

function broadcastLobby() {
  const payload = JSON.stringify({ type: "LOBBY_ROOMS", rooms: getLobbyList() });
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  }
}

function broadcastRoom(room) {
  const publicPlayers = room.players.map((p) => ({
    seat: p.seat,
    name: p.name,
    ready: p.ready,
    connected: p.ws.readyState === WebSocket.OPEN,
  }));

  for (const p of room.players) {
    send(p.ws, {
      type: "ROOM_STATE",
      roomCode: room.code,
      roomName: room.name,
      game: room.game,
      region: room.region,
      yourSeat: p.seat,
      players: publicPlayers,
    });
  }
}

function removeFromCurrentRoom(ws) {
  const { roomCode, seat } = ws.meta || {};
  if (!roomCode || !rooms.has(roomCode)) return;
  const room = rooms.get(roomCode);
  room.players = room.players.filter((p) => p.seat !== seat);
  ws.meta.roomCode = null;
  ws.meta.seat = null;

  if (room.players.length === 0) {
    rooms.delete(roomCode);
  } else {
    broadcastRoom(room);
  }
  broadcastLobby();
}

wss.on("connection", (ws) => {
  ws.meta = { roomCode: null, seat: null, username: "بازیکن" };
  send(ws, { type: "LOBBY_ROOMS", rooms: getLobbyList() });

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
    ws.meta.username = name;

    if (msg.type === "LIST_ROOMS") {
      return send(ws, { type: "LOBBY_ROOMS", rooms: getLobbyList() });
    }

    if (msg.type === "CREATE_ROOM") {
      removeFromCurrentRoom(ws);

      let code = makeCode();
      while (rooms.has(code)) code = makeCode();

      const roomName =
        String(msg.roomName || `اتاق ${name}`)
          .trim()
          .slice(0, 28) || `اتاق ${name}`;
      const region = String(msg.region || "ایران").trim().slice(0, 16) || "ایران";

      const room = {
        code,
        name: roomName,
        game: "hokm",
        region,
        hostName: name,
        players: [{ seat: 0, name, ready: true, ws }],
      };
      rooms.set(code, room);
      ws.meta = { roomCode: code, seat: 0, username: name };

      send(ws, { type: "ROOM_CREATED", roomCode: code, seat: 0 });
      broadcastRoom(room);
      broadcastLobby();
      return;
    }

    if (msg.type === "JOIN_ROOM") {
      const code = String(msg.roomCode || msg.code || "").trim();
      const room = rooms.get(code);
      if (!room) {
        return send(ws, { type: "ERROR", message: "اتاق پیدا نشد" });
      }
      if (room.players.some((p) => p.ws === ws)) {
        return broadcastRoom(room);
      }
      if (room.players.length >= 4) {
        return send(ws, { type: "ERROR", message: "ظرفیت اتاق پر است" });
      }

      removeFromCurrentRoom(ws);

      const taken = new Set(room.players.map((p) => p.seat));
      const seat = [0, 1, 2, 3].find((s) => !taken.has(s));
      room.players.push({ seat, name, ready: false, ws });
      ws.meta = { roomCode: code, seat, username: name };

      broadcastRoom(room);
      broadcastLobby();
      return;
    }

    if (msg.type === "LEAVE_ROOM") {
      removeFromCurrentRoom(ws);
      send(ws, { type: "LEFT_ROOM" });
      return;
    }

    if (!ws.meta.roomCode) return;
    const room = rooms.get(ws.meta.roomCode);
    if (!room) return;

    if (msg.type === "SET_READY") {
      const player = room.players.find((p) => p.seat === ws.meta.seat);
      if (player) {
        player.ready = Boolean(msg.ready);
        broadcastRoom(room);
      }
      return;
    }

    if (msg.type === "ROOM_CHAT") {
      const text = String(msg.text || "").trim().slice(0, 160);
      if (!text) return;
      for (const p of room.players) {
        send(p.ws, {
          type: "ROOM_CHAT",
          from: name,
          seat: ws.meta.seat,
          text,
        });
      }
      return;
    }

    if (msg.type === "PLAYER_ACTION") {
      for (const p of room.players) {
        send(p.ws, {
          type: "ACTION_BROADCAST",
          fromSeat: ws.meta.seat,
          action: msg.action || null,
        });
      }
    }
  });

  ws.on("close", () => {
    removeFromCurrentRoom(ws);
  });
});

server.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
```[cite: 12]

بعد از جایگزین کردن:
* فایل را با `Ctrl+S` ذخیره کن و در GitHub Desktop روی `main` کامیت و پوش کن.
* در Railway صبر کن دیپلوی جدید تمام شود و روی **ACTIVE** برود.
* با `Ctrl+F5` مسیرهای `/health`، `/` و `/hokm.html` را تست کن.