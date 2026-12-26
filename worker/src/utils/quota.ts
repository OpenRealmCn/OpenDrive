import {
  DEFAULT_UPLOAD_CONFIG,
  type DownloadEndpoint,
  type FileViewMode,
  type QuotaMetric,
  type QuotaStatus,
  type R2DownloadMode,
  type R2RoutingLimits,
  type SiteConfig,
  type TelegramStorageStats,
  type ThemeMode,
  type ThemePresetId,
  type UploadConfig,
  type UploadDriverChoice,
} from '@shared/types';
import { parseTelegramBotPool } from '../drivers/telegram';
import { getDedupStats } from './dedup';
import { getEndpointSecretStatuses } from '../cdn/secrets';
import type { Env } from '../env';
import { isTruthyEnv, parseIntEnv } from '../env';

export const R2_SAFE_MIN_BYTES = 1 * 1024 * 1024 * 1024; // 1 GiB
export const R2_SAFE_MAX_SOFT_BYTES = 9_878_424_780; // ~9.2 GiB
export const R2_SAFE_MAX_HARD_BYTES = 10_200_547_328; // 9.5 GiB (free tier cap is 10 GB)

export const DEFAULT_SITE_CONFIG: SiteConfig = {
  siteTitle: 'OpenDrive',
  siteAnnouncement: '',
  defaultThemeMode: 'system',
  defaultThemePreset: 'cloudBlue',
  defaultViewMode: 'list',
  defaultUploadDriver: 'auto',
  defaultShareExpiryDays: 7,
  concurrentDownloadAcceleration: false,
};

const VALID_THEME_MODES = new Set<ThemeMode>(['system', 'light', 'dark']);
const VALID_THEME_PRESETS = new Set<ThemePresetId>([
  'cloudBlue',
  'indigo',
  'teal',
  'emerald',
  'violet',
  'amber',
  'rose',
]);
const VALID_VIEW_MODES = new Set<FileViewMode>(['list', 'grid']);
const VALID_UPLOAD_DRIVERS = new Set<UploadDriverChoice>(['auto', 'r2', 'telegram']);

export function sanitizeSiteConfig(raw: Partial<SiteConfig> | null | undefined, base: SiteConfig = DEFAULT_SITE_CONFIG): SiteConfig {
  if (!raw || typeof raw !== 'object') return { ...base };
  const siteTitle =
    typeof raw.siteTitle === 'string' && raw.siteTitle.trim()
      ? raw.siteTitle.trim().slice(0, 48)
      : base.siteTitle;
  const siteAnnouncement =
    typeof raw.siteAnnouncement === 'string'
      ? raw.siteAnnouncement.trim().slice(0, 240)
      : base.siteAnnouncement;
  const defaultThemeMode =
    raw.defaultThemeMode && VALID_THEME_MODES.has(raw.defaultThemeMode)
      ? raw.defaultThemeMode
      : base.defaultThemeMode;
  const defaultThemePreset =
    raw.defaultThemePreset && VALID_THEME_PRESETS.has(raw.defaultThemePreset)
      ? raw.defaultThemePreset
      : base.defaultThemePreset;
  const defaultViewMode =
    raw.defaultViewMode && VALID_VIEW_MODES.has(raw.defaultViewMode)
      ? raw.defaultViewMode
      : base.defaultViewMode;
  const defaultUploadDriver =
    raw.defaultUploadDriver && VALID_UPLOAD_DRIVERS.has(raw.defaultUploadDriver)
      ? raw.defaultUploadDriver
      : base.defaultUploadDriver;
  const concurrentDownloadAcceleration =
    typeof raw.concurrentDownloadAcceleration === 'boolean'
      ? raw.concurrentDownloadAcceleration
      : base.concurrentDownloadAcceleration === true;
  let defaultShareExpiryDays = base.defaultShareExpiryDays;
  if (raw.defaultShareExpiryDays === null) {
    defaultShareExpiryDays = null;
  } else if (
    typeof raw.defaultShareExpiryDays === 'number' &&
    Number.isFinite(raw.defaultShareExpiryDays) &&
    raw.defaultShareExpiryDays >= 1 &&
    raw.defaultShareExpiryDays <= 365
  ) {
    defaultShareExpiryDays = Math.floor(raw.defaultShareExpiryDays);
  }
  return {
    siteTitle,
    siteAnnouncement,
    defaultThemeMode,
    defaultThemePreset,
    defaultViewMode,
    defaultUploadDriver,
    defaultShareExpiryDays,
    concurrentDownloadAcceleration,
  };
}

