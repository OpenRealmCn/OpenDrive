import { audit } from '../utils/audit';
import { triggerAutoPreheat } from '../cdn/preheat';
import {
  PROXY_UPLOAD_CHUNK_HARD_CAP_BYTES,
  R2_DEFAULT_CHUNK_SIZE,
  R2_MAX_SIGN_PARTS,
  R2_SINGLE_UPLOAD_MAX,
  automaticUploadChunkSize,
  recommendedProxyUploadConcurrency,
  TG_CHUNK_SIZE,
  UPLOAD_PRESIGN_TTL_SEC,
  UPLOAD_SESSION_TTL_MS,
  type DriverId,
  type UploadDriverChoice,
  type UploadInitResponse,
  type UploadPrecheckResponse,
  type UploadMode,
  type UploadSessionStatus,
  type UploadedPartRecord,
} from '@shared/types';
import { Hono } from 'hono';
import { RateLimitedError } from '../drivers/errors';
import {
  getDriverForFile,
  selectUploadDriverV2,
  StorageQuotaError,
} from '../drivers/router';
import { enforceUploadChoice, UploadChoiceError } from '../drivers/uploadChoice';
import { resolveUniqueFileName } from '../utils/filename';
import { deleteTelegramMessage, parseTelegramBotPool, resolveBotForMeta, TelegramRateLimitError } from '../drivers/telegram';
import { isTruthyEnv, type Env } from '../env';
import { requireAdmin } from '../middleware/auth';
import { tryInstantUpload } from '../utils/dedup';
import { releaseChunkMemory, tryAcquireChunkMemory } from '../utils/chunkMemory';
import { getUploadConfig, recordQuotaDelta } from '../utils/quota';
import { jsonError, jsonOk, sanitizeFilename } from '../utils/range';

function isProxyChunkUpload(env: Env, driver: DriverId): boolean {
  return driver !== 'r2' || isTruthyEnv(env.LOCAL_STORAGE);
}

export const uploadRoutes = new Hono<{ Bindings: Env }>();
uploadRoutes.use('*', requireAdmin);

interface UploadSessionRow {
  id: string;
  file_id: string;
  driver: DriverId;
  storage_id?: string | null;
  remote_upload_id: string | null;
  total_size: number;
  chunk_size: number;
  chunk_count: number;
  uploaded_parts: string;
  expires_at: number;
  created_at: number;
}

function parseUploadedParts(raw: string): UploadedPartRecord[] {
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? (arr as UploadedPartRecord[]) : [];
  } catch {
    return [];
  }
}

async function loadProxyUploadedParts(db: D1Database, fileId: string): Promise<UploadedPartRecord[]> {
  const chunks = await db
    .prepare(
      'SELECT chunk_index, size, remote_id FROM file_chunks WHERE file_id = ? ORDER BY chunk_index ASC'
    )
    .bind(fileId)
    .all<{ chunk_index: number; size: number; remote_id: string }>();
  return (chunks.results ?? []).map((ch) => ({
    partNumber: ch.chunk_index,
    remoteId: ch.remote_id,
    size: ch.size,
  }));
}

async function findResumableUploadSession(
  db: D1Database,
  input: {
    folderId: string | null;
    name: string;
    size: number;
    sha256: string | null;
    driver: DriverId;
    storageId: string;
  }
): Promise<(UploadSessionRow & { file_name: string }) | null> {
  const now = Date.now();
  if (input.sha256) {
    // A request that carries a content hash may only resume a session with the same hash.
    // Falling back to name+size would splice a different file into the unfinished session.
    const byHash = input.folderId
      ? await db
          .prepare(
            `SELECT s.id, s.file_id, s.driver, s.storage_id, s.remote_upload_id, s.total_size, s.chunk_size, s.chunk_count, s.uploaded_parts, s.expires_at, s.created_at, f.name AS file_name
             FROM upload_sessions s
             JOIN files f ON f.id = s.file_id
             WHERE f.folder_id = ? AND f.size = ? AND f.sha256 = ? AND f.status = 'uploading'
               AND f.deleted_at IS NULL AND s.expires_at > ? AND s.driver = ? AND s.storage_id = ?
             ORDER BY s.created_at DESC LIMIT 1`
          )
          .bind(input.folderId, input.size, input.sha256, now, input.driver, input.storageId)
          .first<UploadSessionRow & { file_name: string }>()
      : await db
          .prepare(
            `SELECT s.id, s.file_id, s.driver, s.storage_id, s.remote_upload_id, s.total_size, s.chunk_size, s.chunk_count, s.uploaded_parts, s.expires_at, s.created_at, f.name AS file_name
             FROM upload_sessions s
             JOIN files f ON f.id = s.file_id
             WHERE f.folder_id IS NULL AND f.size = ? AND f.sha256 = ? AND f.status = 'uploading'
               AND f.deleted_at IS NULL AND s.expires_at > ? AND s.driver = ? AND s.storage_id = ?
             ORDER BY s.created_at DESC LIMIT 1`
          )
          .bind(input.size, input.sha256, now, input.driver, input.storageId)
          .first<UploadSessionRow & { file_name: string }>();
    return byHash ?? null;
  }

  const byName = input.folderId
    ? await db
        .prepare(
          `SELECT s.id, s.file_id, s.driver, s.storage_id, s.remote_upload_id, s.total_size, s.chunk_size, s.chunk_count, s.uploaded_parts, s.expires_at, s.created_at, f.name AS file_name
           FROM upload_sessions s
           JOIN files f ON f.id = s.file_id
           WHERE f.folder_id = ? AND f.name = ? AND f.size = ? AND f.status = 'uploading'
             AND f.deleted_at IS NULL AND s.expires_at > ? AND s.driver = ? AND s.storage_id = ?
           ORDER BY s.created_at DESC LIMIT 1`
        )
        .bind(input.folderId, input.name, input.size, now, input.driver, input.storageId)
        .first<UploadSessionRow & { file_name: string }>()
    : await db
        .prepare(
          `SELECT s.id, s.file_id, s.driver, s.storage_id, s.remote_upload_id, s.total_size, s.chunk_size, s.chunk_count, s.uploaded_parts, s.expires_at, s.created_at, f.name AS file_name
           FROM upload_sessions s
           JOIN files f ON f.id = s.file_id
           WHERE f.folder_id IS NULL AND f.name = ? AND f.size = ? AND f.status = 'uploading'
             AND f.deleted_at IS NULL AND s.expires_at > ? AND s.driver = ? AND s.storage_id = ?
           ORDER BY s.created_at DESC LIMIT 1`
        )
        .bind(input.name, input.size, now, input.driver, input.storageId)
        .first<UploadSessionRow & { file_name: string }>();
  return byName ?? null;
}

