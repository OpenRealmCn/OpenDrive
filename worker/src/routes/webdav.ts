import { audit } from '../utils/audit';
import { deleteFileWithRefCount } from '../utils/dedup';
import { automaticUploadChunkSize, type DriverId } from '@shared/types';
import { Hono, type Context } from 'hono';
import { getDriverForFile, selectUploadDriverV2, StorageQuotaError } from '../drivers/router';
import { isTruthyEnv, type Env } from '../env';
import { getClientIp } from '../middleware/auth';
import {
  getEffectiveR2Limits,
  getR2UsedBytes,
  getSetting,
  getUploadConfig,
  recordQuotaDelta,
} from '../utils/quota';
import { parseRangeHeader, redactSensitiveError, sanitizeFilename } from '../utils/range';
import { resumeExactStream, withExactContentLength } from '../utils/exactStream';
import { pipeToFixedLength } from '../utils/nativeStream';
import { authenticateWebDav } from '../utils/webdavAuth';
import {
  buildLockXml,
  buildPropfindXml,
  buildProppatchXml,
  decodeDavPath,
  encodeDavHref,
  formatRfc1123,
  parseDavDestination,
  parsePropfindRequest,
  type DavResource,
} from '../utils/webdavXml';

export const webdavRoutes = new Hono<{ Bindings: Env }>();

const DAV_ALLOW =
  'OPTIONS, PROPFIND, PROPPATCH, MKCOL, GET, HEAD, PUT, DELETE, COPY, MOVE, LOCK, UNLOCK';
const R2_MULTIPART_CHUNK = 8 * 1024 * 1024; // 8 MiB (>= 5 MiB R2 minimum part size)

interface FolderRow {
  id: string;
  parent_id: string | null;
  name: string;
  created_at: number;
  updated_at: number;
}

interface FileRow {
  id: string;
  folder_id: string | null;
  name: string;
  size: number;
  mime: string;
  sha256: string | null;
  driver: DriverId;
  storage_id?: string | null;
  storage_key: string | null;
  content_ref_id?: string | null;
  chunk_size: number;
  chunk_count: number;
  created_at: number;
  updated_at: number;
}

type ResolvedTarget =
  | { kind: 'root'; folderId: null; segments: [] }
  | { kind: 'folder'; folder: FolderRow; segments: string[] }
  | { kind: 'file'; file: FileRow; parentFolderId: string | null; segments: string[] }
  | { kind: 'missing'; parentFolderId: string | null; name: string; segments: string[] }
  | { kind: 'missing_parent'; segments: string[] };

async function findFolderByParentAndName(
  db: D1Database,
  parentId: string | null,
  name: string
): Promise<FolderRow | null> {
  if (parentId === null) {
    return db
      .prepare(
        'SELECT id, parent_id, name, created_at, updated_at FROM folders WHERE parent_id IS NULL AND name = ? AND deleted_at IS NULL'
      )
      .bind(name)
      .first<FolderRow>();
  }
  return db
    .prepare(
      'SELECT id, parent_id, name, created_at, updated_at FROM folders WHERE parent_id = ? AND name = ? AND deleted_at IS NULL'
    )
    .bind(parentId, name)
    .first<FolderRow>();
}

async function findFileByFolderAndName(
  db: D1Database,
  folderId: string | null,
  name: string
): Promise<FileRow | null> {
  if (folderId === null) {
    return db
      .prepare(
        `SELECT id, folder_id, name, size, mime, sha256, driver, storage_key, chunk_size, chunk_count, created_at, updated_at
         FROM files WHERE folder_id IS NULL AND name = ? AND status = 'ready' AND deleted_at IS NULL
         ORDER BY updated_at DESC LIMIT 1`
      )
      .bind(name)
      .first<FileRow>();
  }
  return db
    .prepare(
      `SELECT id, folder_id, name, size, mime, sha256, driver, storage_key, chunk_size, chunk_count, created_at, updated_at
       FROM files WHERE folder_id = ? AND name = ? AND status = 'ready' AND deleted_at IS NULL
       ORDER BY updated_at DESC LIMIT 1`
    )
    .bind(folderId, name)
    .first<FileRow>();
}

async function resolveDavTarget(db: D1Database, segments: string[]): Promise<ResolvedTarget> {
  if (segments.length === 0) {
    return { kind: 'root', folderId: null, segments: [] };
  }

  let currentFolderId: string | null = null;
  for (let i = 0; i < segments.length - 1; i++) {
    const folder = await findFolderByParentAndName(db, currentFolderId, segments[i]!);
    if (!folder) {
      return { kind: 'missing_parent', segments };
    }
    currentFolderId = folder.id;
  }

  const leafName = segments[segments.length - 1]!;
  const folder = await findFolderByParentAndName(db, currentFolderId, leafName);
  if (folder) {
    return { kind: 'folder', folder, segments };
  }

  const file = await findFileByFolderAndName(db, currentFolderId, leafName);
  if (file) {
    return { kind: 'file', file, parentFolderId: currentFolderId, segments };
  }

  return { kind: 'missing', parentFolderId: currentFolderId, name: leafName, segments };
}

function makeFileEtag(file: Pick<FileRow, 'id' | 'sha256' | 'updated_at' | 'size'>): string {
  if (file.sha256) return `"${file.sha256.slice(0, 32)}"`;
  return `"${file.id}-${file.size}-${file.updated_at}"`;
}

