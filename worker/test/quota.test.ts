import { describe, expect, it } from 'vitest';
import { decideUploadDriver, StorageQuotaError } from '../src/drivers/router';
import { evaluateDownloadQuotaBreaker, evaluateQuotaCircuitBreaker } from '../src/middleware/quotaGuard';
import { ConcurrencyLimiter, TokenBucketLimiter } from '../src/middleware/rateLimit';
import { filterAvailableEndpoints } from '../src/utils/quota';


describe('Storage router auto/manual quota rules', () => {
  const base = {
    totalSize: 100 * 1024 * 1024, // 100 MiB
    r2SoftLimitBytes: 8_500_000_000,
    r2HardLimitBytes: 9_500_000_000,
    r2ClassALimit: 800_000,
    r2Configured: true,
    tgEnabled: true,
    tgConfigured: true,
  };

  it('picks r2 when under 8.5 GB soft limit', () => {
    expect(
      decideUploadDriver({ ...base, requested: 'auto', r2UsedBytes: 1_000_000_000, r2ClassAMonth: 1000 })
    ).toBe('r2');
  });

  it('auto-switches to telegram when exceeding 8.5 GB soft limit', () => {
    expect(
      decideUploadDriver({ ...base, requested: 'auto', r2UsedBytes: 8_450_000_000, r2ClassAMonth: 1000 })
    ).toBe('telegram');
  });

  it('throws 507 when auto exceeds R2 soft limit and Telegram is not configured', () => {
    expect(() =>
      decideUploadDriver({
        ...base,
        requested: 'auto',
        r2UsedBytes: 8_450_000_000,
        r2ClassAMonth: 1000,
        tgConfigured: false,
      })
    ).toThrow(StorageQuotaError);
  });

  it('rejects explicit r2 above 9.5 GB hard limit or Class A limit', () => {
    expect(() =>
      decideUploadDriver({
        ...base,
        requested: 'r2',
        r2UsedBytes: 9_450_000_000,
        r2ClassAMonth: 1000,
      })
    ).toThrow(StorageQuotaError);

    expect(() =>
      decideUploadDriver({
        ...base,
        requested: 'r2',
        r2UsedBytes: 1_000_000,
        r2ClassAMonth: 800_000,
      })
    ).toThrow(StorageQuotaError);
  });
});

describe('CDN 80% auto-downgrade & Worker circuit breaker', () => {
  it('skips dl-cn once monthly CDN egress reaches 80% of free quota', () => {
    const endpoints = [
      {
        id: 'dl-cn',
        name: '国内 CDN',
        baseUrl: 'https://dl-cn.example.com',
        enabled: true,
        priority: 10,
        monthlyQuotaBytes: 10_000_000_000,
        isCdn: true,
      },
      {
        id: 'dl-cf',
        name: 'Cloudflare',
        baseUrl: 'https://dl-cf.example.com',
        enabled: true,
        priority: 100,
        monthlyQuotaBytes: null,
        isCdn: false,
      },
    ];

    expect(filterAvailableEndpoints(endpoints, 7_900_000_000).map((e) => e.id)).toEqual([
      'dl-cn',
      'dl-cf',
    ]);
    expect(filterAvailableEndpoints(endpoints, 8_000_000_000).map((e) => e.id)).toEqual(['dl-cf']);
  });

  it('trips share downloads at 50k while reserving owner downloads until 80k', () => {
    const share = evaluateDownloadQuotaBreaker({
      workerRequestsToday: 50_000,
      traffic: 'share',
    });
    expect(share.block).toBe(true);
    expect(share.code).toBe('SHARE_DOWNLOAD_QUOTA_EXCEEDED');

    const owner = evaluateDownloadQuotaBreaker({
      workerRequestsToday: 50_000,
      traffic: 'owner',
    });
    expect(owner.block).toBe(false);

    const ownerHard = evaluateDownloadQuotaBreaker({
      workerRequestsToday: 80_000,
      traffic: 'owner',
    });
    expect(ownerHard.block).toBe(true);
    expect(ownerHard.code).toBe('WORKER_QUOTA_EXCEEDED');
  });

  it('blocks public requests at 70k Worker daily hard limit while allowing admin', () => {
    const pub = evaluateQuotaCircuitBreaker({
      workerRequestsToday: 70_000,
      softLimit: 60_000,
      hardLimit: 70_000,
      isAdmin: false,
      isWrite: false,
      isAdminSettingsRoute: false,
      readOnlyCircuitBreaker: false,
    });
    expect(pub.block).toBe(true);
    expect(pub.status).toBe(503);

    const admin = evaluateQuotaCircuitBreaker({
      workerRequestsToday: 70_000,
      softLimit: 60_000,
      hardLimit: 70_000,
      isAdmin: true,
      isWrite: false,
      isAdminSettingsRoute: false,
      readOnlyCircuitBreaker: false,
    });
    expect(admin.block).toBe(false);
    expect(admin.softWarning).toBe(true);
  });

  it('enforces token bucket and concurrency limiter caps', () => {
    const bucket = new TokenBucketLimiter(2, 1 / 1000);
    expect(bucket.consume('ip1', 0).allowed).toBe(true);
    expect(bucket.consume('ip1', 0).allowed).toBe(true);
    expect(bucket.consume('ip1', 0).allowed).toBe(false);
    expect(bucket.consume('ip1', 1000).allowed).toBe(true);

    const conc = new ConcurrencyLimiter(4);
    const s1 = conc.acquire('ip1');
    const s2 = conc.acquire('ip1');
    const s3 = conc.acquire('ip1');
    const s4 = conc.acquire('ip1');
    expect(s1).toEqual(expect.any(Number));
    expect(s2).toEqual(expect.any(Number));
    expect(s3).toEqual(expect.any(Number));
    expect(s4).toEqual(expect.any(Number));
    expect(conc.acquire('ip1')).toBeNull();
    conc.release('ip1', s2!);
    expect(conc.acquire('ip1')).toEqual(expect.any(Number));
  });
});

