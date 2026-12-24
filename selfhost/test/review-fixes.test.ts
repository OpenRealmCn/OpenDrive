import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createSelfHostRuntime } from '../src/server';

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opendrive-review-fixes-'));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const BASE = 'http://localhost:8787';
const EMPTY_SHA = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

async function setup() {
  const runtime = await createSelfHostRuntime({
    dataDir: makeTempDir(),
    staticDir: null,
    processEnv: { LOCAL_STORAGE: 'true' },
  });
  const password = fs.readFileSync(runtime.generatedPasswordFile!, 'utf8').trim();
  const res = await runtime.fetch(
    new Request(BASE + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    })
  );
  expect(res.status).toBe(200);
  const cookie = (res.headers.get('set-cookie') || '').split(';')[0]!;
  return { runtime, cookie };
}

type FetchFn = (req: Request) => Promise<Response>;

async function jsonOf<T>(res: Response): Promise<T> {
  return ((await res.json()) as { data: T }).data;
}

async function uploadViaApi(
  fetchFn: FetchFn,
  cookie: string,
  name: string,
  content: Buffer,
  mime = 'application/octet-stream'
): Promise<{ id: string; sha256: string | null; size: number }> {
  const sha256 = crypto.createHash('sha256').update(content).digest('hex');
  const initRes = await fetchFn(
    new Request(BASE + '/api/uploads/init', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, size: content.length, mime, sha256 }),
    })
  );
  expect(initRes.status).toBe(201);
  const init = await jsonOf<{ sessionId: string; mode: string; chunkCount: number }>(initRes);
  if (content.length > 0) {
    const put = await fetchFn(
      new Request(BASE + '/api/uploads/' + init.sessionId + '/chunks/0', {
        method: 'PUT',
        headers: { Cookie: cookie, 'Content-Type': 'application/octet-stream' },
        body: content,
      })
    );
    expect(put.status).toBe(200);
  } else {
    expect(init.chunkCount).toBe(0);
  }
  const done = await fetchFn(
    new Request(BASE + '/api/uploads/' + init.sessionId + '/complete', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sha256 }),
    })
  );
  expect(done.status).toBe(200);
  return jsonOf(done);
}

async function downloadBytes(fetchFn: FetchFn, cookie: string, id: string) {
  const urlRes = await fetchFn(
    new Request(BASE + '/api/files/' + id + '/download-url', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
  );
  expect(urlRes.status).toBe(200);
  const info = await jsonOf<{ url: string; mode: string }>(urlRes);
  const dl = await fetchFn(new Request(info.url.startsWith('http') ? info.url : BASE + info.url, { headers: { Cookie: cookie } }));
  return { info, dl };
}

describe('Review fixes: empty files', () => {
  it('uploads a 0-byte file via the upload API and downloads it as an empty 200', async () => {
    const { runtime, cookie } = await setup();
    try {
      const pre = await runtime.fetch(
        new Request(BASE + '/api/uploads/precheck', {
          method: 'POST',
          headers: { Cookie: cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'empty.txt', size: 0, mime: 'text/plain', sha256: EMPTY_SHA }),
        })
      );
      expect(pre.status).toBe(200);
      const file = await uploadViaApi(runtime.fetch, cookie, 'empty.txt', Buffer.alloc(0), 'text/plain');
      expect(file.size).toBe(0);
      expect(file.sha256).toBe(EMPTY_SHA);

      const { dl } = await downloadBytes(runtime.fetch, cookie, file.id);
      expect(dl.status).toBe(200);
      expect((await dl.arrayBuffer()).byteLength).toBe(0);
      expect(dl.headers.get('content-length')).toBe('0');
    } finally {
      runtime.sqliteDb.close();
    }
  });

  it('rejects negative sizes but accepts zero', async () => {
    const { runtime, cookie } = await setup();
    try {
      const bad = await runtime.fetch(
        new Request(BASE + '/api/uploads/init', {
          method: 'POST',
          headers: { Cookie: cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'neg.txt', size: -1, mime: 'text/plain' }),
        })
      );
      expect(bad.status).toBe(400);
    } finally {
      runtime.sqliteDb.close();
    }
  });

  it('supports WebDAV PUT of an empty file and instant upload of empty files by the empty SHA-256', async () => {
    const { runtime, cookie } = await setup();
    try {
      const reset = await runtime.fetch(
        new Request(BASE + '/api/admin/webdav/reset-password', { method: 'POST', headers: { Cookie: cookie } })
      );
      const wd = await jsonOf<{ password: string; config: { username: string } }>(reset);
      await runtime.fetch(
        new Request(BASE + '/api/admin/webdav', {
          method: 'PUT',
          headers: { Cookie: cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: true, readOnly: false }),
        })
      );
      const auth = 'Basic ' + Buffer.from(wd.config.username + ':' + wd.password).toString('base64');
      const put = await runtime.fetch(
        new Request(BASE + '/dav/zero.txt', {
          method: 'PUT',
          headers: { Authorization: auth, 'Content-Type': 'text/plain' },
          body: new Uint8Array(0),
        })
      );
      expect([200, 201, 204]).toContain(put.status);
      const get = await runtime.fetch(new Request(BASE + '/dav/zero.txt', { headers: { Authorization: auth } }));
      expect(get.status).toBe(200);
      expect((await get.arrayBuffer()).byteLength).toBe(0);

      // second empty file with same empty sha -> instant upload (dedup)
      const pre = await runtime.fetch(
        new Request(BASE + '/api/uploads/precheck', {
          method: 'POST',
          headers: { Cookie: cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'zero-copy.txt', size: 0, mime: 'text/plain', sha256: EMPTY_SHA }),
        })
      );
      expect(pre.status).toBe(201);
      const preData = await jsonOf<{ matched: boolean; file?: { size: number; id: string } }>(pre);
      expect(preData.matched).toBe(true);
      expect(preData.file?.size).toBe(0);
      const { dl } = await downloadBytes(runtime.fetch, cookie, preData.file!.id);
      expect(dl.status).toBe(200);
      expect((await dl.arrayBuffer()).byteLength).toBe(0);
    } finally {
      runtime.sqliteDb.close();
    }
  });
});

describe('Review fixes: rate limiting for authenticated admin', () => {
  it('does not throttle an authenticated admin at the anonymous 60 req/min level, but still limits anonymous traffic', async () => {
    const { runtime, cookie } = await setup();
    try {
      let admin429 = 0;
      for (let i = 0; i < 120; i++) {
        const r = await runtime.fetch(new Request(BASE + '/api/auth/me', { headers: { Cookie: cookie } }));
        if (r.status === 429) admin429++;
      }
      expect(admin429).toBe(0);

      let anon429 = 0;
      let retryAfter: string | null = null;
      for (let i = 0; i < 90; i++) {
        const r = await runtime.fetch(new Request(BASE + '/api/auth/me'));
        if (r.status === 429) {
          anon429++;
          retryAfter = r.headers.get('retry-after');
        }
      }
      expect(anon429).toBeGreaterThan(0);
      expect(Number(retryAfter)).toBeGreaterThan(0);
    } finally {
      runtime.sqliteDb.close();
    }
  });
});
