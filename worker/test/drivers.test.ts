import http from 'node:http';
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { normalizeUpstreamRangeStream, openChunkedDownloadStream } from '../src/drivers/chunkStream';
import { RateLimitedError, DriverQuotaError } from '../src/drivers/errors';
import { FeishuDriveDriver } from '../src/drivers/feishuDrive';
import { GitHubReleaseDriver } from '../src/drivers/github';
import { HuggingFaceDriver } from '../src/drivers/huggingface';
import { ModelScopeDriver } from '../src/drivers/modelscope';
import { matchesStorageRoute } from '../src/drivers/router';
import { decryptStorageSecret, encryptStorageSecret } from '../src/drivers/secrets';
import type { DriverContext, StorageInstanceRow } from '../src/drivers/types';
import type { Env } from '../src/env';

function sha256(buf: Buffer | Uint8Array): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function readStreamAll(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c)));
}

async function readReqBody(req: http.IncomingMessage): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of req) {
    parts.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(parts);
}

function makeBaseInstance(id: string, type: StorageInstanceRow['type']): StorageInstanceRow {
  const now = Date.now();
  return {
    id,
    type,
    name: id,
    enabled: 1,
    read_only: 0,
    priority: 50,
    config_json: '{}',
    secret_refs_json: '{}',
    capacity_bytes: null,
    hard_limit_bytes: null,
    max_file_bytes: null,
    used_bytes_cached: 0,
    object_count_cached: 0,
    health_status: 'unknown',
    health_message: null,
    health_checked_at: null,
    created_at: now,
    updated_at: now,
  };
}

const dummyEnv = { SESSION_SECRET: 'test-session-secret-1234567890' } as unknown as Env;

describe('Driver framework primitives', () => {
  it('encrypts and decrypts storage secrets with AES-256-GCM and errors cleanly on SESSION_SECRET change', async () => {
    const ct = await encryptStorageSecret('secret-key-A', 'hf_super_secret_token_123');
    expect(ct.startsWith('v2s:')).toBe(true);
    expect(ct).not.toContain('hf_super_secret_token_123');

    const pt = await decryptStorageSecret('secret-key-A', ct);
    expect(pt).toBe('hf_super_secret_token_123');

    await expect(decryptStorageSecret('secret-key-B', ct)).rejects.toThrow(/SESSION_SECRET/);
  });

  it('matches storage routing rules by size, mimePrefix, ext, and region', () => {
    const rule = {
      id: 'r1',
      position: 1,
      enabled: true,
      match: {
        minSize: 1024,
        maxSize: 100 * 1024 * 1024,
        mimePrefix: ['video/'],
        ext: ['.mp4', '.mkv'],
        region: 'cn' as const,
      },
      targetInstanceIds: ['ms-1'],
      createdAt: 0,
      updatedAt: 0,
    };

    expect(
      matchesStorageRoute(rule, { totalSize: 5000, mime: 'video/mp4', fileName: 'demo.mp4', country: 'CN' })
    ).toBe(true);
    expect(
      matchesStorageRoute(rule, { totalSize: 500, mime: 'video/mp4', fileName: 'demo.mp4', country: 'CN' })
    ).toBe(false);
    expect(
      matchesStorageRoute(rule, { totalSize: 5000, mime: 'video/mp4', fileName: 'demo.mp4', country: 'US' })
    ).toBe(false);
    expect(
      matchesStorageRoute(rule, { totalSize: 5000, mime: 'image/png', fileName: 'demo.mp4', country: 'CN' })
    ).toBe(false);
  });

  it('normalizes ModelScope non-standard HTTP 200 partial responses and full-200 responses', async () => {
    // Case A: ModelScope returns HTTP 200 with exact requested Content-Length (10 bytes of 100-byte chunk)
    const msRes = new Response(Buffer.from('0123456789'), {
      status: 200,
      headers: { 'Content-Length': '10' },
    });
    const outA = await readStreamAll(normalizeUpstreamRangeStream(msRes, 20, 29, 100));
    expect(outA.toString()).toBe('0123456789');

    // Case B: Server ignores Range and returns full 200 body -> slices [3..7]
    const fullRes = new Response(Buffer.from('abcdefghij'), {
      status: 200,
      headers: { 'Content-Length': '10' },
    });
    const outB = await readStreamAll(normalizeUpstreamRangeStream(fullRes, 3, 7, 10));
    expect(outB.toString()).toBe('defgh');

    // Case C: Multi-chunk concatenation with Range across 2 chunks
    const chunks = [
      { chunkIndex: 0, size: 5, remoteId: 'c0' },
      { chunkIndex: 1, size: 5, remoteId: 'c1' },
    ];
    const payloads: Record<string, Buffer> = { c0: Buffer.from('ABCDE'), c1: Buffer.from('FGHIJ') };
    const { stream, actualRange } = openChunkedDownloadStream({
      chunks,
      range: { start: 2, end: 7 },
      maxChunks: 10,
      fetchSlice: async (slice) => {
        const sub = payloads[slice.chunk.remoteId]!.subarray(slice.localStart, slice.localEnd + 1);
        return new Response(sub as unknown as BodyInit, { status: 206 }).body!;
      },
    });
    expect(actualRange).toEqual({ start: 2, end: 7 });
    expect((await readStreamAll(stream)).toString()).toBe('CDEFGH');
  });
});

