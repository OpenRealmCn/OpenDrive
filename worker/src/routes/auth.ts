import {
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
} from '@simplewebauthn/server';
import { Hono, type Context } from 'hono';
import { deleteCookie, setCookie } from 'hono/cookie';
import { fromBase64Url, signPayload, verifyPayload, type Pending2faPayload } from '../crypto/hmac';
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
import { audit } from '../utils/audit';
import { notifyLoginLockout } from '../utils/notify';
import { bumpTokenVersion, getTokenVersion, recordQuotaDelta } from '../utils/quota';
import { jsonError, jsonOk } from '../utils/range';
import {
  getStoredTotpConfig,
  listPasskeyRows,
  resolveWebAuthnConfig,
  verifyAdminTotpOrRecovery,
} from './security';

const SESSION_MAX_AGE_SEC = 604800; // 7 days
const PENDING_2FA_TTL_SEC = 300; // 5 minutes

async function issueAdminSession(c: Context<{ Bindings: Env }>): Promise<number> {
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
  return exp * 1000;
}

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
      await Promise.all([
        audit(c, 'auth.login.locked', 'admin', { failures: fail.count }),
        notifyLoginLockout(c.env, ip).catch(() => {}),
      ]);
      return jsonError(c, 'LOGIN_LOCKED', '密码错误次数过多，已锁定 15 分钟', 429);
    }
    await audit(c, 'auth.login.fail', 'admin', { failures: fail.count });
    return jsonError(c, 'INVALID_CREDENTIALS', '密码错误', 401);
  }

  await clearLoginFailures(c.env.DB, ip);

  // Check if TOTP 2FA is enabled
  const totpCfg = await getStoredTotpConfig(c.env.DB);
  if (totpCfg) {
    const ver = await getTokenVersion(c.env.DB);
    const exp = Math.floor(Date.now() / 1000) + PENDING_2FA_TTL_SEC;
    const pendingToken = await signPayload<Pending2faPayload>(c.env.SESSION_SECRET, {
      sub: '2fa_pending',
      ver,
      exp,
    });
    return jsonOk(c, {
      authenticated: false,
      requires2fa: true,
      pendingToken,
      expiresAt: exp * 1000,
    });
  }

  const expiresAt = await issueAdminSession(c);
  await Promise.all([
    recordQuotaDelta(c.env.DB, { workerRequests: 1 }).catch(() => {}),
    audit(c, 'auth.login.success', 'admin', { method: 'password' }),
  ]);
  return jsonOk(c, { authenticated: true, expiresAt });
});

authRoutes.post('/login/2fa', async (c) => {
  const ip = getClientIp(c);
  const lock = await checkLoginLocked(c.env.DB, ip);
  if (lock.locked) {
    c.header('Retry-After', String(lock.retryAfterSec));
    return jsonError(
      c,
      'LOGIN_LOCKED',
      `连续验证失败次数过多，请在 ${Math.ceil(lock.retryAfterSec / 60)} 分钟后重试`,
      429
    );
  }

  const body = (await c.req.json().catch(() => null)) as {
    pendingToken?: string;
    code?: string;
  } | null;

  const pendingToken = typeof body?.pendingToken === 'string' ? body.pendingToken.trim() : '';
  const code = typeof body?.code === 'string' ? body.code.trim() : '';
  if (!pendingToken || !code) {
    return jsonError(c, 'INVALID_INPUT', '请输入动态验证码或恢复码', 400);
  }

  const payload = await verifyPayload<Pending2faPayload>(c.env.SESSION_SECRET, pendingToken);
  const currentVer = await getTokenVersion(c.env.DB);
  if (!payload || payload.sub !== '2fa_pending' || payload.ver !== currentVer) {
    return jsonError(c, 'PENDING_2FA_EXPIRED', '两步验证会话已过期，请重新输入密码', 401);
  }

  const check = await verifyAdminTotpOrRecovery(c.env, code);
  if (!check.valid) {
    const fail = await recordLoginFailure(c.env.DB, ip);
    if (fail.lockedUntil > Date.now()) {
      await Promise.all([
        audit(c, 'auth.login.locked', 'admin', { stage: '2fa', failures: fail.count }),
        notifyLoginLockout(c.env, ip).catch(() => {}),
      ]);
      return jsonError(c, 'LOGIN_LOCKED', '验证码连续错误次数过多，已锁定 15 分钟', 429);
    }
    await audit(c, 'auth.login.fail', 'admin', { stage: '2fa', failures: fail.count });
    return jsonError(c, 'INVALID_TOTP_CODE', '动态验证码或恢复码无效', 401);
  }

  await clearLoginFailures(c.env.DB, ip);
  const expiresAt = await issueAdminSession(c);
  await Promise.all([
    recordQuotaDelta(c.env.DB, { workerRequests: 1 }).catch(() => {}),
    audit(c, 'auth.login.success', 'admin', { method: check.method }),
  ]);
  return jsonOk(c, { authenticated: true, expiresAt, method: check.method });
});

// --- Passkey Login (Discoverable Credential) ---

