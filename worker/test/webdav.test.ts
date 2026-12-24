import { describe, expect, it } from 'vitest';
import {
  authenticateWebDav,
  parseBasicAuthHeader,
  resetWebDavPassword,
  updateWebDavConfig,
} from '../src/utils/webdavAuth';
import {
  buildLockXml,
  buildPropfindXml,
  buildProppatchXml,
  decodeDavPath,
  encodeDavHref,
  escapeXml,
  formatRfc1123,
  parseDavDestination,
  parsePropfindRequest,
} from '../src/utils/webdavXml';

function createMockSettingsDb(): D1Database {
  const store = new Map<string, string>();
  return {
    prepare(sql: string) {
      let params: unknown[] = [];
      const stmt = {
        bind(...vals: unknown[]) {
          params = vals;
          return stmt;
        },
        async first<T>() {
          if (sql.includes('SELECT value FROM settings')) {
            const val = store.get(String(params[0]));
            return val !== undefined ? ({ value: val } as unknown as T) : null;
          }
          return null;
        },
        async run() {
          if (sql.includes('INSERT INTO settings')) {
            store.set(String(params[0]), String(params[1]));
          } else if (sql.includes('DELETE FROM settings')) {
            store.delete(String(params[0]));
          }
          return { results: [], success: true, meta: { changes: 1 } };
        },
        async all() {
          return { results: [], success: true, meta: {} };
        },
      };
      return stmt as unknown as D1PreparedStatement;
    },
  } as unknown as D1Database;
}

describe('WebDAV XML & path utilities', () => {
  it('encodes Chinese & special chars and trailing slash for collections', () => {
    expect(encodeDavHref([], true)).toBe('/dav/');
    expect(encodeDavHref(['文档', '2026 计划 #1.pdf'], false)).toBe(
      '/dav/%E6%96%87%E6%A1%A3/2026%20%E8%AE%A1%E5%88%92%20%231.pdf'
    );
    expect(encodeDavHref(['中文目录'], true)).toBe('/dav/%E4%B8%AD%E6%96%87%E7%9B%AE%E5%BD%95/');
  });

  it('decodes valid DAV paths and rejects traversal / malformed encoding', () => {
    expect(decodeDavPath('/dav')).toEqual([]);
    expect(decodeDavPath('/dav/')).toEqual([]);
    expect(decodeDavPath('/dav/%E4%B8%AD%E6%96%87/a%20b.txt')).toEqual(['中文', 'a b.txt']);
    expect(decodeDavPath('/dav/../etc/passwd')).toBeNull();
    expect(decodeDavPath('/dav/foo/..')).toBeNull();
    expect(decodeDavPath('/dav/.')).toBeNull();
    expect(decodeDavPath('/dav/%ZZ')).toBeNull();
    expect(decodeDavPath('/other/path')).toBeNull();
  });

  it('parses Destination header from both absolute URLs and paths', () => {
    expect(parseDavDestination('https://drive.example.com/dav/%E6%B5%8B%E8%AF%95/a.txt')).toEqual([
      '测试',
      'a.txt',
    ]);
    expect(parseDavDestination('/dav/dir/sub/')).toEqual(['dir', 'sub']);
    expect(parseDavDestination('/dav/../escape')).toBeNull();
  });

  it('builds valid PROPFIND 207 XML for allprop, propname, and selective prop', () => {
    const res = [
      {
        href: '/dav/',
        displayName: 'OpenDrive',
        isCollection: true,
        size: 0,
        mime: 'httpd/unix-directory',
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
        etag: '"dir-root-1"',
        quotaUsedBytes: 1024,
        quotaAvailableBytes: 9000,
      },
      {
        href: '/dav/a%20%26%20b.txt',
        displayName: 'a & b.txt',
        isCollection: false,
        size: 42,
        mime: 'text/plain',
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
        etag: '"etag-42"',
      },
    ];

    const allXml = buildPropfindXml(res, parsePropfindRequest(''));
    expect(allXml).toContain('xmlns:D="DAV:"');
    expect(allXml).toContain('<D:collection/>');
    expect(allXml).toContain('<D:displayname>a &amp; b.txt</D:displayname>');
    expect(allXml).toContain('<D:getcontentlength>42</D:getcontentlength>');
    expect(allXml).toContain('<D:quota-used-bytes>1024</D:quota-used-bytes>');
    expect(allXml).toContain('<D:quota-available-bytes>9000</D:quota-available-bytes>');
    expect(allXml).toContain(formatRfc1123(1700000000000));

    const selectiveReq = parsePropfindRequest(
      '<D:propfind xmlns:D="DAV:"><D:prop><D:getcontentlength/><D:customprop/></D:prop></D:propfind>'
    );
    const selXml = buildPropfindXml([res[1]!], selectiveReq);
    expect(selXml).toContain('<D:getcontentlength>42</D:getcontentlength>');
    expect(selXml).toContain('HTTP/1.1 200 OK');
    expect(selXml).toContain('<D:customprop/>');
    expect(selXml).toContain('HTTP/1.1 404 Not Found');

    const patchXml = buildProppatchXml('/dav/a.txt', '<D:propertyupdate><D:set><D:prop><D:Win32LastModifiedTime>x</D:Win32LastModifiedTime></D:prop></D:set></D:propertyupdate>');
    expect(patchXml).toContain('<D:Win32LastModifiedTime/>');
    expect(patchXml).toContain('HTTP/1.1 200 OK');

    const lockXml = buildLockXml({ token: 'urn:uuid:1234', depth: '0', timeoutSec: 3600 });
    expect(lockXml).toContain('urn:uuid:1234');
    expect(escapeXml(`<a&"b'>`)).toBe('&lt;a&amp;&quot;b&apos;&gt;');
  });
});

