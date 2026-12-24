-- OpenDrive v1.4: Pluggable Storage Driver Instances, Encrypted Secrets & Routing Rules

CREATE TABLE IF NOT EXISTS storage_instances (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  read_only INTEGER NOT NULL DEFAULT 0,
  priority INTEGER NOT NULL DEFAULT 100,
  config_json TEXT NOT NULL DEFAULT '{}',
  secret_refs_json TEXT NOT NULL DEFAULT '{}',
  capacity_bytes INTEGER,
  hard_limit_bytes INTEGER,
  max_file_bytes INTEGER,
  used_bytes_cached INTEGER NOT NULL DEFAULT 0,
  object_count_cached INTEGER NOT NULL DEFAULT 0,
  health_status TEXT NOT NULL DEFAULT 'unknown',
  health_message TEXT,
  health_checked_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_storage_instances_priority ON storage_instances(priority, enabled);

CREATE TABLE IF NOT EXISTS storage_secrets (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL,
  field TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(instance_id, field)
);
CREATE INDEX IF NOT EXISTS idx_storage_secrets_instance ON storage_secrets(instance_id);

CREATE TABLE IF NOT EXISTS storage_routes (
  id TEXT PRIMARY KEY,
  position INTEGER NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  match_json TEXT NOT NULL DEFAULT '{}',
  target_instance_ids TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_storage_routes_pos ON storage_routes(position, enabled);

ALTER TABLE files ADD COLUMN storage_id TEXT;
ALTER TABLE upload_sessions ADD COLUMN storage_id TEXT;
ALTER TABLE file_chunks ADD COLUMN storage_id TEXT;
CREATE INDEX IF NOT EXISTS idx_files_storage ON files(storage_id);

INSERT OR IGNORE INTO storage_instances (id, type, name, enabled, read_only, priority, config_json, secret_refs_json, created_at, updated_at)
VALUES
  ('default-r2', 'r2', 'Cloudflare R2', 1, 0, 10, '{}', '{"kind":"binding"}', strftime('%s','now')*1000, strftime('%s','now')*1000),
  ('default-telegram', 'telegram', 'Telegram 频道', 1, 0, 20, '{}', '{"kind":"env"}', strftime('%s','now')*1000, strftime('%s','now')*1000);

UPDATE files SET storage_id = CASE driver
  WHEN 'r2' THEN 'default-r2'
  WHEN 'telegram' THEN 'default-telegram'
  ELSE 'default-' || driver
END WHERE storage_id IS NULL;

UPDATE upload_sessions SET storage_id = CASE driver
  WHEN 'r2' THEN 'default-r2'
  WHEN 'telegram' THEN 'default-telegram'
  ELSE 'default-' || driver
END WHERE storage_id IS NULL;
