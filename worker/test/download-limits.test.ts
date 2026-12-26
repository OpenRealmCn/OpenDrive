import { describe, expect, it } from 'vitest';
import workerEntry from '../src/index';
import { signDownloadParams } from '../src/crypto/hmac';
import {
  OWNER_DOWNLOAD_MAX_CONCURRENT,
  OWNER_DOWNLOAD_RATE_PER_MIN,
  SHARE_DOWNLOAD_MAX_CONCURRENT,
  SHARE_DOWNLOAD_RATE_PER_MIN,
  consumeDownloadRateLimit,
  downloadTrafficClass,
} from '../src/middleware/rateLimit';
import { signChunkTicket } from '../src/utils/downloadPlan';
import {
  clearShareDownloadMaxConcurrentCache,
  flushDownloadQuota,
  resetDownloadQuotaBatchForTests,
} from '../src/utils/quota';
import type { Env } from '../src/env';

const SECRET = 'test-download-secret-key-32-bytes!!';
const FILE_ID = 'f-limit';
const SHARE_TOKEN = 'share-limit-token';
const FILE_SIZE = 1024;

function hangingBody(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start() {
      // Keep the slot occupied until the client cancels.
    },
  });
}

function bytesBody(length: number): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(length).fill(7));
      controller.close();
    },
  });
}

function createDownloadEnv(opts?: {
  hang?: boolean;
  shareMaxConcurrent?: number;
  workerRequestsToday?: number;
}) {
  clearShareDownloadMaxConcurrentCache();
  resetDownloadQuotaBatchForTests();
  const quotaState = {
    workerRequests: opts?.workerRequestsToday ?? 1,
    downloadRequests: 0,
    shareDownloadRequests: 0,
  };
  const file = {
    id: FILE_ID,
    folder_id: null,
    name: 'demo.bin',
    size: FILE_SIZE,
    mime: 'application/octet-stream',
    driver: 'r2',
    storage_id: 'default-r2',
    storage_key: `files/${FILE_ID}`,
    content_ref_id: null,
  };
  const share = {
    token: SHARE_TOKEN,
    target_type: 'file',
    file_id: FILE_ID,
    folder_id: null,
    password_hash: null,
    expires_at: null,
    revoked_at: null,
    enabled: 1,
  };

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
          if (sql.includes('FROM quota_daily') && sql.includes('LIKE')) {
            return {
              r2_class_a: 0,
              r2_class_b: 0,
              tg_uploads: 0,
              cdn_egress_bytes: 0,
            } as T;
          }
          if (sql.includes('FROM settings WHERE key =')) {
            if (String(args[0]) === 'share_download_max_concurrent' && opts?.shareMaxConcurrent != null) {
              return { value: JSON.stringify(opts.shareMaxConcurrent) } as T;
            }
            return null as T;
          }
          if (sql.includes('FROM files WHERE id =')) {
            return (String(args[0]) === FILE_ID ? file : null) as T;
          }
          if (sql.includes('FROM shares WHERE token =')) {
            return (String(args[0]) === SHARE_TOKEN ? share : null) as T;
          }
          if (sql.includes('FROM storage_instances WHERE id =')) {
            return null as T;
          }
          return null as T;
        },
        async all<T>() {
          return { results: [] as T[] };
        },
        async run() {
          if (sql.includes('INSERT INTO quota_daily')) {
            quotaState.workerRequests += Number(args[1] ?? 0);
            quotaState.downloadRequests += Number(args[6] ?? 0);
            quotaState.shareDownloadRequests += Number(args[7] ?? 0);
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

  const env = {
    DB: db,
    DOWNLOAD_SIGN_SECRET: SECRET,
    SESSION_SECRET: SECRET,
    WORKER_DAILY_SOFT_LIMIT: '70000',
    WORKER_DAILY_HARD_LIMIT: '85000',
    R2_BUCKET: {
      async get(_key: string, options?: { range?: { offset: number; length: number } }) {
        const length = options?.range?.length ?? FILE_SIZE;
        return {
          body: opts?.hang ? hangingBody() : bytesBody(length),
          httpEtag: '"etag-limit"',
        };
      },
    },
  } as unknown as Env;

  return Object.assign(env, { quotaState });
}

async function ownerUrl(): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + 600;
  const sig = await signDownloadParams(SECRET, { fileId: FILE_ID, exp, disp: 'attach' });
  return `https://dl.example.com/d/${FILE_ID}?exp=${exp}&disp=attach&sig=${sig}`;
}

