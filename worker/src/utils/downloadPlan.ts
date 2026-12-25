import type { DownloadPlan, DownloadPlanSegment, DriverId } from '@shared/types';
import { fromBase64Url, hmacSha256Base64Url, toBase64Url, verifyHmacBase64Url } from '../crypto/hmac';
import { getDriverForFile } from '../drivers/router';
import type { Env } from '../env';
import { isTruthyEnv } from '../env';
import { resolveContentOwnerId } from './dedup';
import { isHighRiskInlineFilename } from './range';
import { buildSignedCdnUrlForFile, isCdnAdapterType } from '../cdn/preheat';
import { filterAvailableEndpoints, getConfiguredEndpoints, getMonthlyQuota } from './quota';

export const DOWNLOAD_PLAN_TTL_SEC = 300; // 5 minutes short TTL
export const R2_DIRECT_SEGMENT_SIZE = 16 * 1024 * 1024; // 16 MiB segments for parallel Range fetches

export interface ChunkTicketPayload {
  fid: string;    // file id
  oid: string;    // content owner id
  sid: string;    // storage id
  drv: DriverId;  // driver type
  pid: string;    // plan id (bounded per-plan usage)
  idx: number;    // bound segment/chunk index
  maxIdx: number; // maximum valid index in this plan
  s: number;      // bound start byte
  e: number;      // bound end byte (-1 for 0-byte file)
  st?: string;    // optional share token
  exp: number;    // expiry timestamp (ms)
}

const ticketEncoder = new TextEncoder();
const ticketDecoder = new TextDecoder();

export async function signChunkTicket(
  env: Env,
  payload: ChunkTicketPayload
): Promise<string> {
  const encoded = toBase64Url(ticketEncoder.encode(JSON.stringify(payload)));
  const sig = await hmacSha256Base64Url(env.DOWNLOAD_SIGN_SECRET, `chunk:v2:${encoded}`);
  return `${encoded}.${sig}`;
}

export async function verifyChunkTicket(
  env: Env,
  ticket: string
): Promise<ChunkTicketPayload | null> {
  const dot = ticket.indexOf('.');
  if (dot <= 0) return null;
  const encoded = ticket.slice(0, dot);
  const sig = ticket.slice(dot + 1);
  const ok = await verifyHmacBase64Url(env.DOWNLOAD_SIGN_SECRET, `chunk:v2:${encoded}`, sig);
  if (!ok) return null;
  try {
    const parsed = JSON.parse(ticketDecoder.decode(fromBase64Url(encoded))) as ChunkTicketPayload;
    if (
      !parsed ||
      typeof parsed.fid !== 'string' ||
      typeof parsed.oid !== 'string' ||
      typeof parsed.sid !== 'string' ||
      typeof parsed.pid !== 'string' ||
      !Number.isInteger(parsed.idx) ||
      !Number.isInteger(parsed.maxIdx) ||
      !Number.isInteger(parsed.s) ||
      !Number.isInteger(parsed.e) ||
      typeof parsed.exp !== 'number'
    ) {
      return null;
    }
    if (parsed.idx < 0 || parsed.maxIdx < 0 || parsed.idx > parsed.maxIdx) return null;
    if (parsed.exp <= Date.now()) return null;
    return parsed;
  } catch {
    return null;
  }
}

export interface FileForDownloadPlan {
  id: string;
  name: string;
  size: number;
  mime: string;
  sha256: string | null;
  driver: DriverId;
  storage_id: string | null;
  storage_key: string | null;
  content_ref_id: string | null;
}