describe('WebDAV Basic Auth & brute-force lockout', () => {
  it('parses Basic auth header including colons and UTF-8', () => {
    const raw = 'Basic ' + btoa('opendrive:my:secret:pass');
    expect(parseBasicAuthHeader(raw)).toEqual({ username: 'opendrive', password: 'my:secret:pass' });
    expect(parseBasicAuthHeader('Bearer abc')).toBeNull();
    expect(parseBasicAuthHeader(undefined)).toBeNull();
  });

  it('enables, resets password, authenticates, and locks out after 5 failures', async () => {
    const db = createMockSettingsDb();
    const ip = '198.51.100.77';

    // Disabled by default -> 403
    const disabledRes = await authenticateWebDav(db, ip, undefined);
    expect(disabledRes.ok).toBe(false);
    if (!disabledRes.ok) expect(disabledRes.status).toBe(403);

    await updateWebDavConfig(db, { enabled: true, username: 'davuser', readOnly: false });
    const { password } = await resetWebDavPassword(db);
    expect(password.length).toBeGreaterThanOrEqual(20);

    // Missing auth -> 401
    const noAuth = await authenticateWebDav(db, ip, undefined);
    expect(noAuth.ok).toBe(false);
    if (!noAuth.ok) expect(noAuth.status).toBe(401);

    // Valid auth -> ok
    const validHeader = 'Basic ' + btoa(`davuser:${password}`);
    const okRes = await authenticateWebDav(db, ip, validHeader);
    expect(okRes.ok).toBe(true);

    // 5 wrong attempts -> 429 lockout
    const badHeader = 'Basic ' + btoa('davuser:wrong-password');
    const lockIp = '198.51.100.88';
    for (let i = 0; i < 4; i++) {
      const r = await authenticateWebDav(db, lockIp, badHeader);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.status).toBe(401);
    }
    const fifth = await authenticateWebDav(db, lockIp, badHeader);
    expect(fifth.ok).toBe(false);
    if (!fifth.ok) expect(fifth.status).toBe(429);

    // Even valid password is blocked during lockout
    const blockedValid = await authenticateWebDav(db, lockIp, validHeader);
    expect(blockedValid.ok).toBe(false);
    if (!blockedValid.ok) expect(blockedValid.status).toBe(429);
  });
});
