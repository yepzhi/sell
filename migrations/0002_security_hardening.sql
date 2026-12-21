-- Security Hardening Migration v1.1
-- 1. Persistent D1 rate-limiting across Cloudflare Worker isolates (prevents PIN brute-force)
-- 2. Persistent security audit log (zero-cost observability when [observability] enabled = false)

CREATE TABLE IF NOT EXISTS auth_rate_limits (
  key TEXT PRIMARY KEY,
  failures INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL,
  locked_until INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS security_audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type TEXT NOT NULL, -- 'login_ok' | 'login_fail' | 'login_locked' | 'outbox_approve' | 'outbox_send' | 'settings_change'
  actor TEXT NOT NULL,      -- 'admin' | 'engine' | 'anonymous'
  ip TEXT DEFAULT '',
  detail TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_audit_created_at ON security_audit_logs(created_at DESC);