export async function buildDownloadPlan(
  env: Env,
  file: FileForDownloadPlan,
  options: {
    baseOrigin: string;
    shareToken?: string;
    concurrency?: number;
    endpointId?: string;
  }
): Promise<DownloadPlan> {
  const ownerId = resolveContentOwnerId(file);
  const driver = await getDriverForFile(env, file);
  const expiresAt = Date.now() + DOWNLOAD_PLAN_TTL_SEC * 1000;
  const [endpoints, monthly] = await Promise.all([
    getConfiguredEndpoints(env),
    getMonthlyQuota(env.DB),
  ]);
  const available = filterAvailableEndpoints(endpoints, monthly.cdnEgressBytes);
  const chosenEp =
    (options.endpointId ? available.find((e) => e.id === options.endpointId) : undefined) ??
    available[0];

  // Share visitors never get reusable CDN-authenticated URLs (see issueDownloadUrlForFile).
  if (!options.shareToken && chosenEp && isCdnAdapterType(chosenEp.type)) {
    const { signedUrl, expiresAt: cdnExpiresAt } = await buildSignedCdnUrlForFile(env, chosenEp, file);
    const cdnSegments: DownloadPlanSegment[] = [];
    if (file.size === 0) {
      cdnSegments.push({ index: 0, start: 0, end: -1, url: signedUrl, direct: true, expiresAt: cdnExpiresAt });
    } else {
      let segIdx = 0;
      for (let start = 0; start < file.size; start += R2_DIRECT_SEGMENT_SIZE) {
        const end = Math.min(file.size - 1, start + R2_DIRECT_SEGMENT_SIZE - 1);
        cdnSegments.push({ index: segIdx++, start, end, url: signedUrl, direct: true, expiresAt: cdnExpiresAt });
      }
    }
    return {
      planId: crypto.randomUUID(),
      fileId: file.id,
      name: file.name,
      size: file.size,
      mime: file.mime || 'application/octet-stream',
      sha256: file.sha256,
      driver: file.driver,
      storageId: file.storage_id ?? null,
      concurrency: Math.max(1, Math.min(6, options.concurrency ?? 4)),
      segments: cdnSegments,
      expiresAt: cdnExpiresAt,
    };
  }

  const origin = options.baseOrigin.replace(/\/+$/, '');
  const planId = crypto.randomUUID();

  const segments: DownloadPlanSegment[] = [];
  const highRisk = isHighRiskInlineFilename(file.name);

  const makeTicket = (idx: number, maxIdx: number, start: number, end: number) =>
    signChunkTicket(env, {
      fid: file.id,
      oid: ownerId,
      sid: driver.instanceId,
      drv: driver.type,
      pid: planId,
      idx,
      maxIdx,
      s: start,
      e: end,
      ...(options.shareToken ? { st: options.shareToken } : {}),
      exp: expiresAt,
    });

  if (file.size === 0) {
    const ticket = await makeTicket(0, 0, 0, -1);
    segments.push({
      index: 0,
      start: 0,
      end: -1,
      url: `${origin}/d/chunk/${encodeURIComponent(ticket)}/0`,
      direct: false,
      expiresAt,
    });
  } else if (driver.capabilities.chunked) {
    const rows = await env.DB.prepare(
      'SELECT chunk_index, size, sha256, remote_id, remote_meta FROM file_chunks WHERE file_id = ? ORDER BY chunk_index ASC'
    )
      .bind(ownerId)
      .all<{
        chunk_index: number;
        size: number;
        sha256: string | null;
        remote_id: string;
        remote_meta: string | null;
      }>();

    const chunks = (rows.results ?? []).map((r) => ({
      chunkIndex: r.chunk_index,
      size: r.size,
      sha256: r.sha256,
      remoteId: r.remote_id,
      remoteMeta: r.remote_meta ?? undefined,
    }));

    const signedDirect =
      !options.shareToken &&
      driver.capabilities.browserDirectChunkRead &&
      driver.signChunkReadUrls
        ? await driver
            .signChunkReadUrls({
              file: {
                id: file.id,
                name: file.name,
                size: file.size,
                mime: file.mime,
                storageKey: file.storage_key || `files/${ownerId}`,
              },
              chunks,
              expiresInSec: DOWNLOAD_PLAN_TTL_SEC,
            })
            .catch(() => null)
        : null;

    const directMap = new Map((signedDirect ?? []).map((s) => [s.chunkIndex, s]));
    const maxIdx = chunks.reduce((m, c) => Math.max(m, c.chunkIndex), 0);
    let offset = 0;
    for (const ch of chunks) {
      const start = offset;
      const end = offset + ch.size - 1;
      offset += ch.size;
      const segTicket = await makeTicket(ch.chunkIndex, maxIdx, start, end);
      const proxyUrl = `${origin}/d/chunk/${encodeURIComponent(segTicket)}/${ch.chunkIndex}`;
      const directInfo = directMap.get(ch.chunkIndex);
      segments.push({
        index: ch.chunkIndex,
        start,
        end,
        url: directInfo ? directInfo.url : proxyUrl,
        ...(directInfo ? { fallbackUrl: proxyUrl } : {}),
        direct: Boolean(directInfo),
        sha256: ch.sha256,
        expiresAt: directInfo ? directInfo.expiresAt : expiresAt,
      });
    }
  } else {
    // Monolithic backend (R2 / local disk): split into 16 MiB Range segments for concurrent fetching
    // Share visitors never get R2 presigned segment URLs: they bypass the Worker, so the
    // share cannot be re-validated (revoked / disabled / expired / max_downloads).
    const canDirectR2 =
      !options.shareToken &&
      driver.type === 'r2' &&
      !isTruthyEnv(env.LOCAL_STORAGE) &&
      env.R2_DOWNLOAD_MODE !== 'proxy' &&
      !highRisk &&
      Boolean(driver.signChunkReadUrls);

    let directUrl: string | null = null;
    if (canDirectR2 && driver.signChunkReadUrls) {
      const signed = await driver
        .signChunkReadUrls({
          file: {
            id: file.id,
            name: file.name,
            size: file.size,
            mime: file.mime,
            storageKey: file.storage_key || `files/${ownerId}`,
          },
          chunks: [],
          expiresInSec: DOWNLOAD_PLAN_TTL_SEC,
        })
        .catch(() => null);
      directUrl = signed?.[0]?.url ?? null;
    }

    const segSize = R2_DIRECT_SEGMENT_SIZE;
    const count = Math.ceil(file.size / segSize);
    const maxIdx = Math.max(0, count - 1);
    for (let i = 0; i < count; i++) {
      const start = i * segSize;
      const end = Math.min(file.size - 1, start + segSize - 1);
      const segTicket = await makeTicket(i, maxIdx, start, end);
      const proxyUrl = `${origin}/d/chunk/${encodeURIComponent(segTicket)}/${i}?start=${start}&end=${end}`;
      segments.push({
        index: i,
        start,
        end,
        url: directUrl || proxyUrl,
        ...(directUrl ? { fallbackUrl: proxyUrl } : {}),
        direct: Boolean(directUrl),
        expiresAt,
      });
    }
  }

  const hasProxied = segments.some((s) => !s.direct);
  const defaultConc = hasProxied
    ? Math.min(3, Math.max(1, driver.capabilities.recommendedConcurrency))
    : driver.capabilities.recommendedConcurrency >= 3
      ? 4
      : 3;
  const concurrency = Math.max(1, Math.min(hasProxied ? 4 : 8, options.concurrency ?? defaultConc));

  return {
    planId,
    fileId: file.id,
    name: file.name,
    size: file.size,
    mime: file.mime,
    sha256: file.sha256,
    driver: driver.type,
    storageId: driver.instanceId,
    segments,
    concurrency,
    expiresAt,
  };
}
