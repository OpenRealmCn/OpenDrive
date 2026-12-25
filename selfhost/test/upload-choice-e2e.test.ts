import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSelfHostRuntime } from '../src/server';

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

describe('Frontend-selectable upload choice (selfhost E2E)', () => {
  let runtime: Awaited<ReturnType<typeof createSelfHostRuntime>>;
  let cookie = '';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opendrive-choice-'));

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
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: res.status, body };
  }

  async function setChoice(payload: Record<string, unknown>) {
    const r = await call('/api/admin/storages/upload-choice', { method: 'PUT', body: JSON.stringify(payload) });
    expect(r.status).toBe(200);
  }

  async function upload(name: string, extra: Record<string, unknown>) {
    const payload = Buffer.from('choice e2e ' + name + ' ' + crypto.randomUUID());
    const init = await call('/api/uploads/init', {
      method: 'POST',
      body: JSON.stringify({ folderId: null, name, size: payload.length, mime: 'text/plain', sha256: sha256(payload), ...extra }),
    });
    if (init.status !== 201) return { init, storageId: null as string | null, fileId: null as string | null };
    const d = init.body.data;
    if (d.instant) return { init, storageId: d.storageId ?? null, fileId: d.fileId };
    const put = await runtime.fetch(
      new Request('http://127.0.0.1:8787/api/uploads/' + d.sessionId + '/chunks/0', {
        method: 'PUT',
        headers: { Cookie: cookie, 'Content-Type': 'application/octet-stream' },
        body: payload,
      })
    );
    expect(put.status).toBeLessThan(300);
    const comp = await call('/api/uploads/' + d.sessionId + '/complete', { method: 'POST', body: JSON.stringify({}) });
    expect(comp.status).toBeLessThan(300);
    const row = await runtime.sqliteDb
      ? null
      : null;
    void row;
    return { init, storageId: (d.storageId ?? null) as string | null, fileId: d.fileId as string };
  }

  beforeAll(async () => {
    runtime = await createSelfHostRuntime({ dataDir: tmpDir, staticDir: null, processEnv: { LOCAL_STORAGE: 'true' } });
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
  });

  afterAll(async () => {
    runtime?.sqliteDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('requires admin auth for upload options', async () => {
    const r = await call('/api/config/upload-options', {}, false);
    expect(r.status).toBe(401);
  });

  it('disabled (default): no options, auto upload routes automatically, explicit choices rejected', async () => {
    const opts = await call('/api/config/upload-options');
    expect(opts.status).toBe(200);
    expect(opts.body.data.options).toEqual([]);
    expect(opts.body.data.allowRuleSelection).toBe(false);
    expect(opts.body.data.allowDriverSelection).toBe(false);

    const auto = await upload('choice-auto-off.txt', {});
    expect(auto.init.status).toBe(201);
    expect(auto.storageId).toBe('default-r2');

    for (const extra of [{ driver: 'r2' }, { driver: 'telegram' }, { uploadChoice: 'storage:default-r2' }, { storageId: 'default-r2' }, { uploadChoice: 'rule:whatever' }]) {
      const r = await upload('choice-tamper-off.txt', extra);
      expect(r.init.status).toBe(403);
      expect(String(r.init.body.error?.code ?? r.init.body.code)).toMatch(/UPLOAD_CHOICE/);
    }
    const pre = await call('/api/uploads/precheck', {
      method: 'POST',
      body: JSON.stringify({ name: 'p.txt', size: 3, mime: 'text/plain', sha256: sha256(Buffer.from('abc')), driver: 'telegram' }),
    });
    expect(pre.status).toBe(403);
    const off = await call('/api/offline', { method: 'POST', body: JSON.stringify({ urls: ['https://example.com/a.bin'], driver: 'r2' }) });
    expect(off.status).toBe(403);
    const offAuto = await call('/api/offline', { method: 'POST', body: JSON.stringify({ urls: ['https://example.com/a.bin'], driver: 'auto' }) });
    expect([200, 201]).toContain(offAuto.status);
  });

  it('enabled: exposes only selectable options and routes uploads to the chosen storage', async () => {
    const routesPut = await call('/api/admin/storages/routes', {
      method: 'PUT',
      body: JSON.stringify({ routes: [
        { id: 'route-local', name: '本地规则', enabled: true, match: {}, targetInstanceIds: ['default-r2'] },
        { id: 'route-hidden', name: '隐藏规则', enabled: true, match: {}, targetInstanceIds: ['default-r2'] },
      ] }),
    });
    expect(routesPut.status).toBe(200);

    await setChoice({
      allowRuleSelection: true,
      allowDriverSelection: true,
      defaultChoice: 'auto',
      instances: [
        { id: 'default-r2', frontendSelectable: true, frontendLabel: '本地磁盘' },
        { id: 'default-telegram', frontendSelectable: false },
      ],
      routes: [
        { id: 'route-local', frontendSelectable: true, frontendLabel: '走本地', frontendDescription: '存到本地磁盘' },
        { id: 'route-hidden', frontendSelectable: false },
      ],
    });

    const opts = await call('/api/config/upload-options');
    expect(opts.status).toBe(200);
    const values = opts.body.data.options.map((o: any) => o.value).sort();
    expect(values).toEqual(['rule:route-local', 'storage:default-r2']);
    const r2 = opts.body.data.options.find((o: any) => o.value === 'storage:default-r2');
    expect(r2.label).toBe('本地磁盘');
    expect(typeof r2.available).toBe('boolean');
    const rule = opts.body.data.options.find((o: any) => o.value === 'rule:route-local');
    expect(rule.label).toBe('走本地');
    expect(rule.description).toBe('存到本地磁盘');
    expect(JSON.stringify(opts.body)).not.toMatch(/secret|token|config_json/i);

    const chosen = await upload('choice-storage.txt', { uploadChoice: 'storage:default-r2' });
    expect(chosen.init.status).toBe(201);
    expect(chosen.storageId).toBe('default-r2');

    const legacy = await upload('choice-legacy.txt', { driver: 'r2' });
    expect(legacy.init.status).toBe(201);
    expect(legacy.storageId).toBe('default-r2');

    const viaRule = await upload('choice-rule.txt', { uploadChoice: 'rule:route-local' });
    expect(viaRule.init.status).toBe(201);
    expect(viaRule.storageId).toBe('default-r2');

    const offOk = await call('/api/offline', { method: 'POST', body: JSON.stringify({ urls: ['https://example.com/b.bin'], uploadChoice: 'storage:default-r2' }) });
    expect([200, 201]).toContain(offOk.status);
  });

  it('tampered: non-selectable targets are rejected on init, precheck and offline create', async () => {
    for (const extra of [
      { uploadChoice: 'storage:default-telegram' },
      { driver: 'telegram' },
      { storageId: 'default-telegram' },
      { uploadChoice: 'rule:route-hidden' },
      { uploadChoice: 'storage:does-not-exist' },
    ]) {
      const r = await upload('choice-tamper-on.txt', extra);
      expect(r.init.status).toBe(403);
    }
    const bad = await upload('choice-bad.txt', { uploadChoice: 'driver:bogus' });
    expect(bad.init.status).toBe(400);

    const pre = await call('/api/uploads/precheck', {
      method: 'POST',
      body: JSON.stringify({ name: 'p2.txt', size: 3, mime: 'text/plain', sha256: sha256(Buffer.from('abc')), uploadChoice: 'storage:default-telegram' }),
    });
    expect(pre.status).toBe(403);

    const off = await call('/api/offline', { method: 'POST', body: JSON.stringify({ urls: ['https://example.com/c.bin'], driver: 'telegram' }) });
    expect(off.status).toBe(403);
    const offRule = await call('/api/offline', { method: 'POST', body: JSON.stringify({ urls: ['https://example.com/c.bin'], uploadChoice: 'rule:route-hidden' }) });
    expect(offRule.status).toBe(403);
  });

  it('chosen driver still enforces constraints (disabled instance)', async () => {
    await runtime.sqliteDb; // keep reference
    const dis = await call('/api/admin/storages/default-r2', { method: 'PATCH', body: JSON.stringify({ enabled: false }) });
    // If PATCH is not supported the check below is skipped.
    expect(dis.status).toBe(200);
    if (dis.status === 200) {
      const opts = await call('/api/config/upload-options');
      const r2 = opts.body.data.options.find((o: any) => o.value === 'storage:default-r2');
      expect(r2.available).toBe(false);
      const r = await upload('choice-disabled-inst.txt', { uploadChoice: 'storage:default-r2' });
      expect(r.init.status).toBeGreaterThanOrEqual(400);
      await call('/api/admin/storages/default-r2', { method: 'PATCH', body: JSON.stringify({ enabled: true }) });
    }
  });

  it('restoring switches off hides options again', async () => {
    await setChoice({ allowRuleSelection: false, allowDriverSelection: false, defaultChoice: 'auto' });
    const opts = await call('/api/config/upload-options');
    expect(opts.body.data.options).toEqual([]);
    const r = await upload('choice-after-off.txt', { uploadChoice: 'storage:default-r2' });
    expect(r.init.status).toBe(403);
    const auto = await upload('choice-auto-again.txt', {});
    expect(auto.init.status).toBe(201);
  });
});