class ChunkTooLargeError extends Error {
  constructor() {
    super(`CHUNK_TOO_LARGE`);
  }
}

export async function readBoundedArrayBuffer(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  expectedLength?: number
): Promise<ArrayBuffer> {
  if (!stream) return new ArrayBuffer(0);
  const reader = stream.getReader();
  const knownLength =
    typeof expectedLength === 'number' &&
    Number.isFinite(expectedLength) &&
    expectedLength > 0 &&
    expectedLength <= maxBytes
      ? Math.floor(expectedLength)
      : 0;

  if (knownLength > 0) {
    const out = new Uint8Array(knownLength);
    let offset = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        if (offset + value.byteLength > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new ChunkTooLargeError();
        }
        if (offset + value.byteLength > knownLength) {
          // Content-Length underestimated the body; reject rather than grow without bound.
          await reader.cancel().catch(() => {});
          throw new ChunkTooLargeError();
        }
        out.set(value, offset);
        offset += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
    if (offset === knownLength) return out.buffer;
    return out.buffer.slice(0, offset);
  }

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
        throw new ChunkTooLargeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const ch of chunks) {
    out.set(ch, offset);
    offset += ch.byteLength;
  }
  return out.buffer;
}

async function sha256HexBuffer(buf: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buf);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

uploadRoutes.post('/precheck', async (c) => {
  const body = (await c.req.json().catch(() => null)) as {
    folderId?: string | null;
    name?: string;
    size?: number;
    mime?: string;
    sha256?: string;
    driver?: UploadDriverChoice;
    storageId?: string;
  } | null;

  const rawName = typeof body?.name === 'string' ? body.name.trim() : '';
  const size = typeof body?.size === 'number' ? body.size : -1;
  const sha256 =
    typeof body?.sha256 === 'string' && /^[a-fA-F0-9]{64}$/.test(body.sha256)
      ? body.sha256.toLowerCase()
      : null;

  if (!rawName || !Number.isSafeInteger(size) || size < 0 || !sha256) {
    return jsonError(c, 'INVALID_INPUT', '请提供有效的文件名、非负整数文件大小和 64 位 SHA-256', 400);
  }

  const uploadConfig = await getUploadConfig(c.env.DB);
  if (!uploadConfig.instantUploadEnabled) {
    const resp: UploadPrecheckResponse = { matched: false };
    return jsonOk(c, resp);
  }

  const folderId =
    typeof body?.folderId === 'string' && body.folderId.trim() !== ''
      ? body.folderId.trim()
      : null;

  if (folderId) {
    const folder = await c.env.DB.prepare(
      'SELECT id FROM folders WHERE id = ? AND deleted_at IS NULL'
    )
      .bind(folderId)
      .first();
    if (!folder) {
      return jsonError(c, 'NOT_FOUND', '目标目录不存在', 404);
    }
  }

  const name = sanitizeFilename(rawName);
  const mime =
    typeof body?.mime === 'string' && body.mime.trim() !== ''
      ? body.mime.trim().slice(0, 128)
      : 'application/octet-stream';
  let requestedDriver: UploadDriverChoice =
    typeof body?.driver === 'string' && body.driver.trim() ? body.driver.trim() : 'auto';
  let storageId = typeof body?.storageId === 'string' && body.storageId.trim() ? body.storageId.trim() : undefined;
  try {
    const enforced = await enforceUploadChoice(c.env, body ?? {});
    requestedDriver = enforced.requested ?? requestedDriver;
    storageId = enforced.storageId ?? (enforced.routeId ? undefined : storageId);
    if (enforced.routeId) requestedDriver = 'auto';
  } catch (err) {
    if (err instanceof UploadChoiceError) {
      return jsonError(c, err.code, err.message, err.status);
    }
    throw err;
  }

  const matchedFile = await tryInstantUpload(c.env, {
    folderId,
    name,
    size,
    mime,
    sha256,
    requestedDriver,
    storageId,
  });

  await recordQuotaDelta(c.env.DB, { workerRequests: 1 }).catch(() => {});

  if (matchedFile) {
    await audit(c, 'upload.instant', matchedFile.id, { name: matchedFile.name, size: matchedFile.size, driver: matchedFile.driver });
    const resp: UploadPrecheckResponse = {
      matched: true,
      instant: true,
      file: matchedFile,
    };
    return jsonOk(c, resp, 201);
  }

  const resp: UploadPrecheckResponse = { matched: false };
  return jsonOk(c, resp);
});

