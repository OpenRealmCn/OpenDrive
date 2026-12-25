import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifyCdnAuthUrl } from '../../worker/src/cdn/signing';
import { createSelfHostRuntime } from '../src/server';

function sha256(buf: Buffer | Uint8Array): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

interface MockApiCall {
  provider: 'edgeone' | 'esa';
  action: string;
  authorization: string;
  query: Record<string, string>;
  body: unknown;
}

describe('ESA & EdgeOne CDN Adapters (selfhost E2E with CDN simulator)', () => {
  let runtime: Awaited<ReturnType<typeof createSelfHostRuntime>>;
  let cookie = '';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opendrive-cdn-e2e-'));

  // Mock OpenAPI server for EdgeOne & ESA
  let apiServer: http.Server;
  let apiPort = 0;
  const apiCalls: MockApiCall[] = [];

  // Simulated CDN reverse proxy (EdgeOne + ESA)
  let cdnServer: http.Server;
  let cdnPort = 0;
  const cdnCache = new Map<string, { status: number; headers: Record<string, string>; body: Buffer }>();
  let originFetchCount = 0;

  const EO_AUTH_KEY = 'EdgeOnePrimarySecretKey2026';
  const EO_ORIGIN_SECRET = 'eo-origin-shared-secret-999';
  const ESA_AUTH_KEY = 'EsaPrimarySecretKey2026';
  const ESA_ORIGIN_SECRET = 'esa-origin-shared-secret-888';

  async function call(p: string, init: RequestInit = {}, auth = true) {
    const res = await runtime.fetch(
      new Request('http://127.0.0.1:8787' + p, {
        ...init,
        headers: {
          ...(auth ? { Cookie: cookie } : {}),
          ...(typeof init.body === 'string' ? { 'Content-Type': 'application/json' } : {}),
          ...((init.headers as Record<string, string>) ?? {}),
        },
      })
    );
    const text = await res.text();
    let body: any = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: res.status, headers: res.headers, body };
  }

  beforeAll(async () => {
    // 1. Start mock OpenAPI server
    apiServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        const authHeader = String(req.headers.authorization || '');
        if (req.headers['x-tc-action']) {
          const action = String(req.headers['x-tc-action']);
          apiCalls.push({
            provider: 'edgeone',
            action,
            authorization: authHeader,
            query: {},
            body: rawBody ? JSON.parse(rawBody) : null,
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              Response: { JobId: 'eo-job-' + apiCalls.length, RequestId: 'eo-req-1', FailedList: [] },
            })
          );
          return;
        }
        if (req.headers['x-acs-action']) {
          const action = String(req.headers['x-acs-action']);
          const q: Record<string, string> = {};
          u.searchParams.forEach((v, k) => {
            q[k] = v;
          });
          apiCalls.push({
            provider: 'esa',
            action,
            authorization: authHeader,
            query: q,
            body: null,
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ TaskId: 'esa-task-' + apiCalls.length, RequestId: 'esa-req-1' }));
          return;
        }
        res.writeHead(400);
        res.end('unknown');
      });
    });
    await new Promise<void>((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
    apiPort = (apiServer.address() as { port: number }).port;

    // 2. Start OpenDrive selfhost runtime with mock OpenAPI base URLs
    runtime = await createSelfHostRuntime({
      dataDir: tmpDir,
      staticDir: null,
      processEnv: {
        LOCAL_STORAGE: 'true',
        STORAGE_ENC_KEY: 'test-storage-enc-key-cdn-e2e',
        EDGEONE_API_BASE: `http://127.0.0.1:${apiPort}`,
        ESA_API_BASE: `http://127.0.0.1:${apiPort}`,
      },
    });

    const password = fs.readFileSync(runtime.generatedPasswordFile!, 'utf8').trim();
    const login = await runtime.fetch(
      new Request('http://127.0.0.1:8787/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      })
    );
    expect(login.status).toBe(200);
    cookie = (login.headers.get('set-cookie') || '').split(';')[0]!;

    // 3. Start simulated CDN reverse proxy (routes /c/eo/* as EdgeOne Type A, /c/esa/* as ESA Type A)
    cdnServer = http.createServer(async (req, res) => {
      const fullUrl = `http://127.0.0.1:${cdnPort}${req.url || '/'}`;
      const isEsa = (req.url || '').includes('/c/esa/');
      const check = verifyCdnAuthUrl({
        endpointType: isEsa ? 'esa' : 'edgeone',
        url: fullUrl,
        authType: 'A',
        keys: [isEsa ? ESA_AUTH_KEY : EO_AUTH_KEY],
        ttlSec: 1800,
        authParam: isEsa ? 'auth_key' : 'sign',
      });
      if (!check.ok) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('CDN Auth Failed: ' + check.reason);
        return;
      }

      // Cache key strips auth query params — uses only originPath + Range header!
      const rangeHdr = req.headers.range ? String(req.headers.range) : '';
      const cacheKey = `${req.method || 'GET'}|${check.originPath}|${rangeHdr}`;
      const cached = cdnCache.get(cacheKey);
      if (cached) {
        res.writeHead(cached.status, { ...cached.headers, 'X-Sim-Cache': 'HIT' });
        res.end(cached.body);
        return;
      }

      // Back-to-origin with configured origin-auth header
      originFetchCount += 1;
      const originHeaders: Record<string, string> = {
        'X-OpenDrive-Origin-Auth': isEsa ? ESA_ORIGIN_SECRET : EO_ORIGIN_SECRET,
      };
      if (rangeHdr) originHeaders.Range = rangeHdr;

      const origResp = await runtime.fetch(
        new Request('http://127.0.0.1:8787' + check.originPath, {
          method: req.method || 'GET',
          headers: originHeaders,
        })
      );
      const buf = Buffer.from(await origResp.arrayBuffer());
      const outHeaders: Record<string, string> = {};
      origResp.headers.forEach((v, k) => {
        outHeaders[k] = v;
      });
      if (
        (origResp.status === 200 || origResp.status === 206) &&
        (outHeaders['cache-control'] || '').includes('public')
      ) {
        cdnCache.set(cacheKey, { status: origResp.status, headers: outHeaders, body: buf });
      }
      res.writeHead(origResp.status, { ...outHeaders, 'X-Sim-Cache': 'MISS' });
      res.end(buf);
    });
    await new Promise<void>((resolve) => cdnServer.listen(0, '127.0.0.1', resolve));
    cdnPort = (cdnServer.address() as { port: number }).port;
  });

  afterAll(async () => {
    cdnServer?.close();
    apiServer?.close();
    runtime?.sqliteDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('configures ESA & EdgeOne nodes with encrypted secrets, enforces origin auth, caches downloads, supports Range, preheat & purge', async () => {
    const cdnBase = `http://127.0.0.1:${cdnPort}`;

    // 1. Save endpoints (direct + EdgeOne + ESA)
    const saveRes = await call('/api/admin/settings', {
      method: 'PUT',
      body: JSON.stringify({
        downloadEndpoints: [
          {
            id: 'dl-cf',
            name: '默认直连',
            type: 'direct',
            baseUrl: 'http://127.0.0.1:8787',
            enabled: true,
            priority: 100,
            monthlyQuotaBytes: null,
            isCdn: false,
          },
          {
            id: 'dl-edgeone',
            name: '腾讯云 EdgeOne 模拟',
            type: 'edgeone',
            baseUrl: cdnBase,
            enabled: true,
            priority: 10,
            monthlyQuotaBytes: 100 * 1024 ** 3,
            isCdn: true,
            cdnConfig: {
              cachePathPrefix: '/c/eo',
              authType: 'A',
              authParam: 'sign',
              authTtlSec: 1800,
              cacheTtlSec: 86400 * 30,
              originAuthHeader: 'X-OpenDrive-Origin-Auth',
              zoneId: 'zone-e2e-001',
              autoPreheat: true,
              autoPreheatMaxBytes: 50 * 1024 * 1024,
              autoPurgeOnDelete: true,
            },
            secrets: {
              authKey: EO_AUTH_KEY,
              originAuthSecret: EO_ORIGIN_SECRET,
              apiAccessKeyId: 'EO_SECRET_ID',
              apiAccessKeySecret: 'EO_SECRET_KEY',
            },
          },
          {
            id: 'dl-esa',
            name: '阿里云 ESA 模拟',
            type: 'esa',
            baseUrl: cdnBase,
            enabled: true,
            priority: 20,
            monthlyQuotaBytes: 100 * 1024 ** 3,
            isCdn: true,
            cdnConfig: {
              cachePathPrefix: '/c/esa',
              authType: 'A',
              authParam: 'auth_key',
              authTtlSec: 1800,
              cacheTtlSec: 86400 * 30,
              originAuthHeader: 'X-OpenDrive-Origin-Auth',
              zoneId: '99887766',
              autoPreheat: true,
              autoPreheatMaxBytes: 50 * 1024 * 1024,
              autoPurgeOnDelete: true,
            },
            secrets: {
              authKey: ESA_AUTH_KEY,
              originAuthSecret: ESA_ORIGIN_SECRET,
              apiAccessKeyId: 'ESA_AK_ID',
              apiAccessKeySecret: 'ESA_AK_SECRET',
            },
          },
        ],
      }),
    });
    expect(saveRes.status).toBe(200);
    const serializedAdmin = JSON.stringify(saveRes.body);
    // Secrets MUST NEVER appear in API responses
    expect(serializedAdmin).not.toContain(EO_AUTH_KEY);
    expect(serializedAdmin).not.toContain(EO_ORIGIN_SECRET);
    expect(serializedAdmin).not.toContain(ESA_AUTH_KEY);
    expect(serializedAdmin).not.toContain('EO_SECRET_KEY');
    expect(serializedAdmin).not.toContain('ESA_AK_SECRET');

    const eoEp = saveRes.body.data.endpoints.find((e: any) => e.id === 'dl-edgeone');
    expect(eoEp.secretStatus.authKey.configured).toBe(true);
    expect(eoEp.secretStatus.originAuthSecret.configured).toBe(true);

    // Public /api/config/endpoints strips cdnConfig and secretStatus
    const pubEp = await call('/api/config/endpoints', {}, false);
    expect(pubEp.status).toBe(200);
    const pubEo = pubEp.body.data.endpoints.find((e: any) => e.id === 'dl-edgeone');
    expect(pubEo.type).toBe('edgeone');
    expect(pubEo.secretStatus).toBeUndefined();
    expect(pubEo.cdnConfig).toBeUndefined();

    // 2. Upload a 32 KiB file with Chinese name -> should trigger auto-preheat on both EdgeOne & ESA
    const payload = crypto.randomBytes(32 * 1024);
    const payloadSha = sha256(payload);
    const initRes = await call('/api/uploads/init', {
      method: 'POST',
      body: JSON.stringify({
        folderId: null,
        name: '测试大文件.bin',
        size: payload.length,
        mime: 'application/octet-stream',
        sha256: payloadSha,
      }),
    });
    expect(initRes.status).toBe(201);
    const { sessionId, fileId } = initRes.body.data;

    const putRes = await runtime.fetch(
      new Request(`http://127.0.0.1:8787/api/uploads/${sessionId}/chunks/0`, {
        method: 'PUT',
        headers: { Cookie: cookie, 'Content-Type': 'application/octet-stream' },
        body: payload,
      })
    );
    expect(putRes.status).toBeLessThan(300);

    const compRes = await call(`/api/uploads/${sessionId}/complete`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    expect(compRes.status).toBe(200);

    // Wait briefly for async auto-preheat tasks
    await new Promise((r) => setTimeout(r, 150));
    expect(apiCalls.some((c) => c.provider === 'edgeone' && c.action === 'CreatePrefetchTask')).toBe(true);
    expect(apiCalls.some((c) => c.provider === 'esa' && c.action === 'PreloadCaches')).toBe(true);
    expect(apiCalls.find((c) => c.provider === 'edgeone')!.authorization).toMatch(/^TC3-HMAC-SHA256 /);
    expect(apiCalls.find((c) => c.provider === 'esa')!.authorization).toMatch(/^ACS3-HMAC-SHA256 /);

    // 3. Issue EdgeOne CDN download URL
    const dl1 = await call(`/api/files/${fileId}/download-url`, {
      method: 'POST',
      body: JSON.stringify({ endpointId: 'dl-edgeone' }),
    });
    expect(dl1.status).toBe(200);
    expect(dl1.body.data.mode).toBe('cdn');
    const eoUrl1: string = dl1.body.data.url;
    const eoPath = new URL(eoUrl1).pathname;
    expect(eoPath.startsWith('/c/eo/' + fileId + '/')).toBe(true);

    // 4. Bare-origin protection: direct request without origin header -> 403
    const bareOrigin = await runtime.fetch(new Request('http://127.0.0.1:8787' + eoPath));
    expect(bareOrigin.status).toBe(403);
    expect(bareOrigin.headers.get('cache-control')).toBe('no-store');

    const wrongOrigin = await runtime.fetch(
      new Request('http://127.0.0.1:8787' + eoPath, {
        headers: { 'X-OpenDrive-Origin-Auth': 'wrong-secret' },
      })
    );
    expect(wrongOrigin.status).toBe(403);

    // 5. CDN simulator request with tampered auth -> 403
    const badCdn = await fetch(eoUrl1.replace(/sign=[^&]+/, 'sign=1-abc-0-deadbeef'));
    expect(badCdn.status).toBe(403);

    // 6. 1st download through CDN simulator -> MISS (hits origin once), full SHA match + cacheable headers
    originFetchCount = 0;
    const resp1 = await fetch(eoUrl1);
    expect(resp1.status).toBe(200);
    expect(resp1.headers.get('x-sim-cache')).toBe('MISS');
    expect(resp1.headers.get('cache-control')).toContain('public');
    expect(resp1.headers.get('cache-control')).toContain('immutable');
    expect(resp1.headers.get('accept-ranges')).toBe('bytes');
    expect(resp1.headers.get('content-disposition')).toContain('attachment');
    expect(resp1.headers.get('x-content-type-options')).toBe('nosniff');
    const bytes1 = Buffer.from(await resp1.arrayBuffer());
    expect(sha256(bytes1)).toBe(payloadSha);
    expect(originFetchCount).toBe(1);

    // 7. 2nd download with a BRAND NEW signed URL (different random signature) -> CACHE HIT!
    const dl2 = await call(`/api/files/${fileId}/download-url`, {
      method: 'POST',
      body: JSON.stringify({ endpointId: 'dl-edgeone' }),
    });
    const eoUrl2: string = dl2.body.data.url;
    expect(eoUrl2).not.toBe(eoUrl1); // different signature
    const resp2 = await fetch(eoUrl2);
    expect(resp2.status).toBe(200);
    expect(resp2.headers.get('x-sim-cache')).toBe('HIT');
    expect(originFetchCount).toBe(1); // NEVER touched origin again!
    const bytes2 = Buffer.from(await resp2.arrayBuffer());
    expect(sha256(bytes2)).toBe(payloadSha);

    // 8. Range back-to-origin (分片回源) through CDN simulator -> 206 Partial Content
    const rangeResp = await fetch(eoUrl2, { headers: { Range: 'bytes=1024-4095' } });
    expect(rangeResp.status).toBe(206);
    expect(rangeResp.headers.get('content-range')).toBe(`bytes 1024-4095/${payload.length}`);
    const sliceBuf = Buffer.from(await rangeResp.arrayBuffer());
    expect(sliceBuf.equals(payload.subarray(1024, 4096))).toBe(true);

    // 9. Share download with ESA node + maxDownloads = 1 enforcement
    const shareCreate = await call('/api/shares', {
      method: 'POST',
      body: JSON.stringify({ fileId, maxDownloads: 1 }),
    });
    expect(shareCreate.status).toBe(201);
    const shareToken = shareCreate.body.data.token;

    const shareDl1 = await call(
      `/api/s/${shareToken}/download-url`,
      { method: 'POST', body: JSON.stringify({ endpointId: 'dl-esa' }) },
      false
    );
    expect(shareDl1.status).toBe(200);
    // Review-6 fix: share visitors never receive reusable CDN-authenticated URLs;
    // they fall back to the Worker-proxied path which re-validates the share.
    expect(shareDl1.body.data.mode).toBe('proxy');
    expect(String(shareDl1.body.data.url)).not.toContain(cdnBase);
    expect(String(shareDl1.body.data.url)).toContain('share=');
    const shareUrl = new URL(shareDl1.body.data.url);
    const esaResp = await runtime.fetch(
      new Request('http://127.0.0.1:8787' + shareUrl.pathname + shareUrl.search)
    );
    expect(esaResp.status).toBe(200);
    expect(sha256(Buffer.from(await esaResp.arrayBuffer()))).toBe(payloadSha);

    // 2nd share download rejected (maxDownloads reached at URL issuance)
    const shareDl2 = await call(
      `/api/s/${shareToken}/download-url`,
      { method: 'POST', body: JSON.stringify({ endpointId: 'dl-esa' }) },
      false
    );
    expect(shareDl2.status).toBe(410);

    // 10. Admin test-url, test-preheat & manual file preheat
    const testUrlRes = await call('/api/admin/endpoints/dl-esa/test-url', { method: 'POST', body: '{}' });
    expect(testUrlRes.status).toBe(200);
    expect(testUrlRes.body.data.originAuthConfigured).toBe(true);
    expect(testUrlRes.body.data.url).toContain('auth_key=');

    const testPreheatRes = await call('/api/admin/endpoints/dl-edgeone/test-preheat', {
      method: 'POST',
      body: '{}',
    });
    expect(testPreheatRes.status).toBe(200);
    expect(testPreheatRes.body.data.ok).toBe(true);

    const manualPreheat = await call(`/api/files/${fileId}/preheat`, {
      method: 'POST',
      body: '{}',
    });
    expect(manualPreheat.status).toBe(200);
    expect(manualPreheat.body.data.results.length).toBe(2);
    expect(manualPreheat.body.data.results.every((r: any) => r.ok)).toBe(true);

    // 11. Delete file -> triggers auto-purge on EdgeOne & ESA, and origin returns 404
    const delRes = await call(`/api/files/${fileId}`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 150));

    expect(apiCalls.some((c) => c.provider === 'edgeone' && c.action === 'CreatePurgeTask')).toBe(true);
    expect(apiCalls.some((c) => c.provider === 'esa' && c.action === 'PurgeCaches')).toBe(true);

    const afterDelOrigin = await runtime.fetch(
      new Request('http://127.0.0.1:8787' + eoPath, {
        headers: { 'X-OpenDrive-Origin-Auth': EO_ORIGIN_SECRET },
      })
    );
    expect(afterDelOrigin.status).toBe(404);

    // Audit log recorded preheat & purge events
    const auditRes = await call('/api/admin/audit-logs?limit=50');
    expect(auditRes.status).toBe(200);
    const actions = (auditRes.body.data.items || []).map((x: any) => x.action);
    expect(actions).toContain('cdn.preheat.auto');
    expect(actions).toContain('cdn.preheat.manual');
    expect(actions).toContain('cdn.preheat.test');
    expect(actions).toContain('cdn.purge.delete');
  });
});
