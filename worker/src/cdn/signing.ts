/**
 * CDN URL Authentication Signers for Tencent Cloud EdgeOne & Alibaba Cloud ESA.
 *
 * Official documentation references:
 * - Tencent Cloud EdgeOne Token Authentication:
 *   - Overview: https://edgeone.ai/zh/document/46164 (Product 1552/71007)
 *   - Type A: https://cloud.tencent.com/document/product/1552/109329
 *   - Type B: https://cloud.tencent.com/document/product/1552/109330
 *   - Type C: https://cloud.tencent.com/document/product/1552/109331
 *   - Type D: https://cloud.tencent.com/document/product/1552/109332
 * - Alibaba Cloud ESA URL Authentication:
 *   - Edge Routine URL Auth (Types A/B/C):
 *     https://help.aliyun.com/zh/edge-security-acceleration/esa/user-guide/url-authentication-by-er
 *   - Note: ESA Type A matches classic Aliyun CDN Type A verbatim.
 *     ESA's official Edge Routine template uses decimal Unix seconds for Type B (classic CDN uses YYYYMMDDHHmm UTC+8)
 *     and hyphen-delimited `${key}-${path}-${hexTime}` for Type C (classic CDN omits hyphens).
 *     Type A is recommended as the default for ESA because it is unambiguous and preserves clean cache keys.
 */

import type { CdnAuthType, DownloadEndpointCdnConfig, DownloadEndpointType } from '@shared/types';
import { md5Hex } from './md5';

export function rfc3986Encode(str: string): string {
  return encodeURIComponent(str).replace(/[!'()*]/g, (ch) =>
    '%' + ch.charCodeAt(0).toString(16).toUpperCase()
  );
}

export function normalizeCachePathPrefix(prefix?: string): string {
  const raw = (prefix || '/c').trim();
  if (!raw || raw === '/') return '/c';
  const cleaned = ('/' + raw.replace(/^\/+/, '').replace(/\/+$/, '')).replace(/\/{2,}/g, '/');
  if (!cleaned.startsWith('/c')) {
    return '/c';
  }
  return cleaned;
}

export function buildFileContentVersion(file: { sha256?: string | null; updated_at?: number | null; created_at?: number | null }): string {
  if (file.sha256 && /^[a-f0-9]{16,64}$/i.test(file.sha256)) {
    return file.sha256.slice(0, 16).toLowerCase();
  }
  const ts = file.updated_at || file.created_at;
  if (ts && Number.isFinite(ts) && ts > 0) {
    return 'v' + Math.floor(ts).toString(36);
  }
  return 'v1';
}

/**
 * Builds a deterministic, ASCII-safe, content-addressed cacheable path:
 *   /c/<fileId>/<version>/<rfc3986-encoded-filename>
 * Satisfies EdgeOne's "URL 中不能包含中文" rule and yields stable cache keys.
 */
export function buildCacheablePath(opts: {
  prefix?: string;
  fileId: string;
  version: string;
  fileName: string;
}): string {
  const prefix = normalizeCachePathPrefix(opts.prefix);
  const safeFileId = rfc3986Encode(opts.fileId);
  const safeVersion = rfc3986Encode(opts.version || 'v1');
  const safeName = rfc3986Encode(opts.fileName || 'download');
  return `${prefix}/${safeFileId}/${safeVersion}/${safeName}`;
}

/** Formats a Unix timestamp (seconds) as UTC+8 YYYYMMDDHHmm (for EdgeOne Type B / classic Aliyun Type B). */
export function formatUtc8YyyyMmDdHhMm(unixSec: number): string {
  const d = new Date((unixSec + 8 * 3600) * 1000);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mi = String(d.getUTCMinutes()).padStart(2, '0');
  return `${yyyy}${mm}${dd}${hh}${mi}`;
}

export function generateRandomAlnum(len = 16): string {
  const alphabet = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < len; i++) {
    out += alphabet[bytes[i]! % alphabet.length];
  }
  return out;
}

