import type { MiddlewareHandler } from 'hono';
import type { Env } from '../env';
import { parseIntEnv } from '../env';
import {
  flushDownloadQuota,
  getEffectiveQuotaUsage,
  getSetting,
  hasPendingDownloadQuota,
  isDownloadQuotaWriteFailed,
  noteDownloadQuota,
  scheduleDownloadQuotaFlush,
} from '../utils/quota';
import { jsonError } from '../utils/range';
import { verifyAdminCookie } from './auth';

/** Cloudflare Workers Free daily inbound request cap. */
export const WORKER_FREE_DAILY_LIMIT = 100_000;
/** Share /d/ traffic stops here so owner downloads and API/login keep a reserved band. */
export const SHARE_DOWNLOAD_DAILY_LIMIT = 50_000;
/** Public API / WebDAV / CDN origin stop here. */
export const PUBLIC_API_DAILY_LIMIT = 70_000;
/** Owner signed /d/ traffic stops here. */
export const OWNER_DOWNLOAD_DAILY_LIMIT = 80_000;
/** Near the free-tier cap, reject everything except login/me/logout/health. */
export const GLOBAL_REJECT_DAILY_LIMIT = 90_000;
export const WORKER_DAILY_SOFT_LIMIT_DEFAULT = 60_000;

export interface CircuitBreakerDecision {
  block: boolean;
  status?: 503;
  code?: string;
  message?: string;
  softWarning: boolean;
}

/**
 * Pure circuit breaker check for unit tests and runtime middleware.
 */
export function evaluateQuotaCircuitBreaker(input: {
  workerRequestsToday: number;
  softLimit: number;
  hardLimit: number;
  isAdmin: boolean;
  isWrite: boolean;
  isAdminSettingsRoute: boolean;
  readOnlyCircuitBreaker: boolean;
}): CircuitBreakerDecision {
  const softWarning = input.workerRequestsToday >= input.softLimit;

  if (input.readOnlyCircuitBreaker && input.isWrite && !input.isAdminSettingsRoute) {
    return {
      block: true,
      status: 503,
      code: 'READ_ONLY_MODE',
      message: '系统当前处于只读熔断保护模式，暂停写入操作',
      softWarning,
    };
  }

  if (input.workerRequestsToday >= input.hardLimit && !input.isAdmin) {
    return {
      block: true,
      status: 503,
      code: 'WORKER_QUOTA_EXCEEDED',
      message: '今日免费请求额度已接近上限，公开访问已临时熔断以防超额扣费',
      softWarning: true,
    };
  }

  return { block: false, softWarning };
}

export function evaluateDownloadQuotaBreaker(input: {
  workerRequestsToday: number;
  traffic: 'owner' | 'share' | 'unknown';
  shareLimit?: number;
  ownerLimit?: number;
}): CircuitBreakerDecision {
  const shareLimit = input.shareLimit ?? SHARE_DOWNLOAD_DAILY_LIMIT;
  const ownerLimit = input.ownerLimit ?? OWNER_DOWNLOAD_DAILY_LIMIT;
  const softWarning = input.workerRequestsToday >= shareLimit;

  if (input.workerRequestsToday >= ownerLimit) {
    return {
      block: true,
      status: 503,
      code: 'WORKER_QUOTA_EXCEEDED',
      message: '今日免费请求额度已接近上限，下载已临时熔断以防超过 Cloudflare 免费额度',
      softWarning: true,
    };
  }

  if (input.traffic === 'share' && input.workerRequestsToday >= shareLimit) {
    return {
      block: true,
      status: 503,
      code: 'SHARE_DOWNLOAD_QUOTA_EXCEEDED',
      message: '今日公开分享下载额度已用尽，站长下载与登录仍保留剩余额度',
      softWarning: true,
    };
  }

  return { block: false, softWarning };
}

function isQuotaExemptPath(path: string): boolean {
  return (
    path === '/api/health' ||
    path === '/api/auth/login' ||
    path === '/api/auth/me' ||
    path === '/api/auth/logout'
  );
}

