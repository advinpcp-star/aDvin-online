const { Pool } = require("pg");

const connectionString = process.env.DATABASE_URL || "";
const isLocal =
  connectionString.includes("localhost") || connectionString.includes("127.0.0.1");
const useSsl =
  process.env.PGSSL === "true" || (Boolean(connectionString) && !isLocal);

const pool = new Pool({
  connectionString: connectionString || undefined,
  ssl: useSsl ? { rejectUnauthorized: false } : false,
});

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS players (
      id SERIAL PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      uid TEXT,
      level INTEGER NOT NULL DEFAULT 1,
      xp INTEGER NOT NULL DEFAULT 0,
      ladder_points INTEGER NOT NULL DEFAULT 1000,
      wins INTEGER NOT NULL DEFAULT 0,
      losses INTEGER NOT NULL DEFAULT 0,
      updated_at BIGINT NOT NULL DEFAULT 0
    )
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_players_ladder_sort
    ON players (ladder_points DESC, wins DESC, xp DESC)
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS match_history (
      id SERIAL PRIMARY KEY,
      match_id TEXT NOT NULL,
      username_key TEXT NOT NULL,
      room_id TEXT,
      host_code TEXT,
      target_score INTEGER NOT NULL DEFAULT 7,
      winner_team TEXT,
      won BOOLEAN NOT NULL DEFAULT FALSE,
      team_a_score INTEGER NOT NULL DEFAULT 0,
      team_b_score INTEGER NOT NULL DEFAULT 0,
      total_tricks INTEGER NOT NULL DEFAULT 0,
      match_earned_score REAL NOT NULL DEFAULT 0,
      delta_xp INTEGER NOT NULL DEFAULT 0,
      ladder_delta REAL NOT NULL DEFAULT 0,
      ladder_points_after REAL NOT NULL DEFAULT 1000,
      summary_json JSONB NOT NULL,
      created_at BIGINT NOT NULL DEFAULT 0
    )
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_match_history_user_time
    ON match_history (username_key, created_at DESC)
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS lobby_settings (
      key TEXT PRIMARY KEY,
      value_json JSONB NOT NULL,
      updated_at BIGINT NOT NULL DEFAULT 0
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS admin_sessions (
      token_hash TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      expires_at BIGINT NOT NULL,
      created_at BIGINT NOT NULL DEFAULT 0
    )
  `);


  await pool.query(`
    CREATE TABLE IF NOT EXISTS host_moderation (
      owner_key TEXT PRIMARY KEY,
      mutes_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      bans_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_at BIGINT NOT NULL DEFAULT 0
    )
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_admin_sessions_expires
    ON admin_sessions (expires_at)
  `);
}

async function loadLobbySettings(key = "default") {
  const res = await pool.query(
    `SELECT value_json FROM lobby_settings WHERE key = $1 LIMIT 1`,
    [String(key || "default")]
  );
  return res.rows[0]?.value_json || null;
}

async function saveLobbySettings(key = "default", valueJson = {}) {
  const now = Date.now();
  await pool.query(
    `
    INSERT INTO lobby_settings (key, value_json, updated_at)
    VALUES ($1, $2::jsonb, $3)
    ON CONFLICT (key) DO UPDATE SET
      value_json = EXCLUDED.value_json,
      updated_at = EXCLUDED.updated_at
    `,
    [String(key || "default"), JSON.stringify(valueJson || {}), now]
  );
}

async function saveAdminSession(tokenHash, username, expiresAt) {
  const now = Date.now();
  await pool.query(
    `
    INSERT INTO admin_sessions (token_hash, username, expires_at, created_at)
    VALUES ($1, $2, $3, $4)
    ON CONFLICT (token_hash) DO UPDATE SET
      username = EXCLUDED.username,
      expires_at = EXCLUDED.expires_at
    `,
    [tokenHash, String(username), Number(expiresAt), now]
  );
}

async function getAdminSession(tokenHash) {
  const now = Date.now();
  const res = await pool.query(
    `SELECT username, expires_at FROM admin_sessions WHERE token_hash = $1 LIMIT 1`,
    [tokenHash]
  );
  const row = res.rows[0];
  if (!row) return null;
  const expiresAt = Number(row.expires_at || 0);
  if (now > expiresAt) {
    await pool.query(`DELETE FROM admin_sessions WHERE token_hash = $1`, [tokenHash]);
    return null;
  }
  return { username: row.username, expiresAt };
}

async function deleteAdminSession(tokenHash) {
  if (!tokenHash) return;
  await pool.query(`DELETE FROM admin_sessions WHERE token_hash = $1`, [tokenHash]);
}

async function pruneExpiredAdminSessions() {
  await pool.query(`DELETE FROM admin_sessions WHERE expires_at <= $1`, [Date.now()]);
}


async function loadHostModerationDb(ownerKey) {
  const key = String(ownerKey || "").trim().toLowerCase();
  if (!key) return null;
  const res = await pool.query(
    `SELECT mutes_json, bans_json, updated_at FROM host_moderation WHERE owner_key = $1 LIMIT 1`,
    [key]
  );
  const row = res.rows[0];
  if (!row) return null;
  return {
    mutes: row.mutes_json && typeof row.mutes_json === "object" ? row.mutes_json : {},
    bans: row.bans_json && typeof row.bans_json === "object" ? row.bans_json : {},
    updatedAt: Number(row.updated_at || 0),
  };
}

async function saveHostModerationDb(ownerKey, entry) {
  const key = String(ownerKey || "").trim().toLowerCase();
  if (!key) return;
  const now = Date.now();
  await pool.query(
    `
    INSERT INTO host_moderation (owner_key, mutes_json, bans_json, updated_at)
    VALUES ($1, $2::jsonb, $3::jsonb, $4)
    ON CONFLICT (owner_key) DO UPDATE SET
      mutes_json = EXCLUDED.mutes_json,
      bans_json = EXCLUDED.bans_json,
      updated_at = EXCLUDED.updated_at
    `,
    [
      key,
      JSON.stringify(entry?.mutes || {}),
      JSON.stringify(entry?.bans || {}),
      now,
    ]
  );
}

module.exports = {
  pool,
  initDb,
  loadLobbySettings,
  saveLobbySettings,
  saveAdminSession,
  getAdminSession,
  deleteAdminSession,
  pruneExpiredAdminSessions,
  loadHostModerationDb,
  saveHostModerationDb,
};
