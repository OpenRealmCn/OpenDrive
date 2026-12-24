import type { BackupItem } from '@shared/types';
import type { Env } from '../env';
import { getSetting, setSetting } from './quota';

export const BACKUP_PREFIX = 'backups/';
export const DEFAULT_BACKUP_RETENTION_COUNT = 14;

/**
 * All OpenDrive tables in dependency-safe order for export & restore.
 */
export const BACKUP_TABLES = [
  'folders',
  'files',
  'file_chunks',
  'upload_sessions',
  'offline_jobs',
  'shares',
  'share_daily_stats',
  'share_visitors',
  'quota_daily',
  'settings',
  'passkeys',
  'totp_recovery_codes',
  'audit_logs',
  'alert_notifications',
  'storage_instances',
  'storage_routes',
  'storage_secrets',
] as const;

export type BackupTableName = (typeof BACKUP_TABLES)[number];

export interface BackupPayload {
  format: 'opendrive-d1-backup';
  version: 1;
  createdAt: string;
  tables: Record<string, Array<Record<string, unknown>>>;
}

export async function getBackupRetentionCount(db: D1Database): Promise<number> {
  const saved = await getSetting<number | null>(db, 'backup_retention_count', null);
  if (typeof saved === 'number' && Number.isFinite(saved) && saved >= 1 && saved <= 365) {
    return Math.floor(saved);
  }
  return DEFAULT_BACKUP_RETENTION_COUNT;
}

export async function setBackupRetentionCount(db: D1Database, count: number): Promise<number> {
  const clamped = Math.max(1, Math.min(365, Math.floor(count)));
  await setSetting(db, 'backup_retention_count', clamped);
  return clamped;
}

export async function gzipString(text: string): Promise<Uint8Array> {
  const input = new TextEncoder().encode(text);
  const stream = new Blob([input]).stream().pipeThrough(new CompressionStream('gzip'));
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

export async function gunzipToString(bytes: Uint8Array | ArrayBuffer): Promise<string> {
  const stream = new Blob([bytes instanceof Uint8Array ? new Uint8Array(bytes) : bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).text();
}

function formatBackupTimestamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
  );
}

export async function exportDatabasePayload(db: D1Database): Promise<{
  payload: BackupPayload;
  tableCount: number;
  rowCount: number;
}> {
  const tables: Record<string, Array<Record<string, unknown>>> = {};
  let rowCount = 0;
  let tableCount = 0;

  for (const table of BACKUP_TABLES) {
    try {
      const res = await db.prepare(`SELECT * FROM "${table}"`).all<Record<string, unknown>>();
      const rows = res.results ?? [];
      tables[table] = rows;
      rowCount += rows.length;
      tableCount++;
    } catch {
      // Table might not exist yet in older schema; skip safely
    }
  }

  return {
    payload: {
      format: 'opendrive-d1-backup',
      version: 1,
      createdAt: new Date().toISOString(),
      tables,
    },
    tableCount,
    rowCount,
  };
}

export function validateBackupPayload(raw: unknown): BackupPayload {
  if (!raw || typeof raw !== 'object') {
    throw new Error('备份文件格式无效：不是 JSON 对象');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.format !== 'opendrive-d1-backup' || obj.version !== 1) {
    throw new Error('备份文件格式或版本不受支持');
  }
  if (!obj.tables || typeof obj.tables !== 'object' || Array.isArray(obj.tables)) {
    throw new Error('备份文件缺少 tables 数据');
  }
  const allowed = new Set<string>(BACKUP_TABLES);
  const tablesObj = obj.tables as Record<string, unknown>;
  for (const [k, v] of Object.entries(tablesObj)) {
    if (!allowed.has(k)) {
      throw new Error(`备份包含未知数据表: ${k}`);
    }
    if (!Array.isArray(v)) {
      throw new Error(`数据表 ${k} 的内容格式无效`);
    }
  }
  return obj as unknown as BackupPayload;
}

