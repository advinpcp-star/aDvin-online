const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const {
  pool,
  saveAdminSession,
  getAdminSession,
  deleteAdminSession,
  pruneExpiredAdminSessions,
} = require("./db");

function base32Decode(secret) {
  const clean = String(secret || "").trim().replace(/\s+/g, "").toUpperCase();
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function verifyTotp(secretBase32, token, { period = 30, digits = 6, window = 1, algorithm = "SHA1" } = {}) {
  const codeStr = String(token || "").trim();
  if (!new RegExp(`^\\d{${digits}}$`).test(codeStr)) return false;
  const key = base32Decode(secretBase32);
  if (!key.length) return false;
  const alg = String(algorithm || "SHA1").trim().toUpperCase();
  const hmacAlg = alg === "SHA256" || alg === "SHA512" ? alg.toLowerCase() : "sha1";
  const nowCounter = Math.floor(Date.now() / 1000 / period);

  for (let offset = -window; offset <= window; offset++) {
    const counter = nowCounter + offset;
    const buf = Buffer.alloc(8);
    buf.writeBigUInt64BE(BigInt(counter));
    const hmac = crypto.createHmac(hmacAlg, key).update(buf).digest();
    const pos = hmac[hmac.length - 1] & 0x0f;
    const num =
      (((hmac[pos] & 0x7f) << 24) |
        ((hmac[pos + 1] & 0xff) << 16) |
        ((hmac[pos + 2] & 0xff) << 8) |
        (hmac[pos + 3] & 0xff)) %
      10 ** digits;
    const expected = String(num).padStart(digits, "0");
    if (crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(codeStr))) {
      return true;
    }
  }
  return false;
}

function verifyScryptPassword(password, storedHash) {
  return new Promise((resolve) => {
    try {
      const parts = String(storedHash || "").split("$");
      if (parts.length !== 3 || parts[0] !== "scrypt") return resolve(false);
      const [, salt, hexExpected] = parts;
      if (!salt || !hexExpected || hexExpected.length % 2 !== 0) return resolve(false);
      const expected = Buffer.from(hexExpected, "hex");
      if (!expected.length) return resolve(false);
      crypto.scrypt(String(password || ""), salt, expected.length, (err, derived) => {
        if (err || derived.length !== expected.length) return resolve(false);
        try {
          resolve(crypto.timingSafeEqual(derived, expected));
        } catch {
          resolve(false);
        }
      });
    } catch {
      resolve(false);
    }
  });
}

function hashToken(token) {
  return crypto.createHash("sha256").update(String(token || "")).digest("hex");
}

function createAdminGuard(configPath = path.join(__dirname, "admin_auth.json")) {
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  const attempts = new Map();
  const memorySessions = new Map();
  // Optional per-panel namespace so sessions of different admin panels never
  // validate each other, even when they share the Postgres admin_sessions table.
  const sessionScope = String(config.sessionScope || "").trim();

  function tokenKey(token) {
    return hashToken(sessionScope ? `${sessionScope}:${token}` : token);
  }

  function hasPg() {
    return Boolean(process.env.DATABASE_URL && pool);
  }

  function setSecurityHeaders(res) {
    const headers = config.security?.headers || {};
    for (const [k, v] of Object.entries(headers)) {
      res.setHeader(k, v);
    }
  }

  function isLocked(ip) {
    const rec = attempts.get(ip);
    if (!rec) return false;
    if (rec.lockedUntil && Date.now() < rec.lockedUntil) return true;
    if (rec.lockedUntil && Date.now() >= rec.lockedUntil) attempts.delete(ip);
    return false;
  }

  function recordFailure(ip) {
    const maxAttempts = config.security?.maxFailedAttempts ?? 5;
    const lockMs = (config.security?.lockoutMinutes ?? 15) * 60 * 1000;
    const rec = attempts.get(ip) || { count: 0, lockedUntil: 0 };
    rec.count += 1;
    if (rec.count >= maxAttempts) {
      rec.lockedUntil = Date.now() + lockMs;
      rec.count = 0;
    }
    attempts.set(ip, rec);
  }

  async function login(username, password, otp, ip = "unknown") {
    if (isLocked(ip)) {
      return { ok: false, status: 429, error: "تلاش‌های ناموفق زیاد است؛ کمی بعد دوباره تلاش کنید." };
    }
    const userOk = String(username || "").trim() === config.username;
    const passOk = await verifyScryptPassword(password, config.passwordHash);
    if (!userOk || !passOk) {
      recordFailure(ip);
      return { ok: false, status: 401, error: "نام کاربری یا رمز عبور مدیر اشتباه است." };
    }
    if (config.totp?.enabled) {
      const rawOtp = String(otp || "").trim();
      if (!rawOtp) {
        // Password step passed: ask for the rotating code without counting a failed attempt yet.
        return {
          ok: false,
          status: 428,
          requiresOtp: true,
          error: "رمز عبور درست است؛ اکنون کد تایید ۶ رقمی برنامهٔ Authenticator (Aegis) را وارد کنید.",
        };
      }
      const otpOk = verifyTotp(config.totp.secretBase32, rawOtp, config.totp);
      if (!otpOk) {
        recordFailure(ip);
        return {
          ok: false,
          status: 428,
          requiresOtp: true,
          error: "کد تایید ۶ رقمی نامعتبر یا منقضی است؛ کد جدید برنامهٔ Authenticator را وارد کنید.",
        };
      }
    }
    attempts.delete(ip);
    const token = crypto.randomBytes(32).toString("hex");
    const ttlMs = (config.security?.sessionTtlHours ?? 8) * 3600 * 1000;
    const expiresAt = Date.now() + ttlMs;
    const tokenHash = tokenKey(token);

    memorySessions.set(tokenHash, { username: config.username, expiresAt });

    if (hasPg()) {
      try {
        await pruneExpiredAdminSessions();
        await saveAdminSession(tokenHash, config.username, expiresAt);
      } catch (err) {
        console.error("PG saveAdminSession failed, keeping memory fallback:", err.message);
      }
    }

    return { ok: true, status: 200, token, username: config.username };
  }

  async function verifyToken(tokenOrHeader) {
    const token = String(tokenOrHeader || "").replace(/^Bearer\s+/i, "").trim();
    if (!token) return null;
    const tokenHash = tokenKey(token);

    if (hasPg()) {
      try {
        const sess = await getAdminSession(tokenHash);
        if (sess) {
          memorySessions.set(tokenHash, sess);
          return sess;
        }
      } catch (err) {
        console.error("PG getAdminSession failed, checking memory fallback:", err.message);
      }
    }

    const mem = memorySessions.get(tokenHash);
    if (!mem) return null;
    if (Date.now() > mem.expiresAt) {
      memorySessions.delete(tokenHash);
      return null;
    }
    return mem;
  }

  async function logout(tokenOrHeader) {
    const token = String(tokenOrHeader || "").replace(/^Bearer\s+/i, "").trim();
    if (!token) return;
    const tokenHash = tokenKey(token);
    memorySessions.delete(tokenHash);
    if (hasPg()) {
      try {
        await deleteAdminSession(tokenHash);
      } catch (err) {
        console.error("PG deleteAdminSession failed:", err.message);
      }
    }
  }

  return { config, setSecurityHeaders, login, verifyToken, logout };
}

module.exports = { createAdminGuard, verifyTotp, verifyScryptPassword };
