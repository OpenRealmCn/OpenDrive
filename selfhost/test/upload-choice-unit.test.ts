import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { SqliteD1Database } from '../src/sqlite-d1';
import {
  buildPublicUploadOptions,
  enforceUploadChoice,
  getUploadChoiceSettings,
  parseUploadChoice,
  setUploadChoiceSettings,
  UploadChoiceError,
} from '../../worker/src/drivers/uploadChoice';
import type { Env } from '../../worker/src/env';

const migrationsDir = path.resolve(__dirname, '../../worker/migrations');

let db: SqliteD1Database;
let env: Env;

async function setSettings(s: { allowRuleSelection?: boolean; allowDriverSelection?: boolean; defaultChoice?: string }) {
  const cur = await getUploadChoiceSettings(env.DB);
  await setUploadChoiceSettings(env.DB, { ...cur, ...s });
}

async function expectChoiceError(p: Promise<unknown>, status: number, code: string) {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(UploadChoiceError);
    expect((err as UploadChoiceError).status).toBe(status);
    expect((err as UploadChoiceError).code).toBe(code);
    return;
  }
  throw new Error('expected UploadChoiceError');
}

beforeEach(async () => {
  db = new SqliteD1Database(':memory:');
  db.applyMigrationsFromDir(migrationsDir);
  env = { DB: db as unknown as D1Database, LOCAL_STORAGE: 'true', R2_BUCKET: {} } as unknown as Env;
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO storage_routes (id, position, enabled, match_json, target_instance_ids, created_at, updated_at) VALUES " +
    "('rule-a', 1, 1, '{}', '[\"default-telegram\"]', ?, ?)," +
    "('rule-b', 2, 1, '{}', '[\"default-r2\"]', ?, ?)," +
    "('rule-off', 3, 0, '{}', '[\"default-r2\"]', ?, ?)"
  ).bind(now, now, now, now, now, now).run();
});

describe('upload choice parsing (legacy compatibility)', () => {
  it('treats missing / auto as automatic', () => {
    expect(parseUploadChoice({})).toEqual({ kind: 'auto' });
    expect(parseUploadChoice({ driver: 'auto' })).toEqual({ kind: 'auto' });
    expect(parseUploadChoice({ uploadChoice: 'auto', driver: 'r2' })).toEqual({ kind: 'auto' });
  });
  it('maps legacy driver types and new encodings', () => {
    expect(parseUploadChoice({ driver: 'telegram' })).toEqual({ kind: 'driverType', driver: 'telegram' });
    expect(parseUploadChoice({ storageId: 'default-r2' })).toEqual({ kind: 'storage', storageId: 'default-r2' });
    expect(parseUploadChoice({ uploadChoice: 'rule:rule-a' })).toEqual({ kind: 'rule', ruleId: 'rule-a' });
    expect(parseUploadChoice({ uploadChoice: 'storage:default-r2' })).toEqual({ kind: 'storage', storageId: 'default-r2' });
    expect(parseUploadChoice({ routeId: 'rule-b' })).toEqual({ kind: 'rule', ruleId: 'rule-b' });
  });
});

describe('upload choice enforcement', () => {
  it('defaults: both switches off, nothing selectable', async () => {
    const s = await getUploadChoiceSettings(env.DB);
    expect(s).toEqual({ allowRuleSelection: false, allowDriverSelection: false, defaultChoice: 'auto' });
    const cols = await env.DB.prepare('SELECT frontend_selectable FROM storage_instances').all<{ frontend_selectable: number }>();
    expect(cols.results!.length).toBeGreaterThan(0);
    expect(cols.results!.every((r) => r.frontend_selectable === 0)).toBe(true);
  });

  it('auto is always allowed', async () => {
    expect(await enforceUploadChoice(env, {})).toEqual({ requested: 'auto' });
    expect(await enforceUploadChoice(env, { uploadChoice: 'auto' })).toEqual({ requested: 'auto' });
  });

  it('rejects explicit choices while switches are off (incl. legacy driver)', async () => {
    await env.DB.prepare('UPDATE storage_instances SET frontend_selectable = 1').run();
    await env.DB.prepare('UPDATE storage_routes SET frontend_selectable = 1').run();
    await expectChoiceError(enforceUploadChoice(env, { driver: 'r2' }), 403, 'UPLOAD_CHOICE_DISABLED');
    await expectChoiceError(enforceUploadChoice(env, { driver: 'telegram' }), 403, 'UPLOAD_CHOICE_DISABLED');
    await expectChoiceError(enforceUploadChoice(env, { uploadChoice: 'storage:default-r2' }), 403, 'UPLOAD_CHOICE_DISABLED');
    await expectChoiceError(enforceUploadChoice(env, { uploadChoice: 'rule:rule-a' }), 403, 'UPLOAD_CHOICE_DISABLED');
  });

  it('driver switch on: only selectable instances allowed; legacy r2/telegram map to defaults', async () => {
    await setSettings({ allowDriverSelection: true });
    await expectChoiceError(enforceUploadChoice(env, { driver: 'r2' }), 403, 'UPLOAD_CHOICE_NOT_ALLOWED');
    await env.DB.prepare("UPDATE storage_instances SET frontend_selectable = 1 WHERE id = 'default-r2'").run();
    expect(await enforceUploadChoice(env, { driver: 'r2' })).toEqual({ storageId: 'default-r2' });
    expect(await enforceUploadChoice(env, { driver: 'local' })).toEqual({ storageId: 'default-r2' });
    expect(await enforceUploadChoice(env, { uploadChoice: 'storage:default-r2' })).toEqual({ storageId: 'default-r2' });
    await expectChoiceError(enforceUploadChoice(env, { driver: 'telegram' }), 403, 'UPLOAD_CHOICE_NOT_ALLOWED');
    await expectChoiceError(enforceUploadChoice(env, { storageId: 'default-telegram' }), 403, 'UPLOAD_CHOICE_NOT_ALLOWED');
    await expectChoiceError(enforceUploadChoice(env, { driver: 'nope' }), 400, 'UPLOAD_CHOICE_INVALID');
    await env.DB.prepare('UPDATE storage_routes SET frontend_selectable = 1').run();
    await expectChoiceError(enforceUploadChoice(env, { uploadChoice: 'rule:rule-a' }), 403, 'UPLOAD_CHOICE_DISABLED');
  });

  it('rule switch on: only selectable enabled rules allowed', async () => {
    await setSettings({ allowRuleSelection: true });
    await expectChoiceError(enforceUploadChoice(env, { uploadChoice: 'rule:rule-a' }), 403, 'UPLOAD_CHOICE_NOT_ALLOWED');
    await env.DB.prepare("UPDATE storage_routes SET frontend_selectable = 1 WHERE id IN ('rule-a','rule-off')").run();
    expect(await enforceUploadChoice(env, { uploadChoice: 'rule:rule-a' })).toEqual({ routeId: 'rule-a', requested: 'auto' });
    await expectChoiceError(enforceUploadChoice(env, { uploadChoice: 'rule:rule-b' }), 403, 'UPLOAD_CHOICE_NOT_ALLOWED');
    await expectChoiceError(enforceUploadChoice(env, { uploadChoice: 'rule:rule-off' }), 403, 'UPLOAD_CHOICE_NOT_ALLOWED');
    await expectChoiceError(enforceUploadChoice(env, { uploadChoice: 'rule:missing' }), 403, 'UPLOAD_CHOICE_NOT_ALLOWED');
    await expectChoiceError(enforceUploadChoice(env, { driver: 'r2' }), 403, 'UPLOAD_CHOICE_DISABLED');
  });
});

