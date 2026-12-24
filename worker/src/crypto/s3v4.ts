const encoder = new TextEncoder();

export interface S3v4PresignOptions {
  endpoint: string; // e.g. https://<accountId>.r2.cloudflarestorage.com
  region: string; // 'auto' for R2, e.g. 'us-west-004' for B2
  accessKeyId: string;
  secretAccessKey: string;
  method: 'GET' | 'PUT' | 'HEAD' | 'DELETE' | 'POST';
  bucket: string;
  key: string;
  expiresInSec: number;
  query?: Record<string, string>;
  signedHeaders?: Record<string, string>;
  now?: Date;
}

export function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function encodeS3Path(bucket: string, key: string): string {
  const segments = [bucket, ...key.replace(/^\/+/, '').split('/')];
  return '/' + segments.map((seg) => encodeRfc3986(seg)).join('/');
}

function toHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(input));
  return toHex(new Uint8Array(digest));
}

async function hmacSha256Raw(key: Uint8Array<ArrayBuffer> | string, data: string): Promise<Uint8Array<ArrayBuffer>> {
  const rawKey = typeof key === 'string' ? encoder.encode(key) : key;
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    rawKey,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(data));
  return new Uint8Array(sig);
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  const dateStamp = iso.slice(0, 10).replace(/-/g, '');
  const timeStamp = iso.slice(11, 19).replace(/:/g, '');
  return {
    amzDate: `${dateStamp}T${timeStamp}Z`,
    dateStamp,
  };
}

export async function presignS3Url(opts: S3v4PresignOptions): Promise<string> {
  const endpointUrl = new URL(opts.endpoint);
  const host = endpointUrl.host;
  const now = opts.now ?? new Date();
  const { amzDate, dateStamp } = formatAmzDate(now);
  const service = 's3';
  const credentialScope = `${dateStamp}/${opts.region}/${service}/aws4_request`;
  const expires = Math.max(1, Math.min(604800, Math.floor(opts.expiresInSec)));

  // Normalize headers to lowercase and always include host
  const headersMap = new Map<string, string>();
  headersMap.set('host', host);
  if (opts.signedHeaders) {
    for (const [k, v] of Object.entries(opts.signedHeaders)) {
      const lk = k.trim().toLowerCase();
      if (lk) {
        headersMap.set(lk, v.trim().replace(/\s+/g, ' '));
      }
    }
  }
  const sortedHeaderKeys = Array.from(headersMap.keys()).sort();
  const signedHeadersStr = sortedHeaderKeys.join(';');
  const canonicalHeaders =
    sortedHeaderKeys.map((k) => `${k}:${headersMap.get(k)!}`).join('\n') + '\n';

  // Build query parameters
  const queryEntries: Array<[string, string]> = [];
  if (opts.query) {
    for (const [k, v] of Object.entries(opts.query)) {
      queryEntries.push([k, v]);
    }
  }
  queryEntries.push(
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${opts.accessKeyId}/${credentialScope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(expires)],
    ['X-Amz-SignedHeaders', signedHeadersStr]
  );

  // Sort by encoded key, then encoded value
  const encodedQueryEntries = queryEntries
    .map(([k, v]): [string, string] => [encodeRfc3986(k), encodeRfc3986(v)])
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));

  const canonicalQueryString = encodedQueryEntries.map(([k, v]) => `${k}=${v}`).join('&');
  const canonicalUri = encodeS3Path(opts.bucket, opts.key);

  const canonicalRequest = [
    opts.method,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeadersStr,
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const hashedCanonicalRequest = await sha256Hex(canonicalRequest);
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    hashedCanonicalRequest,
  ].join('\n');

  const kDate = await hmacSha256Raw(`AWS4${opts.secretAccessKey}`, dateStamp);
  const kRegion = await hmacSha256Raw(kDate, opts.region);
  const kService = await hmacSha256Raw(kRegion, service);
  const kSigning = await hmacSha256Raw(kService, 'aws4_request');
  const signature = toHex(await hmacSha256Raw(kSigning, stringToSign));

  return `${endpointUrl.origin}${canonicalUri}?${canonicalQueryString}&X-Amz-Signature=${signature}`;
}
