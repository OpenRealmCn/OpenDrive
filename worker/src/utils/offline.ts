import {
  automaticUploadChunkSize,
  TG_CHUNK_SIZE,
  type DriverId,
  type OfflineConfig,
  type OfflineJobItem,
  type OfflineJobStatus,
  type UploadDriverChoice,
} from '@shared/types';
import { getDriverForFile, selectUploadDriverV2, StorageQuotaError } from '../drivers/router';
import { resolveUniqueFileName } from './filename';
import { isTruthyEnv, type Env } from '../env';
import { getSetting, getUploadConfig, recordQuotaDelta, setSetting } from './quota';
import { redactSensitiveError, sanitizeFilename } from './range';
import { validateOfflineUrl } from './ssrf';

export const OFFLINE_CONFIG_KEY = 'offline_config';
export const R2_OFFLINE_CHUNK_SIZE = 8 * 1024 * 1024; // 8 MiB (>= 5 MiB R2 multipart min)
const LEASE_MS = 60_000;
const MAX_REDIRECTS = 5;

export const DEFAULT_OFFLINE_CONFIG: OfflineConfig = {
  maxFileSizeBytes: 2 * 1024 * 1024 * 1024, // 2 GiB
  maxConcurrentJobs: 3,
  singleStepMaxBytes: 50 * 1024 * 1024, // 50 MiB safe limit for non-Range on CF Workers
};

export interface OfflineJobRow {
  id: string;
  url: string;
  file_name: string | null;
  folder_id: string | null;
  driver_choice: UploadDriverChoice;
  resolved_driver: DriverId | null;
  file_id: string | null;
  storage_key: string | null;
  remote_upload_id: string | null;
  uploaded_parts: string;
  status: OfflineJobStatus;
  total_bytes: number | null;
  downloaded_bytes: number;
  chunk_size: number;
  next_chunk_index: number;
  accept_ranges: number;
  mime: string;
  etag: string | null;
  error_message: string | null;
  retry_count: number;
  lease_until: number;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
}

