import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { md5Hex } from '../src/cdn/md5';
import {
  buildCacheablePath,
  buildFileContentVersion,
  formatUtc8YyyyMmDdHhMm,
  normalizeCachePathPrefix,
  signCdnDownloadUrl,
  signEdgeOneUrl,
  signEsaUrl,
  verifyCdnAuthUrl,
} from '../src/cdn/signing';
import {
  edgeOneCreatePrefetchTask,
  edgeOneCreatePurgeTask,
  signTc3Request,
} from '../src/cdn/edgeoneApi';
import {
  esaPreloadCaches,
  esaPurgeCaches,
  signAcs3Request,
} from '../src/cdn/esaApi';

describe('Pure-TS MD5 (RFC 1321)', () => {
  const vectors: Array<[string, string]> = [
    ['', 'd41d8cd98f00b204e9800998ecf8427e'],
    ['a', '0cc175b9c0f1b6a831c399e269772661'],
    ['abc', '900150983cd24fb0d6963f7d28e17f72'],
    ['message digest', 'f96b697d7cb7938d525a2f31aaf161d0'],
    ['abcdefghijklmnopqrstuvwxyz', 'c3fcd3d76192e4007dfb496cca67e13b'],
    ['中文UTF8测试字符串/path/to/file.apk', createHash('md5').update('中文UTF8测试字符串/path/to/file.apk').digest('hex')],
  ];

  for (const [input, expected] of vectors) {
    it(`matches RFC 1321 & node:crypto for "${input.slice(0, 20)}"`, () => {
      expect(md5Hex(input)).toBe(expected);
    });
  }
});

