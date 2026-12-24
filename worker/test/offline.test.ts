import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import {
  extractFilenameFromHeaders,
  fetchWithSsrfGuard,
  runOfflineJobLoop,
  stepOfflineJob,
  type OfflineJobRow,
} from '../src/utils/offline';
import { validateOfflineUrl } from '../src/utils/ssrf';

describe('SSRF Guard', () => {
  it('blocks private, loopback, link-local, metadata, and non-http URLs', () => {
    const blocked = [
      'http://127.0.0.1/secret',
      'http://127.12.34.56:8080/a',
      'http://localhost/admin',
      'http://sub.localhost/a',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/internal',
      'http://172.16.5.4/internal',
      'http://192.168.1.1/router',
      'http://100.64.0.1/cgnat',
      'http://0.0.0.0/',
      'http://[::1]/a',
      'http://[::ffff:127.0.0.1]/a',
      'http://[fe80::1]/a',
      'http://[fc00::1]/a',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://intranet/secret',
      'file:///etc/passwd',
      'ftp://example.com/file.bin',
      'javascript:alert(1)',
    ];
    for (const u of blocked) {
      const res = validateOfflineUrl(u);
      expect(res.ok, `expected ${u} to be blocked`).toBe(false);
    }
  });

  it('allows public http/https URLs and respects allowPrivateHosts flag', () => {
    expect(validateOfflineUrl('https://example.com/files/archive.zip').ok).toBe(true);
    expect(validateOfflineUrl('http://93.184.216.34/data.bin').ok).toBe(true);
    expect(validateOfflineUrl('http://127.0.0.1:9999/test.bin', { allowPrivateHosts: true }).ok).toBe(
      true
    );
  });

  it('blocks redirect from public URL to private IP', async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(null, {
        status: 302,
        headers: { Location: 'http://169.254.169.254/latest/meta-data/' },
      });
    const fakeEnv = {} as Env;
    await expect(
      fetchWithSsrfGuard('https://example.com/redirect', { method: 'GET' }, fakeEnv, mockFetch)
    ).rejects.toThrow(/SSRF/);
  });
});

describe('Filename extraction', () => {
  it('extracts RFC 5987 UTF-8 Chinese filename and falls back to URL', () => {
    expect(
      extractFilenameFromHeaders(
        'https://example.com/dl?id=1',
        "attachment; filename=fallback.bin; filename*=UTF-8''%E6%B5%8B%E8%AF%95%E6%96%87%E4%BB%B6.zip"
      )
    ).toBe('测试文件.zip');
    expect(
      extractFilenameFromHeaders('https://example.com/path/hello.tar.gz?sig=1', null)
    ).toBe('hello.tar.gz');
  });
});