uploadRoutes.post('/init', async (c) => {
  const body = (await c.req.json().catch(() => null)) as {
    folderId?: string | null;
    name?: string;
    size?: number;
    mime?: string;
    sha256?: string;
    driver?: UploadDriverChoice;
    storageId?: string;
  } | null;

  const rawName = typeof body?.name === 'string' ? body.name.trim() : '';
  const size = typeof body?.size === 'number' ? body.size : -1;
  if (!rawName || !Number.isSafeInteger(size) || size < 0) {
    return jsonError(c, 'INVALID_INPUT', '请提供有效的文件名和非负整数文件大小（允许 0 字节空文件）', 400);
  }

  const name = sanitizeFilename(rawName);
  const mime =
    typeof body?.mime === 'string' && body.mime.trim() !== ''
      ? body.mime.trim().slice(0, 128)
      : 'application/octet-stream';
  const sha256 =
    typeof body?.sha256 === 'string' && /^[a-fA-F0-9]{64}$/.test(body.sha256)
      ? body.sha256.toLowerCase()
      : null;
  const folderId =
    typeof body?.folderId === 'string' && body.folderId.trim() !== ''
      ? body.folderId.trim()
      : null;

  if (folderId) {
    const folder = await c.env.DB.prepare(
      'SELECT id FROM folders WHERE id = ? AND deleted_at IS NULL'
    )
      .bind(folderId)
      .first();
    if (!folder) {
      return jsonError(c, 'NOT_FOUND', '目标目录不存在', 404);
    }
  }

  let requestedDriver: UploadDriverChoice =
    typeof body?.driver === 'string' && body.driver.trim() ? body.driver.trim() : 'auto';
  let requestedStorageId: string | undefined =
    typeof body?.storageId === 'string' && body.storageId.trim() ? body.storageId.trim() : undefined;
  let requestedRouteId: string | undefined;
  try {
    const enforced = await enforceUploadChoice(c.env, body ?? {});
    requestedRouteId = enforced.routeId;
    if (enforced.storageId) {
      requestedStorageId = enforced.storageId;
    } else if (enforced.routeId) {
      requestedStorageId = undefined;
      requestedDriver = 'auto';
    } else if (enforced.requested) {
      requestedDriver = enforced.requested;
      if (!requestedStorageId || enforced.requested === 'auto') requestedStorageId = undefined;
    }
  } catch (err) {
    if (err instanceof UploadChoiceError) {
      return jsonError(c, err.code, err.message, err.status);
    }
    throw err;
  }

  if (sha256) {
    const uploadConfig = await getUploadConfig(c.env.DB);
    if (uploadConfig.instantUploadEnabled) {
      const matchedFile = await tryInstantUpload(c.env, {
        folderId,
        name,
        size,
        mime,
        sha256,
        requestedDriver,
        storageId: requestedStorageId,
      });
      if (matchedFile) {
        await recordQuotaDelta(c.env.DB, { workerRequests: 1 }).catch(() => {});
        await audit(c, 'upload.instant', matchedFile.id, { name: matchedFile.name, size: matchedFile.size, driver: matchedFile.driver });
        const resp: UploadInitResponse = {
          sessionId: '',
          fileId: matchedFile.id,
          driver: matchedFile.driver,
          storageId: matchedFile.storageId ?? undefined,
          mode: 'direct-single',
          chunkSize: matchedFile.chunkSize,
          chunkCount: matchedFile.chunkCount,
          expiresAt: Date.now(),
          instant: true,
          file: matchedFile,
        };
        return jsonOk(c, resp, 201);
      }
    }
  }

  let driver;
  const cfCountry = (c.req.raw as Request & { cf?: { country?: string } }).cf?.country ?? null;
  try {
    driver = await selectUploadDriverV2(c.env, {
      requested: requestedDriver,
      storageId: requestedStorageId,
      routeId: requestedRouteId,
      totalSize: size,
      mime,
      fileName: name,
      folderId,
      country: cfCountry,
    });
  } catch (err) {
    if (err instanceof StorageQuotaError) {
      return jsonError(c, err.code, err.message, err.status);
    }
    throw err;
  }

  const resumed = await findResumableUploadSession(c.env.DB, {
    folderId,
    name,
    size,
    sha256,
    driver: driver.type,
    storageId: driver.instanceId,
  });
  if (resumed) {
    const uploadChunkConfig = await getUploadConfig(c.env.DB);
    const proxyMode = isProxyChunkUpload(c.env, resumed.driver);
    const uploadedParts = proxyMode
      ? await loadProxyUploadedParts(c.env.DB, resumed.file_id)
      : parseUploadedParts(resumed.uploaded_parts);
    const mode: UploadMode = proxyMode
      ? 'proxy-chunk'
      : resumed.remote_upload_id
        ? 'direct-multipart'
        : 'direct-single';
    const resp: UploadInitResponse = {
      sessionId: resumed.id,
      fileId: resumed.file_id,
      driver: resumed.driver,
      storageId: resumed.storage_id ?? undefined,
      mode,
      chunkSize: resumed.chunk_size,
      chunkCount: resumed.chunk_count,
      recommendedConcurrency: proxyMode
        ? recommendedProxyUploadConcurrency(
            resumed.chunk_size,
            resumed.driver === 'telegram'
              ? uploadChunkConfig.telegramConcurrency
              : uploadChunkConfig.proxyConcurrency
          )
        : undefined,
      resumed: true,
      uploadedParts,
      expiresAt: resumed.expires_at,
    };
    return jsonOk(c, resp, 200);
  }

  const fileId = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  const now = Date.now();
  const expiresAt = now + UPLOAD_SESSION_TTL_MS;

  let mode: UploadMode;
  let chunkSize: number;
  let chunkCount: number;

  const uploadChunkConfig = await getUploadConfig(c.env.DB);

  if (driver.type === 'r2' && !isTruthyEnv(c.env.LOCAL_STORAGE)) {
    if (size <= R2_SINGLE_UPLOAD_MAX) {
      mode = 'direct-single';
      chunkSize = 0;
      chunkCount = 1;
    } else {
      mode = 'direct-multipart';
      chunkSize = R2_DEFAULT_CHUNK_SIZE;
      chunkCount = Math.ceil(size / chunkSize);
    }
  } else {
    mode = 'proxy-chunk';
    const concurrency =
      driver.type === 'telegram'
        ? uploadChunkConfig.telegramConcurrency
        : uploadChunkConfig.proxyConcurrency;
    chunkSize = automaticUploadChunkSize(driver.type, driver.capabilities, concurrency);
    chunkCount = size === 0 ? 0 : Math.ceil(size / chunkSize);
  }

  const uniqueName = await resolveUniqueFileName(c.env.DB, folderId, name);
  const initRes = await driver.initUpload({
    fileId,
    fileName: uniqueName,
    totalSize: size,
    mime,
    chunkSize: chunkSize || size,
  });

  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO files (id, folder_id, name, size, mime, sha256, driver, storage_id, storage_key, chunk_size, chunk_count, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'uploading', ?, ?)`
    ).bind(
      fileId,
      folderId,
      uniqueName,
      size,
      mime,
      sha256,
      driver.type,
      driver.instanceId,
      initRes.storageKey,
      chunkSize,
      chunkCount,
      now,
      now
    ),
    c.env.DB.prepare(
      `INSERT INTO upload_sessions (id, file_id, driver, storage_id, remote_upload_id, total_size, chunk_size, chunk_count, uploaded_parts, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?)`
    ).bind(
      sessionId,
      fileId,
      driver.type,
      driver.instanceId,
      initRes.remoteUploadId ?? null,
      size,
      chunkSize,
      chunkCount,
      expiresAt,
      now
    ),
  ]);

  await recordQuotaDelta(c.env.DB, {
    workerRequests: 1,
    r2ClassA: driver.id === 'r2' ? 1 : 0,
  }).catch(() => {});

  const resp: UploadInitResponse = {
    sessionId,
    fileId,
    driver: driver.type,
    storageId: driver.instanceId,
    mode,
    chunkSize,
    chunkCount,
    requiresChunkSha256: driver.capabilities.requiresClientSha256,
    recommendedConcurrency:
      mode === 'proxy-chunk'
        ? recommendedProxyUploadConcurrency(
            chunkSize,
            driver.type === 'telegram'
              ? uploadChunkConfig.telegramConcurrency
              : uploadChunkConfig.proxyConcurrency
          )
        : undefined,
    directUploadUrl: initRes.directUploadUrl,
    expiresAt,
  };
  return jsonOk(c, resp, 201);
});

uploadRoutes.get('/:sessionId', async (c) => {
  const sessionId = c.req.param('sessionId');
  const session = await c.env.DB.prepare(
    `SELECT id, file_id, driver, storage_id, remote_upload_id, total_size, chunk_size, chunk_count, uploaded_parts, expires_at, created_at
     FROM upload_sessions WHERE id = ?`
  )
    .bind(sessionId)
    .first<UploadSessionRow>();

  if (!session) {
    return jsonError(c, 'NOT_FOUND', '上传会话不存在或已完成', 404);
  }
  if (session.expires_at <= Date.now()) {
    return jsonError(c, 'SESSION_EXPIRED', '上传会话已过期，请重新上传', 410);
  }

  const proxyMode = isProxyChunkUpload(c.env, session.driver);
  let uploadedParts = parseUploadedParts(session.uploaded_parts);
  if (proxyMode) {
    const chunks = await c.env.DB.prepare(
      'SELECT chunk_index, size, remote_id FROM file_chunks WHERE file_id = ? ORDER BY chunk_index ASC'
    )
      .bind(session.file_id)
      .all<{ chunk_index: number; size: number; remote_id: string }>();
    uploadedParts = (chunks.results ?? []).map((ch) => ({
      partNumber: ch.chunk_index,
      remoteId: ch.remote_id,
      size: ch.size,
    }));
  }

  const mode: UploadMode = proxyMode
    ? 'proxy-chunk'
    : session.remote_upload_id
      ? 'direct-multipart'
      : 'direct-single';

  const uploadChunkConfig = proxyMode ? await getUploadConfig(c.env.DB) : null;
  const status: UploadSessionStatus = {
    sessionId: session.id,
    fileId: session.file_id,
    driver: session.driver,
    storageId: session.storage_id ?? undefined,
    mode,
    totalSize: session.total_size,
    chunkSize: session.chunk_size,
    chunkCount: session.chunk_count,
    recommendedConcurrency:
      proxyMode && uploadChunkConfig
        ? recommendedProxyUploadConcurrency(
            session.chunk_size,
            session.driver === 'telegram'
              ? uploadChunkConfig.telegramConcurrency
              : uploadChunkConfig.proxyConcurrency
          )
        : undefined,
    uploadedParts,
    expiresAt: session.expires_at,
  };
  return jsonOk(c, status);
});

uploadRoutes.post('/:sessionId/sign-parts', async (c) => {
  const sessionId = c.req.param('sessionId');
  const session = await c.env.DB.prepare(
    `SELECT id, file_id, driver, storage_id, remote_upload_id, total_size, chunk_size, chunk_count, uploaded_parts, expires_at, created_at
     FROM upload_sessions WHERE id = ?`
  )
    .bind(sessionId)
    .first<UploadSessionRow>();

  if (!session) {
    return jsonError(c, 'NOT_FOUND', '上传会话不存在', 404);
  }
  if (session.expires_at <= Date.now()) {
    return jsonError(c, 'SESSION_EXPIRED', '上传会话已过期', 410);
  }
  if (session.driver !== 'r2' || !session.remote_upload_id) {
    return jsonError(c, 'INVALID_MODE', '当前上传会话不支持分片预签名', 400);
  }

  const body = (await c.req.json().catch(() => null)) as { partNumbers?: number[] } | null;
  const partNumbers = Array.isArray(body?.partNumbers) ? body.partNumbers : [];
  if (partNumbers.length === 0 || partNumbers.length > R2_MAX_SIGN_PARTS) {
    return jsonError(
      c,
      'INVALID_INPUT',
      `单次最多签发 ${R2_MAX_SIGN_PARTS} 个分片 URL`,
      400
    );
  }
  for (const pn of partNumbers) {
    if (!Number.isInteger(pn) || pn < 1 || pn > session.chunk_count) {
      return jsonError(c, 'INVALID_INPUT', `分片编号 ${pn} 超出范围 (1..${session.chunk_count})`, 400);
    }
  }

  const file = await c.env.DB.prepare('SELECT storage_key FROM files WHERE id = ?')
    .bind(session.file_id)
    .first<{ storage_key: string | null }>();

  const driver = await getDriverForFile(c.env, { driver: session.driver, storage_id: session.storage_id });
  const urls = await driver.signUploadParts!({
    storageKey: file?.storage_key || `files/${session.file_id}`,
    remoteUploadId: session.remote_upload_id,
    partNumbers,
    expiresInSec: UPLOAD_PRESIGN_TTL_SEC,
  });

  await recordQuotaDelta(c.env.DB, {
    workerRequests: 1,
    r2ClassA: partNumbers.length,
  }).catch(() => {});

  return jsonOk(c, { parts: urls });
});

uploadRoutes.put('/:sessionId/chunks/:idx', async (c) => {
  const sessionId = c.req.param('sessionId');
  const idx = Number(c.req.param('idx'));
  if (!Number.isInteger(idx) || idx < 0) {
    return jsonError(c, 'INVALID_INPUT', '无效的分片索引', 400);
  }

  const session = await c.env.DB.prepare(
    `SELECT id, file_id, driver, storage_id, remote_upload_id, total_size, chunk_size, chunk_count, uploaded_parts, expires_at, created_at
     FROM upload_sessions WHERE id = ?`
  )
    .bind(sessionId)
    .first<UploadSessionRow>();

  if (!session) {
    return jsonError(c, 'NOT_FOUND', '上传会话不存在', 404);
  }
  if (session.expires_at <= Date.now()) {
    return jsonError(c, 'SESSION_EXPIRED', '上传会话已过期', 410);
  }
  if (!isProxyChunkUpload(c.env, session.driver)) {
    return jsonError(c, 'INVALID_MODE', '当前上传会话不走 Worker 分片代理', 400);
  }
  if (idx >= session.chunk_count) {
    return jsonError(c, 'INVALID_INPUT', `分片索引 ${idx} 超出总片数 ${session.chunk_count}`, 400);
  }

  const driver = await getDriverForFile(c.env, { driver: session.driver, storage_id: session.storage_id });
  const maxAllowedChunk = Math.min(
    driver.capabilities.maxChunkSize || TG_CHUNK_SIZE,
    PROXY_UPLOAD_CHUNK_HARD_CAP_BYTES
  );

  const contentLengthHeader = c.req.header('Content-Length');
  let contentLength: number | undefined;
  if (contentLengthHeader) {
    const cl = Number(contentLengthHeader);
    if (!Number.isFinite(cl) || cl <= 0 || cl > maxAllowedChunk) {
      return jsonError(
        c,
        'CHUNK_TOO_LARGE',
        `单片大小不得超过 ${Math.round(maxAllowedChunk / (1024 * 1024))} MiB (${maxAllowedChunk} 字节)`,
        413
      );
    }
    contentLength = cl;
  }

  const remainingBytes = Math.max(0, session.total_size - idx * Math.max(session.chunk_size, 0));
  const expectedChunkBytes =
    session.chunk_size > 0
      ? Math.min(session.chunk_size, remainingBytes || session.chunk_size)
      : remainingBytes;
  const maxChunkBytes = Math.min(maxAllowedChunk, expectedChunkBytes > 0 ? expectedChunkBytes : maxAllowedChunk);
  if (contentLength !== undefined && contentLength > maxChunkBytes) {
    await c.req.raw.body?.cancel().catch(() => {});
    return jsonError(
      c,
      'CHUNK_TOO_LARGE',
      `该分片大小必须为 ${maxChunkBytes} 字节，实际为 ${contentLength} 字节`,
      413
    );
  }
  // Without Content-Length the body may be as large as this session chunk; reserve that full size.
  const reserveBytes = contentLength ?? maxChunkBytes;
  if (!tryAcquireChunkMemory(reserveBytes)) {
    await c.req.raw.body?.cancel().catch(() => {});
    c.header('Retry-After', '1');
    return jsonError(
      c,
      'WORKER_MEMORY_PRESSURE',
      '当前节点正在处理其他分片，内存紧张，请稍后重试该分片',
      503
    );
  }

  try {
    let bodyBuf: ArrayBuffer;
    try {
      bodyBuf = await readBoundedArrayBuffer(c.req.raw.body, maxChunkBytes, contentLength);
    } catch (err) {
      if (err instanceof ChunkTooLargeError) {
        return jsonError(
          c,
          'CHUNK_TOO_LARGE',
          `该分片大小不得超过 ${maxChunkBytes} 字节`,
          413
        );
      }
      throw err;
    }
    if (bodyBuf.byteLength <= 0 || bodyBuf.byteLength !== maxChunkBytes) {
      return jsonError(
        c,
        'CHUNK_TOO_LARGE',
        `该分片大小必须为 ${maxChunkBytes} 字节，实际为 ${bodyBuf.byteLength} 字节`,
        413
      );
    }

    // Optional SHA-256 integrity check
    const expectedSha = c.req.header('X-Chunk-Sha256')?.trim().toLowerCase() || null;
    let actualSha: string | null = null;
    if (expectedSha) {
      actualSha = await sha256HexBuffer(bodyBuf);
      if (actualSha !== expectedSha) {
        return jsonError(c, 'CHECKSUM_MISMATCH', '分片 SHA-256 校验失败，请重传该分片', 400);
      }
    }

    const file = await c.env.DB.prepare('SELECT storage_key FROM files WHERE id = ?')
      .bind(session.file_id)
      .first<{ storage_key: string | null }>();

    // Check if an older chunk exists for idempotent replacement
    const prevChunk = await c.env.DB.prepare(
      'SELECT remote_meta FROM file_chunks WHERE file_id = ? AND chunk_index = ?'
    )
      .bind(session.file_id, idx)
      .first<{ remote_meta: string | null }>();

    let uploaded: { remoteId: string; remoteMeta?: Record<string, unknown> };
    try {
      uploaded = await driver.uploadChunk!({
        fileId: session.file_id,
        storageKey:
          file?.storage_key ||
          (session.driver === 'telegram' ? c.env.TG_CHANNEL_ID : `files/${session.file_id}`),
        remoteUploadId: session.remote_upload_id ?? undefined,
        chunkIndex: idx,
        body: bodyBuf,
        size: bodyBuf.byteLength,
        sha256: actualSha ?? expectedSha ?? undefined,
      });
    } catch (err) {
      if (err instanceof TelegramRateLimitError || err instanceof RateLimitedError) {
        const waitSec = err.retryAfterSec ?? 5;
        c.header('Retry-After', String(waitSec));
        return jsonError(
          c,
          err instanceof TelegramRateLimitError ? 'TELEGRAM_RATE_LIMITED' : 'STORAGE_RATE_LIMITED',
          `上游存储触发频控，请在 ${waitSec} 秒后重试该分片`,
          429
        );
      }
      throw err;
    }

    const now = Date.now();
    await c.env.DB.prepare(
      `INSERT OR REPLACE INTO file_chunks (file_id, chunk_index, size, sha256, remote_id, remote_meta, storage_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        session.file_id,
        idx,
        bodyBuf.byteLength,
        actualSha ?? expectedSha,
        uploaded.remoteId,
        uploaded.remoteMeta ? JSON.stringify(uploaded.remoteMeta) : null,
        session.storage_id ?? driver.instanceId,
        now
      )
      .run();

    // Best-effort async delete old Telegram message on idempotent retry
    if (session.driver === 'telegram' && prevChunk?.remote_meta) {
      const pool = parseTelegramBotPool(c.env);
      if (pool.length > 0) {
        try {
          const prevMeta = JSON.parse(prevChunk.remote_meta) as {
            message_id?: number;
            chat_id?: string;
            bot_id?: string;
            bot_index?: number;
          };
          if (prevMeta.chat_id && typeof prevMeta.message_id === 'number') {
            const prevBot = resolveBotForMeta(pool, prevMeta);
            c.executionCtx.waitUntil(
              deleteTelegramMessage(prevBot.token, prevMeta.chat_id, prevMeta.message_id)
            );
          }
        } catch {
          // Ignore malformed previous metadata
        }
      }
    }

    await recordQuotaDelta(c.env.DB, {
      workerRequests: 1,
      tgUploads: session.driver === 'telegram' ? 1 : 0,
      r2ClassA: session.driver === 'r2' ? 1 : 0,
    }).catch(() => {});

    return jsonOk(c, { chunkIndex: idx, remoteId: uploaded.remoteId, size: bodyBuf.byteLength });
  } finally {
    releaseChunkMemory(reserveBytes);
  }
});

