import type { Context } from 'hono';
import type { Env } from '../env';
import { getClientIp } from '../middleware/auth';
import { getSetting, setSetting } from './quota';

export const DEFAULT_AUDIT_RETENTION_DAYS = 90;

export interface AuditDirectInput {
  action: string;
  target?: string | null;
  meta?: Record<string, unknown> | null;
  ip?: string | null;
  userAgent?: string | null;
}

/**
 * Reusable audit helper exported for all routes (including other feature lines like WebDAV / offline download).
 * Never throws so auditing never breaks user requests.
 */
export async function audit(
  c: Context<{ Bindings: Env }>,
  action: string,
  target?: string | null,
  meta?: Record<string, unknown> | null
): Promise<void> {
  try {
    const ip = getClientIp(c);
    const userAgent = (c.req.header('User-Agent') || '').slice(0, 512) || null;
    await auditDirect(c.env.DB, {
      action,
      target: target ?? null,
      meta: meta ?? null,
      ip,
      userAgent,
    });
  } catch {
    // Ignore audit write errors
  }
}

export async function auditDirect(db: D1Database, input: AuditDirectInput): Promise<void> {
  try {
    const id = crypto.randomUUID();
    const now = Date.now();
    const metaJson = input.meta ? JSON.stringify(input.meta) : null;
    await db
      .prepare(
        `INSERT INTO audit_logs (id, action, target, meta, ip, user_agent, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        id,
        input.action,
        input.target ?? null,
        metaJson,
        input.ip ?? null,
        input.userAgent ?? null,
        now
      )
      .run();
  } catch {
    // Ignore audit write errors
  }
}

export async function getAuditRetentionDays(db: D1Database): Promise<number> {
  const saved = await getSetting<number | null>(db, 'audit_retention_days', null);
  if (typeof saved === 'number' && Number.isFinite(saved) && saved >= 1 && saved <= 3650) {
    return Math.floor(saved);
  }
  return DEFAULT_AUDIT_RETENTION_DAYS;
}

export async function setAuditRetentionDays(db: D1Database, days: number): Promise<number> {
  const clamped = Math.max(1, Math.min(3650, Math.floor(days)));
  await setSetting(db, 'audit_retention_days', clamped);
  return clamped;
}

export async function cleanupOldAuditLogs(db: D1Database, nowMs = Date.now()): Promise<number> {
  const retentionDays = await getAuditRetentionDays(db);
  const cutoff = nowMs - retentionDays * 86_400_000;
  const res = await db
    .prepare('DELETE FROM audit_logs WHERE created_at < ?')
    .bind(cutoff)
    .run();
  return Number(res.meta.changes ?? 0);
}

export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (str.includes('"') || str.includes(',') || str.includes('\n') || str.includes('\r')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function formatAuditLogsCsv(
  rows: Array<{
    id: string;
    created_at: number;
    action: string;
    target: string | null;
    ip: string | null;
    user_agent: string | null;
    meta: string | null;
  }>
): string {
  const header = ['时间(ISO)', '操作', '目标', 'IP', 'User-Agent', '详情', 'ID'].join(',');
  const lines = rows.map((r) =>
    [
      new Date(r.created_at).toISOString(),
      r.action,
      r.target ?? '',
      r.ip ?? '',
      r.user_agent ?? '',
      r.meta ?? '',
      r.id,
    ]
      .map(escapeCsvCell)
      .join(',')
  );
  return '\uFEFF' + [header, ...lines].join('\r\n');
}
