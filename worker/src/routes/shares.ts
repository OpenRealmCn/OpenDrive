import type {
  DriverId,
  FileItem,
  FolderItem,
  PublicShareBrowseResult,
  PublicShareInfo,
  ShareDailyStat,
  ShareItem,
  ShareStatsResponse,
  ShareTargetType,
} from '@shared/types';
import { Hono, type Context } from 'hono';
import { setCookie } from 'hono/cookie';
import { randomToken, signPayload } from '../crypto/hmac';
import { hashPassword, verifyPassword } from '../crypto/pbkdf2';
import type { Env } from '../env';
import { parseIntEnv } from '../env';
import { getClientIp, requireAdmin, SHARE_COOKIE_PREFIX, verifyShareCookie } from '../middleware/auth';
import {
  checkShareVerifyLocked,
  clearShareVerifyFailures,
  recordShareVerifyFailure,
} from '../middleware/rateLimit';
import { audit } from '../utils/audit';
import { getMonthlyQuota, recordQuotaDelta } from '../utils/quota';

function utcDateKey(d = new Date()): string {
  return d.toISOString().slice(0, 10);
}
import { jsonError, jsonOk } from '../utils/range';
import { buildDownloadPlan } from '../utils/downloadPlan';
import { issueDownloadUrlForFile } from './files';

const SHARE_COOKIE_TTL_SEC = 3600; // 1 hour

// --- Visitor hashing & daily stats helpers ---

