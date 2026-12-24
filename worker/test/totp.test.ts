import { describe, expect, it } from 'vitest';
import {
  base32Decode,
  base32Encode,
  buildTotpUri,
  decryptSecret,
  encryptSecret,
  generateRecoveryCodes,
  generateTotpCode,
  hashRecoveryCode,
  normalizeRecoveryCode,
  verifyTotpCode,
} from '../src/crypto/totp';

const encoder = new TextEncoder();

describe('TOTP (RFC 6238) & encryption', () => {
  it('matches official RFC 6238 SHA-1 8-digit test vectors', async () => {
    // RFC 6238 Appendix B test seed for SHA-1: ASCII "12345678901234567890" (20 bytes)
    const secret = encoder.encode('12345678901234567890');
    const vectors: Array<[number, string]> = [
      [59, '94287082'],
      [1111111109, '07081804'],
      [1111111111, '14050471'],
      [1234567890, '89005924'],
      [2000000000, '69279037'],
    ];
    for (const [sec, expected] of vectors) {
      const code = await generateTotpCode(secret, {
        timestampMs: sec * 1000,
        periodSec: 30,
        digits: 8,
        algorithm: 'SHA-1',
      });
      expect(code).toBe(expected);
    }
  });

  it('matches official RFC 6238 SHA-256 test vector', async () => {
    const secret = encoder.encode('12345678901234567890123456789012');
    const code = await generateTotpCode(secret, {
      timestampMs: 59 * 1000,
      periodSec: 30,
      digits: 8,
      algorithm: 'SHA-256',
    });
    expect(code).toBe('46119246');
  });

  it('round-trips Base32 encoding and verifies TOTP within ±1 window', async () => {
    const raw = encoder.encode('12345678901234567890');
    const b32 = base32Encode(raw);
    expect(b32).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(Array.from(base32Decode(b32))).toEqual(Array.from(raw));

    const nowMs = 1_700_000_000_000;
    const codeAtNow = await generateTotpCode(raw, { timestampMs: nowMs, digits: 6 });
    expect(await verifyTotpCode(b32, codeAtNow, { timestampMs: nowMs })).toBe(true);
    // 25s later (adjacent step) still accepted with window=1
    expect(await verifyTotpCode(b32, codeAtNow, { timestampMs: nowMs + 30_000, window: 1 })).toBe(true);
    // 90s later rejected
    expect(await verifyTotpCode(b32, codeAtNow, { timestampMs: nowMs + 90_000, window: 1 })).toBe(false);
    // Malformed code rejected
    expect(await verifyTotpCode(b32, 'abcdef', { timestampMs: nowMs })).toBe(false);
  });

  it('builds valid otpauth URI', () => {
    const uri = buildTotpUri({ secret: 'JBSWY3DPEHPK3PXP', issuer: 'OpenDrive', account: 'admin' });
    expect(uri).toContain('otpauth://totp/OpenDrive%3Aadmin?');
    expect(uri).toContain('secret=JBSWY3DPEHPK3PXP');
    expect(uri).toContain('issuer=OpenDrive');
  });

  it('encrypts and decrypts TOTP secret with AES-GCM derived from SESSION_SECRET', async () => {
    const enc = await encryptSecret('super-secret-session-key', 'JBSWY3DPEHPK3PXP');
    expect(enc.startsWith('v1:')).toBe(true);
    expect(enc).not.toContain('JBSWY3DPEHPK3PXP');

    const dec = await decryptSecret('super-secret-session-key', enc);
    expect(dec).toBe('JBSWY3DPEHPK3PXP');

    await expect(decryptSecret('wrong-session-key', enc)).rejects.toThrow();
  });

  it('generates 10 unique recovery codes and hashes them consistently', async () => {
    const codes = generateRecoveryCodes(10);
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const c of codes) {
      expect(c).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    }
    const h1 = await hashRecoveryCode('sec', codes[0]!);
    const h2 = await hashRecoveryCode('sec', normalizeRecoveryCode(codes[0]!).toLowerCase());
    expect(h1).toBe(h2);
  });
});
