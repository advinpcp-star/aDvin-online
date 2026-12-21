-- Dedicated per-owner host moderation table (PostgreSQL)
CREATE TABLE IF NOT EXISTS host_moderation (
  owner_key TEXT PRIMARY KEY,
  mutes_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  bans_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at BIGINT NOT NULL DEFAULT 0
);
