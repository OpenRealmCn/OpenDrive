import { audit } from '../utils/audit';
import type { FileItem, FolderItem } from '@shared/types';
import { Hono } from 'hono';
import { getDriverById } from '../drivers/router';
import type { Env } from '../env';
import { requireAdmin } from '../middleware/auth';
import { recordQuotaDelta } from '../utils/quota';
import { jsonError, jsonOk, sanitizeFilename } from '../utils/range';

export const folderRoutes = new Hono<{ Bindings: Env }>();
folderRoutes.use('*', requireAdmin);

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
  driver: 'r2' | 'telegram' | 'b2';
  storage_key: string | null;
  chunk_size: number;
  chunk_count: number;
  status: 'uploading' | 'ready' | 'deleted';
  created_at: number;
  updated_at: number;
}

function mapFolder(row: FolderRow): FolderItem {
  return {
    id: row.id,
    parentId: row.parent_id,
    name: row.name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapFile(row: FileRow): FileItem {
  return {
    id: row.id,
    folderId: row.folder_id,
    name: row.name,
    size: row.size,
    mime: row.mime,
    sha256: row.sha256,
    driver: row.driver,
    chunkSize: row.chunk_size,
    chunkCount: row.chunk_count,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function buildBreadcrumbs(
  db: D1Database,
  folderId: string | null
): Promise<Array<{ id: string; name: string }>> {
  const crumbs: Array<{ id: string; name: string }> = [];
  let curId = folderId;
  let guard = 0;
  while (curId && guard < 32) {
    guard++;
    const row = await db
      .prepare('SELECT id, parent_id, name FROM folders WHERE id = ? AND deleted_at IS NULL')
      .bind(curId)
      .first<{ id: string; parent_id: string | null; name: string }>();
    if (!row) break;
    crumbs.unshift({ id: row.id, name: row.name });
    curId = row.parent_id;
  }
  return crumbs;
}

folderRoutes.get('/', async (c) => {
  const parentIdRaw = c.req.query('parentId');
  const parentId = parentIdRaw && parentIdRaw.trim() !== '' ? parentIdRaw.trim() : null;
  const q = c.req.query('q')?.trim() || '';
  const page = Math.max(1, Number(c.req.query('page') || 1) || 1);
  const limit = Math.min(200, Math.max(1, Number(c.req.query('limit') || 50) || 50));
  const offset = (page - 1) * limit;

  let currentFolder: FolderItem | null = null;
  if (parentId) {
    const row = await c.env.DB.prepare(
      'SELECT id, parent_id, name, created_at, updated_at FROM folders WHERE id = ? AND deleted_at IS NULL'
    )
      .bind(parentId)
      .first<FolderRow>();
    if (!row) {
      return jsonError(c, 'NOT_FOUND', '目录不存在', 404);
    }
    currentFolder = mapFolder(row);
  }

  let foldersRes: D1Result<FolderRow>;
  let filesRes: D1Result<FileRow>;
  let totalFiles = 0;

  if (q) {
    const like = `%${q}%`;
    foldersRes = await c.env.DB.prepare(
      `SELECT id, parent_id, name, created_at, updated_at FROM folders
       WHERE deleted_at IS NULL AND name LIKE ? ORDER BY name ASC LIMIT 100`
    )
      .bind(like)
      .all<FolderRow>();
    filesRes = await c.env.DB.prepare(
      `SELECT id, folder_id, name, size, mime, sha256, driver, storage_key, chunk_size, chunk_count, status, created_at, updated_at
       FROM files WHERE deleted_at IS NULL AND status = 'ready' AND name LIKE ?
       ORDER BY updated_at DESC LIMIT ? OFFSET ?`
    )
      .bind(like, limit, offset)
      .all<FileRow>();
    const cnt = await c.env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM files WHERE deleted_at IS NULL AND status = 'ready' AND name LIKE ?`
    )
      .bind(like)
      .first<{ cnt: number }>();
    totalFiles = Number(cnt?.cnt ?? 0);
  } else {
    foldersRes = parentId
      ? await c.env.DB.prepare(
          `SELECT id, parent_id, name, created_at, updated_at FROM folders
           WHERE parent_id = ? AND deleted_at IS NULL ORDER BY name ASC`
        )
          .bind(parentId)
          .all<FolderRow>()
      : await c.env.DB.prepare(
          `SELECT id, parent_id, name, created_at, updated_at FROM folders
           WHERE parent_id IS NULL AND deleted_at IS NULL ORDER BY name ASC`
        ).all<FolderRow>();

    filesRes = parentId
      ? await c.env.DB.prepare(
          `SELECT id, folder_id, name, size, mime, sha256, driver, storage_key, chunk_size, chunk_count, status, created_at, updated_at
           FROM files WHERE folder_id = ? AND status = 'ready' AND deleted_at IS NULL
           ORDER BY updated_at DESC LIMIT ? OFFSET ?`
        )
          .bind(parentId, limit, offset)
          .all<FileRow>()
      : await c.env.DB.prepare(
          `SELECT id, folder_id, name, size, mime, sha256, driver, storage_key, chunk_size, chunk_count, status, created_at, updated_at
           FROM files WHERE folder_id IS NULL AND status = 'ready' AND deleted_at IS NULL
           ORDER BY updated_at DESC LIMIT ? OFFSET ?`
        )
          .bind(limit, offset)
          .all<FileRow>();

    const cnt = parentId
      ? await c.env.DB.prepare(
          `SELECT COUNT(*) AS cnt FROM files WHERE folder_id = ? AND status = 'ready' AND deleted_at IS NULL`
        )
          .bind(parentId)
          .first<{ cnt: number }>()
      : await c.env.DB.prepare(
          `SELECT COUNT(*) AS cnt FROM files WHERE folder_id IS NULL AND status = 'ready' AND deleted_at IS NULL`
        ).first<{ cnt: number }>();
    totalFiles = Number(cnt?.cnt ?? 0);
  }

  const breadcrumbs = await buildBreadcrumbs(c.env.DB, parentId);
  return jsonOk(c, {
    folder: currentFolder,
    breadcrumbs,
    folders: (foldersRes.results ?? []).map(mapFolder),
    files: (filesRes.results ?? []).map(mapFile),
    page,
    limit,
    totalFiles,
  });
});

folderRoutes.post('/', async (c) => {
  const body = (await c.req.json().catch(() => null)) as {
    parentId?: string | null;
    name?: string;
  } | null;
  const rawName = typeof body?.name === 'string' ? body.name.trim() : '';
  if (!rawName) {
    return jsonError(c, 'INVALID_INPUT', '目录名称不能为空', 400);
  }
  const name = sanitizeFilename(rawName);
  const parentId =
    typeof body?.parentId === 'string' && body.parentId.trim() !== ''
      ? body.parentId.trim()
      : null;

  if (parentId) {
    const parent = await c.env.DB.prepare(
      'SELECT id FROM folders WHERE id = ? AND deleted_at IS NULL'
    )
      .bind(parentId)
      .first();
    if (!parent) {
      return jsonError(c, 'NOT_FOUND', '父目录不存在', 404);
    }
  }

  const id = crypto.randomUUID();
  const now = Date.now();
  try {
    await c.env.DB.prepare(
      'INSERT INTO folders (id, parent_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
    )
      .bind(id, parentId, name, now, now)
      .run();
  } catch {
    return jsonError(c, 'CONFLICT', '同目录下已存在同名文件夹', 409);
  }

  await recordQuotaDelta(c.env.DB, { workerRequests: 1 }).catch(() => {});
  return jsonOk(
    c,
    { id, parentId, name, createdAt: now, updatedAt: now } satisfies FolderItem,
    201
  );
});

folderRoutes.patch('/:id', async (c) => {
  const id = c.req.param('id');
  const existing = await c.env.DB.prepare(
    'SELECT id, parent_id, name, created_at, updated_at FROM folders WHERE id = ? AND deleted_at IS NULL'
  )
    .bind(id)
    .first<FolderRow>();
  if (!existing) {
    return jsonError(c, 'NOT_FOUND', '目录不存在', 404);
  }

  const body = (await c.req.json().catch(() => null)) as {
    name?: string;
    parentId?: string | null;
  } | null;

  const nextName =
    typeof body?.name === 'string' && body.name.trim() !== ''
      ? sanitizeFilename(body.name.trim())
      : existing.name;

  let nextParentId = existing.parent_id;
  if (body && 'parentId' in body) {
    nextParentId =
      typeof body.parentId === 'string' && body.parentId.trim() !== ''
        ? body.parentId.trim()
        : null;
  }

  if (nextParentId === id) {
    return jsonError(c, 'INVALID_INPUT', '不能将目录移动到自身下', 400);
  }

  if (nextParentId) {
    // Verify parent exists and does not create a cycle
    let cursor: string | null = nextParentId;
    let guard = 0;
    while (cursor && guard < 64) {
      guard++;
      if (cursor === id) {
        return jsonError(c, 'INVALID_INPUT', '不能将目录移动到其子目录下', 400);
      }
      const p: { parent_id: string | null } | null = await c.env.DB.prepare(
        'SELECT parent_id FROM folders WHERE id = ? AND deleted_at IS NULL'
      )
        .bind(cursor)
        .first<{ parent_id: string | null }>();
      if (!p) {
        return jsonError(c, 'NOT_FOUND', '目标父目录不存在', 404);
      }
      cursor = p.parent_id;
    }
  }

  const now = Date.now();
  try {
    await c.env.DB.prepare(
      'UPDATE folders SET name = ?, parent_id = ?, updated_at = ? WHERE id = ?'
    )
      .bind(nextName, nextParentId, now, id)
      .run();
  } catch {
    return jsonError(c, 'CONFLICT', '目标目录下已存在同名文件夹', 409);
  }

  await recordQuotaDelta(c.env.DB, { workerRequests: 1 }).catch(() => {});
  return jsonOk(c, {
    id,
    parentId: nextParentId,
    name: nextName,
    createdAt: existing.created_at,
    updatedAt: now,
  } satisfies FolderItem);
});

folderRoutes.delete('/:id', async (c) => {
  const id = c.req.param('id');
  const force = c.req.query('force') === '1';

  const existing = await c.env.DB.prepare(
    'SELECT id FROM folders WHERE id = ? AND deleted_at IS NULL'
  )
    .bind(id)
    .first();
  if (!existing) {
    return jsonError(c, 'NOT_FOUND', '目录不存在', 404);
  }

  const [childFolders, childFiles] = await Promise.all([
    c.env.DB.prepare('SELECT id FROM folders WHERE parent_id = ? AND deleted_at IS NULL')
      .bind(id)
      .all<{ id: string }>(),
    c.env.DB.prepare(
      `SELECT id FROM files WHERE folder_id = ? AND status != 'deleted' AND deleted_at IS NULL`
    )
      .bind(id)
      .all<{ id: string }>(),
  ]);

  const hasChildren =
    (childFolders.results?.length ?? 0) > 0 || (childFiles.results?.length ?? 0) > 0;
  if (hasChildren && !force) {
    return jsonError(c, 'FOLDER_NOT_EMPTY', '目录非空，请确认后传入 force=1 级联删除', 409);
  }

  // BFS collect all descendant folder IDs
  const folderIds: string[] = [id];
  const queue: string[] = [id];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const sub = await c.env.DB.prepare(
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
  // Delete files inside all descendant folders
  for (const fid of folderIds) {
    const filesInFolder = await c.env.DB.prepare(
      `SELECT id, driver, storage_key FROM files WHERE folder_id = ? AND deleted_at IS NULL`
    )
      .bind(fid)
      .all<{ id: string; driver: 'r2' | 'telegram' | 'b2'; storage_key: string | null }>();

    for (const f of filesInFolder.results ?? []) {
      const chunks = await c.env.DB.prepare(
        'SELECT remote_id, remote_meta FROM file_chunks WHERE file_id = ?'
      )
        .bind(f.id)
        .all<{ remote_id: string; remote_meta: string | null }>();
      try {
        const driver = getDriverById(c.env, f.driver);
        await driver.deleteObject({
          storageKey: f.storage_key || `files/${f.id}`,
          chunks: (chunks.results ?? []).map((ch) => ({
            remoteId: ch.remote_id,
            remoteMeta: ch.remote_meta ?? undefined,
          })),
        });
      } catch {
        // Best-effort remote delete during cascade
      }
      await c.env.DB.prepare('DELETE FROM file_chunks WHERE file_id = ?').bind(f.id).run();
      await c.env.DB.prepare(
        `UPDATE shares SET revoked_at = ? WHERE file_id = ? AND revoked_at IS NULL`
      )
        .bind(now, f.id)
        .run();
      await c.env.DB.prepare(
        `UPDATE files SET status = 'deleted', deleted_at = ?, updated_at = ? WHERE id = ?`
      )
        .bind(now, now, f.id)
        .run();
    }

    await c.env.DB.prepare(
      `UPDATE shares SET revoked_at = ? WHERE folder_id = ? AND revoked_at IS NULL`
    )
      .bind(now, fid)
      .run();
    await c.env.DB.prepare('UPDATE folders SET deleted_at = ?, updated_at = ? WHERE id = ?')
      .bind(now, now, fid)
      .run();
  }

  await Promise.all([
    recordQuotaDelta(c.env.DB, { workerRequests: 1 }).catch(() => {}),
    audit(c, 'folder.delete', id, { folderCount: folderIds.length, force }),
  ]);
  return jsonOk(c, { deleted: true, folderCount: folderIds.length });
});
