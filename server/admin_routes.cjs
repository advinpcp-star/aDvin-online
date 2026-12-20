const fs = require("fs");

function createAdminRoutes({
  adminGuard,
  dataDir,
  ladderArchiveFile,
  loadUsersStore,
  ensureUserGameLadders,
  normalizeLadderGame,
  adminResetGameLadder,
  sendJson,
  readJsonBody,
  getBearerToken,
}) {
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

    return sendJson(res, 404, { error: "مسیر مدیریتی پیدا نشد." });
  }

  return { handleAdminApi, serveAdminHtml, dataDir };
}

module.exports = { createAdminRoutes };