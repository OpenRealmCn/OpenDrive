import {
  TG_SINGLE_REQ_MAX_BYTES,
  type DownloadEndpoint,
  type DriverId,
} from '@shared/types';
import { Hono } from 'hono';
import { loadEndpointSecrets } from '../cdn/secrets';
import {
  buildFileContentVersion,
  normalizeCachePathPrefix,
} from '../cdn/signing';
import { isCdnAdapterType } from '../cdn/preheat';
import { DriverError } from '../drivers/errors';
import { getDriverForFile } from '../drivers/router';
import type { Env } from '../env';
import { resolveContentOwnerId } from '../utils/dedup';
import { resumeExactStream, withExactContentLength } from '../utils/exactStream';
import { pipeToFixedLength } from '../utils/nativeStream';
import { getConfiguredEndpoints, recordQuotaDelta } from '../utils/quota';
import {
  buildContentDisposition,
  jsonError,
  parseRangeHeader,
  redactSensitiveError,
  resolveSafeDownloadMime,
  type ByteRange,
} from '../utils/range';

export const cdnOriginRoutes = new Hono<{ Bindings: Env }>();

const DEFAULT_CACHE_TTL_SEC = 30 * 24 * 3600; // 30 days (content-addressed immutable)

/**
 * Constant-time string comparison that does not return early on length mismatch.
 * Both inputs are hashed with SHA-256 first, so the compared buffers always have the
 * same length and the loop always runs over 32 bytes regardless of input lengths.
 */