export async function getSiteConfig(db: D1Database): Promise<SiteConfig> {
  const stored = await getSetting<Partial<SiteConfig> | null>(db, 'site_config', null);
  return sanitizeSiteConfig(stored, DEFAULT_SITE_CONFIG);
}

export const SHARE_DOWNLOAD_CONCURRENCY_SETTING_KEY = 'share_download_max_concurrent';
export const SHARE_DOWNLOAD_CONCURRENCY_DEFAULT = 32;
const SHARE_DOWNLOAD_CONCURRENCY_CACHE_MS = 5_000;

let shareDownloadConcurrencyCache: { value: number; expiresAt: number } | null = null;

export function clearShareDownloadMaxConcurrentCache(): void {
  shareDownloadConcurrencyCache = null;
}

export function parseShareDownloadMaxConcurrent(stored: unknown): number {
  if (typeof stored !== 'number' || !Number.isInteger(stored) || stored < 1 || stored > 128) {
    return SHARE_DOWNLOAD_CONCURRENCY_DEFAULT;
  }
  return stored;
}

export async function getShareDownloadMaxConcurrent(db: D1Database): Promise<number> {
  const now = Date.now();
  if (shareDownloadConcurrencyCache && shareDownloadConcurrencyCache.expiresAt > now) {
    return shareDownloadConcurrencyCache.value;
  }
  try {
    const stored = await getSetting<unknown>(db, SHARE_DOWNLOAD_CONCURRENCY_SETTING_KEY, null);
    const value =
      stored === null || stored === undefined
        ? SHARE_DOWNLOAD_CONCURRENCY_DEFAULT
        : parseShareDownloadMaxConcurrent(stored);
    shareDownloadConcurrencyCache = {
      value,
      expiresAt: now + SHARE_DOWNLOAD_CONCURRENCY_CACHE_MS,
    };
    return value;
  } catch {
    return SHARE_DOWNLOAD_CONCURRENCY_DEFAULT;
  }
}

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, Math.round(val)));
}

export function sanitizeUploadConfig(
  raw: Partial<UploadConfig> | null | undefined,
  base: UploadConfig = DEFAULT_UPLOAD_CONFIG
): UploadConfig {
  if (!raw || typeof raw !== 'object') return { ...base };
  return {
    telegramConcurrency: clampInt(raw.telegramConcurrency, 1, 6, base.telegramConcurrency),
    proxyConcurrency: clampInt(raw.proxyConcurrency, 1, 8, base.proxyConcurrency),
    maxRetries: clampInt(raw.maxRetries, 1, 10, base.maxRetries),
    retryBaseDelayMs: clampInt(raw.retryBaseDelayMs, 500, 10_000, base.retryBaseDelayMs),
    autoDowngradeOn429:
      typeof raw.autoDowngradeOn429 === 'boolean'
        ? raw.autoDowngradeOn429
        : base.autoDowngradeOn429,
    stepUpSuccessThreshold: clampInt(raw.stepUpSuccessThreshold, 2, 30, base.stepUpSuccessThreshold),
    stallTimeoutSec: clampInt(raw.stallTimeoutSec, 15, 300, base.stallTimeoutSec),
    instantUploadEnabled:
      typeof raw.instantUploadEnabled === 'boolean'
        ? raw.instantUploadEnabled
        : base.instantUploadEnabled,
    fileConcurrency: clampInt(
      raw.fileConcurrency,
      1,
      6,
      base.fileConcurrency ?? DEFAULT_UPLOAD_CONFIG.fileConcurrency
    ),
  };
}

export async function getUploadConfig(db: D1Database): Promise<UploadConfig> {
  const stored = await getSetting<Partial<UploadConfig> | null>(db, 'upload_config', null);
  return sanitizeUploadConfig(stored, DEFAULT_UPLOAD_CONFIG);
}