describe('GitHubReleaseDriver against local mock server', () => {
  let server: http.Server;
  let baseUrl = '';
  let isPrivateRepo = true;
  let triggerRateLimitOnce = false;
  let nextAssetId = 100;
  const releases: Array<{ id: number; tag_name: string; assets: Array<{ id: number; name: string }> }> = [];
  const assets = new Map<string, { name: string; data: Buffer }>();

  beforeAll(async () => {
    server = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (triggerRateLimitOnce) {
        triggerRateLimitOnce = false;
        res.writeHead(429, { 'Retry-After': '7', 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'API rate limit exceeded' }));
        return;
      }
      if (url.pathname.startsWith('/cdn/')) {
        // Signed CDN URL must NOT receive Authorization header
        if (req.headers.authorization) {
          res.writeHead(400);
          res.end('Token leaked to CDN!');
          return;
        }
        const assetId = url.pathname.slice(5);
        const item = assets.get(assetId);
        if (!item) {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        const r = req.headers.range;
        if (r && /^bytes=\d+-\d+$/.test(r)) {
          const [s, e] = r.slice(6).split('-').map(Number);
          const slice = item.data.subarray(s!, e! + 1);
          res.writeHead(206, {
            'Content-Length': String(slice.length),
            'Content-Range': `bytes ${s}-${e}/${item.data.length}`,
            'Accept-Ranges': 'bytes',
          });
          res.end(slice);
          return;
        }
        res.writeHead(200, { 'Content-Length': String(item.data.length) });
        res.end(item.data);
        return;
      }

      if (req.headers.authorization !== 'Bearer gh_test_token') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Bad credentials' }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/repos/octo/store') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'x-ratelimit-remaining': '4999' });
        res.end(JSON.stringify({ full_name: 'octo/store', private: isPrivateRepo }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/repos/octo/store/releases') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(releases));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/repos/octo/store/releases') {
        const body = JSON.parse((await readReqBody(req)).toString()) as { tag_name: string };
        const rel = { id: releases.length + 1, tag_name: body.tag_name, assets: [] };
        releases.push(rel);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(rel));
        return;
      }
      const uploadMatch = url.pathname.match(/^\/repos\/octo\/store\/releases\/(\d+)\/assets$/);
      if (req.method === 'POST' && uploadMatch) {
        const relId = Number(uploadMatch[1]);
        const name = url.searchParams.get('name') || 'chunk.bin';
        const data = await readReqBody(req);
        const id = nextAssetId++;
        assets.set(String(id), { name, data });
        const rel = releases.find((r) => r.id === relId);
        if (rel) rel.assets.push({ id, name });
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id, name, size: data.length, state: 'uploaded' }));
        return;
      }
      const assetMatch = url.pathname.match(/^\/repos\/octo\/store\/releases\/assets\/(\d+)$/);
      if (assetMatch) {
        const assetId = assetMatch[1]!;
        if (req.method === 'GET') {
          if (!assets.has(assetId)) {
            res.writeHead(404);
            res.end();
            return;
          }
          res.writeHead(302, { Location: `${baseUrl}/cdn/${assetId}` });
          res.end();
          return;
        }
        if (req.method === 'DELETE') {
          assets.delete(assetId);
          res.writeHead(204);
          res.end();
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function makeDriver(): GitHubReleaseDriver {
    const ctx: DriverContext = {
      env: dummyEnv,
      instance: makeBaseInstance('gh-1', 'github'),
      config: { owner: 'octo', repo: 'store', apiBaseUrl: baseUrl, uploadsBaseUrl: baseUrl },
      secrets: { token: 'gh_test_token' },
      fetch,
    };
    return new GitHubReleaseDriver(ctx);
  }

  it('rejects public repo in healthCheck and accepts private repo', async () => {
    const driver = makeDriver();
    isPrivateRepo = false;
    const bad = await driver.healthCheck();
    expect(bad.ok).toBe(false);
    expect(bad.message).toContain('私有仓库');

    isPrivateRepo = true;
    const good = await driver.healthCheck();
    expect(good.ok).toBe(true);
  });

  it('uploads chunks, downloads with Range via 302 without leaking token, handles 429, and deletes', async () => {
    const driver = makeDriver();
    const init = await driver.initUpload({
      fileId: 'file-gh-1',
      fileName: 'demo.bin',
      totalSize: 20,
      mime: 'application/octet-stream',
      chunkSize: 10,
    });
    const c0 = Buffer.from('0123456789');
    const c1 = Buffer.from('ABCDEFGHIJ');

    const up0 = await driver.uploadChunk({
      fileId: 'file-gh-1',
      storageKey: init.storageKey,
      remoteUploadId: init.remoteUploadId,
      chunkIndex: 0,
      body: c0.buffer.slice(c0.byteOffset, c0.byteOffset + c0.byteLength),
      size: c0.length,
    });
    const up1 = await driver.uploadChunk({
      fileId: 'file-gh-1',
      storageKey: init.storageKey,
      remoteUploadId: init.remoteUploadId,
      chunkIndex: 1,
      body: c1.buffer.slice(c1.byteOffset, c1.byteOffset + c1.byteLength),
      size: c1.length,
    });

    const { stream, actualRange } = await driver.openDownloadStream({
      file: { id: 'file-gh-1', size: 20, mime: 'application/octet-stream', storageKey: init.storageKey },
      chunks: [
        { chunkIndex: 0, size: 10, remoteId: up0.remoteId },
        { chunkIndex: 1, size: 10, remoteId: up1.remoteId },
      ],
      range: { start: 5, end: 14 },
    });
    expect(actualRange).toEqual({ start: 5, end: 14 });
    expect((await readStreamAll(stream)).toString()).toBe('56789ABCDE');

    // 429 rate-limit handling
    triggerRateLimitOnce = true;
    await expect(
      driver.uploadChunk({
        fileId: 'file-gh-1',
        storageKey: init.storageKey,
        remoteUploadId: init.remoteUploadId,
        chunkIndex: 2,
        body: c0.buffer.slice(c0.byteOffset, c0.byteOffset + c0.byteLength),
        size: c0.length,
      })
    ).rejects.toThrow(RateLimitedError);

    // Delete
    await driver.deleteObject({
      storageKey: init.storageKey,
      chunks: [{ remoteId: up0.remoteId }, { remoteId: up1.remoteId }],
    });
    expect(assets.size).toBe(0);
  });
});