async function computeVisitorHash(
  ip: string,
  ua: string,
  dateUtc: string,
  shareToken: string
): Promise<string> {
  const raw = new TextEncoder().encode(`${ip}|${ua}|${dateUtc}|${shareToken}`);
  const digest = await crypto.subtle.digest('SHA-256', raw);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < 16; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

export async function recordShareAccessStat(
  c: Context<{ Bindings: Env }>,
  shareToken: string,
  kind: 'view' | 'download'
): Promise<void> {
  try {
    const now = Date.now();
    const dateUtc = utcDateKey(new Date(now));
    const ip = getClientIp(c);
    const ua = (c.req.header('User-Agent') || '').slice(0, 256);
    const visitorHash = await computeVisitorHash(ip, ua, dateUtc, shareToken);

    const insVisitor = await c.env.DB.prepare(
      `INSERT OR IGNORE INTO share_visitors (share_token, date_utc, visitor_hash, created_at)
       VALUES (?, ?, ?, ?)`
    )
      .bind(shareToken, dateUtc, visitorHash, now)
      .run();

    const isNewUnique = Number(insVisitor.meta.changes ?? 0) > 0 ? 1 : 0;
    const viewDelta = kind === 'view' ? 1 : 0;
    const dlDelta = kind === 'download' ? 1 : 0;

    await c.env.DB.prepare(
      `INSERT INTO share_daily_stats (share_token, date_utc, views, downloads, unique_visitors)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(share_token, date_utc) DO UPDATE SET
         views = views + excluded.views,
         downloads = downloads + excluded.downloads,
         unique_visitors = unique_visitors + excluded.unique_visitors`
    )
      .bind(shareToken, dateUtc, viewDelta, dlDelta, isNewUnique)
      .run();

    if (kind === 'view') {
      await c.env.DB.prepare(
        'UPDATE shares SET view_count = view_count + 1, last_accessed_at = ? WHERE token = ?'
      )
        .bind(now, shareToken)
        .run();
    } else {
      await c.env.DB.prepare('UPDATE shares SET last_accessed_at = ? WHERE token = ?')
        .bind(now, shareToken)
        .run();
    }
  } catch {
    // Non-fatal
  }
}

// --- Folder share path confinement helpers ---

export function parseSafeRelativeSubpath(rawPath: string | undefined): string[] | null {
  if (!rawPath) return [];
  if (rawPath.includes('\0') || rawPath.includes('\\')) return null;
  // Reject any attempt to traverse outside root
  const trimmed = rawPath.replace(/^\/+|\/+$/g, '');
  if (!trimmed) return [];
  const parts = trimmed.split('/');
  for (const p of parts) {
    if (!p || p === '.' || p === '..') {
      return null;
    }
  }
  return parts;
}

export async function isFolderWithinShareRoot(
  db: D1Database,
  rootFolderId: string,
  candidateFolderId: string
): Promise<boolean> {
  if (candidateFolderId === rootFolderId) return true;
  let currentId: string | null = candidateFolderId;
  for (let depth = 0; depth < 64 && currentId; depth++) {
    const row: { id: string; parent_id: string | null } | null = await db
      .prepare('SELECT id, parent_id FROM folders WHERE id = ? AND deleted_at IS NULL')
      .bind(currentId)
      .first<{ id: string; parent_id: string | null }>();
    if (!row) return false;
    if (row.id === rootFolderId) return true;
    currentId = row.parent_id;
  }
  return false;
}

async function resolveFolderSharePath(
  db: D1Database,
  rootFolderId: string,
  rootFolderName: string,
  segments: string[]
): Promise<{
  folderId: string;
  folderName: string;
  path: string;
  breadcrumbs: Array<{ id: string; name: string; path: string }>;
} | null> {
  let currentId = rootFolderId;
  let currentName = rootFolderName;
  const breadcrumbs: Array<{ id: string; name: string; path: string }> = [
    { id: rootFolderId, name: rootFolderName, path: '' },
  ];
  const acc: string[] = [];

  for (const seg of segments) {
    const next = await db
      .prepare(
        'SELECT id, name FROM folders WHERE parent_id = ? AND name = ? AND deleted_at IS NULL'
      )
      .bind(currentId, seg)
      .first<{ id: string; name: string }>();
    if (!next) return null;
    currentId = next.id;
    currentName = next.name;
    acc.push(next.name);
    breadcrumbs.push({ id: next.id, name: next.name, path: acc.join('/') });
  }

  return {
    folderId: currentId,
    folderName: currentName,
    path: acc.join('/'),
    breadcrumbs,
  };
}

// ============================================================
// Admin Share Routes: /api/shares
// ============================================================

export const adminShareRoutes = new Hono<{ Bindings: Env }>();
adminShareRoutes.use('*', requireAdmin);

adminShareRoutes.post('/', async (c) => {
  const body = (await c.req.json().catch(() => null)) as {
    fileId?: string;
    folderId?: string;
    targetType?: ShareTargetType;
    password?: string | null;
    expiresInSec?: number | null;
    expiresAt?: number | null;
    maxDownloads?: number | null;
    enabled?: boolean;
  } | null;

  const folderId = typeof body?.folderId === 'string' ? body.folderId.trim() : '';
  const fileId = typeof body?.fileId === 'string' ? body.fileId.trim() : '';
  const targetType: ShareTargetType =
    body?.targetType === 'folder' || (folderId && !fileId) ? 'folder' : 'file';

  let targetName = '';
  let targetSize = 0;
  let storedFileId = '';
  let storedFolderId: string | null = null;

  if (targetType === 'folder') {
    if (!folderId) {
      return jsonError(c, 'INVALID_INPUT', '请指定要分享的文件夹 ID', 400);
    }
    const folder = await c.env.DB.prepare(
      'SELECT id, name FROM folders WHERE id = ? AND deleted_at IS NULL'
    )
      .bind(folderId)
      .first<{ id: string; name: string }>();
    if (!folder) {
      return jsonError(c, 'NOT_FOUND', '文件夹不存在', 404);
    }
    targetName = folder.name;
    storedFolderId = folder.id;
    storedFileId = '';
  } else {
    if (!fileId) {
      return jsonError(c, 'INVALID_INPUT', '请指定要分享的文件 ID', 400);
    }
    const file = await c.env.DB.prepare(
      `SELECT id, name, size FROM files WHERE id = ? AND status = 'ready' AND deleted_at IS NULL`
    )
      .bind(fileId)
      .first<{ id: string; name: string; size: number }>();
    if (!file) {
      return jsonError(c, 'NOT_FOUND', '文件不存在', 404);
    }
    targetName = file.name;
    targetSize = file.size;
    storedFileId = file.id;
  }

  const password =
    typeof body?.password === 'string' && body.password.trim() !== ''
      ? body.password.trim()
      : null;
  if (password && (password.length < 4 || password.length > 32)) {
    return jsonError(c, 'INVALID_INPUT', '提取码长度需为 4~32 位', 400);
  }
  const passwordHash = password ? await hashPassword(password) : null;

  const now = Date.now();
  let expiresAt: number | null = null;
  if (typeof body?.expiresAt === 'number' && Number.isFinite(body.expiresAt) && body.expiresAt > now) {
    expiresAt = Math.floor(body.expiresAt);
  } else if (
    typeof body?.expiresInSec === 'number' &&
    Number.isFinite(body.expiresInSec) &&
    body.expiresInSec > 0
  ) {
    expiresAt = now + Math.floor(body.expiresInSec) * 1000;
  }

  let maxDownloads: number | null = null;
  if (
    typeof body?.maxDownloads === 'number' &&
    Number.isInteger(body.maxDownloads) &&
    body.maxDownloads > 0
  ) {
    maxDownloads = body.maxDownloads;
  }

  const enabled = body?.enabled === false ? 0 : 1;
  const token = randomToken(16);

  await c.env.DB.prepare(
    `INSERT INTO shares (
       token, file_id, folder_id, target_type, password_hash,
       expires_at, max_downloads, download_count, view_count,
       enabled, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`
  )
    .bind(
      token,
      storedFileId,
      storedFolderId,
      targetType,
      passwordHash,
      expiresAt,
      maxDownloads,
      enabled,
      now,
      now
    )
    .run();

  await Promise.all([
    recordQuotaDelta(c.env.DB, { workerRequests: 1 }).catch(() => {}),
    audit(c, 'share.create', token, {
      targetType,
      targetName,
      hasPassword: Boolean(passwordHash),
      expiresAt,
      maxDownloads,
    }),
  ]);

  const appOrigin = (c.env.APP_ORIGIN || '').replace(/\/+$/, '');
  const shareUrl = appOrigin ? `${appOrigin}/s/${token}` : `/s/${token}`;

  const item: ShareItem = {
    token,
    targetType,
    fileId: storedFileId,
    folderId: storedFolderId,
    fileName: targetName,
    fileSize: targetSize,
    hasPassword: Boolean(passwordHash),
    enabled: enabled === 1,
    expiresAt,
    maxDownloads,
    downloadCount: 0,
    viewCount: 0,
    uniqueVisitors: 0,
    lastAccessedAt: null,
    createdAt: now,
    url: shareUrl,
  };
  return jsonOk(c, item, 201);
});

adminShareRoutes.get('/', async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT s.token, s.target_type, s.file_id, s.folder_id, s.password_hash,
            s.expires_at, s.max_downloads, s.download_count, s.view_count,
            s.enabled, s.last_accessed_at, s.created_at,
            f.name AS file_name, f.size AS file_size, f.deleted_at AS file_deleted_at,
            d.name AS folder_name, d.deleted_at AS folder_deleted_at,
            COALESCE((SELECT SUM(unique_visitors) FROM share_daily_stats st WHERE st.share_token = s.token), 0) AS unique_visitors
     FROM shares s
     LEFT JOIN files f ON s.target_type = 'file' AND f.id = s.file_id
     LEFT JOIN folders d ON s.target_type = 'folder' AND d.id = s.folder_id
     WHERE s.revoked_at IS NULL
       AND (
         (s.target_type = 'file' AND f.id IS NOT NULL AND f.deleted_at IS NULL)
         OR (s.target_type = 'folder' AND d.id IS NOT NULL AND d.deleted_at IS NULL)
       )
     ORDER BY s.created_at DESC
     LIMIT 200`
  ).all<{
    token: string;
    target_type: ShareTargetType;
    file_id: string;
    folder_id: string | null;
    password_hash: string | null;
    expires_at: number | null;
    max_downloads: number | null;
    download_count: number;
    view_count: number;
    enabled: number;
    last_accessed_at: number | null;
    created_at: number;
    file_name: string | null;
    file_size: number | null;
    folder_name: string | null;
    unique_visitors: number;
  }>();

  const appOrigin = (c.env.APP_ORIGIN || '').replace(/\/+$/, '');
  const items: ShareItem[] = (rows.results ?? []).map((r) => ({
    token: r.token,
    targetType: r.target_type || 'file',
    fileId: r.file_id,
    folderId: r.folder_id,
    fileName: (r.target_type === 'folder' ? r.folder_name : r.file_name) || '',
    fileSize: r.target_type === 'folder' ? 0 : r.file_size ?? 0,
    hasPassword: r.password_hash !== null,
    enabled: r.enabled !== 0,
    expiresAt: r.expires_at,
    maxDownloads: r.max_downloads,
    downloadCount: r.download_count,
    viewCount: r.view_count ?? 0,
    uniqueVisitors: Number(r.unique_visitors ?? 0),
    lastAccessedAt: r.last_accessed_at,
    createdAt: r.created_at,
    url: appOrigin ? `${appOrigin}/s/${r.token}` : `/s/${r.token}`,
  }));

  return jsonOk(c, { shares: items });
});

adminShareRoutes.patch('/:token', async (c) => {
  const token = c.req.param('token');
  const existing = await c.env.DB.prepare(
    'SELECT token, target_type, file_id, folder_id, password_hash, expires_at, max_downloads, download_count, view_count, enabled, last_accessed_at, created_at FROM shares WHERE token = ? AND revoked_at IS NULL'
  )
    .bind(token)
    .first<{
      token: string;
      target_type: ShareTargetType;
      file_id: string;
      folder_id: string | null;
      password_hash: string | null;
      expires_at: number | null;
      max_downloads: number | null;
      download_count: number;
      view_count: number;
      enabled: number;
      last_accessed_at: number | null;
      created_at: number;
    }>();

  if (!existing) {
    return jsonError(c, 'NOT_FOUND', '分享不存在或已撤销', 404);
  }

  const body = (await c.req.json().catch(() => null)) as {
    enabled?: boolean;
    password?: string | null;
    expiresInSec?: number | null;
    expiresAt?: number | null;
    maxDownloads?: number | null;
  } | null;

  if (!body || typeof body !== 'object') {
    return jsonError(c, 'INVALID_INPUT', '请提供要更新的字段', 400);
  }

  let nextEnabled = existing.enabled;
  if (typeof body.enabled === 'boolean') {
    nextEnabled = body.enabled ? 1 : 0;
  }

  let nextPasswordHash = existing.password_hash;
  if (body.password === null || body.password === '') {
    nextPasswordHash = null;
  } else if (typeof body.password === 'string') {
    const trimmed = body.password.trim();
    if (trimmed.length < 4 || trimmed.length > 32) {
      return jsonError(c, 'INVALID_INPUT', '提取码长度需为 4~32 位', 400);
    }
    nextPasswordHash = await hashPassword(trimmed);
  }

  const now = Date.now();
  let nextExpiresAt = existing.expires_at;
  if (body.expiresAt === null || body.expiresInSec === null) {
    nextExpiresAt = null;
  } else if (typeof body.expiresAt === 'number' && Number.isFinite(body.expiresAt)) {
    nextExpiresAt = Math.floor(body.expiresAt);
  } else if (
    typeof body.expiresInSec === 'number' &&
    Number.isFinite(body.expiresInSec) &&
    body.expiresInSec > 0
  ) {
    nextExpiresAt = now + Math.floor(body.expiresInSec) * 1000;
  }

  let nextMaxDownloads = existing.max_downloads;
  if (body.maxDownloads === null) {
    nextMaxDownloads = null;
  } else if (
    typeof body.maxDownloads === 'number' &&
    Number.isInteger(body.maxDownloads) &&
    body.maxDownloads > 0
  ) {
    nextMaxDownloads = body.maxDownloads;
  }

  await c.env.DB.prepare(
    `UPDATE shares
     SET enabled = ?, password_hash = ?, expires_at = ?, max_downloads = ?, updated_at = ?
     WHERE token = ? AND revoked_at IS NULL`
  )
    .bind(nextEnabled, nextPasswordHash, nextExpiresAt, nextMaxDownloads, now, token)
    .run();

  await audit(c, 'share.update', token, {
    enabled: nextEnabled === 1,
    hasPassword: Boolean(nextPasswordHash),
    expiresAt: nextExpiresAt,
    maxDownloads: nextMaxDownloads,
  });

  const appOrigin = (c.env.APP_ORIGIN || '').replace(/\/+$/, '');
  const updated: ShareItem = {
    token: existing.token,
    targetType: existing.target_type,
    fileId: existing.file_id,
    folderId: existing.folder_id,
    hasPassword: nextPasswordHash !== null,
    enabled: nextEnabled === 1,
    expiresAt: nextExpiresAt,
    maxDownloads: nextMaxDownloads,
    downloadCount: existing.download_count,
    viewCount: existing.view_count,
    lastAccessedAt: existing.last_accessed_at,
    createdAt: existing.created_at,
    url: appOrigin ? `${appOrigin}/s/${token}` : `/s/${token}`,
  };
  return jsonOk(c, updated);
});

adminShareRoutes.get('/:token/stats', async (c) => {
  const token = c.req.param('token');
  const daysRaw = Number(c.req.query('days') || '14');
  const days = Number.isFinite(daysRaw) ? Math.max(1, Math.min(90, Math.floor(daysRaw))) : 14;

  const share = await c.env.DB.prepare(
    'SELECT token, view_count, download_count, last_accessed_at FROM shares WHERE token = ? AND revoked_at IS NULL'
  )
    .bind(token)
    .first<{
      token: string;
      view_count: number;
      download_count: number;
      last_accessed_at: number | null;
    }>();

  if (!share) {
    return jsonError(c, 'NOT_FOUND', '分享不存在', 404);
  }

  const now = Date.now();
  const startDate = utcDateKey(new Date(now - (days - 1) * 86_400_000));
  const rows = await c.env.DB.prepare(
    `SELECT date_utc, views, downloads, unique_visitors
     FROM share_daily_stats
     WHERE share_token = ? AND date_utc >= ?
     ORDER BY date_utc ASC`
  )
    .bind(token, startDate)
    .all<{ date_utc: string; views: number; downloads: number; unique_visitors: number }>();

  const byDate = new Map<string, ShareDailyStat>();
  for (const r of rows.results ?? []) {
    byDate.set(r.date_utc, {
      date: r.date_utc,
      views: r.views,
      downloads: r.downloads,
      uniqueVisitors: r.unique_visitors,
    });
  }

  const daily: ShareDailyStat[] = [];
  let totalUnique = 0;
  for (let i = days - 1; i >= 0; i--) {
    const d = utcDateKey(new Date(now - i * 86_400_000));
    const entry = byDate.get(d) || { date: d, views: 0, downloads: 0, uniqueVisitors: 0 };
    daily.push(entry);
    totalUnique += entry.uniqueVisitors;
  }

  const resp: ShareStatsResponse = {
    token: share.token,
    viewCount: share.view_count ?? 0,
    downloadCount: share.download_count ?? 0,
    uniqueVisitors: totalUnique,
    lastAccessedAt: share.last_accessed_at,
    daily,
  };
  return jsonOk(c, resp);
});

adminShareRoutes.delete('/:token', async (c) => {
  const token = c.req.param('token');
  const now = Date.now();
  const res = await c.env.DB.prepare(
    'UPDATE shares SET revoked_at = ? WHERE token = ? AND revoked_at IS NULL'
  )
    .bind(now, token)
    .run();

  if (!res.meta.changes) {
    return jsonError(c, 'NOT_FOUND', '分享不存在或已撤销', 404);
  }
  await Promise.all([
    recordQuotaDelta(c.env.DB, { workerRequests: 1 }).catch(() => {}),
    audit(c, 'share.delete', token),
  ]);
  return jsonOk(c, { revoked: true, token });
});

// ============================================================
// Public Share Routes: /api/s/:token
// ============================================================

export const publicShareRoutes = new Hono<{ Bindings: Env }>();

interface ActiveShareRow {
  token: string;
  target_type: ShareTargetType;
  file_id: string;
  folder_id: string | null;
  password_hash: string | null;
  expires_at: number | null;
  max_downloads: number | null;
  download_count: number;
  view_count: number;
  enabled: number;
  revoked_at: number | null;
  file_name: string | null;
  file_size: number | null;
  file_mime: string | null;
  file_driver: 'r2' | 'telegram' | 'b2' | null;
  file_storage_key: string | null;
  folder_name: string | null;
}

async function fetchActiveShare(db: D1Database, token: string): Promise<ActiveShareRow | null> {
  return db
    .prepare(
      `SELECT s.token, s.target_type, s.file_id, s.folder_id, s.password_hash,
              s.expires_at, s.max_downloads, s.download_count, s.view_count,
              s.enabled, s.revoked_at,
              f.name AS file_name, f.size AS file_size, f.mime AS file_mime,
              f.driver AS file_driver, f.storage_key AS file_storage_key,
              d.name AS folder_name
       FROM shares s
       LEFT JOIN files f ON s.target_type = 'file' AND f.id = s.file_id AND f.status = 'ready' AND f.deleted_at IS NULL
       LEFT JOIN folders d ON s.target_type = 'folder' AND d.id = s.folder_id AND d.deleted_at IS NULL
       WHERE s.token = ? AND s.revoked_at IS NULL
         AND (
           (s.target_type = 'file' AND f.id IS NOT NULL)
           OR (s.target_type = 'folder' AND d.id IS NOT NULL)
         )`
    )
    .bind(token)
    .first<ActiveShareRow>();
}

publicShareRoutes.get('/:token', async (c) => {
  const token = c.req.param('token');
  const row = await fetchActiveShare(c.env.DB, token);
  if (!row) {
    return jsonError(c, 'NOT_FOUND', '分享不存在或已被撤销', 404);
  }

  const now = Date.now();
  const disabled = row.enabled === 0;
  const expired = row.expires_at !== null && row.expires_at <= now;
  const exhausted = row.max_downloads !== null && row.download_count >= row.max_downloads;
  const hasPassword = row.password_hash !== null;
  const verified = !hasPassword || (await verifyShareCookie(c, token));

  const track = c.req.query('track') !== '0';
  let viewCount = row.view_count ?? 0;
  if (track && !disabled) {
    await recordShareAccessStat(c, token, 'view');
    viewCount += 1;
  }

  const isFolder = row.target_type === 'folder';
  const info: PublicShareInfo = {
    token: row.token,
    targetType: row.target_type || 'file',
    fileName: (isFolder ? row.folder_name : row.file_name) || '',
    fileSize: isFolder ? 0 : row.file_size ?? 0,
    mime: isFolder ? 'inode/directory' : row.file_mime || 'application/octet-stream',
    driver: row.file_driver || 'r2',
    hasPassword,
    verified,
    enabled: !disabled,
    disabled,
    expired,
    exhausted,
    expiresAt: row.expires_at,
    maxDownloads: row.max_downloads,
    downloadCount: row.download_count,
    viewCount,
  };
  return jsonOk(c, info);
});

publicShareRoutes.post('/:token/verify', async (c) => {
  const token = c.req.param('token');
  const row = await fetchActiveShare(c.env.DB, token);
  if (!row) {
    return jsonError(c, 'NOT_FOUND', '分享不存在或已被撤销', 404);
  }
  if (row.enabled === 0) {
    return jsonError(c, 'SHARE_DISABLED', '该分享已被暂停', 403);
  }
  if (row.expires_at !== null && row.expires_at <= Date.now()) {
    return jsonError(c, 'SHARE_EXPIRED', '该分享已过期', 410);
  }
  if (!row.password_hash) {
    return jsonOk(c, { verified: true });
  }

  const ip = getClientIp(c);
  const lock = await checkShareVerifyLocked(c.env.DB, ip, token);
  if (lock.locked) {
    c.header('Retry-After', String(lock.retryAfterSec));
    return jsonError(
      c,
      'SHARE_VERIFY_LOCKED',
      `提取码错误次数过多，请 ${Math.ceil(lock.retryAfterSec / 60)} 分钟后再试`,
      429
    );
  }

  const body = (await c.req.json().catch(() => null)) as { password?: string } | null;
  const password = typeof body?.password === 'string' ? body.password : '';
  if (!password) {
    return jsonError(c, 'INVALID_INPUT', '请输入提取码', 400);
  }

  const valid = await verifyPassword(password, row.password_hash);
  if (!valid) {
    const rec = await recordShareVerifyFailure(c.env.DB, ip, token);
    if (rec.lockedUntil > Date.now()) {
      const retrySec = Math.ceil((rec.lockedUntil - Date.now()) / 1000);
      c.header('Retry-After', String(retrySec));
      return jsonError(c, 'SHARE_VERIFY_LOCKED', '提取码连续错误 5 次，已锁定 15 分钟', 429);
    }
    return jsonError(c, 'INVALID_PASSWORD', '提取码错误', 401);
  }

  await clearShareVerifyFailures(c.env.DB, ip, token);

  const exp = Math.floor(Date.now() / 1000) + SHARE_COOKIE_TTL_SEC;
  const signed = await signPayload(c.env.SESSION_SECRET, {
    sub: 'share',
    token,
    exp,
  });

  const isHttps = c.req.url.startsWith('https://');
  setCookie(c, `${SHARE_COOKIE_PREFIX}${token}`, signed, {
    httpOnly: true,
    secure: isHttps,
    sameSite: 'Lax',
    path: '/',
    maxAge: SHARE_COOKIE_TTL_SEC,
  });

  return jsonOk(c, { verified: true, expiresAt: exp * 1000, unlockToken: signed });
});

publicShareRoutes.get('/:token/browse', async (c) => {
  const token = c.req.param('token');
  const row = await fetchActiveShare(c.env.DB, token);
  if (!row) {
    return jsonError(c, 'NOT_FOUND', '分享不存在或已被撤销', 404);
  }
  if (row.target_type !== 'folder' || !row.folder_id) {
    return jsonError(c, 'NOT_A_FOLDER_SHARE', '该分享不是文件夹分享', 400);
  }
  if (row.enabled === 0) {
    return jsonError(c, 'SHARE_DISABLED', '该分享已被暂停', 403);
  }
  if (row.expires_at !== null && row.expires_at <= Date.now()) {
    return jsonError(c, 'SHARE_EXPIRED', '该分享已过期', 410);
  }
  if (row.password_hash) {
    const ok = await verifyShareCookie(c, token);
    if (!ok) {
      return jsonError(c, 'SHARE_LOCKED', '请先输入正确的提取码', 403);
    }
  }

  const rawPath = c.req.query('path');
  const folderIdParam = c.req.query('folderId');
  const segments = parseSafeRelativeSubpath(rawPath);
  if (segments === null) {
    return jsonError(c, 'PATH_TRAVERSAL_BLOCKED', '非法路径请求', 400);
  }

  let targetFolderId = row.folder_id;
  let targetFolderName = row.folder_name || '共享文件夹';
  let currentPath = '';
  let breadcrumbs: Array<{ id: string; name: string; path: string }> = [
    { id: row.folder_id, name: targetFolderName, path: '' },
  ];

  if (folderIdParam && !rawPath) {
    const allowed = await isFolderWithinShareRoot(c.env.DB, row.folder_id, folderIdParam);
    if (!allowed) {
      return jsonError(c, 'PATH_OUT_OF_SCOPE', '无权访问分享范围之外的目录', 403);
    }
    // Build confined breadcrumbs from folderIdParam up to row.folder_id
    const chain: Array<{ id: string; name: string }> = [];
    let cur: string | null = folderIdParam;
    for (let depth = 0; depth < 64 && cur; depth++) {
      const f: { id: string; parent_id: string | null; name: string } | null = await c.env.DB.prepare(
        'SELECT id, parent_id, name FROM folders WHERE id = ? AND deleted_at IS NULL'
      )
        .bind(cur)
        .first<{ id: string; parent_id: string | null; name: string }>();
      if (!f) break;
      chain.unshift({ id: f.id, name: f.name });
      if (f.id === row.folder_id) break;
      cur = f.parent_id;
    }
    breadcrumbs = [];
    const acc: string[] = [];
    for (let i = 0; i < chain.length; i++) {
      const node = chain[i]!;
      if (i > 0) acc.push(node.name);
      breadcrumbs.push({ id: node.id, name: node.name, path: acc.join('/') });
    }
    const last = breadcrumbs[breadcrumbs.length - 1]!;
    targetFolderId = last.id;
    targetFolderName = last.name;
    currentPath = last.path;
  } else if (segments.length > 0) {
    const resolved = await resolveFolderSharePath(
      c.env.DB,
      row.folder_id,
      targetFolderName,
      segments
    );
    if (!resolved) {
      return jsonError(c, 'NOT_FOUND', '子目录不存在', 404);
    }
    targetFolderId = resolved.folderId;
    targetFolderName = resolved.folderName;
    currentPath = resolved.path;
    breadcrumbs = resolved.breadcrumbs;
  }

  const sort = c.req.query('sort') || 'name';
  const order = c.req.query('order') === 'desc' ? 'DESC' : 'ASC';
  const pageRaw = Number(c.req.query('page') || '1');
  const limitRaw = Number(c.req.query('limit') || '50');
  const page = Number.isFinite(pageRaw) && pageRaw >= 1 ? Math.floor(pageRaw) : 1;
  const limit = Number.isFinite(limitRaw) && limitRaw >= 1 ? Math.min(200, Math.floor(limitRaw)) : 50;
  const offset = (page - 1) * limit;

  const folderOrderBy =
    sort === 'updatedAt' ? `updated_at ${order}` : `name COLLATE NOCASE ${order}`;
  const fileOrderBy =
    sort === 'size'
      ? `size ${order}, name COLLATE NOCASE ASC`
      : sort === 'updatedAt'
        ? `updated_at ${order}, name COLLATE NOCASE ASC`
        : `name COLLATE NOCASE ${order}`;

  const [folderRows, fileCountRow, fileRows] = await Promise.all([
    c.env.DB.prepare(
      `SELECT id, parent_id, name, created_at, updated_at
       FROM folders
       WHERE parent_id = ? AND deleted_at IS NULL
       ORDER BY ${folderOrderBy}`
    )
      .bind(targetFolderId)
      .all<{
        id: string;
        parent_id: string | null;
        name: string;
        created_at: number;
        updated_at: number;
      }>(),
    c.env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM files WHERE folder_id = ? AND status = 'ready' AND deleted_at IS NULL`
    )
      .bind(targetFolderId)
      .first<{ cnt: number }>(),
    c.env.DB.prepare(
      `SELECT id, folder_id, name, size, mime, sha256, driver, chunk_size, chunk_count, status, created_at, updated_at
       FROM files
       WHERE folder_id = ? AND status = 'ready' AND deleted_at IS NULL
       ORDER BY ${fileOrderBy}
       LIMIT ? OFFSET ?`
    )
      .bind(targetFolderId, limit, offset)
      .all<{
        id: string;
        folder_id: string | null;
        name: string;
        size: number;
        mime: string;
        sha256: string | null;
        driver: DriverId;
        chunk_size: number;
        chunk_count: number;
        status: 'ready';
        created_at: number;
        updated_at: number;
      }>(),
  ]);

  const folders: FolderItem[] = (folderRows.results ?? []).map((f) => ({
    id: f.id,
    parentId: f.parent_id,
    name: f.name,
    createdAt: f.created_at,
    updatedAt: f.updated_at,
  }));

  const files: FileItem[] = (fileRows.results ?? []).map((f) => ({
    id: f.id,
    folderId: f.folder_id,
    name: f.name,
    size: f.size,
    mime: f.mime,
    sha256: f.sha256,
    driver: f.driver,
    chunkSize: f.chunk_size,
    chunkCount: f.chunk_count,
    status: f.status,
    createdAt: f.created_at,
    updatedAt: f.updated_at,
  }));

  const result: PublicShareBrowseResult = {
    folder: { id: targetFolderId, name: targetFolderName, path: currentPath },
    breadcrumbs,
    folders,
    files,
    page,
    limit,
    totalFiles: Number(fileCountRow?.cnt ?? 0),
    totalFolders: folders.length,
  };
  return jsonOk(c, result);
});

