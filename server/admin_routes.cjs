const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

function hashRoomPassword(password) {
  const plain = String(password || "");
  if (!plain) return null;
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(plain, salt, 64).toString("hex");
  return `scrypt$${salt}$${derived}`;
}

function createAdminRoutes({
  adminGuard,
  dataDir,
  ladderArchiveFile,
  loadUsersStore,
  withUsersLock,
  saveUsersStore,
  normalizeUserKey,
  ensureUserGameLadders,
  normalizeLadderGame,
  adminResetGameLadder,
  roomsConfigApi,
  moderationApi,
  sendJson,
  readJsonBody,
  getBearerToken,
}) {
  const roomsConfigFile = path.join(dataDir, "rooms_config.json");

  function getClientIp(req) {
    const xf = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    return xf || req.socket?.remoteAddress || "unknown";
  }

  function readArchives() {
    if (!fs.existsSync(ladderArchiveFile)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(ladderArchiveFile, "utf8"));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function serveAdminHtml(res, adminHtmlPath) {
    adminGuard.setSecurityHeaders(res);
    fs.stat(adminHtmlPath, (err, stats) => {
      if (err || !stats.isFile()) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Admin panel file not found");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      fs.createReadStream(adminHtmlPath).pipe(res);
    });
  }

  async function handleAdminApi(req, res, urlPath) {
    adminGuard.setSecurityHeaders(res);

    if (req.method === "POST" && urlPath === "/api/admin/login") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.message === "BODY_TOO_LARGE" ? 413 : 400, { error: "درخواست نامعتبر است." });
      }
      const result = adminGuard.login(
        body?.username,
        body?.password,
        body?.otp,
        getClientIp(req)
      );
      if (!result.ok) {
        return sendJson(res, result.status, {
          error: result.error,
          requiresOtp: Boolean(result.requiresOtp),
        });
      }
      return sendJson(res, 200, { token: result.token, username: result.username });
    }

    const authHeader = req.headers.authorization || `Bearer ${getBearerToken(req)}`;
    const session = adminGuard.verifyToken(authHeader);
    if (!session) {
      return sendJson(res, 401, { error: "نشست مدیریت نامعتبر یا منقضی است." });
    }

    if (req.method === "GET" && urlPath === "/api/admin/me") {
      return sendJson(res, 200, { username: session.username, role: "admin" });
    }

    if (req.method === "POST" && urlPath === "/api/admin/logout") {
      adminGuard.logout(authHeader);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "GET" && urlPath === "/api/admin/ladder-summary") {
      const reqUrl = new URL(req.url, "http://localhost");
      const game = normalizeLadderGame(reqUrl.searchParams.get("game"));
      const store = loadUsersStore();
      const users = Object.values(store.users || {}).filter(Boolean);
      let maxSeason = 1;
      for (const u of users) {
        const ladders = ensureUserGameLadders(u);
        const entry = ladders[game === "all" ? "hokm" : game];
        if (entry && Number(entry.season) > maxSeason) {
          maxSeason = Number(entry.season);
        }
      }
      return sendJson(res, 200, {
        game,
        playersCount: users.length,
        currentSeason: maxSeason,
      });
    }

    if (req.method === "GET" && urlPath === "/api/admin/ladder-archives") {
      const archives = readArchives().map((item) => ({
        archivedAt: item.archivedAt,
        actor: item.actor,
        game: item.game,
        resetPointsTo: item.resetPointsTo,
        playersCount: item.playersCount,
      }));
      return sendJson(res, 200, archives);
    }

    if (req.method === "POST" && urlPath === "/api/admin/ladder/reset") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.message === "BODY_TOO_LARGE" ? 413 : 400, { error: "درخواست نامعتبر است." });
      }
      if (String(body?.confirm || "").trim() !== "RESET") {
        return sendJson(res, 400, { error: "عبارت تایید RESET الزامی است." });
      }
      const game = normalizeLadderGame(body?.game || "hokm");
      if (game === "all") {
        return sendJson(res, 400, { error: "لطفاً یک بازی مشخص (مثل hokm) انتخاب کنید." });
      }
      const resetPointsTo = Math.max(0, Math.min(10000, Number(body?.resetPointsTo) || 1000));
      const archiveSeason = body?.archiveSeason !== false;

      try {
        const out = await adminResetGameLadder({
          actorUsername: "admin",
          game,
          resetPointsTo,
          archiveSeason,
        });
        return sendJson(res, 200, out);
      } catch (err) {
        return sendJson(res, 500, { error: "خطا در ریست لدر." });
      }
    }

    // --- مدیریت درخت کشورها و روم‌ها ---
    if (req.method === "GET" && urlPath === "/api/admin/rooms-config") {
      if (!roomsConfigApi) return sendJson(res, 503, { error: "مدیریت روم فعال نیست." });
      return sendJson(res, 200, roomsConfigApi.getAdminSnapshot());
    }

    if (req.method === "POST" && urlPath === "/api/admin/countries") {
      if (!roomsConfigApi) return sendJson(res, 503, { error: "مدیریت روم فعال نیست." });
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.message === "BODY_TOO_LARGE" ? 413 : 400, { error: "درخواست نامعتبر است." });
      }
      const out = await roomsConfigApi.upsertCountry({
        continent: String(body?.continent || "").trim(),
        subregion: String(body?.subregion || "").trim(),
        country: String(body?.country || "").trim(),
        label: String(body?.label || "").trim(),
        enabled: body?.enabled !== false,
        createDefaultRooms: body?.createDefaultRooms !== false,
        actor: session.username,
      });
      if (!out.ok) return sendJson(res, 400, { error: out.error || "خطا در ثبت کشور." });
      return sendJson(res, 200, out);
    }

    if (req.method === "POST" && urlPath === "/api/admin/rooms/count") {
      if (!roomsConfigApi) return sendJson(res, 503, { error: "مدیریت روم فعال نیست." });
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.message === "BODY_TOO_LARGE" ? 413 : 400, { error: "درخواست نامعتبر است." });
      }
      const country = String(body?.country || "").trim();
      const delta = Number(body?.delta || 0);
      const isAiRoom = Boolean(body?.isAiRoom);
      if (!country || ![-1, 1].includes(delta)) {
        return sendJson(res, 400, { error: "کشور و delta (-1 یا +1) معتبر نیست." });
      }
      const out = await roomsConfigApi.adjustCountryRooms({
        country,
        delta,
        isAiRoom,
        actor: session.username,
      });
      if (!out.ok) return sendJson(res, 400, { error: out.error || "تغییر تعداد روم انجام نشد." });
      return sendJson(res, 200, out);
    }

    const roomPatchMatch = urlPath.match(/^\/api\/admin\/rooms\/([^/]+)$/);
    if (req.method === "PATCH" && roomPatchMatch) {
      if (!roomsConfigApi) return sendJson(res, 503, { error: "مدیریت روم فعال نیست." });
      const roomId = decodeURIComponent(roomPatchMatch[1] || "").trim();
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.message === "BODY_TOO_LARGE" ? 413 : 400, { error: "درخواست نامعتبر است." });
      }
      const patch = {};
      if (body && Object.prototype.hasOwnProperty.call(body, "password")) {
        const rawPass = body.password == null ? "" : String(body.password);
        patch.passwordHash = rawPass ? hashRoomPassword(rawPass) : null;
        patch.locked = Boolean(rawPass);
      } else if (body && Object.prototype.hasOwnProperty.call(body, "locked")) {
        patch.locked = Boolean(body.locked);
        if (!patch.locked) patch.passwordHash = null;
      }
      if (body && body.minLevel != null) patch.minLevel = Number(body.minLevel);
      if (body && body.maxPlayers != null) patch.maxPlayers = Number(body.maxPlayers);
      if (body && Object.prototype.hasOwnProperty.call(body, "enabled")) patch.enabled = Boolean(body.enabled);

      const out = await roomsConfigApi.updateRoom(roomId, patch, session.username);
      if (!out.ok) return sendJson(res, 404, { error: out.error || "روم پیدا نشد." });
      return sendJson(res, 200, out);
    }

    // --- مودریشن مدت‌دار کاربران ---
    if (req.method === "GET" && urlPath === "/api/admin/users") {
      const store = loadUsersStore();
      const now = Date.now();
      const users = Object.values(store.users || {})
        .filter(Boolean)
        .map((u) => ({
          username: u.username,
          uid: u.uid ?? null,
          level: Number(u.level || 1),
          ladderPoints: Number(u.ladderPoints ?? 1000),
          mutedUntil: Number(u.mutedUntil || 0),
          kickedUntil: Number(u.kickedUntil || 0),
          moderationReason: String(u.moderationReason || ""),
          isMuted: Number(u.mutedUntil || 0) > now,
          isKicked: Number(u.kickedUntil || 0) > now,
        }));
      return sendJson(res, 200, { users });
    }

    if (req.method === "POST" && urlPath === "/api/admin/users/moderation") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.message === "BODY_TOO_LARGE" ? 413 : 400, { error: "درخواست نامعتبر است." });
      }
      const targetUsername = String(body?.username || "").trim();
      const action = String(body?.action || "").trim(); // "mute" | "kick" | "clear"
      const durationMinutes = Math.max(0, Math.min(43200, Number(body?.durationMinutes) || 0));
      const reason = String(body?.reason || "").trim().slice(0, 160);
      const key = normalizeUserKey(targetUsername);
      if (!key || !["mute", "kick", "clear"].includes(action)) {
        return sendJson(res, 400, { error: "پارامترهای مودریشن نامعتبر است." });
      }

      const until = action === "clear" ? 0 : Date.now() + Math.max(1, durationMinutes) * 60 * 1000;

      const updated = await withUsersLock(() => {
        const store = loadUsersStore();
        const u = store.users?.[key];
        if (!u) return null;
        if (action === "mute") {
          u.mutedUntil = until;
          u.moderationReason = reason || "میوت مدت‌دار توسط ادمین";
        } else if (action === "kick") {
          u.kickedUntil = until;
          u.moderationReason = reason || "اخراج مدت‌دار توسط ادمین";
        } else {
          u.mutedUntil = 0;
          u.kickedUntil = 0;
          u.moderationReason = "";
        }
        saveUsersStore(store);
        return {
          username: u.username,
          mutedUntil: u.mutedUntil,
          kickedUntil: u.kickedUntil,
          moderationReason: u.moderationReason,
        };
      });

      if (!updated) {
        return sendJson(res, 404, { error: "کاربر پیدا نشد." });
      }

      if (moderationApi && action === "kick") {
        moderationApi.enforceKick(key, updated.kickedUntil, updated.moderationReason);
      }

      return sendJson(res, 200, { ok: true, user: updated });
    }

    return sendJson(res, 404, { error: "مسیر مدیریتی پیدا نشد." });
  }

  return { handleAdminApi, serveAdminHtml, dataDir, roomsConfigFile };
}

module.exports = { createAdminRoutes, hashRoomPassword };