export async function getEffectiveR2Limits(env: Env): Promise<R2RoutingLimits> {
  const envSoft = parseIntEnv(env.R2_SOFT_LIMIT_BYTES, 9_126_805_504);
  const envHard = parseIntEnv(env.R2_HARD_LIMIT_BYTES, 10_200_547_328);
  const maxHard = Math.min(envHard, R2_SAFE_MAX_HARD_BYTES);
  const maxSoft = Math.min(maxHard, R2_SAFE_MAX_SOFT_BYTES);

  const [storedSoft, storedHard] = await Promise.all([
    getSetting<number | null>(env.DB, 'r2_soft_limit_bytes', null),
    getSetting<number | null>(env.DB, 'r2_hard_limit_bytes', null),
  ]);

  let hardLimitBytes =
    typeof storedHard === 'number' && Number.isFinite(storedHard)
      ? Math.floor(storedHard)
      : envHard;
  hardLimitBytes = Math.max(R2_SAFE_MIN_BYTES, Math.min(maxHard, hardLimitBytes));

  let softLimitBytes =
    typeof storedSoft === 'number' && Number.isFinite(storedSoft)
      ? Math.floor(storedSoft)
      : envSoft;
  softLimitBytes = Math.max(R2_SAFE_MIN_BYTES, Math.min(Math.min(maxSoft, hardLimitBytes), softLimitBytes));

  return {
    softLimitBytes,
    hardLimitBytes,
    maxSoftLimitBytes: maxSoft,
    maxHardLimitBytes: maxHard,
  };
}

export function maskChannelId(channelId: string | undefined): string | null {
  const trimmed = channelId?.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 7) return trimmed;
  return `${trimmed.slice(0, 5)}***${trimmed.slice(-4)}`;
}

export async function getTelegramStorageStats(env: Env): Promise<TelegramStorageStats> {
  const [countRow, physRow] = await Promise.all([
    env.DB.prepare(
      `SELECT COUNT(*) AS cnt
       FROM files
       WHERE driver = 'telegram' AND status IN ('uploading', 'ready') AND deleted_at IS NULL`
    ).first<{ cnt: number }>(),
    env.DB.prepare(
      `SELECT COALESCE(SUM(group_size), 0) AS total
       FROM (
         SELECT MAX(size) AS group_size
         FROM files
         WHERE driver = 'telegram' AND status IN ('uploading', 'ready') AND deleted_at IS NULL
         GROUP BY COALESCE(content_ref_id, id)
       )`
    ).first<{ total: number }>(),
  ]);
  const row = { cnt: countRow?.cnt ?? 0, total: physRow?.total ?? 0 };

  const botPool = parseTelegramBotPool(env);
  return {
    enabled: isTruthyEnv(env.TG_ENABLED),
    configured: botPool.length > 0 && Boolean(env.TG_CHANNEL_ID?.trim()),
    botCount: botPool.length,
    fileCount: Number(row?.cnt ?? 0),
    usedBytes: Number(row?.total ?? 0),
    channelIdMasked: maskChannelId(env.TG_CHANNEL_ID),
  };
}

export function getUtcDateStr(now = new Date()): string {
  return now.toISOString().slice(0, 10); // YYYY-MM-DD
}

export function getUtcMonthPrefix(now = new Date()): string {
  return now.toISOString().slice(0, 7); // YYYY-MM
}

export interface QuotaDelta {
  workerRequests?: number;
  downloadRequests?: number;
  shareDownloadRequests?: number;
  r2ClassA?: number;
  r2ClassB?: number;
  tgUploads?: number;
  cdnEgressBytes?: number;
}

