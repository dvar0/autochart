-- One row per day, event and exact set of fields; n is how many times it was
-- counted that day. Nothing finer is kept.
CREATE TABLE IF NOT EXISTS counts (
  day TEXT NOT NULL,      -- 2026-11-02 (UTC)
  event TEXT NOT NULL,    -- generate_finished, exported, ...
  fields TEXT NOT NULL,   -- {"browser":"chrome","device":"desktop",...}, keys sorted
  n INTEGER NOT NULL,
  PRIMARY KEY (day, event, fields)
);

-- One row per in-app feedback message (Help and feedback → Send feedback).
-- Only the fields the sender chose are kept; the IP address and request
-- headers are never stored. Rows older than a year are deleted by the
-- Worker's daily cron.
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
