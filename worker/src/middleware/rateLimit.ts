import type { MiddlewareHandler } from 'hono';
import type { Env } from '../env';
import { getSetting, setSetting } from '../utils/quota';
import { jsonError } from '../utils/range';
import { getClientIp, verifyAdminCookie } from './auth';

interface BucketState {
  tokens: number;
  lastRefillMs: number;
}

export class TokenBucketLimiter {
  private readonly buckets = new Map<string, BucketState>();

  constructor(
    private readonly capacity: number,
    private readonly refillPerMs: number,
    private readonly maxEntries = 2000
  ) {}

  consume(
    key: string,
    nowMs = Date.now(),
    capacityOverride?: number
  ): { allowed: boolean; retryAfterSec: number } {
    if (this.buckets.size > this.maxEntries) {
      // Evict oldest entries to bound isolate memory
      const cutoff = nowMs - 120_000;
      for (const [k, v] of this.buckets) {
        if (v.lastRefillMs < cutoff) this.buckets.delete(k);
      }
      if (this.buckets.size > this.maxEntries) {
        this.buckets.clear();
      }
    }

    const capacity = capacityOverride ?? this.capacity;
    const refillPerMs = capacityOverride != null ? capacityOverride / 60_000 : this.refillPerMs;
    const existing = this.buckets.get(key);
    let tokens = capacity;
    if (existing) {
      const elapsed = Math.max(0, nowMs - existing.lastRefillMs);
      tokens = Math.min(capacity, existing.tokens + elapsed * refillPerMs);
    }

    if (tokens >= 1) {
      this.buckets.set(key, { tokens: tokens - 1, lastRefillMs: nowMs });
      return { allowed: true, retryAfterSec: 0 };
    }

    this.buckets.set(key, { tokens, lastRefillMs: nowMs });
    const needed = 1 - tokens;
    const retryAfterSec = Math.max(1, Math.ceil(needed / refillPerMs / 1000));
    return { allowed: false, retryAfterSec };
  }
}

export class ConcurrencyLimiter {
  private readonly active = new Map<string, Map<number, number>>();
  private nextSlotId = 1;

  constructor(
    private readonly maxConcurrent: number,
    private readonly staleMs = 45_000
  ) {}

  private prune(key: string, now: number): Map<number, number> {
    const current = this.active.get(key) ?? new Map<number, number>();
    for (const [slotId, startedAt] of current) {
      if (now - startedAt >= this.staleMs) current.delete(slotId);
    }
    if (current.size === 0) this.active.delete(key);
    else this.active.set(key, current);
    return current;
  }

  acquire(key: string, maxConcurrent = this.maxConcurrent): number | null {
    const now = Date.now();
    const slots = this.prune(key, now);
    if (slots.size >= maxConcurrent) return null;
    const slotId = this.nextSlotId++;
    slots.set(slotId, now);
    this.active.set(key, slots);
    return slotId;
  }

  release(key: string, slotId: number): void {
    const slots = this.active.get(key);
    if (!slots) return;
    slots.delete(slotId);
    if (slots.size === 0) this.active.delete(key);
  }
}

// SPEC §5.3: API 60 req/min. Download concurrency and RPM are split by signed
// traffic class so IDM-style Range clients are not throttled inside the cap.
// Owner concurrency stays 128. Owner RPM is 4800 so a single IP cannot burn the
// daily 85k Worker hard-cap in a few minutes; /d/ Range requests are also kept
// off that hard-cap counter. Share concurrency defaults to 32 (admin 1-128) and
// share RPM scales at 240 req/min per allowed concurrent stream.
export const OWNER_DOWNLOAD_MAX_CONCURRENT = 128;
export const SHARE_DOWNLOAD_MAX_CONCURRENT_DEFAULT = 32;
export const SHARE_DOWNLOAD_MAX_CONCURRENT_MIN = 1;
export const SHARE_DOWNLOAD_MAX_CONCURRENT_MAX = 128;
export const SHARE_DOWNLOAD_MAX_CONCURRENT = SHARE_DOWNLOAD_MAX_CONCURRENT_DEFAULT;
export const OWNER_DOWNLOAD_RATE_PER_MIN = 4_800;
export const SHARE_DOWNLOAD_RATE_PER_SLOT_PER_MIN = 240;
export const SHARE_DOWNLOAD_RATE_PER_MIN =
  SHARE_DOWNLOAD_MAX_CONCURRENT_DEFAULT * SHARE_DOWNLOAD_RATE_PER_SLOT_PER_MIN;
export const UNSIGNED_DOWNLOAD_RATE_PER_MIN = 60;

export type DownloadTrafficClass = 'owner' | 'share';

