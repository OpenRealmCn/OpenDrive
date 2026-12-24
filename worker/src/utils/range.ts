import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { encodeRfc3986 } from '../crypto/s3v4';

export interface ByteRange {
  start: number;
  end: number;
}

export type RangeParseResult =
  | { kind: 'none' }
  | { kind: 'valid'; range: ByteRange }
  | { kind: 'invalid' };

export function parseRangeHeader(
  header: string | null | undefined,
  totalSize: number
): RangeParseResult {
  if (!header) return { kind: 'none' };
  const trimmed = header.trim();
  if (!trimmed.toLowerCase().startsWith('bytes=')) {
    return { kind: 'invalid' };
  }
  const spec = trimmed.slice(6).trim();
  // Reject multi-range requests (e.g. bytes=0-10,20-30)
  if (!spec || spec.includes(',')) {
    return { kind: 'invalid' };
  }
  if (totalSize <= 0) {
    return { kind: 'invalid' };
  }

  const dash = spec.indexOf('-');
  if (dash < 0) return { kind: 'invalid' };
  const startStr = spec.slice(0, dash).trim();
  const endStr = spec.slice(dash + 1).trim();

  if (startStr === '' && endStr === '') {
    return { kind: 'invalid' };
  }

  if (startStr === '') {
    // Suffix range: bytes=-N
    if (!/^\d+$/.test(endStr)) return { kind: 'invalid' };
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'invalid' };
    const start = Math.max(0, totalSize - suffix);
    return { kind: 'valid', range: { start, end: totalSize - 1 } };
  }

  if (!/^\d+$/.test(startStr)) return { kind: 'invalid' };
  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
    return { kind: 'invalid' };
  }

  if (endStr === '') {
    return { kind: 'valid', range: { start, end: totalSize - 1 } };
  }

  if (!/^\d+$/.test(endStr)) return { kind: 'invalid' };
  const rawEnd = Number(endStr);
  if (!Number.isSafeInteger(rawEnd) || rawEnd < start) {
    return { kind: 'invalid' };
  }
  const end = Math.min(rawEnd, totalSize - 1);
  return { kind: 'valid', range: { start, end } };
}

const HIGH_RISK_INLINE_MIMES = new Set([
  'text/html',
  'image/svg+xml',
  'application/javascript',
  'text/javascript',
  'application/x-javascript',
  'application/xhtml+xml',
  'application/xml',
  'text/xml',
  'application/x-httpd-php',
  'text/x-scriptlet',
  'application/x-shockwave-flash',
]);

const HIGH_RISK_INLINE_EXTENSIONS = new Set([
  '.html',
  '.htm',
  '.xhtml',
  '.shtml',
  '.svg',
  '.svgz',
  '.js',
  '.mjs',
  '.cjs',
  '.xml',
  '.xsl',
  '.xslt',
  '.swf',
  '.php',
  '.asp',
  '.aspx',
  '.jsp',
]);

const SAFE_INLINE_EXT_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.ogv': 'video/ogg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.opus': 'audio/opus',
  '.pdf': 'application/pdf',
};

export function isHighRiskInlineFilename(rawName: string | null | undefined): boolean {
  if (!rawName) return false;
  const lower = rawName.trim().toLowerCase();
  const dot = lower.lastIndexOf('.');
  if (dot < 0) return false;
  return HIGH_RISK_INLINE_EXTENSIONS.has(lower.slice(dot));
}

export function resolveSafeDownloadMime(rawName: string, storedMime: string | null | undefined): string {
  const cleaned = (storedMime || '').trim();
  if (cleaned && cleaned.toLowerCase() !== 'application/octet-stream') {
    return cleaned;
  }
  const lower = rawName.trim().toLowerCase();
  const dot = lower.lastIndexOf('.');
  if (dot >= 0) {
    const inferred = SAFE_INLINE_EXT_MIME[lower.slice(dot)];
    if (inferred) return inferred;
  }
  return cleaned || 'application/octet-stream';
}

export function isHighRiskInlineMime(mime: string | null | undefined): boolean {
  if (!mime) return true;
  const base = mime.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!base) return true;
  if (HIGH_RISK_INLINE_MIMES.has(base)) return true;
  if (base.includes('html') || base.includes('svg') || base.includes('javascript') || base.includes('script')) {
    return true;
  }
  return false;
}

export function sanitizeFilename(rawName: string): string {
  // Strip CR, LF, NUL, and path separators / \
  const cleaned = rawName
    .replace(/[\r\n\0/\\]+/g, '_')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return 'file';
  }
  return cleaned.slice(0, 255);
}

export function buildContentDisposition(
  rawName: string,
  requestedDisp: 'attach' | 'inline',
  mime: string
): string {
  const safeName = sanitizeFilename(rawName);
  const type =
    requestedDisp === 'inline' &&
    !isHighRiskInlineMime(mime) &&
    !isHighRiskInlineFilename(safeName)
      ? 'inline'
      : 'attachment';
  const asciiFallback = safeName
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["\\]/g, '_');
  const rfc5987 = encodeRfc3986(safeName);
  return `${type}; filename="${asciiFallback}"; filename*=UTF-8''${rfc5987}`;
}

export function jsonOk<T>(c: Context, data: T, status: ContentfulStatusCode = 200) {
  return c.json({ ok: true, data }, status);
}

export function jsonError(
  c: Context,
  code: string,
  message: string,
  status: ContentfulStatusCode = 400
) {
  return c.json({ ok: false, error: { code, message } }, status);
}

/**
 * Redact Telegram bot tokens and common secret query params before logging.
 */
export function redactSensitiveError(input: unknown): string {
  const raw = input instanceof Error ? input.message : String(input ?? "");
  return raw
    .replace(/bot[^/\s?&#]+/gi, "bot[REDACTED]")
    .replace(/(token|secret|key|password|signature|sig)=[^&\s]+/gi, "$1=[REDACTED]");
}
