import { fromBase64, timingSafeEqual, toBase64 } from './pbkdf2';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function fromBase64Url(b64url: string): Uint8Array {
  const padded = b64url.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  return fromBase64(padded + '='.repeat(padLen));
}

export function randomToken(byteLength = 16): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  return toBase64Url(bytes);
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
}

export async function hmacSha256Base64Url(secret: string, message: string): Promise<string> {
  const key = await importHmacKey(secret);
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return toBase64Url(new Uint8Array(sig));
}

export async function verifyHmacBase64Url(
  secret: string,
  message: string,
  signature: string
): Promise<boolean> {
  if (!signature) return false;
  let provided: Uint8Array;
  try {
    provided = fromBase64Url(signature);
  } catch {
    return false;
  }
  const key = await importHmacKey(secret);
  const expectedBuf = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return timingSafeEqual(provided, new Uint8Array(expectedBuf));
}

export interface AdminSessionPayload {
  sub: 'admin';
  ver: number;
  exp: number; // unix seconds
}

export interface ShareSessionPayload {
  sub: 'share';
  token: string;
  exp: number; // unix seconds
}

export interface Pending2faPayload {
  sub: '2fa_pending';
  ver: number;
  exp: number; // unix seconds
}

export interface TotpSetupPayload {
  sub: 'totp_setup';
  secret: string;
  exp: number; // unix seconds
}

export type SignedCookiePayload =
  | AdminSessionPayload
  | ShareSessionPayload
  | Pending2faPayload
  | TotpSetupPayload;

export async function signPayload<T extends SignedCookiePayload>(
  secret: string,
  payload: T
): Promise<string> {
  const payloadB64 = toBase64Url(encoder.encode(JSON.stringify(payload)));
  const sig = await hmacSha256Base64Url(secret, payloadB64);
  return `${payloadB64}.${sig}`;
}

export async function verifyPayload<T extends SignedCookiePayload>(
  secret: string,
  token: string,
  nowSec = Math.floor(Date.now() / 1000)
): Promise<T | null> {
  const dot = token.indexOf('.');
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return null;
  const payloadB64 = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const valid = await verifyHmacBase64Url(secret, payloadB64, sig);
  if (!valid) return null;
  try {
    const parsed = JSON.parse(decoder.decode(fromBase64Url(payloadB64))) as T;
    if (typeof parsed.exp !== 'number' || parsed.exp <= nowSec) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export type DownloadDisposition = 'attach' | 'inline';

export function buildDownloadSignMessage(input: {
  fileId: string;
  exp: number;
  disp: DownloadDisposition;
  share?: string;
  ep?: string;
}): string {
  return `${input.fileId}:${input.exp}:${input.disp}:${input.share || ''}:${input.ep || ''}`;
}

export async function signDownloadParams(
  secret: string,
  input: {
    fileId: string;
    exp: number;
    disp: DownloadDisposition;
    share?: string;
    ep?: string;
  }
): Promise<string> {
  const msg = buildDownloadSignMessage(input);
  return hmacSha256Base64Url(secret, msg);
}

export async function verifyDownloadParams(
  secret: string,
  input: {
    fileId: string;
    exp: number;
    disp: DownloadDisposition;
    share?: string;
    ep?: string;
    sig: string;
  },
  nowSec = Math.floor(Date.now() / 1000)
): Promise<boolean> {
  if (!Number.isInteger(input.exp) || input.exp <= nowSec) {
    return false;
  }
  const msg = buildDownloadSignMessage(input);
  return verifyHmacBase64Url(secret, msg, input.sig);
}
