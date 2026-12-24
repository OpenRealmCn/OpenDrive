import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { cleanupExpiredUploads } from './cron/cleanup';
import type { Env } from './env';
import { quotaGuard } from './middleware/quotaGuard';
import { apiRateLimit } from './middleware/rateLimit';
import { adminRoutes } from './routes/admin';
import { authRoutes } from './routes/auth';
import { downloadRoutes } from './routes/download';
import { fileRoutes } from './routes/files';
import { folderRoutes } from './routes/folders';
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
import { jsonError, jsonOk, redactSensitiveError } from './utils/range';

export const app = new Hono<{ Bindings: Env }>();
export { cleanupExpiredUploads };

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
    allowHeaders: ['Content-Type', 'Range', 'X-Chunk-Sha256'],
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
  const available = filterAvailableEndpoints(endpoints, monthly.cdnEgressBytes);
  return jsonOk(c, { endpoints: available });
});

// Public non-sensitive site appearance & UX defaults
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
app.route('/api/admin', adminRoutes);
app.route('/api/offline', offlineRoutes);

// Mount data plane download route (enforce Worker daily hard circuit breaker)
app.use('/d/*', quotaGuard);
app.route('/d', downloadRoutes);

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
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(
      Promise.all([
        cleanupExpiredUploads(env).then((summary) => {
          console.log('OpenDrive cleanup summary:', JSON.stringify(summary));
        }),
        resumeStalledOfflineJobs(env).then((summary) => {
          console.log('OpenDrive offline resume summary:', JSON.stringify(summary));
        }),
      ])
    );
  },
};
