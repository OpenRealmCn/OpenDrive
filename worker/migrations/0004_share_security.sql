-- OpenDrive v1.4: Share enhancements, TOTP 2FA, Passkeys, Audit logs, Alert dedup

-- 1. Extend shares table for folder sharing, enable/disable, and view stats
ALTER TABLE shares ADD COLUMN target_type TEXT NOT NULL DEFAULT 'file';
ALTER TABLE shares ADD COLUMN folder_id TEXT;
ALTER TABLE shares ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1;
ALTER TABLE shares ADD COLUMN view_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE shares ADD COLUMN last_accessed_at INTEGER;
ALTER TABLE shares ADD COLUMN updated_at INTEGER;

CREATE INDEX IF NOT EXISTS idx_shares_folder ON shares(folder_id) WHERE revoked_at IS NULL;

-- 2. Share daily access statistics
CREATE TABLE IF NOT EXISTS share_daily_stats (
  share_token TEXT NOT NULL,
  date_utc TEXT NOT NULL,
  views INTEGER NOT NULL DEFAULT 0,
  downloads INTEGER NOT NULL DEFAULT 0,
  unique_visitors INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (share_token, date_utc)
);

-- 3. Share unique visitor daily dedup (hashed IP + UA)
CREATE TABLE IF NOT EXISTS share_visitors (
  share_token TEXT NOT NULL,
  date_utc TEXT NOT NULL,
  visitor_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (share_token, date_utc, visitor_hash)
);
CREATE INDEX IF NOT EXISTS idx_share_visitors_date ON share_visitors(date_utc);

-- 4. Passkeys (WebAuthn credentials)
CREATE TABLE IF NOT EXISTS passkeys (
  id TEXT PRIMARY KEY,
  credential_id TEXT NOT NULL UNIQUE,
  public_key TEXT NOT NULL,
  counter INTEGER NOT NULL DEFAULT 0,
  transports TEXT,
  device_type TEXT,
  backed_up INTEGER NOT NULL DEFAULT 0,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);

-- 5. WebAuthn challenges (short-lived)
CREATE TABLE IF NOT EXISTS webauthn_challenges (
  id TEXT PRIMARY KEY,
  challenge TEXT NOT NULL,
  kind TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_webauthn_challenges_exp ON webauthn_challenges(expires_at);

-- 6. TOTP one-time recovery codes (stored hashed)
CREATE TABLE IF NOT EXISTS totp_recovery_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);

-- 7. Audit logs
CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  target TEXT,
  meta TEXT,
  ip TEXT,
  user_agent TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_action_created ON audit_logs(action, created_at DESC);

-- 8. Alert notification deduplication
CREATE TABLE IF NOT EXISTS alert_notifications (
  dedup_key TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  message TEXT
);
CREATE INDEX IF NOT EXISTS idx_alert_notifications_sent ON alert_notifications(sent_at);