function makeFolderEtag(id: string, updatedAt: number): string {
  return `"dir-${id}-${updatedAt}"`;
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

function concatBytes(chunks: Uint8Array[], totalLen: number): Uint8Array {
  const out = new Uint8Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

async function* iterateFixedChunks(
  stream: ReadableStream<Uint8Array> | null,
  chunkSize: number
): AsyncGenerator<Uint8Array> {
  if (!stream) return;
  const reader = stream.getReader();
  let pending: Uint8Array[] = [];
  let pendingLen = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      let view = value;
      while (view.byteLength > 0) {
        const need = chunkSize - pendingLen;
        if (view.byteLength < need) {
          pending.push(view);
          pendingLen += view.byteLength;
          break;
        }
        pending.push(view.subarray(0, need));
        pendingLen += need;
        yield concatBytes(pending, pendingLen);
        pending = [];
        pendingLen = 0;
        view = view.subarray(need);
      }
    }
    if (pendingLen > 0) {
      yield concatBytes(pending, pendingLen);
    }
  } finally {
    reader.releaseLock();
  }
}

async function deleteFileRecord(env: Env, file: Pick<FileRow, 'id' | 'driver' | 'storage_key'>): Promise<void> {
  await deleteFileWithRefCount(env, file.id);
}

async function deleteFolderCascade(env: Env, folderId: string): Promise<void> {
  const folderIds: string[] = [folderId];
  const queue: string[] = [folderId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const sub = await env.DB.prepare(
      'SELECT id FROM folders WHERE parent_id = ? AND deleted_at IS NULL'
    )
      .bind(cur)
      .all<{ id: string }>();
    for (const row of sub.results ?? []) {
      folderIds.push(row.id);
      queue.push(row.id);
    }
  }

  const now = Date.now();
  for (const fid of folderIds) {
    const filesInFolder = await env.DB.prepare(
      `SELECT id, driver, storage_key FROM files WHERE folder_id = ? AND deleted_at IS NULL`
    )
      .bind(fid)
      .all<{ id: string; driver: DriverId; storage_key: string | null }>();
    for (const f of filesInFolder.results ?? []) {
      await deleteFileRecord(env, f);
    }
    await env.DB.prepare('UPDATE folders SET deleted_at = ?, updated_at = ? WHERE id = ?')
      .bind(now, now, fid)
      .run();
  }
}

async function isFolderDescendant(
  db: D1Database,
  candidateChildId: string | null,
  ancestorId: string
): Promise<boolean> {
  let cur = candidateChildId;
  let guard = 0;
  while (cur && guard < 128) {
    if (cur === ancestorId) return true;
    const row = await db
      .prepare('SELECT parent_id FROM folders WHERE id = ? AND deleted_at IS NULL')
      .bind(cur)
      .first<{ parent_id: string | null }>();
    cur = row?.parent_id ?? null;
    guard++;
  }
  return false;
}

async function copySingleFile(
  env: Env,
  src: FileRow,
  destFolderId: string | null,
  destName: string
): Promise<void> {
  const newId = crypto.randomUUID();
  const newStorageKey = `files/${newId}`;
  const now = Date.now();

  if (src.driver === 'r2' || src.driver === 'local') {
    const srcKey = src.storage_key || `files/${src.id}`;
    const obj = await env.R2_BUCKET.get(srcKey);
    if (!obj || !obj.body) {
      throw new Error('Source R2 object missing');
    }
    const isNodeLocal = isTruthyEnv(env.SELFHOST_MODE) && isTruthyEnv(env.LOCAL_STORAGE);
    if (isNodeLocal || src.size <= R2_MULTIPART_CHUNK) {
      const data = isNodeLocal ? obj.body : await obj.arrayBuffer();
      await env.R2_BUCKET.put(newStorageKey, data, {
        httpMetadata: { contentType: src.mime },
      });
    } else {
      const mp = await env.R2_BUCKET.createMultipartUpload(newStorageKey, {
        httpMetadata: { contentType: src.mime },
      });
      const parts: R2UploadedPart[] = [];
      let partNum = 1;
      try {
        for await (const chunk of iterateFixedChunks(obj.body, R2_MULTIPART_CHUNK)) {
          const uploaded = await mp.uploadPart(partNum, chunk);
          parts.push({ partNumber: partNum, etag: uploaded.etag });
          partNum++;
        }
        await mp.complete(parts);
      } catch (err) {
        await mp.abort().catch(() => {});
        throw err;
      }
    }
    await env.DB.prepare(
      `INSERT INTO files (id, folder_id, name, size, mime, sha256, driver, storage_key, chunk_size, chunk_count, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'r2', ?, ?, ?, 'ready', ?, ?)`
    )
      .bind(
        newId,
        destFolderId,
        destName,
        src.size,
        src.mime,
        src.sha256,
        newStorageKey,
        src.chunk_size,
        src.chunk_count,
        now,
        now
      )
      .run();
    await recordQuotaDelta(env.DB, { r2ClassA: 1, r2ClassB: 1 }).catch(() => {});
    return;
  }

  // Telegram: clone metadata + chunk references
  const srcChunks = await env.DB.prepare(
    'SELECT chunk_index, size, sha256, remote_id, remote_meta FROM file_chunks WHERE file_id = ? ORDER BY chunk_index ASC'
  )
    .bind(src.id)
    .all<{
      chunk_index: number;
      size: number;
      sha256: string | null;
      remote_id: string;
      remote_meta: string | null;
    }>();

  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `INSERT INTO files (id, folder_id, name, size, mime, sha256, driver, storage_key, chunk_size, chunk_count, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?)`
    ).bind(
      newId,
      destFolderId,
      destName,
      src.size,
      src.mime,
      src.sha256,
      src.driver,
      newStorageKey,
      src.chunk_size,
      src.chunk_count,
      now,
      now
    ),
  ];

  for (const ch of srcChunks.results ?? []) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO file_chunks (file_id, chunk_index, size, sha256, remote_id, remote_meta, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).bind(newId, ch.chunk_index, ch.size, ch.sha256, ch.remote_id, ch.remote_meta, now)
    );
  }
  await env.DB.batch(stmts);
}

