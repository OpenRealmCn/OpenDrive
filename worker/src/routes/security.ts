import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  type AuthenticatorTransport,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { PasskeyItem, SecurityStatus } from '@shared/types';
import { Hono, type Context } from 'hono';
import { fromBase64Url, signPayload, toBase64Url, verifyPayload, type TotpSetupPayload } from '../crypto/hmac';
import { verifyPassword } from '../crypto/pbkdf2';
import {
  buildTotpUri,
  decryptSecret,
  encryptSecret,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  verifyTotpCode,
} from '../crypto/totp';
import type { Env } from '../env';
import { requireAdmin } from '../middleware/auth';
import { audit } from '../utils/audit';
import { getSetting, setSetting } from '../utils/quota';
import { jsonError, jsonOk } from '../utils/range';

export interface StoredTotpConfig {
  enabled: boolean;
  secretEnc: string;
  enabledAt: number;
}

export async function getStoredTotpConfig(db: D1Database): Promise<StoredTotpConfig | null> {
  const cfg = await getSetting<StoredTotpConfig | null>(db, 'admin_totp', null);
  if (!cfg || !cfg.enabled || !cfg.secretEnc) return null;
  return cfg;
}

export async function verifyAdminTotpOrRecovery(
  env: Env,
  code: string
): Promise<{ valid: boolean; method?: 'totp' | 'recovery' }> {
  const cfg = await getStoredTotpConfig(env.DB);
  if (!cfg) return { valid: false };

  const clean = code.trim();
  if (!clean) return { valid: false };

  // Try 6-digit TOTP first
  const digitsOnly = clean.replace(/[\s-]+/g, '');
  if (/^\d{6}$/.test(digitsOnly)) {
    const secret = await decryptSecret(env.SESSION_SECRET, cfg.secretEnc);
    const ok = await verifyTotpCode(secret, digitsOnly, { window: 1 });
    if (ok) return { valid: true, method: 'totp' };
  }

  // Try one-time recovery code
  const hash = await hashRecoveryCode(env.SESSION_SECRET, clean);
  const now = Date.now();
  const upd = await env.DB.prepare(
    'UPDATE totp_recovery_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL'
  )
    .bind(now, hash)
    .run();
  if (Number(upd.meta.changes ?? 0) > 0) {
    return { valid: true, method: 'recovery' };
  }

  return { valid: false };
}

export async function resolveWebAuthnConfig(
  c: Context<{ Bindings: Env }>
): Promise<{ rpID: string; expectedOrigin: string; rpName: string }> {
  const savedRpId = await getSetting<string | null>(c.env.DB, 'webauthn_rp_id', null);
  const savedOrigin = await getSetting<string | null>(c.env.DB, 'webauthn_origin', null);

  const reqOriginHeader = c.req.header('Origin')?.trim() || '';
  const appOrigin = (c.env.APP_ORIGIN || '').trim().replace(/\/+$/, '');
  const reqUrlOrigin = new URL(c.req.url).origin;

  const expectedOrigin = (
    savedOrigin?.trim() ||
    c.env.WEBAUTHN_ORIGIN?.trim() ||
    reqOriginHeader ||
    appOrigin ||
    reqUrlOrigin
  ).replace(/\/+$/, '');

  let fallbackRpId = 'localhost';
  try {
    fallbackRpId = new URL(expectedOrigin).hostname;
  } catch {
    fallbackRpId = new URL(c.req.url).hostname;
  }

  const rpID = savedRpId?.trim() || c.env.WEBAUTHN_RP_ID?.trim() || fallbackRpId;
  return { rpID, expectedOrigin, rpName: 'OpenDrive' };
}

export async function listPasskeyRows(db: D1Database): Promise<
  Array<{
    id: string;
    credential_id: string;
    public_key: string;
    counter: number;
    transports: string | null;
    device_type: string | null;
    backed_up: number;
    name: string;
    created_at: number;
    last_used_at: number | null;
  }>
