import type { SecretRefStatus } from '@shared/types';
import { fromBase64Url, toBase64Url } from '../crypto/hmac';
import type { Env } from '../env';

export type SecretRef =
  | { kind: 'env'; name: string }
  | { kind: 'enc'; id: string }
  | { kind: 'binding' };

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const STORAGE_SECRET_KDF_PREFIX = 'opendrive:storage-secret-v1:';

async function deriveStorageSecretKey(sessionSecret: string): Promise<CryptoKey> {
  if (!sessionSecret || !sessionSecret.trim()) {
    throw new Error('SESSION_SECRET 未配置，无法加解密存储驱动凭据');
  }
  const digest = await crypto.subtle.digest(
    'SHA-256',
    encoder.encode(`${STORAGE_SECRET_KDF_PREFIX}${sessionSecret}`)
  );
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export async function encryptStorageSecret(sessionSecret: string, plaintext: string): Promise<string> {
  const key = await deriveStorageSecretKey(sessionSecret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(plaintext));
  return `v1:${toBase64Url(iv)}:${toBase64Url(new Uint8Array(ct))}`;
}

export async function decryptStorageSecret(sessionSecret: string, payload: string): Promise<string> {
  const parts = payload.split(':');
  if (parts.length !== 3 || parts[0] !== 'v1') {
    throw new Error('存储凭据密文格式无效');
  }
  const key = await deriveStorageSecretKey(sessionSecret);
  const iv = fromBase64Url(parts[1]!);
  const ct = fromBase64Url(parts[2]!);
  try {
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: new Uint8Array(iv) },
      key,
      new Uint8Array(ct)
    );
    return decoder.decode(pt);
  } catch {
    throw new Error('存储凭据解密失败（可能是 SESSION_SECRET 已轮换，请在控制台重新录入该驱动凭据）');
  }
}

export function parseSecretRefs(json: string | null | undefined): Record<string, SecretRef> {
  if (!json) return {};
  try {
    const parsed = JSON.parse(json) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return {};
    // Handle legacy top-level marker like {"kind":"binding"} or {"kind":"env"}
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
  const ciphertext = await encryptStorageSecret(env.SESSION_SECRET, plaintext);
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

  // Load any encrypted rows for this instance in a single query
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
        result[field] = await decryptStorageSecret(env.SESSION_SECRET, ct);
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
