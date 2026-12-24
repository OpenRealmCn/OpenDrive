-- OpenDrive v1.1: Instant upload / deduplication support

ALTER TABLE files ADD COLUMN content_ref_id TEXT;

CREATE INDEX IF NOT EXISTS idx_files_sha256_size
  ON files(sha256, size)
  WHERE status = 'ready' AND deleted_at IS NULL AND sha256 IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_files_content_ref
  ON files(content_ref_id)
  WHERE deleted_at IS NULL AND content_ref_id IS NOT NULL;
