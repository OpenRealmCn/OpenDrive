import type { SecretRefStatus } from '@shared/types';
import { fromBase64Url, toBase64Url } from '../crypto/hmac';
import type { Env } from '../env';

export type SecretRef =
  | { kind: 'env'; name: string }
  | { kind: 'enc'; id: string }
  | { kind: 'binding' };

export interface SecretAadContext {
  instanceId: string;
  field: string;
}

export interface SecretKeySource {
  STORAGE_ENC_KEY?: string;
  STORAGE_ENC_KEY_PREV?: string;
  SESSION_SECRET: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const LEGACY_V1_KDF_PREFIX = 'opendrive:storage-secret-v1:';
function toStrictBytes(str: string): Uint8Array<ArrayBuffer> { const raw = encoder.encode(str); const out = new Uint8Array(new ArrayBuffer(raw.byteLength)); out.set(raw); return out; }
const HKDF_SALT_V2 = toStrictBytes('opendrive:storage-secret-hkdf:v2');
const HKDF_INFO_ENC_KEY = toStrictBytes('opendrive:storage-secret:v2:enc-key');
const HKDF_INFO_SESSION_FALLBACK = toStrictBytes('opendrive:storage-secret:v2:session-v1');

function buildAadBytes(ctx?: SecretAadContext): Uint8Array<ArrayBuffer> {
  const label = ctx ? `${ctx.instanceId}:${ctx.field}` : 'global:default';
  const raw = encoder.encode(`opendrive:aad:v2:${label}`);
  const copy = new Uint8Array(new ArrayBuffer(raw.byteLength));
  copy.set(raw);
  return copy;
}

async function deriveLegacyV1Key(sessionSecret: string): Promise<CryptoKey> {
  if (!sessionSecret || !sessionSecret.trim()) {
    throw new Error('SESSION_SECRET 未配置，无法加解密存储驱动凭据');
  }
  const digest = await crypto.subtle.digest(
    'SHA-256',
    encoder.encode(`${LEGACY_V1_KDF_PREFIX}${sessionSecret}`)
  );
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function deriveHkdfAesKey(secretMaterial: string, info: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  if (!secretMaterial || !secretMaterial.trim()) {
    throw new Error('加密主密钥未配置，无法加解密存储驱动凭据');
  }
  const ikm = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secretMaterial),
    { name: 'HKDF' },
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: HKDF_SALT_V2,
      info,
    },
    ikm,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

function normalizeKeySource(source: string | SecretKeySource): SecretKeySource {
  if (typeof source === 'string') {
    return { SESSION_SECRET: source };
  }
  return source;
}

/**
 * Encrypts a storage secret using AES-256-GCM with HKDF-derived key and AAD bound to (instanceId, field).
 * Version prefixes:
 * - v2e:<iv>:<ct>  -> HKDF from STORAGE_ENC_KEY (preferred)
 * - v2s:<iv>:<ct>  -> HKDF from SESSION_SECRET with domain-separation label (fallback when STORAGE_ENC_KEY unset)
 */
export async function encryptStorageSecret(
  source: string | SecretKeySource,
  plaintext: string,
  aadContext?: SecretAadContext
): Promise<string> {
  const keys = normalizeKeySource(source);
  const useDedicated = Boolean(keys.STORAGE_ENC_KEY && keys.STORAGE_ENC_KEY.trim());
  const version = useDedicated ? 'v2e' : 'v2s';
  const key = useDedicated
    ? await deriveHkdfAesKey(keys.STORAGE_ENC_KEY!.trim(), HKDF_INFO_ENC_KEY)
    : await deriveHkdfAesKey(keys.SESSION_SECRET, HKDF_INFO_SESSION_FALLBACK);

  const iv = crypto.getRandomValues(new Uint8Array(12));
  const additionalData = buildAadBytes(aadContext);
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData },
    key,
    encoder.encode(plaintext)
  );
  return `${version}:${toBase64Url(iv)}:${toBase64Url(new Uint8Array(ct))}`;
}

/**
 * Decrypts a storage secret supporting:
 * - v2e (HKDF from STORAGE_ENC_KEY, with automatic fallback to STORAGE_ENC_KEY_PREV during rotation) + AAD
 * - v2s (HKDF from SESSION_SECRET) + AAD
 * - v1  (legacy SHA-256 KDF from SESSION_SECRET, no AAD)
 */
