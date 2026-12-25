import type {
  CdnPreheatItemResult,
  DownloadEndpoint,
  DownloadEndpointType,
} from '@shared/types';
import type { Env } from '../env';
import { auditDirect } from '../utils/audit';
import { getConfiguredEndpoints } from '../utils/quota';
import { edgeOneCreatePrefetchTask, edgeOneCreatePurgeTask } from './edgeoneApi';
import { esaPreloadCaches, esaPurgeCaches } from './esaApi';
import { loadEndpointSecrets } from './secrets';
import { buildCacheablePath, buildFileContentVersion, signCdnDownloadUrl } from './signing';

export const DEFAULT_AUTO_PREHEAT_MAX_BYTES = 500 * 1024 * 1024; // 500 MiB

export function isCdnAdapterType(type?: DownloadEndpointType): type is 'esa' | 'edgeone' | 'cdn-custom' {
  return type === 'esa' || type === 'edgeone' || type === 'cdn-custom';
}

export interface CdnTargetFile {
  id: string;
  name: string;
  size: number;
  sha256?: string | null;
  updated_at?: number | null;
  created_at?: number | null;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function withRetries<T extends { ok: boolean; httpStatus: number }>(
  fn: () => Promise<T>,
  maxAttempts = 3,
  baseDelayMs = 400
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fn();
      if (res.ok || (res.httpStatus >= 400 && res.httpStatus < 500 && res.httpStatus !== 429)) {
        return res;
      }
      if (attempt === maxAttempts) return res;
    } catch (err) {
      lastErr = err;
      if (attempt === maxAttempts) {
        return {
          ok: false,
          httpStatus: 0,
          errorCode: 'NETWORK_ERROR',
          errorMessage: err instanceof Error ? err.message : String(err),
        } as unknown as T;
      }
    }
    await sleep(baseDelayMs * Math.pow(2, attempt - 1));
  }
  throw lastErr;
}

export async function buildSignedCdnUrlForFile(
  env: Env,
  endpoint: DownloadEndpoint,
  file: CdnTargetFile
): Promise<{ signedUrl: string; cleanUrl: string; cachePath: string; expiresAt: number }> {
  const version = buildFileContentVersion(file);
  const cachePath = buildCacheablePath({
    prefix: endpoint.cdnConfig?.cachePathPrefix,
    fileId: file.id,
    version,
    fileName: file.name,
  });
  const origin = endpoint.baseUrl.replace(/\/+$/, '');
  const cleanUrl = `${origin}${cachePath}`;
  const secrets = await loadEndpointSecrets(env, endpoint.id);
  const nowSec = Math.floor(Date.now() / 1000);
  const authTtlSec = endpoint.cdnConfig?.authTtlSec ?? 1800;

  const signedUrl = signCdnDownloadUrl({
    endpointType: endpoint.type || 'direct',
    baseUrl: origin,
    path: cachePath,
    cdnConfig: endpoint.cdnConfig,
    authKey: secrets.authKey ?? null,
    timestampSec: nowSec,
  });

  return {
    signedUrl,
    cleanUrl,
    cachePath,
    expiresAt: (nowSec + authTtlSec) * 1000,
  };
}