async function shareUrl(): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + 600;
  const sig = await signDownloadParams(SECRET, {
    fileId: FILE_ID,
    exp,
    disp: 'attach',
    share: SHARE_TOKEN,
  });
  return `https://dl.example.com/d/${FILE_ID}?exp=${exp}&disp=attach&share=${SHARE_TOKEN}&sig=${sig}`;
}

function downloadReq(url: string, ip: string, init?: RequestInit): Request {
  const headers = new Headers(init?.headers);
  headers.set('CF-Connecting-IP', ip);
  if (!headers.has('Range')) headers.set('Range', 'bytes=0-0');
  return new Request(url, { ...init, headers });
}

async function holdSlots(url: string, ip: string, count: number, env: Env): Promise<Response[]> {
  const held: Response[] = [];
  for (let i = 0; i < count; i++) {
    const res = await workerEntry.fetch(downloadReq(url, ip), env);
    held.push(res);
  }
  return held;
}

async function releaseHeld(held: Response[]): Promise<void> {
  await Promise.all(held.map((res) => res.body?.cancel().catch(() => undefined)));
}

describe('Owner vs share download limits', () => {
  it('classifies traffic from the signed share token only', () => {
    expect(downloadTrafficClass(undefined)).toBe('owner');
    expect(downloadTrafficClass(null)).toBe('owner');
    expect(downloadTrafficClass(SHARE_TOKEN)).toBe('share');
  });

  it('lets a burst of owner Range requests through the per-minute limiter', () => {
    const ip = '203.0.113.10';
    const now = 1_700_000_000_000;
    for (let i = 0; i < 64; i++) {
      expect(consumeDownloadRateLimit('owner', ip, now).allowed).toBe(true);
    }
    expect(OWNER_DOWNLOAD_RATE_PER_MIN).toBe(4800);
    expect(OWNER_DOWNLOAD_RATE_PER_MIN).toBeGreaterThanOrEqual(64);
  });

  it('lets a burst of share Range requests through the per-minute limiter', () => {
    const ip = '203.0.113.11';
    const now = 1_700_000_000_000;
    for (let i = 0; i < 64; i++) {
      expect(consumeDownloadRateLimit('share', ip, now).allowed).toBe(true);
    }
    expect(SHARE_DOWNLOAD_RATE_PER_MIN).toBeGreaterThanOrEqual(64);
  });

  it('allows 128 concurrent owner downloads and rejects the 129th', async () => {
    const env = createDownloadEnv({ hang: true });
    const url = await ownerUrl();
    const ip = '203.0.113.20';
    const held = await holdSlots(url, ip, OWNER_DOWNLOAD_MAX_CONCURRENT, env);
    try {
      expect(held.every((res) => res.status === 206)).toBe(true);
      const blocked = await workerEntry.fetch(downloadReq(url, ip), env);
      expect(blocked.status).toBe(429);
      const body = (await blocked.json()) as { error?: { code?: string } };
      expect(body.error?.code).toBe('TOO_MANY_CONCURRENT_DOWNLOADS');
    } finally {
      await releaseHeld(held);
    }
  });

  it('allows 32 concurrent share downloads and rejects the 33rd', async () => {
    const env = createDownloadEnv({ hang: true });
    const url = await shareUrl();
    const ip = '203.0.113.21';
    const held = await holdSlots(url, ip, SHARE_DOWNLOAD_MAX_CONCURRENT, env);
    try {
      expect(held.every((res) => res.status === 206)).toBe(true);
      const blocked = await workerEntry.fetch(downloadReq(url, ip), env);
      expect(blocked.status).toBe(429);
      const body = (await blocked.json()) as { error?: { code?: string } };
      expect(body.error?.code).toBe('TOO_MANY_CONCURRENT_DOWNLOADS');
    } finally {
      await releaseHeld(held);
    }
  });

  it('does not give a share URL the owner concurrency cap', async () => {
    const env = createDownloadEnv({ hang: true });
    const url = await shareUrl();
    const ip = '203.0.113.22';
    const held = await holdSlots(url, ip, SHARE_DOWNLOAD_MAX_CONCURRENT, env);
    try {
      const blocked = await workerEntry.fetch(downloadReq(url, ip), env);
      expect(blocked.status).toBe(429);
    } finally {
      await releaseHeld(held);
    }
  });

  it('does not reject a burst of owner Range GETs within the concurrency and RPM limits', async () => {
    const env = createDownloadEnv();
    const url = await ownerUrl();
    const ip = '203.0.113.23';
    const head = await workerEntry.fetch(downloadReq(url, ip, { method: 'HEAD' }), env);
    expect(head.status).toBe(206);

    for (let i = 0; i < 48; i++) {
      const start = i % FILE_SIZE;
      const res = await workerEntry.fetch(
        downloadReq(url, ip, { headers: { Range: `bytes=${start}-${start}` } }),
        env
      );
      expect(res.status).toBe(206);
      await res.arrayBuffer();
    }
  });

  it('does not reject a burst of share Range GETs within the concurrency and RPM limits', async () => {
    const env = createDownloadEnv();
    const url = await shareUrl();
    const ip = '203.0.113.24';
    for (let i = 0; i < 48; i++) {
      const res = await workerEntry.fetch(downloadReq(url, ip), env);
      expect(res.status).toBe(206);
      await res.arrayBuffer();
    }
  });

  it('does not let a client spoof owner vs share by editing the query string', async () => {
    const env = createDownloadEnv();
    const owner = await ownerUrl();
    const share = await shareUrl();
    const ip = '203.0.113.25';

    const stripped = share.replace(`&share=${SHARE_TOKEN}`, '');
    const strippedRes = await workerEntry.fetch(downloadReq(stripped, ip), env);
    expect(strippedRes.status).toBe(403);

    const forged = `${owner}&share=${SHARE_TOKEN}`;
    const forgedRes = await workerEntry.fetch(downloadReq(forged, ip), env);
    expect(forgedRes.status).toBe(403);
  });

  it('applies share concurrency from the signed chunk ticket, not a client header', async () => {
    const env = createDownloadEnv({ hang: true });
    const ticket = await signChunkTicket(env, {
      fid: FILE_ID,
      oid: FILE_ID,
      sid: 'default-r2',
      drv: 'r2',
      pid: 'plan-share-limit',
      idx: 0,
      maxIdx: 8,
      s: 0,
      e: FILE_SIZE - 1,
      st: SHARE_TOKEN,
      exp: Date.now() + 60_000,
    });
    const url = `https://dl.example.com/d/chunk/${encodeURIComponent(ticket)}/0`;
    const ip = '203.0.113.26';
    const held = await holdSlots(url, ip, SHARE_DOWNLOAD_MAX_CONCURRENT, env);
    try {
      const statuses = held.map((res) => res.status);
      expect(statuses, statuses.join(',')).toEqual(Array(SHARE_DOWNLOAD_MAX_CONCURRENT).fill(206));
      const blocked = await workerEntry.fetch(downloadReq(url, ip), env);
      expect(blocked.status).toBe(429);
      const body = (await blocked.json()) as { error?: { code?: string } };
      expect(body.error?.code).toBe('TOO_MANY_CONCURRENT_DOWNLOADS');
    } finally {
      await releaseHeld(held);
    }
  });

  it('honors the admin share concurrency setting at request time', async () => {
    const env = createDownloadEnv({ hang: true, shareMaxConcurrent: 8 });
    const url = await shareUrl();
    const ip = '203.0.113.27';
    const held = await holdSlots(url, ip, 8, env);
    try {
      expect(held.every((res) => res.status === 206)).toBe(true);
      const blocked = await workerEntry.fetch(downloadReq(url, ip), env);
      expect(blocked.status).toBe(429);
      const body = (await blocked.json()) as { error?: { code?: string } };
      expect(body.error?.code).toBe('TOO_MANY_CONCURRENT_DOWNLOADS');
    } finally {
      await releaseHeld(held);
    }
  });

  it('releases the finishing request slot rather than the oldest slot for the IP', async () => {
    const { ConcurrencyLimiter } = await import('../src/middleware/rateLimit');
    const conc = new ConcurrencyLimiter(2, 180_000);
    const first = conc.acquire('ip-slot');
    const second = conc.acquire('ip-slot');
    expect(first).toEqual(expect.any(Number));
    expect(second).toEqual(expect.any(Number));
    conc.release('ip-slot', second!);
    const third = conc.acquire('ip-slot');
    expect(third).toEqual(expect.any(Number));
    expect(conc.acquire('ip-slot')).toBeNull();
    conc.release('ip-slot', first!);
    expect(conc.acquire('ip-slot')).toEqual(expect.any(Number));
  });

  it('counts owner Range and HEAD requests toward daily worker and download usage', async () => {
    const env = createDownloadEnv();
    const url = await ownerUrl();
    const ip = '203.0.113.28';
    const head = await workerEntry.fetch(downloadReq(url, ip, { method: 'HEAD' }), env);
    expect(head.status).toBe(206);
    const range = await workerEntry.fetch(downloadReq(url, ip), env);
    expect(range.status).toBe(206);
    await range.arrayBuffer();
    await flushDownloadQuota(env.DB, true);
    expect(env.quotaState.workerRequests).toBe(3);
    expect(env.quotaState.downloadRequests).toBe(2);
    expect(env.quotaState.shareDownloadRequests).toBe(0);
  });

  it('pauses share downloads at 50000 total requests while owner downloads continue', async () => {
    const shareEnv = createDownloadEnv({ workerRequestsToday: 50_000 });
    const ownerEnv = createDownloadEnv({ workerRequestsToday: 50_000 });
    const share = await workerEntry.fetch(downloadReq(await shareUrl(), '203.0.113.29'), shareEnv);
    expect(share.status).toBe(503);
    const shareBody = (await share.json()) as { error?: { code?: string } };
    expect(shareBody.error?.code).toBe('SHARE_DOWNLOAD_QUOTA_EXCEEDED');

    const owner = await workerEntry.fetch(downloadReq(await ownerUrl(), '203.0.113.30'), ownerEnv);
    expect(owner.status).toBe(206);
    await owner.arrayBuffer();
  });

  it('batches download quota writes and flushes them in one UPSERT', async () => {
    const env = createDownloadEnv({ workerRequestsToday: 10 });
    const url = await ownerUrl();
    for (let i = 0; i < 3; i++) {
      const res = await workerEntry.fetch(downloadReq(url, '203.0.113.31', { method: 'HEAD' }), env);
      expect(res.status).toBe(206);
    }
    expect(env.quotaState.workerRequests).toBe(10);
    expect(env.quotaState.downloadRequests).toBe(0);
    await flushDownloadQuota(env.DB, true);
    expect(env.quotaState.workerRequests).toBe(13);
    expect(env.quotaState.downloadRequests).toBe(3);
  });

  it('flushes the last pending batch after the isolate goes idle', async () => {
    const env = createDownloadEnv({ workerRequestsToday: 4 });
    const res = await workerEntry.fetch(
      downloadReq(await ownerUrl(), '203.0.113.33', { method: 'HEAD' }),
      env
    );
    expect(res.status).toBe(206);
    expect(env.quotaState.workerRequests).toBe(4);
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(env.quotaState.workerRequests).toBe(5);
    expect(env.quotaState.downloadRequests).toBe(1);
  });

  it('fails closed for share downloads when the quota flush write fails', async () => {
    const env = createDownloadEnv();
    const url = await shareUrl();
    const first = await workerEntry.fetch(downloadReq(url, '203.0.113.32'), env);
    expect(first.status).toBe(206);
    await first.arrayBuffer();

    const original = env.DB.prepare.bind(env.DB);
    env.DB.prepare = ((sql: string) => {
      const stmt = original(sql);
      if (sql.includes('INSERT INTO quota_daily')) {
        return {
          bind() {
            return this;
          },
          async run() {
            throw new Error('D1 write failed');
          },
          async first() {
            return null;
          },
        };
      }
      return stmt;
    }) as typeof env.DB.prepare;

    expect(await flushDownloadQuota(env.DB, true)).toBe(false);
    const res = await workerEntry.fetch(downloadReq(url, '203.0.113.32'), env);
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('QUOTA_WRITE_FAILED');

    const owner = await workerEntry.fetch(downloadReq(await ownerUrl(), '203.0.113.34'), env);
    expect(owner.status).toBe(206);
    await owner.arrayBuffer();
  });
});