describe('HuggingFaceDriver against local mock server', () => {
  let server: http.Server;
  let baseUrl = '';
  const lfsBlobs = new Map<string, Buffer>();
  const repoFiles = new Map<string, string>(); // path -> oid
  let commitCount = 0;

  beforeAll(async () => {
    server = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname.startsWith('/lfs-put/')) {
        const oid = url.pathname.slice(9);
        const data = await readReqBody(req);
        lfsBlobs.set(oid, data);
        res.writeHead(200);
        res.end();
        return;
      }
      if (url.pathname.startsWith('/cdn-hf/')) {
        const oid = url.pathname.slice(8);
        const data = lfsBlobs.get(oid);
        if (!data) {
          res.writeHead(404);
          res.end();
          return;
        }
        const r = req.headers.range;
        if (r && /^bytes=\d+-\d+$/.test(r)) {
          const [s, e] = r.slice(6).split('-').map(Number);
          const slice = data.subarray(s!, e! + 1);
          res.writeHead(206, {
            'Content-Length': String(slice.length),
            'Content-Range': `bytes ${s}-${e}/${data.length}`,
          });
          res.end(slice);
          return;
        }
        res.writeHead(200, { 'Content-Length': String(data.length) });
        res.end(data);
        return;
      }

      if (req.headers.authorization !== 'Bearer hf_test_token') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/datasets/alice/store') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'alice/store', private: true }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/datasets/alice/store.git/info/lfs/objects/batch') {
        const body = JSON.parse((await readReqBody(req)).toString()) as {
          objects: Array<{ oid: string; size: number }>;
        };
        const out = body.objects.map((o) =>
          lfsBlobs.has(o.oid)
            ? { oid: o.oid, size: o.size } // already deduplicated on HF
            : { oid: o.oid, size: o.size, actions: { upload: { href: `${baseUrl}/lfs-put/${o.oid}` } } }
        );
        res.writeHead(200, { 'Content-Type': 'application/vnd.git-lfs+json' });
        res.end(JSON.stringify({ transfer: 'basic', objects: out }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/datasets/alice/store/commit/main') {
        const raw = (await readReqBody(req)).toString().trim();
        const lines = raw.split('\n').map((l) => JSON.parse(l) as { key: string; value: { path?: string; oid?: string } });
        for (const l of lines) {
          if (l.key === 'lfsFile' && l.value.path && l.value.oid) {
            repoFiles.set(l.value.path, l.value.oid);
          } else if (l.key === 'deletedFile' && l.value.path) {
            repoFiles.delete(l.value.path);
          }
        }
        commitCount++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ commitOid: `commit-${commitCount}` }));
        return;
      }
      if (req.method === 'GET' && url.pathname.startsWith('/datasets/alice/store/resolve/main/')) {
        const path = url.pathname.slice('/datasets/alice/store/resolve/main/'.length);
        const oid = repoFiles.get(path);
        if (!oid) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(302, { Location: `${baseUrl}/cdn-hf/${oid}` });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('runs LFS batch upload, single batched NDJSON commit, Range download, and delete commit', async () => {
    const driver = new HuggingFaceDriver({
      env: dummyEnv,
      instance: makeBaseInstance('hf-1', 'huggingface'),
      config: { repo: 'alice/store', apiBaseUrl: baseUrl },
      secrets: { token: 'hf_test_token' },
      fetch,
    });

    expect((await driver.healthCheck()).ok).toBe(true);

    const b0 = Buffer.from('Hello HF ');
    const b1 = Buffer.from('World LFS!');
    const u0 = await driver.uploadChunk({
      fileId: 'f-hf-1',
      storageKey: 'hf:alice/store:f-hf-1',
      chunkIndex: 0,
      body: b0.buffer.slice(b0.byteOffset, b0.byteOffset + b0.byteLength),
      size: b0.length,
      sha256: sha256(b0),
    });
    const u1 = await driver.uploadChunk({
      fileId: 'f-hf-1',
      storageKey: 'hf:alice/store:f-hf-1',
      chunkIndex: 1,
      body: b1.buffer.slice(b1.byteOffset, b1.byteOffset + b1.byteLength),
      size: b1.length,
      sha256: sha256(b1),
    });

    // Finalize in ONE commit
    const finalized = await driver.finalizeChunks({
      fileId: 'f-hf-1',
      storageKey: 'hf:alice/store:f-hf-1',
      chunks: [
        { chunkIndex: 0, size: b0.length, sha256: sha256(b0), remoteId: u0.remoteId, remoteMeta: JSON.stringify(u0.remoteMeta) },
        { chunkIndex: 1, size: b1.length, sha256: sha256(b1), remoteId: u1.remoteId, remoteMeta: JSON.stringify(u1.remoteMeta) },
      ],
    });
    expect(commitCount).toBe(1);
    expect(finalized.length).toBe(2);

    const { stream } = await driver.openDownloadStream({
      file: { id: 'f-hf-1', size: b0.length + b1.length, mime: 'text/plain', storageKey: 'hf:alice/store:f-hf-1' },
      chunks: finalized,
      range: { start: 6, end: 13 },
    });
    expect((await readStreamAll(stream)).toString()).toBe('HF World');

    await driver.deleteObject({ storageKey: 'hf:alice/store:f-hf-1', chunks: finalized });
    expect(repoFiles.size).toBe(0);
  });
});

