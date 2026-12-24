import { describe, expect, it } from 'vitest';
import { hashBlobMainThreadFallback } from '../src/upload/hasher';
import { detectCodeLanguage, detectPreviewKind, escapeHtml } from '../src/utils/preview';

describe('preview kind & security classification', () => {
  it('classifies images, videos, audio, PDFs, markdown, and code accurately', () => {
    expect(detectPreviewKind('photo.png', 'image/png')).toBe('image');
    expect(detectPreviewKind('clip.mp4', 'video/mp4')).toBe('video');
    expect(detectPreviewKind('song.mp3', 'audio/mpeg')).toBe('audio');
    expect(detectPreviewKind('manual.pdf', 'application/pdf')).toBe('pdf');
    expect(detectPreviewKind('README.md', 'application/octet-stream')).toBe('markdown');
    expect(detectPreviewKind('index.ts', 'application/octet-stream')).toBe('code');
    expect(detectPreviewKind('archive.zip', 'application/zip')).toBe('unsupported');
  });

  it('never classifies HTML or SVG as native image/document inline (forces safe code view)', () => {
    expect(detectPreviewKind('evil.html', 'text/html')).toBe('code');
    expect(detectPreviewKind('vector.svg', 'image/svg+xml')).toBe('code');
    expect(detectPreviewKind('vector.svg', 'image/png')).toBe('code');
  });

  it('detects highlight.js languages for common code files', () => {
    expect(detectCodeLanguage('app.tsx')).toBe('typescript');
    expect(detectCodeLanguage('server.py')).toBe('python');
    expect(detectCodeLanguage('main.go')).toBe('go');
    expect(detectCodeLanguage('notes.txt')).toBeUndefined();
    expect(escapeHtml('<script>alert(1)</script>')).toBe('&lt;script&gt;alert(1)&lt;/script&gt;');
  });
});

describe('hashBlobMainThreadFallback', () => {
  it('computes exact SHA-256 hex digest and reports progress', async () => {
    const blob = new Blob(['abc']);
    const seen: number[] = [];
    const hex = await hashBlobMainThreadFallback(blob, {
      onProgress: (p) => seen.push(p.percent),
    });
    // NIST FIPS 180-4 test vector for sha256("abc")
    expect(hex).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(seen[seen.length - 1]).toBe(100);
  });
});
