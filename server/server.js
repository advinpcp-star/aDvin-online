const http = require("http");
const WebSocket = require("ws");

const PORT = process.env.PORT || 3000;

// سرور HTTP ساده برای چک کردن سلامت سرویس روی هاست (مثلاً Render)
const server = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size }));
    return;
  }
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("aDvin Online WebSocket Server is running");
});

const wss = new WebSocket.Server({ server });
const rooms = new Map(); // roomCode -> { code, hostId, players: [] }

function makeCode() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function send(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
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
      yourSeat: p.seat,
      players: publicPlayers,
    });
  }
}

wss.on("connection", (ws) => {
  ws.meta = { roomCode: null, seat: null };

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return send(ws, { type: "ERROR", message: "فرمت پیام نامعتبر است" });
    }

    const name = String(msg.name || "بازیکن").trim().slice(0, 20) || "بازیکن";

    if (msg.type === "CREATE_ROOM") {
      let code = makeCode();
      while (rooms.has(code)) code = makeCode();

      const room = {
        code,
        players: [{ seat: 0, name, ready: true, ws }],
      };
      rooms.set(code, room);
      ws.meta = { roomCode: code, seat: 0 };

      send(ws, { type: "ROOM_CREATED", roomCode: code, seat: 0 });
      broadcastRoom(room);
      return;
    }

    if (msg.type === "JOIN_ROOM") {
      const code = String(msg.roomCode || "").trim();
      const room = rooms.get(code);
      if (!room) {
        return send(ws, { type: "ERROR", message: "اتاق پیدا نشد" });
      }
      if (room.players.length >= 4) {
        return send(ws, { type: "ERROR", message: "ظرفیت اتاق پر است" });
      }

      const taken = new Set(room.players.map((p) => p.seat));
      const seat = [0, 1, 2, 3].find((s) => !taken.has(s));
      room.players.push({ seat, name, ready: false, ws });
      ws.meta = { roomCode: code, seat };

      broadcastRoom(room);
      return;
    }

    if (msg.type === "PLAYER_ACTION") {
      const room = rooms.get(ws.meta.roomCode);
      if (!room) return;

      // اینجا بعداً چک می‌کنیم نوبتِ همین صندلی هست یا نه و حرکت رو تایید می‌کنیم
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
    const { roomCode, seat } = ws.meta;
    if (!roomCode || !rooms.has(roomCode)) return;
    const room = rooms.get(roomCode);
    room.players = room.players.filter((p) => p.seat !== seat);
    if (room.players.length === 0) {
      rooms.delete(roomCode);
    } else {
      broadcastRoom(room);
    }
  });
});

server.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});