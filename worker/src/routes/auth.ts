import { Hono } from 'hono';
import { deleteCookie, setCookie } from 'hono/cookie';
import { signPayload } from '../crypto/hmac';
import { verifyPassword } from '../crypto/pbkdf2';
import type { Env } from '../env';
import {
  ADMIN_COOKIE_NAME,
  getClientIp,
  requireAdmin,
  verifyAdminCookie,
} from '../middleware/auth';
import {
  checkLoginLocked,
  clearLoginFailures,
  recordLoginFailure,
} from '../middleware/rateLimit';
import { bumpTokenVersion, getTokenVersion, recordQuotaDelta } from '../utils/quota';
import { jsonError, jsonOk } from '../utils/range';

const SESSION_MAX_AGE_SEC = 604800; // 7 days

export const authRoutes = new Hono<{ Bindings: Env }>();

authRoutes.post('/login', async (c) => {
  const ip = getClientIp(c);
  const lock = await checkLoginLocked(c.env.DB, ip);
  if (lock.locked) {
    c.header('Retry-After', String(lock.retryAfterSec));
    return jsonError(
      c,
      'LOGIN_LOCKED',
      `连续登录失败次数过多，请在 ${Math.ceil(lock.retryAfterSec / 60)} 分钟后重试`,
      429
    );
  }

  const body = (await c.req.json().catch(() => null)) as { password?: string } | null;
  const password = typeof body?.password === 'string' ? body.password : '';
  if (!password) {
    return jsonError(c, 'INVALID_INPUT', '请输入管理员密码', 400);
  }

  if (!c.env.ADMIN_PASSWORD_HASH || !c.env.SESSION_SECRET) {
    return jsonError(c, 'SERVER_MISCONFIGURED', '服务端尚未配置管理员密码哈希或会话密钥', 500);
  }

  const valid = await verifyPassword(password, c.env.ADMIN_PASSWORD_HASH);
  if (!valid) {
    const fail = await recordLoginFailure(c.env.DB, ip);
    if (fail.lockedUntil > Date.now()) {
      return jsonError(c, 'LOGIN_LOCKED', '密码错误次数过多，已锁定 15 分钟', 429);
    }
    return jsonError(c, 'INVALID_CREDENTIALS', '密码错误', 401);
  }

  await clearLoginFailures(c.env.DB, ip);
  const ver = await getTokenVersion(c.env.DB);
  const exp = Math.floor(Date.now() / 1000) + SESSION_MAX_AGE_SEC;
  const token = await signPayload(c.env.SESSION_SECRET, {
    sub: 'admin',
    ver,
    exp,
  });

  const isHttps = c.req.url.startsWith('https://');
  setCookie(c, ADMIN_COOKIE_NAME, token, {
    httpOnly: true,
    secure: isHttps,
    sameSite: 'Lax',
    path: '/',
    maxAge: SESSION_MAX_AGE_SEC,
  });

  await recordQuotaDelta(c.env.DB, { workerRequests: 1 }).catch(() => {});
  return jsonOk(c, { authenticated: true, expiresAt: exp * 1000 });
});

authRoutes.post('/logout', requireAdmin, async (c) => {
  const all = c.req.query('all') === '1';
  if (all) {
    await bumpTokenVersion(c.env.DB);
  }
  const isHttps = c.req.url.startsWith('https://');
  deleteCookie(c, ADMIN_COOKIE_NAME, {
    httpOnly: true,
    secure: isHttps,
    sameSite: 'Lax',
    path: '/',
  });
  return jsonOk(c, { loggedOut: true, revokedAll: all });
});

authRoutes.get('/me', async (c) => {
  const authenticated = await verifyAdminCookie(c);
  return jsonOk(c, { authenticated });
});