describe('Tencent Cloud EdgeOne Token Authentication (official doc vectors)', () => {
  const docKey = 'DvYmqE81E1F9R791H6lmht';

  it('Type A matches official doc vector (1552/109329)', () => {
    const url = signEdgeOneUrl({
      baseUrl: 'https://www.example.com',
      path: '/foo.jpg',
      authType: 'A',
      key: docKey,
      timestampSec: 1721028437,
      rand: 'Kv4cPTAAP5YTi',
      uid: '0',
      authParam: 'token',
    });
    expect(url).toBe(
      'https://www.example.com/foo.jpg?token=1721028437-Kv4cPTAAP5YTi-0-0fbdca749d7ab784750685347e42075c'
    );
    const v = verifyCdnAuthUrl({
      endpointType: 'edgeone',
      url,
      authType: 'A',
      keys: [docKey],
      ttlSec: 3600,
      nowSec: 1721028500,
      authParam: 'token',
    });
    expect(v).toEqual({ ok: true, originPath: '/foo.jpg' });
  });

  it('Type B matches official doc vector (1552/109330)', () => {
    // 2024-07-15 15:33:50 UTC+8 = 2024-07-15 07:33:50 UTC = 1721028830
    expect(formatUtc8YyyyMmDdHhMm(1721028830)).toBe('202407151533');
    const url = signEdgeOneUrl({
      baseUrl: 'https://www.example.com',
      path: '/foo.jpg',
      authType: 'B',
      key: docKey,
      timestampSec: 1721028830,
    });
    expect(url).toBe(
      'https://www.example.com/202407151533/d1f0b51c6894231fc12e054fcc7f0b3e/foo.jpg'
    );
    const v = verifyCdnAuthUrl({
      endpointType: 'edgeone',
      url,
      authType: 'B',
      keys: [docKey],
      ttlSec: 3600,
      nowSec: 1721028900,
    });
    expect(v).toEqual({ ok: true, originPath: '/foo.jpg' });
  });

  it('Type C matches official doc vector (1552/109331)', () => {
    // 0x6694d30a = 1721029386 (2024-07-15 15:43:06 UTC+8)
    const url = signEdgeOneUrl({
      baseUrl: 'https://www.example.com',
      path: '/foo.jpg',
      authType: 'C',
      key: docKey,
      timestampSec: 0x6694d30a,
    });
    expect(url).toBe(
      'https://www.example.com/6688749e8906a726c12fe1be3aacd016/6694d30a/foo.jpg'
    );
    const v = verifyCdnAuthUrl({
      endpointType: 'edgeone',
      url,
      authType: 'C',
      keys: [docKey],
      ttlSec: 3600,
      nowSec: 0x6694d30a + 60,
    });
    expect(v).toEqual({ ok: true, originPath: '/foo.jpg' });
  });

  it('Type D matches official doc vector (1552/109332) + hex variant', () => {
    const url = signEdgeOneUrl({
      baseUrl: 'https://www.example.com',
      path: '/foo.jpg',
      authType: 'D',
      key: docKey,
      timestampSec: 1721029907,
      authParam: 'token',
      timeParam: 't',
      timestampFormat: 'dec',
    });
    expect(url).toBe(
      'https://www.example.com/foo.jpg?token=cadcec4a04e67b9c2abf4b61c642a0dd&t=1721029907'
    );
    const v = verifyCdnAuthUrl({
      endpointType: 'edgeone',
      url,
      authType: 'D',
      keys: ['other-key', docKey], // backup key verification
      ttlSec: 600,
      nowSec: 1721030000,
      authParam: 'token',
      timeParam: 't',
      timestampFormat: 'dec',
    });
    expect(v).toEqual({ ok: true, originPath: '/foo.jpg' });

    const hexUrl = signEdgeOneUrl({
      baseUrl: 'https://www.example.com',
      path: '/c/f1/v1/a.bin',
      authType: 'D',
      key: docKey,
      timestampSec: 1721029907,
      timestampFormat: 'hex',
    });
    expect(hexUrl).toContain(`&t=${(1721029907).toString(16)}`);
    expect(
      verifyCdnAuthUrl({
        endpointType: 'edgeone',
        url: hexUrl,
        authType: 'D',
        keys: [docKey],
        ttlSec: 600,
        nowSec: 1721030000,
        timestampFormat: 'hex',
      })
    ).toEqual({ ok: true, originPath: '/c/f1/v1/a.bin' });
  });

  it('rejects expired and tampered URLs', () => {
    const url = signEdgeOneUrl({
      baseUrl: 'https://cdn.example.com',
      path: '/c/file1/abc/test.zip',
      authType: 'A',
      key: docKey,
      timestampSec: 1700000000,
      rand: 'abc123',
    });
    expect(
      verifyCdnAuthUrl({
        endpointType: 'edgeone',
        url,
        authType: 'A',
        keys: [docKey],
        ttlSec: 60,
        nowSec: 1700000100,
      })
    ).toEqual({ ok: false, reason: 'expired' });

    const tampered = url.replace('test.zip', 'evil.zip');
    expect(
      verifyCdnAuthUrl({
        endpointType: 'edgeone',
        url: tampered,
        authType: 'A',
        keys: [docKey],
        ttlSec: 600,
        nowSec: 1700000010,
      })
    ).toEqual({ ok: false, reason: 'bad_signature' });
  });
});

