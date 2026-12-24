export type SsrfValidationResult = {
  ok: true;
  url: URL;
} | {
  ok: false;
  reason: string;
};

function parseIpv4Octets(hostname: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!m) return null;
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] as const;
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return [octets[0], octets[1], octets[2], octets[3]];
}

export function isPrivateIpv4(octets: [number, number, number, number]): boolean {
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24, 192.0.2.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmark)
  if (a >= 224) return true; // multicast & reserved (224.0.0.0/4, 240.0.0.0/4)
  return false;
}

export function isPrivateIpv6(rawHost: string): boolean {
  const host = rawHost.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === '::' || host === '::1' || host === '0:0:0:0:0:0:0:0' || host === '0:0:0:0:0:0:0:1') {
    return true;
  }
  // IPv4-mapped IPv6: ::ffff:127.0.0.1 or ::ffff:7f00:0001
  if (host.startsWith('::ffff:')) {
    const tail = host.slice('::ffff:'.length);
    const v4 = parseIpv4Octets(tail);
    if (v4) return isPrivateIpv4(v4);
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1]!, 16);
      const lo = parseInt(hexMatch[2]!, 16);
      return isPrivateIpv4([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
    }
    return true;
  }
  // Unique local (fc00::/7 -> fc.. or fd..), link-local (fe80::/10 -> fe8..feb), multicast (ff..)
  if (/^(fc|fd|fe[89ab]|ff)/i.test(host)) {
    return true;
  }
  return false;
}

export function validateOfflineUrl(
  rawUrl: string,
  opts?: { allowPrivateHosts?: boolean }
): { ok: true; url: URL } | { ok: false; reason: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, reason: 'URL 不能为空' };
  }
  if (trimmed.length > 2048) {
    return { ok: false, reason: 'URL 长度超过限制（最大 2048 字符）' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: '无效的 URL 格式' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: '仅支持 http:// 或 https:// 协议' };
  }

  if (opts?.allowPrivateHosts) {
    return { ok: true, url: parsed };
  }

  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host) {
    return { ok: false, reason: '缺少有效的主机名' };
  }

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.home.arpa') ||
    host === 'metadata' ||
    host === 'metadata.google.internal'
  ) {
    return { ok: false, reason: '出于安全原因禁止访问本地或内网地址' };
  }

  // IPv6 literal
  if (host.startsWith('[') || host.includes(':')) {
    if (isPrivateIpv6(host)) {
      return { ok: false, reason: '出于安全原因禁止访问内网或保留 IPv6 地址' };
    }
    return { ok: true, url: parsed };
  }

  // IPv4 literal (WHATWG URL normalizes hex/octal/decimal IPv4 into dotted-quad)
  const v4 = parseIpv4Octets(host);
  if (v4) {
    if (isPrivateIpv4(v4)) {
      return { ok: false, reason: '出于安全原因禁止访问私有、回环或保留 IPv4 地址' };
    }
    return { ok: true, url: parsed };
  }

  // Require at least one dot for public hostnames
  if (!host.includes('.')) {
    return { ok: false, reason: '出于安全原因禁止访问单标签内网主机名' };
  }

  return { ok: true, url: parsed };
}