const apiLimiter = new TokenBucketLimiter(60, 60 / 60_000);
const ownerDownloadLimiter = new TokenBucketLimiter(
  OWNER_DOWNLOAD_RATE_PER_MIN,
  OWNER_DOWNLOAD_RATE_PER_MIN / 60_000
);
const shareDownloadLimiter = new TokenBucketLimiter(
  SHARE_DOWNLOAD_RATE_PER_MIN,
  SHARE_DOWNLOAD_RATE_PER_MIN / 60_000
);
const unsignedDownloadLimiter = new TokenBucketLimiter(
  UNSIGNED_DOWNLOAD_RATE_PER_MIN,
  UNSIGNED_DOWNLOAD_RATE_PER_MIN / 60_000
);

// Leak safety-net: long enough for a typical proxied Range on a slow link,
// short enough that a missed release does not lock the IP for many minutes.
const DOWNLOAD_SLOT_STALE_MS = 3 * 60_000;
export const ownerDownloadConcurrency = new ConcurrencyLimiter(
  OWNER_DOWNLOAD_MAX_CONCURRENT,
  DOWNLOAD_SLOT_STALE_MS
);
export const shareDownloadConcurrency = new ConcurrencyLimiter(
  SHARE_DOWNLOAD_MAX_CONCURRENT_MAX,
  DOWNLOAD_SLOT_STALE_MS
);

export function downloadTrafficClass(shareToken: string | undefined | null): DownloadTrafficClass {
  return shareToken ? 'share' : 'owner';
}

export function sanitizeShareDownloadMaxConcurrent(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return SHARE_DOWNLOAD_MAX_CONCURRENT_DEFAULT;
  return Math.max(
    SHARE_DOWNLOAD_MAX_CONCURRENT_MIN,
    Math.min(SHARE_DOWNLOAD_MAX_CONCURRENT_MAX, Math.round(n))
  );
}

export function shareDownloadRatePerMin(concurrency: number): number {
  return sanitizeShareDownloadMaxConcurrent(concurrency) * SHARE_DOWNLOAD_RATE_PER_SLOT_PER_MIN;
}

export function downloadConcurrencyLimit(
  kind: DownloadTrafficClass,
  shareMaxConcurrent = SHARE_DOWNLOAD_MAX_CONCURRENT_DEFAULT
): number {
  return kind === 'share'
    ? sanitizeShareDownloadMaxConcurrent(shareMaxConcurrent)
    : OWNER_DOWNLOAD_MAX_CONCURRENT;
}

export function consumeDownloadRateLimit(
  kind: DownloadTrafficClass | 'unsigned',
  ip: string,
  nowMs = Date.now(),
  shareMaxConcurrent = SHARE_DOWNLOAD_MAX_CONCURRENT_DEFAULT
): { allowed: boolean; retryAfterSec: number } {
  if (kind === 'owner') return ownerDownloadLimiter.consume(`dl:owner:${ip}`, nowMs);
  if (kind === 'share') {
    const rate = shareDownloadRatePerMin(shareMaxConcurrent);
    return shareDownloadLimiter.consume(`dl:share:${rate}:${ip}`, nowMs, rate);
  }
  return unsignedDownloadLimiter.consume(`dl:unsigned:${ip}`, nowMs);
}

export function acquireDownloadSlot(
  kind: DownloadTrafficClass,
  ip: string,
  shareMaxConcurrent = SHARE_DOWNLOAD_MAX_CONCURRENT_DEFAULT
): number | null {
  return kind === 'share'
    ? shareDownloadConcurrency.acquire(
        `share:${ip}`,
        sanitizeShareDownloadMaxConcurrent(shareMaxConcurrent)
      )
    : ownerDownloadConcurrency.acquire(`owner:${ip}`);
}

export function releaseDownloadSlot(
  kind: DownloadTrafficClass,
  ip: string,
  slotId: number
): void {
  if (kind === 'share') shareDownloadConcurrency.release(`share:${ip}`, slotId);
  else ownerDownloadConcurrency.release(`owner:${ip}`, slotId);
}

// Authenticated admin control-plane requests (bulk uploads issue several requests per
// file: precheck + init + sign-parts/chunks + complete) get a much larger bucket so that
// uploading 12+ files at once is not throttled. Anonymous traffic keeps the 60 req/min limit.
export const ADMIN_API_RATE_LIMIT_PER_MIN = 600;
const adminApiLimiter = new TokenBucketLimiter(
  ADMIN_API_RATE_LIMIT_PER_MIN,
  ADMIN_API_RATE_LIMIT_PER_MIN / 60_000
);

