import { buildPublicUploadOptions } from './drivers/uploadChoice';
import { requireAdmin } from './middleware/auth';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { cleanupExpiredUploads } from './cron/cleanup';
import type { Env } from './env';
import { quotaGuard } from './middleware/quotaGuard';
import { apiRateLimit } from './middleware/rateLimit';
import { adminRoutes } from './routes/admin';
import { storageAdminRoutes } from './routes/storages';
import { authRoutes } from './routes/auth';
import { downloadRoutes } from './routes/download';
import { cdnOriginRoutes } from './routes/cdnOrigin';
import { fileRoutes } from './routes/files';
import { folderRoutes } from './routes/folders';
import { opsRoutes } from './routes/ops';
import { securityRoutes } from './routes/security';
import { adminShareRoutes, publicShareRoutes } from './routes/shares';
import { offlineRoutes } from './routes/offline';
import { uploadRoutes } from './routes/uploads';
import { webdavRoutes } from './routes/webdav';
import { webdavAdminRoutes } from './routes/webdavAdmin';
import { resumeStalledOfflineJobs } from './utils/offline';
import {
  filterAvailableEndpoints,
  getConfiguredEndpoints,
  getMonthlyQuota,
  getSiteConfig,
  getUploadConfig,
} from './utils/quota';
import { cleanupOldAuditLogs } from './utils/audit';
import { createDatabaseBackup } from './utils/backup';
import { checkAndNotifyQuotas, notifyBackupFailure } from './utils/notify';
import { jsonError, jsonOk, redactSensitiveError } from './utils/range';

export const app = new Hono<{ Bindings: Env }>();
export { cleanupExpiredUploads, cleanupOldAuditLogs, createDatabaseBackup, checkAndNotifyQuotas };

export async function runDailyBackupJob(env: Env): Promise<{ ok: boolean; name?: string; error?: string }> {
  try {
    const res = await createDatabaseBackup(env);
    return { ok: true, name: res.backup.name };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await notifyBackupFailure(env, msg).catch(() => {});
    return { ok: false, error: msg };
  }
}

// Strict CORS anchored to APP_ORIGIN (supports localhost during local dev)
app.use('*', async (c, next) => {
  if (c.req.path === '/dav' || c.req.path.startsWith('/dav/')) {
    return next();
  }
  const configuredOrigin = (c.env.APP_ORIGIN || '').replace(/\/+$/, '');
  const middleware = cors({
    origin: (origin) => {
      if (!origin) return configuredOrigin || '*';
      const clean = origin.replace(/\/+$/, '');
      if (configuredOrigin && clean === configuredOrigin) return origin;
      if (clean.startsWith('http://localhost:') || clean.startsWith('http://127.0.0.1:')) {
        return origin;
      }
      return '';
    },
    credentials: true,
    allowMethods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Range', 'X-Chunk-Sha256', 'X-Share-Token'],
    exposeHeaders: [
      'Content-Length',
      'Content-Range',
      'Content-Disposition',
      'ETag',
      'Retry-After',
      'X-OpenDrive-Windowed',
      'X-OpenDrive-Quota-Warning',
    ],
    maxAge: 600,
  });
  return middleware(c, next);
});

// Lightweight health & latency probe — NEVER touches D1
app.get('/api/health', (c) => {
  c.header('Cache-Control', 'no-store');
  return jsonOk(c, { status: 'ok', ts: Date.now() });
});

// Rate limit and quota circuit breaker on all other /api routes
app.use('/api/*', apiRateLimit);
app.use('/api/*', quotaGuard);

// Dynamic download endpoint list (filtered by 80% monthly CDN quota)
app.get('/api/config/endpoints', async (c) => {
  const [endpoints, monthly] = await Promise.all([
    getConfiguredEndpoints(c.env),
    getMonthlyQuota(c.env.DB),
  ]);
  const available = filterAvailableEndpoints(endpoints, monthly.cdnEgressBytes).map((ep) => ({
    id: ep.id,
    name: ep.name,
    baseUrl: ep.baseUrl,
    enabled: ep.enabled,
    priority: ep.priority,
    monthlyQuotaBytes: ep.monthlyQuotaBytes,
    isCdn: ep.isCdn,
    type: ep.type || 'direct',
  }));
  return jsonOk(c, { endpoints: available });
});

// Public non-sensitive site appearance & UX defaults
app.get('/api/config/upload-options', requireAdmin, async (c) => {
  return jsonOk(c, await buildPublicUploadOptions(c.env));
});

app.get('/api/config/site', async (c) => {
  const [siteConfig, uploadConfig] = await Promise.all([
    getSiteConfig(c.env.DB),
    getUploadConfig(c.env.DB),
  ]);
  return jsonOk(c, { siteConfig, uploadConfig });
});

// Mount control plane routes
app.route('/api/auth', authRoutes);
app.route('/api/folders', folderRoutes);
app.route('/api/files', fileRoutes);
app.route('/api/uploads', uploadRoutes);
app.route('/api/shares', adminShareRoutes);
app.route('/api/s', publicShareRoutes);
app.route('/api/admin/webdav', webdavAdminRoutes);
app.route('/api/admin/security', securityRoutes);
app.route('/api/admin/storages', storageAdminRoutes);
app.route('/api/admin', opsRoutes);
app.route('/api/admin', adminRoutes);
app.route('/api/offline', offlineRoutes);

// Mount data plane download routes (enforce Worker daily hard circuit breaker)
app.use('/d/*', quotaGuard);
app.route('/d', downloadRoutes);
app.use('/c/*', quotaGuard);
app.route('/c', cdnOriginRoutes);

// Mount WebDAV (RFC 4918)
app.use('/dav', quotaGuard);
app.use('/dav/*', quotaGuard);
app.route('/dav', webdavRoutes);

app.notFound((c) => jsonError(c, 'NOT_FOUND', '接口不存在', 404));

app.onError((err, c) => {
  console.error('Unhandled worker error:', redactSensitiveError(err));
  return jsonError(c, 'INTERNAL_ERROR', '服务器内部错误', 500);
});

export default {
  fetch: app.fetch,
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    if (controller.cron === '0 19 * * *') {
      ctx.waitUntil(
        (async () => {
          const [backupRes, auditDeleted, quotaAlerts] = await Promise.all([
            runDailyBackupJob(env),
            cleanupOldAuditLogs(env.DB).catch(() => 0),
            checkAndNotifyQuotas(env).catch(() => ({ checked: 0, sent: 0 })),
          ]);
          console.log(
            'OpenDrive daily cron summary:',
            JSON.stringify({ backupRes, auditDeleted, quotaAlerts })
          );
        })()
      );
      return;
    }

    ctx.waitUntil(
      (async () => {
        const [summary, offlineSummary, auditDeleted, quotaAlerts] = await Promise.all([
          cleanupExpiredUploads(env),
          resumeStalledOfflineJobs(env).catch(() => ({ resumed: 0, errors: 0 })),
          cleanupOldAuditLogs(env.DB).catch(() => 0),
          checkAndNotifyQuotas(env).catch(() => ({ checked: 0, sent: 0 })),
        ]);
        // Also prune expired WebAuthn challenges
        await env.DB.prepare('DELETE FROM webauthn_challenges WHERE expires_at < ?')
          .bind(Date.now())
          .run()
          .catch(() => {});
        console.log(
          'OpenDrive cleanup summary:',
          JSON.stringify({ ...summary, offlineSummary, auditDeleted, quotaAlerts })
        );
      })()
    );
  },
};
