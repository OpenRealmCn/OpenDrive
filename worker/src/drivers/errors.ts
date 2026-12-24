export type DriverErrorKind =
  | 'rate_limited'
  | 'auth'
  | 'quota'
  | 'not_found'
  | 'transient'
  | 'fatal';

export class DriverError extends Error {
  constructor(
    public readonly kind: DriverErrorKind,
    message: string,
    public readonly status?: number,
    public readonly retryAfterSec?: number
  ) {
    super(message);
    this.name = 'DriverError';
  }
}

export class RateLimitedError extends DriverError {
  constructor(retryAfterSec: number, message = '上游存储触发频率限制') {
    const safeSec = Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? Math.ceil(retryAfterSec) : 5;
    super('rate_limited', message, 429, safeSec);
    this.name = 'RateLimitedError';
  }
}

export class DriverAuthError extends DriverError {
  constructor(message = '存储驱动凭据无效或权限不足', status = 401) {
    super('auth', message, status);
    this.name = 'DriverAuthError';
  }
}

export class DriverQuotaError extends DriverError {
  constructor(message = '存储驱动空间或配额已满', status = 507) {
    super('quota', message, status);
    this.name = 'DriverQuotaError';
  }
}

export class DriverNotFoundError extends DriverError {
  constructor(message = '远端对象不存在', status = 404) {
    super('not_found', message, status);
    this.name = 'DriverNotFoundError';
  }
}

export function parseRetryAfterHeader(headers: Headers, fallbackSec = 5): number {
  const retryAfter = headers.get('retry-after');
  if (retryAfter) {
    const num = Number(retryAfter.trim());
    if (Number.isFinite(num) && num > 0) return Math.ceil(num);
    const ts = Date.parse(retryAfter);
    if (Number.isFinite(ts)) {
      const diff = Math.ceil((ts - Date.now()) / 1000);
      if (diff > 0) return diff;
    }
  }
  const feishuReset = headers.get('x-ogw-ratelimit-reset');
  if (feishuReset) {
    const num = Number(feishuReset.trim());
    if (Number.isFinite(num) && num > 0) return Math.ceil(num);
  }
  const hfRateLimit = headers.get('ratelimit');
  if (hfRateLimit) {
    const m = hfRateLimit.match(/(?:^|[;,\s])t=(\d+)/i);
    if (m) {
      const num = Number(m[1]);
      if (Number.isFinite(num) && num > 0) return Math.ceil(num);
    }
  }
  const ghReset = headers.get('x-ratelimit-reset');
  if (ghReset) {
    const epochSec = Number(ghReset.trim());
    if (Number.isFinite(epochSec) && epochSec > 0) {
      const diff = Math.ceil(epochSec - Date.now() / 1000);
      if (diff > 0 && diff <= 3600) return diff;
    }
  }
  return fallbackSec;
}

export function classifyDriverError(err: unknown): {
  kind: DriverErrorKind;
  retryAfterSec?: number;
} {
  if (err instanceof DriverError) {
    return { kind: err.kind, retryAfterSec: err.retryAfterSec };
  }
  if (err && typeof err === 'object') {
    const anyErr = err as { status?: number; retryAfter?: number; retryAfterSec?: number; message?: string };
    if (anyErr.status === 429 || typeof anyErr.retryAfter === 'number') {
      return { kind: 'rate_limited', retryAfterSec: anyErr.retryAfterSec ?? anyErr.retryAfter ?? 5 };
    }
    if (anyErr.status === 401 || anyErr.status === 403) {
      return { kind: 'auth' };
    }
    if (anyErr.status === 404) {
      return { kind: 'not_found' };
    }
    if (anyErr.status === 507) {
      return { kind: 'quota' };
    }
    if (typeof anyErr.status === 'number' && anyErr.status >= 500) {
      return { kind: 'transient' };
    }
  }
  return { kind: 'fatal' };
}