export interface SignEdgeOneInput {
  baseUrl: string;
  path: string; // must start with '/'
  authType: CdnAuthType;
  key: string;
  timestampSec?: number;
  rand?: string;
  uid?: string;
  authParam?: string; // Type A/D param name (default 'sign')
  timeParam?: string; // Type D timestamp param name (default 't')
  timestampFormat?: 'dec' | 'hex'; // Type D only (default 'dec')
}

export function signEdgeOneUrl(input: SignEdgeOneInput): string {
  const origin = input.baseUrl.replace(/\/+$/, '');
  const path = input.path.startsWith('/') ? input.path : '/' + input.path;
  const tsSec = input.timestampSec ?? Math.floor(Date.now() / 1000);

  if (input.authType === 'none') {
    return `${origin}${path}`;
  }
  if (!input.key) {
    throw new Error('EdgeOne 鉴权密钥未配置');
  }

  switch (input.authType) {
    case 'A': {
      // MD5(Path-timestamp-rand-uid-Key)
      // https://Host/Path?{authParam}={timestamp}-{rand}-{uid}-{md5}
      const rand = input.rand || generateRandomAlnum(16);
      const uid = input.uid ?? '0';
      const param = input.authParam || 'sign';
      const hash = md5Hex(`${path}-${tsSec}-${rand}-${uid}-${input.key}`);
      return `${origin}${path}?${encodeURIComponent(param)}=${tsSec}-${rand}-${uid}-${hash}`;
    }
    case 'B': {
      // timestamp = YYYYMMDDHHmm (UTC+8)
      // MD5(Key + timestamp + Path)
      // https://Host/{timestamp}/{md5}{Path}
      const tsStr = formatUtc8YyyyMmDdHhMm(tsSec);
      const hash = md5Hex(`${input.key}${tsStr}${path}`);
      return `${origin}/${tsStr}/${hash}${path}`;
    }
    case 'C': {
      // timestamp = lowercase hex Unix seconds (no 0x)
      // MD5(Key + Path + hexTimestamp)
      // https://Host/{md5}/{hexTimestamp}{Path}
      const hexTs = tsSec.toString(16);
      const hash = md5Hex(`${input.key}${path}${hexTs}`);
      return `${origin}/${hash}/${hexTs}${path}`;
    }
    case 'D': {
      // MD5(Key + Path + timestamp)
      // https://Host{Path}?{authParam}={md5}&{timeParam}={timestamp}
      const tsStr = input.timestampFormat === 'hex' ? tsSec.toString(16) : String(tsSec);
      const signParam = input.authParam || 'sign';
      const timeParam = input.timeParam || 't';
      const hash = md5Hex(`${input.key}${path}${tsStr}`);
      return `${origin}${path}?${encodeURIComponent(signParam)}=${hash}&${encodeURIComponent(timeParam)}=${tsStr}`;
    }
    default:
      throw new Error(`不支持的 EdgeOne 鉴权类型：${String(input.authType)}`);
  }
}

export interface SignEsaInput {
  baseUrl: string;
  path: string; // must start with '/'
  authType: CdnAuthType;
  key: string;
  timestampSec?: number;
  rand?: string;
  uid?: string;
  authParam?: string; // Type A param name (default 'auth_key')
  timestampFormat?: 'unix' | 'yyyyMMddHHmm'; // Type B: ESA ER uses 'unix' (default), classic CDN uses 'yyyyMMddHHmm'
}

