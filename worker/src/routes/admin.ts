import type {
  AdminSettingsPayload,
  CdnAuthType,
  CdnTestUrlResponse,
  DownloadEndpoint,
  DownloadEndpointCdnConfig,
  DownloadEndpointSecretsInput,
  DownloadEndpointType,
} from '@shared/types';
import { Hono } from 'hono';
import {
  buildSignedCdnUrlForFile,
  DEFAULT_AUTO_PREHEAT_MAX_BYTES,
  isCdnAdapterType,
  preheatSingleEndpoint,
} from '../cdn/preheat';
import {
  deleteAllEndpointSecrets,
  loadEndpointSecrets,
  saveEndpointSecrets,
} from '../cdn/secrets';
import { normalizeCachePathPrefix } from '../cdn/signing';
import type { Env } from '../env';
import { requireAdmin } from '../middleware/auth';
import { audit } from '../utils/audit';
import {
  buildQuotaStatus,
  getConfiguredEndpoints,
  getEffectiveR2Limits,
  getSiteConfig,
  getUploadConfig,
  R2_SAFE_MIN_BYTES,
  recordQuotaDelta,
  sanitizeSiteConfig,
  sanitizeUploadConfig,
  setSetting,
  SHARE_DOWNLOAD_CONCURRENCY_SETTING_KEY,
  clearShareDownloadMaxConcurrentCache,
} from '../utils/quota';
import { jsonError, jsonOk } from '../utils/range';

export const adminRoutes = new Hono<{ Bindings: Env }>();
adminRoutes.use('*', requireAdmin);

adminRoutes.get('/quota', async (c) => {
  const status = await buildQuotaStatus(c.env);
  return jsonOk(c, status);
});

const VALID_ENDPOINT_TYPES: readonly DownloadEndpointType[] = [
  'direct',
  'esa',
  'edgeone',
  'cdn-custom',
];
const VALID_AUTH_TYPES: readonly CdnAuthType[] = ['A', 'B', 'C', 'D', 'none'];

function sanitizeCdnConfig(
  type: DownloadEndpointType,
  raw: DownloadEndpointCdnConfig | undefined
): DownloadEndpointCdnConfig | undefined {
  if (!isCdnAdapterType(type)) return undefined;
  const cfg = raw && typeof raw === 'object' ? raw : {};

  let authType: CdnAuthType = VALID_AUTH_TYPES.includes(cfg.authType as CdnAuthType)
    ? (cfg.authType as CdnAuthType)
    : 'A';
  if (type === 'esa' && authType === 'D') authType = 'A';
  if (type === 'cdn-custom' && (authType === 'B' || authType === 'C')) authType = 'A';

  const authParam =
    typeof cfg.authParam === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(cfg.authParam.trim())
      ? cfg.authParam.trim()
      : type === 'edgeone'
        ? 'sign'
        : 'auth_key';

  const timeParam =
    typeof cfg.timeParam === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(cfg.timeParam.trim())
      ? cfg.timeParam.trim()
      : 't';

  const timestampFormat =
    cfg.timestampFormat === 'hex' ||
    cfg.timestampFormat === 'dec' ||
    cfg.timestampFormat === 'unix' ||
    cfg.timestampFormat === 'yyyyMMddHHmm'
      ? cfg.timestampFormat
      : type === 'esa'
        ? 'unix'
        : 'dec';

  const authTtlSec =
    typeof cfg.authTtlSec === 'number' && Number.isFinite(cfg.authTtlSec)
      ? Math.max(30, Math.min(86400 * 7, Math.floor(cfg.authTtlSec)))
      : 1800;

  const cacheTtlSec =
    typeof cfg.cacheTtlSec === 'number' && Number.isFinite(cfg.cacheTtlSec)
      ? Math.max(60, Math.min(365 * 24 * 3600, Math.floor(cfg.cacheTtlSec)))
      : 30 * 24 * 3600;

  const originAuthHeader =
    typeof cfg.originAuthHeader === 'string' &&
    /^[A-Za-z0-9-]{3,64}$/.test(cfg.originAuthHeader.trim())
      ? cfg.originAuthHeader.trim()
      : 'X-OpenDrive-Origin-Auth';

  const zoneId =
    typeof cfg.zoneId === 'string' ? cfg.zoneId.trim().slice(0, 128) : undefined;

  const apiEndpoint =
    typeof cfg.apiEndpoint === 'string' && cfg.apiEndpoint.trim()
      ? cfg.apiEndpoint
          .trim()
          .replace(/^https?:\/\//, '')
          .replace(/\/+$/, '')
          .slice(0, 128)
      : undefined;

  const autoPreheatMaxBytes =
    typeof cfg.autoPreheatMaxBytes === 'number' &&
    Number.isFinite(cfg.autoPreheatMaxBytes) &&
    cfg.autoPreheatMaxBytes > 0
      ? Math.min(10 * 1024 * 1024 * 1024, Math.floor(cfg.autoPreheatMaxBytes))
      : DEFAULT_AUTO_PREHEAT_MAX_BYTES;

  return {
    cachePathPrefix: normalizeCachePathPrefix(cfg.cachePathPrefix),
    authType,
    authParam,
    timeParam,
    timestampFormat,
    authTtlSec,
    cacheTtlSec,
    originAuthHeader,
    ...(zoneId ? { zoneId } : {}),
    ...(apiEndpoint ? { apiEndpoint } : {}),
    autoPreheat: Boolean(cfg.autoPreheat),
    autoPreheatMaxBytes,
    autoPurgeOnDelete: cfg.autoPurgeOnDelete !== false,
  };
}

function validateEndpoints(
  raw: unknown
): { endpoints: DownloadEndpoint[]; secretsById: Map<string, DownloadEndpointSecretsInput> } | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 10) return null;
  const out: DownloadEndpoint[] = [];
  const secretsById = new Map<string, DownloadEndpointSecretsInput>();
  const seenIds = new Set<string>();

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
    const id = ep.id.trim().slice(0, 32);
    if (seenIds.has(id)) return null;
    seenIds.add(id);

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(ep.baseUrl);
    } catch {
      return null;
    }
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      return null;
    }

    const type: DownloadEndpointType = VALID_ENDPOINT_TYPES.includes(ep.type as DownloadEndpointType)
      ? (ep.type as DownloadEndpointType)
      : 'direct';

    const monthlyQuotaBytes =
      ep.monthlyQuotaBytes === null || ep.monthlyQuotaBytes === undefined
        ? null
        : typeof ep.monthlyQuotaBytes === 'number' &&
            Number.isFinite(ep.monthlyQuotaBytes) &&
            ep.monthlyQuotaBytes >= 0
          ? Math.floor(ep.monthlyQuotaBytes)
          : null;

    const cdnConfig = sanitizeCdnConfig(type, ep.cdnConfig);

    out.push({
      id,
      name: ep.name.trim().slice(0, 64),
      baseUrl: ep.baseUrl.replace(/\/+$/, ''),
      enabled: Boolean(ep.enabled),
      priority: typeof ep.priority === 'number' && Number.isFinite(ep.priority) ? ep.priority : 100,
      monthlyQuotaBytes,
      isCdn: isCdnAdapterType(type) ? true : Boolean(ep.isCdn),
      type,
      ...(cdnConfig ? { cdnConfig } : {}),
    });

    if (ep.secrets && typeof ep.secrets === 'object') {
      secretsById.set(id, ep.secrets);
    }
  }
  return { endpoints: out, secretsById };
}