describe('ModelScopeDriver against local mock server', () => {
  let server: http.Server;
  let baseUrl = '';
  const lfsBlobs = new Map<string, Buffer>();
  const repoFiles = new Map<string, Buffer>();

  beforeAll(async () => {
    server = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (
        req.headers.authorization !== 'Bearer ms_test_token' ||
        !String(req.headers.cookie || '').includes('m_session_id=ms_test_token')
      ) {
        res.writeHead(401);
        res.end();
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/v1/datasets/bob/store') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ Code: 200, Data: { Name: 'store', Visibility: 1 } }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/repos/datasets/bob/store/info/lfs/objects/batch') {
        const body = JSON.parse((await readReqBody(req)).toString()) as { objects: Array<{ oid: string; size: number }> };
        res.writeHead(200, { 'Content-Type': 'application/vnd.git-lfs+json' });
        res.end(
          JSON.stringify({
            objects: body.objects.map((o) => ({
              oid: o.oid,
              size: o.size,
              actions: { upload: { href: `${baseUrl}/ms-put/${o.oid}` } },
            })),
          })
        );
        return;
      }
      if (req.method === 'PUT' && url.pathname.startsWith('/ms-put/')) {
        lfsBlobs.set(url.pathname.slice(8), await readReqBody(req));
        res.writeHead(200);
        res.end();
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/repos/datasets/bob/store/commit/master') {
        const body = JSON.parse((await readReqBody(req)).toString()) as {
          actions: Array<{ path: string; sha256?: string; content?: string }>;
        };
        for (const a of body.actions) {
          if (a.sha256 && lfsBlobs.has(a.sha256)) {
            repoFiles.set(a.path, lfsBlobs.get(a.sha256)!);
          } else if (a.content) {
            repoFiles.set(a.path, Buffer.from(a.content, 'base64'));
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ Code: 200 }));
        return;
      }
      if (url.pathname === '/api/v1/datasets/bob/store/repo') {
        const fp = url.searchParams.get('FilePath') || '';
        if (req.method === 'DELETE') {
          repoFiles.delete(fp);
          res.writeHead(200);
          res.end(JSON.stringify({ Code: 200 }));
          return;
        }
        if (req.method === 'GET') {
          const data = repoFiles.get(fp);
          if (!data) {
            res.writeHead(404);
            res.end();
            return;
          }
          // Emulate ModelScope's real quirky behavior: HTTP 200 (not 206!) with exact requested Range slice!
          const r = req.headers.range;
          if (r && /^bytes=\d+-\d+$/.test(r)) {
            const [s, e] = r.slice(6).split('-').map(Number);
            const slice = data.subarray(s!, e! + 1);
            res.writeHead(200, { 'Content-Length': String(slice.length), 'Accept-Ranges': 'bytes' });
            res.end(slice);
            return;
          }
          res.writeHead(200, { 'Content-Length': String(data.length) });
          res.end(data);
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('uploads via LFS + commit, normalizes ModelScope HTTP 200 Range download, and deletes', async () => {
    const driver = new ModelScopeDriver({
      env: dummyEnv,
      instance: makeBaseInstance('ms-1', 'modelscope'),
      config: { repo: 'bob/store', apiBaseUrl: baseUrl },
      secrets: { token: 'ms_test_token' },
      fetch,
    });
    expect((await driver.healthCheck()).ok).toBe(true);

    const payload = Buffer.from('ModelScope-China-Fast-Payload-0123456789');
    const up = await driver.uploadChunk({
      fileId: 'f-ms-1',
      storageKey: 'ms:bob/store:f-ms-1',
      chunkIndex: 0,
      body: payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength),
      size: payload.length,
      sha256: sha256(payload),
    });
    const finalized = await driver.finalizeChunks({
      fileId: 'f-ms-1',
      storageKey: 'ms:bob/store:f-ms-1',
      chunks: [{ chunkIndex: 0, size: payload.length, sha256: sha256(payload), remoteId: up.remoteId }],
    });

    const { stream } = await driver.openDownloadStream({
      file: { id: 'f-ms-1', size: payload.length, mime: 'application/octet-stream', storageKey: 'ms:bob/store:f-ms-1' },
      chunks: finalized,
      range: { start: 11, end: 20 },
    });
    expect((await readStreamAll(stream)).toString()).toBe('China-Fast');

    await driver.deleteObject({ storageKey: 'ms:bob/store:f-ms-1', chunks: finalized });
    expect(repoFiles.size).toBe(0);
  });
});

describe('FeishuDriveDriver against local mock server', () => {
  let server: http.Server;
  let baseUrl = '';
  let simulateQuotaFull = false;
  let simulate429 = false;
  const uploads = new Map<string, { parts: Map<number, Buffer>; blockNum: number }>();
  const driveFiles = new Map<string, Buffer>();
  let nextToken = 1;

  beforeAll(async () => {
    server = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (req.method === 'POST' && url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
        const body = JSON.parse((await readReqBody(req)).toString()) as { app_id: string; app_secret: string };
        if (body.app_id === 'cli_test' && body.app_secret === 'sec_test') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 0, tenant_access_token: 't-feishu-token', expire: 7200 }));
          return;
        }
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 99991663, msg: 'invalid app' }));
        return;
      }

      if (req.headers.authorization !== 'Bearer t-feishu-token') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 99991663, msg: 'unauthorized' }));
        return;
      }

      if (simulate429) {
        simulate429 = false;
        res.writeHead(429, { 'x-ogw-ratelimit-reset': '4', 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 99991400, msg: 'rate limited' }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/open-apis/drive/v1/files') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: { files: [] } }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/open-apis/drive/v1/files/create_folder') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: { token: 'fld_month_01' } }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/open-apis/drive/v1/files/upload_prepare') {
        if (simulateQuotaFull) {
          simulateQuotaFull = false;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 1061101, msg: 'tenant storage full' }));
          return;
        }
        const body = JSON.parse((await readReqBody(req)).toString()) as { size: number };
        const blockSize = 4 * 1024 * 1024;
        const blockNum = Math.max(1, Math.ceil(body.size / blockSize));
        const uploadId = `up_${nextToken++}`;
        uploads.set(uploadId, { parts: new Map(), blockNum });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: { upload_id: uploadId, block_size: blockSize, block_num: blockNum } }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/open-apis/drive/v1/files/upload_part') {
        const raw = await readReqBody(req);
        const ct = req.headers['content-type'] || '';
        const bMatch = ct.match(/boundary=([^;\s]+)/);
        const boundary = bMatch ? bMatch[1]! : '';
        const text = raw.toString('latin1');
        const idM = text.match(/name="upload_id"\r\n\r\n([^\r\n]+)/);
        const seqM = text.match(/name="seq"\r\n\r\n(\d+)/);
        const fileHeaderIdx = raw.indexOf(Buffer.from('name="file"'));
        const dataStart = raw.indexOf(Buffer.from('\r\n\r\n'), fileHeaderIdx) + 4;
        const dataEnd = raw.indexOf(Buffer.from(`\r\n--${boundary}--`), dataStart);
        const partData = raw.subarray(dataStart, dataEnd);
        const up = uploads.get(idM![1]!);
        up?.parts.set(Number(seqM![1]!), Buffer.from(partData));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, msg: 'success' }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/open-apis/drive/v1/files/upload_finish') {
        const body = JSON.parse((await readReqBody(req)).toString()) as { upload_id: string; block_num: number };
        const up = uploads.get(body.upload_id);
        const mergedParts: Buffer[] = [];
        for (let i = 0; i < body.block_num; i++) {
          mergedParts.push(up!.parts.get(i)!);
        }
        const fileToken = `boxcn_${nextToken++}`;
        driveFiles.set(fileToken, Buffer.concat(mergedParts));
        uploads.delete(body.upload_id);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: { file_token: fileToken } }));
        return;
      }
      const dlMatch = url.pathname.match(/^\/open-apis\/drive\/v1\/files\/([^/]+)\/download$/);
      if (req.method === 'GET' && dlMatch) {
        const data = driveFiles.get(dlMatch[1]!);
        if (!data) {
          res.writeHead(404);
          res.end();
          return;
        }
        const r = req.headers.range;
        if (r && /^bytes=\d+-\d+$/.test(r)) {
          const [s, e] = r.slice(6).split('-').map(Number);
          const slice = data.subarray(s!, e! + 1);
          res.writeHead(206, {
            'Content-Length': String(slice.length),
            'Content-Range': `bytes ${s}-${e}/${data.length}`,
          });
          res.end(slice);
          return;
        }
        res.writeHead(200, { 'Content-Length': String(data.length) });
        res.end(data);
        return;
      }
      const delMatch = url.pathname.match(/^\/open-apis\/drive\/v1\/files\/([^/]+)$/);
      if (req.method === 'DELETE' && delMatch) {
        driveFiles.delete(delMatch[1]!);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0 }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('uploads via 4 MiB prepare/part/finish, downloads with Range, handles 429 & quota full, and deletes', async () => {
    const driver = new FeishuDriveDriver({
      env: dummyEnv,
      instance: makeBaseInstance('fs-1', 'feishu_drive'),
      config: { folderToken: 'fld_root', apiBaseUrl: baseUrl },
      secrets: { appId: 'cli_test', appSecret: 'sec_test' },
      fetch,
    });
    expect((await driver.healthCheck()).ok).toBe(true);

    // 5 MiB payload -> forces 2 x 4 MiB Feishu upload_part calls!
    const payload = crypto.randomBytes(5 * 1024 * 1024);
    const up = await driver.uploadChunk({
      fileId: 'f-fs-1',
      storageKey: 'feishu:fld_root:f-fs-1',
      chunkIndex: 0,
      body: payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength),
      size: payload.length,
    });
    expect(up.remoteId.startsWith('boxcn_')).toBe(true);

    // Range download across the 4 MiB boundary
    const { stream } = await driver.openDownloadStream({
      file: { id: 'f-fs-1', size: payload.length, mime: 'application/octet-stream', storageKey: 'feishu:fld_root:f-fs-1' },
      chunks: [{ chunkIndex: 0, size: payload.length, remoteId: up.remoteId }],
      range: { start: 4 * 1024 * 1024 - 16, end: 4 * 1024 * 1024 + 15 },
    });
    const downloaded = await readStreamAll(stream);
    expect(downloaded.equals(payload.subarray(4 * 1024 * 1024 - 16, 4 * 1024 * 1024 + 16))).toBe(true);

    // 429 rate-limit
    simulate429 = true;
    await expect(
      driver.uploadChunk({
        fileId: 'f-fs-2',
        storageKey: 'feishu:fld_root:f-fs-2',
        chunkIndex: 0,
        body: new Uint8Array([1, 2, 3]).buffer,
        size: 3,
      })
    ).rejects.toThrow(RateLimitedError);

    // Quota full error code 1061101
    simulateQuotaFull = true;
    await expect(
      driver.uploadChunk({
        fileId: 'f-fs-3',
        storageKey: 'feishu:fld_root:f-fs-3',
        chunkIndex: 0,
        body: new Uint8Array([1, 2, 3]).buffer,
        size: 3,
      })
    ).rejects.toThrow(DriverQuotaError);

    // Delete
    await driver.deleteObject({ storageKey: 'feishu:fld_root:f-fs-1', chunks: [{ remoteId: up.remoteId }] });
    expect(driveFiles.size).toBe(0);
  });
});

