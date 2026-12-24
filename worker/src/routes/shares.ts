import type { PublicShareInfo, ShareItem } from '@shared/types';
import { Hono } from 'hono';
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
import { getMonthlyQuota, recordQuotaDelta } from '../utils/quota';
import { jsonError, jsonOk } from '../utils/range';
import { issueDownloadUrlForFile } from './files';

const SHARE_COOKIE_TTL_SEC = 3600; // 1 hour

export const adminShareRoutes = new Hono<{ Bindings: Env }>();
adminShareRoutes.use('*', requireAdmin);

adminShareRoutes.post('/', async (c) => {
  const body = (await c.req.json().catch(() => null)) as {
    fileId?: string;
    password?: string | null;
    expiresInSec?: number | null;
    maxDownloads?: number | null;
  } | null;

  const fileId = typeof body?.fileId === 'string' ? body.fileId.trim() : '';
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

  const token = randomToken(16);
  const now = Date.now();
  const password =
    typeof body?.password === 'string' && body.password.trim() !== ''
      ? body.password.trim()
      : null;
  const passwordHash = password ? await hashPassword(password) : null;

  let expiresAt: number | null = null;
  if (typeof body?.expiresInSec === 'number' && Number.isFinite(body.expiresInSec) && body.expiresInSec > 0) {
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

  await c.env.DB.prepare(
    `INSERT INTO shares (token, file_id, password_hash, expires_at, max_downloads, download_count, created_at)
     VALUES (?, ?, ?, ?, ?, 0, ?)`
  )
    .bind(token, fileId, passwordHash, expiresAt, maxDownloads, now)
    .run();

  await recordQuotaDelta(c.env.DB, { workerRequests: 1 }).catch(() => {});

  const appOrigin = (c.env.APP_ORIGIN || '').replace(/\/+$/, '');
  const shareUrl = appOrigin ? `${appOrigin}/s/${token}` : `/s/${token}`;

  const item: ShareItem = {
    token,
    fileId: file.id,
    fileName: file.name,
    fileSize: file.size,
    hasPassword: Boolean(passwordHash),
    expiresAt,
    maxDownloads,
    downloadCount: 0,
    createdAt: now,
    url: shareUrl,
  };
  return jsonOk(c, item, 201);
});

adminShareRoutes.get('/', async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT s.token, s.file_id, s.password_hash, s.expires_at, s.max_downloads, s.download_count, s.created_at,
            f.name AS file_name, f.size AS file_size
     FROM shares s
     JOIN files f ON f.id = s.file_id
     WHERE s.revoked_at IS NULL AND f.deleted_at IS NULL
     ORDER BY s.created_at DESC
     LIMIT 200`
  ).all<{
    token: string;
    file_id: string;
    password_hash: string | null;
    expires_at: number | null;
    max_downloads: number | null;
    download_count: number;
    created_at: number;
    file_name: string;
    file_size: number;
  }>();

  const appOrigin = (c.env.APP_ORIGIN || '').replace(/\/+$/, '');
  const items: ShareItem[] = (rows.results ?? []).map((r) => ({
    token: r.token,
    fileId: r.file_id,
    fileName: r.file_name,
    fileSize: r.file_size,
    hasPassword: r.password_hash !== null,
    expiresAt: r.expires_at,
    maxDownloads: r.max_downloads,
    downloadCount: r.download_count,
    createdAt: r.created_at,
    url: appOrigin ? `${appOrigin}/s/${r.token}` : `/s/${r.token}`,
  }));

  return jsonOk(c, { shares: items });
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
  await recordQuotaDelta(c.env.DB, { workerRequests: 1 }).catch(() => {});
  return jsonOk(c, { revoked: true, token });
});

// Public share routes: /api/s/:token
export const publicShareRoutes = new Hono<{ Bindings: Env }>();

interface ShareWithFileRow {
  token: string;
  file_id: string;
  password_hash: string | null;
  expires_at: number | null;
  max_downloads: number | null;
  download_count: number;
  revoked_at: number | null;
  file_name: string;
  file_size: number;
  file_mime: string;
  file_driver: 'r2' | 'telegram' | 'b2';
  file_storage_key: string | null;
}

async function fetchActiveShare(db: D1Database, token: string): Promise<ShareWithFileRow | null> {
  return db
    .prepare(
      `SELECT s.token, s.file_id, s.password_hash, s.expires_at, s.max_downloads, s.download_count, s.revoked_at,
              f.name AS file_name, f.size AS file_size, f.mime AS file_mime, f.driver AS file_driver, f.storage_key AS file_storage_key
       FROM shares s
       JOIN files f ON f.id = s.file_id
       WHERE s.token = ? AND s.revoked_at IS NULL AND f.status = 'ready' AND f.deleted_at IS NULL`
    )
    .bind(token)
    .first<ShareWithFileRow>();
}

publicShareRoutes.get('/:token', async (c) => {
  const token = c.req.param('token');
  const row = await fetchActiveShare(c.env.DB, token);
  if (!row) {
    return jsonError(c, 'NOT_FOUND', '分享不存在或已被撤销', 404);
  }

  const now = Date.now();
  const expired = row.expires_at !== null && row.expires_at <= now;
  const exhausted = row.max_downloads !== null && row.download_count >= row.max_downloads;
  const hasPassword = row.password_hash !== null;
  const verified = !hasPassword || (await verifyShareCookie(c, token));

  const info: PublicShareInfo = {
    token: row.token,
    fileName: row.file_name,
    fileSize: row.file_size,
    mime: row.file_mime,
    driver: row.file_driver,
    hasPassword,
    verified,
    expired,
    exhausted,
    expiresAt: row.expires_at,
    maxDownloads: row.max_downloads,
    downloadCount: row.download_count,
  };
  return jsonOk(c, info);
});

publicShareRoutes.post('/:token/verify', async (c) => {
  const token = c.req.param('token');
  const row = await fetchActiveShare(c.env.DB, token);
  if (!row) {
    return jsonError(c, 'NOT_FOUND', '分享不存在或已被撤销', 404);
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

  return jsonOk(c, { verified: true, expiresAt: exp * 1000 });
});

publicShareRoutes.post('/:token/download-url', async (c) => {
  const token = c.req.param('token');
  const row = await fetchActiveShare(c.env.DB, token);
  if (!row) {
    return jsonError(c, 'NOT_FOUND', '分享不存在或已被撤销', 404);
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

  // SPEC §5.3: Pause public share R2 downloads if monthly Class B >= hard limit
  if (row.file_driver === 'r2') {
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

  // Atomically check and increment download_count
  const upd = await c.env.DB.prepare(
    `UPDATE shares
     SET download_count = download_count + 1
     WHERE token = ? AND revoked_at IS NULL
       AND (max_downloads IS NULL OR download_count < max_downloads)`
  )
    .bind(token)
    .run();

  if (!upd.meta.changes) {
    return jsonError(c, 'DOWNLOAD_LIMIT_REACHED', '该分享已达到最大下载次数', 410);
  }

  const body = (await c.req.json().catch(() => null)) as {
    endpointId?: string;
    inline?: boolean;
  } | null;

  const fallbackOrigin = new URL(c.req.url).origin;
  try {
    const result = await issueDownloadUrlForFile(
      c.env,
      {
        id: row.file_id,
        name: row.file_name,
        size: row.file_size,
        mime: row.file_mime,
        driver: row.file_driver,
        storage_key: row.file_storage_key,
      },
      {
        endpointId: body?.endpointId,
        inline: Boolean(body?.inline),
        shareToken: token,
        fallbackOrigin,
      }
    );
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
