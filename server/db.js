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
}

module.exports = { pool, initDb };
```[cite: 6]