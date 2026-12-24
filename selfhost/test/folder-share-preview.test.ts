import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createSelfHostRuntime } from '../src/server';

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opendrive-folder-share-'));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});
const BASE = 'http://localhost:8787';

describe('Folder share preview/download through signed /d/ links', () => {
  it('serves files inside a shared folder (and subfolders) but rejects files outside it', async () => {
    const runtime = await createSelfHostRuntime({ dataDir: makeTempDir(), staticDir: null, processEnv: { LOCAL_STORAGE: 'true' } });
    const password = fs.readFileSync(runtime.generatedPasswordFile!, 'utf8').trim();
    const login = await runtime.fetch(
      new Request(BASE + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) })
    );
    const cookie = (login.headers.get('set-cookie') || '').split(';')[0]!;
    const json = async (res: Response) => ((await res.json()) as { data: any }).data;
    const mkFolder = async (name: string, parentId: string | null) =>
      (await json(await runtime.fetch(new Request(BASE + '/api/folders', { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ name, parentId }) })))).id as string;
    const put = async (p: string, body: string) => {
      const res = await runtime.fetch(new Request(BASE + '/dav' + p, { method: 'PUT', headers: { Authorization: basic, 'Content-Type': 'text/markdown' }, body }));
      expect([200, 201, 204]).toContain(res.status);
    };
    const reset = await json(await runtime.fetch(new Request(BASE + '/api/admin/webdav/reset-password', { method: 'POST', headers: { Cookie: cookie } })));
    await runtime.fetch(new Request(BASE + '/api/admin/webdav', { method: 'PUT', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: true, readOnly: false }) }));
    const basic = 'Basic ' + Buffer.from(reset.config.username + ':' + reset.password).toString('base64');

    const root = await mkFolder('shared-root', null);
    const sub = await mkFolder('sub', root);
    const outside = await mkFolder('outside', null);
    void sub;
    await put('/shared-root/a.md', '# inside');
    await put('/shared-root/sub/b.md', '# nested');
    await put('/outside/c.md', '# outside');

    const list = async (folderId: string) => json(await runtime.fetch(new Request(BASE + '/api/folders?parentId=' + folderId, { headers: { Cookie: cookie } })));
    const rootList = await list(root);
    const a = rootList.files.find((f: any) => f.name === 'a.md');
    const b = (await list(sub)).files.find((f: any) => f.name === 'b.md');
    const c = (await list(outside)).files.find((f: any) => f.name === 'c.md');

    const share = await json(await runtime.fetch(new Request(BASE + '/api/shares', { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ targetType: 'folder', folderId: root }) })));
    const token = share.share?.token || share.token;

    const link = async (fileId: string) => {
      const res = await runtime.fetch(new Request(BASE + '/api/s/' + token + '/download-url', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ inline: true, fileId }) }));
      return { status: res.status, url: ((await res.json()) as any).data?.url as string | undefined };
    };
    const fetchPath = async (url: string) => runtime.fetch(new Request(url.startsWith('http') ? url : BASE + url));

    const la = await link(a.id);
    expect(la.status).toBe(200);
    const da = await fetchPath(la.url!);
    expect(da.status).toBe(200);
    expect(await da.text()).toBe('# inside');

    const lb = await link(b.id);
    expect(lb.status).toBe(200);
    const db = await fetchPath(lb.url!);
    expect(db.status).toBe(200);
    expect(await db.text()).toBe('# nested');

    const lc = await link(c.id);
    if (lc.status === 200 && lc.url) {
      const dc = await fetchPath(lc.url);
      expect(dc.status).toBe(403);
    } else {
      expect(lc.status).toBeGreaterThanOrEqual(400);
    }
    runtime.sqliteDb.close();
  });
});