export function rowToOfflineJobItem(row: OfflineJobRow): OfflineJobItem {
  return {
    id: row.id,
    url: row.url,
    fileName: row.file_name,
    folderId: row.folder_id,
    driverChoice: row.driver_choice,
    resolvedDriver: row.resolved_driver,
    fileId: row.file_id,
    status: row.status,
    totalBytes: row.total_bytes,
    downloadedBytes: row.downloaded_bytes,
    acceptRanges: row.accept_ranges === 1,
    mime: row.mime,
    errorMessage: row.error_message,
    retryCount: row.retry_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}

export function sanitizeOfflineConfig(
  input: Partial<OfflineConfig> | null | undefined,
  base: OfflineConfig = DEFAULT_OFFLINE_CONFIG
): OfflineConfig {
  const clamp = (val: unknown, fallback: number, min: number, max: number) => {
    if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
    return Math.min(max, Math.max(min, Math.floor(val)));
  };
  return {
    maxFileSizeBytes: clamp(
      input?.maxFileSizeBytes,
      base.maxFileSizeBytes,
      1024 * 1024,
      100 * 1024 * 1024 * 1024
    ),
    maxConcurrentJobs: clamp(input?.maxConcurrentJobs, base.maxConcurrentJobs, 1, 10),
    singleStepMaxBytes: clamp(
      input?.singleStepMaxBytes,
      base.singleStepMaxBytes,
      1024 * 1024,
      500 * 1024 * 1024
    ),
  };
}

export async function getOfflineConfig(db: D1Database): Promise<OfflineConfig> {
  const stored = await getSetting<Partial<OfflineConfig> | null>(db, OFFLINE_CONFIG_KEY, null);
  return sanitizeOfflineConfig(stored, DEFAULT_OFFLINE_CONFIG);
}

export async function saveOfflineConfig(
  db: D1Database,
  patch: Partial<OfflineConfig>
): Promise<OfflineConfig> {
  const current = await getOfflineConfig(db);
  const next = sanitizeOfflineConfig(patch, current);
  await setSetting(db, OFFLINE_CONFIG_KEY, next);
  return next;
}

export function extractFilenameFromHeaders(
  rawUrl: string,
  contentDisposition: string | null
): string {
  if (contentDisposition) {
    // RFC 5987 filename*=UTF-8''...
    const extMatch = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i.exec(contentDisposition);
    if (extMatch && extMatch[1]) {
      try {
        const decoded = decodeURIComponent(extMatch[1].trim().replace(/^["']|["']$/g, ''));
        if (decoded.trim()) return sanitizeFilename(decoded);
      } catch {
        // Fallback to plain filename
      }
    }
    const plainMatch = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\r\n]+)/i.exec(
      contentDisposition
    );
    const raw = plainMatch?.[1] || plainMatch?.[2];
    if (raw && raw.trim()) {
      return sanitizeFilename(raw.trim().replace(/^["']|["']$/g, ''));
    }
  }

  try {
    const u = new URL(rawUrl);
    const parts = u.pathname.split('/').filter(Boolean);
    const last = parts[parts.length - 1];
    if (last) {
      try {
        return sanitizeFilename(decodeURIComponent(last));
      } catch {
        return sanitizeFilename(last);
      }
    }
  } catch {
    // Ignore
  }
  return `download-${Date.now()}`;
}

async function sha256Hex(data: Uint8Array): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', data as BufferSource);
  const bytes = new Uint8Array(buf);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

export async function fetchWithSsrfGuard(
  rawUrl: string,
  init: RequestInit,
  env: Env,
  fetchImpl: typeof fetch = fetch
): Promise<{ response: Response; finalUrl: string }> {
  const allowPrivateHosts = isTruthyEnv(env.OFFLINE_ALLOW_PRIVATE_HOSTS);
  let currentUrl = rawUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const check = validateOfflineUrl(currentUrl, { allowPrivateHosts });
    if (!check.ok) {
      throw new Error(`SSRF 拦截：${check.reason}`);
    }

    const resp = await fetchImpl(currentUrl, {
      ...init,
      redirect: 'manual',
    });

    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get('location');
      if (!loc) {
        return { response: resp, finalUrl: currentUrl };
      }
      if (hop === MAX_REDIRECTS) {
        throw new Error('重定向次数过多（超过 5 次）');
      }
      try {
        currentUrl = new URL(loc, currentUrl).toString();
      } catch {
        throw new Error('无效的重定向目标地址');
      }
      continue;
    }

    return { response: resp, finalUrl: currentUrl };
  }

  throw new Error('重定向次数过多');
}

export interface ProbeResult {
  finalUrl: string;
  totalBytes: number | null;
  acceptRanges: boolean;
  mime: string;
  etag: string | null;
  fileName: string;
}

export async function probeRemoteUrl(
  rawUrl: string,
  env: Env,
  fetchImpl: typeof fetch = fetch
): Promise<ProbeResult> {
  let finalUrl = rawUrl;
  let totalBytes: number | null = null;
  let acceptRanges = false;
  let mime = 'application/octet-stream';
  let etag: string | null = null;
  let contentDisposition: string | null = null;

  const headRes = await fetchWithSsrfGuard(rawUrl, { method: 'HEAD' }, env, fetchImpl);
  finalUrl = headRes.finalUrl;

  if (headRes.response.ok) {
    const cl = headRes.response.headers.get('content-length');
    if (cl && /^\d+$/.test(cl.trim())) {
      totalBytes = Number(cl.trim());
    }
    const ar = (headRes.response.headers.get('accept-ranges') || '').toLowerCase();
    acceptRanges = ar.includes('bytes');
    mime =
      (headRes.response.headers.get('content-type') || 'application/octet-stream')
        .split(';')[0]
        ?.trim() || 'application/octet-stream';
    etag = headRes.response.headers.get('etag');
    contentDisposition = headRes.response.headers.get('content-disposition');
  } else if (
    headRes.response.status === 405 ||
    headRes.response.status === 501 ||
    headRes.response.status === 403
  ) {
    // Fallback probe via GET Range: bytes=0-0
    const getRes = await fetchWithSsrfGuard(
      finalUrl,
      { method: 'GET', headers: { Range: 'bytes=0-0' } },
      env,
      fetchImpl
    );
    finalUrl = getRes.finalUrl;
    await getRes.response.body?.cancel().catch(() => {});
    if (!getRes.response.ok && getRes.response.status !== 206) {
      throw new Error(`远端返回 HTTP ${getRes.response.status}`);
    }
    const cr = getRes.response.headers.get('content-range');
    const crMatch = cr ? /bytes\s+\d+-\d+\/(\d+)/i.exec(cr) : null;
    if (getRes.response.status === 206 && crMatch?.[1]) {
      totalBytes = Number(crMatch[1]);
      acceptRanges = true;
    } else {
      const cl = getRes.response.headers.get('content-length');
      if (cl && /^\d+$/.test(cl.trim())) {
        totalBytes = Number(cl.trim());
      }
      acceptRanges = (getRes.response.headers.get('accept-ranges') || '')
        .toLowerCase()
        .includes('bytes');
    }
    mime =
      (getRes.response.headers.get('content-type') || 'application/octet-stream')
        .split(';')[0]
        ?.trim() || 'application/octet-stream';
    etag = getRes.response.headers.get('etag');
    contentDisposition = getRes.response.headers.get('content-disposition');
  } else {
    throw new Error(`远端探测失败：HTTP ${headRes.response.status}`);
  }

  // Range requires known positive totalBytes
  if (totalBytes === null || totalBytes <= 0) {
    acceptRanges = false;
  }

  return {
    finalUrl,
    totalBytes,
    acceptRanges,
    mime,
    etag,
    fileName: extractFilenameFromHeaders(finalUrl, contentDisposition),
  };
}

async function readStreamWithLimit(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number
): Promise<Uint8Array> {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(
          `文件大小超过单步下载安全上限（${Math.round(maxBytes / (1024 * 1024))} MiB）`
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export async function abortOfflineJobResources(env: Env, job: OfflineJobRow): Promise<void> {
  if (!job.file_id || !job.resolved_driver) return;
  const storageKey = job.storage_key || `files/${job.file_id}`;
  try {
    const chunksRes = await env.DB.prepare(
      'SELECT remote_id, remote_meta FROM file_chunks WHERE file_id = ?'
    )
      .bind(job.file_id)
      .all<{ remote_id: string; remote_meta: string | null }>();
    const fileRow = job.file_id ? await env.DB.prepare('SELECT storage_id FROM files WHERE id = ?').bind(job.file_id).first<{ storage_id: string | null }>() : null;
    const driver = await getDriverForFile(env, { driver: job.resolved_driver, storage_id: fileRow?.storage_id });
    await driver.abortUpload({
      storageKey,
      remoteUploadId: job.remote_upload_id ?? undefined,
      chunks: (chunksRes.results ?? []).map((ch) => ({
        remoteId: ch.remote_id,
        remoteMeta: ch.remote_meta ?? undefined,
      })),
    });
  } catch (err) {
    console.error('Offline job resource abort failed:', redactSensitiveError(err));
  }

  await env.DB.batch([
    env.DB.prepare('DELETE FROM file_chunks WHERE file_id = ?').bind(job.file_id),
    env.DB.prepare(`DELETE FROM files WHERE id = ? AND status = 'uploading'`).bind(job.file_id),
  ]);
}

async function failJob(env: Env, job: OfflineJobRow, message: string): Promise<OfflineJobRow> {
  const now = Date.now();
  const safeMsg = redactSensitiveError(message).slice(0, 500);
  await abortOfflineJobResources(env, job);
  await env.DB.prepare(
    `UPDATE offline_jobs
     SET status = 'error', error_message = ?, lease_until = 0, updated_at = ?
     WHERE id = ? AND status != 'canceled'`
  )
    .bind(safeMsg, now, job.id)
    .run();
  const updated = await env.DB.prepare('SELECT * FROM offline_jobs WHERE id = ?')
    .bind(job.id)
    .first<OfflineJobRow>();
  return updated ?? { ...job, status: 'error', error_message: safeMsg, lease_until: 0, updated_at: now };
}

/**
 * Execute one resumable step of an offline download job.
 * Returns { job, done } where done=true means no more steps needed.
 */
export async function stepOfflineJob(
  env: Env,
  jobId: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ job: OfflineJobRow | null; progressed: boolean; finished: boolean }> {
  const now = Date.now();
  const leaseUntil = now + LEASE_MS;

  // Atomically claim lease if queued/running and lease expired
  const claim = await env.DB.prepare(
    `UPDATE offline_jobs
     SET status = 'running', lease_until = ?, updated_at = ?
     WHERE id = ? AND status IN ('queued', 'running') AND lease_until <= ?`
  )
    .bind(leaseUntil, now, jobId, now)
    .run();

  const job = await env.DB.prepare('SELECT * FROM offline_jobs WHERE id = ?')
    .bind(jobId)
    .first<OfflineJobRow>();
  if (!job) {
    return { job: null, progressed: false, finished: true };
  }
  if (Number(claim.meta?.changes ?? 0) === 0) {
    const finished = job.status === 'done' || job.status === 'error' || job.status === 'canceled';
    return { job, progressed: false, finished };
  }

  const config = await getOfflineConfig(env.DB);
  const isSelfhost = isTruthyEnv(env.SELFHOST_MODE);
  const effectiveSingleStepLimit = isSelfhost
    ? config.maxFileSizeBytes
    : Math.min(config.singleStepMaxBytes, config.maxFileSizeBytes);

  try {
    // Phase 1: Probe & initialize storage upload
    if (!job.file_id || !job.resolved_driver) {
      const probe = await probeRemoteUrl(job.url, env, fetchImpl);

      if (probe.totalBytes !== null && probe.totalBytes > config.maxFileSizeBytes) {
        const failed = await failJob(
          env,
          job,
          `文件大小（${probe.totalBytes} 字节）超过离线下载最大限制（${config.maxFileSizeBytes} 字节）`
        );
        return { job: failed, progressed: true, finished: true };
      }

      if (!probe.acceptRanges) {
        if (probe.totalBytes !== null && probe.totalBytes > effectiveSingleStepLimit) {
          const failed = await failJob(
            env,
            job,
            `源站不支持 Range 分段下载，且文件大小（${Math.round(probe.totalBytes / (1024 * 1024))} MiB）超过单步安全上限（${Math.round(effectiveSingleStepLimit / (1024 * 1024))} MiB）`
          );
          return { job: failed, progressed: true, finished: true };
        }
      }

      let driver;
      try {
        driver = await selectUploadDriverV2(env, {
          ...(job.driver_choice?.startsWith('storage:')
            ? { storageId: job.driver_choice.slice(8) }
            : job.driver_choice?.startsWith('rule:')
              ? { routeId: job.driver_choice.slice(5) }
              : { requested: job.driver_choice }),
          totalSize: probe.totalBytes ?? 0,
          mime: probe.mime,
          fileName: job.file_name || probe.fileName,
          folderId: job.folder_id,
        });
      } catch (err) {
        if (err instanceof StorageQuotaError) {
          const failed = await failJob(env, job, err.message);
          return { job: failed, progressed: true, finished: true };
        }
        throw err;
      }

      const fileId = crypto.randomUUID();
      const rawFinalName = job.file_name?.trim()
        ? sanitizeFilename(job.file_name.trim())
        : probe.fileName;
      const finalFileName = await resolveUniqueFileName(env.DB, job.folder_id, rawFinalName);
      const isR2Like = driver.type === 'r2' || driver.type === 'local';
      let storageKey = `files/${fileId}`;
      let remoteUploadId: string | null = null;
      const uploadChunkConfig = await getUploadConfig(env.DB);
      const chunkSize = isR2Like
        ? R2_OFFLINE_CHUNK_SIZE
        : automaticUploadChunkSize(
            driver.type,
            driver.capabilities,
            driver.type === 'telegram'
              ? uploadChunkConfig.telegramConcurrency
              : uploadChunkConfig.proxyConcurrency
          );
      const expectedChunks =
        probe.totalBytes !== null && probe.totalBytes > 0
          ? Math.max(1, Math.ceil(probe.totalBytes / chunkSize))
          : 1;

      if (isR2Like) {
        if (probe.acceptRanges && probe.totalBytes !== null && probe.totalBytes > chunkSize) {
          const mp = await env.R2_BUCKET.createMultipartUpload(storageKey, {
            httpMetadata: { contentType: probe.mime },
          });
          remoteUploadId = mp.uploadId;
        }
      } else {
        const initMeta = await driver.initUpload({
          fileId,
          fileName: finalFileName,
          totalSize: probe.totalBytes ?? 0,
          mime: probe.mime,
          chunkSize,
        });
        storageKey = initMeta.storageKey;
        remoteUploadId = initMeta.remoteUploadId ?? null;
      }

      const ts = Date.now();
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO files (id, folder_id, name, size, mime, sha256, driver, storage_id, storage_key, chunk_size, chunk_count, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 'uploading', ?, ?)`
        ).bind(
          fileId,
          job.folder_id,
          finalFileName,
          probe.totalBytes ?? 0,
          probe.mime,
          driver.type,
          driver.instanceId,
          storageKey,
          chunkSize,
          expectedChunks,
          ts,
          ts
        ),
        env.DB.prepare(
          `UPDATE offline_jobs
           SET url = ?, file_name = ?, resolved_driver = ?, file_id = ?, storage_key = ?,
               remote_upload_id = ?, total_bytes = ?, chunk_size = ?, accept_ranges = ?,
               mime = ?, etag = ?, lease_until = 0, updated_at = ?
           WHERE id = ?`
        ).bind(
          probe.finalUrl,
          finalFileName,
          driver.id,
          fileId,
          storageKey,
          remoteUploadId,
          probe.totalBytes,
          chunkSize,
          probe.acceptRanges ? 1 : 0,
          probe.mime,
          probe.etag,
          ts,
          job.id
        ),
      ]);

      const refreshed = await env.DB.prepare('SELECT * FROM offline_jobs WHERE id = ?')
        .bind(job.id)
        .first<OfflineJobRow>();
      return { job: refreshed, progressed: true, finished: false };
    }

    // Re-verify not canceled
    const latest = await env.DB.prepare('SELECT status FROM offline_jobs WHERE id = ?')
      .bind(job.id)
      .first<{ status: OfflineJobStatus }>();
    if (!latest || latest.status === 'canceled') {
      await abortOfflineJobResources(env, job);
      return { job, progressed: false, finished: true };
    }

    const storageKey = job.storage_key || `files/${job.file_id}`;
    const fileRow2 = job.file_id ? await env.DB.prepare('SELECT storage_id FROM files WHERE id = ?').bind(job.file_id).first<{ storage_id: string | null }>() : null;
    const driver = await getDriverForFile(env, { driver: job.resolved_driver, storage_id: fileRow2?.storage_id });

    // Phase 2A: Non-Range source (single-step download)
    if (job.accept_ranges === 0) {
      const { response } = await fetchWithSsrfGuard(job.url, { method: 'GET' }, env, fetchImpl);
      if (!response.ok) {
        const failed = await failJob(env, job, `远端下载失败：HTTP ${response.status}`);
        return { job: failed, progressed: true, finished: true };
      }

      const bytes = await readStreamWithLimit(response.body, effectiveSingleStepLimit);
      const totalSize = bytes.byteLength;
      const fileSha256 = totalSize <= 50 * 1024 * 1024 ? await sha256Hex(bytes) : null;
      const ts = Date.now();

      if (driver.type === 'r2' || driver.type === 'local') {
        await env.R2_BUCKET.put(storageKey, bytes, { httpMetadata: { contentType: job.mime } });
        await env.DB.batch([
          env.DB.prepare(
            `UPDATE files SET size = ?, sha256 = ?, chunk_size = 0, chunk_count = 1, status = 'ready', updated_at = ? WHERE id = ?`
          ).bind(totalSize, fileSha256, ts, job.file_id),
          env.DB.prepare(
            `UPDATE offline_jobs
             SET status = 'done', total_bytes = ?, downloaded_bytes = ?, lease_until = 0, completed_at = ?, updated_at = ?
             WHERE id = ?`
          ).bind(totalSize, totalSize, ts, ts, job.id),
        ]);
        await recordQuotaDelta(env.DB, { workerRequests: 1, r2ClassA: 1 }).catch(() => {});
      } else {
        // Proxy drivers: split buffer using the job's recorded chunk size
        const proxyChunkSize = job.chunk_size > 0 ? job.chunk_size : TG_CHUNK_SIZE;
        const chunkCount = totalSize === 0 ? 0 : Math.ceil(totalSize / proxyChunkSize);
        const stmts: D1PreparedStatement[] = [];
        for (let idx = 0; idx < chunkCount; idx++) {
          const start = idx * proxyChunkSize;
          const end = Math.min(totalSize, start + proxyChunkSize);
          const slice = bytes.subarray(start, end);
          const chSha = await sha256Hex(slice);
          const ab = slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength) as ArrayBuffer;
          if (!driver.uploadChunk) throw new Error('Driver does not support chunk upload');
          const res = await driver.uploadChunk({
            fileId: job.file_id,
            storageKey,
            chunkIndex: idx,
            body: ab,
            size: slice.byteLength,
          });
          stmts.push(
            env.DB.prepare(
              `INSERT OR REPLACE INTO file_chunks (file_id, chunk_index, size, sha256, remote_id, remote_meta, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)`
            ).bind(
              job.file_id,
              idx,
              slice.byteLength,
              chSha,
              res.remoteId,
              res.remoteMeta ? JSON.stringify(res.remoteMeta) : null,
              ts
            )
          );
        }
        stmts.push(
          env.DB.prepare(
            `UPDATE files SET size = ?, sha256 = ?, chunk_size = ?, chunk_count = ?, status = 'ready', updated_at = ? WHERE id = ?`
          ).bind(totalSize, fileSha256, proxyChunkSize, chunkCount, ts, job.file_id),
          env.DB.prepare(
            `UPDATE offline_jobs
             SET status = 'done', total_bytes = ?, downloaded_bytes = ?, next_chunk_index = ?, lease_until = 0, completed_at = ?, updated_at = ?
             WHERE id = ?`
          ).bind(totalSize, totalSize, chunkCount, ts, ts, job.id)
        );
        await env.DB.batch(stmts);
        await recordQuotaDelta(env.DB, { workerRequests: 1, tgUploads: chunkCount }).catch(() => {});
      }

      const doneJob = await env.DB.prepare('SELECT * FROM offline_jobs WHERE id = ?')
        .bind(job.id)
        .first<OfflineJobRow>();
      return { job: doneJob, progressed: true, finished: true };
    }

    // Phase 2B: Range-capable source (resumable chunk-by-chunk step)
    const totalBytes = job.total_bytes ?? 0;
    const chunkSize = job.chunk_size > 0 ? job.chunk_size : R2_OFFLINE_CHUNK_SIZE;
    const chunkIdx = job.next_chunk_index;
    const start = chunkIdx * chunkSize;
    const end = Math.min(totalBytes - 1, start + chunkSize - 1);

    if (totalBytes === 0 || start >= totalBytes) {
      // Nothing left to fetch — finalize
      const ts = Date.now();
      await env.DB.batch([
        env.DB.prepare(`UPDATE files SET status = 'ready', updated_at = ? WHERE id = ?`).bind(
          ts,
          job.file_id
        ),
        env.DB.prepare(
          `UPDATE offline_jobs SET status = 'done', lease_until = 0, completed_at = ?, updated_at = ? WHERE id = ?`
        ).bind(ts, ts, job.id),
      ]);
      const doneJob = await env.DB.prepare('SELECT * FROM offline_jobs WHERE id = ?')
        .bind(job.id)
        .first<OfflineJobRow>();
      return { job: doneJob, progressed: true, finished: true };
    }

    const { response } = await fetchWithSsrfGuard(
      job.url,
      { method: 'GET', headers: { Range: `bytes=${start}-${end}` } },
      env,
      fetchImpl
    );

    const expectedLen = end - start + 1;
    if (response.status !== 206 && !(response.status === 200 && start === 0 && expectedLen === totalBytes)) {
      const failed = await failJob(
        env,
        job,
        `远端分段请求失败：期望 HTTP 206，实际返回 HTTP ${response.status}`
      );
      return { job: failed, progressed: true, finished: true };
    }

    const chunkBytes = await readStreamWithLimit(response.body, expectedLen + 1024);
    if (chunkBytes.byteLength !== expectedLen) {
      const failed = await failJob(
        env,
        job,
        `远端分段字节数不匹配：期望 ${expectedLen}，实际 ${chunkBytes.byteLength}`
      );
      return { job: failed, progressed: true, finished: true };
    }

    const ts = Date.now();
    const newDownloaded = job.downloaded_bytes + chunkBytes.byteLength;
    const isFinalChunk = newDownloaded >= totalBytes;
    const uploadedParts: Array<{ partNumber: number; etag: string }> = JSON.parse(
      job.uploaded_parts || '[]'
    );

    if (driver.type === 'r2' || driver.type === 'local') {
      if (job.remote_upload_id) {
        const mp = env.R2_BUCKET.resumeMultipartUpload(storageKey, job.remote_upload_id);
        const part = await mp.uploadPart(chunkIdx + 1, chunkBytes);
        uploadedParts.push({ partNumber: chunkIdx + 1, etag: part.etag });
        if (isFinalChunk) {
          await mp.complete(uploadedParts);
          await env.DB.batch([
            env.DB.prepare(
              `UPDATE files SET size = ?, chunk_count = ?, status = 'ready', updated_at = ? WHERE id = ?`
            ).bind(totalBytes, uploadedParts.length, ts, job.file_id),
            env.DB.prepare(
              `UPDATE offline_jobs
               SET status = 'done', downloaded_bytes = ?, next_chunk_index = ?, uploaded_parts = ?,
                   lease_until = 0, completed_at = ?, updated_at = ?
               WHERE id = ?`
            ).bind(newDownloaded, chunkIdx + 1, JSON.stringify(uploadedParts), ts, ts, job.id),
          ]);
          await recordQuotaDelta(env.DB, { workerRequests: 1, r2ClassA: 2 }).catch(() => {});
        } else {
          await env.DB.prepare(
            `UPDATE offline_jobs
             SET downloaded_bytes = ?, next_chunk_index = ?, uploaded_parts = ?, lease_until = 0, updated_at = ?
             WHERE id = ?`
          )
            .bind(newDownloaded, chunkIdx + 1, JSON.stringify(uploadedParts), ts, job.id)
            .run();
          await recordQuotaDelta(env.DB, { r2ClassA: 1 }).catch(() => {});
        }
      } else {
        // Single-chunk R2 file
        const fileSha256 = await sha256Hex(chunkBytes);
        await env.R2_BUCKET.put(storageKey, chunkBytes, {
          httpMetadata: { contentType: job.mime },
        });
        await env.DB.batch([
          env.DB.prepare(
            `UPDATE files SET size = ?, sha256 = ?, chunk_size = 0, chunk_count = 1, status = 'ready', updated_at = ? WHERE id = ?`
          ).bind(totalBytes, fileSha256, ts, job.file_id),
          env.DB.prepare(
            `UPDATE offline_jobs
             SET status = 'done', downloaded_bytes = ?, next_chunk_index = ?, lease_until = 0, completed_at = ?, updated_at = ?
             WHERE id = ?`
          ).bind(newDownloaded, chunkIdx + 1, ts, ts, job.id),
        ]);
        await recordQuotaDelta(env.DB, { workerRequests: 1, r2ClassA: 1 }).catch(() => {});
      }
    } else {
      // Telegram chunk upload
      const chSha = await sha256Hex(chunkBytes);
      const ab = chunkBytes.buffer.slice(
        chunkBytes.byteOffset,
        chunkBytes.byteOffset + chunkBytes.byteLength
      ) as ArrayBuffer;
      if (!driver.uploadChunk) throw new Error('Driver does not support chunk upload');
          const res = await driver.uploadChunk({
        fileId: job.file_id,
        storageKey,
        chunkIndex: chunkIdx,
        body: ab,
        size: chunkBytes.byteLength,
      });

      const stmts: D1PreparedStatement[] = [
        env.DB.prepare(
          `INSERT OR REPLACE INTO file_chunks (file_id, chunk_index, size, sha256, remote_id, remote_meta, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          job.file_id,
          chunkIdx,
          chunkBytes.byteLength,
          chSha,
          res.remoteId,
          res.remoteMeta ? JSON.stringify(res.remoteMeta) : null,
          ts
        ),
      ];

      if (isFinalChunk) {
        const fileSha = chunkIdx === 0 ? chSha : null;
        stmts.push(
          env.DB.prepare(
            `UPDATE files SET size = ?, sha256 = ?, chunk_count = ?, status = 'ready', updated_at = ? WHERE id = ?`
          ).bind(totalBytes, fileSha, chunkIdx + 1, ts, job.file_id),
          env.DB.prepare(
            `UPDATE offline_jobs
             SET status = 'done', downloaded_bytes = ?, next_chunk_index = ?, lease_until = 0, completed_at = ?, updated_at = ?
             WHERE id = ?`
          ).bind(newDownloaded, chunkIdx + 1, ts, ts, job.id)
        );
      } else {
        stmts.push(
          env.DB.prepare(
            `UPDATE offline_jobs
             SET downloaded_bytes = ?, next_chunk_index = ?, lease_until = 0, updated_at = ?
             WHERE id = ?`
          ).bind(newDownloaded, chunkIdx + 1, ts, job.id)
        );
      }
      await env.DB.batch(stmts);
      await recordQuotaDelta(env.DB, { tgUploads: 1 }).catch(() => {});
    }

    const updated = await env.DB.prepare('SELECT * FROM offline_jobs WHERE id = ?')
      .bind(job.id)
      .first<OfflineJobRow>();
    return { job: updated, progressed: true, finished: isFinalChunk };
  } catch (err) {
    const failed = await failJob(env, job, err instanceof Error ? err.message : String(err));
    return { job: failed, progressed: true, finished: true };
  }
}

export async function runOfflineJobLoop(
  env: Env,
  jobId: string,
  maxSteps: number,
  fetchImpl: typeof fetch = fetch
): Promise<OfflineJobRow | null> {
  let lastJob: OfflineJobRow | null = null;
  for (let i = 0; i < maxSteps; i++) {
    const res = await stepOfflineJob(env, jobId, fetchImpl);
    lastJob = res.job;
    if (res.finished || !res.progressed) break;
  }
  return lastJob;
}

export async function resumeStalledOfflineJobs(
  env: Env,
  maxJobs = 5
): Promise<{ checked: number; stepped: number }> {
  const now = Date.now();
  const rows = await env.DB.prepare(
    `SELECT id FROM offline_jobs
     WHERE status IN ('queued', 'running') AND lease_until <= ?
     ORDER BY created_at ASC LIMIT ?`
  )
    .bind(now, maxJobs)
    .all<{ id: string }>();

  const list = rows.results ?? [];
  let stepped = 0;
  const maxSteps = isTruthyEnv(env.SELFHOST_MODE) ? 1000 : 3;
  for (const row of list) {
    const res = await runOfflineJobLoop(env, row.id, maxSteps);
    if (res) stepped++;
  }
  return { checked: list.length, stepped };
}
