-- Track /d/ traffic separately so the daily breaker can pause share downloads
-- before owner downloads and API/login, while still counting every Worker request.
ALTER TABLE quota_daily ADD COLUMN download_requests INTEGER NOT NULL DEFAULT 0;
ALTER TABLE quota_daily ADD COLUMN share_download_requests INTEGER NOT NULL DEFAULT 0;
