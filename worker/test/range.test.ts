import { describe, expect, it } from 'vitest';
import {
  buildContentDisposition,
  isHighRiskInlineFilename,
  isHighRiskInlineMime,
  parseRangeHeader,
  resolveSafeDownloadMime,
  sanitizeFilename,
} from '../src/utils/range';

describe('parseRangeHeader', () => {
  it('returns none when header missing', () => {
    expect(parseRangeHeader(null, 100)).toEqual({ kind: 'none' });
  });

  it('parses closed range bytes=start-end', () => {
    expect(parseRangeHeader('bytes=10-19', 100)).toEqual({
      kind: 'valid',
      range: { start: 10, end: 19 },
    });
  });

  it('clamps end to totalSize - 1', () => {
    expect(parseRangeHeader('bytes=50-999', 100)).toEqual({
      kind: 'valid',
      range: { start: 50, end: 99 },
    });
  });

  it('parses open-ended range bytes=start-', () => {
    expect(parseRangeHeader('bytes=90-', 100)).toEqual({
      kind: 'valid',
      range: { start: 90, end: 99 },
    });
  });

  it('parses suffix range bytes=-N', () => {
    expect(parseRangeHeader('bytes=-25', 100)).toEqual({
      kind: 'valid',
      range: { start: 75, end: 99 },
    });
    expect(parseRangeHeader('bytes=-500', 100)).toEqual({
      kind: 'valid',
      range: { start: 0, end: 99 },
    });
  });

  it('rejects multi-range, reversed range, and out-of-bounds', () => {
    expect(parseRangeHeader('bytes=0-10,20-30', 100)).toEqual({ kind: 'invalid' });
    expect(parseRangeHeader('bytes=50-20', 100)).toEqual({ kind: 'invalid' });
    expect(parseRangeHeader('bytes=100-120', 100)).toEqual({ kind: 'invalid' });
    expect(parseRangeHeader('items=0-10', 100)).toEqual({ kind: 'invalid' });
    expect(parseRangeHeader('bytes=0-0', 0)).toEqual({ kind: 'invalid' });
  });
});

describe('filename & MIME safety', () => {
  it('sanitizes path traversal and CRLF injection', () => {
    expect(sanitizeFilename('../secret\r\nSet-Cookie: a=1')).toBe('.._secret_Set-Cookie: a=1');
    expect(sanitizeFilename('a/b\\c\0.txt')).toBe('a_b_c_.txt');
    expect(sanitizeFilename('...')).toBe('...');
    expect(sanitizeFilename('..')).toBe('file');
  });

  it('blocks high-risk MIME types from inline rendering', () => {
    expect(isHighRiskInlineMime('text/html')).toBe(true);
    expect(isHighRiskInlineMime('text/html; charset=utf-8')).toBe(true);
    expect(isHighRiskInlineMime('image/svg+xml')).toBe(true);
    expect(isHighRiskInlineMime('application/javascript')).toBe(true);
    expect(isHighRiskInlineMime('application/xhtml+xml')).toBe(true);
    expect(isHighRiskInlineMime('image/png')).toBe(false);
    expect(isHighRiskInlineMime('video/mp4')).toBe(false);
    expect(isHighRiskInlineMime('application/pdf')).toBe(false);
  });

  it('builds RFC 5987 Content-Disposition and forces attachment for HTML/SVG', () => {
    const htmlCd = buildContentDisposition('测试.html', 'inline', 'text/html');
    expect(htmlCd.startsWith('attachment;')).toBe(true);
    expect(htmlCd).toContain("filename*=UTF-8''%E6%B5%8B%E8%AF%95.html");

    const imgCd = buildContentDisposition('photo.png', 'inline', 'image/png');
    expect(imgCd.startsWith('inline;')).toBe(true);
  });
});

describe('preview content-type & filename safety', () => {
  it('forces attachment for high-risk filenames even when MIME is text/plain or octet-stream', () => {
    expect(isHighRiskInlineFilename('xss.html')).toBe(true);
    expect(isHighRiskInlineFilename('vector.SVG')).toBe(true);
    expect(isHighRiskInlineFilename('app.js')).toBe(true);
    expect(isHighRiskInlineFilename('feed.xml')).toBe(true);
    expect(isHighRiskInlineFilename('report.pdf')).toBe(false);

    expect(buildContentDisposition('xss.html', 'inline', 'text/plain')).toMatch(/^attachment;/);
    expect(buildContentDisposition('vector.svg', 'inline', 'application/octet-stream')).toMatch(/^attachment;/);
    expect(buildContentDisposition('app.js', 'inline', 'text/plain')).toMatch(/^attachment;/);
    expect(buildContentDisposition('report.pdf', 'inline', 'application/pdf')).toMatch(/^inline;/);
    expect(buildContentDisposition('clip.mp4', 'inline', 'video/mp4')).toMatch(/^inline;/);
  });

  it('infers safe media/PDF MIME for octet-stream without inferring executable types', () => {
    expect(resolveSafeDownloadMime('doc.pdf', 'application/octet-stream')).toBe('application/pdf');
    expect(resolveSafeDownloadMime('video.mp4', 'application/octet-stream')).toBe('video/mp4');
    expect(resolveSafeDownloadMime('pic.png', 'application/octet-stream')).toBe('image/png');
    expect(resolveSafeDownloadMime('evil.html', 'application/octet-stream')).toBe('application/octet-stream');
    expect(resolveSafeDownloadMime('evil.svg', 'application/octet-stream')).toBe('application/octet-stream');
    expect(resolveSafeDownloadMime('pic.png', 'image/png')).toBe('image/png');
  });
});