describe('Alibaba Cloud ESA URL Authentication (Types A/B/C)', () => {
  const key = 'esa-secret-key-2026';

  it('Type A matches ESA & classic Aliyun CDN spec', () => {
    const url = signEsaUrl({
      baseUrl: 'https://esa.example.com',
      path: '/c/f1/v1/demo.mp4',
      authType: 'A',
      key,
      timestampSec: 1743388566,
      rand: '61b20a42d14f403ba3790d1b82502027',
      uid: '0',
    });
    const expectedHash = createHash('md5')
      .update(`/c/f1/v1/demo.mp4-1743388566-61b20a42d14f403ba3790d1b82502027-0-${key}`)
      .digest('hex');
    expect(url).toBe(
      `https://esa.example.com/c/f1/v1/demo.mp4?auth_key=1743388566-61b20a42d14f403ba3790d1b82502027-0-${expectedHash}`
    );
    expect(
      verifyCdnAuthUrl({
        endpointType: 'esa',
        url,
        authType: 'A',
        keys: [key],
        ttlSec: 3600,
        nowSec: 1743389000,
      })
    ).toEqual({ ok: true, originPath: '/c/f1/v1/demo.mp4' });
  });

  it('Type B supports both ESA ER Unix seconds and classic YYYYMMDDHHmm', () => {
    const urlUnix = signEsaUrl({
      baseUrl: 'https://esa.example.com',
      path: '/c/f1/v1/test.mp4',
      authType: 'B',
      key,
      timestampSec: 1743391454,
      timestampFormat: 'unix',
    });
    const expectedUnix = createHash('md5').update(`${key}1743391454/c/f1/v1/test.mp4`).digest('hex');
    expect(urlUnix).toBe(`https://esa.example.com/1743391454/${expectedUnix}/c/f1/v1/test.mp4`);
    expect(
      verifyCdnAuthUrl({
        endpointType: 'esa',
        url: urlUnix,
        authType: 'B',
        keys: [key],
        ttlSec: 3600,
        nowSec: 1743391500,
        timestampFormat: 'unix',
      })
    ).toEqual({ ok: true, originPath: '/c/f1/v1/test.mp4' });

    const urlClassic = signEsaUrl({
      baseUrl: 'https://esa.example.com',
      path: '/c/f1/v1/test.mp4',
      authType: 'B',
      key,
      timestampSec: 1721028830,
      timestampFormat: 'yyyyMMddHHmm',
    });
    expect(urlClassic).toContain('/202407151533/');
    expect(
      verifyCdnAuthUrl({
        endpointType: 'esa',
        url: urlClassic,
        authType: 'B',
        keys: [key],
        ttlSec: 3600,
        nowSec: 1721028900,
        timestampFormat: 'yyyyMMddHHmm',
      })
    ).toEqual({ ok: true, originPath: '/c/f1/v1/test.mp4' });
  });

  it('Type C matches ESA Edge Routine hyphen-delimited format', () => {
    const ts = 1743400480;
    const hexTs = ts.toString(16);
    const url = signEsaUrl({
      baseUrl: 'https://esa.example.com',
      path: '/c/f1/v1/test.mp4',
      authType: 'C',
      key,
      timestampSec: ts,
    });
    const expected = createHash('md5').update(`${key}-/c/f1/v1/test.mp4-${hexTs}`).digest('hex');
    expect(url).toBe(`https://esa.example.com/${expected}/${hexTs}/c/f1/v1/test.mp4`);
    expect(
      verifyCdnAuthUrl({
        endpointType: 'esa',
        url,
        authType: 'C',
        keys: [key],
        ttlSec: 3600,
        nowSec: ts + 100,
      })
    ).toEqual({ ok: true, originPath: '/c/f1/v1/test.mp4' });
  });

  it('encodes Chinese & special filenames to ASCII-safe cacheable paths', () => {
    const path = buildCacheablePath({
      prefix: '/c/files/',
      fileId: 'file-123',
      version: buildFileContentVersion({ sha256: '0123456789abcdef0123456789abcdef' }),
      fileName: '山姆会员商店 (1)!.apk',
    });
    expect(path).toBe('/c/files/file-123/0123456789abcdef/%E5%B1%B1%E5%A7%86%E4%BC%9A%E5%91%98%E5%95%86%E5%BA%97%20%281%29%21.apk');
    expect(/^[\x20-\x7E]+$/.test(path)).toBe(true);
    expect(normalizeCachePathPrefix('/bad')).toBe('/c');
    expect(normalizeCachePathPrefix('/c/v2/')).toBe('/c/v2');

    const signed = signCdnDownloadUrl({
      endpointType: 'cdn-custom',
      baseUrl: 'https://cdn.custom.example',
      path,
      cdnConfig: { authType: 'none' },
    });
    expect(signed).toBe('https://cdn.custom.example' + path);
  });
});

