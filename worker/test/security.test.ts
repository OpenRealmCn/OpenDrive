import { describe, expect, it } from 'vitest';
import workerEntry from '../src/index';
import { signDownloadParams, verifyDownloadParams } from '../src/crypto/hmac';
import {
  checkShareVerifyLocked,
  clearShareVerifyFailures,
  computeNextFailureRecord,
  recordShareVerifyFailure,
} from '../src/middleware/rateLimit';
import { isCdnEndpointRequest } from '../src/routes/download';
import { readBoundedArrayBuffer } from '../src/routes/uploads';
import { redactSensitiveError } from '../src/utils/range';
import { resetDownloadQuotaBatchForTests } from '../src/utils/quota';
import type { Env } from '../src/env';

function createMockD1(initialState?: {
  workerRequestsToday?: number;
  files?: Record<string, Record<string, unknown>>;
}) {
  const settings = new Map<string, string>();
  const quotaState = {
    workerRequests: initialState?.workerRequestsToday ?? 0,
    downloadRequests: 0,
    shareDownloadRequests: 0,
    r2ClassA: 0,
    r2ClassB: 0,
    cdnEgressBytes: 0,
  };
  const files = initialState?.files ?? {};

  const db = {
    prepare(sql: string) {
      let args: unknown[] = [];
      const stmt = {
        bind(...params: unknown[]) {
          args = params;
          return stmt;
        },
        async first<T>() {
          if (sql.includes('FROM quota_daily WHERE date_utc =')) {
            return {
              worker_requests: quotaState.workerRequests,
              download_requests: quotaState.downloadRequests,
              share_download_requests: quotaState.shareDownloadRequests,
            } as T;
          }
          if (sql.includes('FROM settings WHERE key =')) {
            const key = String(args[0]);
            const val = settings.get(key);
            return (val !== undefined ? { value: val } : null) as T;
          }
          if (sql.includes('FROM files WHERE id =')) {
            const id = String(args[0]);
            return (files[id] ?? null) as T;
          }
          return null as T;
        },
        async all<T>() {
          return { results: [] as T[] };
        },
        async run() {
          if (sql.includes('INSERT INTO quota_daily')) {
            quotaState.workerRequests += Number(args[1] ?? 0);
            quotaState.r2ClassA += Number(args[2] ?? 0);
            quotaState.r2ClassB += Number(args[3] ?? 0);
            quotaState.cdnEgressBytes += Number(args[4] ?? 0);
            quotaState.downloadRequests += Number(args[6] ?? 0);
            quotaState.shareDownloadRequests += Number(args[7] ?? 0);
          } else if (sql.includes('INSERT INTO settings')) {
            settings.set(String(args[0]), String(args[1]));
          } else if (sql.includes('DELETE FROM settings WHERE key =')) {
            settings.delete(String(args[0]));
          }
          return { meta: { changes: 1 } };
        },
      };
      return stmt;
    },
    async batch(stmts: Array<{ run: () => Promise<unknown> }>) {
      return Promise.all(stmts.map((s) => s.run()));
    },
  } as unknown as D1Database;

  return { db, settings, quotaState };
}