async function copyFolderRecursive(
  env: Env,
  srcFolderId: string,
  destParentId: string | null,
  destName: string,
  recursive: boolean
): Promise<void> {
  const now = Date.now();
  const newFolderId = crypto.randomUUID();
  await env.DB.prepare(
    'INSERT INTO folders (id, parent_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
  )
    .bind(newFolderId, destParentId, destName, now, now)
    .run();

  if (!recursive) return;

  const [childFolders, childFiles] = await Promise.all([
    env.DB.prepare('SELECT id, name FROM folders WHERE parent_id = ? AND deleted_at IS NULL')
      .bind(srcFolderId)
      .all<{ id: string; name: string }>(),
    env.DB.prepare(
      `SELECT id, folder_id, name, size, mime, sha256, driver, storage_key, chunk_size, chunk_count, created_at, updated_at
       FROM files WHERE folder_id = ? AND status = 'ready' AND deleted_at IS NULL`
    )
      .bind(srcFolderId)
      .all<FileRow>(),
  ]);

  for (const f of childFiles.results ?? []) {
    await copySingleFile(env, f, newFolderId, f.name);
  }
  for (const sub of childFolders.results ?? []) {
    await copyFolderRecursive(env, sub.id, newFolderId, sub.name, true);
  }
}

async function handlePropfind(c: Context<{ Bindings: Env }>, segments: string[]): Promise<Response> {
  const depthRaw = (c.req.header('Depth') || '1').trim().toLowerCase();
  if (depthRaw === 'infinity') {
    return new Response(
      '<?xml version="1.0" encoding="utf-8"?><D:error xmlns:D="DAV:"><D:propfind-finite-depth/></D:error>',
      {
        status: 403,
        headers: { 'Content-Type': 'application/xml; charset=utf-8' },
      }
    );
  }
  const depth = depthRaw === '0' ? 0 : 1;

  const target = await resolveDavTarget(c.env.DB, segments);
  if (target.kind === 'missing' || target.kind === 'missing_parent') {
    return new Response('Not Found', { status: 404 });
  }

  const bodyText = await c.req.text().catch(() => '');
  const propReq = parsePropfindRequest(bodyText);

  const [usedBytes, r2Limits] = await Promise.all([
    getR2UsedBytes(c.env.DB),
    getEffectiveR2Limits(c.env),
  ]);
  const availableBytes = Math.max(0, r2Limits.hardLimitBytes - usedBytes);
  const resources: DavResource[] = [];

  if (target.kind === 'file') {
    const f = target.file;
    resources.push({
      href: encodeDavHref(segments, false),
      displayName: f.name,
      isCollection: false,
      size: f.size,
      mime: f.mime,
      createdAt: f.created_at,
      updatedAt: f.updated_at,
      etag: makeFileEtag(f),
    });
  } else {
    const folderId = target.kind === 'root' ? null : target.folder.id;
    const now = Date.now();
    const createdAt = target.kind === 'root' ? now : target.folder.created_at;
    const updatedAt = target.kind === 'root' ? now : target.folder.updated_at;
    const displayName = target.kind === 'root' ? 'OpenDrive' : target.folder.name;

    resources.push({
      href: encodeDavHref(segments, true),
      displayName,
      isCollection: true,
      size: 0,
      mime: 'httpd/unix-directory',
      createdAt,
      updatedAt,
      etag: makeFolderEtag(folderId ?? 'root', updatedAt),
      quotaUsedBytes: usedBytes,
      quotaAvailableBytes: availableBytes,
    });

    if (depth === 1) {
      const [subFolders, subFiles] = await Promise.all([
        folderId === null
          ? c.env.DB.prepare(
              'SELECT id, parent_id, name, created_at, updated_at FROM folders WHERE parent_id IS NULL AND deleted_at IS NULL ORDER BY name ASC'
            ).all<FolderRow>()
          : c.env.DB.prepare(
              'SELECT id, parent_id, name, created_at, updated_at FROM folders WHERE parent_id = ? AND deleted_at IS NULL ORDER BY name ASC'
            )
              .bind(folderId)
              .all<FolderRow>(),
        folderId === null
          ? c.env.DB.prepare(
              `SELECT id, folder_id, name, size, mime, sha256, driver, storage_key, chunk_size, chunk_count, created_at, updated_at
               FROM files WHERE folder_id IS NULL AND status = 'ready' AND deleted_at IS NULL ORDER BY name ASC`
            ).all<FileRow>()
          : c.env.DB.prepare(
              `SELECT id, folder_id, name, size, mime, sha256, driver, storage_key, chunk_size, chunk_count, created_at, updated_at
               FROM files WHERE folder_id = ? AND status = 'ready' AND deleted_at IS NULL ORDER BY name ASC`
            )
              .bind(folderId)
              .all<FileRow>(),
      ]);

      for (const sf of subFolders.results ?? []) {
        resources.push({
          href: encodeDavHref([...segments, sf.name], true),
          displayName: sf.name,
          isCollection: true,
          size: 0,
          mime: 'httpd/unix-directory',
          createdAt: sf.created_at,
          updatedAt: sf.updated_at,
          etag: makeFolderEtag(sf.id, sf.updated_at),
          quotaUsedBytes: usedBytes,
          quotaAvailableBytes: availableBytes,
        });
      }

      // Deduplicate same-name files in listing (keep most recently updated)
      const seenNames = new Set<string>((subFolders.results ?? []).map((sf) => sf.name));
      for (const f of (subFiles.results ?? []).sort((a, b) => b.updated_at - a.updated_at)) {
        if (seenNames.has(f.name)) continue;
        seenNames.add(f.name);
        resources.push({
          href: encodeDavHref([...segments, f.name], false),
          displayName: f.name,
          isCollection: false,
          size: f.size,
          mime: f.mime,
          createdAt: f.created_at,
          updatedAt: f.updated_at,
          etag: makeFileEtag(f),
        });
      }
    }
  }

  await recordQuotaDelta(c.env.DB, { workerRequests: 1 }).catch(() => {});
  const xml = buildPropfindXml(resources, propReq);
  return new Response(xml, {
    status: 207,
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      DAV: '1, 2',
    },
  });
}