export async function preheatSingleEndpoint(
  env: Env,
  endpoint: DownloadEndpoint,
  file: CdnTargetFile,
  opts?: { trigger?: 'auto' | 'manual' | 'test'; fetchFn?: typeof fetch; maxAttempts?: number }
): Promise<CdnPreheatItemResult> {
  const epType = endpoint.type || 'direct';
  if (epType !== 'esa' && epType !== 'edgeone') {
    return {
      endpointId: endpoint.id,
      endpointName: endpoint.name,
      endpointType: epType,
      ok: false,
      errorCode: 'UNSUPPORTED_PROVIDER',
      errorMessage: '该节点类型不支持开放 API 预热（仅 ESA 与 EdgeOne 支持）',
    };
  }

  const zoneId = endpoint.cdnConfig?.zoneId?.trim();
  const secrets = await loadEndpointSecrets(env, endpoint.id);
  if (!zoneId || !secrets.apiAccessKeyId || !secrets.apiAccessKeySecret) {
    return {
      endpointId: endpoint.id,
      endpointName: endpoint.name,
      endpointType: epType,
      ok: false,
      errorCode: 'PREHEAT_NOT_CONFIGURED',
      errorMessage: '未配置预热 API 凭据或站点 ID（ZoneId / SiteId）',
    };
  }

  const { signedUrl } = await buildSignedCdnUrlForFile(env, endpoint, file);
  const maxAttempts = opts?.maxAttempts ?? 3;

  let result: CdnPreheatItemResult;
  if (epType === 'edgeone') {
    const baseOverride = (env.EDGEONE_API_BASE as string | undefined) || undefined;
    const res = await withRetries(
      () =>
        edgeOneCreatePrefetchTask({
          secretId: secrets.apiAccessKeyId!,
          secretKey: secrets.apiAccessKeySecret!,
          zoneId,
          targets: [signedUrl],
          host: endpoint.cdnConfig?.apiEndpoint,
          baseUrlOverride: baseOverride,
          fetchFn: opts?.fetchFn,
        }),
      maxAttempts
    );
    result = {
      endpointId: endpoint.id,
      endpointName: endpoint.name,
      endpointType: epType,
      ok: res.ok,
      taskId: res.jobId,
      requestId: res.requestId,
      errorCode: res.errorCode,
      errorMessage: res.errorMessage,
      url: signedUrl,
    };
  } else {
    const baseOverride = (env.ESA_API_BASE as string | undefined) || undefined;
    const res = await withRetries(
      () =>
        esaPreloadCaches({
          accessKeyId: secrets.apiAccessKeyId!,
          accessKeySecret: secrets.apiAccessKeySecret!,
          siteId: zoneId,
          urls: [signedUrl],
          host: endpoint.cdnConfig?.apiEndpoint,
          baseUrlOverride: baseOverride,
          fetchFn: opts?.fetchFn,
        }),
      maxAttempts
    );
    result = {
      endpointId: endpoint.id,
      endpointName: endpoint.name,
      endpointType: epType,
      ok: res.ok,
      taskId: res.taskId,
      requestId: res.requestId,
      errorCode: res.errorCode,
      errorMessage: res.errorMessage,
      url: signedUrl,
    };
  }

  const trigger = opts?.trigger ?? 'manual';
  await auditDirect(env.DB, {
    action: `cdn.preheat.${trigger}`,
    target: file.id,
    meta: {
      endpointId: endpoint.id,
      endpointType: epType,
      fileName: file.name,
      ok: result.ok,
      taskId: result.taskId ?? null,
      errorCode: result.errorCode ?? null,
      errorMessage: result.errorMessage ?? null,
    },
  });

  return result;
}