export async function decryptStorageSecret(
  source: string | SecretKeySource,
  payload: string,
  aadContext?: SecretAadContext
): Promise<string> {
  const keys = normalizeKeySource(source);
  const parts = payload.split(':');
  if (parts.length !== 3) {
    throw new Error('存储凭据密文格式无效');
  }
  const [version, ivB64, ctB64] = parts as [string, string, string];
  const iv = new Uint8Array(fromBase64Url(ivB64));
  const ct = new Uint8Array(fromBase64Url(ctB64));

  if (version === 'v1') {
    const key = await deriveLegacyV1Key(keys.SESSION_SECRET);
    try {
      const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
      return decoder.decode(pt);
    } catch {
      throw new Error('存储凭据解密失败（可能是 SESSION_SECRET 已轮换，请在控制台重新录入该驱动凭据）');
    }
  }

  const additionalData = buildAadBytes(aadContext);

  if (version === 'v2s') {
    const key = await deriveHkdfAesKey(keys.SESSION_SECRET, HKDF_INFO_SESSION_FALLBACK);
    try {
      const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData }, key, ct);
      return decoder.decode(pt);
    } catch {
      throw new Error('存储凭据解密失败（AAD 校验未通过或 SESSION_SECRET 已变更）');
    }
  }

  if (version === 'v2e') {
    const candidates = [keys.STORAGE_ENC_KEY, keys.STORAGE_ENC_KEY_PREV]
      .filter((k): k is string => Boolean(k && k.trim()))
      .map((k) => k.trim());
    if (candidates.length === 0) {
      throw new Error('缺少 STORAGE_ENC_KEY，无法解密该存储凭据');
    }
    for (const candidate of candidates) {
      try {
        const key = await deriveHkdfAesKey(candidate, HKDF_INFO_ENC_KEY);
        const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData }, key, ct);
        return decoder.decode(pt);
      } catch {
        // Try next candidate (e.g. STORAGE_ENC_KEY_PREV during rotation)
      }
    }
    throw new Error('存储凭据解密失败（AAD 校验未通过或 STORAGE_ENC_KEY 已轮换）');
  }

  throw new Error(`不支持的存储凭据密文版本：${version}`);
}

export function getActiveSecretVersion(source: string | SecretKeySource): 'v2e' | 'v2s' {
  const keys = normalizeKeySource(source);
  return keys.STORAGE_ENC_KEY && keys.STORAGE_ENC_KEY.trim() ? 'v2e' : 'v2s';
}

/**
 * Re-encrypts any legacy (v1) or older-key storage_secrets rows to the active key version with AAD.
 */
export async function migrateStorageSecrets(env: Env): Promise<{ migrated: number; total: number }> {
  const rows = await env.DB.prepare(
    'SELECT id, instance_id, field, ciphertext FROM storage_secrets'
  ).all<{ id: string; instance_id: string; field: string; ciphertext: string }>();
  const list = rows.results ?? [];
  const activeVersion = getActiveSecretVersion(env);
  let migrated = 0;

  for (const row of list) {
    const prefix = row.ciphertext.split(':')[0];
    const needsRotation =
      prefix !== activeVersion ||
      (prefix === 'v2e' && Boolean(env.STORAGE_ENC_KEY_PREV && env.STORAGE_ENC_KEY_PREV.trim()));
    if (!needsRotation) continue;

    const aad: SecretAadContext = { instanceId: row.instance_id, field: row.field };
    const plaintext = await decryptStorageSecret(env, row.ciphertext, aad);
    const reEncrypted = await encryptStorageSecret(env, plaintext, aad);
    await env.DB.prepare(
      'UPDATE storage_secrets SET ciphertext = ?, updated_at = ? WHERE id = ?'
    )
      .bind(reEncrypted, Date.now(), row.id)
      .run();
    migrated++;
  }
  return { migrated, total: list.length };
}