describe('Review fix 1: /d/:fileId quota circuit breaker & HEAD accounting', () => {
  const secret = 'test-download-secret-key-32-bytes!!';

  it('lets owner GET /d/:fileId continue at 70000 and blocks it at 80000', async () => {
    resetDownloadQuotaBatchForTests();
    const ownerEnv = (workerRequestsToday: number) => {
      const { db } = createMockD1({
        workerRequestsToday,
        files: {
          f1: {
            id: 'f1',
            name: 'demo.bin',
            size: 1024,
            mime: 'application/octet-stream',
            driver: 'r2',
            storage_key: 'files/f1',
          },
        },
      });
      return {
        DB: db,
        DOWNLOAD_SIGN_SECRET: secret,
        SESSION_SECRET: secret,
        WORKER_DAILY_SOFT_LIMIT: '70000',
        WORKER_DAILY_HARD_LIMIT: '85000',
      } as unknown as Env;
    };

    const exp = Math.floor(Date.now() / 1000) + 600;
    const sig = await signDownloadParams(secret, { fileId: 'f1', exp, disp: 'attach', ep: 'dl-cf' });
    const url = `https://dl-cf.example.com/d/f1?exp=${exp}&disp=attach&ep=dl-cf&sig=${sig}`;

    const allowed = await workerEntry.fetch(new Request(url, { method: 'HEAD' }), ownerEnv(70_000));
    expect(allowed.status).toBe(200);

    const blocked = await workerEntry.fetch(new Request(url), ownerEnv(80_000));
    expect(blocked.status).toBe(503);
    const body = (await blocked.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('WORKER_QUOTA_EXCEEDED');
  });

  it('counts HEAD /d/:fileId into worker_requests and download_requests', async () => {
    resetDownloadQuotaBatchForTests();
    const { db, quotaState } = createMockD1({
      workerRequestsToday: 10,
      files: {
        f1: {
          id: 'f1',
          name: 'demo.bin',
          size: 1024,
          mime: 'application/octet-stream',
          driver: 'r2',
          storage_key: 'files/f1',
        },
      },
    });
    const env = {
      DB: db,
      DOWNLOAD_SIGN_SECRET: secret,
      SESSION_SECRET: secret,
      WORKER_DAILY_SOFT_LIMIT: '70000',
      WORKER_DAILY_HARD_LIMIT: '85000',
    } as unknown as Env;

    const exp = Math.floor(Date.now() / 1000) + 600;
    const sig = await signDownloadParams(secret, { fileId: 'f1', exp, disp: 'attach', ep: 'dl-cf' });
    const req = new Request(
      `https://dl-cf.example.com/d/f1?exp=${exp}&disp=attach&ep=dl-cf&sig=${sig}`,
      { method: 'HEAD' }
    );
    const res = await workerEntry.fetch(req, env);
    expect(res.status).toBe(200);
    const { flushDownloadQuota } = await import('../src/utils/quota');
    await flushDownloadQuota(db, true);
    expect(quotaState.workerRequests).toBe(11);
    expect(quotaState.downloadRequests).toBe(1);
    resetDownloadQuotaBatchForTests();
  });
});

describe('Review fix 2: signed ep param for CDN egress accounting under Host rewrite', () => {
  const secret = 'test-download-secret-key-32-bytes!!';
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

  it('binds ep into HMAC signature so tampering fails verification', async () => {
    const now = 1_700_000_000;
    const exp = now + 600;
    const sig = await signDownloadParams(secret, {
      fileId: 'f1',
      exp,
      disp: 'attach',
      ep: 'dl-cn',
    });

    expect(
      await verifyDownloadParams(secret, { fileId: 'f1', exp, disp: 'attach', ep: 'dl-cn', sig }, now + 10)
    ).toBe(true);
    expect(
      await verifyDownloadParams(secret, { fileId: 'f1', exp, disp: 'attach', ep: 'dl-cf', sig }, now + 10)
    ).toBe(false);
    expect(
      await verifyDownloadParams(secret, { fileId: 'f1', exp, disp: 'attach', sig }, now + 10)
    ).toBe(false);
  });

  it('identifies CDN egress via ep=dl-cn even when origin Host is rewritten to dl-cf', () => {
    expect(
      isCdnEndpointRequest(endpoints, 'dl-cn', 'https://dl-cf.example.com/d/f1?ep=dl-cn')
    ).toBe(true);
    expect(
      isCdnEndpointRequest(endpoints, 'dl-cf', 'https://dl-cf.example.com/d/f1?ep=dl-cf')
    ).toBe(false);
  });
});

describe('Review fix 3: error redaction prevents TG_BOT_TOKEN leak', () => {
  it('redacts Telegram bot tokens and secret query params from error strings', () => {
    const leaked = new Error(
      'fetch failed for https://api.telegram.org/bot123456789:AAH_SecretTokenXYZ/getFile?file_id=abc&sig=deadbeef'
    );
    const cleaned = redactSensitiveError(leaked);
    expect(cleaned).not.toContain('123456789:AAH_SecretTokenXYZ');
    expect(cleaned).not.toContain('deadbeef');
    expect(cleaned).toContain('bot[REDACTED]');
    expect(cleaned).toContain('sig=[REDACTED]');
  });

  it('returns fixed sanitized 502 error message from /d/:fileId without leaking upstream details', async () => {
    const secret = 'test-download-secret-key-32-bytes!!';
    const { db } = createMockD1({
      workerRequestsToday: 1,
      files: {
        f_tg: {
          id: 'f_tg',
          name: 'secret.bin',
          size: 100,
          mime: 'application/octet-stream',
          driver: 'telegram',
          storage_key: '-100123456',
        },
      },
    });
    const env = {
      DB: db,
      DOWNLOAD_SIGN_SECRET: secret,
      SESSION_SECRET: secret,
      TG_BOT_TOKEN: '999999:SUPER_SECRET_BOT_TOKEN',
      TG_CHANNEL_ID: '-100123456',
      WORKER_DAILY_SOFT_LIMIT: '70000',
      WORKER_DAILY_HARD_LIMIT: '85000',
    } as unknown as Env;

    const exp = Math.floor(Date.now() / 1000) + 600;
    const sig = await signDownloadParams(secret, { fileId: 'f_tg', exp, disp: 'attach', ep: 'dl-cf' });
    const req = new Request(`https://dl-cf.example.com/d/f_tg?exp=${exp}&disp=attach&ep=dl-cf&sig=${sig}`);
    const res = await workerEntry.fetch(req, env);
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(text).not.toContain('SUPER_SECRET_BOT_TOKEN');
    expect(text).toContain('上游存储读取失败');
  });
});

describe('Review fix 4: lockout counter reset & share verify brute-force lock', () => {
  it('resets failure count to 1 after lockout period expires', () => {
    const t0 = 1_000_000;
    let rec = computeNextFailureRecord(null, t0);
    for (let i = 2; i <= 5; i++) {
      rec = computeNextFailureRecord(rec, t0 + i * 1000);
    }
    expect(rec.count).toBe(5);
    expect(rec.lockedUntil).toBeGreaterThan(t0);

    // After lockout expires, next failure must reset to count=1, unlocked
    const afterExpiry = computeNextFailureRecord(rec, rec.lockedUntil + 1);
    expect(afterExpiry.count).toBe(1);
    expect(afterExpiry.lockedUntil).toBe(0);
  });

  it('locks share password verification per ip+token after 5 failures and clears on success', async () => {
    const { db } = createMockD1();
    const t0 = 2_000_000;
    for (let i = 0; i < 4; i++) {
      await recordShareVerifyFailure(db, '1.2.3.4', 'tokA', t0 + i * 100);
    }
    expect((await checkShareVerifyLocked(db, '1.2.3.4', 'tokA', t0 + 500)).locked).toBe(false);

    await recordShareVerifyFailure(db, '1.2.3.4', 'tokA', t0 + 600);
    expect((await checkShareVerifyLocked(db, '1.2.3.4', 'tokA', t0 + 700)).locked).toBe(true);
    // Different share token is unaffected
    expect((await checkShareVerifyLocked(db, '1.2.3.4', 'tokB', t0 + 700)).locked).toBe(false);

    await clearShareVerifyFailures(db, '1.2.3.4', 'tokA');
    expect((await checkShareVerifyLocked(db, '1.2.3.4', 'tokA', t0 + 800)).locked).toBe(false);
  });
});

describe('Non-blocking fix: bounded stream reader protects Worker 128 MB memory', () => {
  it('aborts reading immediately when chunked stream exceeds maxBytes', async () => {
    const oversized = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(60));
        controller.enqueue(new Uint8Array(60));
        controller.close();
      },
    });
    await expect(readBoundedArrayBuffer(oversized, 100)).rejects.toThrow('CHUNK_TOO_LARGE');

    const okStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        controller.enqueue(new Uint8Array([4, 5]));
        controller.close();
      },
    });
    const buf = await readBoundedArrayBuffer(okStream, 10);
    expect(Array.from(new Uint8Array(buf))).toEqual([1, 2, 3, 4, 5]);
  });
});
