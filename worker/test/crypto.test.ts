import { describe, expect, it } from 'vitest';
import {
  signDownloadParams,
  signPayload,
  verifyDownloadParams,
  verifyPayload,
  type AdminSessionPayload,
} from '../src/crypto/hmac';
import { hashPassword, verifyPassword } from '../src/crypto/pbkdf2';

describe('PBKDF2 password hashing', () => {
  it('hashes with >= 100000 iterations and verifies correctly', async () => {
    const h = await hashPassword('SuperSecret#2026');
    expect(h.startsWith('pbkdf2_sha256$100000$')).toBe(true);
    expect(await verifyPassword('SuperSecret#2026', h)).toBe(true);
    expect(await verifyPassword('WrongPassword', h)).toBe(false);
    expect(await verifyPassword('SuperSecret#2026', 'pbkdf2_sha256$1000$abc$def')).toBe(false);
  });
});

describe('HMAC session & download signing', () => {
  const secret = 'test-secret-key-at-least-32-bytes-long!!';

  it('signs and verifies admin session payload and enforces expiry', async () => {
    const now = 1_700_000_000;
    const token = await signPayload<AdminSessionPayload>(secret, {
      sub: 'admin',
      ver: 2,
      exp: now + 3600,
    });
    const ok = await verifyPayload<AdminSessionPayload>(secret, token, now + 100);
    expect(ok).toEqual({ sub: 'admin', ver: 2, exp: now + 3600 });

    const expired = await verifyPayload<AdminSessionPayload>(secret, token, now + 3601);
    expect(expired).toBeNull();

    const tampered = token.slice(0, -2) + 'xx';
    expect(await verifyPayload<AdminSessionPayload>(secret, tampered, now + 100)).toBeNull();
  });

  it('signs and verifies download parameters', async () => {
    const now = 1_700_000_000;
    const exp = now + 600;
    const sig = await signDownloadParams(secret, {
      fileId: 'file-1',
      exp,
      disp: 'attach',
      share: 'tok123',
    });

    expect(
      await verifyDownloadParams(
        secret,
        { fileId: 'file-1', exp, disp: 'attach', share: 'tok123', sig },
        now + 10
      )
    ).toBe(true);

    // Wrong disposition or fileId rejected
    expect(
      await verifyDownloadParams(
        secret,
        { fileId: 'file-1', exp, disp: 'inline', share: 'tok123', sig },
        now + 10
      )
    ).toBe(false);
    expect(
      await verifyDownloadParams(
        secret,
        { fileId: 'file-2', exp, disp: 'attach', share: 'tok123', sig },
        now + 10
      )
    ).toBe(false);
    // Expired rejected
    expect(
      await verifyDownloadParams(
        secret,
        { fileId: 'file-1', exp, disp: 'attach', share: 'tok123', sig },
        exp + 1
      )
    ).toBe(false);
  });
});