import { getShareDownloadMaxConcurrent, sanitizeUploadConfig } from '../src/utils/quota';
import { DEFAULT_UPLOAD_CONFIG } from '@shared/types';

describe('sanitizeUploadConfig validation & clamping', () => {
  it('returns defaults when input is null/undefined', () => {
    expect(sanitizeUploadConfig(null)).toEqual(DEFAULT_UPLOAD_CONFIG);
    expect(sanitizeUploadConfig(undefined)).toEqual(DEFAULT_UPLOAD_CONFIG);
  });

  it('clamps out-of-range values to safe bounds', () => {
    const res = sanitizeUploadConfig({
      telegramConcurrency: 99,
      proxyConcurrency: 0,
      maxRetries: -5,
      retryBaseDelayMs: 50,
      autoDowngradeOn429: false,
      stepUpSuccessThreshold: 999,
      stallTimeoutSec: 5,
    });
    expect(res).toEqual({
      telegramConcurrency: 6,
      proxyConcurrency: 1,
      maxRetries: 1,
      retryBaseDelayMs: 500,
      autoDowngradeOn429: false,
      stepUpSuccessThreshold: 30,
      stallTimeoutSec: 15,
      instantUploadEnabled: true,
      fileConcurrency: 2,
    });
  });

  it('preserves valid partial overrides over base config', () => {
    const base = { ...DEFAULT_UPLOAD_CONFIG, telegramConcurrency: 4 };
    const res = sanitizeUploadConfig({ maxRetries: 7, stallTimeoutSec: 90 }, base);
    expect(res.telegramConcurrency).toBe(4);
    expect(res.maxRetries).toBe(7);
    expect(res.stallTimeoutSec).toBe(90);
    expect(res.autoDowngradeOn429).toBe(true);
  });
});

describe('share download concurrency setting', () => {
  it('defaults to 32 and clamps stored values to 1-128', async () => {
    const settings = new Map<string, string>();
    const db = {
      prepare() {
        let key = '';
        const stmt = {
          bind(value: string) {
            key = value;
            return stmt;
          },
          async first<T>() {
            const val = settings.get(key);
            return (val !== undefined ? { value: val } : null) as T;
          },
        };
        return stmt;
      },
    } as unknown as D1Database;

    const { clearShareDownloadMaxConcurrentCache } = await import('../src/utils/quota');
    clearShareDownloadMaxConcurrentCache();
    expect(await getShareDownloadMaxConcurrent(db)).toBe(32);
    settings.set('share_download_max_concurrent', JSON.stringify(8));
    clearShareDownloadMaxConcurrentCache();
    expect(await getShareDownloadMaxConcurrent(db)).toBe(8);
    settings.set('share_download_max_concurrent', JSON.stringify(999));
    clearShareDownloadMaxConcurrentCache();
    expect(await getShareDownloadMaxConcurrent(db)).toBe(32);
    settings.set('share_download_max_concurrent', JSON.stringify(0));
    clearShareDownloadMaxConcurrentCache();
    expect(await getShareDownloadMaxConcurrent(db)).toBe(32);
    settings.set('share_download_max_concurrent', JSON.stringify(null));
    clearShareDownloadMaxConcurrentCache();
    expect(await getShareDownloadMaxConcurrent(db)).toBe(32);
  });

  it('falls back to 32 when the settings read throws', async () => {
    const db = {
      prepare() {
        return {
          bind() {
            return this;
          },
          async first() {
            throw new Error('D1 unavailable');
          },
        };
      },
    } as unknown as D1Database;
    const { clearShareDownloadMaxConcurrentCache } = await import('../src/utils/quota');
    clearShareDownloadMaxConcurrentCache();
    expect(await getShareDownloadMaxConcurrent(db)).toBe(32);
  });
});
