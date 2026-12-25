import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createSelfHostRuntime } from '../src/server';
import { exportDatabasePayload, restoreDatabasePayload } from '../../worker/src/utils/backup';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opendrive-integration-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function loginAdmin(fetchFn: (req: Request) => Promise<Response>, password: string): Promise<string> {
  const res = await fetchFn(
    new Request('http://localhost:8787/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    })
  );
  expect(res.status).toBe(200);
  const cookie = res.headers.get('set-cookie') || '';
  return cookie.split(';')[0]!;
}

describe('Cross-feature integration (dedup + WebDAV + share preview + audit + backup)', () => {
  it('WebDAV DELETE respects dedup ref-counting and writes audit logs', async () => {
    const dataDir = makeTempDir();
    const runtime = await createSelfHostRuntime({
      dataDir,
      staticDir: null,
      processEnv: { LOCAL_STORAGE: 'true' },
    });
    const password = fs.readFileSync(runtime.generatedPasswordFile!, 'utf8').trim();

    try {
      const cookie = await loginAdmin(runtime.fetch, password);

      // Enable WebDAV and generate app password
      const wdResetRes = await runtime.fetch(
        new Request('http://localhost:8787/api/admin/webdav/reset-password', {
          method: 'POST',
          headers: { Cookie: cookie },
        })
      );
      expect(wdResetRes.status).toBe(200);
      const wdReset = (await wdResetRes.json()) as {
        data: { password: string; config: { username: string } };
      };
      const wdEnableRes = await runtime.fetch(
        new Request('http://localhost:8787/api/admin/webdav', {
          method: 'PUT',
          headers: { Cookie: cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: true, readOnly: false }),
        })
      );
      expect(wdEnableRes.status).toBe(200);

      const basicAuth =
        'Basic ' +
        Buffer.from(`${wdReset.data.config.username}:${wdReset.data.password}`).toString('base64');

      // Upload file A via WebDAV PUT
      const content = Buffer.from('Hello Cross-Feature Dedup Content! ' + 'x'.repeat(2048));
      const sha256 = crypto.createHash('sha256').update(content).digest('hex');

      const putRes = await runtime.fetch(
        new Request('http://localhost:8787/dav/file-a.txt', {
          method: 'PUT',
          headers: { Authorization: basicAuth, 'Content-Type': 'text/plain' },
          body: content,
        })
      );
      expect([200, 201, 204]).toContain(putRes.status);

      // Instant upload file B via precheck
      const precheckRes = await runtime.fetch(
        new Request('http://localhost:8787/api/uploads/precheck', {
          method: 'POST',
          headers: { Cookie: cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'file-b.txt',
            size: content.length,
            mime: 'text/plain',
            sha256,
            // driver omitted: switches default off => automatic routing
          }),
        })
      );
      expect(precheckRes.status).toBe(201);
      const precheck = (await precheckRes.json()) as {
        data: { matched: boolean; instant: boolean; file: { id: string } };
      };
      expect(precheck.data.matched).toBe(true);
      expect(precheck.data.instant).toBe(true);

      // Delete file A via WebDAV DELETE — file B must STILL be readable!
      const delARes = await runtime.fetch(
        new Request('http://localhost:8787/dav/file-a.txt', {
          method: 'DELETE',
          headers: { Authorization: basicAuth },
        })
      );
      expect(delARes.status).toBe(204);

      const getBRes = await runtime.fetch(
        new Request('http://localhost:8787/dav/file-b.txt', {
          method: 'GET',
          headers: { Authorization: basicAuth },
        })
      );
      expect(getBRes.status).toBe(200);
      const getBBytes = Buffer.from(await getBRes.arrayBuffer());
      expect(getBBytes.equals(content)).toBe(true);

      // Share file B with maxDownloads=1; inline preview should NOT consume download_count
      const shareRes = await runtime.fetch(
        new Request('http://localhost:8787/api/shares', {
          method: 'POST',
          headers: { Cookie: cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fileId: precheck.data.file.id,
            maxDownloads: 1,
          }),
        })
      );
      expect(shareRes.status).toBe(201);
      const share = (await shareRes.json()) as { data: { token: string } };

      const previewUrlRes = await runtime.fetch(
        new Request(`http://localhost:8787/api/s/${share.data.token}/download-url`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ inline: true }),
        })
      );
      expect(previewUrlRes.status).toBe(200);

      // Normal download should still succeed (1 of 1)
      const dlUrlRes1 = await runtime.fetch(
        new Request(`http://localhost:8787/api/s/${share.data.token}/download-url`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ inline: false }),
        })
      );
      expect(dlUrlRes1.status).toBe(200);

      // Second normal download must be rejected (410 DOWNLOAD_LIMIT_REACHED)
      const dlUrlRes2 = await runtime.fetch(
        new Request(`http://localhost:8787/api/s/${share.data.token}/download-url`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ inline: false }),
        })
      );
      expect(dlUrlRes2.status).toBe(410);

      // Check audit logs captured webdav + instant upload events
      const auditRes = await runtime.fetch(
        new Request('http://localhost:8787/api/admin/audit-logs?limit=50', {
          headers: { Cookie: cookie },
        })
      );
      expect(auditRes.status).toBe(200);
      const auditJson = (await auditRes.json()) as { data: { items: Array<{ action: string }> } };
      const actions = new Set(auditJson.data.items.map((i) => i.action));
      expect(actions.has('webdav.password_reset')).toBe(true);
      expect(actions.has('webdav.config_update')).toBe(true);
      expect(actions.has('webdav.put')).toBe(true);
      expect(actions.has('webdav.delete')).toBe(true);
      expect(actions.has('upload.instant')).toBe(true);

      // Backup & restore round-trip includes offline_jobs + files.content_ref_id + webdav settings
      const exported = await exportDatabasePayload(runtime.env.DB);
      expect(exported.payload.tables.offline_jobs).toBeDefined();
      expect((exported.payload.tables.files?.length ?? 0)).toBeGreaterThan(0);
      expect((exported.payload.tables.settings?.length ?? 0)).toBeGreaterThan(0);

      const restored = await restoreDatabasePayload(runtime.env.DB, exported.payload);
      expect(restored.restoredRows).toBe(exported.rowCount);
    } finally {
      runtime.sqliteDb.close();
    }
  });
});
