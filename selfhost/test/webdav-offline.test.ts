import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createSelfHostRuntime } from '../src/server';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opendrive-wd-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function loginAdmin(runtime: Awaited<ReturnType<typeof createSelfHostRuntime>>, password: string): Promise<string> {
  const res = await runtime.fetch(
    new Request('http://localhost:8787/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    })
  );
  expect(res.status).toBe(200);
  const setCookie = res.headers.get('set-cookie') || '';
  return setCookie.split(';')[0]!;
}

describe('Selfhost migrations, WebDAV & Offline API', () => {
  it('applies all migrations idempotently and supports full WebDAV lifecycle + SSRF guard', async () => {
    const dataDir = makeTempDir();
    const runtime = await createSelfHostRuntime({
      dataDir,
      staticDir: null,
      processEnv: {
        ADMIN_PASSWORD: 'test-admin-password-123',
        LOCAL_STORAGE: 'true',
      },
    });

    try {
      // Check _migrations tracking table
      const migs = await runtime.env.DB.prepare('SELECT name FROM _migrations ORDER BY name ASC').all<{ name: string }>();
      expect(migs.results?.map((r) => r.name)).toContain('0001_init.sql');
      expect(migs.results?.map((r) => r.name)).toContain('0003_webdav_offline.sql');

      // Re-applying migrations is a no-op
      const migDir = path.resolve(process.cwd(), '../worker/migrations');
      expect(runtime.sqliteDb.applyMigrationsDir(migDir)).toEqual([]);

      const cookie = await loginAdmin(runtime, 'test-admin-password-123');

      // Enable WebDAV & generate app password
      const upd = await runtime.fetch(
        new Request('http://localhost:8787/api/admin/webdav', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ enabled: true, readOnly: false, username: 'tester' }),
        })
      );
      expect(upd.status).toBe(200);

      const pwdRes = await runtime.fetch(
        new Request('http://localhost:8787/api/admin/webdav/reset-password', {
          method: 'POST',
          headers: { Cookie: cookie },
        })
      );
      const pwdJson = (await pwdRes.json()) as { ok: boolean; data: { password: string } };
      expect(pwdJson.ok).toBe(true);
      const auth = 'Basic ' + Buffer.from(`tester:${pwdJson.data.password}`).toString('base64');

      // OPTIONS
      const opt = await runtime.fetch(
        new Request('http://localhost:8787/dav/', { method: 'OPTIONS', headers: { Authorization: auth } })
      );
      expect(opt.status).toBe(200);
      expect(opt.headers.get('DAV')).toContain('1');
      expect(opt.headers.get('DAV')).toContain('2');

      // MKCOL with Chinese name
      const mkcol = await runtime.fetch(
        new Request('http://localhost:8787/dav/%E6%B5%8B%E8%AF%95%E7%9B%AE%E5%BD%95/', {
          method: 'MKCOL',
          headers: { Authorization: auth },
        })
      );
      expect(mkcol.status).toBe(201);

      // PUT file
      const payload = 'Hello OpenDrive WebDAV 中文内容 1234567890';
      const put = await runtime.fetch(
        new Request('http://localhost:8787/dav/%E6%B5%8B%E8%AF%95%E7%9B%AE%E5%BD%95/hello.txt', {
          method: 'PUT',
          headers: { Authorization: auth, 'Content-Type': 'text/plain' },
          body: payload,
        })
      );
      expect(put.status).toBe(201);

      // PROPFIND Depth 1
      const pf = await runtime.fetch(
        new Request('http://localhost:8787/dav/%E6%B5%8B%E8%AF%95%E7%9B%AE%E5%BD%95/', {
          method: 'PROPFIND',
          headers: { Authorization: auth, Depth: '1' },
        })
      );
      expect(pf.status).toBe(207);
      const pfXml = await pf.text();
      expect(pfXml).toContain('hello.txt');

      // GET with Range
      const getRange = await runtime.fetch(
        new Request('http://localhost:8787/dav/%E6%B5%8B%E8%AF%95%E7%9B%AE%E5%BD%95/hello.txt', {
          method: 'GET',
          headers: { Authorization: auth, Range: 'bytes=0-4' },
        })
      );
      expect(getRange.status).toBe(206);
      expect(await getRange.text()).toBe('Hello');

      // MOVE (rename to Chinese)
      const mv = await runtime.fetch(
        new Request('http://localhost:8787/dav/%E6%B5%8B%E8%AF%95%E7%9B%AE%E5%BD%95/hello.txt', {
          method: 'MOVE',
          headers: {
            Authorization: auth,
            Destination: 'http://localhost:8787/dav/%E6%B5%8B%E8%AF%95%E7%9B%AE%E5%BD%95/%E4%BD%A0%E5%A5%BD.txt',
          },
        })
      );
      expect(mv.status).toBe(201);

      // COPY
      const cp = await runtime.fetch(
        new Request('http://localhost:8787/dav/%E6%B5%8B%E8%AF%95%E7%9B%AE%E5%BD%95/%E4%BD%A0%E5%A5%BD.txt', {
          method: 'COPY',
          headers: {
            Authorization: auth,
            Destination: '/dav/copied.txt',
          },
        })
      );
      expect(cp.status).toBe(201);

      // Verify copied content
      const getCopy = await runtime.fetch(
        new Request('http://localhost:8787/dav/copied.txt', {
          method: 'GET',
          headers: { Authorization: auth },
        })
      );
      expect(getCopy.status).toBe(200);
      expect(await getCopy.text()).toBe(payload);

      // LOCK / UNLOCK
      const lockRes = await runtime.fetch(
        new Request('http://localhost:8787/dav/copied.txt', {
          method: 'LOCK',
          headers: { Authorization: auth, Depth: '0' },
        })
      );
      expect(lockRes.status).toBe(200);
      expect(lockRes.headers.get('Lock-Token')).toContain('urn:uuid:');

      // DELETE
      const del = await runtime.fetch(
        new Request('http://localhost:8787/dav/copied.txt', {
          method: 'DELETE',
          headers: { Authorization: auth },
        })
      );
      expect(del.status).toBe(204);

      // Offline download SSRF guard via API
      const ssrfRes = await runtime.fetch(
        new Request('http://localhost:8787/api/offline', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ urls: ['http://169.254.169.254/latest/meta-data/'] }),
        })
      );
      expect(ssrfRes.status).toBe(400);
      const ssrfJson = (await ssrfRes.json()) as { ok: boolean; error: { code: string } };
      expect(ssrfJson.error.code).toBe('SSRF_BLOCKED');
    } finally {
      runtime.sqliteDb.close();
    }
  });
});