> {
  const res = await db
    .prepare(
      `SELECT id, credential_id, public_key, counter, transports, device_type, backed_up, name, created_at, last_used_at
       FROM passkeys ORDER BY created_at DESC`
    )
    .all<{
      id: string;
      credential_id: string;
      public_key: string;
      counter: number;
      transports: string | null;
      device_type: string | null;
      backed_up: number;
      name: string;
      created_at: number;
      last_used_at: number | null;
    }>();
  return res.results ?? [];
}

export const securityRoutes = new Hono<{ Bindings: Env }>();
securityRoutes.use('*', requireAdmin);

// GET /api/admin/security/status
securityRoutes.get('/status', async (c) => {
  const [totpCfg, recoveryCountRow, passkeyRows, webauthn] = await Promise.all([
    getStoredTotpConfig(c.env.DB),
    c.env.DB.prepare('SELECT COUNT(*) AS cnt FROM totp_recovery_codes WHERE used_at IS NULL').first<{
      cnt: number;
    }>(),
    listPasskeyRows(c.env.DB),
    resolveWebAuthnConfig(c),
  ]);

  const passkeys: PasskeyItem[] = passkeyRows.map((p) => ({
    id: p.id,
    credentialId: p.credential_id,
    name: p.name,
    deviceType: p.device_type,
    backedUp: p.backed_up === 1,
    createdAt: p.created_at,
    lastUsedAt: p.last_used_at,
  }));

  const status: SecurityStatus = {
    totpEnabled: Boolean(totpCfg),
    totpEnabledAt: totpCfg?.enabledAt ?? null,
    remainingRecoveryCodes: totpCfg ? Number(recoveryCountRow?.cnt ?? 0) : 0,
    passkeys,
    webauthnRpId: webauthn.rpID,
    webauthnOrigin: webauthn.expectedOrigin,
  };
  return jsonOk(c, status);
});

// POST /api/admin/security/totp/setup
securityRoutes.post('/totp/setup', async (c) => {
  const existing = await getStoredTotpConfig(c.env.DB);
  if (existing) {
    return jsonError(c, 'TOTP_ALREADY_ENABLED', '两步验证已开启，请先停用后再重新绑定', 400);
  }
  const secret = generateTotpSecret(20);
  const otpauthUri = buildTotpUri({ secret, issuer: 'OpenDrive', account: 'admin' });
  const exp = Math.floor(Date.now() / 1000) + 600; // 10 minutes
  const setupToken = await signPayload<TotpSetupPayload>(c.env.SESSION_SECRET, {
    sub: 'totp_setup',
    secret,
    exp,
  });
  return jsonOk(c, { secret, otpauthUri, setupToken, expiresAt: exp * 1000 });
});

// POST /api/admin/security/totp/enable
securityRoutes.post('/totp/enable', async (c) => {
  const body = (await c.req.json().catch(() => null)) as {
    setupToken?: string;
    code?: string;
  } | null;

  const setupToken = typeof body?.setupToken === 'string' ? body.setupToken.trim() : '';
  const code = typeof body?.code === 'string' ? body.code.trim() : '';
  if (!setupToken || !code) {
    return jsonError(c, 'INVALID_INPUT', '请提供验证码和配置令牌', 400);
  }

  const payload = await verifyPayload<TotpSetupPayload>(c.env.SESSION_SECRET, setupToken);
  if (!payload || payload.sub !== 'totp_setup' || !payload.secret) {
    return jsonError(c, 'SETUP_EXPIRED', '两步验证绑定已过期，请重新生成二维码', 400);
  }

  const valid = await verifyTotpCode(payload.secret, code, { window: 1 });
  if (!valid) {
    return jsonError(c, 'INVALID_TOTP_CODE', '动态验证码不正确，请检查设备时间后重试', 400);
  }

  const now = Date.now();
  const secretEnc = await encryptSecret(c.env.SESSION_SECRET, payload.secret);
  await setSetting(c.env.DB, 'admin_totp', {
    enabled: true,
    secretEnc,
    enabledAt: now,
  } satisfies StoredTotpConfig);

  // Replace recovery codes with 10 fresh one-time codes
  const recoveryCodes = generateRecoveryCodes(10);
  const stmts: D1PreparedStatement[] = [c.env.DB.prepare('DELETE FROM totp_recovery_codes')];
  for (const rc of recoveryCodes) {
    const hash = await hashRecoveryCode(c.env.SESSION_SECRET, rc);
    stmts.push(
      c.env.DB.prepare(
        'INSERT INTO totp_recovery_codes (id, code_hash, used_at, created_at) VALUES (?, ?, NULL, ?)'
      ).bind(crypto.randomUUID(), hash, now)
    );
  }
  await c.env.DB.batch(stmts);

  await audit(c, 'security.totp.enable', 'admin');
  return jsonOk(c, { enabled: true, recoveryCodes });
});

