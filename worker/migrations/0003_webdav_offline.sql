-- OpenDrive Migration 0003: WebDAV settings (via settings table) & Offline Download jobs

CREATE TABLE IF NOT EXISTS offline_jobs (
  id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  file_name TEXT,
  folder_id TEXT,
  driver_choice TEXT NOT NULL DEFAULT 'auto',
  resolved_driver TEXT,
  file_id TEXT,
  storage_key TEXT,
  remote_upload_id TEXT,
  uploaded_parts TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'queued',
  total_bytes INTEGER,
  downloaded_bytes INTEGER NOT NULL DEFAULT 0,
  chunk_size INTEGER NOT NULL DEFAULT 0,
  next_chunk_index INTEGER NOT NULL DEFAULT 0,
  accept_ranges INTEGER NOT NULL DEFAULT 0,
  mime TEXT NOT NULL DEFAULT 'application/octet-stream',
  etag TEXT,
  error_message TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_offline_jobs_status_created
  ON offline_jobs(status, created_at DESC);