export async function purgeSingleEndpoint(
  env: Env,
  endpoint: DownloadEndpoint,
  file: CdnTargetFile,
  opts?: { fetchFn?: typeof fetch; maxAttempts?: number }
): Promise<CdnPreheatItemResult> {
  const epType = endpoint.type || 'direct';
  if (epType !== 'esa' && epType !== 'edgeone') {
    return {
      endpointId: endpoint.id,
      endpointName: endpoint.name,
      endpointType: epType,
      ok: false,
      errorCode: 'UNSUPPORTED_PROVIDER',
      errorMessage: '该节点类型不支持 API 刷新',
    };
  }

  const zoneId = endpoint.cdnConfig?.zoneId?.trim();
  const secrets = await loadEndpointSecrets(env, endpoint.id);
  if (!zoneId || !secrets.apiAccessKeyId || !secrets.apiAccessKeySecret) {
    return {
      endpointId: endpoint.id,
      endpointName: endpoint.name,
      endpointType: epType,
      ok: false,
      errorCode: 'PURGE_NOT_CONFIGURED',
      errorMessage: '未配置刷新 API 凭据或站点 ID',
    };
  }

  const version = buildFileContentVersion(file);
  const cachePath = buildCacheablePath({
    prefix: endpoint.cdnConfig?.cachePathPrefix,
    fileId: file.id,
    version,
    fileName: file.name,
  });
  const cleanUrl = `${endpoint.baseUrl.replace(/\/+$/, '')}${cachePath}`;
  const maxAttempts = opts?.maxAttempts ?? 3;

  let result: CdnPreheatItemResult;
  if (epType === 'edgeone') {
    const baseOverride = (env.EDGEONE_API_BASE as string | undefined) || undefined;
    const res = await withRetries(
      () =>
        edgeOneCreatePurgeTask({
          secretId: secrets.apiAccessKeyId!,
          secretKey: secrets.apiAccessKeySecret!,
          zoneId,
          targets: [cleanUrl],
          method: 'delete',
          host: endpoint.cdnConfig?.apiEndpoint,
          baseUrlOverride: baseOverride,
          fetchFn: opts?.fetchFn,
        }),
      maxAttempts
    );
    result = {
      endpointId: endpoint.id,
      endpointName: endpoint.name,
      endpointType: epType,
      ok: res.ok,
      taskId: res.jobId,
      requestId: res.requestId,
      errorCode: res.errorCode,
      errorMessage: res.errorMessage,
      url: cleanUrl,
    };
  } else {
    const baseOverride = (env.ESA_API_BASE as string | undefined) || undefined;
    const res = await withRetries(
      () =>
        esaPurgeCaches({
          accessKeyId: secrets.apiAccessKeyId!,
          accessKeySecret: secrets.apiAccessKeySecret!,
          siteId: zoneId,
          urls: [cleanUrl],
          type: 'file',
          host: endpoint.cdnConfig?.apiEndpoint,
          baseUrlOverride: baseOverride,
          fetchFn: opts?.fetchFn,
        }),
      maxAttempts
    );
    result = {
      endpointId: endpoint.id,
      endpointName: endpoint.name,
      endpointType: epType,
      ok: res.ok,
      taskId: res.taskId,
      requestId: res.requestId,
      errorCode: res.errorCode,
      errorMessage: res.errorMessage,
      url: cleanUrl,
    };
  }

  await auditDirect(env.DB, {
    action: 'cdn.purge.delete',
    target: file.id,
    meta: {
      endpointId: endpoint.id,
      endpointType: epType,
      fileName: file.name,
      ok: result.ok,
      taskId: result.taskId ?? null,
      errorCode: result.errorCode ?? null,
      errorMessage: result.errorMessage ?? null,
    },
  });

  return result;
}

export async function triggerAutoPreheat(
  env: Env,
  file: CdnTargetFile,
  waitUntil?: (p: Promise<unknown>) => void
): Promise<void> {
  const run = async () => {
    const endpoints = await getConfiguredEndpoints(env);
    const eligible = endpoints.filter((ep) => {
      if (!ep.enabled) return false;
      if (ep.type !== 'esa' && ep.type !== 'edgeone') return false;
      if (!ep.cdnConfig?.autoPreheat) return false;
      const limit = ep.cdnConfig.autoPreheatMaxBytes ?? DEFAULT_AUTO_PREHEAT_MAX_BYTES;
      return file.size > 0 && file.size <= limit;
    });
    for (const ep of eligible) {
      await preheatSingleEndpoint(env, ep, file, { trigger: 'auto' }).catch(() => {});
    }
  };

  if (waitUntil) {
    waitUntil(run());
  } else {
    void run().catch(() => {});
  }
}

export async function triggerAutoPurgeOnDelete(
  env: Env,
  file: CdnTargetFile,
  waitUntil?: (p: Promise<unknown>) => void
): Promise<void> {
  const run = async () => {
    const endpoints = await getConfiguredEndpoints(env);
    const eligible = endpoints.filter((ep) => {
      if (!ep.enabled) return false;
      if (ep.type !== 'esa' && ep.type !== 'edgeone') return false;
      if (ep.cdnConfig?.autoPurgeOnDelete === false) return false;
      return Boolean(ep.cdnConfig?.zoneId?.trim());
    });
    for (const ep of eligible) {
      await purgeSingleEndpoint(env, ep, file).catch(() => {});
    }
  };

  if (waitUntil) {
    waitUntil(run());
  } else {
    void run().catch(() => {});
  }
}