authRoutes.post('/passkey/options', async (c) => {
  const [webauthn, passkeys] = await Promise.all([
    resolveWebAuthnConfig(c),
    listPasskeyRows(c.env.DB),
  ]);

  if (passkeys.length === 0) {
    return jsonError(c, 'NO_PASSKEYS', '当前尚未绑定任何通行密钥', 404);
  }

  const options = await generateAuthenticationOptions({
    rpID: webauthn.rpID,
    userVerification: 'preferred',
    // Discoverable credential flow (empty allowCredentials allows browser autofill / resident key picker)
    allowCredentials: [],
  });

  const challengeId = crypto.randomUUID();
  const now = Date.now();
  await c.env.DB.prepare(
    'INSERT INTO webauthn_challenges (id, challenge, kind, expires_at, created_at) VALUES (?, ?, ?, ?, ?)'
  )
    .bind(challengeId, options.challenge, 'authenticate', now + 300_000, now)
    .run();

  return jsonOk(c, { challengeId, options });
});

authRoutes.post('/passkey/verify', async (c) => {
  const ip = getClientIp(c);
  const lock = await checkLoginLocked(c.env.DB, ip);
  if (lock.locked) {
    c.header('Retry-After', String(lock.retryAfterSec));
    return jsonError(c, 'LOGIN_LOCKED', '连续登录失败次数过多，请稍后重试', 429);
  }

  const body = (await c.req.json().catch(() => null)) as {
    challengeId?: string;
    response?: AuthenticationResponseJSON;
  } | null;

  const challengeId = typeof body?.challengeId === 'string' ? body.challengeId.trim() : '';
  if (!challengeId || !body?.response?.id) {
    return jsonError(c, 'INVALID_INPUT', '缺少通行密钥验证参数', 400);
  }

  const chRow = await c.env.DB.prepare(
    "SELECT id, challenge, expires_at FROM webauthn_challenges WHERE id = ? AND kind = 'authenticate'"
  )
    .bind(challengeId)
    .first<{ id: string; challenge: string; expires_at: number }>();

  await c.env.DB.prepare('DELETE FROM webauthn_challenges WHERE id = ?')
    .bind(challengeId)
    .run()
    .catch(() => {});

  if (!chRow || chRow.expires_at <= Date.now()) {
    return jsonError(c, 'CHALLENGE_EXPIRED', '通行密钥登录挑战已过期，请重试', 400);
  }

  const credRow = await c.env.DB.prepare(
    'SELECT id, credential_id, public_key, counter, transports, name FROM passkeys WHERE credential_id = ?'
  )
    .bind(body.response.id)
    .first<{
      id: string;
      credential_id: string;
      public_key: string;
      counter: number;
      transports: string | null;
      name: string;
    }>();

  if (!credRow) {
    await audit(c, 'auth.login.fail', 'admin', { method: 'passkey', reason: 'unknown_credential' });
    return jsonError(c, 'INVALID_CREDENTIALS', '未识别的通行密钥', 401);
  }

  const webauthn = await resolveWebAuthnConfig(c);
  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response: body.response,
      expectedChallenge: chRow.challenge,
      expectedOrigin: webauthn.expectedOrigin,
      expectedRPID: webauthn.rpID,
      credential: {
        id: credRow.credential_id,
        publicKey: new Uint8Array(fromBase64Url(credRow.public_key)),
        counter: credRow.counter,
        transports: credRow.transports
          ? (JSON.parse(credRow.transports) as AuthenticatorTransport[])
          : undefined,
      },
      requireUserVerification: false,
    });
  } catch (err) {
    await audit(c, 'auth.login.fail', 'admin', { method: 'passkey', reason: 'verify_error' });
    return jsonError(
      c,
      'PASSKEY_VERIFY_FAILED',
      `通行密钥验证失败: ${err instanceof Error ? err.message : '未知错误'}`,
      401
    );
  }

  if (!verification.verified) {
    await audit(c, 'auth.login.fail', 'admin', { method: 'passkey', reason: 'not_verified' });
    return jsonError(c, 'PASSKEY_VERIFY_FAILED', '通行密钥验证未通过', 401);
  }

  const now = Date.now();
  await c.env.DB.prepare('UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?')
    .bind(verification.authenticationInfo.newCounter, now, credRow.id)
    .run();

  await clearLoginFailures(c.env.DB, ip);
  const expiresAt = await issueAdminSession(c);
  await Promise.all([
    recordQuotaDelta(c.env.DB, { workerRequests: 1 }).catch(() => {}),
    audit(c, 'auth.login.passkey', credRow.id, { passkeyName: credRow.name }),
  ]);
  return jsonOk(c, { authenticated: true, expiresAt, method: 'passkey' });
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
  await audit(c, 'auth.logout', 'admin', { revokedAll: all });
  return jsonOk(c, { loggedOut: true, revokedAll: all });
});

authRoutes.get('/me', async (c) => {
  const [authenticated, passkeyCountRow] = await Promise.all([
    verifyAdminCookie(c),
    c.env.DB.prepare('SELECT COUNT(*) AS cnt FROM passkeys')
      .first<{ cnt: number }>()
      .catch(() => ({ cnt: 0 })),
  ]);
  return jsonOk(c, {
    authenticated,
    hasPasskeys: Number(passkeyCountRow?.cnt ?? 0) > 0,
  });
});