async function handleGetOrHead(
  c: Context<{ Bindings: Env }>,
  segments: string[],
  isHead: boolean
): Promise<Response> {
  const target = await resolveDavTarget(c.env.DB, segments);
  if (target.kind === 'missing' || target.kind === 'missing_parent') {
    return new Response('Not Found', { status: 404 });
  }
  if (target.kind === 'root' || target.kind === 'folder') {
    return new Response(isHead ? null : 'OpenDrive WebDAV Collection', {
      status: 200,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        DAV: '1, 2',
      },
    });
  }

  const file = target.file;
  const headers = new Headers({
    'Content-Type': file.mime || 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Last-Modified': formatRfc1123(file.updated_at),
    ETag: makeFileEtag(file),
    'Cache-Control': 'private, no-cache',
  });

  if (file.size === 0) {
    headers.set('Content-Length', '0');
    return new Response(isHead ? null : new Uint8Array(0), { status: 200, headers });
  }

  const rangeRes = parseRangeHeader(c.req.header('Range'), file.size);
  if (rangeRes.kind === 'invalid') {
    headers.set('Content-Range', `bytes */${file.size}`);
    return new Response(null, { status: 416, headers });
  }

  const requestedRange =
    rangeRes.kind === 'valid'
      ? rangeRes.range
      : { start: 0, end: file.size - 1 };

  const contentLength = requestedRange.end - requestedRange.start + 1;
  headers.set('Content-Length', String(contentLength));
  if (rangeRes.kind === 'valid') {
    headers.set('Content-Range', `bytes ${requestedRange.start}-${requestedRange.end}/${file.size}`);
  }

  if (isHead) {
    return new Response(null, { status: rangeRes.kind === 'valid' ? 206 : 200, headers });
  }

  let chunks: Array<{ chunkIndex: number; size: number; remoteId: string; remoteMeta?: string }> =
    [];
  const driver = await getDriverForFile(c.env, file);
  if (driver.capabilities.chunked) {
    const ownerIdForRead = file.content_ref_id || file.id;
    const rows = await c.env.DB.prepare(
      'SELECT chunk_index, size, remote_id, remote_meta FROM file_chunks WHERE file_id = ? ORDER BY chunk_index ASC'
    )
      .bind(ownerIdForRead)
      .all<{ chunk_index: number; size: number; remote_id: string; remote_meta: string | null }>();
    chunks = (rows.results ?? []).map((r) => ({
      chunkIndex: r.chunk_index,
      size: r.size,
      remoteId: r.remote_id,
      remoteMeta: r.remote_meta ?? undefined,
    }));
  }
  const { stream, actualRange } = await driver.openDownloadStream({
    file: {
      id: file.id,
      size: file.size,
      mime: file.mime,
      storageKey: file.storage_key || `files/${file.id}`,
    },
    chunks,
    range: requestedRange,
    maxChunks: Number.MAX_SAFE_INTEGER,
  });

  const actualLen = requestedRange.end - requestedRange.start + 1;
  headers.set('Content-Length', String(actualLen));
  const isPartial =
    rangeRes.kind === 'valid' || actualRange.start !== 0 || actualRange.end !== file.size - 1;
  if (isPartial) {
    headers.set('Content-Range', `bytes ${actualRange.start}-${actualRange.end}/${file.size}`);
  }

  await recordQuotaDelta(c.env.DB, {
    workerRequests: 1,
    r2ClassB: file.driver === 'r2' ? 1 : 0,
  }).catch(() => {});

  const nativeBody = pipeToFixedLength(stream, actualLen, undefined, (promise) => {
    try { c.executionCtx.waitUntil(promise); } catch { /* selfhost */ }
  });
  if (nativeBody) {
    return new Response(nativeBody, {
      status: isPartial ? 206 : 200,
      headers,
    });
  }

  const resumed = resumeExactStream({
    expectedBytes: actualLen,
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
        maxChunks: Number.MAX_SAFE_INTEGER,
      });
      return next.stream;
    },
  });
  return new Response(withExactContentLength(resumed, actualLen), {
    status: isPartial ? 206 : 200,
    headers,
  });
}

