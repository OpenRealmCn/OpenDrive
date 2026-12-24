import type { AlertConfig, AuditLogItem, AuditLogListResult, BackupListResult } from '@shared/types';
import { Hono } from 'hono';
import type { Env } from '../env';
import { requireAdmin } from '../middleware/auth';
import {
  audit,
  formatAuditLogsCsv,
  getAuditRetentionDays,
  setAuditRetentionDays,
} from '../utils/audit';
import {
  BACKUP_PREFIX,
  createDatabaseBackup,
  getBackupRetentionCount,
  isValidBackupName,
  listDatabaseBackups,
  restoreDatabaseFromR2,
  setBackupRetentionCount,
} from '../utils/backup';
import {
  checkAndNotifyQuotas,
  getAlertConfig,
  notifyBackupFailure,
  saveAlertConfig,
  sendTestNotification,
} from '../utils/notify';
import { jsonError, jsonOk } from '../utils/range';

export const opsRoutes = new Hono<{ Bindings: Env }>();
opsRoutes.use('*', requireAdmin);

// ============================================================
// Audit Logs: /api/admin/audit-logs
// ============================================================

function buildAuditWhereClause(params: {
  action?: string;
  from?: string;
  to?: string;
}): { whereSql: string; bindings: unknown[] } {
  const clauses: string[] = [];
  const bindings: unknown[] = [];

  if (params.action && params.action.trim()) {
    const act = params.action.trim();
    if (act.endsWith('*')) {
      clauses.push('action LIKE ?');
      bindings.push(`${act.slice(0, -1)}%`);
    } else {
      clauses.push('action = ?');
      bindings.push(act);
    }
  }
  if (params.from) {
    const ms = Number(params.from);
    const parsed = Number.isFinite(ms) ? ms : Date.parse(params.from);
    if (Number.isFinite(parsed)) {
      clauses.push('created_at >= ?');
      bindings.push(parsed);
    }
  }
  if (params.to) {
    const ms = Number(params.to);
    const parsed = Number.isFinite(ms) ? ms : Date.parse(params.to);
    if (Number.isFinite(parsed)) {
      clauses.push('created_at <= ?');
      bindings.push(parsed);
    }
  }

  return {
    whereSql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
    bindings,
  };
}

opsRoutes.get('/audit-logs', async (c) => {
  const action = c.req.query('action');
  const from = c.req.query('from');
  const to = c.req.query('to');
  const pageRaw = Number(c.req.query('page') || '1');
  const limitRaw = Number(c.req.query('limit') || '50');
  const page = Number.isFinite(pageRaw) && pageRaw >= 1 ? Math.floor(pageRaw) : 1;
  const limit = Number.isFinite(limitRaw) && limitRaw >= 1 ? Math.min(200, Math.floor(limitRaw)) : 50;
  const offset = (page - 1) * limit;

  const { whereSql, bindings } = buildAuditWhereClause({ action, from, to });

  const [countRow, rows, retentionDays] = await Promise.all([
    c.env.DB.prepare(`SELECT COUNT(*) AS cnt FROM audit_logs ${whereSql}`)
      .bind(...bindings)
      .first<{ cnt: number }>(),
    c.env.DB.prepare(
      `SELECT id, action, target, meta, ip, user_agent, created_at
       FROM audit_logs ${whereSql}
       ORDER BY created_at DESC
       LIMIT ? OFFSET ?`
    )
      .bind(...bindings, limit, offset)
      .all<{
        id: string;
        action: string;
        target: string | null;
        meta: string | null;
        ip: string | null;
        user_agent: string | null;
        created_at: number;
      }>(),
    getAuditRetentionDays(c.env.DB),
  ]);

  const items: AuditLogItem[] = (rows.results ?? []).map((r) => {
    let parsedMeta: Record<string, unknown> | null = null;
    if (r.meta) {
      try {
        parsedMeta = JSON.parse(r.meta) as Record<string, unknown>;
      } catch {
        parsedMeta = { raw: r.meta };
      }
    }
    return {
      id: r.id,
      action: r.action,
      target: r.target,
      meta: parsedMeta,
      ip: r.ip,
      userAgent: r.user_agent,
      createdAt: r.created_at,
    };
  });

  const result: AuditLogListResult = {
    items,
    total: Number(countRow?.cnt ?? 0),
    page,
    limit,
    retentionDays,
  };
  return jsonOk(c, result);
});

opsRoutes.get('/audit-logs/export', async (c) => {
  const action = c.req.query('action');
  const from = c.req.query('from');
  const to = c.req.query('to');
  const { whereSql, bindings } = buildAuditWhereClause({ action, from, to });

  const rows = await c.env.DB.prepare(
    `SELECT id, action, target, meta, ip, user_agent, created_at
     FROM audit_logs ${whereSql}
     ORDER BY created_at DESC
     LIMIT 10000`
  )
    .bind(...bindings)
    .all<{
      id: string;
      action: string;
      target: string | null;
      meta: string | null;
      ip: string | null;
      user_agent: string | null;
      created_at: number;
    }>();

  const csv = formatAuditLogsCsv(rows.results ?? []);
  return new Response(csv, {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="opendrive-audit-logs.csv"',
      'Cache-Control': 'no-store',
    },
  });
});

opsRoutes.patch('/audit-logs/config', async (c) => {
  const body = (await c.req.json().catch(() => null)) as { retentionDays?: number } | null;
  if (typeof body?.retentionDays !== 'number' || !Number.isFinite(body.retentionDays)) {
    return jsonError(c, 'INVALID_INPUT', '请输入有效的保留天数（1~3650）', 400);
  }
  const retentionDays = await setAuditRetentionDays(c.env.DB, body.retentionDays);
  await audit(c, 'settings.update', 'audit_retention_days', { retentionDays });
  return jsonOk(c, { retentionDays });
});