uploadRoutes.post('/:sessionId/complete', async (c) => {
  const sessionId = c.req.param('sessionId');
  const session = await c.env.DB.prepare(
    `SELECT id, file_id, driver, storage_id, remote_upload_id, total_size, chunk_size, chunk_count, uploaded_parts, expires_at, created_at
     FROM upload_sessions WHERE id = ?`
  )
    .bind(sessionId)
    .first<UploadSessionRow>();

  if (!session) {
    return jsonError(c, 'NOT_FOUND', '上传会话不存在', 404);
  }
  if (session.expires_at <= Date.now()) {
    return jsonError(c, 'SESSION_EXPIRED', '上传会话已过期', 410);
  }

  const file = await c.env.DB.prepare(
    'SELECT id, folder_id, name, size, mime, sha256, driver, storage_key, chunk_size, chunk_count, created_at FROM files WHERE id = ?'
  )
    .bind(session.file_id)
    .first<{
      id: string;
      folder_id: string | null;
      name: string;
      size: number;
      mime: string;
      sha256: string | null;
      driver: DriverId;
      storage_key: string | null;
      chunk_size: number;
      chunk_count: number;
      created_at: number;
    }>();

  if (!file) {
    return jsonError(c, 'NOT_FOUND', '关联文件记录不存在', 404);
  }

  const body = (await c.req.json().catch(() => null)) as {
    parts?: Array<{ partNumber: number; etag?: string }>;
    sha256?: string;
  } | null;
  const bodySha256 =
    typeof body?.sha256 === 'string' && /^[a-fA-F0-9]{64}$/.test(body.sha256)
      ? body.sha256.toLowerCase()
      : null;
  let finalSha256 = file.sha256 || bodySha256;

  if (isProxyChunkUpload(c.env, session.driver)) {
    const chunks = await c.env.DB.prepare(
      'SELECT chunk_index, size, sha256, remote_id, remote_meta FROM file_chunks WHERE file_id = ? ORDER BY chunk_index ASC'
    )
      .bind(session.file_id)
      .all<{ chunk_index: number; size: number; sha256: string | null; remote_id: string; remote_meta: string | null }>();

    const rows = chunks.results ?? [];
    if (rows.length !== session.chunk_count) {
      return jsonError(
        c,
        'INCOMPLETE_UPLOAD',
        `分片数量不完整：已上传 ${rows.length}/${session.chunk_count}`,
        400
      );
    }
    let sumSize = 0;
    for (let i = 0; i < rows.length; i++) {
      if (rows[i]!.chunk_index !== i) {
        return jsonError(c, 'INCOMPLETE_UPLOAD', `缺少分片 #${i}`, 400);
      }
      sumSize += rows[i]!.size;
    }
    if (sumSize !== session.total_size) {
      return jsonError(
        c,
        'SIZE_MISMATCH',
        `分片总大小 (${sumSize}) 与声明大小 (${session.total_size}) 不符`,
        400
      );
    }
    if (rows.length === 1 && rows[0]?.sha256) {
      if (finalSha256 && finalSha256 !== rows[0].sha256) {
        return jsonError(c, 'CHECKSUM_MISMATCH', '文件 SHA-256 校验与服务端分片不一致', 400);
      }
      finalSha256 = rows[0].sha256;
    }
    const completeDriver = await getDriverForFile(c.env, {
      driver: session.driver,
      storage_id: session.storage_id,
    });
    if (completeDriver.finalizeChunks && rows.length > 0) {
      try {
        const finalized = await completeDriver.finalizeChunks({
          fileId: session.file_id,
          storageKey: file.storage_key || `files/${session.file_id}`,
          chunks: rows.map((r) => ({
            chunkIndex: r.chunk_index,
            size: r.size,
            sha256: r.sha256,
            remoteId: r.remote_id,
            remoteMeta: r.remote_meta ?? undefined,
          })),
        });
        if (finalized.length > 0) {
          await c.env.DB.batch(
            finalized.map((fc) =>
              c.env.DB.prepare(
                'UPDATE file_chunks SET remote_id = ?, remote_meta = ? WHERE file_id = ? AND chunk_index = ?'
              ).bind(fc.remoteId, fc.remoteMeta ?? null, session.file_id, fc.chunkIndex)
            )
          );
        }
      } catch (err) {
        if (err instanceof RateLimitedError) {
          c.header('Retry-After', String(err.retryAfterSec ?? 10));
          return jsonError(c, 'STORAGE_RATE_LIMITED', err.message, 429);
        }
        const msg = err instanceof Error ? err.message : '远端分片提交失败';
        return jsonError(c, 'COMPLETE_FAILED', msg, 502);
      }
    }
    if (session.driver === 'r2' || session.driver === 'local') {
      try {
        await completeDriver.completeUpload({
          fileId: session.file_id,
          storageKey: file.storage_key || `files/${session.file_id}`,
          parts: rows.map((r) => ({ partNumber: r.chunk_index })),
          expectedSize: session.total_size,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : '本地存储合并校验失败';
        return jsonError(c, 'COMPLETE_FAILED', msg, 400);
      }
      await c.env.DB.prepare('DELETE FROM file_chunks WHERE file_id = ?')
        .bind(session.file_id)
        .run();
    }
  } else if (session.driver === 'r2') {
    const parts = Array.isArray(body?.parts) ? body.parts : [];
    if (session.total_size === 0 && !session.remote_upload_id && c.env.R2_BUCKET) {
      // 0-byte file: make sure an empty object exists even if the client skipped the direct PUT
      const key = file.storage_key || `files/${session.file_id}`;
      const head = await c.env.R2_BUCKET.head(key);
      if (!head) {
        await c.env.R2_BUCKET.put(key, new Uint8Array(0), {
          httpMetadata: { contentType: file.mime || 'application/octet-stream' },
        });
      }
    }
    if (session.remote_upload_id && parts.length !== session.chunk_count) {
      return jsonError(
        c,
        'INCOMPLETE_UPLOAD',
        `R2 分片数量不完整：提供 ${parts.length}/${session.chunk_count}`,
        400
      );
    }
    const driver = await getDriverForFile(c.env, { driver: session.driver, storage_id: session.storage_id });
    try {
      await driver.completeUpload({
        fileId: session.file_id,
        storageKey: file.storage_key || `files/${session.file_id}`,
        remoteUploadId: session.remote_upload_id ?? undefined,
        parts,
        expectedSize: session.total_size,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'R2 合并校验失败';
      return jsonError(c, 'COMPLETE_FAILED', msg, 400);
    }
  }

  if (session.total_size === 0 && !finalSha256) {
    // SHA-256 of the empty byte string
    finalSha256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
  }

  const now = Date.now();
  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE files SET status = 'ready', sha256 = ?, updated_at = ? WHERE id = ?`).bind(
      finalSha256,
      now,
      session.file_id
    ),
    c.env.DB.prepare('DELETE FROM upload_sessions WHERE id = ?').bind(session.id),
  ]);

  await Promise.all([
    recordQuotaDelta(c.env.DB, {
      workerRequests: 1,
      r2ClassA: session.driver === 'r2' ? 1 : 0,
      r2ClassB: session.driver === 'r2' ? 1 : 0, // head() verification
    }).catch(() => {}),
    audit(c, 'upload.complete', file.id, {
      name: file.name,
      size: file.size,
      driver: file.driver,
    }),
  ]);

  let waitUntilFn: ((p: Promise<unknown>) => void) | undefined;
  try {
    const ctx = c.executionCtx;
    waitUntilFn = (p) => ctx.waitUntil(p);
  } catch {
    // selfhost
  }
  await triggerAutoPreheat(
    c.env,
    {
      id: file.id,
      name: file.name,
      size: file.size,
      sha256: finalSha256,
      created_at: file.created_at,
      updated_at: now,
    },
    waitUntilFn
  );

  return jsonOk(c, {
    id: file.id,
    folderId: file.folder_id,
    name: file.name,
    size: file.size,
    mime: file.mime,
    sha256: finalSha256,
    driver: file.driver,
    chunkSize: file.chunk_size,
    chunkCount: file.chunk_count,
    status: 'ready' as const,
    createdAt: file.created_at,
    updatedAt: now,
  });
});

uploadRoutes.delete('/:sessionId', async (c) => {
  const sessionId = c.req.param('sessionId');
  const session = await c.env.DB.prepare(
    `SELECT id, file_id, driver, storage_id, remote_upload_id FROM upload_sessions WHERE id = ?`
  )
    .bind(sessionId)
    .first<{
      id: string;
      file_id: string;
      driver: DriverId;
      storage_id: string | null;
      remote_upload_id: string | null;
    }>();

  if (!session) {
    return jsonError(c, 'NOT_FOUND', '上传会话不存在', 404);
  }

  const file = await c.env.DB.prepare('SELECT storage_key FROM files WHERE id = ?')
    .bind(session.file_id)
    .first<{ storage_key: string | null }>();
  const chunks = await c.env.DB.prepare(
    'SELECT remote_id, remote_meta FROM file_chunks WHERE file_id = ?'
  )
    .bind(session.file_id)
    .all<{ remote_id: string; remote_meta: string | null }>();

  try {
    const driver = await getDriverForFile(c.env, { driver: session.driver, storage_id: session.storage_id });
    await driver.abortUpload({
      storageKey: file?.storage_key || `files/${session.file_id}`,
      remoteUploadId: session.remote_upload_id ?? undefined,
      chunks: (chunks.results ?? []).map((ch) => ({
        remoteId: ch.remote_id,
        remoteMeta: ch.remote_meta ?? undefined,
      })),
    });
  } catch (err) {
    console.error('Abort upload remote cleanup failed:', err);
  }

  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM file_chunks WHERE file_id = ?').bind(session.file_id),
    c.env.DB.prepare('DELETE FROM upload_sessions WHERE id = ?').bind(session.id),
    c.env.DB.prepare('DELETE FROM files WHERE id = ? AND status = \'uploading\'').bind(
      session.file_id
    ),
  ]);

  await recordQuotaDelta(c.env.DB, { workerRequests: 1 }).catch(() => {});
  return jsonOk(c, { aborted: true, sessionId });
});
