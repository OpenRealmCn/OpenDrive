/**
 * Alibaba Cloud ESA (2024-09-10) OpenAPI Client with ACS3-HMAC-SHA256 signing.
 *
 * Official docs:
 * - ACS3-HMAC-SHA256 V3 signature:
 *   https://www.alibabacloud.com/help/zh/sdk/product-overview/v3-request-structure-and-signature
 * - PreloadCaches (2024-09-10):
 *   https://www.alibabacloud.com/help/en/edge-security-acceleration/esa/api-esa-2024-09-10-preloadcaches
 * - PurgeCaches (2024-09-10):
 *   https://www.alibabacloud.com/help/en/edge-security-acceleration/esa/api-esa-2024-09-10-purgecaches
 *
 * Verified against official OpenAPI metadata (api.aliyun.com/meta/v1/products/ESA/versions/2024-09-10):
 * - Both PreloadCaches and PurgeCaches are RPC-style POST "/" with query parameters (JSON-encoded array/object).
 */

import { rfc3986Encode } from './signing';

const encoder = new TextEncoder();

export const ESA_API_VERSION = '2024-09-10';
export const ESA_DEFAULT_HOST = 'esa.cn-hangzhou.aliyuncs.com';

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

async function sha256Hex(data: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', encoder.encode(data));
  return bytesToHex(new Uint8Array(hash));
}

async function hmacSha256Hex(secret: string, data: string): Promise<string> {
  const keyBytes = encoder.encode(secret);
  const copy = new Uint8Array(new ArrayBuffer(keyBytes.byteLength));
  copy.set(keyBytes);
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    copy,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(data));
  return bytesToHex(new Uint8Array(sig));
}

export function formatIso8601Utc(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export interface Acs3SignInput {
  accessKeyId: string;
  accessKeySecret: string;
  host?: string;
  action: string;
  version?: string;
  method?: 'POST' | 'GET';
  pathname?: string;
  query?: Record<string, string>;
  body?: string;
  contentType?: string;
  dateIso?: string;
  nonce?: string;
}

export interface Acs3SignedRequest {
  url: string;
  host: string;
  headers: Record<string, string>;
  canonicalRequest: string;
  stringToSign: string;
  signature: string;
  authorization: string;
}

export async function signAcs3Request(input: Acs3SignInput): Promise<Acs3SignedRequest> {
  const host = (input.host || ESA_DEFAULT_HOST).replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const method = (input.method || 'POST').toUpperCase();
  const pathname = input.pathname || '/';
  const version = input.version || ESA_API_VERSION;
  const dateIso = input.dateIso || formatIso8601Utc(new Date());
  const nonce = input.nonce || crypto.randomUUID();
  const body = input.body ?? '';

  // CanonicalURI: RFC 3986 encode each path segment
  const canonicalUri =
    pathname === '/'
      ? '/'
      : pathname
          .split('/')
          .map((seg) => rfc3986Encode(seg))
          .join('/');

  // CanonicalQueryString: sorted ascending by key
  const queryEntries = Object.entries(input.query ?? {}).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  );
  const canonicalQueryString = queryEntries
    .map(([k, v]) => `${rfc3986Encode(k)}=${rfc3986Encode(v)}`)
    .join('&');

  const hashedPayload = await sha256Hex(body);

  const headerMap: Record<string, string> = {
    host,
    'x-acs-action': input.action,
    'x-acs-content-sha256': hashedPayload,
    'x-acs-date': dateIso,
    'x-acs-signature-nonce': nonce,
    'x-acs-version': version,
  };
  if (input.contentType) {
    headerMap['content-type'] = input.contentType;
  }

  const sortedHeaderKeys = Object.keys(headerMap).sort();
  const canonicalHeaders = sortedHeaderKeys
    .map((k) => `${k}:${headerMap[k]!.trim()}\n`)
    .join('');
  const signedHeaders = sortedHeaderKeys.join(';');

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    hashedPayload,
  ].join('\n');

  const hashedCanonicalRequest = await sha256Hex(canonicalRequest);
  const stringToSign = `ACS3-HMAC-SHA256\n${hashedCanonicalRequest}`;
  const signature = await hmacSha256Hex(input.accessKeySecret, stringToSign);
  const authorization = `ACS3-HMAC-SHA256 Credential=${input.accessKeyId},SignedHeaders=${signedHeaders},Signature=${signature}`;

  const headers: Record<string, string> = {
    Host: host,
    'x-acs-action': input.action,
    'x-acs-version': version,
    'x-acs-date': dateIso,
    'x-acs-signature-nonce': nonce,
    'x-acs-content-sha256': hashedPayload,
    Authorization: authorization,
  };
  if (input.contentType) {
    headers['content-type'] = input.contentType;
  }

  const qsPart = canonicalQueryString ? `?${canonicalQueryString}` : '';
  return {
    url: `https://${host}${canonicalUri}${qsPart}`,
    host,
    headers,
    canonicalRequest,
    stringToSign,
    signature,
    authorization,
  };
}

