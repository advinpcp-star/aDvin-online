// Isolated Quiz question-bank admin API. Uses its own guard instance/config
// (quiz_admin_auth.json, q_admin credentials + TOTP) and its own /api/quiz-admin/*
// namespace so main-admin tokens and quiz-admin tokens never cross-validate.
const fs = require("fs");

function createQuizAdminRoutes({
  adminGuard,
  store,
  sendJson,
  readJsonBody,
  getBearerToken,
}) {
  function getClientIp(req) {
    const xf = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    return xf || req.socket?.remoteAddress || "unknown";
  }

  function serveAdminHtml(res, htmlPath) {
    adminGuard.setSecurityHeaders(res);
    fs.stat(htmlPath, (err, stats) => {
      if (err || !stats.isFile()) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Quiz admin panel file not found");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      fs.createReadStream(htmlPath).pipe(res);
    });
  }

  async function readBody(req, res) {
    try {
      const body = await readJsonBody(req);
      return { ok: true, body: body && typeof body === "object" ? body : {} };
    } catch (err) {
      const status = err.message === "BODY_TOO_LARGE" ? 413 : 400;
      sendJson(res, status, { ok: false, error: "درخواست نامعتبر است." });
      return { ok: false };
    }
  }

  async function handleQuizAdminApi(req, res, urlPath) {
    adminGuard.setSecurityHeaders(res);

    if (req.method === "POST" && urlPath === "/api/quiz-admin/login") {
      const parsed = await readBody(req, res);
      if (!parsed.ok) return;
      const body = parsed.body;
      const result = await adminGuard.login(
        body.username,
        body.password,
        body.otp,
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

    const token = getBearerToken(req);
    const session = await adminGuard.verifyToken(token);
    if (!session) {
      return sendJson(res, 401, { ok: false, error: "نشست مدیریت سؤالات کوییز نامعتبر یا منقضی است." });
    }

    if (req.method === "GET" && urlPath === "/api/quiz-admin/me") {
      return sendJson(res, 200, { username: session.username, role: "quiz_admin" });
    }

    if (req.method === "POST" && urlPath === "/api/quiz-admin/logout") {
      await adminGuard.logout(token);
      return sendJson(res, 200, { ok: true });
    }

    if (urlPath === "/api/quiz-admin/questions") {
      if (req.method === "GET") {
        return sendJson(res, 200, Object.assign({ ok: true }, store.listAll()));
      }
      if (req.method === "POST") {
        const parsed = await readBody(req, res);
        if (!parsed.ok) return;
        const result = store.create(parsed.body);
        if (!result.ok) {
          return sendJson(res, result.status || 400, { ok: false, error: result.error });
        }
        return sendJson(res, 201, { ok: true, question: result.question, total: store.count() });
      }
      return sendJson(res, 405, { ok: false, error: "متد پشتیبانی نمی‌شود." });
    }

    const itemMatch = /^\/api\/quiz-admin\/questions\/([^/]+)$/.exec(urlPath);
    if (itemMatch) {
      let id;
      try {
        id = decodeURIComponent(itemMatch[1]);
      } catch {
        return sendJson(res, 400, { ok: false, error: "شناسهٔ سؤال نامعتبر است." });
      }
      if (req.method === "GET") {
        const question = store.getById(id);
        if (!question) return sendJson(res, 404, { ok: false, error: "سؤال موردنظر پیدا نشد." });
        return sendJson(res, 200, { ok: true, question });
      }
      if (req.method === "PUT" || req.method === "PATCH") {
        const parsed = await readBody(req, res);
        if (!parsed.ok) return;
        const result = store.update(id, parsed.body);
        if (!result.ok) {
          return sendJson(res, result.status || 400, { ok: false, error: result.error });
        }
        return sendJson(res, 200, { ok: true, question: result.question, total: store.count() });
      }
      if (req.method === "DELETE") {
        const result = store.remove(id);
        if (!result.ok) {
          return sendJson(res, result.status || 400, { ok: false, error: result.error });
        }
        return sendJson(res, 200, { ok: true, removed: result.removed, total: store.count() });
      }
      return sendJson(res, 405, { ok: false, error: "متد پشتیبانی نمی‌شود." });
    }

    return sendJson(res, 404, { ok: false, error: "مسیر یافت نشد." });
  }

  return { serveAdminHtml, handleQuizAdminApi };
}

module.exports = { createQuizAdminRoutes };