export async function createDatabaseBackup(
  env: Env,
  now = new Date()
): Promise<{ backup: BackupItem; pruned: number }> {
  const { payload, tableCount, rowCount } = await exportDatabasePayload(env.DB);
  const json = JSON.stringify(payload);
  const gzBytes = await gzipString(json);

  const name = `opendrive-${formatBackupTimestamp(now)}.json.gz`;
  const key = `${BACKUP_PREFIX}${name}`;

  await env.R2_BUCKET.put(key, gzBytes, {
    httpMetadata: {
      contentType: 'application/gzip',
    },
    customMetadata: {
      createdAt: payload.createdAt,
      tableCount: String(tableCount),
      rowCount: String(rowCount),
    },
  });

  const retentionCount = await getBackupRetentionCount(env.DB);
  const pruned = await pruneOldBackups(env.R2_BUCKET, retentionCount);

  return {
    backup: {
      name,
      key,
      size: gzBytes.byteLength,
      uploadedAt: now.getTime(),
      tableCount,
      rowCount,
    },
    pruned,
  };
}

export async function listDatabaseBackups(bucket: R2Bucket): Promise<BackupItem[]> {
  const items: BackupItem[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 10; i++) {
    const listed = await bucket.list({ prefix: BACKUP_PREFIX, cursor, limit: 100 });
    for (const obj of listed.objects) {
      if (!obj.key.endsWith('.json.gz')) continue;
      const name = obj.key.slice(BACKUP_PREFIX.length);
      if (!name || name.includes('/')) continue;
      const meta = obj.customMetadata || {};
      items.push({
        name,
        key: obj.key,
        size: obj.size,
        uploadedAt: obj.uploaded ? obj.uploaded.getTime() : Date.now(),
        rowCount: meta.rowCount ? Number(meta.rowCount) : undefined,
        tableCount: meta.tableCount ? Number(meta.tableCount) : undefined,
      });
    }
    if (!listed.truncated || !listed.cursor) break;
    cursor = listed.cursor;
  }
  items.sort((a, b) => b.name.localeCompare(a.name));
  return items;
}

export async function pruneOldBackups(bucket: R2Bucket, keepCount: number): Promise<number> {
  const items = await listDatabaseBackups(bucket);
  if (items.length <= keepCount) return 0;
  const toDelete = items.slice(keepCount);
  let deleted = 0;
  for (const item of toDelete) {
    await bucket.delete(item.key);
    deleted++;
  }
  return deleted;
}

export function isValidBackupName(name: string): boolean {
  return /^opendrive-[0-9]{8}-[0-9]{4,6}.json.gz$/.test(name);
}

const VALID_COL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

export async function restoreDatabasePayload(
  db: D1Database,
  payload: BackupPayload
): Promise<{ restoredTables: number; restoredRows: number }> {
  const validated = validateBackupPayload(payload);
  const statements: D1PreparedStatement[] = [];
  let restoredTables = 0;
  let restoredRows = 0;

  // Clear existing tables in reverse order, then insert rows in forward order inside a single D1 batch transaction
  for (const table of [...BACKUP_TABLES].reverse()) {
    if (Object.prototype.hasOwnProperty.call(validated.tables, table)) {
      statements.push(db.prepare(`DELETE FROM "${table}"`));
    }
  }

  for (const table of BACKUP_TABLES) {
    const rows = validated.tables[table];
    if (!rows) continue;
    restoredTables++;
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const cols = Object.keys(row).filter((c) => VALID_COL_NAME.test(c));
      if (cols.length === 0) continue;
      const quotedCols = cols.map((c) => `"${c}"`).join(', ');
      const placeholders = cols.map(() => '?').join(', ');
      const values = cols.map((c) => (row as Record<string, unknown>)[c] ?? null);
      statements.push(
        db.prepare(`INSERT INTO "${table}" (${quotedCols}) VALUES (${placeholders})`).bind(...values)
      );
      restoredRows++;
    }
  }

  if (statements.length > 0) {
    await db.batch(statements);
  }

  return { restoredTables, restoredRows };
}

export async function restoreDatabaseFromR2(
  env: Env,
  name: string
): Promise<{ restoredTables: number; restoredRows: number }> {
  if (!isValidBackupName(name)) {
    throw new Error('无效的备份文件名');
  }
  const obj = await env.R2_BUCKET.get(`${BACKUP_PREFIX}${name}`);
  if (!obj) {
    throw new Error('备份文件不存在');
  }
  const buf = await obj.arrayBuffer();
  const jsonText = await gunzipToString(buf);
  const parsed = JSON.parse(jsonText) as unknown;
  const payload = validateBackupPayload(parsed);
  return restoreDatabasePayload(env.DB, payload);
}
