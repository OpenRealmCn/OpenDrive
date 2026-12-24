-- OpenDrive v1.0 D1 Schema

-- 1. 目录表
CREATE TABLE IF NOT EXISTS folders (
  id TEXT PRIMARY KEY,
  parent_id TEXT,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_folders_parent_name
  ON folders(COALESCE(parent_id, ''), name) WHERE deleted_at IS NULL;

-- 2. 文件元数据表
CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY,
  folder_id TEXT,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  mime TEXT NOT NULL DEFAULT 'application/octet-stream',
  sha256 TEXT,
  driver TEXT NOT NULL,
  storage_key TEXT,
  chunk_size INTEGER NOT NULL DEFAULT 0,
  chunk_count INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'uploading',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_files_folder_status ON files(folder_id, status) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_files_driver_status ON files(driver, status) WHERE deleted_at IS NULL;

-- 3. 分片表
CREATE TABLE IF NOT EXISTS file_chunks (
  file_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT,
  remote_id TEXT NOT NULL,
  remote_meta TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (file_id, chunk_index)
);

-- 4. 上传会话表
CREATE TABLE IF NOT EXISTS upload_sessions (
  id TEXT PRIMARY KEY,
  file_id TEXT NOT NULL,
  driver TEXT NOT NULL,
  remote_upload_id TEXT,
  total_size INTEGER NOT NULL,
  chunk_size INTEGER NOT NULL,
  chunk_count INTEGER NOT NULL,
  uploaded_parts TEXT NOT NULL DEFAULT '[]',
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_upload_sessions_expires ON upload_sessions(expires_at);

-- 5. 分享表
CREATE TABLE IF NOT EXISTS shares (
  token TEXT PRIMARY KEY,
  file_id TEXT NOT NULL,
  password_hash TEXT,
  expires_at INTEGER,
  max_downloads INTEGER,
  download_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_shares_file ON shares(file_id) WHERE revoked_at IS NULL;

-- 6. 每日用量统计表
CREATE TABLE IF NOT EXISTS quota_daily (
  date_utc TEXT PRIMARY KEY,
  worker_requests INTEGER NOT NULL DEFAULT 0,
  r2_class_a INTEGER NOT NULL DEFAULT 0,
  r2_class_b INTEGER NOT NULL DEFAULT 0,
  tg_uploads INTEGER NOT NULL DEFAULT 0,
  cdn_egress_bytes INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

-- 7. 系统动态配置表
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