export function signEsaUrl(input: SignEsaInput): string {
  const origin = input.baseUrl.replace(/\/+$/, '');
  const path = input.path.startsWith('/') ? input.path : '/' + input.path;
  const tsSec = input.timestampSec ?? Math.floor(Date.now() / 1000);

  if (input.authType === 'none') {
    return `${origin}${path}`;
  }
  if (!input.key) {
    throw new Error('ESA 鉴权密钥未配置');
  }

  switch (input.authType) {
    case 'A': {
      // MD5(Path-timestamp-rand-uid-Key)
      // https://Host{Path}?auth_key={timestamp}-{rand}-{uid}-{md5}
      const rand = input.rand || generateRandomAlnum(16);
      const uid = input.uid ?? '0';
      const param = input.authParam || 'auth_key';
      const hash = md5Hex(`${path}-${tsSec}-${rand}-${uid}-${input.key}`);
      return `${origin}${path}?${encodeURIComponent(param)}=${tsSec}-${rand}-${uid}-${hash}`;
    }
    case 'B': {
      // MD5(Key + timestamp + Path)
      // https://Host/{timestamp}/{md5}{Path}
      const tsStr =
        input.timestampFormat === 'yyyyMMddHHmm'
          ? formatUtc8YyyyMmDdHhMm(tsSec)
          : String(tsSec);
      const hash = md5Hex(`${input.key}${tsStr}${path}`);
      return `${origin}/${tsStr}/${hash}${path}`;
    }
    case 'C': {
      // ESA Edge Routine Type C: MD5(Key + "-" + Path + "-" + hexTimestamp)
      // https://Host/{md5}/{hexTimestamp}{Path}
      const hexTs = tsSec.toString(16);
      const hash = md5Hex(`${input.key}-${path}-${hexTs}`);
      return `${origin}/${hash}/${hexTs}${path}`;
    }
    default:
      throw new Error(`不支持的 ESA 鉴权类型：${String(input.authType)}`);
  }
}

export function signCdnDownloadUrl(opts: {
  endpointType: DownloadEndpointType;
  baseUrl: string;
  path: string;
  cdnConfig?: DownloadEndpointCdnConfig;
  authKey?: string | null;
  timestampSec?: number;
  rand?: string;
}): string {
  const cfg = opts.cdnConfig ?? {};
  const authType: CdnAuthType = cfg.authType ?? 'A';
  const key = opts.authKey ?? '';

  if (opts.endpointType === 'edgeone') {
    return signEdgeOneUrl({
      baseUrl: opts.baseUrl,
      path: opts.path,
      authType,
      key,
      timestampSec: opts.timestampSec,
      rand: opts.rand,
      authParam: cfg.authParam || 'sign',
      timeParam: cfg.timeParam || 't',
      timestampFormat: cfg.timestampFormat === 'hex' ? 'hex' : 'dec',
    });
  }

  if (opts.endpointType === 'esa') {
    const esaType: CdnAuthType = authType === 'D' ? 'A' : authType;
    return signEsaUrl({
      baseUrl: opts.baseUrl,
      path: opts.path,
      authType: esaType,
      key,
      timestampSec: opts.timestampSec,
      rand: opts.rand,
      authParam: cfg.authParam || 'auth_key',
      timestampFormat: cfg.timestampFormat === 'yyyyMMddHHmm' ? 'yyyyMMddHHmm' : 'unix',
    });
  }

  // Generic cdn-custom: supports A, D, or none
  return signEdgeOneUrl({
    baseUrl: opts.baseUrl,
    path: opts.path,
    authType: authType === 'B' || authType === 'C' ? 'A' : authType,
    key,
    timestampSec: opts.timestampSec,
    rand: opts.rand,
    authParam: cfg.authParam || 'auth_key',
    timeParam: cfg.timeParam || 't',
    timestampFormat: cfg.timestampFormat === 'hex' ? 'hex' : 'dec',
  });
}

/**
 * Verifies an incoming CDN-authenticated URL exactly as EdgeOne / ESA edge nodes do.
 * Returns { ok: true, originPath } (with Type B/C prefixes stripped!) or { ok: false, reason }.
 * Used by unit tests and the E2E CDN reverse-proxy simulator.
 */