export async function recordQuotaDelta(
  db: D1Database,
  delta: QuotaDelta,
  now = new Date()
): Promise<void> {
  const wr = delta.workerRequests ?? 0;
  const dl = delta.downloadRequests ?? 0;
  const shareDl = delta.shareDownloadRequests ?? 0;
  const ra = delta.r2ClassA ?? 0;
  const rb = delta.r2ClassB ?? 0;
  const tg = delta.tgUploads ?? 0;
  const cdn = delta.cdnEgressBytes ?? 0;
  if (wr === 0 && dl === 0 && shareDl === 0 && ra === 0 && rb === 0 && tg === 0 && cdn === 0) return;

  const dateUtc = getUtcDateStr(now);
  const ts = now.getTime();
  await db
    .prepare(
      `INSERT INTO quota_daily (date_utc, worker_requests, r2_class_a, r2_class_b, tg_uploads, cdn_egress_bytes, download_requests, share_download_requests, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(date_utc) DO UPDATE SET
         worker_requests = worker_requests + excluded.worker_requests,
         r2_class_a = r2_class_a + excluded.r2_class_a,
         r2_class_b = r2_class_b + excluded.r2_class_b,
         tg_uploads = tg_uploads + excluded.tg_uploads,
         cdn_egress_bytes = cdn_egress_bytes + excluded.cdn_egress_bytes,
         download_requests = download_requests + excluded.download_requests,
         share_download_requests = share_download_requests + excluded.share_download_requests,
         updated_at = excluded.updated_at`
    )
    .bind(dateUtc, wr, ra, rb, tg, cdn, dl, shareDl, ts)
    .run();
}

export async function getSetting<T>(db: D1Database, key: string, fallback: T): Promise<T> {
  const row = await db
    .prepare('SELECT value FROM settings WHERE key = ?')
    .bind(key)
    .first<{ value: string }>();
  if (!row) return fallback;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return fallback;
  }
}

export async function setSetting(db: D1Database, key: string, value: unknown): Promise<void> {
  const now = Date.now();
  await db
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
    .bind(key, JSON.stringify(value), now)
    .run();
}

export async function getTokenVersion(db: D1Database): Promise<number> {
  const ver = await getSetting<number>(db, 'token_version', 1);
  return typeof ver === 'number' && Number.isInteger(ver) && ver >= 1 ? ver : 1;
}

export async function bumpTokenVersion(db: D1Database): Promise<number> {
  const next = (await getTokenVersion(db)) + 1;
  await setSetting(db, 'token_version', next);
  return next;
}

export function getDefaultEndpoints(env: Env): DownloadEndpoint[] {
  if (isTruthyEnv(env.LOCAL_STORAGE) && !env.DEFAULT_DL_ORIGIN?.trim()) {
    return [
      {
        id: 'local',
        name: '本机直连 (Self-Hosted)',
        baseUrl: '',
        enabled: true,
        priority: 100,
        monthlyQuotaBytes: null,
        isCdn: false,
      },
    ];
  }
  const baseUrl = (env.DEFAULT_DL_ORIGIN || 'https://dl-cf.example.com').replace(/\/+$/, '');
  return [
    {
      id: 'dl-cf',
      name: 'Cloudflare 默认 (出站免费)',
      baseUrl,
      enabled: true,
      priority: 100,
      monthlyQuotaBytes: null,
      isCdn: false,
    },
  ];
}

export async function getConfiguredEndpoints(env: Env): Promise<DownloadEndpoint[]> {
  const stored = await getSetting<DownloadEndpoint[] | null>(env.DB, 'download_endpoints', null);
  if (Array.isArray(stored) && stored.length > 0) {
    return stored.map((ep) => {
      const { secrets: _dropSecrets, secretStatus: _dropStatus, ...rest } = ep;
      return {
        ...rest,
        type: ep.type || 'direct',
        baseUrl: ep.baseUrl.replace(/\/+$/, ''),
      };
    });
  }
  return getDefaultEndpoints(env);
}

export interface MonthlyQuotaAgg {
  r2ClassA: number;
  r2ClassB: number;
  tgUploads: number;
  cdnEgressBytes: number;
}

export async function getMonthlyQuota(db: D1Database, now = new Date()): Promise<MonthlyQuotaAgg> {
  const prefix = `${getUtcMonthPrefix(now)}-%`;
  const row = await db
    .prepare(
      `SELECT
         COALESCE(SUM(r2_class_a), 0) AS r2_class_a,
         COALESCE(SUM(r2_class_b), 0) AS r2_class_b,
         COALESCE(SUM(tg_uploads), 0) AS tg_uploads,
         COALESCE(SUM(cdn_egress_bytes), 0) AS cdn_egress_bytes
       FROM quota_daily
       WHERE date_utc LIKE ?`
    )
    .bind(prefix)
    .first<{
      r2_class_a: number;
      r2_class_b: number;
      tg_uploads: number;
      cdn_egress_bytes: number;
    }>();
  return {
    r2ClassA: Number(row?.r2_class_a ?? 0),
    r2ClassB: Number(row?.r2_class_b ?? 0),
    tgUploads: Number(row?.tg_uploads ?? 0),
    cdnEgressBytes: Number(row?.cdn_egress_bytes ?? 0),
  };
}

