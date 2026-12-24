import type { AdminSettingsPayload, DownloadEndpoint } from '@shared/types';
import { Hono } from 'hono';
import type { Env } from '../env';
import { requireAdmin } from '../middleware/auth';
import {
  buildQuotaStatus,
  getEffectiveR2Limits,
  getSiteConfig,
  getUploadConfig,
  R2_SAFE_MIN_BYTES,
  recordQuotaDelta,
  sanitizeSiteConfig,
  sanitizeUploadConfig,
  setSetting,
} from '../utils/quota';
import { audit } from '../utils/audit';
import { jsonError, jsonOk } from '../utils/range';

export const adminRoutes = new Hono<{ Bindings: Env }>();
adminRoutes.use('*', requireAdmin);

adminRoutes.get('/quota', async (c) => {
  const status = await buildQuotaStatus(c.env);
  return jsonOk(c, status);
});

function validateEndpoints(raw: unknown): DownloadEndpoint[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 10) return null;
  const out: DownloadEndpoint[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null;
    const ep = item as Partial<DownloadEndpoint>;
    if (
      typeof ep.id !== 'string' ||
      !ep.id.trim() ||
      typeof ep.name !== 'string' ||
      !ep.name.trim() ||
      typeof ep.baseUrl !== 'string'
    ) {
      return null;
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(ep.baseUrl);
    } catch {
      return null;
    }
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      return null;
    }
    const monthlyQuotaBytes =
      ep.monthlyQuotaBytes === null || ep.monthlyQuotaBytes === undefined
        ? null
        : typeof ep.monthlyQuotaBytes === 'number' &&
            Number.isFinite(ep.monthlyQuotaBytes) &&
            ep.monthlyQuotaBytes >= 0
          ? Math.floor(ep.monthlyQuotaBytes)
          : null;

    out.push({
      id: ep.id.trim().slice(0, 32),
      name: ep.name.trim().slice(0, 64),
      baseUrl: ep.baseUrl.replace(/\/+$/, ''),
      enabled: Boolean(ep.enabled),
      priority: typeof ep.priority === 'number' && Number.isFinite(ep.priority) ? ep.priority : 100,
      monthlyQuotaBytes,
      isCdn: Boolean(ep.isCdn),
    });
  }
  return out;
}

adminRoutes.put('/settings', async (c) => {
  const body = (await c.req.json().catch(() => null)) as AdminSettingsPayload | null;
  if (!body || typeof body !== 'object') {
    return jsonError(c, 'INVALID_INPUT', '无效的配置请求体', 400);
  }

  if (body.downloadEndpoints !== undefined) {
    const validated = validateEndpoints(body.downloadEndpoints);
    if (!validated) {
      return jsonError(c, 'INVALID_INPUT', '下载入口配置格式无效', 400);
    }
    await setSetting(c.env.DB, 'download_endpoints', validated);
  }

  if (body.r2DownloadMode !== undefined) {
    if (body.r2DownloadMode !== 'presigned' && body.r2DownloadMode !== 'proxy') {
      return jsonError(c, 'INVALID_INPUT', 'r2DownloadMode 只能为 presigned 或 proxy', 400);
    }
    await setSetting(c.env.DB, 'r2_download_mode', body.r2DownloadMode);
  }

  if (body.readOnlyCircuitBreaker !== undefined) {
    await setSetting(c.env.DB, 'read_only_circuit_breaker', Boolean(body.readOnlyCircuitBreaker));
  }

  if (body.publicShareCacheEnabled !== undefined) {
    await setSetting(c.env.DB, 'public_share_cache_enabled', Boolean(body.publicShareCacheEnabled));
  }

  if (body.siteConfig !== undefined) {
    const current = await getSiteConfig(c.env.DB);
    const merged = sanitizeSiteConfig(body.siteConfig, current);
    await setSetting(c.env.DB, 'site_config', merged);
  }

  if (body.uploadConfig !== undefined) {
    const current = await getUploadConfig(c.env.DB);
    const merged = sanitizeUploadConfig(body.uploadConfig, current);
    await setSetting(c.env.DB, 'upload_config', merged);
  }

  if (body.r2SoftLimitBytes !== undefined || body.r2HardLimitBytes !== undefined) {
    const currentLimits = await getEffectiveR2Limits(c.env);
    const nextHard =
      body.r2HardLimitBytes !== undefined ? Math.floor(body.r2HardLimitBytes) : currentLimits.hardLimitBytes;
    const nextSoft =
      body.r2SoftLimitBytes !== undefined ? Math.floor(body.r2SoftLimitBytes) : currentLimits.softLimitBytes;

    if (
      !Number.isFinite(nextSoft) ||
      !Number.isFinite(nextHard) ||
      nextSoft < R2_SAFE_MIN_BYTES ||
      nextHard < R2_SAFE_MIN_BYTES ||
      nextSoft > currentLimits.maxSoftLimitBytes ||
      nextHard > currentLimits.maxHardLimitBytes ||
      nextSoft > nextHard
    ) {
      return jsonError(
        c,
        'INVALID_INPUT',
        'R2 软/硬上限超出免费额度安全范围（需满足 1 GiB ≤ 软上限 ≤ 硬上限 ≤ 9.5 GiB）',
        400
      );
    }
    if (body.r2SoftLimitBytes !== undefined) {
      await setSetting(c.env.DB, 'r2_soft_limit_bytes', nextSoft);
    }
    if (body.r2HardLimitBytes !== undefined) {
      await setSetting(c.env.DB, 'r2_hard_limit_bytes', nextHard);
    }
  }

  await Promise.all([
    recordQuotaDelta(c.env.DB, { workerRequests: 1 }).catch(() => {}),
    audit(c, 'settings.update', 'admin_settings', { keys: Object.keys(body) }),
  ]);
  const status = await buildQuotaStatus(c.env);
  return jsonOk(c, status);
});