adminRoutes.put('/settings', async (c) => {
  const body = (await c.req.json().catch(() => null)) as AdminSettingsPayload | null;
  if (!body || typeof body !== 'object') {
    return jsonError(c, 'INVALID_INPUT', '无效的配置请求体', 400);
  }

  let pendingR2Soft: number | undefined;
  let pendingR2Hard: number | undefined;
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
    pendingR2Soft = body.r2SoftLimitBytes !== undefined ? nextSoft : undefined;
    pendingR2Hard = body.r2HardLimitBytes !== undefined ? nextHard : undefined;
  }

  if (body.downloadEndpoints !== undefined) {
    const validated = validateEndpoints(body.downloadEndpoints);
    if (!validated) {
      return jsonError(c, 'INVALID_INPUT', '下载入口配置格式无效', 400);
    }
    const previous = await getConfiguredEndpoints(c.env);
    const nextIds = new Set(validated.endpoints.map((e) => e.id));

    await setSetting(c.env.DB, 'download_endpoints', validated.endpoints);

    for (const [epId, sec] of validated.secretsById.entries()) {
      await saveEndpointSecrets(c.env, epId, sec);
    }
    for (const oldEp of previous) {
      if (!nextIds.has(oldEp.id)) {
        await deleteAllEndpointSecrets(c.env, oldEp.id).catch(() => {});
      }
    }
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

  if (body.shareDownloadMaxConcurrent !== undefined) {
    const next = body.shareDownloadMaxConcurrent;
    if (typeof next !== 'number' || !Number.isInteger(next) || next < 1 || next > 128) {
      return jsonError(c, 'INVALID_INPUT', '分享下载并发上限须为 1–128 的整数', 400);
    }
    await setSetting(c.env.DB, SHARE_DOWNLOAD_CONCURRENCY_SETTING_KEY, next);
    clearShareDownloadMaxConcurrentCache();
  }

  if (pendingR2Soft !== undefined) {
    await setSetting(c.env.DB, 'r2_soft_limit_bytes', pendingR2Soft);
  }
  if (pendingR2Hard !== undefined) {
    await setSetting(c.env.DB, 'r2_hard_limit_bytes', pendingR2Hard);
  }

  await Promise.all([
    recordQuotaDelta(c.env.DB, { workerRequests: 1 }).catch(() => {}),
    audit(c, 'settings.update', 'admin_settings', { keys: Object.keys(body) }),
  ]);
  const status = await buildQuotaStatus(c.env);
  return jsonOk(c, status);
});