export async function getTodayWorkerRequests(db: D1Database, now = new Date()): Promise<number> {
  const usage = await getTodayQuotaUsage(db, now);
  return usage.workerRequests;
}

export interface TodayQuotaUsage {
  workerRequests: number;
  downloadRequests: number;
  shareDownloadRequests: number;
}

export async function getTodayQuotaUsage(db: D1Database, now = new Date()): Promise<TodayQuotaUsage> {
  const row = await db
    .prepare(
      'SELECT worker_requests, download_requests, share_download_requests FROM quota_daily WHERE date_utc = ?'
    )
    .bind(getUtcDateStr(now))
    .first<{
      worker_requests: number;
      download_requests?: number;
      share_download_requests?: number;
    }>();
  return {
    workerRequests: Number(row?.worker_requests ?? 0),
    downloadRequests: Number(row?.download_requests ?? 0),
    shareDownloadRequests: Number(row?.share_download_requests ?? 0),
  };
}

/** Flush download counters after this many noted requests in one isolate. */
export const DOWNLOAD_QUOTA_FLUSH_EVERY_N = 10;
/** Delayed end-of-batch flush after the last request in an isolate. */
export const DOWNLOAD_QUOTA_FLUSH_DELAY_MS = 2_500;
/** Short backoff before retrying a failed counter flush. */
export const DOWNLOAD_QUOTA_RETRY_BACKOFF_MS = 1_000;

interface PendingDownloadQuota {
  dateUtc: string;
  workerRequests: number;
  downloadRequests: number;
  shareDownloadRequests: number;
  noted: number;
  lastFlushMs: number;
}

function emptyPending(now = Date.now()): PendingDownloadQuota {
  return {
    dateUtc: getUtcDateStr(new Date(now)),
    workerRequests: 0,
    downloadRequests: 0,
    shareDownloadRequests: 0,
    noted: 0,
    lastFlushMs: now,
  };
}

let pendingDownloadQuota = emptyPending();
let downloadQuotaWriteFailed = false;
let lastFailedFlushMs = 0;
let delayedFlush: Promise<void> | null = null;
let flushGeneration = 0;

export function resetDownloadQuotaBatchForTests(): void {
  pendingDownloadQuota = emptyPending();
  downloadQuotaWriteFailed = false;
  lastFailedFlushMs = 0;
  delayedFlush = null;
  flushGeneration += 1;
}

export function hasPendingDownloadQuota(): boolean {
  return pendingDownloadQuota.noted > 0;
}

export function isDownloadQuotaWriteFailed(): boolean {
  return downloadQuotaWriteFailed;
}

export function noteDownloadQuota(delta: {
  workerRequests?: number;
  downloadRequests?: number;
  shareDownloadRequests?: number;
}): void {
  const today = getUtcDateStr();
  if (pendingDownloadQuota.dateUtc !== today) {
    pendingDownloadQuota = emptyPending();
  }
  pendingDownloadQuota.workerRequests += delta.workerRequests ?? 0;
  pendingDownloadQuota.downloadRequests += delta.downloadRequests ?? 0;
  pendingDownloadQuota.shareDownloadRequests += delta.shareDownloadRequests ?? 0;
  pendingDownloadQuota.noted += 1;
}

