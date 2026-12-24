import type { WebDavUpdatePayload } from '@shared/types';
import { Hono } from 'hono';
import type { Env } from '../env';
import { requireAdmin } from '../middleware/auth';
import { audit } from '../utils/audit';
import { recordQuotaDelta } from '../utils/quota';
import { jsonError, jsonOk } from '../utils/range';
import {
  getStoredWebDavConfig,
  resetWebDavPassword,
  toPublicWebDavConfig,
  updateWebDavConfig,
} from '../utils/webdavAuth';

export const webdavAdminRoutes = new Hono<{ Bindings: Env }>();
webdavAdminRoutes.use('*', requireAdmin);

webdavAdminRoutes.get('/', async (c) => {
  const stored = await getStoredWebDavConfig(c.env.DB);
  return jsonOk(c, toPublicWebDavConfig(stored));
});

webdavAdminRoutes.put('/', async (c) => {
  const body = (await c.req.json().catch(() => null)) as WebDavUpdatePayload | null;
  if (!body || typeof body !== 'object') {
    return jsonError(c, 'INVALID_INPUT', '无效的 WebDAV 配置参数', 400);
  }
  const config = await updateWebDavConfig(c.env.DB, body);
  await recordQuotaDelta(c.env.DB, { workerRequests: 1 }).catch(() => {});
  await audit(c, 'webdav.config_update', null, { enabled: config.enabled, readOnly: config.readOnly, username: config.username });
  return jsonOk(c, config);
});

webdavAdminRoutes.post('/reset-password', async (c) => {
  const res = await resetWebDavPassword(c.env.DB);
  await recordQuotaDelta(c.env.DB, { workerRequests: 1 }).catch(() => {});
  await audit(c, 'webdav.password_reset', null, { username: res.config.username });
  return jsonOk(c, res);
});