export interface EsaTaskResult {
  ok: boolean;
  taskId?: string;
  requestId?: string;
  errorCode?: string;
  errorMessage?: string;
  httpStatus: number;
}

async function callEsaApi(opts: {
  accessKeyId: string;
  accessKeySecret: string;
  host?: string;
  baseUrlOverride?: string;
  action: 'PreloadCaches' | 'PurgeCaches';
  query: Record<string, string>;
  fetchFn?: typeof fetch;
}): Promise<EsaTaskResult> {
  const signed = await signAcs3Request({
    accessKeyId: opts.accessKeyId,
    accessKeySecret: opts.accessKeySecret,
    host: opts.host,
    action: opts.action,
    method: 'POST',
    pathname: '/',
    query: opts.query,
    body: '',
  });

  let targetUrl = signed.url;
  if (opts.baseUrlOverride) {
    const parsed = new URL(signed.url);
    targetUrl = opts.baseUrlOverride.replace(/\/+$/, '') + parsed.pathname + parsed.search;
  }

  const doFetch = opts.fetchFn ?? fetch;
  const resp = await doFetch(targetUrl, {
    method: 'POST',
    headers: signed.headers,
  });

  const data = (await resp.json().catch(() => null)) as {
    TaskId?: string | number;
    RequestId?: string;
    Code?: string;
    Message?: string;
  } | null;

  if (!resp.ok || data?.Code) {
    return {
      ok: false,
      requestId: data?.RequestId,
      errorCode: data?.Code || `HTTP_${resp.status}`,
      errorMessage: data?.Message || `ESA API 返回 HTTP ${resp.status}`,
      httpStatus: resp.status,
    };
  }

  return {
    ok: true,
    taskId: data?.TaskId !== undefined ? String(data.TaskId) : undefined,
    requestId: data?.RequestId,
    httpStatus: resp.status,
  };
}

export async function esaPreloadCaches(opts: {
  accessKeyId: string;
  accessKeySecret: string;
  siteId: string | number;
  urls: string[];
  host?: string;
  baseUrlOverride?: string;
  fetchFn?: typeof fetch;
}): Promise<EsaTaskResult> {
  return callEsaApi({
    accessKeyId: opts.accessKeyId,
    accessKeySecret: opts.accessKeySecret,
    host: opts.host,
    baseUrlOverride: opts.baseUrlOverride,
    action: 'PreloadCaches',
    query: {
      SiteId: String(opts.siteId),
      Content: JSON.stringify(opts.urls),
    },
    fetchFn: opts.fetchFn,
  });
}

export async function esaPurgeCaches(opts: {
  accessKeyId: string;
  accessKeySecret: string;
  siteId: string | number;
  urls: string[];
  type?: 'file' | 'ignoreParams';
  host?: string;
  baseUrlOverride?: string;
  fetchFn?: typeof fetch;
}): Promise<EsaTaskResult> {
  const purgeType = opts.type ?? 'file';
  const contentObj =
    purgeType === 'ignoreParams'
      ? { IgnoreParams: opts.urls }
      : { Files: opts.urls };
  return callEsaApi({
    accessKeyId: opts.accessKeyId,
    accessKeySecret: opts.accessKeySecret,
    host: opts.host,
    baseUrlOverride: opts.baseUrlOverride,
    action: 'PurgeCaches',
    query: {
      SiteId: String(opts.siteId),
      Type: purgeType,
      Content: JSON.stringify(contentObj),
    },
    fetchFn: opts.fetchFn,
  });
}
