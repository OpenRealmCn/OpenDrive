import { describe, expect, it } from 'vitest';
import { encodeRfc3986, presignS3Url } from '../src/crypto/s3v4';

describe('S3v4 presigner (pure Web Crypto)', () => {
  it('encodes RFC 3986 reserved characters', () => {
    expect(encodeRfc3986("hello world!*'()")).toBe('hello%20world%21%2A%27%28%29');
  });

  it('produces deterministic AWS Signature V4 presigned URL for R2', async () => {
    const fixedDate = new Date('2026-01-15T12:00:00.000Z');
    const url1 = await presignS3Url({
      endpoint: 'https://acc123.r2.cloudflarestorage.com',
      region: 'auto',
      accessKeyId: 'AKIA_TEST_KEY',
      secretAccessKey: 'SECRET_TEST_KEY',
      method: 'PUT',
      bucket: 'opendrive',
      key: 'files/abc-123',
      expiresInSec: 900,
      query: { partNumber: '2', uploadId: 'up_999' },
      now: fixedDate,
    });

    const url2 = await presignS3Url({
      endpoint: 'https://acc123.r2.cloudflarestorage.com',
      region: 'auto',
      accessKeyId: 'AKIA_TEST_KEY',
      secretAccessKey: 'SECRET_TEST_KEY',
      method: 'PUT',
      bucket: 'opendrive',
      key: 'files/abc-123',
      expiresInSec: 900,
      query: { uploadId: 'up_999', partNumber: '2' },
      now: fixedDate,
    });

    expect(url1).toBe(url2);
    const parsed = new URL(url1);
    expect(parsed.origin).toBe('https://acc123.r2.cloudflarestorage.com');
    expect(parsed.pathname).toBe('/opendrive/files/abc-123');
    expect(parsed.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
    expect(parsed.searchParams.get('X-Amz-Credential')).toBe(
      'AKIA_TEST_KEY/20260115/auto/s3/aws4_request'
    );
    expect(parsed.searchParams.get('X-Amz-Date')).toBe('20260115T120000Z');
    expect(parsed.searchParams.get('X-Amz-Expires')).toBe('900');
    expect(parsed.searchParams.get('X-Amz-SignedHeaders')).toBe('host');
    expect(parsed.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('supports Backblaze B2 S3 endpoint & region parameterization', async () => {
    const url = await presignS3Url({
      endpoint: 'https://s3.us-west-004.backblazeb2.com',
      region: 'us-west-004',
      accessKeyId: 'B2_KEY',
      secretAccessKey: 'B2_SECRET',
      method: 'GET',
      bucket: 'my-b2-bucket',
      key: 'files/video.mp4',
      expiresInSec: 600,
      now: new Date('2026-01-15T12:00:00.000Z'),
    });
    const parsed = new URL(url);
    expect(parsed.host).toBe('s3.us-west-004.backblazeb2.com');
    expect(parsed.searchParams.get('X-Amz-Credential')).toContain('/us-west-004/s3/aws4_request');
  });
});
