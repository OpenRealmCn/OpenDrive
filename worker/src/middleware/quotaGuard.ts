import type { MiddlewareHandler } from 'hono';
import type { Env } from '../env';
import { parseIntEnv } from '../env';
import { getSetting, getTodayQuotaUsage } from '../utils/quota';
import { jsonError } from '../utils/range';
import { verifyAdminCookie } from './auth';

/** Cloudflare Workers Free daily inbound request cap. */
export const WORKER_FREE_DAILY_LIMIT = 100_000;
/** Share /d/ traffic stops here so owner downloads and API/login keep a reserved band. */
export const SHARE_DOWNLOAD_DAILY_LIMIT = 60_000;
/** Owner signed /d/ traffic stops here, still below the free-tier 100k cap. */
export const OWNER_DOWNLOAD_DAILY_LIMIT = 95_000;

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

/**
 * Enforce Worker daily hard limit for public routes and read-only circuit breaker.
 * /d/* uses a higher owner ceiling; share downloads are cut earlier in the download handler.
 */
export const quotaGuard: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  const path = c.req.path;
  // Never block health probe or admin login/me
  if (
    path === '/api/health' ||
    path === '/api/auth/login' ||
    path === '/api/auth/me' ||
    path === '/api/auth/logout'
  ) {
    await next();
    return;
  }

  const method = c.req.method.toUpperCase();
  const isWrite = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
  const isAdminSettingsRoute = path === '/api/admin/settings';
  const isDownloadPath = path === '/d' || path.startsWith('/d/');

  const [usage, readOnly] = await Promise.all([
    getTodayQuotaUsage(c.env.DB),
    getSetting<boolean>(c.env.DB, 'read_only_circuit_breaker', false),
  ]);
  const requestsToday = usage.workerRequests;

  const softLimit = parseIntEnv(c.env.WORKER_DAILY_SOFT_LIMIT, 70_000);
  const hardLimit = parseIntEnv(c.env.WORKER_DAILY_HARD_LIMIT, 85_000);

  if (isDownloadPath) {
    const downloadDecision = evaluateDownloadQuotaBreaker({
      workerRequestsToday: requestsToday,
      traffic: 'unknown',
    });
    if (downloadDecision.softWarning || requestsToday >= softLimit) {
      c.header('X-OpenDrive-Quota-Warning', 'worker-daily-soft-limit');
    }
    if (downloadDecision.block) {
      return jsonError(
        c,
        downloadDecision.code ?? 'WORKER_QUOTA_EXCEEDED',
        downloadDecision.message ?? '服务临时熔断',
        downloadDecision.status ?? 503
      );
    }
    await next();
    return;
  }

  let isAdmin = false;
  if (requestsToday >= hardLimit) {
    isAdmin = await verifyAdminCookie(c);
  }

  const decision = evaluateQuotaCircuitBreaker({
    workerRequestsToday: requestsToday,
    softLimit,
    hardLimit,
    isAdmin,
    isWrite,
    isAdminSettingsRoute,
    readOnlyCircuitBreaker: readOnly,
  });

  if (decision.softWarning) {
    c.header('X-OpenDrive-Quota-Warning', 'worker-daily-soft-limit');
  }

  if (decision.block) {
    return jsonError(
      c,
      decision.code ?? 'QUOTA_EXCEEDED',
      decision.message ?? '服务临时熔断',
      decision.status ?? 503
    );
  }

  await next();
};
