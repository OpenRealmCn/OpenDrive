import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSelfHostRuntime } from '../src/server';

/**
 * Review round 6 [medium]: once an ESA / EdgeOne adapter node is the preferred download
 * endpoint, share visitors must not receive reusable CDN-authenticated URLs. Every actual
 * share download must go through the Worker so the share is re-validated (revoked /
 * disabled / expired). Owner downloads keep using the CDN node.
 */
describe('Share downloads bypass CDN adapter nodes (review-6 medium)', () => {
  let runtime: Awaited<ReturnType<typeof createSelfHostRuntime>>;
  let cookie = '';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opendrive-zz-share-cdn-'));
  const CDN_BASE = 'https://zz-cdn-sim.example.invalid';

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
    return { status: res.status, headers: res.headers, body, text };
  }

  async function fetchUrl(url: string) {
    const u = new URL(url, 'http://127.0.0.1:8787');
    const res = await runtime.fetch(new Request('http://127.0.0.1:8787' + u.pathname + u.search));
    const buf = Buffer.from(await res.arrayBuffer());
    return { status: res.status, buf };
  }

  async function upload(name: string, payload: Buffer): Promise<string> {
    const initRes = await call('/api/uploads/init', {
      method: 'POST',
      body: JSON.stringify({
        folderId: null,
        name,
        size: payload.length,
        mime: 'application/octet-stream',
        sha256: crypto.createHash('sha256').update(payload).digest('hex'),
      }),
    });
    expect(initRes.status).toBe(201);
    const { sessionId, fileId } = initRes.body.data;
    const putRes = await runtime.fetch(
      new Request('http://127.0.0.1:8787/api/uploads/' + sessionId + '/chunks/0', {
        method: 'PUT',
        headers: { Cookie: cookie, 'Content-Type': 'application/octet-stream' },
        body: payload,
      })
    );
    expect(putRes.status).toBeLessThan(300);
    const compRes = await call('/api/uploads/' + sessionId + '/complete', { method: 'POST', body: '{}' });
    expect(compRes.status).toBe(200);
    return fileId;
  }

  async function createShare(fileId: string, maxDownloads: number | null): Promise<string> {
    const r = await call('/api/shares', {
      method: 'POST',
      body: JSON.stringify({ fileId, maxDownloads, expiresInSec: 3600 }),
    });
    expect(r.status).toBe(201);
    return r.body.data.token;
  }

  const payload = crypto.randomBytes(16 * 1024);
  let fileId = '';

  beforeAll(async () => {
    runtime = await createSelfHostRuntime({
      dataDir: tmpDir,
      staticDir: null,
      processEnv: { LOCAL_STORAGE: 'true', STORAGE_ENC_KEY: 'zz-test-storage-enc-key' },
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

    // Local-only settings: make an EdgeOne adapter node the top-priority endpoint.
    const save = await call('/api/admin/settings', {
      method: 'PUT',
      body: JSON.stringify({
        downloadEndpoints: [
          {
            id: 'zz-edgeone',
            name: 'zz EdgeOne sim',
            type: 'edgeone',
            baseUrl: CDN_BASE,
            enabled: true,
            priority: 1,
            monthlyQuotaBytes: null,
            isCdn: true,
            cdnConfig: {
              cachePathPrefix: '/c/eo',
              authType: 'A',
              authParam: 'sign',
              authTtlSec: 1800,
              originAuthHeader: 'X-OpenDrive-Origin-Auth',
            },
            secrets: { authKey: 'zzEdgeOneKey', originAuthSecret: 'zz-origin-secret' },
          },
          {
            id: 'zz-esa',
            name: 'zz ESA sim',
            type: 'esa',
            baseUrl: CDN_BASE,
            enabled: true,
            priority: 2,
            monthlyQuotaBytes: null,
            isCdn: true,
            cdnConfig: {
              cachePathPrefix: '/c/esa',
              authType: 'A',
              authParam: 'auth_key',
              authTtlSec: 1800,
              originAuthHeader: 'X-OpenDrive-Origin-Auth',
            },
            secrets: { authKey: 'zzEsaKey', originAuthSecret: 'zz-origin-secret-esa' },
          },
          {
            id: 'zz-direct',
            name: 'zz direct',
            type: 'direct',
            baseUrl: 'http://127.0.0.1:8787',
            enabled: true,
            priority: 50,
            monthlyQuotaBytes: null,
            isCdn: false,
          },
        ],
      }),
    });
    expect(save.status).toBe(200);
    fileId = await upload('zz-share-cdn.bin', payload);
  });

  afterAll(async () => {
    runtime?.sqliteDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('owner download still uses the CDN adapter node', async () => {
    const r = await call('/api/files/' + fileId + '/download-url', { method: 'POST', body: '{}' });
    expect(r.status).toBe(200);
    expect(r.body.data.mode).toBe('cdn');
    expect(r.body.data.url.startsWith(CDN_BASE + '/c/eo/')).toBe(true);

    const plan = await call('/api/files/' + fileId + '/download-plan', { method: 'POST', body: '{}' });
    expect(plan.status).toBe(200);
    expect(plan.body.data.segments.every((s: any) => String(s.url).startsWith(CDN_BASE))).toBe(true);
  });

  it('max_downloads=1: share visitor gets a Worker URL, repeat download-url is rejected', async () => {
    const token = await createShare(fileId, 1);
    const first = await call('/api/s/' + token + '/download-url', { method: 'POST', body: '{}' }, false);
    expect(first.status).toBe(200);
    expect(first.body.data.mode).not.toBe('cdn');
    const url: string = first.body.data.url;
    expect(url).not.toContain(CDN_BASE);
    expect(url).not.toContain('/c/');
    expect(new URL(url).pathname).toBe('/d/' + fileId);
    expect(new URL(url).searchParams.get('share')).toBe(token);

    const dl = await fetchUrl(url);
    expect(dl.status).toBe(200);
    expect(dl.buf.equals(payload)).toBe(true);

    // Re-using the same issued link is still served by the Worker (counted at issuance),
    // but asking for a new link is refused once the limit is reached.
    const second = await call('/api/s/' + token + '/download-url', { method: 'POST', body: '{}' }, false);
    expect(second.status).toBe(410);

    // Even if the visitor asks explicitly for the CDN node, no CDN URL is issued.
    const token2 = await createShare(fileId, 1);
    const forced = await call(
      '/api/s/' + token2 + '/download-url',
      { method: 'POST', body: JSON.stringify({ endpointId: 'zz-esa' }) },
      false
    );
    expect(forced.status).toBe(200);
    expect(forced.body.data.mode).not.toBe('cdn');
    expect(forced.body.data.url).not.toContain(CDN_BASE);
  });

  it('revoked share: previously issued share download link stops working', async () => {
    const token = await createShare(fileId, null);
    const issued = await call('/api/s/' + token + '/download-url', { method: 'POST', body: '{}' }, false);
    expect(issued.status).toBe(200);
    expect(issued.body.data.mode).not.toBe('cdn');
    const url: string = issued.body.data.url;
    expect((await fetchUrl(url)).status).toBe(200);

    const rev = await call('/api/shares/' + token, { method: 'DELETE' });
    expect(rev.status).toBe(200);

    const after = await fetchUrl(url);
    expect([403, 404, 410]).toContain(after.status);
    const reissue = await call('/api/s/' + token + '/download-url', { method: 'POST', body: '{}' }, false);
    expect(reissue.status).toBe(404);
  });

  it('disabled share: previously issued share download link stops working', async () => {
    const token = await createShare(fileId, null);
    const issued = await call('/api/s/' + token + '/download-url', { method: 'POST', body: '{}' }, false);
    expect(issued.status).toBe(200);
    const url: string = issued.body.data.url;
    const off = await call('/api/shares/' + token, { method: 'PATCH', body: JSON.stringify({ enabled: false }) });
    expect(off.status).toBe(200);
    expect((await fetchUrl(url)).status).toBe(403);
  });

  it('share download-plan does not hand out CDN URLs', async () => {
    const token = await createShare(fileId, null);
    const plan = await call('/api/s/' + token + '/download-plan', { method: 'POST', body: '{}' }, false);
    expect(plan.status).toBe(200);
    for (const s of plan.body.data.segments) {
      expect(String(s.url)).not.toContain(CDN_BASE);
      expect(String(s.url)).toContain('/d/chunk/');
    }
  });

  it('inline preview for shares keeps existing behaviour', async () => {
    const token = await createShare(fileId, null);
    const r = await call(
      '/api/s/' + token + '/download-url',
      { method: 'POST', body: JSON.stringify({ inline: true }) },
      false
    );
    expect(r.status).toBe(200);
    expect(r.body.data.mode).not.toBe('cdn');
    expect(new URL(r.body.data.url).searchParams.get('disp')).toBe('inline');
  });
});
