import type {
  DriverId,
  StorageHealthStatus,
  StorageInstancePublic,
  StorageRouteMatch,
  StorageRouteRule,
} from '@shared/types';
import type { Env } from '../env';
import { isTruthyEnv } from '../env';
import { DRIVER_REGISTRY } from './registry';
import {
  deleteInstanceSecrets,
  describeSecretStatus,
  parseSecretRefs,
  saveEncryptedSecret,
  type SecretRef,
} from './secrets';
import type { StorageInstanceRow } from './types';

export const BUILTIN_INSTANCE_IDS = new Set(['default-r2', 'default-telegram']);

export function parseInstanceConfig(json: string | null | undefined): Record<string, unknown> {
  if (!json) return {};
  try {
    const parsed = JSON.parse(json) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export async function listStorageInstanceRows(db: D1Database): Promise<StorageInstanceRow[]> {
  try {
    const res = await db
      .prepare('SELECT * FROM storage_instances ORDER BY priority ASC, created_at ASC')
      .all<StorageInstanceRow>();
    return res.results ?? [];
  } catch {
    // Graceful fallback if 0005 migration not yet applied in an old unit test
    return [];
  }
}

export async function getStorageInstanceRow(
  db: D1Database,
  id: string
): Promise<StorageInstanceRow | null> {
  try {
    const row = await db
      .prepare('SELECT * FROM storage_instances WHERE id = ?')
      .bind(id)
      .first<StorageInstanceRow>();
    return row ?? null;
  } catch {
    return null;
  }
}

export function synthesizeBuiltinRow(env: Env, id: string): StorageInstanceRow | null {
  const now = Date.now();
  if (id === 'default-r2' || id === 'default-local') {
    const isLocal = isTruthyEnv(env.LOCAL_STORAGE);
    return {
      id: 'default-r2',
      type: isLocal ? 'local' : 'r2',
      name: isLocal ? '本地磁盘存储' : 'Cloudflare R2',
      enabled: 1,
      read_only: 0,
      priority: 10,
      config_json: '{}',
      secret_refs_json: '{"kind":"binding"}',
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
  if (id === 'default-telegram') {
    return {
      id: 'default-telegram',
      type: 'telegram',
      name: 'Telegram 频道',
      enabled: isTruthyEnv(env.TG_ENABLED) ? 1 : 0,
      read_only: 0,
      priority: 20,
      config_json: '{}',
      secret_refs_json: '{"kind":"env"}',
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
  return null;
}

export async function getStorageUsageMap(
  db: D1Database
): Promise<Map<string, { usedBytes: number; fileCount: number }>> {
  const map = new Map<string, { usedBytes: number; fileCount: number }>();
  try {
    const rows = await db
      .prepare(
        `SELECT
           COALESCE(storage_id, CASE driver WHEN 'r2' THEN 'default-r2' WHEN 'telegram' THEN 'default-telegram' ELSE 'default-' || driver END) AS sid,
           COUNT(*) AS cnt,
           COALESCE(SUM(CASE WHEN content_ref_id IS NULL THEN size ELSE 0 END), 0) AS bytes
         FROM files
         WHERE deleted_at IS NULL AND status IN ('uploading', 'ready')
         GROUP BY sid`
      )
      .all<{ sid: string; cnt: number; bytes: number }>();
    for (const r of rows.results ?? []) {
      map.set(r.sid, { usedBytes: Number(r.bytes ?? 0), fileCount: Number(r.cnt ?? 0) });
    }
  } catch {
    // Fallback if storage_id column doesn't exist yet
  }
  return map;
}

export async function toPublicStorageInstance(
  env: Env,
  row: StorageInstanceRow,
  usageMap?: Map<string, { usedBytes: number; fileCount: number }>
): Promise<StorageInstancePublic> {
  const effectiveType: DriverId =
    row.id === 'default-r2' && isTruthyEnv(env.LOCAL_STORAGE) ? 'local' : row.type;
  const entry = DRIVER_REGISTRY[effectiveType];
  const secretSpecs = entry?.secretFields ?? [];
  const secretStatus = await describeSecretStatus(env, row.id, row.secret_refs_json, secretSpecs);
  const usage = usageMap?.get(row.id);

  return {
    id: row.id,
    type: effectiveType,
    name: row.id === 'default-r2' && isTruthyEnv(env.LOCAL_STORAGE) && row.name === 'Cloudflare R2'
      ? '本地磁盘存储'
      : row.name,
    enabled: row.enabled === 1,
    readOnly: row.read_only === 1,
    priority: row.priority,
    config: parseInstanceConfig(row.config_json),
    secretStatus,
    capacityBytes: row.capacity_bytes,
    hardLimitBytes: row.hard_limit_bytes,
    maxFileBytes: row.max_file_bytes,
    usedBytes: usage ? usage.usedBytes : Number(row.used_bytes_cached ?? 0),
    fileCount: usage ? usage.fileCount : Number(row.object_count_cached ?? 0),
    healthStatus: row.health_status,
    healthMessage: row.health_message,
    healthCheckedAt: row.health_checked_at,
    isBuiltin: BUILTIN_INSTANCE_IDS.has(row.id),
    frontendSelectable: (row as StorageInstanceRow & { frontend_selectable?: number | null }).frontend_selectable === 1,
    frontendLabel: (row as StorageInstanceRow & { frontend_label?: string | null }).frontend_label ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface SecretInputSpec {
  mode: 'env' | 'enc' | 'keep';
  envName?: string;
  value?: string;
}

export async function saveStorageInstance(
  env: Env,
  input: {
    id?: string;
    type: DriverId;
    name: string;
    enabled?: boolean;
    readOnly?: boolean;
    priority?: number;
    config?: Record<string, unknown>;
    secrets?: Record<string, SecretInputSpec>;
    capacityBytes?: number | null;
    hardLimitBytes?: number | null;
    maxFileBytes?: number | null;
  }
): Promise<StorageInstanceRow> {
  const now = Date.now();
  const existing = input.id ? await getStorageInstanceRow(env.DB, input.id) : null;
  const id = existing?.id || input.id || crypto.randomUUID();
  const refs: Record<string, SecretRef> = existing ? parseSecretRefs(existing.secret_refs_json) : {};

  if (input.secrets) {
    for (const [field, spec] of Object.entries(input.secrets)) {
      if (spec.mode === 'keep') continue;
      if (spec.mode === 'env' && spec.envName?.trim()) {
        refs[field] = { kind: 'env', name: spec.envName.trim() };
      } else if (spec.mode === 'enc' && spec.value?.trim()) {
        const encId = await saveEncryptedSecret(env, id, field, spec.value.trim());
        refs[field] = { kind: 'enc', id: encId };
      }
    }
  }

  const configJson = JSON.stringify(input.config ?? (existing ? parseInstanceConfig(existing.config_json) : {}));
  const secretRefsJson = JSON.stringify(refs);
  const enabled = (input.enabled ?? (existing ? existing.enabled === 1 : true)) ? 1 : 0;
  const readOnly = (input.readOnly ?? (existing ? existing.read_only === 1 : false)) ? 1 : 0;
  const priority = input.priority ?? existing?.priority ?? 100;
  const capacityBytes =
    input.capacityBytes !== undefined ? input.capacityBytes : (existing?.capacity_bytes ?? null);
  const hardLimitBytes =
    input.hardLimitBytes !== undefined ? input.hardLimitBytes : (existing?.hard_limit_bytes ?? null);
  const maxFileBytes =
    input.maxFileBytes !== undefined ? input.maxFileBytes : (existing?.max_file_bytes ?? null);

  if (existing) {
    await env.DB.prepare(
      `UPDATE storage_instances
       SET name = ?, enabled = ?, read_only = ?, priority = ?, config_json = ?, secret_refs_json = ?,
           capacity_bytes = ?, hard_limit_bytes = ?, max_file_bytes = ?, updated_at = ?
       WHERE id = ?`
    )
      .bind(
        input.name,
        enabled,
        readOnly,
        priority,
        configJson,
        secretRefsJson,
        capacityBytes,
        hardLimitBytes,
        maxFileBytes,
        now,
        id
      )
      .run();
  } else {
    await env.DB.prepare(
      `INSERT INTO storage_instances (
         id, type, name, enabled, read_only, priority, config_json, secret_refs_json,
         capacity_bytes, hard_limit_bytes, max_file_bytes,
         used_bytes_cached, object_count_cached, health_status, created_at, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 'unknown', ?, ?)`
    )
      .bind(
        id,
        input.type,
        input.name,
        enabled,
        readOnly,
        priority,
        configJson,
        secretRefsJson,
        capacityBytes,
        hardLimitBytes,
        maxFileBytes,
        now,
        now
      )
      .run();
  }

  const saved = await getStorageInstanceRow(env.DB, id);
  if (!saved) throw new Error('保存存储实例失败');
  return saved;
}

export async function updateInstanceHealth(
  db: D1Database,
  id: string,
  status: StorageHealthStatus,
  message: string | null,
  usedBytes?: number,
  fileCount?: number
): Promise<void> {
  const now = Date.now();
  if (usedBytes !== undefined && fileCount !== undefined) {
    await db
      .prepare(
        `UPDATE storage_instances
         SET health_status = ?, health_message = ?, health_checked_at = ?,
             used_bytes_cached = ?, object_count_cached = ?, updated_at = ?
         WHERE id = ?`
      )
      .bind(status, message, now, usedBytes, fileCount, now, id)
      .run();
  } else {
    await db
      .prepare(
        `UPDATE storage_instances
         SET health_status = ?, health_message = ?, health_checked_at = ?, updated_at = ?
         WHERE id = ?`
      )
      .bind(status, message, now, now, id)
      .run();
  }
}

export async function deleteStorageInstance(
  db: D1Database,
  id: string
): Promise<{ deleted: boolean; reason?: string }> {
  if (BUILTIN_INSTANCE_IDS.has(id)) {
    return { deleted: false, reason: '内置默认存储实例不可删除，请改为禁用或只读' };
  }
  const refRow = await db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM files WHERE storage_id = ? AND deleted_at IS NULL`
    )
    .bind(id)
    .first<{ cnt: number }>();
  if (Number(refRow?.cnt ?? 0) > 0) {
    return {
      deleted: false,
      reason: `该存储实例下仍有 ${refRow?.cnt} 个活跃文件，请先删除文件或将实例设为只读`,
    };
  }
  await deleteInstanceSecrets(db, id);
  await db.prepare('DELETE FROM storage_instances WHERE id = ?').bind(id).run();
  return { deleted: true };
}

export async function listStorageRoutes(db: D1Database): Promise<StorageRouteRule[]> {
  try {
    const res = await db
      .prepare('SELECT * FROM storage_routes ORDER BY position ASC, created_at ASC')
      .all<{
        id: string;
        position: number;
        enabled: number;
        match_json: string;
        target_instance_ids: string;
        created_at: number;
        updated_at: number;
        frontend_selectable?: number | null;
        frontend_label?: string | null;
        frontend_description?: string | null;
      }>();
    return (res.results ?? []).map((r) => {
      let match: StorageRouteMatch & { name?: string } = {};
      let targets: string[] = [];
      try {
        match = JSON.parse(r.match_json) as StorageRouteMatch & { name?: string };
      } catch {
        match = {};
      }
      try {
        const parsed = JSON.parse(r.target_instance_ids);
        targets = Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
      } catch {
        targets = [];
      }
      const { name, ...pureMatch } = match;
      return {
        id: r.id,
        position: r.position,
        enabled: r.enabled === 1,
        name,
        match: pureMatch,
        targetInstanceIds: targets,
        frontendSelectable: r.frontend_selectable === 1,
        ...(r.frontend_label ? { frontendLabel: r.frontend_label } : {}),
        ...(r.frontend_description ? { frontendDescription: r.frontend_description } : {}),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      };
    });
  } catch {
    return [];
  }
}

export async function replaceStorageRoutes(
  db: D1Database,
  rules: Array<{
    id?: string;
    name?: string;
    enabled: boolean;
    match: StorageRouteMatch;
    targetInstanceIds: string[];
    frontendSelectable?: boolean;
    frontendLabel?: string;
    frontendDescription?: string;
  }>
): Promise<StorageRouteRule[]> {
  const now = Date.now();
  // Preserve frontend-selectable metadata for rules that are re-saved without those fields.
  const previous = new Map<string, StorageRouteRule>();
  for (const r of await listStorageRoutes(db)) previous.set(r.id, r);

  const stmts: D1PreparedStatement[] = [db.prepare('DELETE FROM storage_routes')];
  rules.forEach((rule, idx) => {
    const id = rule.id?.trim() || crypto.randomUUID();
    const prev = previous.get(id);
    const selectable = rule.frontendSelectable ?? prev?.frontendSelectable ?? false;
    const label = (rule.frontendLabel ?? prev?.frontendLabel ?? '').trim().slice(0, 60) || null;
    const description = (rule.frontendDescription ?? prev?.frontendDescription ?? '').trim().slice(0, 200) || null;
    const matchPayload = rule.name ? { ...rule.match, name: rule.name } : rule.match;
    stmts.push(
      db
        .prepare(
          `INSERT INTO storage_routes (id, position, enabled, match_json, target_instance_ids, frontend_selectable, frontend_label, frontend_description, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          id,
          idx + 1,
          rule.enabled ? 1 : 0,
          JSON.stringify(matchPayload),
          JSON.stringify(rule.targetInstanceIds),
          selectable ? 1 : 0,
          label,
          description,
          now,
          now
        )
    );
  });
  await db.batch(stmts);
  return listStorageRoutes(db);
}