describe('Offline job stepped execution with mocked fetch', () => {
  function createInMemoryEnv() {
    const jobs = new Map<string, OfflineJobRow>();
    const files = new Map<string, Record<string, unknown>>();
    const settings = new Map<string, string>();
    const r2Objects = new Map<string, Uint8Array>();
    const multiparts = new Map<string, Map<number, Uint8Array>>();

    const db = {
      prepare(sql: string) {
        let params: unknown[] = [];
        const stmt = {
          bind(...vals: unknown[]) {
            params = vals;
            return stmt;
          },
          async first<T>() {
            if (sql.includes('SELECT * FROM offline_jobs WHERE id = ?')) {
              return (jobs.get(String(params[0])) ?? null) as unknown as T;
            }
            if (sql.includes('SELECT status FROM offline_jobs WHERE id = ?')) {
              const j = jobs.get(String(params[0]));
              return (j ? { status: j.status } : null) as unknown as T;
            }
            if (sql.includes('SELECT value FROM settings')) {
              const v = settings.get(String(params[0]));
              return (v !== undefined ? { value: v } : null) as unknown as T;
            }
            if (sql.includes('COALESCE(SUM(size), 0)')) {
              return { total: 0 } as unknown as T;
            }
            if (sql.includes('FROM quota_daily')) {
              return {
                worker_requests: 0,
                r2_class_a: 0,
                r2_class_b: 0,
                tg_uploads: 0,
                cdn_egress_bytes: 0,
              } as unknown as T;
            }
            return null;
          },
          async all<T>() {
            return { results: [] as T[], success: true, meta: {} };
          },
          async run() {
            if (sql.includes("UPDATE offline_jobs") && sql.includes("WHERE id = ? AND status IN ('queued', 'running') AND lease_until <= ?")) {
              const [leaseUntil, now, id, checkNow] = params as [number, number, string, number];
              const j = jobs.get(id);
              if (j && (j.status === 'queued' || j.status === 'running') && j.lease_until <= checkNow) {
                j.status = 'running';
                j.lease_until = leaseUntil;
                j.updated_at = now;
                return { results: [], success: true, meta: { changes: 1 } };
              }
              return { results: [], success: true, meta: { changes: 0 } };
            }
            if (sql.includes('INSERT INTO files')) {
              const [id, folder_id, name, size, mime, driver, storage_key, chunk_size, chunk_count, created_at, updated_at] = params;
              files.set(String(id), {
                id,
                folder_id,
                name,
                size,
                mime,
                driver,
                storage_key,
                chunk_size,
                chunk_count,
                status: 'uploading',
                created_at,
                updated_at,
              });
            } else if (sql.includes('SET url = ?, file_name = ?, resolved_driver = ?')) {
              const [url, file_name, resolved_driver, file_id, storage_key, remote_upload_id, total_bytes, chunk_size, accept_ranges, mime, etag, updated_at, id] = params;
              const j = jobs.get(String(id))!;
              Object.assign(j, {
                url,
                file_name,
                resolved_driver,
                file_id,
                storage_key,
                remote_upload_id,
                total_bytes,
                chunk_size,
                accept_ranges,
                mime,
                etag,
                lease_until: 0,
                updated_at,
              });
            } else if (sql.includes("SET status = 'done', downloaded_bytes = ?, next_chunk_index = ?, uploaded_parts = ?")) {
              const [downloaded_bytes, next_chunk_index, uploaded_parts, completed_at, updated_at, id] = params;
              const j = jobs.get(String(id))!;
              Object.assign(j, {
                status: 'done',
                downloaded_bytes,
                next_chunk_index,
                uploaded_parts,
                lease_until: 0,
                completed_at,
                updated_at,
              });
            } else if (sql.includes("SET status = 'done', total_bytes = ?, downloaded_bytes = ?")) {
              const [total_bytes, downloaded_bytes, completed_at, updated_at, id] = params;
              const j = jobs.get(String(id))!;
              Object.assign(j, {
                status: 'done',
                total_bytes,
                downloaded_bytes,
                lease_until: 0,
                completed_at,
                updated_at,
              });
            } else if (sql.includes('SET downloaded_bytes = ?, next_chunk_index = ?, uploaded_parts = ?')) {
              const [downloaded_bytes, next_chunk_index, uploaded_parts, updated_at, id] = params;
              const j = jobs.get(String(id))!;
              Object.assign(j, {
                downloaded_bytes,
                next_chunk_index,
                uploaded_parts,
                lease_until: 0,
                updated_at,
              });
            } else if (sql.includes("SET status = 'error', error_message = ?")) {
              const [error_message, updated_at, id] = params;
              const j = jobs.get(String(id))!;
              Object.assign(j, { status: 'error', error_message, lease_until: 0, updated_at });
            } else if (sql.includes("UPDATE files SET size = ?")) {
              const id = String(params[params.length - 1]);
              const f = files.get(id);
              if (f) {
                f.status = 'ready';
                f.size = params[0];
              }
            }
            return { results: [], success: true, meta: { changes: 1 } };
          },
        };
        return stmt as unknown as D1PreparedStatement;
      },
      async batch(stmts: D1PreparedStatement[]) {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        return out;
      },
    } as unknown as D1Database;

    const r2Bucket = {
      async put(key: string, val: Uint8Array | ArrayBuffer) {
        r2Objects.set(key, val instanceof Uint8Array ? new Uint8Array(val) : new Uint8Array(val));
        return { key, etag: 'single-etag', size: r2Objects.get(key)!.byteLength };
      },
      async delete(key: string) {
        r2Objects.delete(key);
      },
      async createMultipartUpload(key: string) {
        const uploadId = 'mp-' + Math.random().toString(36).slice(2);
        multiparts.set(uploadId, new Map());
        return r2Bucket.resumeMultipartUpload(key, uploadId);
      },
      resumeMultipartUpload(key: string, uploadId: string) {
        return {
          key,
          uploadId,
          async uploadPart(partNumber: number, data: Uint8Array) {
            multiparts.get(uploadId)!.set(partNumber, new Uint8Array(data));
            return { partNumber, etag: `etag-${partNumber}` };
          },
          async complete(parts: Array<{ partNumber: number }>) {
            const map = multiparts.get(uploadId)!;
            const sorted = parts.slice().sort((a, b) => a.partNumber - b.partNumber);
            const total = sorted.reduce((acc, p) => acc + map.get(p.partNumber)!.byteLength, 0);
            const combined = new Uint8Array(total);
            let off = 0;
            for (const p of sorted) {
              const b = map.get(p.partNumber)!;
              combined.set(b, off);
              off += b.byteLength;
            }
            r2Objects.set(key, combined);
            multiparts.delete(uploadId);
            return { key, size: total, etag: 'mp-etag' };
          },
          async abort() {
            multiparts.delete(uploadId);
          },
        };
      },
    } as unknown as R2Bucket;

    const env = {
      DB: db,
      R2_BUCKET: r2Bucket,
      LOCAL_STORAGE: 'true',
      R2_SOFT_LIMIT_BYTES: String(10 * 1024 * 1024 * 1024),
      R2_HARD_LIMIT_BYTES: String(10 * 1024 * 1024 * 1024),
      R2_CLASS_A_LIMIT: '1000000',
      TG_ENABLED: 'false',
      TG_CHANNEL_ID: '',
    } as unknown as Env;

    return { env, jobs, files, r2Objects };
  }

  it('completes a Range-capable multi-part file in resumable steps', async () => {
    const { env, jobs, files, r2Objects } = createInMemoryEnv();
    // 10 MiB payload -> requires 2 x R2 multipart chunks (8 MiB + 2 MiB)
    const payload = new Uint8Array(10 * 1024 * 1024);
    for (let i = 0; i < payload.length; i += 1024) payload[i] = (i / 1024) & 0xff;

    const mockFetch: typeof fetch = async (_url, init) => {
      if (init?.method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: {
            'Content-Length': String(payload.byteLength),
            'Accept-Ranges': 'bytes',
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': 'attachment; filename="range-test.bin"',
          },
        });
      }
      const rangeHeader = (init?.headers as Record<string, string> | undefined)?.Range || '';
      const m = /bytes=(\d+)-(\d+)/.exec(rangeHeader);
      const start = Number(m![1]);
      const end = Number(m![2]);
      const slice = payload.subarray(start, end + 1);
      return new Response(slice, {
        status: 206,
        headers: {
          'Content-Range': `bytes ${start}-${end}/${payload.byteLength}`,
          'Content-Length': String(slice.byteLength),
        },
      });
    };

    const jobId = 'job-range-1';
    jobs.set(jobId, {
      id: jobId,
      url: 'https://example.com/big.bin',
      file_name: null,
      folder_id: null,
      driver_choice: 'auto',
      resolved_driver: null,
      file_id: null,
      storage_key: null,
      remote_upload_id: null,
      uploaded_parts: '[]',
      status: 'queued',
      total_bytes: null,
      downloaded_bytes: 0,
      chunk_size: 0,
      next_chunk_index: 0,
      accept_ranges: 0,
      mime: 'application/octet-stream',
      etag: null,
      error_message: null,
      retry_count: 0,
      lease_until: 0,
      created_at: Date.now(),
      updated_at: Date.now(),
      completed_at: null,
    });

    const finalJob = await runOfflineJobLoop(env, jobId, 10, mockFetch);
    expect(finalJob?.status).toBe('done');
    expect(finalJob?.downloaded_bytes).toBe(payload.byteLength);
    expect(finalJob?.file_name).toBe('range-test.bin');
    const saved = r2Objects.get(finalJob!.storage_key!);
    expect(saved?.byteLength).toBe(payload.byteLength);
    expect(saved?.[0]).toBe(payload[0]);
    expect(saved?.[8 * 1024 * 1024]).toBe(payload[8 * 1024 * 1024]);
    expect(files.get(finalJob!.file_id!)?.status).toBe('ready');
  });

  it('completes a non-Range small file in single step and rejects oversized non-Range source', async () => {
    const { env, jobs, r2Objects } = createInMemoryEnv();
    const small = new TextEncoder().encode('hello offline non-range world!');

    const mockSmall: typeof fetch = async (_url, init) => {
      if (init?.method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: { 'Content-Length': String(small.byteLength), 'Content-Type': 'text/plain' },
        });
      }
      return new Response(small, { status: 200 });
    };

    const id1 = 'job-nonrange-small';
    jobs.set(id1, {
      id: id1,
      url: 'https://example.com/hello.txt',
      file_name: null,
      folder_id: null,
      driver_choice: 'auto',
      resolved_driver: null,
      file_id: null,
      storage_key: null,
      remote_upload_id: null,
      uploaded_parts: '[]',
      status: 'queued',
      total_bytes: null,
      downloaded_bytes: 0,
      chunk_size: 0,
      next_chunk_index: 0,
      accept_ranges: 0,
      mime: 'application/octet-stream',
      etag: null,
      error_message: null,
      retry_count: 0,
      lease_until: 0,
      created_at: Date.now(),
      updated_at: Date.now(),
      completed_at: null,
    });

    const res1 = await runOfflineJobLoop(env, id1, 5, mockSmall);
    expect(res1?.status).toBe('done');
    expect(new TextDecoder().decode(r2Objects.get(res1!.storage_key!))).toBe(
      'hello offline non-range world!'
    );

    // Oversized non-Range source on Worker (100 MiB > 50 MiB singleStepMaxBytes)
    const mockTooBig: typeof fetch = async () =>
      new Response(null, {
        status: 200,
        headers: { 'Content-Length': String(100 * 1024 * 1024) },
      });
    const id2 = 'job-nonrange-big';
    jobs.set(id2, {
      ...jobs.get(id1)!,
      id: id2,
      url: 'https://example.com/huge-norange.iso',
      status: 'queued',
      file_id: null,
      resolved_driver: null,
      storage_key: null,
      downloaded_bytes: 0,
      total_bytes: null,
      lease_until: 0,
    });
    const step = await stepOfflineJob(env, id2, mockTooBig);
    expect(step.finished).toBe(true);
    expect(step.job?.status).toBe('error');
    expect(step.job?.error_message).toContain('不支持 Range');
  });
});