// POST /api/admin/security/totp/disable
securityRoutes.post('/totp/disable', async (c) => {
  const existing = await getStoredTotpConfig(c.env.DB);
  if (!existing) {
    return jsonError(c, 'TOTP_NOT_ENABLED', '两步验证尚未开启', 400);
  }

  const body = (await c.req.json().catch(() => null)) as {
    password?: string;
    code?: string;
  } | null;
  const password = typeof body?.password === 'string' ? body.password : '';
  const code = typeof body?.code === 'string' ? body.code.trim() : '';
  if (!password || !code) {
    return jsonError(c, 'INVALID_INPUT', '停用两步验证需要输入管理员密码和验证码', 400);
  }

  const pwdOk = await verifyPassword(password, c.env.ADMIN_PASSWORD_HASH);
  if (!pwdOk) {
    return jsonError(c, 'INVALID_CREDENTIALS', '管理员密码错误', 401);
  }

  const codeCheck = await verifyAdminTotpOrRecovery(c.env, code);
  if (!codeCheck.valid) {
    return jsonError(c, 'INVALID_TOTP_CODE', '动态验证码或恢复码无效', 401);
  }

  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM settings WHERE key = 'admin_totp'"),
    c.env.DB.prepare('DELETE FROM totp_recovery_codes'),
  ]);

  await audit(c, 'security.totp.disable', 'admin', { method: codeCheck.method });
  return jsonOk(c, { disabled: true });
});

// --- Passkey (WebAuthn) management ---

securityRoutes.get('/passkeys', async (c) => {
  const rows = await listPasskeyRows(c.env.DB);
  const passkeys: PasskeyItem[] = rows.map((p) => ({
    id: p.id,
    credentialId: p.credential_id,
    name: p.name,
    deviceType: p.device_type,
    backedUp: p.backed_up === 1,
    createdAt: p.created_at,
    lastUsedAt: p.last_used_at,
  }));
  return jsonOk(c, { passkeys });
});

securityRoutes.post('/passkeys/register/options', async (c) => {
  const [webauthn, existingRows] = await Promise.all([
    resolveWebAuthnConfig(c),
    listPasskeyRows(c.env.DB),
  ]);

  const options = await generateRegistrationOptions({
    rpName: webauthn.rpName,
    rpID: webauthn.rpID,
    userName: 'admin',
    userDisplayName: 'OpenDrive Admin',
    attestationType: 'none',
    excludeCredentials: existingRows.map((p) => ({
      id: p.credential_id,
      transports: p.transports ? (JSON.parse(p.transports) as AuthenticatorTransport[]) : undefined,
    })),
    authenticatorSelection: {
      residentKey: 'required',
      requireResidentKey: true,
      userVerification: 'preferred',
    },
  });

  const challengeId = crypto.randomUUID();
  const now = Date.now();
  await c.env.DB.prepare(
    'INSERT INTO webauthn_challenges (id, challenge, kind, expires_at, created_at) VALUES (?, ?, ?, ?, ?)'
  )
    .bind(challengeId, options.challenge, 'register', now + 300_000, now)
    .run();

  return jsonOk(c, { challengeId, options });
});

