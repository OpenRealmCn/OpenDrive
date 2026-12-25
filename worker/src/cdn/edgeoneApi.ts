/**
 * Tencent Cloud EdgeOne (TEO, 2022-09-01) OpenAPI Client with TC3-HMAC-SHA256 signing.
 *
 * Official docs:
 * - TC3-HMAC-SHA256 signature v3: https://cloud.tencent.com/document/api/1552/80731
 * - CreatePrefetchTask: https://cloud.tencent.com/document/product/1552/80704
 * - CreatePurgeTask: https://cloud.tencent.com/document/product/1552/80703
 */

const encoder = new TextEncoder();

export const EDGEONE_API_SERVICE = 'teo';
export const EDGEONE_API_VERSION = '2022-09-01';
export const EDGEONE_DEFAULT_HOST = 'teo.tencentcloudapi.com';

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

async function hmacSha256Raw(key: Uint8Array | string, data: string): Promise<Uint8Array> {
  const keyBytes = typeof key === 'string' ? encoder.encode(key) : key;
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
  return new Uint8Array(sig);
}

function formatUtcDate(timestampSec: number): string {
  const d = new Date(timestampSec * 1000);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export interface Tc3SignInput {
  secretId: string;
  secretKey: string;
  host?: string;
  service?: string;
  action: string;
  version?: string;
  payload: string;
  timestampSec?: number;
  region?: string;
}

export interface Tc3SignedRequest {
  url: string;
  host: string;
  headers: Record<string, string>;
  canonicalRequest: string;
  stringToSign: string;
  signature: string;
  authorization: string;
}

export async function signTc3Request(input: Tc3SignInput): Promise<Tc3SignedRequest> {
  const host = (input.host || EDGEONE_DEFAULT_HOST).replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const service = input.service || EDGEONE_API_SERVICE;
  const version = input.version || EDGEONE_API_VERSION;
  const timestampSec = input.timestampSec ?? Math.floor(Date.now() / 1000);
  const date = formatUtcDate(timestampSec);
  const contentType = 'application/json; charset=utf-8';
  const actionLower = input.action.toLowerCase();

  const hashedPayload = await sha256Hex(input.payload);
  const canonicalHeaders =
    `content-type:${contentType}\n` +
    `host:${host}\n` +
    `x-tc-action:${actionLower}\n`;
  const signedHeaders = 'content-type;host;x-tc-action';

  const canonicalRequest = [
    'POST',
    '/',
    '',
    canonicalHeaders,
    signedHeaders,
    hashedPayload,
  ].join('\n');

  const credentialScope = `${date}/${service}/tc3_request`;
  const hashedCanonicalRequest = await sha256Hex(canonicalRequest);
  const stringToSign = [
    'TC3-HMAC-SHA256',
    String(timestampSec),
    credentialScope,
    hashedCanonicalRequest,
  ].join('\n');

  const secretDate = await hmacSha256Raw(`TC3${input.secretKey}`, date);
  const secretService = await hmacSha256Raw(secretDate, service);
  const secretSigning = await hmacSha256Raw(secretService, 'tc3_request');
  const signature = bytesToHex(await hmacSha256Raw(secretSigning, stringToSign));

  const authorization =
    `TC3-HMAC-SHA256 Credential=${input.secretId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const headers: Record<string, string> = {
    Host: host,
    'Content-Type': contentType,
    Authorization: authorization,
    'X-TC-Action': input.action,
    'X-TC-Version': version,
    'X-TC-Timestamp': String(timestampSec),
  };
  if (input.region) {
    headers['X-TC-Region'] = input.region;
  }

  return {
    url: `https://${host}/`,
    host,
    headers,
    canonicalRequest,
    stringToSign,
    signature,
    authorization,
  };
}

export interface EdgeOneTaskResult {
  ok: boolean;
  jobId?: string;
  requestId?: string;
  failedList?: unknown[];
  errorCode?: string;
  errorMessage?: string;
  httpStatus: number;
}

async function callEdgeOneApi(opts: {
  secretId: string;
  secretKey: string;
  host?: string;
  baseUrlOverride?: string;
  action: 'CreatePrefetchTask' | 'CreatePurgeTask';
  body: Record<string, unknown>;
  fetchFn?: typeof fetch;
}): Promise<EdgeOneTaskResult> {
  const payload = JSON.stringify(opts.body);
  const signed = await signTc3Request({
    secretId: opts.secretId,
    secretKey: opts.secretKey,
    host: opts.host,
    action: opts.action,
    payload,
  });

  const targetUrl = opts.baseUrlOverride
    ? opts.baseUrlOverride.replace(/\/+$/, '') + '/'
    : signed.url;

  const doFetch = opts.fetchFn ?? fetch;
  const resp = await doFetch(targetUrl, {
    method: 'POST',
    headers: signed.headers,
    body: payload,
  });

  const data = (await resp.json().catch(() => null)) as {
    Response?: {
      JobId?: string;
      RequestId?: string;
      FailedList?: unknown[];
      Error?: { Code?: string; Message?: string };
    };
  } | null;

  const r = data?.Response;
  if (!resp.ok || r?.Error) {
    return {
      ok: false,
      requestId: r?.RequestId,
      errorCode: r?.Error?.Code || `HTTP_${resp.status}`,
      errorMessage: r?.Error?.Message || `EdgeOne API 返回 HTTP ${resp.status}`,
      httpStatus: resp.status,
    };
  }

  return {
    ok: true,
    jobId: r?.JobId,
    requestId: r?.RequestId,
    failedList: r?.FailedList,
    httpStatus: resp.status,
  };
}

export async function edgeOneCreatePrefetchTask(opts: {
  secretId: string;
  secretKey: string;
  zoneId: string;
  targets: string[];
  host?: string;
  baseUrlOverride?: string;
  fetchFn?: typeof fetch;
}): Promise<EdgeOneTaskResult> {
  return callEdgeOneApi({
    secretId: opts.secretId,
    secretKey: opts.secretKey,
    host: opts.host,
    baseUrlOverride: opts.baseUrlOverride,
    action: 'CreatePrefetchTask',
    body: {
      ZoneId: opts.zoneId,
      Targets: opts.targets,
    },
    fetchFn: opts.fetchFn,
  });
}

export async function edgeOneCreatePurgeTask(opts: {
  secretId: string;
  secretKey: string;
  zoneId: string;
  targets: string[];
  method?: 'delete' | 'invalidate';
  host?: string;
  baseUrlOverride?: string;
  fetchFn?: typeof fetch;
}): Promise<EdgeOneTaskResult> {
  return callEdgeOneApi({
    secretId: opts.secretId,
    secretKey: opts.secretKey,
    host: opts.host,
    baseUrlOverride: opts.baseUrlOverride,
    action: 'CreatePurgeTask',
    body: {
      ZoneId: opts.zoneId,
      Type: 'purge_url',
      Method: opts.method ?? 'delete',
      Targets: opts.targets,
    },
    fetchFn: opts.fetchFn,
  });
}