// ============================================================
// Database Backups: /api/admin/backups
// ============================================================

opsRoutes.get('/backups', async (c) => {
  const [backups, retentionCount] = await Promise.all([
    listDatabaseBackups(c.env.R2_BUCKET),
    getBackupRetentionCount(c.env.DB),
  ]);
  const result: BackupListResult = { backups, retentionCount };
  return jsonOk(c, result);
});

opsRoutes.post('/backups', async (c) => {
  try {
    const res = await createDatabaseBackup(c.env);
    await audit(c, 'backup.create', res.backup.name, {
      size: res.backup.size,
      rowCount: res.backup.rowCount,
      pruned: res.pruned,
    });
    return jsonOk(c, res, 201);
  } catch (err) {
    const msg = err instanceof Error ? err.message : '备份创建失败';
    await notifyBackupFailure(c.env, msg).catch(() => {});
    return jsonError(c, 'BACKUP_FAILED', `备份失败: ${msg}`, 500);
  }
});

opsRoutes.patch('/backups/config', async (c) => {
  const body = (await c.req.json().catch(() => null)) as { retentionCount?: number } | null;
  if (typeof body?.retentionCount !== 'number' || !Number.isFinite(body.retentionCount)) {
    return jsonError(c, 'INVALID_INPUT', '请输入有效的保留份数（1~365）', 400);
  }
  const retentionCount = await setBackupRetentionCount(c.env.DB, body.retentionCount);
  await audit(c, 'settings.update', 'backup_retention_count', { retentionCount });
  return jsonOk(c, { retentionCount });
});

opsRoutes.get('/backups/:name/download', async (c) => {
  const name = c.req.param('name');
  if (!isValidBackupName(name)) {
    return jsonError(c, 'INVALID_INPUT', '无效的备份文件名', 400);
  }
  const obj = await c.env.R2_BUCKET.get(`${BACKUP_PREFIX}${name}`);
  if (!obj) {
    return jsonError(c, 'NOT_FOUND', '备份文件不存在', 404);
  }
  return new Response(obj.body, {
    status: 200,
    headers: {
      'Content-Type': 'application/gzip',
      'Content-Disposition': `attachment; filename="${name}"`,
      'Content-Length': String(obj.size),
      'Cache-Control': 'no-store',
    },
  });
});

opsRoutes.post('/backups/:name/restore', async (c) => {
  const name = c.req.param('name');
  if (!isValidBackupName(name)) {
    return jsonError(c, 'INVALID_INPUT', '无效的备份文件名', 400);
  }
  const body = (await c.req.json().catch(() => null)) as { confirm?: string } | null;
  if (body?.confirm !== 'RESTORE') {
    return jsonError(c, 'CONFIRMATION_REQUIRED', '恢复操作需要明确确认（confirm: "RESTORE"）', 400);
  }

  try {
    const res = await restoreDatabaseFromR2(c.env, name);
    await audit(c, 'backup.restore', name, res);
    return jsonOk(c, { restored: true, name, ...res });
  } catch (err) {
    return jsonError(
      c,
      'RESTORE_FAILED',
      `恢复备份失败: ${err instanceof Error ? err.message : '未知错误'}`,
      400
    );
  }
});

opsRoutes.delete('/backups/:name', async (c) => {
  const name = c.req.param('name');
  if (!isValidBackupName(name)) {
    return jsonError(c, 'INVALID_INPUT', '无效的备份文件名', 400);
  }
  await c.env.R2_BUCKET.delete(`${BACKUP_PREFIX}${name}`);
  await audit(c, 'backup.delete', name);
  return jsonOk(c, { deleted: true, name });
});

// ============================================================
// Alert Notifications: /api/admin/alerts
// ============================================================

opsRoutes.get('/alerts/config', async (c) => {
  const config = await getAlertConfig(c.env.DB, c.env);
  return jsonOk(c, {
    config,
    hasBotToken: Boolean(c.env.TG_BOT_TOKEN?.trim() || c.env.TG_BOT_TOKENS?.trim()),
    defaultChannelIdConfigured: Boolean(c.env.TG_CHANNEL_ID?.trim()),
  });
});

opsRoutes.patch('/alerts/config', async (c) => {
  const body = (await c.req.json().catch(() => null)) as Partial<AlertConfig> | null;
  if (!body || typeof body !== 'object') {
    return jsonError(c, 'INVALID_INPUT', '请提供告警配置', 400);
  }
  const config = await saveAlertConfig(c.env.DB, body, c.env);
  await audit(c, 'settings.update', 'alert_config', {
    enabled: config.enabled,
    quotaWarningPercent: config.quotaWarningPercent,
    quotaCriticalPercent: config.quotaCriticalPercent,
  });
  return jsonOk(c, { config });
});

opsRoutes.post('/alerts/test', async (c) => {
  const body = (await c.req.json().catch(() => null)) as { chatId?: string } | null;
  const res = await sendTestNotification(c.env, body?.chatId);
  if (!res.ok) {
    return jsonError(c, 'ALERT_SEND_FAILED', res.error || '测试通知发送失败', 400);
  }
  await audit(c, 'alerts.test', res.chatId ?? null);
  return jsonOk(c, { sent: true, chatId: res.chatId });
});

opsRoutes.post('/alerts/check-quotas', async (c) => {
  const res = await checkAndNotifyQuotas(c.env);
  return jsonOk(c, res);
});
