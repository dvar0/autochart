-- Migration 0002: the in-app feedback table (POST /api/feedback).
-- Apply to the existing database with
--   npx wrangler d1 execute autochart-usage --remote --config cloudflare/usage-counts/wrangler.toml --file cloudflare/usage-counts/migrations/0002_feedback.sql
-- New databases get the same table from schema.sql.
CREATE TABLE IF NOT EXISTS feedback (
  id TEXT PRIMARY KEY,
  created TEXT NOT NULL,  -- 2026-11-02T14:35Z (UTC, to the minute)
  kind TEXT NOT NULL,     -- idea, problem, other
  text TEXT NOT NULL,
  contact TEXT NOT NULL DEFAULT '',
  version TEXT NOT NULL DEFAULT '',
  os TEXT NOT NULL DEFAULT '',
  client TEXT NOT NULL,   -- desktop or web
  lang TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS feedback_created_idx ON feedback (created);