securityRoutes.post('/passkeys/register/verify', async (c) => {
  const body = (await c.req.json().catch(() => null)) as {
    challengeId?: string;
    name?: string;
    response?: RegistrationResponseJSON;
  } | null;

  const challengeId = typeof body?.challengeId === 'string' ? body.challengeId.trim() : '';
  const name =
    typeof body?.name === 'string' && body.name.trim()
      ? body.name.trim().slice(0, 64)
      : 'Passkey 设备';
  if (!challengeId || !body?.response) {
    return jsonError(c, 'INVALID_INPUT', '缺少通行密钥注册参数', 400);
  }

  const chRow = await c.env.DB.prepare(
    "SELECT id, challenge, expires_at FROM webauthn_challenges WHERE id = ? AND kind = 'register'"
  )
    .bind(challengeId)
    .first<{ id: string; challenge: string; expires_at: number }>();

  await c.env.DB.prepare('DELETE FROM webauthn_challenges WHERE id = ?')
    .bind(challengeId)
    .run()
    .catch(() => {});

  if (!chRow || chRow.expires_at <= Date.now()) {
    return jsonError(c, 'CHALLENGE_EXPIRED', '注册挑战已过期，请重试', 400);
  }

  const webauthn = await resolveWebAuthnConfig(c);
  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response: body.response,
      expectedChallenge: chRow.challenge,
      expectedOrigin: webauthn.expectedOrigin,
      expectedRPID: webauthn.rpID,
      requireUserVerification: false,
    });
  } catch (err) {
    return jsonError(
      c,
      'PASSKEY_VERIFY_FAILED',
      `通行密钥校验失败: ${err instanceof Error ? err.message : '未知错误'}`,
      400
    );
  }

  if (!verification.verified || !verification.registrationInfo) {
    return jsonError(c, 'PASSKEY_VERIFY_FAILED', '通行密钥校验未通过', 400);
  }

  const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;
  const id = crypto.randomUUID();
  const now = Date.now();
  const pubKeyB64 = toBase64Url(new Uint8Array(credential.publicKey));
  const transportsJson = credential.transports ? JSON.stringify(credential.transports) : null;

  await c.env.DB.prepare(
    `INSERT INTO passkeys (id, credential_id, public_key, counter, transports, device_type, backed_up, name, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      id,
      credential.id,
      pubKeyB64,
      credential.counter,
      transportsJson,
      credentialDeviceType || null,
      credentialBackedUp ? 1 : 0,
      name,
      now
    )
    .run();

  await audit(c, 'security.passkey.register', id, { name, deviceType: credentialDeviceType });

  const item: PasskeyItem = {
    id,
    credentialId: credential.id,
    name,
    deviceType: credentialDeviceType || null,
    backedUp: Boolean(credentialBackedUp),
    createdAt: now,
    lastUsedAt: null,
  };
  return jsonOk(c, { passkey: item }, 201);
});

securityRoutes.patch('/passkeys/:id', async (c) => {
  const id = c.req.param('id');
  const body = (await c.req.json().catch(() => null)) as { name?: string } | null;
  const name = typeof body?.name === 'string' ? body.name.trim().slice(0, 64) : '';
  if (!name) {
    return jsonError(c, 'INVALID_INPUT', '请输入通行密钥名称', 400);
  }
  const res = await c.env.DB.prepare('UPDATE passkeys SET name = ? WHERE id = ?')
    .bind(name, id)
    .run();
  if (!res.meta.changes) {
    return jsonError(c, 'NOT_FOUND', '通行密钥不存在', 404);
  }
  await audit(c, 'security.passkey.rename', id, { name });
  return jsonOk(c, { id, name });
});

securityRoutes.delete('/passkeys/:id', async (c) => {
  const id = c.req.param('id');
  const res = await c.env.DB.prepare('DELETE FROM passkeys WHERE id = ?').bind(id).run();
  if (!res.meta.changes) {
    return jsonError(c, 'NOT_FOUND', '通行密钥不存在', 404);
  }
  await audit(c, 'security.passkey.delete', id);
  return jsonOk(c, { deleted: true, id });
});

export { fromBase64Url };
