-- Track /d/ traffic separately so the daily breaker can pause share downloads
-- before owner downloads and API/login, while still counting every Worker request.
-- Run exactly once. wrangler d1 migrations and selfhost _migrations already record
-- applied files; rerunning this file fails with duplicate column name.
ALTER TABLE quota_daily ADD COLUMN download_requests INTEGER NOT NULL DEFAULT 0;
ALTER TABLE quota_daily ADD COLUMN share_download_requests INTEGER NOT NULL DEFAULT 0;