describe('Review-3 security & driver fixes', () => {
  it('AES-256-GCM binds AAD to (instanceId, field), supports HKDF key versioning & rotation, and decrypts legacy v1', async () => {
    const keysV1 = { SESSION_SECRET: 'session-secret-001', STORAGE_ENC_KEY: 'enc-key-alpha' };
    const ct = await encryptStorageSecret(keysV1, 'super-secret-token', {
      instanceId: 'inst-a',
      field: 'token',
    });
    expect(ct.startsWith('v2e:')).toBe(true);

    // Correct AAD decrypts
    const pt = await decryptStorageSecret(keysV1, ct, { instanceId: 'inst-a', field: 'token' });
    expect(pt).toBe('super-secret-token');

    // Wrong instanceId or field fails GCM AAD check!
    await expect(
      decryptStorageSecret(keysV1, ct, { instanceId: 'inst-b', field: 'token' })
    ).rejects.toThrow();
    await expect(
      decryptStorageSecret(keysV1, ct, { instanceId: 'inst-a', field: 'appSecret' })
    ).rejects.toThrow();

    // Key rotation via STORAGE_ENC_KEY_PREV decrypts old v2e ciphertext and re-encrypts with new key
    const rotated = {
      SESSION_SECRET: 'session-secret-001',
      STORAGE_ENC_KEY: 'enc-key-beta',
      STORAGE_ENC_KEY_PREV: 'enc-key-alpha',
    };
    const ptRot = await decryptStorageSecret(rotated, ct, { instanceId: 'inst-a', field: 'token' });
    expect(ptRot).toBe('super-secret-token');

    // Fallback to SESSION_SECRET (v2s:) when STORAGE_ENC_KEY is unset
    const ctFallback = await encryptStorageSecret({ SESSION_SECRET: 'session-secret-001' }, 'fallback-val', {
      instanceId: 'inst-c',
      field: 'token',
    });
    expect(ctFallback.startsWith('v2s:')).toBe(true);
    expect(
      await decryptStorageSecret({ SESSION_SECRET: 'session-secret-001' }, ctFallback, {
        instanceId: 'inst-c',
        field: 'token',
      })
    ).toBe('fallback-val');
  });

  it('ModelScope never sends Authorization or Cookie to cross-origin presigned LFS PUT URLs', async () => {
    let seenAuthHeader: string | null = null;
    let seenCookieHeader: string | null = null;
    const ossServer = http.createServer((req, res) => {
      seenAuthHeader = (req.headers['authorization'] as string) || null;
      seenCookieHeader = (req.headers['cookie'] as string) || null;
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(200);
        res.end('ok');
      });
    });
    await new Promise<void>((r) => ossServer.listen(0, '127.0.0.1', r));
    const ossPort = (ossServer.address() as { port: number }).port;

    const apiServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.url?.includes('/info/lfs/objects/batch')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              transfer: 'basic',
              objects: [
                {
                  oid: 'abc',
                  size: 11,
                  actions: {
                    upload: {
                      href: `http://127.0.0.1:${ossPort}/oss-presigned/put-object?Signature=xyz`,
                      header: { 'x-oss-meta': 'test' },
                    },
                  },
                },
              ],
            })
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ Code: 200 }));
      });
    });
    await new Promise<void>((r) => apiServer.listen(0, '127.0.0.1', r));
    const apiPort = (apiServer.address() as { port: number }).port;

    try {
      const drv = new ModelScopeDriver({
        env: { SESSION_SECRET: 's', MODELSCOPE_API_BASE: `http://127.0.0.1:${apiPort}` } as never,
        instance: {
          id: 'ms-sec',
          type: 'modelscope',
          name: 'MS Sec',
          enabled: 1,
          read_only: 0,
          priority: 50,
          config_json: JSON.stringify({ repo: 'u/ds', apiBase: `http://127.0.0.1:${apiPort}` }),
          secret_refs_json: '{}',
          capacity_bytes: null,
          hard_limit_bytes: null,
          max_file_bytes: null,
          used_bytes_cached: 0,
          object_count_cached: 0,
          health_status: 'unknown',
          health_message: null,
          health_checked_at: null,
          created_at: 0,
          updated_at: 0,
        },
        config: { repo: 'u/ds', apiBase: `http://127.0.0.1:${apiPort}` },
        secrets: { token: 'ms-secret-token', sessionCookie: 'ms-cookie-val' },
        fetch,
      });

      const payload = new TextEncoder().encode('hello world');
      await drv.uploadChunk({
        fileId: 'f1',
        storageKey: 'files/f1',
        chunkIndex: 0,
        size: payload.byteLength,
        body: payload.buffer,
      });

      expect(seenAuthHeader).toBeNull();
      expect(seenCookieHeader).toBeNull();
    } finally {
      ossServer.close();
      apiServer.close();
    }
  });

  it('GitHub paginates releases and regex-escapes tagPrefix; HuggingFace sends hash_algo sha256', async () => {
    const pagesSeen: number[] = [];
    let hfBatchBody: Record<string, unknown> | null = null;

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.url?.includes('/releases?')) {
          const u = new URL(req.url, 'http://127.0.0.1');
          const page = Number(u.searchParams.get('page') || '1');
          pagesSeen.push(page);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (page === 1) {
            // Full page of 100 unrelated releases
            res.end(
              JSON.stringify(
                Array.from({ length: 100 }, (_, i) => ({
                  id: 1000 + i,
                  tag_name: `other-${i}`,
                  assets: [],
                }))
              )
            );
          } else {
            // Page 2 has our regex-special tagPrefix release!
            res.end(
              JSON.stringify([
                { id: 2001, tag_name: 'od.store[1]-0001', assets: [] },
              ])
            );
          }
          return;
        }
        if (req.url?.includes('/releases/2001/assets')) {
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: 999, name: 'c0', size: 4 }));
          return;
        }
        if (req.url?.includes('/info/lfs/objects/batch')) {
          hfBatchBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ transfer: 'basic', objects: [{ oid: 'x', size: 4 }] }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;

    try {
      const gh = new GitHubReleaseDriver({
        env: { SESSION_SECRET: 's', GITHUB_API_BASE: `http://127.0.0.1:${port}`, GITHUB_UPLOADS_BASE: `http://127.0.0.1:${port}` } as never,
        instance: {
          id: 'gh-pag',
          type: 'github',
          name: 'GH Pag',
          enabled: 1,
          read_only: 0,
          priority: 50,
          config_json: '{}',
          secret_refs_json: '{}',
          capacity_bytes: null,
          hard_limit_bytes: null,
          max_file_bytes: null,
          used_bytes_cached: 0,
          object_count_cached: 0,
          health_status: 'unknown',
          health_message: null,
          health_checked_at: null,
          created_at: 0,
          updated_at: 0,
        },
        config: {
          owner: 'o',
          repo: 'r',
          tagPrefix: 'od.store[1]',
          apiBase: `http://127.0.0.1:${port}`,
          uploadBase: `http://127.0.0.1:${port}`,
        },
        secrets: { token: 'gh-tok' },
        fetch,
      });
      const r = await gh.uploadChunk({
        fileId: 'f',
        storageKey: 'files/f',
        chunkIndex: 0,
        size: 4,
        body: new Uint8Array([1, 2, 3, 4]).buffer,
      });
      expect(pagesSeen).toEqual([1, 2]);
      expect(r.remoteId).toBe('999');

      const hf = new HuggingFaceDriver({
        env: { SESSION_SECRET: 's', HF_API_BASE: `http://127.0.0.1:${port}` } as never,
        instance: {
          id: 'hf-algo',
          type: 'huggingface',
          name: 'HF Algo',
          enabled: 1,
          read_only: 0,
          priority: 50,
          config_json: '{}',
          secret_refs_json: '{}',
          capacity_bytes: null,
          hard_limit_bytes: null,
          max_file_bytes: null,
          used_bytes_cached: 0,
          object_count_cached: 0,
          health_status: 'unknown',
          health_message: null,
          health_checked_at: null,
          created_at: 0,
          updated_at: 0,
        },
        config: { repo: 'o/ds', apiBase: `http://127.0.0.1:${port}` },
        secrets: { token: 'hf-tok' },
        fetch,
      });
      await hf.uploadChunk({
        fileId: 'f',
        storageKey: 'files/f',
        chunkIndex: 0,
        size: 4,
        body: new Uint8Array([1, 2, 3, 4]).buffer,
      });
      expect((hfBatchBody as Record<string, unknown> | null)?.hash_algo).toBe('sha256');
    } finally {
      server.close();
    }
  });
});
