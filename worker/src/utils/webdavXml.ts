export interface DavResource {
  href: string;
  displayName: string;
  isCollection: boolean;
  size: number;
  mime: string;
  createdAt: number;
  updatedAt: number;
  etag: string;
  quotaUsedBytes?: number;
  quotaAvailableBytes?: number;
}

export type PropfindRequest =
  | { kind: 'allprop' }
  | { kind: 'propname' }
  | { kind: 'prop'; names: Set<string> };

export function escapeXml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function formatRfc1123(ms: number): string {
  return new Date(ms).toUTCString();
}

export function formatIso8601(ms: number): string {
  return new Date(ms).toISOString();
}

/**
 * Encode a single WebDAV path segment per RFC 3986 (safe for Chinese, spaces, #, ?, %).
 */
export function encodeDavSegment(segment: string): string {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase()
  );
}

/**
 * Build a WebDAV href starting with /dav/ (collections always end with /).
 */
export function encodeDavHref(segments: string[], isCollection: boolean, prefix = '/dav'): string {
  const cleanPrefix = prefix.replace(/\/+$/, '');
  if (segments.length === 0) {
    return `${cleanPrefix}/`;
  }
  const encoded = segments.map(encodeDavSegment).join('/');
  return isCollection ? `${cleanPrefix}/${encoded}/` : `${cleanPrefix}/${encoded}`;
}

/**
 * Decode a /dav/... pathname into validated path segments.
 * Returns null if path is malformed or contains path traversal segments.
 */
export function decodeDavPath(pathname: string, prefix = '/dav'): string[] | null {
  const cleanPrefix = prefix.replace(/\/+$/, '');
  if (pathname !== cleanPrefix && !pathname.startsWith(cleanPrefix + '/')) {
    return null;
  }
  const rest = pathname.slice(cleanPrefix.length);
  const rawParts = rest.split('/').filter((p) => p.length > 0);
  const segments: string[] = [];
  for (const raw of rawParts) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (
      !decoded ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes('\0')
    ) {
      return null;
    }
    segments.push(decoded);
  }
  return segments;
}

/**
 * Parse a Destination header (absolute URL or root-relative path) into DAV segments.
 */
export function parseDavDestination(destHeader: string | undefined, prefix = '/dav'): string[] | null {
  if (!destHeader || !destHeader.trim()) return null;
  const trimmed = destHeader.trim();
  let pathname: string;
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    try {
      pathname = new URL(trimmed).pathname;
    } catch {
      return null;
    }
  } else if (trimmed.startsWith('/')) {
    pathname = trimmed.split('?')[0] ?? trimmed;
  } else {
    return null;
  }
  return decodeDavPath(pathname, prefix);
}

/**
 * Lightweight parser for PROPFIND XML body.
 */
export function parsePropfindRequest(xml: string): PropfindRequest {
  const trimmed = xml.trim();
  if (!trimmed) return { kind: 'allprop' };
  if (/<(?:[A-Za-z0-9_-]+:)?propname\b/i.test(trimmed)) {
    return { kind: 'propname' };
  }
  if (/<(?:[A-Za-z0-9_-]+:)?allprop\b/i.test(trimmed)) {
    return { kind: 'allprop' };
  }
  const propMatch = /<(?:[A-Za-z0-9_-]+:)?prop\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?prop>/i.exec(
    trimmed
  );
  if (!propMatch) {
    return { kind: 'allprop' };
  }
  const inner = propMatch[1] ?? '';
  const names = new Set<string>();
  const tagRegex = /<(?:[A-Za-z0-9_-]+:)?([A-Za-z0-9_-]+)(?:\s[^>]*)?\/?>/g;
  let m: RegExpExecArray | null;
  while ((m = tagRegex.exec(inner)) !== null) {
    const localName = m[1];
    if (localName && !localName.startsWith('/')) {
      names.add(localName.toLowerCase());
    }
  }
  if (names.size === 0) return { kind: 'allprop' };
  return { kind: 'prop', names };
}

