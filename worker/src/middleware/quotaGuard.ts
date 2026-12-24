import type { MiddlewareHandler } from 'hono';
import type { Env } from '../env';
import { parseIntEnv } from '../env';
import { getSetting, getTodayWorkerRequests } from '../utils/quota';
import { jsonError } from '../utils/range';
import { verifyAdminCookie } from './auth';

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

/**
 * Enforce Worker daily hard limit (85,000) for public routes and read-only circuit breaker.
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

  const [requestsToday, readOnly] = await Promise.all([
    getTodayWorkerRequests(c.env.DB),
    getSetting<boolean>(c.env.DB, 'read_only_circuit_breaker', false),
  ]);

  const softLimit = parseIntEnv(c.env.WORKER_DAILY_SOFT_LIMIT, 70_000);
  const hardLimit = parseIntEnv(c.env.WORKER_DAILY_HARD_LIMIT, 85_000);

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
