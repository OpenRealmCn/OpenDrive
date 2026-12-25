import type {
  DownloadEndpointSecretField,
  DownloadEndpointSecretStatus,
  SecretRefStatus,
} from '@shared/types';
import type { Env } from '../env';
import { decryptStorageSecret, encryptStorageSecret } from '../drivers/secrets';

export const ENDPOINT_SECRET_FIELDS: readonly DownloadEndpointSecretField[] = [
  'authKey',
  'authKeyBackup',
  'originAuthSecret',
  'apiAccessKeyId',
  'apiAccessKeySecret',
] as const;

export function endpointSecretInstanceId(endpointId: string): string {
  return `endpoint:${endpointId}`;
}

export interface EndpointSecretInput {
  authKey?: string | null;
  authKeyBackup?: string | null;
  originAuthSecret?: string | null;
  apiAccessKeyId?: string | null;
  apiAccessKeySecret?: string | null;
}

export interface ResolvedEndpointSecrets {
  authKey?: string;
  authKeyBackup?: string;
  originAuthSecret?: string;
  apiAccessKeyId?: string;
  apiAccessKeySecret?: string;
}

export async function saveEndpointSecrets(
  env: Env,
  endpointId: string,
  secrets: EndpointSecretInput
): Promise<void> {
  const instanceId = endpointSecretInstanceId(endpointId);
  const now = Date.now();
  for (const field of ENDPOINT_SECRET_FIELDS) {
    const val = secrets[field];
    if (val === undefined) continue; // omitted => leave unchanged
    if (val === null || val === '') {
      // Explicit clear
      await env.DB.prepare(
        'DELETE FROM storage_secrets WHERE instance_id = ? AND field = ?'
      )
        .bind(instanceId, field)
        .run();
      continue;
    }
    const trimmed = val.trim();
    if (!trimmed) {
      await env.DB.prepare(
        'DELETE FROM storage_secrets WHERE instance_id = ? AND field = ?'
      )
        .bind(instanceId, field)
        .run();
      continue;
    }
    const ciphertext = await encryptStorageSecret(env, trimmed, { instanceId, field });
    const id = `${instanceId}:${field}`;
    await env.DB.prepare(
      `INSERT INTO storage_secrets (id, instance_id, field, ciphertext, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(instance_id, field) DO UPDATE SET ciphertext = excluded.ciphertext, updated_at = excluded.updated_at`
    )
      .bind(id, instanceId, field, ciphertext, now)
      .run();
  }
}

export async function deleteAllEndpointSecrets(env: Env, endpointId: string): Promise<void> {
  const instanceId = endpointSecretInstanceId(endpointId);
  await env.DB.prepare('DELETE FROM storage_secrets WHERE instance_id = ?')
    .bind(instanceId)
    .run();
}

export async function loadEndpointSecrets(
  env: Env,
  endpointId: string
): Promise<ResolvedEndpointSecrets> {
  const instanceId = endpointSecretInstanceId(endpointId);
  const rows = await env.DB.prepare(
    'SELECT field, ciphertext FROM storage_secrets WHERE instance_id = ?'
  )
    .bind(instanceId)
    .all<{ field: string; ciphertext: string }>();

  const out: ResolvedEndpointSecrets = {};
  for (const row of rows.results ?? []) {
    if (!ENDPOINT_SECRET_FIELDS.includes(row.field as DownloadEndpointSecretField)) continue;
    try {
      const plain = await decryptStorageSecret(env, row.ciphertext, {
        instanceId,
        field: row.field,
      });
      out[row.field as DownloadEndpointSecretField] = plain;
    } catch {
      // Skip unreadable secret (e.g. rotated key) so other fields remain accessible
    }
  }
  return out;
}

export async function getEndpointSecretStatuses(
  env: Env,
  endpointIds: string[]
): Promise<Map<string, DownloadEndpointSecretStatus>> {
  const map = new Map<string, DownloadEndpointSecretStatus>();
  for (const id of endpointIds) {
    const empty: DownloadEndpointSecretStatus = {};
    for (const f of ENDPOINT_SECRET_FIELDS) {
      empty[f] = { configured: false, source: 'missing' };
    }
    map.set(id, empty);
  }
  if (endpointIds.length === 0) return map;

  const instanceIds = endpointIds.map(endpointSecretInstanceId);
  const placeholders = instanceIds.map(() => '?').join(',');
  const rows = await env.DB.prepare(
    `SELECT instance_id, field, updated_at FROM storage_secrets WHERE instance_id IN (${placeholders})`
  )
    .bind(...instanceIds)
    .all<{ instance_id: string; field: string; updated_at: number }>();

  for (const row of rows.results ?? []) {
    const epId = row.instance_id.startsWith('endpoint:')
      ? row.instance_id.slice('endpoint:'.length)
      : row.instance_id;
    const statusObj = map.get(epId);
    if (!statusObj) continue;
    if (ENDPOINT_SECRET_FIELDS.includes(row.field as DownloadEndpointSecretField)) {
      const st: SecretRefStatus = {
        configured: true,
        source: 'enc',
      };
      statusObj[row.field as DownloadEndpointSecretField] = st;
    }
  }
  return map;
}