function buildResourcePropsXml(res: DavResource, req: PropfindRequest): string {
  const knownProps: Record<string, string> = {
    displayname: `<D:displayname>${escapeXml(res.displayName)}</D:displayname>`,
    resourcetype: res.isCollection ? '<D:resourcetype><D:collection/></D:resourcetype>' : '<D:resourcetype/>',
    getlastmodified: `<D:getlastmodified>${formatRfc1123(res.updatedAt)}</D:getlastmodified>`,
    creationdate: `<D:creationdate>${formatIso8601(res.createdAt)}</D:creationdate>`,
    getetag: `<D:getetag>${escapeXml(res.etag)}</D:getetag>`,
    supportedlock:
      '<D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock>',
  };

  if (!res.isCollection) {
    knownProps.getcontentlength = `<D:getcontentlength>${res.size}</D:getcontentlength>`;
    knownProps.getcontenttype = `<D:getcontenttype>${escapeXml(res.mime || 'application/octet-stream')}</D:getcontenttype>`;
  } else {
    if (res.quotaUsedBytes !== undefined) {
      knownProps['quota-used-bytes'] = `<D:quota-used-bytes>${res.quotaUsedBytes}</D:quota-used-bytes>`;
    }
    if (res.quotaAvailableBytes !== undefined) {
      knownProps['quota-available-bytes'] = `<D:quota-available-bytes>${res.quotaAvailableBytes}</D:quota-available-bytes>`;
    }
  }

  if (req.kind === 'propname') {
    const emptyTags = Object.keys(knownProps)
      .map((k) => `<D:${k}/>`)
      .join('');
    return `<D:propstat><D:prop>${emptyTags}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>`;
  }

  if (req.kind === 'allprop') {
    const allTags = Object.values(knownProps).join('');
    return `<D:propstat><D:prop>${allTags}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>`;
  }

  const found: string[] = [];
  const missing: string[] = [];
  for (const name of req.names) {
    if (Object.prototype.hasOwnProperty.call(knownProps, name)) {
      found.push(knownProps[name]!);
    } else {
      missing.push(`<D:${escapeXml(name)}/>`);
    }
  }

  let out = '';
  if (found.length > 0) {
    out += `<D:propstat><D:prop>${found.join('')}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>`;
  }
  if (missing.length > 0) {
    out += `<D:propstat><D:prop>${missing.join('')}</D:prop><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat>`;
  }
  return out;
}

export function buildPropfindXml(resources: DavResource[], req: PropfindRequest): string {
  const items = resources
    .map(
      (res) =>
        `<D:response><D:href>${escapeXml(res.href)}</D:href>${buildResourcePropsXml(res, req)}</D:response>`
    )
    .join('');
  return `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${items}</D:multistatus>`;
}

export function buildProppatchXml(href: string, requestXml: string): string {
  const names = new Set<string>();
  const propBlocks = requestXml.matchAll(
    /<(?:[A-Za-z0-9_-]+:)?prop\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?prop>/gi
  );
  for (const block of propBlocks) {
    const inner = block[1] ?? '';
    const tagRegex = /<(?:[A-Za-z0-9_-]+:)?([A-Za-z0-9_-]+)(?:\s[^>]*)?\/?>/g;
    let m: RegExpExecArray | null;
    while ((m = tagRegex.exec(inner)) !== null) {
      if (m[1]) names.add(m[1]);
    }
  }
  const propsXml =
    names.size > 0
      ? Array.from(names)
          .map((n) => `<D:${escapeXml(n)}/>`)
          .join('')
      : '<D:displayname/>';

  return `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>${escapeXml(
    href
  )}</D:href><D:propstat><D:prop>${propsXml}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`;
}

export function buildLockXml(input: {
  token: string;
  depth: string;
  timeoutSec: number;
  owner?: string;
}): string {
  const ownerXml = input.owner
    ? `<D:owner>${escapeXml(input.owner)}</D:owner>`
    : '<D:owner><D:href>opendrive</D:href></D:owner>';
  return `<?xml version="1.0" encoding="utf-8"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock><D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>${escapeXml(
    input.depth
  )}</D:depth>${ownerXml}<D:timeout>Second-${input.timeoutSec}</D:timeout><D:locktoken><D:href>${escapeXml(
    input.token
  )}</D:href></D:locktoken></D:activelock></D:lockdiscovery></D:prop>`;
}
