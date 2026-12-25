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

  consume(key: string, nowMs = Date.now()): { allowed: boolean; retryAfterSec: number } {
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

    const existing = this.buckets.get(key);
    let tokens = this.capacity;
    if (existing) {
      const elapsed = Math.max(0, nowMs - existing.lastRefillMs);
      tokens = Math.min(this.capacity, existing.tokens + elapsed * this.refillPerMs);
    }

    if (tokens >= 1) {
      this.buckets.set(key, { tokens: tokens - 1, lastRefillMs: nowMs });
      return { allowed: true, retryAfterSec: 0 };
    }

    this.buckets.set(key, { tokens, lastRefillMs: nowMs });
    const needed = 1 - tokens;
    const retryAfterSec = Math.max(1, Math.ceil(needed / this.refillPerMs / 1000));
    return { allowed: false, retryAfterSec };
  }
}

export class ConcurrencyLimiter {
  private readonly active = new Map<string, number[]>();

  constructor(
    private readonly maxConcurrent: number,
    private readonly staleMs = 45_000
  ) {}

  private prune(key: string, now: number): number[] {
    const kept = (this.active.get(key) ?? []).filter((t) => now - t < this.staleMs);
    if (kept.length === 0) this.active.delete(key);
    else this.active.set(key, kept);
    return kept;
  }

  acquire(key: string): boolean {
    const now = Date.now();
    const cur = this.prune(key, now);
    if (cur.length >= this.maxConcurrent) return false;
    cur.push(now);
    this.active.set(key, cur);
    return true;
  }

  release(key: string): void {
    const cur = this.active.get(key);
    if (!cur || cur.length <= 1) {
      this.active.delete(key);
      return;
    }
    cur.shift();
  }
}

// SPEC §5.3: API 60 req/min, Download 30 req/min, Concurrent download per IP <= 4
const apiLimiter = new TokenBucketLimiter(60, 60 / 60_000);
const downloadLimiter = new TokenBucketLimiter(30, 30 / 60_000);
export const downloadConcurrency = new ConcurrencyLimiter(4);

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

export const downloadRateLimit: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  const ip = getClientIp(c);
  const res = downloadLimiter.consume(`dl:${ip}`);
  if (!res.allowed) {
    c.header('Retry-After', String(res.retryAfterSec));
    return jsonError(c, 'RATE_LIMITED', '下载请求过于频繁，请稍后再试', 429);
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