describe('Tencent Cloud EdgeOne TC3-HMAC-SHA256 & API Client', () => {
  it('matches independent node:crypto TC3-HMAC-SHA256 reference calculation', async () => {
    const secretId = 'TEST_TC3_SECRET_ID_EXAMPLE_01';
    const secretKey = 'TEST_TC3_SECRET_KEY_EXAMPLE_01';
    const payload = JSON.stringify({
      ZoneId: 'zone-abc123',
      Targets: ['https://cdn.example.com/c/f1/v1/a.bin'],
    });
    const timestampSec = 1721029907; // 2024-07-15

    const signed = await signTc3Request({
      secretId,
      secretKey,
      action: 'CreatePrefetchTask',
      payload,
      timestampSec,
    });

    // Independent reference using node:crypto
    const hashedPayload = createHash('sha256').update(payload).digest('hex');
    const canonicalRequest =
      'POST\n/\n\n' +
      'content-type:application/json; charset=utf-8\n' +
      'host:teo.tencentcloudapi.com\n' +
      'x-tc-action:createprefetchtask\n\n' +
      'content-type;host;x-tc-action\n' +
      hashedPayload;
    const hashedCanonical = createHash('sha256').update(canonicalRequest).digest('hex');
    const scope = '2024-07-15/teo/tc3_request';
    const stringToSign = `TC3-HMAC-SHA256\n${timestampSec}\n${scope}\n${hashedCanonical}`;
    const kDate = createHmac('sha256', 'TC3' + secretKey).update('2024-07-15').digest();
    const kService = createHmac('sha256', kDate).update('teo').digest();
    const kSigning = createHmac('sha256', kService).update('tc3_request').digest();
    const expectedSig = createHmac('sha256', kSigning).update(stringToSign).digest('hex');

    expect(signed.signature).toBe(expectedSig);
    expect(signed.authorization).toBe(
      `TC3-HMAC-SHA256 Credential=${secretId}/${scope}, SignedHeaders=content-type;host;x-tc-action, Signature=${expectedSig}`
    );
    expect(signed.headers['X-TC-Version']).toBe('2022-09-01');
    expect(signed.headers['X-TC-Action']).toBe('CreatePrefetchTask');
  });

  it('calls CreatePrefetchTask and CreatePurgeTask with proper payloads', async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({
        url: String(input),
        headers: init?.headers as Record<string, string>,
        body: JSON.parse(String(init?.body || '{}')),
      });
      return new Response(
        JSON.stringify({ Response: { JobId: 'job-999', RequestId: 'req-1', FailedList: [] } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const p1 = await edgeOneCreatePrefetchTask({
      secretId: 'sid',
      secretKey: 'skey',
      zoneId: 'zone-1',
      targets: ['https://eo.example.com/c/f1/v1/a.bin?sign=x'],
      fetchFn: mockFetch,
    });
    expect(p1).toMatchObject({ ok: true, jobId: 'job-999', requestId: 'req-1' });

    const p2 = await edgeOneCreatePurgeTask({
      secretId: 'sid',
      secretKey: 'skey',
      zoneId: 'zone-1',
      targets: ['https://eo.example.com/c/f1/v1/a.bin'],
      fetchFn: mockFetch,
    });
    expect(p2).toMatchObject({ ok: true, jobId: 'job-999' });
    expect(calls[0]!.headers['X-TC-Action']).toBe('CreatePrefetchTask');
    expect(calls[1]!.headers['X-TC-Action']).toBe('CreatePurgeTask');
    expect(calls[1]!.body).toEqual({
      ZoneId: 'zone-1',
      Type: 'purge_url',
      Method: 'delete',
      Targets: ['https://eo.example.com/c/f1/v1/a.bin'],
    });
  });
});

describe('Alibaba Cloud ESA ACS3-HMAC-SHA256 & API Client', () => {
  it('matches independent node:crypto ACS3-HMAC-SHA256 reference calculation', async () => {
    const accessKeyId = 'TEST_ACS3_KEY_ID_01';
    const accessKeySecret = 'ExampleAccessKeySecret123456';
    const query = {
      SiteId: '1234567890',
      Content: JSON.stringify(['https://esa.example.com/c/f1/v1/demo.bin']),
    };
    const dateIso = '2026-12-25T10:00:00Z';
    const nonce = 'nonce-fixed-001';

    const signed = await signAcs3Request({
      accessKeyId,
      accessKeySecret,
      action: 'PreloadCaches',
      query,
      dateIso,
      nonce,
    });

    const emptyHash = createHash('sha256').update('').digest('hex');
    const enc = (s: string) =>
      encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
    const qs = `Content=${enc(query.Content)}&SiteId=${enc(query.SiteId)}`;
    const canonicalHeaders =
      'host:esa.cn-hangzhou.aliyuncs.com\n' +
      'x-acs-action:PreloadCaches\n' +
      `x-acs-content-sha256:${emptyHash}\n` +
      `x-acs-date:${dateIso}\n` +
      `x-acs-signature-nonce:${nonce}\n` +
      'x-acs-version:2024-09-10\n';
    const signedHeaders =
      'host;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-signature-nonce;x-acs-version';
    const canonicalReq = ['POST', '/', qs, canonicalHeaders, signedHeaders, emptyHash].join('\n');
    const stringToSign = `ACS3-HMAC-SHA256\n${createHash('sha256').update(canonicalReq).digest('hex')}`;
    const expectedSig = createHmac('sha256', accessKeySecret).update(stringToSign).digest('hex');

    expect(signed.signature).toBe(expectedSig);
    expect(signed.authorization).toBe(
      `ACS3-HMAC-SHA256 Credential=${accessKeyId},SignedHeaders=${signedHeaders},Signature=${expectedSig}`
    );
  });

  it('calls PreloadCaches and PurgeCaches with RPC query format', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({
        url: String(input),
        headers: init?.headers as Record<string, string>,
      });
      return new Response(
        JSON.stringify({ TaskId: '16401427840', RequestId: 'esa-req-1' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const r1 = await esaPreloadCaches({
      accessKeyId: 'ak',
      accessKeySecret: 'sk',
      siteId: '987654321',
      urls: ['https://esa.example.com/c/f1/v1/a.bin?auth_key=x'],
      fetchFn: mockFetch,
    });
    expect(r1).toMatchObject({ ok: true, taskId: '16401427840', requestId: 'esa-req-1' });

    const r2 = await esaPurgeCaches({
      accessKeyId: 'ak',
      accessKeySecret: 'sk',
      siteId: '987654321',
      urls: ['https://esa.example.com/c/f1/v1/a.bin'],
      fetchFn: mockFetch,
    });
    expect(r2).toMatchObject({ ok: true, taskId: '16401427840' });

    const u1 = new URL(calls[0]!.url);
    expect(calls[0]!.headers['x-acs-action']).toBe('PreloadCaches');
    expect(calls[0]!.headers['x-acs-version']).toBe('2024-09-10');
    expect(u1.searchParams.get('SiteId')).toBe('987654321');
    expect(JSON.parse(u1.searchParams.get('Content')!)).toEqual([
      'https://esa.example.com/c/f1/v1/a.bin?auth_key=x',
    ]);

    const u2 = new URL(calls[1]!.url);
    expect(calls[1]!.headers['x-acs-action']).toBe('PurgeCaches');
    expect(u2.searchParams.get('Type')).toBe('file');
    expect(JSON.parse(u2.searchParams.get('Content')!)).toEqual({
      Files: ['https://esa.example.com/c/f1/v1/a.bin'],
    });
  });
});