describe('public upload options filtering', () => {
  it('returns no options when both switches are off', async () => {
    await env.DB.prepare('UPDATE storage_instances SET frontend_selectable = 1').run();
    await env.DB.prepare('UPDATE storage_routes SET frontend_selectable = 1').run();
    const o = await buildPublicUploadOptions(env);
    expect(o.options).toEqual([]);
    expect(o.defaultChoice).toBe('auto');
  });

  it('lists only selectable rules/drivers with labels, hints and availability', async () => {
    await setSettings({ allowRuleSelection: true, allowDriverSelection: true, defaultChoice: 'storage:default-telegram' });
    await env.DB.prepare("UPDATE storage_instances SET frontend_selectable = 1, frontend_label = 'R2 主存储' WHERE id = 'default-r2'").run();
    await env.DB.prepare("UPDATE storage_instances SET frontend_selectable = 1, health_status = 'unhealthy' WHERE id = 'default-telegram'").run();
    await env.DB.prepare("UPDATE storage_routes SET frontend_selectable = 1, frontend_label = '大文件走 TG', frontend_description = '说明文字' WHERE id = 'rule-a'").run();
    await env.DB.prepare("UPDATE storage_routes SET frontend_selectable = 1 WHERE id = 'rule-off'").run();
    const o = await buildPublicUploadOptions(env);
    const values = o.options.map((x) => x.value).sort();
    expect(values).toEqual(['rule:rule-a', 'storage:default-r2', 'storage:default-telegram']);
    const rule = o.options.find((x) => x.value === 'rule:rule-a')!;
    expect(rule.label).toBe('大文件走 TG');
    expect(rule.description).toBe('说明文字');
    const r2 = o.options.find((x) => x.value === 'storage:default-r2')!;
    expect(r2.label).toBe('R2 主存储');
    expect(r2.available).toBe(true);
    expect('maxFileBytes' in r2).toBe(true);
    const tg = o.options.find((x) => x.value === 'storage:default-telegram')!;
    expect(tg.available).toBe(false);
    expect(tg.reason).toMatch(/健康/);
    expect(o.defaultChoice).toBe('storage:default-telegram');
    await setSettings({ defaultChoice: 'storage:missing' });
    expect((await buildPublicUploadOptions(env)).defaultChoice).toBe('auto');
    const json = JSON.stringify(o);
    expect(json).not.toMatch(/secret|token|config_json|secret_refs/i);
  });

  it('rule-only switch hides drivers and vice versa', async () => {
    await env.DB.prepare('UPDATE storage_instances SET frontend_selectable = 1').run();
    await env.DB.prepare("UPDATE storage_routes SET frontend_selectable = 1 WHERE id = 'rule-b'").run();
    await setSettings({ allowRuleSelection: true, allowDriverSelection: false });
    expect((await buildPublicUploadOptions(env)).options.map((x) => x.kind)).toEqual(['rule']);
    await setSettings({ allowRuleSelection: false, allowDriverSelection: true });
    expect((await buildPublicUploadOptions(env)).options.every((x) => x.kind === 'storage')).toBe(true);
  });

  it('disabled instance is reported unavailable', async () => {
    await setSettings({ allowDriverSelection: true });
    await env.DB.prepare("UPDATE storage_instances SET frontend_selectable = 1, enabled = 0 WHERE id = 'default-r2'").run();
    const o = await buildPublicUploadOptions(env);
    expect(o.options[0]!.available).toBe(false);
    expect(o.options[0]!.reason).toMatch(/停用/);
  });
});