export function verifyCdnAuthUrl(opts: {
  endpointType: 'edgeone' | 'esa' | 'cdn-custom';
  url: string;
  authType: CdnAuthType;
  keys: string[]; // primary + optional backup key
  ttlSec: number;
  nowSec?: number;
  authParam?: string;
  timeParam?: string;
  timestampFormat?: 'dec' | 'hex' | 'unix' | 'yyyyMMddHHmm';
}): { ok: true; originPath: string } | { ok: false; reason: string } {
  const parsed = new URL(opts.url);
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);

  if (opts.authType === 'none') {
    return { ok: true, originPath: parsed.pathname };
  }

  const validKeys = opts.keys.filter(Boolean);
  if (validKeys.length === 0) {
    return { ok: false, reason: 'no_key' };
  }

  if (opts.authType === 'A') {
    const param = opts.authParam || (opts.endpointType === 'esa' ? 'auth_key' : 'sign');
    const raw = parsed.searchParams.get(param);
    if (!raw) return { ok: false, reason: 'missing_auth_param' };
    const parts = raw.split('-');
    if (parts.length !== 4) return { ok: false, reason: 'malformed_auth_param' };
    const [tsStr, rand, uid, sig] = parts as [string, string, string, string];
    const ts = Number(tsStr);
    if (!Number.isFinite(ts) || nowSec > ts + opts.ttlSec) {
      return { ok: false, reason: 'expired' };
    }
    const matched = validKeys.some(
      (k) => md5Hex(`${parsed.pathname}-${tsStr}-${rand}-${uid}-${k}`) === sig
    );
    return matched ? { ok: true, originPath: parsed.pathname } : { ok: false, reason: 'bad_signature' };
  }

  if (opts.authType === 'B') {
    const segs = parsed.pathname.split('/');
    if (segs.length < 4) return { ok: false, reason: 'malformed_path' };
    const tsStr = segs[1]!;
    const sig = segs[2]!;
    const originPath = '/' + segs.slice(3).join('/');

    let tsSec: number;
    if (opts.endpointType === 'esa' && opts.timestampFormat !== 'yyyyMMddHHmm') {
      tsSec = Number(tsStr);
    } else {
      // Parse YYYYMMDDHHmm in UTC+8
      if (!/^\d{12}$/.test(tsStr)) return { ok: false, reason: 'bad_timestamp' };
      const y = Number(tsStr.slice(0, 4));
      const m = Number(tsStr.slice(4, 6)) - 1;
      const d = Number(tsStr.slice(6, 8));
      const hh = Number(tsStr.slice(8, 10));
      const mi = Number(tsStr.slice(10, 12));
      tsSec = Math.floor(Date.UTC(y, m, d, hh, mi, 0) / 1000) - 8 * 3600;
    }
    if (!Number.isFinite(tsSec) || nowSec > tsSec + opts.ttlSec) {
      return { ok: false, reason: 'expired' };
    }
    const matched = validKeys.some((k) => md5Hex(`${k}${tsStr}${originPath}`) === sig);
    return matched ? { ok: true, originPath } : { ok: false, reason: 'bad_signature' };
  }

  if (opts.authType === 'C') {
    const segs = parsed.pathname.split('/');
    if (segs.length < 4) return { ok: false, reason: 'malformed_path' };
    const sig = segs[1]!;
    const hexTs = segs[2]!;
    const originPath = '/' + segs.slice(3).join('/');
    const tsSec = parseInt(hexTs, 16);
    if (!Number.isFinite(tsSec) || nowSec > tsSec + opts.ttlSec) {
      return { ok: false, reason: 'expired' };
    }
    const matched = validKeys.some((k) => {
      const str =
        opts.endpointType === 'esa'
          ? `${k}-${originPath}-${hexTs}`
          : `${k}${originPath}${hexTs}`;
      return md5Hex(str) === sig;
    });
    return matched ? { ok: true, originPath } : { ok: false, reason: 'bad_signature' };
  }

  if (opts.authType === 'D') {
    const signParam = opts.authParam || 'sign';
    const timeParam = opts.timeParam || 't';
    const sig = parsed.searchParams.get(signParam);
    const tsStr = parsed.searchParams.get(timeParam);
    if (!sig || !tsStr) return { ok: false, reason: 'missing_auth_param' };
    const tsSec = opts.timestampFormat === 'hex' ? parseInt(tsStr, 16) : Number(tsStr);
    if (!Number.isFinite(tsSec) || nowSec > tsSec + opts.ttlSec) {
      return { ok: false, reason: 'expired' };
    }
    const matched = validKeys.some((k) => md5Hex(`${k}${parsed.pathname}${tsStr}`) === sig);
    return matched ? { ok: true, originPath: parsed.pathname } : { ok: false, reason: 'bad_signature' };
  }

  return { ok: false, reason: 'unsupported_auth_type' };
}
