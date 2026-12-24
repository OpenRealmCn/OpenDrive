import type { Context, MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import { verifyPayload, type AdminSessionPayload, type ShareSessionPayload } from '../crypto/hmac';
import type { Env } from '../env';
import { getTokenVersion } from '../utils/quota';
import { jsonError } from '../utils/range';

export const ADMIN_COOKIE_NAME = 'od_session';
export const SHARE_COOKIE_PREFIX = 'od_share_';

export function getClientIp(c: Context): string {
  const cfIp = c.req.header('CF-Connecting-IP');
  if (cfIp) return cfIp.trim();
  const xff = c.req.header('X-Forwarded-For');
  if (xff) return xff.split(',')[0]?.trim() || 'unknown';
  return 'unknown';
}

export async function verifyAdminCookie(c: Context<{ Bindings: Env }>): Promise<boolean> {
  const secret = c.env.SESSION_SECRET?.trim();
  if (!secret) return false;
  const raw = getCookie(c, ADMIN_COOKIE_NAME);
  if (!raw) return false;
  const payload = await verifyPayload<AdminSessionPayload>(secret, raw);
  if (!payload || payload.sub !== 'admin') return false;
  const currentVer = await getTokenVersion(c.env.DB);
  return payload.ver === currentVer;
}

export async function verifyShareCookie(
  c: Context<{ Bindings: Env }>,
  shareToken: string
): Promise<boolean> {
  const secret = c.env.SESSION_SECRET?.trim();
  if (!secret) return false;
  const raw =
    getCookie(c, `${SHARE_COOKIE_PREFIX}${shareToken}`) ||
    c.req.header('X-Share-Token') ||
    c.req.query('unlock') ||
    '';
  if (!raw) return false;
  const payload = await verifyPayload<ShareSessionPayload>(secret, raw);
  return Boolean(payload && payload.sub === 'share' && payload.token === shareToken);
}

export const requireAdmin: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  const ok = await verifyAdminCookie(c);
  if (!ok) {
    return jsonError(c, 'UNAUTHORIZED', '请先登录管理员账号', 401);
  }
  await next();
};