adminRoutes.post('/endpoints/:id/test-url', async (c) => {
  const id = c.req.param('id');
  const endpoints = await getConfiguredEndpoints(c.env);
  const ep = endpoints.find((e) => e.id === id);
  if (!ep) {
    return jsonError(c, 'NOT_FOUND', '下载加速节点不存在', 404);
  }
  if (!isCdnAdapterType(ep.type)) {
    return jsonError(c, 'INVALID_ENDPOINT_TYPE', '仅 ESA / EdgeOne / 通用 CDN 节点支持生成 CDN 鉴权测试链接', 400);
  }

  const body = (await c.req.json().catch(() => null)) as { fileId?: string } | null;
  let sampleFile: {
    id: string;
    name: string;
    size: number;
    sha256: string | null;
    created_at: number;
    updated_at: number;
  } | null = null;

  if (body?.fileId) {
    sampleFile = await c.env.DB.prepare(
      `SELECT id, name, size, sha256, created_at, updated_at
       FROM files WHERE id = ? AND status = 'ready' AND deleted_at IS NULL`
    )
      .bind(body.fileId)
      .first();
  }
  if (!sampleFile) {
    sampleFile = await c.env.DB.prepare(
      `SELECT id, name, size, sha256, created_at, updated_at
       FROM files WHERE status = 'ready' AND deleted_at IS NULL AND size > 0
       ORDER BY size ASC LIMIT 1`
    ).first();
  }

  const isSyntheticSample = !sampleFile;
  const target = sampleFile ?? {
    id: 'sample-test',
    name: 'opendrive-cdn-test.txt',
    size: 16,
    sha256: null,
    created_at: 0,
    updated_at: 0,
  };

  try {
    const { signedUrl, cachePath, expiresAt } = await buildSignedCdnUrlForFile(c.env, ep, target);
    const secrets = await loadEndpointSecrets(c.env, ep.id);
    const res: CdnTestUrlResponse = {
      endpointId: ep.id,
      endpointType: ep.type,
      url: signedUrl,
      cachePath,
      sampleFileId: target.id,
      sampleFileName: target.name,
      isSyntheticSample,
      originAuthHeader: ep.cdnConfig?.originAuthHeader || 'X-OpenDrive-Origin-Auth',
      originAuthConfigured: Boolean(secrets.originAuthSecret),
      expiresAt,
    };
    return jsonOk(c, res);
  } catch (err) {
    return jsonError(
      c,
      'SIGN_FAILED',
      err instanceof Error ? err.message : '生成测试链接失败',
      400
    );
  }
});

adminRoutes.post('/endpoints/:id/test-preheat', async (c) => {
  const id = c.req.param('id');
  const endpoints = await getConfiguredEndpoints(c.env);
  const ep = endpoints.find((e) => e.id === id);
  if (!ep) {
    return jsonError(c, 'NOT_FOUND', '下载加速节点不存在', 404);
  }
  if (ep.type !== 'esa' && ep.type !== 'edgeone') {
    return jsonError(c, 'INVALID_ENDPOINT_TYPE', '仅阿里云 ESA 与腾讯云 EdgeOne 节点支持预热测试', 400);
  }

  const body = (await c.req.json().catch(() => null)) as { fileId?: string } | null;
  let sampleFile: {
    id: string;
    name: string;
    size: number;
    sha256: string | null;
    created_at: number;
    updated_at: number;
  } | null = null;

  if (body?.fileId) {
    sampleFile = await c.env.DB.prepare(
      `SELECT id, name, size, sha256, created_at, updated_at
       FROM files WHERE id = ? AND status = 'ready' AND deleted_at IS NULL`
    )
      .bind(body.fileId)
      .first();
  }
  if (!sampleFile) {
    sampleFile = await c.env.DB.prepare(
      `SELECT id, name, size, sha256, created_at, updated_at
       FROM files WHERE status = 'ready' AND deleted_at IS NULL AND size > 0
       ORDER BY size ASC LIMIT 1`
    ).first();
  }

  const target = sampleFile ?? {
    id: 'sample-test',
    name: 'opendrive-cdn-test.txt',
    size: 16,
    sha256: null,
    created_at: 0,
    updated_at: 0,
  };

  const result = await preheatSingleEndpoint(c.env, ep, target, {
    trigger: 'test',
    maxAttempts: 1,
  });
  return jsonOk(c, result);
});
