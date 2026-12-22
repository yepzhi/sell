-- Add social/WhatsApp channels and search run history log
ALTER TABLE prospects ADD COLUMN phone TEXT DEFAULT '';
ALTER TABLE prospects ADD COLUMN instagram_url TEXT DEFAULT '';
ALTER TABLE prospects ADD COLUMN facebook_url TEXT DEFAULT '';
ALTER TABLE outbox ADD COLUMN channel TEXT DEFAULT 'email';

CREATE TABLE IF NOT EXISTS search_runs (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'osm',
  query TEXT NOT NULL,
  city TEXT DEFAULT '',
  found_count INTEGER NOT NULL DEFAULT 0,
  added_count INTEGER NOT NULL DEFAULT 0,
  results_preview_json TEXT DEFAULT '[]',
  ran_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_search_runs_ran_at ON search_runs(ran_at DESC);
