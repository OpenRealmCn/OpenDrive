import { describe, expect, it } from 'vitest';
import { blockRemoteMarkdownImages, isRemoteImageSrc } from '../src/utils/preview';
import { sanitizeUploadConfig } from '../../worker/src/utils/quota';
import { DEFAULT_UPLOAD_CONFIG } from '@shared/types';

describe('markdown remote image blocking', () => {
  const origin = 'https://drive.example';

  it('classifies remote vs local image sources', () => {
    expect(isRemoteImageSrc('https://tracker.example/p.gif', origin)).toBe(true);
    expect(isRemoteImageSrc('http://tracker.example/p.gif', origin)).toBe(true);
    expect(isRemoteImageSrc('//tracker.example/p.gif', origin)).toBe(true);
    expect(isRemoteImageSrc('https://drive.example/a.png', origin)).toBe(false);
    expect(isRemoteImageSrc('/assets/a.png', origin)).toBe(false);
    expect(isRemoteImageSrc('img/a.png', origin)).toBe(false);
    expect(isRemoteImageSrc('data:image/png;base64,AAAA', origin)).toBe(false);
    expect(isRemoteImageSrc('blob:https://drive.example/uuid', origin)).toBe(false);
    expect(isRemoteImageSrc('java\tscript:alert(1)', origin)).toBe(true);
  });

  it('replaces remote images with placeholders and keeps local ones', () => {
    const html =
      '<p><img src="https://tracker.example/pixel.gif" alt="pixel"></p>' +
      '<img src="/local.png" alt="local">' +
      "<img src='data:image/gif;base64,R0lGODlh'>" +
      '<img src="//cdn.example/x.png">';
    const res = blockRemoteMarkdownImages(html, origin);
    expect(res.blockedCount).toBe(2);
    expect(res.html).not.toContain('tracker.example');
    expect(res.html).not.toContain('cdn.example');
    expect(res.html).toContain('src="/local.png"');
    expect(res.html).toContain('data:image/gif');
    expect(res.html).toContain('od-remote-img-blocked');
    expect(res.html).toContain('pixel');
  });

  it('blocks remote srcset candidates and escapes alt text', () => {
    const res = blockRemoteMarkdownImages(
      '<img srcset="https://evil.example/a.png 1x" alt="<b>x</b>"><img srcset="/a.png 1x">',
      origin
    );
    expect(res.blockedCount).toBe(1);
    expect(res.html).not.toContain('evil.example');
    expect(res.html).not.toContain('<b>');
    expect(res.html).toContain('srcset="/a.png 1x"');
  });
});

describe('upload config fileConcurrency', () => {
  it('defaults to 2 and clamps to 1..6', () => {
    expect(DEFAULT_UPLOAD_CONFIG.fileConcurrency).toBe(2);
    expect(sanitizeUploadConfig({}).fileConcurrency).toBe(2);
    expect(sanitizeUploadConfig({ fileConcurrency: 0 }).fileConcurrency).toBe(1);
    expect(sanitizeUploadConfig({ fileConcurrency: 99 }).fileConcurrency).toBe(6);
    expect(sanitizeUploadConfig({ fileConcurrency: 3 }).fileConcurrency).toBe(3);
  });
});

describe('markdown relative image placeholder (review follow-up)', () => {
  it('renders non-resolvable relative <img src="x"> as a placeholder without incrementing blockedCount', () => {
    const html = '<p><img src="x" alt="diagram"><img src="./sub/pic.png"><img src="https://evil.example/t.gif" alt="t"></p>';
    const res = blockRemoteMarkdownImages(html, 'https://drive.example.com');
    expect(res.blockedCount).toBe(1);
    expect(res.html).not.toContain('<img');
    expect(res.html).toContain('od-relative-img-placeholder');
    expect(res.html).toContain('diagram');
    expect(res.html).toContain('./sub/pic.png');
    expect(res.html).toContain('od-remote-img-blocked');
  });
});
