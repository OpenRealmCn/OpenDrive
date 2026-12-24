import type { WebDavConfig, WebDavUpdatePayload } from '@shared/types';
import { hashPassword, verifyPassword } from '../crypto/pbkdf2';
import { checkLoginLocked, clearLoginFailures, recordLoginFailure } from '../middleware/rateLimit';
import { getSetting, setSetting } from './quota';

export interface StoredWebDavConfig {
  enabled: boolean;
  readOnly: boolean;
  username: string;
  passwordHash: string | null;
  passwordUpdatedAt: number | null;
}

const WEBDAV_SETTING_KEY = 'webdav_config';

export const DEFAULT_WEBDAV_CONFIG: StoredWebDavConfig = {
  enabled: false,
  readOnly: false,
  username: 'opendrive',
  passwordHash: null,
  passwordUpdatedAt: null,
};

export async function getStoredWebDavConfig(db: D1Database): Promise<StoredWebDavConfig> {
  const raw = await getSetting<Partial<StoredWebDavConfig> | null>(db, WEBDAV_SETTING_KEY, null);
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_WEBDAV_CONFIG };
  }
  return {
    enabled: Boolean(raw.enabled),
    readOnly: Boolean(raw.readOnly),
    username:
      typeof raw.username === 'string' && raw.username.trim()
        ? raw.username.trim().slice(0, 64)
        : DEFAULT_WEBDAV_CONFIG.username,
    passwordHash: typeof raw.passwordHash === 'string' && raw.passwordHash ? raw.passwordHash : null,
    passwordUpdatedAt:
      typeof raw.passwordUpdatedAt === 'number' && Number.isFinite(raw.passwordUpdatedAt)
        ? raw.passwordUpdatedAt
        : null,
  };
}

export function toPublicWebDavConfig(stored: StoredWebDavConfig): WebDavConfig {
  return {
    enabled: stored.enabled,
    readOnly: stored.readOnly,
    username: stored.username,
    hasPassword: Boolean(stored.passwordHash),
    passwordUpdatedAt: stored.passwordUpdatedAt,
  };
}

export async function updateWebDavConfig(
  db: D1Database,
  payload: WebDavUpdatePayload
): Promise<WebDavConfig> {
  const current = await getStoredWebDavConfig(db);
  const next: StoredWebDavConfig = {
    ...current,
    enabled: payload.enabled !== undefined ? Boolean(payload.enabled) : current.enabled,
    readOnly: payload.readOnly !== undefined ? Boolean(payload.readOnly) : current.readOnly,
    username:
      typeof payload.username === 'string' && payload.username.trim()
        ? payload.username.trim().replace(/[\r\n:]/g, '').slice(0, 64)
        : current.username,
  };
  await setSetting(db, WEBDAV_SETTING_KEY, next);
  return toPublicWebDavConfig(next);
}

export function generateRandomAppPassword(length = 24): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let out = '';
  for (let i = 0; i < length; i++) {
    out += alphabet[bytes[i]! % alphabet.length]!;
  }
  return out;
}

export async function resetWebDavPassword(
  db: D1Database
): Promise<{ password: string; config: WebDavConfig }> {
  const current = await getStoredWebDavConfig(db);
  const password = generateRandomAppPassword(24);
  const passwordHash = await hashPassword(password);
  const next: StoredWebDavConfig = {
    ...current,
    passwordHash,
    passwordUpdatedAt: Date.now(),
  };
  await setSetting(db, WEBDAV_SETTING_KEY, next);
  return { password, config: toPublicWebDavConfig(next) };
}

export function parseBasicAuthHeader(
  header: string | undefined
): { username: string; password: string } | null {
  if (!header) return null;
  const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(header.trim());
  if (!match) return null;
  let decoded: string;
  try {
    const bin = atob(match[1]!);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    decoded = new TextDecoder('utf-8').decode(bytes);
  } catch {
    return null;
  }
  const sep = decoded.indexOf(':');
  if (sep < 0) return null;
  return {
    username: decoded.slice(0, sep),
    password: decoded.slice(sep + 1),
  };
}

export type WebDavAuthResult =
  | { ok: true; config: StoredWebDavConfig }
  | { ok: false; status: 401 | 403 | 429; message: string; retryAfterSec?: number };

export async function authenticateWebDav(
  db: D1Database,
  ip: string,
  authHeader: string | undefined
): Promise<WebDavAuthResult> {
  const config = await getStoredWebDavConfig(db);
  if (!config.enabled) {
    return { ok: false, status: 403, message: 'WebDAV is disabled' };
  }
  if (!config.passwordHash) {
    return { ok: false, status: 403, message: 'WebDAV password not configured' };
  }

  const lock = await checkLoginLocked(db, ip);
  if (lock.locked) {
    return {
      ok: false,
      status: 429,
      message: 'Too many failed authentication attempts',
      retryAfterSec: lock.retryAfterSec,
    };
  }

  const creds = parseBasicAuthHeader(authHeader);
  if (!creds) {
    return { ok: false, status: 401, message: 'Authentication required' };
  }

  const userMatches = creds.username === config.username;
  const passMatches = await verifyPassword(creds.password, config.passwordHash);
  if (!userMatches || !passMatches) {
    const rec = await recordLoginFailure(db, ip);
    if (rec.lockedUntil > Date.now()) {
      return {
        ok: false,
        status: 429,
        message: 'Too many failed authentication attempts',
        retryAfterSec: Math.ceil((rec.lockedUntil - Date.now()) / 1000),
      };
    }
    return { ok: false, status: 401, message: 'Invalid WebDAV credentials' };
  }

  await clearLoginFailures(db, ip);
  return { ok: true, config };
}