export const apiRateLimit: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  const ip = getClientIp(c);
  let isAdmin = false;
  try {
    isAdmin = await verifyAdminCookie(c);
  } catch {
    isAdmin = false;
  }
  const res = isAdmin
    ? adminApiLimiter.consume(`admin:${ip}`)
    : apiLimiter.consume(`api:${ip}`);
  if (!res.allowed) {
    c.header('Retry-After', String(res.retryAfterSec));
    return jsonError(c, 'RATE_LIMITED', '请求过于频繁，请稍后再试', 429);
  }
  await next();
};

// Brute-force lockout protection: 5 consecutive failures -> 15 min lockout (Isolate + D1 fallback)
export const BRUTE_FORCE_MAX_FAILURES = 5;
export const BRUTE_FORCE_LOCK_MS = 15 * 60 * 1000;

export interface FailLockRecord {
  count: number;
  lockedUntil: number;
}

/**
 * Pure failure counter transition: resets count to 1 once a previous lockout window has expired.
 */
export function computeNextFailureRecord(
  stored: FailLockRecord | null,
  nowMs = Date.now(),
  maxFailures = BRUTE_FORCE_MAX_FAILURES,
  lockMs = BRUTE_FORCE_LOCK_MS
): FailLockRecord {
  const prevCount =
    !stored || (stored.lockedUntil > 0 && stored.lockedUntil <= nowMs) ? 0 : stored.count;
  const count = prevCount + 1;
  const lockedUntil = count >= maxFailures ? nowMs + lockMs : 0;
  return { count, lockedUntil };
}

const isolateFailLocks = new Map<string, FailLockRecord>();

async function checkKeyLocked(
  db: D1Database,
  settingKey: string,
  nowMs = Date.now()
): Promise<{ locked: boolean; retryAfterSec: number }> {
  const mem = isolateFailLocks.get(settingKey);
  if (mem && mem.lockedUntil > nowMs) {
    return { locked: true, retryAfterSec: Math.ceil((mem.lockedUntil - nowMs) / 1000) };
  }
  const stored = await getSetting<FailLockRecord | null>(db, settingKey, null);
  if (stored && stored.lockedUntil > nowMs) {
    isolateFailLocks.set(settingKey, stored);
    return { locked: true, retryAfterSec: Math.ceil((stored.lockedUntil - nowMs) / 1000) };
  }
  return { locked: false, retryAfterSec: 0 };
}

async function recordKeyFailure(
  db: D1Database,
  settingKey: string,
  nowMs = Date.now()
): Promise<FailLockRecord> {
  const stored =
    isolateFailLocks.get(settingKey) ??
    (await getSetting<FailLockRecord | null>(db, settingKey, null));
  const next = computeNextFailureRecord(stored, nowMs);
  isolateFailLocks.set(settingKey, next);
  await setSetting(db, settingKey, next);
  return next;
}

async function clearKeyFailures(db: D1Database, settingKey: string): Promise<void> {
  isolateFailLocks.delete(settingKey);
  await db.prepare('DELETE FROM settings WHERE key = ?').bind(settingKey).run();
}

function loginSettingKey(ip: string): string {
  return `login_fail:${ip.slice(0, 64)}`;
}

function shareVerifySettingKey(ip: string, token: string): string {
  return `share_fail:${ip.slice(0, 48)}:${token.slice(0, 32)}`;
}

export async function checkLoginLocked(
  db: D1Database,
  ip: string,
  nowMs = Date.now()
): Promise<{ locked: boolean; retryAfterSec: number }> {
  return checkKeyLocked(db, loginSettingKey(ip), nowMs);
}

export async function recordLoginFailure(
  db: D1Database,
  ip: string,
  nowMs = Date.now()
): Promise<FailLockRecord> {
  return recordKeyFailure(db, loginSettingKey(ip), nowMs);
}

export async function clearLoginFailures(db: D1Database, ip: string): Promise<void> {
  return clearKeyFailures(db, loginSettingKey(ip));
}

export async function checkShareVerifyLocked(
  db: D1Database,
  ip: string,
  token: string,
  nowMs = Date.now()
): Promise<{ locked: boolean; retryAfterSec: number }> {
  return checkKeyLocked(db, shareVerifySettingKey(ip, token), nowMs);
}

export async function recordShareVerifyFailure(
  db: D1Database,
  ip: string,
  token: string,
  nowMs = Date.now()
): Promise<FailLockRecord> {
  return recordKeyFailure(db, shareVerifySettingKey(ip, token), nowMs);
}

export async function clearShareVerifyFailures(
  db: D1Database,
  ip: string,
  token: string
): Promise<void> {
  return clearKeyFailures(db, shareVerifySettingKey(ip, token));
}
