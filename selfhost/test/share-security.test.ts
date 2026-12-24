import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { base32Decode, generateTotpCode } from '../../worker/src/crypto/totp';
import { app } from '../../worker/src/index';
import { auditDirect, cleanupOldAuditLogs } from '../../worker/src/utils/audit';
import {
  createDatabaseBackup,
  listDatabaseBackups,
  restoreDatabaseFromR2,
  setBackupRetentionCount,
} from '../../worker/src/utils/backup';
import { checkAndNotifyQuotas, saveAlertConfig } from '../../worker/src/utils/notify';
import { createSelfHostRuntime } from '../src/server';

const ADMIN_PASS = 'TestAdminPass123!';

async function loginAdmin(fetchFn: (req: Request) => Promise<Response>): Promise<string> {
  const resp = await fetchFn(
    new Request('http://localhost:8787/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.0.1' },
      body: JSON.stringify({ password: ADMIN_PASS }),
    })
  );
  expect(resp.status).toBe(200);
  const cookie = resp.headers.get('set-cookie') || '';
  const match = /od_session=([^;]+)/.exec(cookie);
  expect(match?.[1]).toBeTruthy();
  return `od_session=${match![1]}`;
}

describe('Share Enhancements & Ops/Security integration tests', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opendrive-sec-test-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('applies migrations idempotently with _migrations table', async () => {
    const rt = await createSelfHostRuntime({
      dataDir: tmpDir,
      staticDir: null,
      processEnv: { ...process.env, ADMIN_PASSWORD: ADMIN_PASS, LOCAL_STORAGE: 'true' },
    });
    const migDir = path.resolve(process.cwd(), '../worker/migrations');
    // Second run should apply 0 new migrations
    const secondRun = rt.sqliteDb.applyMigrationsDir(migDir);
    expect(secondRun).toEqual([]);
    const rows = await rt.env.DB.prepare('SELECT name FROM _migrations ORDER BY name').all<{
      name: string;
    }>();
    expect(rows.results?.some((r) => r.name.startsWith('0004_'))).toBe(true);
    rt.sqliteDb.close();
  });

  it('enforces share code verification, rate limiting, expiry, download limits, enable/disable, and stats', async () => {
    const rt = await createSelfHostRuntime({
      dataDir: tmpDir,
      staticDir: null,
      processEnv: { ...process.env, ADMIN_PASSWORD: ADMIN_PASS, LOCAL_STORAGE: 'true' },
    });
    const cookie = await loginAdmin(rt.fetch);

    // Seed a ready file in DB & LocalR2
    const fileId = 'file-test-1';
    const now = Date.now();
    await rt.env.R2_BUCKET.put(`files/${fileId}`, new TextEncoder().encode('hello opendrive'));
    await rt.env.DB.prepare(
      `INSERT INTO files (id, folder_id, name, size, mime, driver, storage_key, status, created_at, updated_at)
       VALUES (?, NULL, 'hello.txt', 15, 'text/plain', 'r2', ?, 'ready', ?, ?)`
    )
      .bind(fileId, `files/${fileId}`, now, now)
      .run();

    // Create share with password & maxDownloads=2
    const createResp = await rt.fetch(
      new Request('http://localhost:8787/api/shares', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ fileId, password: 'Ab34Cd', maxDownloads: 2, expiresInSec: 3600 }),
      })
    );
    expect(createResp.status).toBe(201);
    const created = ((await createResp.json()) as { data: { token: string } }).data;
    const token = created.token;

    // Public info records a view
    const info1 = await rt.fetch(
      new Request(`http://localhost:8787/api/s/${token}`, {
        headers: { 'X-Forwarded-For': '1.2.3.4', 'User-Agent': 'TestUA/1' },
      })
    );
    expect(info1.status).toBe(200);
    const info1Json = ((await info1.json()) as { data: { verified: boolean; viewCount: number } }).data;
    expect(info1Json.verified).toBe(false);
    expect(info1Json.viewCount).toBe(1);

    // Wrong code 5 times -> locked (429)
    for (let i = 0; i < 4; i++) {
      const bad = await rt.fetch(
        new Request(`http://localhost:8787/api/s/${token}/verify`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '9.9.9.9' },
          body: JSON.stringify({ password: 'WRONG' }),
        })
      );
      expect(bad.status).toBe(401);
    }
    const fifth = await rt.fetch(
      new Request(`http://localhost:8787/api/s/${token}/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '9.9.9.9' },
        body: JSON.stringify({ password: 'WRONG' }),
      })
    );
    expect(fifth.status).toBe(429);

    // Different IP with right code succeeds & returns unlockToken
    const good = await rt.fetch(
      new Request(`http://localhost:8787/api/s/${token}/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '1.2.3.4' },
        body: JSON.stringify({ password: 'Ab34Cd' }),
      })
    );
    expect(good.status).toBe(200);
    const goodJson = ((await good.json()) as { data: { verified: boolean; unlockToken: string } }).data;
    expect(goodJson.verified).toBe(true);
    expect(goodJson.unlockToken).toBeTruthy();

    // 2 downloads succeed via X-Share-Token header, 3rd returns 410 DOWNLOAD_LIMIT_REACHED
    for (let i = 0; i < 2; i++) {
      const dl = await rt.fetch(
        new Request(`http://localhost:8787/api/s/${token}/download-url`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Share-Token': goodJson.unlockToken,
            'X-Forwarded-For': '1.2.3.4',
            'User-Agent': 'TestUA/1',
          },
          body: JSON.stringify({}),
        })
      );
      expect(dl.status).toBe(200);
    }
    const dl3 = await rt.fetch(
      new Request(`http://localhost:8787/api/s/${token}/download-url`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Share-Token': goodJson.unlockToken,
        },
        body: JSON.stringify({}),
      })
    );
    expect(dl3.status).toBe(410);

    // Disable share -> verify returns 403 SHARE_DISABLED
    const patchOff = await rt.fetch(
      new Request(`http://localhost:8787/api/shares/${token}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ enabled: false }),
      })
    );
    expect(patchOff.status).toBe(200);
    const infoDisabled = await rt.fetch(new Request(`http://localhost:8787/api/s/${token}`));
    const infoDisabledJson = ((await infoDisabled.json()) as { data: { disabled: boolean } }).data;
    expect(infoDisabledJson.disabled).toBe(true);

    // Check stats (1 unique visitor for 1.2.3.4 + TestUA/1, 1 view, 2 downloads)
    const statsResp = await rt.fetch(
      new Request(`http://localhost:8787/api/shares/${token}/stats?days=7`, {
        headers: { Cookie: cookie },
      })
    );
    expect(statsResp.status).toBe(200);
    const stats = ((await statsResp.json()) as {
      data: { viewCount: number; downloadCount: number; uniqueVisitors: number; daily: unknown[] };
    }).data;
    expect(stats.viewCount).toBe(1);
    expect(stats.downloadCount).toBe(2);
    expect(stats.uniqueVisitors).toBe(1);
    expect(stats.daily).toHaveLength(7);

    // Expire share directly and verify 410
    await rt.env.DB.prepare('UPDATE shares SET enabled = 1, expires_at = ? WHERE token = ?')
      .bind(Date.now() - 1000, token)
      .run();
    const expiredDl = await rt.fetch(
      new Request(`http://localhost:8787/api/s/${token}/download-url`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Share-Token': goodJson.unlockToken },
        body: JSON.stringify({}),
      })
    );
    expect(expiredDl.status).toBe(410);

    rt.sqliteDb.close();
  });

  it('enforces folder share path confinement and blocks traversal & out-of-scope files', async () => {
    const rt = await createSelfHostRuntime({
      dataDir: tmpDir,
      staticDir: null,
      processEnv: { ...process.env, ADMIN_PASSWORD: ADMIN_PASS, LOCAL_STORAGE: 'true' },
    });
    const cookie = await loginAdmin(rt.fetch);
    const now = Date.now();

    // Folders: secretFolder (outside), sharedRoot -> subFolder (inside)
    await rt.env.DB.batch([
      rt.env.DB.prepare(
        'INSERT INTO folders (id, parent_id, name, created_at, updated_at) VALUES (?, NULL, ?, ?, ?)'
      ).bind('dir-secret', 'Secret', now, now),
      rt.env.DB.prepare(
        'INSERT INTO folders (id, parent_id, name, created_at, updated_at) VALUES (?, NULL, ?, ?, ?)'
      ).bind('dir-root', 'SharedDocs', now, now),
      rt.env.DB.prepare(
        'INSERT INTO folders (id, parent_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
      ).bind('dir-sub', 'dir-root', '2026', now, now),
      rt.env.DB.prepare(
        `INSERT INTO files (id, folder_id, name, size, mime, driver, storage_key, status, created_at, updated_at)
         VALUES ('f-secret', 'dir-secret', 'secret.txt', 6, 'text/plain', 'r2', 'files/f-secret', 'ready', ?, ?)`
      ).bind(now, now),
      rt.env.DB.prepare(
        `INSERT INTO files (id, folder_id, name, size, mime, driver, storage_key, status, created_at, updated_at)
         VALUES ('f-inside', 'dir-sub', 'report.txt', 6, 'text/plain', 'r2', 'files/f-inside', 'ready', ?, ?)`
      ).bind(now, now),
    ]);
    await rt.env.R2_BUCKET.put('files/f-inside', new TextEncoder().encode('report'));
    await rt.env.R2_BUCKET.put('files/f-secret', new TextEncoder().encode('secret'));

    const createResp = await rt.fetch(
      new Request('http://localhost:8787/api/shares', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ targetType: 'folder', folderId: 'dir-root' }),
      })
    );
    expect(createResp.status).toBe(201);
    const { token } = ((await createResp.json()) as { data: { token: string } }).data;

    // Traversal attempts blocked
    for (const badPath of ['../Secret', '2026/../../Secret', '..\\Secret', '/..']) {
      const r = await rt.fetch(
        new Request(`http://localhost:8787/api/s/${token}/browse?path=${encodeURIComponent(badPath)}`)
      );
      expect(r.status).toBe(400);
    }

    // Out-of-scope folderId blocked
    const badFid = await rt.fetch(
      new Request(`http://localhost:8787/api/s/${token}/browse?folderId=dir-secret`)
    );
    expect(badFid.status).toBe(403);

    // Out-of-scope file download blocked
    const badDl = await rt.fetch(
      new Request(`http://localhost:8787/api/s/${token}/download-url`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileId: 'f-secret' }),
      })
    );
    expect(badDl.status).toBe(403);

    // Valid nested browse & download succeed
    const okBrowse = await rt.fetch(
      new Request(`http://localhost:8787/api/s/${token}/browse?path=2026`)
    );
    expect(okBrowse.status).toBe(200);
    const browseJson = ((await okBrowse.json()) as {
      data: { files: Array<{ id: string }>; breadcrumbs: Array<{ id: string; name: string }> };
    }).data;
    expect(browseJson.files.map((f) => f.id)).toEqual(['f-inside']);
    expect(browseJson.breadcrumbs.map((b) => b.name)).toEqual(['SharedDocs', '2026']);

    const okDl = await rt.fetch(
      new Request(`http://localhost:8787/api/s/${token}/download-url`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileId: 'f-inside' }),
      })
    );
    expect(okDl.status).toBe(200);

    rt.sqliteDb.close();
  });

  it('supports TOTP enable, 2FA login, one-time recovery code, and disable', async () => {
    const rt = await createSelfHostRuntime({
      dataDir: tmpDir,
      staticDir: null,
      processEnv: { ...process.env, ADMIN_PASSWORD: ADMIN_PASS, LOCAL_STORAGE: 'true' },
    });
    const cookie = await loginAdmin(rt.fetch);

    // Setup TOTP
    const setupResp = await rt.fetch(
      new Request('http://localhost:8787/api/admin/security/totp/setup', {
        method: 'POST',
        headers: { Cookie: cookie },
      })
    );
    expect(setupResp.status).toBe(200);
    const { secret, setupToken } = ((await setupResp.json()) as {
      data: { secret: string; setupToken: string };
    }).data;

    const codeNow = await generateTotpCode(base32Decode(secret));
    const enableResp = await rt.fetch(
      new Request('http://localhost:8787/api/admin/security/totp/enable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ setupToken, code: codeNow }),
      })
    );
    expect(enableResp.status).toBe(200);
    const { recoveryCodes } = ((await enableResp.json()) as {
      data: { enabled: boolean; recoveryCodes: string[] };
    }).data;
    expect(recoveryCodes).toHaveLength(10);

    // Login with password -> requires2fa
    const login1 = await rt.fetch(
      new Request('http://localhost:8787/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.0.2' },
        body: JSON.stringify({ password: ADMIN_PASS }),
      })
    );
    const l1Json = ((await login1.json()) as {
      data: { authenticated: boolean; requires2fa: boolean; pendingToken: string };
    }).data;
    expect(l1Json.authenticated).toBe(false);
    expect(l1Json.requires2fa).toBe(true);

    // Recovery code works ONCE
    const rc = recoveryCodes[0]!;
    const login2 = await rt.fetch(
      new Request('http://localhost:8787/api/auth/login/2fa', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.0.2' },
        body: JSON.stringify({ pendingToken: l1Json.pendingToken, code: rc }),
      })
    );
    expect(login2.status).toBe(200);

    // Reusing same recovery code fails!
    const login2Replay = await rt.fetch(
      new Request('http://localhost:8787/api/auth/login/2fa', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.0.2' },
        body: JSON.stringify({ pendingToken: l1Json.pendingToken, code: rc }),
      })
    );
    expect(login2Replay.status).toBe(401);

    // Disable requires password + valid TOTP
    const codeForDisable = await generateTotpCode(base32Decode(secret));
    const disResp = await rt.fetch(
      new Request('http://localhost:8787/api/admin/security/totp/disable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ password: ADMIN_PASS, code: codeForDisable }),
      })
    );
    expect(disResp.status).toBe(200);

    rt.sqliteDb.close();
  });

  it('round-trips D1 backup to R2, prunes retention, and restores transactionally', async () => {
    const rt = await createSelfHostRuntime({
      dataDir: tmpDir,
      staticDir: null,
      processEnv: { ...process.env, ADMIN_PASSWORD: ADMIN_PASS, LOCAL_STORAGE: 'true' },
    });

    const now = Date.now();
    await rt.env.DB.prepare(
      'INSERT INTO folders (id, parent_id, name, created_at, updated_at) VALUES (?, NULL, ?, ?, ?)'
    )
      .bind('bk-dir-1', 'ImportantFolder', now, now)
      .run();

    await setBackupRetentionCount(rt.env.DB, 2);
    const b1 = await createDatabaseBackup(rt.env, new Date('2026-12-25T01:00:00Z'));
    await createDatabaseBackup(rt.env, new Date('2026-12-25T02:00:00Z'));
    const b3 = await createDatabaseBackup(rt.env, new Date('2026-12-25T03:00:00Z'));
    expect(b3.pruned).toBe(1);
    const listed = await listDatabaseBackups(rt.env.R2_BUCKET);
    expect(listed).toHaveLength(2);
    expect(listed.some((x) => x.name === b1.backup.name)).toBe(false);

    // Mutate DB (delete folder) then restore latest backup
    await rt.env.DB.prepare("DELETE FROM folders WHERE id = 'bk-dir-1'").run();
    const missing = await rt.env.DB.prepare("SELECT id FROM folders WHERE id = 'bk-dir-1'").first();
    expect(missing).toBeNull();

    const restored = await restoreDatabaseFromR2(rt.env, b3.backup.name);
    expect(restored.restoredRows).toBeGreaterThan(0);

    const restoredFolder = await rt.env.DB.prepare(
      "SELECT name FROM folders WHERE id = 'bk-dir-1'"
    ).first<{ name: string }>();
    expect(restoredFolder?.name).toBe('ImportantFolder');

    rt.sqliteDb.close();
  });

  it('deduplicates Telegram quota alert notifications once per threshold per period', async () => {
    const sentMessages: Array<{ chat_id: string; text: string }> = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}')) as { chat_id: string; text: string };
      sentMessages.push(body);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const rt = await createSelfHostRuntime({
      dataDir: tmpDir,
      staticDir: null,
      processEnv: {
        ...process.env,
        ADMIN_PASSWORD: ADMIN_PASS,
        LOCAL_STORAGE: 'true',
        TG_BOT_TOKEN: '123456:TESTTOKEN',
        TG_CHANNEL_ID: '-1001234567890',
        WORKER_DAILY_HARD_LIMIT: '1000',
        WORKER_DAILY_SOFT_LIMIT: '800',
      },
    });

    await saveAlertConfig(
      rt.env.DB,
      { enabled: true, quotaWarningPercent: 80, quotaCriticalPercent: 95 },
      rt.env
    );

    const today = new Date().toISOString().slice(0, 10);
    await rt.env.DB.prepare(
      `INSERT INTO quota_daily (date_utc, worker_requests, r2_class_a, r2_class_b, tg_uploads, cdn_egress_bytes, updated_at)
       VALUES (?, 850, 0, 0, 0, 0, ?)`
    )
      .bind(today, Date.now())
      .run();

    // First check crosses 80% -> sends 1 alert
    const r1 = await checkAndNotifyQuotas(rt.env);
    expect(r1.sent).toBe(1);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]!.text).toContain('85%');

    // Second check at same threshold -> deduped (0 sent)
    const r2 = await checkAndNotifyQuotas(rt.env);
    expect(r2.sent).toBe(0);
    expect(sentMessages).toHaveLength(1);

    // Cross 95% threshold -> sends 1 critical alert
    await rt.env.DB.prepare('UPDATE quota_daily SET worker_requests = 960 WHERE date_utc = ?')
      .bind(today)
      .run();
    const r3 = await checkAndNotifyQuotas(rt.env);
    expect(r3.sent).toBe(1);
    expect(sentMessages).toHaveLength(2);
    expect(sentMessages[1]!.text).toContain('严重告警');

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    rt.sqliteDb.close();
  });

  it('records audit logs, exports CSV, and enforces retention cleanup', async () => {
    const rt = await createSelfHostRuntime({
      dataDir: tmpDir,
      staticDir: null,
      processEnv: { ...process.env, ADMIN_PASSWORD: ADMIN_PASS, LOCAL_STORAGE: 'true' },
    });
    const cookie = await loginAdmin(rt.fetch);

    await auditDirect(rt.env.DB, {
      action: 'webdav.put',
      target: '/docs/a,b.txt',
      meta: { size: 42 },
      ip: '127.0.0.1',
      userAgent: 'rclone/1.68',
    });

    // Insert an old audit log (120 days ago)
    const oldTs = Date.now() - 120 * 86_400_000;
    await rt.env.DB.prepare(
      'INSERT INTO audit_logs (id, action, target, created_at) VALUES (?, ?, ?, ?)'
    )
      .bind('old-audit-1', 'old.event', 'x', oldTs)
      .run();

    const deleted = await cleanupOldAuditLogs(rt.env.DB);
    expect(deleted).toBe(1);

    const csvResp = await rt.fetch(
      new Request('http://localhost:8787/api/admin/audit-logs/export?action=webdav.*', {
        headers: { Cookie: cookie },
      })
    );
    expect(csvResp.status).toBe(200);
    const csvBytes = new Uint8Array(await csvResp.arrayBuffer());
    expect(Array.from(csvBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    const csv = new TextDecoder('utf-8').decode(csvBytes);
    expect(csv).toContain('webdav.put');
    expect(csv).toContain('"/docs/a,b.txt"');

    // Keep unused import check satisfied
    expect(app).toBeDefined();
    rt.sqliteDb.close();
  });
});