async function handlePut(c: Context<{ Bindings: Env }>, segments: string[]): Promise<Response> {
  if (segments.length === 0) {
    return new Response('Method Not Allowed', { status: 405 });
  }

  const target = await resolveDavTarget(c.env.DB, segments);
  if (target.kind === 'missing_parent') {
    return new Response('Conflict: parent collection does not exist', { status: 409 });
  }
  if (target.kind === 'folder' || target.kind === 'root') {
    return new Response('Method Not Allowed: cannot PUT onto collection', { status: 405 });
  }

  const parentFolderId = target.kind === 'file' ? target.parentFolderId : target.parentFolderId;
  const rawName = target.kind === 'file' ? target.file.name : target.name;
  const safeName = sanitizeFilename(rawName);
  const existingFile = target.kind === 'file' ? target.file : null;
  const mime =
    (c.req.header('Content-Type') || 'application/octet-stream').split(';')[0]?.trim() ||
    'application/octet-stream';

  const clHeader = c.req.header('Content-Length');
  const knownSize =
    clHeader !== undefined && /^\d+$/.test(clHeader.trim()) ? Number(clHeader.trim()) : null;

  let driver;
  try {
    driver = await selectUploadDriverV2(c.env, { requested: 'auto', totalSize: knownSize ?? 0, mime, fileName: safeName, folderId: parentFolderId });
  } catch (err) {
    if (err instanceof StorageQuotaError) {
      return new Response(err.message, { status: err.status });
    }
    throw err;
  }

  const fileId = crypto.randomUUID();
  const storageKey = driver.id === 'telegram' ? (c.env.TG_CHANNEL_ID?.trim() || `files/${fileId}`) : `files/${fileId}`;
  const now = Date.now();
  let totalBytes = 0;
  let sha256: string | null = null;
  let chunkSize = 0;
  let chunkCount = 1;

  if (driver.type === 'r2' || driver.type === 'local') {
    if (knownSize === 0) {
      const empty = new Uint8Array(0);
      await c.env.R2_BUCKET.put(storageKey, empty, { httpMetadata: { contentType: mime } });
      totalBytes = 0;
      sha256 = await sha256Hex(empty);
      await recordQuotaDelta(c.env.DB, { r2ClassA: 1 }).catch(() => {});
    } else if (isTruthyEnv(c.env.SELFHOST_MODE) && isTruthyEnv(c.env.LOCAL_STORAGE)) {
      if (!c.req.raw.body) {
        const empty = new Uint8Array(0);
        await c.env.R2_BUCKET.put(storageKey, empty, { httpMetadata: { contentType: mime } });
        totalBytes = 0;
        sha256 = await sha256Hex(empty);
      } else {
        const hashChunks: Uint8Array[] = [];
        let canHash = true;
        const counter = new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            totalBytes += chunk.byteLength;
            if (canHash) {
              if (totalBytes <= R2_MULTIPART_CHUNK) {
                hashChunks.push(chunk.slice());
              } else {
                canHash = false;
                hashChunks.length = 0;
              }
            }
            controller.enqueue(chunk);
          },
        });
        const piped = c.req.raw.body.pipeThrough(counter);
        await c.env.R2_BUCKET.put(storageKey, piped, { httpMetadata: { contentType: mime } });
        if (canHash) {
          const merged = new Uint8Array(totalBytes);
          let off = 0;
          for (const ch of hashChunks) {
            merged.set(ch, off);
            off += ch.byteLength;
          }
          sha256 = await sha256Hex(merged);
        }
      }
      await recordQuotaDelta(c.env.DB, { r2ClassA: 1 }).catch(() => {});
    } else if (knownSize !== null && knownSize <= R2_MULTIPART_CHUNK) {
      const buf = new Uint8Array(await c.req.arrayBuffer());
      totalBytes = buf.byteLength;
      sha256 = await sha256Hex(buf);
      await c.env.R2_BUCKET.put(storageKey, buf, { httpMetadata: { contentType: mime } });
      await recordQuotaDelta(c.env.DB, { r2ClassA: 1 }).catch(() => {});
    } else {
      // Stream via R2 multipart upload (8 MiB parts) for large or chunked bodies
      let multipart: R2MultipartUpload | null = null;
      const parts: R2UploadedPart[] = [];
      let firstChunk: Uint8Array | null = null;
      let partNum = 1;
      try {
        for await (const chunk of iterateFixedChunks(c.req.raw.body, R2_MULTIPART_CHUNK)) {
          totalBytes += chunk.byteLength;
          if (!multipart && firstChunk === null) {
            firstChunk = chunk;
            continue;
          }
          if (!multipart && firstChunk !== null) {
            multipart = await c.env.R2_BUCKET.createMultipartUpload(storageKey, {
              httpMetadata: { contentType: mime },
            });
            const p1 = await multipart.uploadPart(partNum, firstChunk);
            parts.push({ partNumber: partNum, etag: p1.etag });
            partNum++;
            firstChunk = null;
          }
          const uploaded = await multipart!.uploadPart(partNum, chunk);
          parts.push({ partNumber: partNum, etag: uploaded.etag });
          partNum++;
        }

        if (multipart) {
          await multipart.complete(parts);
          chunkSize = R2_MULTIPART_CHUNK;
          chunkCount = parts.length;
          await recordQuotaDelta(c.env.DB, { r2ClassA: parts.length + 2 }).catch(() => {});
        } else {
          const single = firstChunk ?? new Uint8Array(0);
          totalBytes = single.byteLength;
          sha256 = await sha256Hex(single);
          await c.env.R2_BUCKET.put(storageKey, single, { httpMetadata: { contentType: mime } });
          await recordQuotaDelta(c.env.DB, { r2ClassA: 1 }).catch(() => {});
        }
      } catch (err) {
        if (multipart) await multipart.abort().catch(() => {});
        throw err;
      }
    }
  } else {
    // Proxy drivers: split body using the configured (hard-limit-clamped) chunk size
    const uploadChunkConfig = await getUploadConfig(c.env.DB);
    chunkSize = automaticUploadChunkSize(
      driver.type,
      driver.capabilities,
      driver.type === 'telegram'
        ? uploadChunkConfig.telegramConcurrency
        : uploadChunkConfig.proxyConcurrency
    );
    const uploadedChunks: Array<{
      chunkIndex: number;
      size: number;
      sha256: string;
      remoteId: string;
      remoteMeta?: string;
    }> = [];
    let idx = 0;
    try {
      for await (const chunk of iterateFixedChunks(c.req.raw.body, chunkSize)) {
        const chunkHash = await sha256Hex(chunk);
        const ab = chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength) as ArrayBuffer;
        if (!driver.uploadChunk) throw new Error('Driver does not support chunk upload');
        const res = await driver.uploadChunk({
          fileId,
          storageKey,
          chunkIndex: idx,
          body: ab,
          size: chunk.byteLength,
        });
        uploadedChunks.push({
          chunkIndex: idx,
          size: chunk.byteLength,
          sha256: chunkHash,
          remoteId: res.remoteId,
          remoteMeta: res.remoteMeta ? JSON.stringify(res.remoteMeta) : undefined,
        });
        totalBytes += chunk.byteLength;
        idx++;
      }
      if (uploadedChunks.length === 0) {
        // 0-byte file on Telegram: upload a 0-byte marker or store empty
        const empty = new Uint8Array(0);
        sha256 = await sha256Hex(empty);
        chunkCount = 0;
      } else {
        chunkCount = uploadedChunks.length;
        if (uploadedChunks.length === 1) {
          sha256 = uploadedChunks[0]!.sha256;
        }
      }
    } catch (err) {
      await driver
        .abortUpload({
          storageKey,
          chunks: uploadedChunks.map((ch) => ({
            remoteId: ch.remoteId,
            remoteMeta: ch.remoteMeta,
          })),
        })
        .catch(() => {});
      throw err;
    }

    const batchStmts: D1PreparedStatement[] = [
      c.env.DB.prepare(
        `INSERT INTO files (id, folder_id, name, size, mime, sha256, driver, storage_key, chunk_size, chunk_count, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?)`
      ).bind(
        fileId,
        parentFolderId,
        safeName,
        totalBytes,
        mime,
        sha256,
        driver.id,
        storageKey,
        chunkSize,
        chunkCount,
        now,
        now
      ),
    ];
    for (const ch of uploadedChunks) {
      batchStmts.push(
        c.env.DB.prepare(
          `INSERT INTO file_chunks (file_id, chunk_index, size, sha256, remote_id, remote_meta, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).bind(fileId, ch.chunkIndex, ch.size, ch.sha256, ch.remoteId, ch.remoteMeta ?? null, now)
      );
    }
    await c.env.DB.batch(batchStmts);
    await recordQuotaDelta(c.env.DB, {
      workerRequests: 1,
      tgUploads: uploadedChunks.length,
    }).catch(() => {});

    if (existingFile) {
      await deleteFileRecord(c.env, existingFile);
      return new Response(null, {
        status: 204,
        headers: { ETag: makeFileEtag({ id: fileId, sha256, updated_at: now, size: totalBytes }) },
      });
    }
    return new Response(null, {
      status: 201,
      headers: { ETag: makeFileEtag({ id: fileId, sha256, updated_at: now, size: totalBytes }) },
    });
  }

  // Insert R2 file record
  await c.env.DB.prepare(
    `INSERT INTO files (id, folder_id, name, size, mime, sha256, driver, storage_key, chunk_size, chunk_count, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'r2', ?, ?, ?, 'ready', ?, ?)`
  )
    .bind(
      fileId,
      parentFolderId,
      safeName,
      totalBytes,
      mime,
      sha256,
      storageKey,
      chunkSize,
      chunkCount,
      now,
      now
    )
    .run();

  await recordQuotaDelta(c.env.DB, { workerRequests: 1 }).catch(() => {});

  if (existingFile) {
    await deleteFileRecord(c.env, existingFile);
    return new Response(null, {
      status: 204,
      headers: { ETag: makeFileEtag({ id: fileId, sha256, updated_at: now, size: totalBytes }) },
    });
  }
  return new Response(null, {
    status: 201,
    headers: { ETag: makeFileEtag({ id: fileId, sha256, updated_at: now, size: totalBytes }) },
  });
}

async function handleMkcol(c: Context<{ Bindings: Env }>, segments: string[]): Promise<Response> {
  if (segments.length === 0) {
    return new Response('Method Not Allowed', { status: 405 });
  }
  // RFC 4918 §9.3.1: MKCOL with unsupported request body must return 415
  const bodyBuf = await c.req.arrayBuffer().catch(() => new ArrayBuffer(0));
  if (bodyBuf.byteLength > 0) {
    return new Response('Unsupported Media Type', { status: 415 });
  }

  const target = await resolveDavTarget(c.env.DB, segments);
  if (target.kind === 'missing_parent') {
    return new Response('Conflict: parent collection does not exist', { status: 409 });
  }
  if (target.kind !== 'missing') {
    return new Response('Method Not Allowed: resource already exists', { status: 405 });
  }

  const safeName = sanitizeFilename(target.name);
  const now = Date.now();
  await c.env.DB.prepare(
    'INSERT INTO folders (id, parent_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
  )
    .bind(crypto.randomUUID(), target.parentFolderId, safeName, now, now)
    .run();

  await recordQuotaDelta(c.env.DB, { workerRequests: 1 }).catch(() => {});
  return new Response(null, { status: 201 });
}

async function handleDelete(c: Context<{ Bindings: Env }>, segments: string[]): Promise<Response> {
  if (segments.length === 0) {
    return new Response('Forbidden: cannot delete root collection', { status: 403 });
  }
  const target = await resolveDavTarget(c.env.DB, segments);
  if (target.kind === 'missing' || target.kind === 'missing_parent') {
    return new Response('Not Found', { status: 404 });
  }
  if (target.kind === 'file') {
    await deleteFileRecord(c.env, target.file);
  } else if (target.kind === 'folder') {
    await deleteFolderCascade(c.env, target.folder.id);
  }
  await recordQuotaDelta(c.env.DB, { workerRequests: 1 }).catch(() => {});
  return new Response(null, { status: 204 });
}

async function handleMoveOrCopy(
  c: Context<{ Bindings: Env }>,
  segments: string[],
  isMove: boolean
): Promise<Response> {
  if (segments.length === 0) {
    return new Response('Forbidden', { status: 403 });
  }
  const destSegments = parseDavDestination(c.req.header('Destination'));
  if (!destSegments || destSegments.length === 0) {
    return new Response('Bad Request: invalid Destination header', { status: 400 });
  }

  if (
    segments.length === destSegments.length &&
    segments.every((s, i) => s === destSegments[i])
  ) {
    return new Response('Forbidden: source and destination are identical', { status: 403 });
  }

  const overwrite = (c.req.header('Overwrite') || 'T').trim().toUpperCase() !== 'F';
  const [src, dest] = await Promise.all([
    resolveDavTarget(c.env.DB, segments),
    resolveDavTarget(c.env.DB, destSegments),
  ]);

  if (src.kind === 'missing' || src.kind === 'missing_parent' || src.kind === 'root') {
    return new Response('Not Found', { status: 404 });
  }
  if (dest.kind === 'missing_parent') {
    return new Response('Conflict: destination parent does not exist', { status: 409 });
  }
  if (dest.kind === 'root') {
    return new Response('Forbidden', { status: 403 });
  }

  const destExisted = dest.kind === 'file' || dest.kind === 'folder';
  if (destExisted && !overwrite) {
    return new Response('Precondition Failed', { status: 412 });
  }

  const destParentId =
    dest.kind === 'missing'
      ? dest.parentFolderId
      : dest.kind === 'file'
        ? dest.parentFolderId
        : dest.folder.parent_id;
  const destName = sanitizeFilename(destSegments[destSegments.length - 1]!);

  if (src.kind === 'folder') {
    const intoSelf = await isFolderDescendant(c.env.DB, destParentId, src.folder.id);
    if (intoSelf) {
      return new Response('Conflict: cannot move/copy folder into itself', { status: 409 });
    }
  }

  if (destExisted) {
    if (dest.kind === 'file') {
      await deleteFileRecord(c.env, dest.file);
    } else if (dest.kind === 'folder') {
      await deleteFolderCascade(c.env, dest.folder.id);
    }
  }

  const now = Date.now();
  if (isMove) {
    if (src.kind === 'file') {
      await c.env.DB.prepare(
        'UPDATE files SET folder_id = ?, name = ?, updated_at = ? WHERE id = ?'
      )
        .bind(destParentId, destName, now, src.file.id)
        .run();
    } else {
      await c.env.DB.prepare(
        'UPDATE folders SET parent_id = ?, name = ?, updated_at = ? WHERE id = ?'
      )
        .bind(destParentId, destName, now, src.folder.id)
        .run();
    }
  } else {
    const depthHeader = (c.req.header('Depth') || 'infinity').trim().toLowerCase();
    const recursive = depthHeader !== '0';
    if (src.kind === 'file') {
      await copySingleFile(c.env, src.file, destParentId, destName);
    } else {
      await copyFolderRecursive(c.env, src.folder.id, destParentId, destName, recursive);
    }
  }

  await recordQuotaDelta(c.env.DB, { workerRequests: 1 }).catch(() => {});
  return new Response(null, { status: destExisted ? 204 : 201 });
}

async function handleWebDavRequest(c: Context<{ Bindings: Env }>): Promise<Response> {
  const ip = getClientIp(c);
  const auth = await authenticateWebDav(c.env.DB, ip, c.req.header('Authorization'));
  if (!auth.ok) {
    const headers = new Headers({ 'Content-Type': 'text/plain; charset=utf-8' });
    if (auth.status === 401) {
      headers.set('WWW-Authenticate', 'Basic realm="OpenDrive WebDAV", charset="UTF-8"');
    }
    if (auth.retryAfterSec) {
      headers.set('Retry-After', String(auth.retryAfterSec));
    }
    return new Response(auth.message, { status: auth.status, headers });
  }

  const method = c.req.method.toUpperCase();
  if (method === 'OPTIONS') {
    return new Response(null, {
      status: 200,
      headers: {
        DAV: '1, 2',
        Allow: DAV_ALLOW,
        'MS-Author-Via': 'DAV',
        'Content-Length': '0',
      },
    });
  }

  const segments = decodeDavPath(c.req.path, '/dav');
  if (segments === null) {
    return new Response('Bad Request: invalid path', { status: 400 });
  }

  const isWriteMethod =
    method === 'PUT' ||
    method === 'DELETE' ||
    method === 'MKCOL' ||
    method === 'COPY' ||
    method === 'MOVE' ||
    method === 'PROPPATCH' ||
    method === 'LOCK' ||
    method === 'UNLOCK';

  if (isWriteMethod) {
    if (auth.config.readOnly) {
      return new Response('Forbidden: WebDAV is in read-only mode', { status: 403 });
    }
    const readOnlyBreaker = await getSetting<boolean>(c.env.DB, 'read_only_circuit_breaker', false);
    if (readOnlyBreaker) {
      return new Response('Service Unavailable: read-only circuit breaker active', { status: 503 });
    }
  }

  try {
    switch (method) {
      case 'PROPFIND':
        return await handlePropfind(c, segments);
      case 'GET':
        return await handleGetOrHead(c, segments, false);
      case 'HEAD':
        return await handleGetOrHead(c, segments, true);
      case 'PUT': {
        const res = await handlePut(c, segments);
        if (res.status >= 200 && res.status < 300) {
          await audit(c, 'webdav.put', '/' + segments.join('/'), { status: res.status });
        }
        return res;
      }
      case 'MKCOL': {
        const res = await handleMkcol(c, segments);
        if (res.status >= 200 && res.status < 300) {
          await audit(c, 'webdav.mkcol', '/' + segments.join('/'));
        }
        return res;
      }
      case 'DELETE': {
        const res = await handleDelete(c, segments);
        if (res.status >= 200 && res.status < 300) {
          await audit(c, 'webdav.delete', '/' + segments.join('/'));
        }
        return res;
      }
      case 'MOVE': {
        const res = await handleMoveOrCopy(c, segments, true);
        if (res.status >= 200 && res.status < 300) {
          await audit(c, 'webdav.move', '/' + segments.join('/'), {
            destination: c.req.header('Destination') || null,
          });
        }
        return res;
      }
      case 'COPY': {
        const res = await handleMoveOrCopy(c, segments, false);
        if (res.status >= 200 && res.status < 300) {
          await audit(c, 'webdav.copy', '/' + segments.join('/'), {
            destination: c.req.header('Destination') || null,
          });
        }
        return res;
      }
      case 'PROPPATCH': {
        const target = await resolveDavTarget(c.env.DB, segments);
        if (target.kind === 'missing' || target.kind === 'missing_parent') {
          return new Response('Not Found', { status: 404 });
        }
        const isCol = target.kind === 'root' || target.kind === 'folder';
        const bodyXml = await c.req.text().catch(() => '');
        const xml = buildProppatchXml(encodeDavHref(segments, isCol), bodyXml);
        return new Response(xml, {
          status: 207,
          headers: { 'Content-Type': 'application/xml; charset=utf-8' },
        });
      }
      case 'LOCK': {
        const token = `urn:uuid:${crypto.randomUUID()}`;
        const depth = c.req.header('Depth') || '0';
        const xml = buildLockXml({ token, depth, timeoutSec: 3600 });
        return new Response(xml, {
          status: 200,
          headers: {
            'Content-Type': 'application/xml; charset=utf-8',
            'Lock-Token': `<${token}>`,
          },
        });
      }
      case 'UNLOCK':
        return new Response(null, { status: 204 });
      default:
        return new Response('Method Not Allowed', {
          status: 405,
          headers: { Allow: DAV_ALLOW },
        });
    }
  } catch (err) {
    console.error('WebDAV handler error:', redactSensitiveError(err));
    return new Response('Internal Server Error', { status: 500 });
  }
}

webdavRoutes.all('/', handleWebDavRequest);
webdavRoutes.all('/*', handleWebDavRequest);