async function rejectAndCount(
  c: Parameters<MiddlewareHandler<{ Bindings: Env }>>[0],
  code: string,
  message: string
): Promise<Response> {
  noteDownloadQuota({ workerRequests: 1 });
  await flushDownloadQuota(c.env.DB);
  return jsonError(c, code, message, 503);
}

/**
 * Enforce Worker daily hard limit for public routes and read-only circuit breaker.
 */
export const quotaGuard: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  const path = c.req.path;
  if (isQuotaExemptPath(path)) {
    await next();
    return;
  }

  const method = c.req.method.toUpperCase();
  const isWrite = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
  const isAdminSettingsRoute = path === '/api/admin/settings';
  const isDownloadPath = path === '/d' || path.startsWith('/d/');

  await flushDownloadQuota(c.env.DB);
  const [usage, readOnly] = await Promise.all([
    getEffectiveQuotaUsage(c.env.DB),
    getSetting<boolean>(c.env.DB, 'read_only_circuit_breaker', false).catch(() => false),
  ]);
  const requestsToday = usage.workerRequests;

  const softLimit = Math.min(
    parseIntEnv(c.env.WORKER_DAILY_SOFT_LIMIT, WORKER_DAILY_SOFT_LIMIT_DEFAULT),
    WORKER_DAILY_SOFT_LIMIT_DEFAULT
  );
  const publicHardLimit = Math.min(
    parseIntEnv(c.env.WORKER_DAILY_HARD_LIMIT, PUBLIC_API_DAILY_LIMIT),
    PUBLIC_API_DAILY_LIMIT
  );

  if (isDownloadQuotaWriteFailed() && !isDownloadPath) {
    let isAdmin = false;
    try {
      isAdmin = await verifyAdminCookie(c);
    } catch {
      isAdmin = false;
    }
    if (!isAdmin) {
      return rejectAndCount(
        c,
        'QUOTA_WRITE_FAILED',
        '今日请求计数写入失败，公开访问已临时熔断'
      );
    }
  }

  if (requestsToday >= GLOBAL_REJECT_DAILY_LIMIT) {
    return rejectAndCount(
      c,
      'WORKER_QUOTA_EXCEEDED',
      '今日免费请求额度已接近上限，除登录与健康检查外已临时熔断'
    );
  }

  if (isDownloadPath) {
    const downloadDecision = evaluateDownloadQuotaBreaker({
      workerRequestsToday: requestsToday,
      traffic: 'unknown',
    });
    if (downloadDecision.softWarning || requestsToday >= softLimit) {
      c.header('X-OpenDrive-Quota-Warning', 'worker-daily-soft-limit');
    }
    if (downloadDecision.block) {
      return rejectAndCount(
        c,
        downloadDecision.code ?? 'WORKER_QUOTA_EXCEEDED',
        downloadDecision.message ?? '服务临时熔断'
      );
    }
    await next();
    if (hasPendingDownloadQuota()) {
      try {
        scheduleDownloadQuotaFlush(c.env.DB, (promise) => c.executionCtx.waitUntil(promise));
      } catch {
        scheduleDownloadQuotaFlush(c.env.DB);
      }
    }
    return;
  }

  let isAdmin = false;
  if (requestsToday >= publicHardLimit) {
    isAdmin = await verifyAdminCookie(c);
  }

  const decision = evaluateQuotaCircuitBreaker({
    workerRequestsToday: requestsToday,
    softLimit,
    hardLimit: publicHardLimit,
    isAdmin,
    isWrite,
    isAdminSettingsRoute,
    readOnlyCircuitBreaker: readOnly,
  });

  if (decision.softWarning) {
    c.header('X-OpenDrive-Quota-Warning', 'worker-daily-soft-limit');
  }

  if (decision.block) {
    return rejectAndCount(
      c,
      decision.code ?? 'QUOTA_EXCEEDED',
      decision.message ?? '服务临时熔断'
    );
  }

  await next();
  if (hasPendingDownloadQuota()) {
    try {
      scheduleDownloadQuotaFlush(c.env.DB, (promise) => c.executionCtx.waitUntil(promise));
    } catch {
      scheduleDownloadQuotaFlush(c.env.DB);
    }
  }
};
