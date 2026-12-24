import { fromBase64Url, toBase64Url } from './hmac';
import { timingSafeEqual } from './pbkdf2';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i]!;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

export function base32Decode(input: string): Uint8Array {
  const clean = input.toUpperCase().replace(/[\s=-]+/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (let i = 0; i < clean.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]!);
    if (idx === -1) {
      throw new Error('Invalid Base32 character');
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

export function generateTotpSecret(byteLength = 20): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  return base32Encode(bytes);
}

export function buildTotpUri(params: {
  secret: string;
  account?: string;
  issuer?: string;
  digits?: number;
  period?: number;
}): string {
  const issuer = params.issuer || 'OpenDrive';
  const account = params.account || 'admin';
  const digits = params.digits ?? 6;
  const period = params.period ?? 30;
  const label = encodeURIComponent(`${issuer}:${account}`);
  const qs = new URLSearchParams({
    secret: params.secret,
    issuer,
    algorithm: 'SHA1',
    digits: String(digits),
    period: String(period),
  });
  return `otpauth://totp/${label}?${qs.toString()}`;
}

/**
 * RFC 4226 / RFC 6238 HOTP/TOTP generator supporting SHA-1 (default), SHA-256, SHA-512.
 */
export async function generateTotpCode(
  secretBytes: Uint8Array,
  options: {
    timestampMs?: number;
    periodSec?: number;
    digits?: number;
    algorithm?: 'SHA-1' | 'SHA-256' | 'SHA-512';
  } = {}
): Promise<string> {
  const timestampMs = options.timestampMs ?? Date.now();
  const periodSec = options.periodSec ?? 30;
  const digits = options.digits ?? 6;
  const algorithm = options.algorithm ?? 'SHA-1';

  const counter = Math.floor(timestampMs / 1000 / periodSec);
  const counterBuf = new ArrayBuffer(8);
  const view = new DataView(counterBuf);
  const high = Math.floor(counter / 0x100000000);
  const low = counter >>> 0;
  view.setUint32(0, high, false);
  view.setUint32(4, low, false);

  const key = await crypto.subtle.importKey(
    'raw',
    new Uint8Array(secretBytes),
    { name: 'HMAC', hash: algorithm },
    false,
    ['sign']
  );
  const hmac = new Uint8Array(await crypto.subtle.sign('HMAC', key, counterBuf));
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const binary =
    ((hmac[offset]! & 0x7f) << 24) |
    ((hmac[offset + 1]! & 0xff) << 16) |
    ((hmac[offset + 2]! & 0xff) << 8) |
    (hmac[offset + 3]! & 0xff);

  const mod = 10 ** digits;
  return String(binary % mod).padStart(digits, '0');
}

export async function verifyTotpCode(
  base32Secret: string,
  code: string,
  options: {
    timestampMs?: number;
    periodSec?: number;
    digits?: number;
    window?: number;
    algorithm?: 'SHA-1' | 'SHA-256' | 'SHA-512';
  } = {}
): Promise<boolean> {
  const cleanCode = code.replace(/[\s-]+/g, '');
  const digits = options.digits ?? 6;
  if (!/^\d+$/.test(cleanCode) || cleanCode.length !== digits) {
    return false;
  }

  let secretBytes: Uint8Array;
  try {
    secretBytes = base32Decode(base32Secret);
  } catch {
    return false;
  }

  const timestampMs = options.timestampMs ?? Date.now();
  const periodSec = options.periodSec ?? 30;
  const window = options.window ?? 1;
  const providedBytes = encoder.encode(cleanCode);

  for (let step = -window; step <= window; step++) {
    const candidate = await generateTotpCode(secretBytes, {
      timestampMs: timestampMs + step * periodSec * 1000,
      periodSec,
      digits,
      algorithm: options.algorithm,
    });
    if (timingSafeEqual(providedBytes, encoder.encode(candidate))) {
      return true;
    }
  }
  return false;
}

// --- AES-256-GCM encryption for TOTP secret at rest (key derived from SESSION_SECRET) ---

async function deriveAesKey(sessionSecret: string): Promise<CryptoKey> {
  const material = await crypto.subtle.digest(
    'SHA-256',
    encoder.encode(`opendrive:totp-secret-v1:${sessionSecret}`)
  );
  return crypto.subtle.importKey('raw', material, { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);
}

export async function encryptSecret(sessionSecret: string, plaintext: string): Promise<string> {
  const key = await deriveAesKey(sessionSecret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    encoder.encode(plaintext)
  );
  return `v1:${toBase64Url(iv)}:${toBase64Url(new Uint8Array(ct))}`;
}

export async function decryptSecret(sessionSecret: string, ciphertext: string): Promise<string> {
  const parts = ciphertext.split(':');
  if (parts.length !== 3 || parts[0] !== 'v1') {
    throw new Error('Invalid encrypted secret format');
  }
  const key = await deriveAesKey(sessionSecret);
  const iv = fromBase64Url(parts[1]!);
  const ct = fromBase64Url(parts[2]!);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(iv) }, key, new Uint8Array(ct));
  return decoder.decode(pt);
}

// --- Recovery Codes ---

const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generateRecoveryCodes(count = 10): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i++) {
    const bytes = crypto.getRandomValues(new Uint8Array(8));
    let raw = '';
    for (let j = 0; j < 8; j++) {
      raw += RECOVERY_ALPHABET[bytes[j]! % RECOVERY_ALPHABET.length];
    }
    codes.push(`${raw.slice(0, 4)}-${raw.slice(4)}`);
  }
  return codes;
}

export function normalizeRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export async function hashRecoveryCode(sessionSecret: string, code: string): Promise<string> {
  const normalized = normalizeRecoveryCode(code);
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(`opendrive:recovery-v1:${sessionSecret}`),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(normalized));
  return toBase64Url(new Uint8Array(sig));
}