publicShareRoutes.post('/:token/download-url', async (c) => {
  const token = c.req.param('token');
  const row = await fetchActiveShare(c.env.DB, token);
  if (!row) {
    return jsonError(c, 'NOT_FOUND', '分享不存在或已被撤销', 404);
  }
  if (row.enabled === 0) {
    return jsonError(c, 'SHARE_DISABLED', '该分享已被暂停', 403);
  }
  if (row.expires_at !== null && row.expires_at <= Date.now()) {
    return jsonError(c, 'SHARE_EXPIRED', '该分享已过期', 410);
  }
  if (row.password_hash) {
    const ok = await verifyShareCookie(c, token);
    if (!ok) {
      return jsonError(c, 'SHARE_LOCKED', '请先输入正确的提取码', 403);
    }
  }

  const body = (await c.req.json().catch(() => null)) as {
    fileId?: string;
    endpointId?: string;
    inline?: boolean;
  } | null;

  let targetFile: {
    id: string;
    name: string;
    size: number;
    mime: string;
    sha256?: string | null;
    driver: DriverId;
    storage_key: string | null;
    created_at?: number | null;
    updated_at?: number | null;
  };

  if (row.target_type === 'folder') {
    const requestedFileId = typeof body?.fileId === 'string' ? body.fileId.trim() : '';
    if (!requestedFileId) {
      return jsonError(c, 'INVALID_INPUT', '请指定要下载的文件 ID', 400);
    }
    const f = await c.env.DB.prepare(
      `SELECT id, folder_id, name, size, mime, sha256, driver, storage_key, created_at, updated_at
       FROM files WHERE id = ? AND status = 'ready' AND deleted_at IS NULL`
    )
      .bind(requestedFileId)
      .first<{
        id: string;
        folder_id: string | null;
        name: string;
        size: number;
        mime: string;
        sha256: string | null;
        driver: DriverId;
        storage_key: string | null;
        created_at: number;
        updated_at: number;
      }>();
    if (!f) {
      return jsonError(c, 'NOT_FOUND', '文件不存在', 404);
    }
    if (!f.folder_id || !row.folder_id) {
      return jsonError(c, 'PATH_OUT_OF_SCOPE', '无权下载分享范围之外的文件', 403);
    }
    const inside = await isFolderWithinShareRoot(c.env.DB, row.folder_id, f.folder_id);
    if (!inside) {
      return jsonError(c, 'PATH_OUT_OF_SCOPE', '无权下载分享范围之外的文件', 403);
    }
    targetFile = f;
  } else {
    const fMeta = await c.env.DB.prepare(
      'SELECT sha256, created_at, updated_at FROM files WHERE id = ?'
    )
      .bind(row.file_id)
      .first<{ sha256: string | null; created_at: number; updated_at: number }>();
    targetFile = {
      id: row.file_id,
      name: row.file_name || 'file',
      size: row.file_size ?? 0,
      mime: row.file_mime || 'application/octet-stream',
      sha256: fMeta?.sha256 ?? null,
      driver: row.file_driver || 'r2',
      storage_key: row.file_storage_key,
      created_at: fMeta?.created_at ?? null,
      updated_at: fMeta?.updated_at ?? null,
    };
  }

  // SPEC §5.3: Pause public share R2 downloads if monthly Class B >= hard limit
  if (targetFile.driver === 'r2') {
    const monthly = await getMonthlyQuota(c.env.DB);
    const classBLimit = parseIntEnv(c.env.R2_CLASS_B_LIMIT, 8_000_000);
    if (monthly.r2ClassB >= classBLimit) {
      return jsonError(
        c,
        'R2_CLASS_B_EXCEEDED',
        '本月 R2 读取额度已达保护阈值，公开分享下载已临时暂停',
        503
      );
    }
  }

  if (!c.env.DOWNLOAD_SIGN_SECRET) {
    return jsonError(c, 'SERVER_MISCONFIGURED', '服务端未配置下载签名密钥', 500);
  }

  const isInline = Boolean(body?.inline);
  const fallbackOrigin = new URL(c.req.url).origin;

  if (isInline) {
    // Online preview respects share limits but does not consume download_count
    if (row.max_downloads !== null && row.download_count >= row.max_downloads) {
      return jsonError(c, 'DOWNLOAD_LIMIT_REACHED', '该分享已达到最大下载次数', 410);
    }
    const result = await issueDownloadUrlForFile(c.env, targetFile, {
      endpointId: body?.endpointId,
      inline: true,
      shareToken: token,
      fallbackOrigin,
    });
    return jsonOk(c, result);
  }

  // Atomically check and increment download_count
  const upd = await c.env.DB.prepare(
    `UPDATE shares
     SET download_count = download_count + 1
     WHERE token = ? AND revoked_at IS NULL AND enabled = 1
       AND (max_downloads IS NULL OR download_count < max_downloads)`
  )
    .bind(token)
    .run();

  if (!upd.meta.changes) {
    return jsonError(c, 'DOWNLOAD_LIMIT_REACHED', '该分享已达到最大下载次数', 410);
  }

  try {
    const result = await issueDownloadUrlForFile(c.env, targetFile, {
      endpointId: body?.endpointId,
      inline: false,
      shareToken: token,
      fallbackOrigin,
    });
    await recordShareAccessStat(c, token, 'download');
    return jsonOk(c, result);
  } catch (err) {
    await c.env.DB.prepare(
      `UPDATE shares SET download_count = MAX(0, download_count - 1) WHERE token = ?`
    )
      .bind(token)
      .run()
      .catch(() => {});
    throw err;
  }
});