export function parseSecretRefs(json: string | null | undefined): Record<string, SecretRef> {
  if (!json) return {};
  try {
    const parsed = JSON.parse(json) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return {};
    if (typeof parsed.kind === 'string') return {};
    const out: Record<string, SecretRef> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (v && typeof v === 'object') {
        const ref = v as Record<string, unknown>;
        if (ref.kind === 'env' && typeof ref.name === 'string' && ref.name.trim()) {
          out[k] = { kind: 'env', name: ref.name.trim() };
        } else if (ref.kind === 'enc' && typeof ref.id === 'string' && ref.id.trim()) {
          out[k] = { kind: 'enc', id: ref.id.trim() };
        } else if (ref.kind === 'binding') {
          out[k] = { kind: 'binding' };
        }
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function readEnvSecret(env: Env, envName: string): string | undefined {
  if (!/^[A-Z0-9_]{1,64}$/.test(envName)) return undefined;
  const val = env[envName];
  if (typeof val === 'string' && val.trim().length > 0) {
    return val.trim();
  }
  return undefined;
}

export async function saveEncryptedSecret(
  env: Env,
  instanceId: string,
  field: string,
  plaintext: string
): Promise<string> {
  const ciphertext = await encryptStorageSecret(env, plaintext, { instanceId, field });
  const now = Date.now();
  const existing = await env.DB.prepare(
    'SELECT id FROM storage_secrets WHERE instance_id = ? AND field = ?'
  )
    .bind(instanceId, field)
    .first<{ id: string }>();

  const id = existing?.id || crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO storage_secrets (id, instance_id, field, ciphertext, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(instance_id, field) DO UPDATE SET ciphertext = excluded.ciphertext, updated_at = excluded.updated_at`
  )
    .bind(id, instanceId, field, ciphertext, now)
    .run();
  return id;
}

export async function deleteInstanceSecrets(db: D1Database, instanceId: string): Promise<void> {
  await db.prepare('DELETE FROM storage_secrets WHERE instance_id = ?').bind(instanceId).run();
}

export async function resolveInstanceSecrets(
  env: Env,
  instanceId: string,
  secretRefsJson: string,
  defaultEnvMap?: Record<string, string>
): Promise<Record<string, string>> {
  const refs = parseSecretRefs(secretRefsJson);
  const result: Record<string, string> = {};

  const needEnc = Object.values(refs).some((r) => r.kind === 'enc');
  const encMap = new Map<string, string>();
  if (needEnc) {
    const rows = await env.DB.prepare(
      'SELECT id, field, ciphertext FROM storage_secrets WHERE instance_id = ?'
    )
      .bind(instanceId)
      .all<{ id: string; field: string; ciphertext: string }>();
    for (const row of rows.results ?? []) {
      encMap.set(row.id, row.ciphertext);
      encMap.set(`field:${row.field}`, row.ciphertext);
    }
  }

  for (const [field, ref] of Object.entries(refs)) {
    if (ref.kind === 'env') {
      const val = readEnvSecret(env, ref.name);
      if (val) result[field] = val;
    } else if (ref.kind === 'enc') {
      const ct = encMap.get(ref.id) ?? encMap.get(`field:${field}`);
      if (ct) {
        result[field] = await decryptStorageSecret(env, ct, { instanceId, field });
      }
    }
  }

  if (defaultEnvMap) {
    for (const [field, envName] of Object.entries(defaultEnvMap)) {
      if (!result[field] && !refs[field]) {
        const val = readEnvSecret(env, envName);
        if (val) result[field] = val;
      }
    }
  }

  return result;
}

export async function describeSecretStatus(
  env: Env,
  instanceId: string,
  secretRefsJson: string,
  secretSpecs: Array<{ field: string; defaultEnvName: string }>
): Promise<Record<string, SecretRefStatus>> {
  const refs = parseSecretRefs(secretRefsJson);
  const out: Record<string, SecretRefStatus> = {};

  let encIds = new Set<string>();
  const hasEnc = Object.values(refs).some((r) => r.kind === 'enc');
  if (hasEnc) {
    const rows = await env.DB.prepare(
      'SELECT id, field FROM storage_secrets WHERE instance_id = ?'
    )
      .bind(instanceId)
      .all<{ id: string; field: string }>();
    encIds = new Set((rows.results ?? []).flatMap((r) => [r.id, `field:${r.field}`]));
  }

  for (const spec of secretSpecs) {
    const ref = refs[spec.field];
    if (!ref) {
      const envVal = readEnvSecret(env, spec.defaultEnvName);
      out[spec.field] = envVal
        ? { configured: true, source: 'env', envName: spec.defaultEnvName }
        : { configured: false, source: 'missing', envName: spec.defaultEnvName };
    } else if (ref.kind === 'env') {
      out[spec.field] = {
        configured: Boolean(readEnvSecret(env, ref.name)),
        source: 'env',
        envName: ref.name,
      };
    } else if (ref.kind === 'enc') {
      out[spec.field] = {
        configured: encIds.has(ref.id) || encIds.has(`field:${spec.field}`),
        source: 'enc',
      };
    } else if (ref.kind === 'binding') {
      out[spec.field] = { configured: true, source: 'binding' };
    }
  }
  return out;
}
