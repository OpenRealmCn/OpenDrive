import type { DownloadPlan, DownloadPlanSegment, DriverId } from '@shared/types';
import { fromBase64Url, hmacSha256Base64Url, toBase64Url, verifyHmacBase64Url } from '../crypto/hmac';
import { getDriverForFile } from '../drivers/router';
import type { Env } from '../env';
import { isTruthyEnv } from '../env';
import { resolveContentOwnerId } from './dedup';
import { isHighRiskInlineFilename } from './range';

export const DOWNLOAD_PLAN_TTL_SEC = 900; // 15 minutes
export const R2_DIRECT_SEGMENT_SIZE = 16 * 1024 * 1024; // 16 MiB segments for parallel Range fetches

export interface ChunkTicketPayload {
  fid: string; // file id
  oid: string; // content owner id
  sid: string; // storage id
  drv: DriverId;
  st?: string; // optional share token
  exp: number;
}

const ticketEncoder = new TextEncoder();
const ticketDecoder = new TextDecoder();

export async function signChunkTicket(
  env: Env,
  payload: ChunkTicketPayload
): Promise<string> {
  const encoded = toBase64Url(ticketEncoder.encode(JSON.stringify(payload)));
  const sig = await hmacSha256Base64Url(env.DOWNLOAD_SIGN_SECRET, `chunk:${encoded}`);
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
  const ok = await verifyHmacBase64Url(env.DOWNLOAD_SIGN_SECRET, `chunk:${encoded}`, sig);
  if (!ok) return null;
  try {
    const parsed = JSON.parse(ticketDecoder.decode(fromBase64Url(encoded))) as ChunkTicketPayload;
    if (!parsed || typeof parsed.fid !== 'string' || typeof parsed.exp !== 'number') return null;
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
  }
): Promise<DownloadPlan> {
  const ownerId = resolveContentOwnerId(file);
  const driver = await getDriverForFile(env, file);
  const expiresAt = Date.now() + DOWNLOAD_PLAN_TTL_SEC * 1000;
  const origin = options.baseOrigin.replace(/\/+$/, '');

  const ticket = await signChunkTicket(env, {
    fid: file.id,
    oid: ownerId,
    sid: driver.instanceId,
    drv: driver.type,
    ...(options.shareToken ? { st: options.shareToken } : {}),
    exp: expiresAt,
  });

  const segments: DownloadPlanSegment[] = [];
  const highRisk = isHighRiskInlineFilename(file.name);

  if (file.size === 0) {
    // Empty file: single zero-byte proxy segment
    segments.push({
      index: 0,
      start: 0,
      end: -1,
      url: `${origin}/d/chunk/${encodeURIComponent(ticket)}/0`,
      direct: false,
      expiresAt,
    });
  } else if (driver.capabilities.chunked) {
    // Chunked backend (Telegram, GitHub, HF, ModelScope, Feishu)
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

    // Ask driver for credential-free direct URLs (Telegram/GitHub/ModelScope/Feishu ALWAYS return null!)
    const signedDirect =
      driver.capabilities.browserDirectChunkRead && driver.signChunkReadUrls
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
    let offset = 0;
    for (const ch of chunks) {
      const start = offset;
      const end = offset + ch.size - 1;
      offset += ch.size;
      const proxyUrl = `${origin}/d/chunk/${encodeURIComponent(ticket)}/${ch.chunkIndex}`;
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
    const canDirectR2 =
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
    for (let i = 0; i < count; i++) {
      const start = i * segSize;
      const end = Math.min(file.size - 1, start + segSize - 1);
      const proxyUrl = `${origin}/d/chunk/${encodeURIComponent(ticket)}/${i}?start=${start}&end=${end}`;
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

  const concurrency = Math.max(
    1,
    Math.min(8, options.concurrency ?? (driver.capabilities.recommendedConcurrency >= 3 ? 4 : 3))
  );

  return {
    planId: crypto.randomUUID(),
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