/**
 * POST /api/s/:token/download-plan
 * Returns a Service Worker concurrent download plan for a verified public share.
 */
publicShareRoutes.post('/:token/download-plan', async (c) => {
  const token = c.req.param('token');
  const row = await fetchActiveShare(c.env.DB, token);
  if (!row) {
    return jsonError(c, 'NOT_FOUND', '分享链接不存在或已撤销', 404);
  }
  if (row.enabled === 0) {
    return jsonError(c, 'SHARE_DISABLED', '该分享已被禁用', 410);
  }
  if (row.expires_at !== null && row.expires_at <= Date.now()) {
    return jsonError(c, 'SHARE_EXPIRED', '分享链接已过期', 410);
  }
  if (row.max_downloads !== null && row.download_count >= row.max_downloads) {
    return jsonError(c, 'DOWNLOAD_LIMIT_REACHED', '该分享已达到最大下载次数', 410);
  }

  const verified = !row.password_hash || (await verifyShareCookie(c, token));
  if (!verified) {
    return jsonError(c, 'PASSWORD_REQUIRED', '请输入正确的提取码', 403);
  }

  const body = (await c.req.json().catch(() => null)) as {
    fileId?: string;
    concurrency?: number;
  } | null;

  let targetFileId = row.file_id;
  if (row.target_type === 'folder') {
    const requestedFileId = typeof body?.fileId === 'string' ? body.fileId.trim() : '';
    if (!requestedFileId) {
      return jsonError(c, 'FILE_ID_REQUIRED', '目录分享下载请指定 fileId', 400);
    }
    const f = await c.env.DB.prepare(
      `SELECT id, folder_id FROM files WHERE id = ? AND status = 'ready' AND deleted_at IS NULL`
    )
      .bind(requestedFileId)
      .first<{ id: string; folder_id: string | null }>();
    if (!f) {
      return jsonError(c, 'NOT_FOUND', '文件不存在', 404);
    }
    if (!f.folder_id || !row.folder_id || !(await isFolderWithinShareRoot(c.env.DB, row.folder_id, f.folder_id))) {
      return jsonError(c, 'PATH_OUT_OF_SCOPE', '无权下载分享范围之外的文件', 403);
    }
    targetFileId = f.id;
  }

  const file = await c.env.DB.prepare(
    `SELECT id, name, size, mime, sha256, driver, storage_id, storage_key, content_ref_id
     FROM files WHERE id = ? AND status = 'ready' AND deleted_at IS NULL`
  )
    .bind(targetFileId)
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
    }>();

  if (!file) {
    return jsonError(c, 'NOT_FOUND', '文件不存在', 404);
  }

  const reqUrl = new URL(c.req.url);
  const baseOrigin = (c.env.DEFAULT_DL_ORIGIN || '').replace(/\/+$/, '') || reqUrl.origin;

  const plan = await buildDownloadPlan(c.env, file, {
    baseOrigin,
    shareToken: token,
    concurrency: body?.concurrency,
    endpointId: (body as { endpointId?: string } | null)?.endpointId,
  });

  await c.env.DB.prepare(
    `UPDATE shares SET download_count = download_count + 1 WHERE token = ? AND revoked_at IS NULL`
  )
    .bind(token)
    .run()
    .catch(() => {});
  await recordShareAccessStat(c, token, 'download').catch(() => {});

  return jsonOk(c, plan);
});