async function timingSafeEqualStr(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [ab, bb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  const ah = new Uint8Array(ab);
  const bh = new Uint8Array(bb);
  let diff = 0;
  for (let i = 0; i < ah.length; i++) {
    diff |= ah[i]! ^ bh[i]!;
  }
  return diff === 0;
}

async function matchOriginAuthEndpoint(
  env: Env,
  reqHeaders: Headers,
  reqPath: string
): Promise<{ endpoint: DownloadEndpoint; fileId: string; version: string } | null> {
  const endpoints = await getConfiguredEndpoints(env);
  const cdnEndpoints = endpoints.filter((ep) => ep.enabled && isCdnAdapterType(ep.type));
  if (cdnEndpoints.length === 0) return null;

  for (const ep of cdnEndpoints) {
    const headerName = (ep.cdnConfig?.originAuthHeader || 'X-OpenDrive-Origin-Auth').trim();
    const provided = reqHeaders.get(headerName);
    if (!provided) continue;

    const secrets = await loadEndpointSecrets(env, ep.id);
    if (!secrets.originAuthSecret) continue;
    if (!(await timingSafeEqualStr(provided, secrets.originAuthSecret))) continue;

    // Verify path matches this endpoint's configured cachePathPrefix:
    // <prefix>/<fileId>/<version>/<encodedFilename>
    const prefix = normalizeCachePathPrefix(ep.cdnConfig?.cachePathPrefix);
    if (!reqPath.startsWith(prefix + '/')) continue;
    const rest = reqPath.slice(prefix.length + 1);
    const parts = rest.split('/');
    if (parts.length < 3) continue;

    let fileId: string;
    let version: string;
    try {
      fileId = decodeURIComponent(parts[0]!);
      version = decodeURIComponent(parts[1]!);
    } catch {
      continue;
    }
    if (!fileId || !version) continue;
    return { endpoint: ep, fileId, version };
  }

  return null;
}

cdnOriginRoutes.on(['GET', 'HEAD'], '/*', async (c) => {
  const reqPath = new URL(c.req.url).pathname;
  const matched = await matchOriginAuthEndpoint(c.env, c.req.raw.headers, reqPath);
  if (!matched) {
    c.header('Cache-Control', 'no-store');
    return jsonError(
      c,
      'ORIGIN_AUTH_REQUIRED',
      '缺少或无效的回源鉴权头，禁止直接访问缓存源站路径',
      403
    );
  }

  const { endpoint, fileId, version } = matched;

  const file = await c.env.DB.prepare(
    `SELECT id, name, size, mime, sha256, driver, storage_id, storage_key, content_ref_id, created_at, updated_at
     FROM files WHERE id = ? AND status = 'ready' AND deleted_at IS NULL`
  )
    .bind(fileId)
    .first<{
      id: string;
      name: string;
      size: number;
      mime: string;
      sha256: string | null;
      driver: DriverId;
      storage_id: string | null;
      storage_key: string | null;
      content_ref_id: string | null;
      created_at: number;
      updated_at: number;
    }>();

  if (!file) {
    c.header('Cache-Control', 'no-store');
    return jsonError(c, 'NOT_FOUND', '文件不存在或已删除', 404);
  }

  const expectedVersion = buildFileContentVersion(file);
  if (version !== expectedVersion) {
    c.header('Cache-Control', 'no-store');
    return jsonError(c, 'NOT_FOUND', '文件版本已失效', 404);
  }

  const cacheTtlSec = Math.max(
    60,
    Math.min(365 * 24 * 3600, endpoint.cdnConfig?.cacheTtlSec ?? DEFAULT_CACHE_TTL_SEC)
  );
  const safeMime = resolveSafeDownloadMime(file.name, file.mime);
  const baseHeaders = new Headers();
  baseHeaders.set('Content-Type', safeMime);
  baseHeaders.set('Content-Disposition', buildContentDisposition(file.name, 'attach', safeMime));
  baseHeaders.set('Accept-Ranges', 'bytes');
  baseHeaders.set('Cache-Control', `public, max-age=${cacheTtlSec}, immutable`);
  baseHeaders.set('ETag', `"${file.sha256 || file.id}"`);
  baseHeaders.set('X-Content-Type-Options', 'nosniff');
  baseHeaders.set('Referrer-Policy', 'no-referrer');

  if (c.req.method === 'HEAD') {
    baseHeaders.set('Content-Length', String(file.size));
    return new Response(null, { status: 200, headers: baseHeaders });
  }

  if (file.size === 0) {
    baseHeaders.set('Content-Length', '0');
    return new Response(new Uint8Array(0), { status: 200, headers: baseHeaders });
  }

  const rangeHeader = c.req.header('Range');
  const rangeRes = parseRangeHeader(rangeHeader, file.size);
  if (rangeRes.kind === 'invalid') {
    baseHeaders.set('Content-Range', `bytes */${file.size}`);
    baseHeaders.set('Cache-Control', 'no-store');
    return new Response('Range Not Satisfiable', { status: 416, headers: baseHeaders });
  }

  const requestedRange: ByteRange =
    rangeRes.kind === 'valid'
      ? rangeRes.range
      : { start: 0, end: file.size - 1 };

  const contentLength = requestedRange.end - requestedRange.start + 1;
  const isPartial = rangeRes.kind === 'valid';

  try {
    const driver = await getDriverForFile(c.env, file);
    const ownerId = resolveContentOwnerId(file);
    let chunks: Array<{
      chunkIndex: number;
      size: number;
      remoteId: string;
      remoteMeta?: string;
    }> = [];

    if (driver.capabilities.chunked) {
      const chunkRows = await c.env.DB.prepare(
        'SELECT chunk_index, size, remote_id, remote_meta FROM file_chunks WHERE file_id = ? ORDER BY chunk_index ASC'
      )
        .bind(ownerId)
        .all<{
          chunk_index: number;
          size: number;
          remote_id: string;
          remote_meta: string | null;
        }>();
      chunks = (chunkRows.results ?? []).map((r) => ({
        chunkIndex: r.chunk_index,
        size: r.size,
        remoteId: r.remote_id,
        remoteMeta: r.remote_meta ?? undefined,
      }));
    }

    const { stream, etag } = await driver.openDownloadStream({
      file: {
        id: file.id,
        size: file.size,
        mime: file.mime,
        storageKey: file.storage_key || `files/${file.id}`,
      },
      chunks,
      range: requestedRange,
    });

    baseHeaders.set('Content-Length', String(contentLength));
    if (etag && !file.sha256) {
      baseHeaders.set('ETag', etag);
    }
    if (isPartial) {
      baseHeaders.set(
        'Content-Range',
        `bytes ${requestedRange.start}-${requestedRange.end}/${file.size}`
      );
      if (driver.capabilities.chunked && file.size > TG_SINGLE_REQ_MAX_BYTES) {
        baseHeaders.set('X-OpenDrive-Windowed', '1');
      }
    }

    const quotaTask = recordQuotaDelta(c.env.DB, {
      workerRequests: 1,
      r2ClassB: file.driver === 'r2' ? 1 : 0,
      cdnEgressBytes: contentLength,
    }).catch(() => {});
    try {
      c.executionCtx.waitUntil(quotaTask);
    } catch {
      await quotaTask;
    }

    const nativeBody = pipeToFixedLength(
      stream,
      contentLength,
      () => {},
      (promise) => {
        try {
          c.executionCtx.waitUntil(promise);
        } catch {
          // selfhost
        }
      }
    );
    if (nativeBody) {
      return new Response(nativeBody, {
        status: isPartial ? 206 : 200,
        headers: baseHeaders,
      });
    }

    const resumed = resumeExactStream({
      expectedBytes: contentLength,
      initial: stream,
      reopen: async (emitted) => {
        const next = await driver.openDownloadStream({
          file: {
            id: file.id,
            size: file.size,
            mime: file.mime,
            storageKey: file.storage_key || `files/${file.id}`,
          },
          chunks,
          range: { start: requestedRange.start + emitted, end: requestedRange.end },
        });
        return next.stream;
      },
    });
    const safeStream = withExactContentLength(resumed, contentLength);

    return new Response(safeStream, {
      status: isPartial ? 206 : 200,
      headers: baseHeaders,
    });
  } catch (err) {
    console.error('CDN origin stream error:', redactSensitiveError(err));
    if (err instanceof DriverError) {
      return jsonError(
        c,
        'DOWNLOAD_ERROR',
        err.message || '上游存储读取失败，请稍后重试',
        err.status === 504 ? 504 : 502
      );
    }
    return jsonError(c, 'DOWNLOAD_ERROR', '上游存储读取失败，请稍后重试', 502);
  }
});