export async function flushDownloadQuota(
  db: D1Database,
  force = false,
  nowMs = Date.now()
): Promise<boolean> {
  if (pendingDownloadQuota.noted === 0) return !downloadQuotaWriteFailed;
  if (
    downloadQuotaWriteFailed &&
    nowMs - lastFailedFlushMs < DOWNLOAD_QUOTA_RETRY_BACKOFF_MS
  ) {
    return false;
  }
  const due = force || pendingDownloadQuota.noted >= DOWNLOAD_QUOTA_FLUSH_EVERY_N;
  if (!due) return !downloadQuotaWriteFailed;

  const snap = { ...pendingDownloadQuota };
  pendingDownloadQuota = emptyPending(nowMs);
  try {
    await recordQuotaDelta(db, {
      workerRequests: snap.workerRequests,
      downloadRequests: snap.downloadRequests,
      shareDownloadRequests: snap.shareDownloadRequests,
    });
    downloadQuotaWriteFailed = false;
    lastFailedFlushMs = 0;
    return true;
  } catch (err) {
    pendingDownloadQuota.workerRequests += snap.workerRequests;
    pendingDownloadQuota.downloadRequests += snap.downloadRequests;
    pendingDownloadQuota.shareDownloadRequests += snap.shareDownloadRequests;
    pendingDownloadQuota.noted += snap.noted;
    downloadQuotaWriteFailed = true;
    lastFailedFlushMs = nowMs;
    console.error('Download quota flush failed:', err);
    return false;
  }
}

export function scheduleDownloadQuotaFlush(
  db: D1Database,
  waitUntil?: (promise: Promise<unknown>) => void
): void {
  if (pendingDownloadQuota.noted === 0 || delayedFlush) return;
  const generation = flushGeneration;
  const task = (async () => {
    await new Promise((resolve) => setTimeout(resolve, DOWNLOAD_QUOTA_FLUSH_DELAY_MS));
    if (generation !== flushGeneration) return;
    delayedFlush = null;
    await flushDownloadQuota(db, true);
    if (pendingDownloadQuota.noted > 0) {
      scheduleDownloadQuotaFlush(db, waitUntil);
    }
  })();
  delayedFlush = task;
  if (waitUntil) waitUntil(task);
  else void task;
}

export async function getEffectiveQuotaUsage(db: D1Database): Promise<TodayQuotaUsage> {
  const persisted = await getTodayQuotaUsage(db);
  return {
    workerRequests: persisted.workerRequests + pendingDownloadQuota.workerRequests,
    downloadRequests: persisted.downloadRequests + pendingDownloadQuota.downloadRequests,
    shareDownloadRequests:
      persisted.shareDownloadRequests + pendingDownloadQuota.shareDownloadRequests,
  };
}

export async function getR2UsedBytes(db: D1Database): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COALESCE(SUM(group_size), 0) AS total
       FROM (
         SELECT MAX(size) AS group_size
         FROM files
         WHERE driver = 'r2' AND status IN ('uploading', 'ready') AND deleted_at IS NULL
         GROUP BY COALESCE(content_ref_id, id)
       )`
    )
    .first<{ total: number }>();
  return Number(row?.total ?? 0);
}

export function filterAvailableEndpoints(
  endpoints: DownloadEndpoint[],
  monthlyCdnEgressBytes: number
): DownloadEndpoint[] {
  return endpoints
    .filter((ep) => {
      if (!ep.enabled) return false;
      if (ep.monthlyQuotaBytes !== null && ep.monthlyQuotaBytes > 0) {
        // Auto-downgrade when monthly CDN egress >= 80% of free quota
        if (monthlyCdnEgressBytes >= ep.monthlyQuotaBytes * 0.8) {
          return false;
        }
      }
      return true;
    })
    .sort((a, b) => a.priority - b.priority);
}

export function computeMetric(used: number, softLimit: number, hardLimit: number): QuotaMetric {
  const percent = hardLimit > 0 ? Math.min(100, Math.round((used / hardLimit) * 1000) / 10) : 0;
  let status: 'ok' | 'soft' | 'hard' = 'ok';
  if (hardLimit > 0 && used >= hardLimit) status = 'hard';
  else if (softLimit > 0 && used >= softLimit) status = 'soft';
  return { used, softLimit, hardLimit, percent, status };
}

export async function getEffectiveR2DownloadMode(env: Env): Promise<R2DownloadMode> {
  const override = await getSetting<R2DownloadMode | null>(env.DB, 'r2_download_mode', null);
  if (override === 'presigned' || override === 'proxy') return override;
  return env.R2_DOWNLOAD_MODE === 'proxy' ? 'proxy' : 'presigned';
}

export async function buildQuotaStatus(env: Env, now = new Date()): Promise<QuotaStatus> {
  const dateUtc = getUtcDateStr(now);
  const monthUtc = getUtcMonthPrefix(now);

  const [
    todayRow,
    monthly,
    r2Used,
    endpoints,
    readOnly,
    r2DownloadMode,
    publicShareCache,
    siteConfig,
    uploadConfig,
    shareDownloadMaxConcurrent,
    telegramStats,
    r2RoutingLimits,
  ] = await Promise.all([
    env.DB.prepare('SELECT worker_requests, r2_class_a, tg_uploads FROM quota_daily WHERE date_utc = ?')
      .bind(dateUtc)
      .first<{ worker_requests: number; r2_class_a: number; tg_uploads: number }>(),
    getMonthlyQuota(env.DB, now),
    getR2UsedBytes(env.DB),
    getConfiguredEndpoints(env),
    getSetting<boolean>(env.DB, 'read_only_circuit_breaker', false),
    getEffectiveR2DownloadMode(env),
    getSetting<boolean>(env.DB, 'public_share_cache_enabled', false),
    getSiteConfig(env.DB),
    getUploadConfig(env.DB),
    getShareDownloadMaxConcurrent(env.DB),
    getTelegramStorageStats(env),
    getEffectiveR2Limits(env),
  ]);

  const workerSoft = parseIntEnv(env.WORKER_DAILY_SOFT_LIMIT, 70_000);
  const workerHard = parseIntEnv(env.WORKER_DAILY_HARD_LIMIT, 85_000);
  const classAHard = parseIntEnv(env.R2_CLASS_A_LIMIT, 800_000);
  const classASoft = Math.floor(classAHard * (650_000 / 800_000));
  const classBHard = parseIntEnv(env.R2_CLASS_B_LIMIT, 8_000_000);
  const classBSoft = Math.floor(classBHard * (6_500_000 / 8_000_000));

  // Estimate today's D1 writes conservatively from tracked mutating operations
  const estimatedD1Writes =
    Number(todayRow?.worker_requests ?? 0) * 2 + Number(todayRow?.tg_uploads ?? 0) * 2;

  const cdnQuota = endpoints.reduce((acc, ep) => {
    if (ep.enabled && ep.monthlyQuotaBytes && ep.monthlyQuotaBytes > 0) {
      return acc + ep.monthlyQuotaBytes;
    }
    return acc;
  }, 0);

  const [dedupStats, secretStatusMap] = await Promise.all([
    getDedupStats(env.DB, uploadConfig.instantUploadEnabled),
    getEndpointSecretStatuses(env, endpoints.map((e) => e.id)),
  ]);
  const endpointsWithStatus: DownloadEndpoint[] = endpoints.map((ep) => ({
    ...ep,
    type: ep.type || 'direct',
    secretStatus: secretStatusMap.get(ep.id),
  }));

  return {
    dateUtc,
    monthUtc,
    readOnlyCircuitBreaker: readOnly,
    r2DownloadMode,
    publicShareCacheEnabled: publicShareCache,
    endpoints: endpointsWithStatus,
    metrics: {
      workerRequestsToday: computeMetric(
        Number(todayRow?.worker_requests ?? 0),
        workerSoft,
        workerHard
      ),
      r2StorageBytes: computeMetric(
        r2Used,
        r2RoutingLimits.softLimitBytes,
        r2RoutingLimits.hardLimitBytes
      ),
      r2ClassAMonth: computeMetric(monthly.r2ClassA, classASoft, classAHard),
      r2ClassBMonth: computeMetric(monthly.r2ClassB, classBSoft, classBHard),
      d1WritesToday: computeMetric(estimatedD1Writes, 60_000, 80_000),
      cdnEgressMonth: computeMetric(
        monthly.cdnEgressBytes,
        Math.floor(cdnQuota * 0.8),
        Math.floor(cdnQuota * 0.85)
      ),
    },
    telegramUploadsMonth: monthly.tgUploads,
    siteConfig,
    uploadConfig,
    shareDownloadMaxConcurrent,
    telegramStats,
    r2RoutingLimits,
    dedupStats,
  };
}
