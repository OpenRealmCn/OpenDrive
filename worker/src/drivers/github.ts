import { normalizeUpstreamRangeStream, openChunkedDownloadStream, sliceReadableStream } from './chunkStream';
import { exactUpstreamBody, hasFixedLengthStream } from '../utils/nativeStream';
import {
  classifyDriverError,
  DriverAuthError,
  DriverError,
  DriverNotFoundError,
  parseRetryAfterHeader,
  RateLimitedError,
} from './errors';

import type { ByteRange, DriverCapabilitiesV2, DriverContext, StorageDriverV2 } from './types';

const GITHUB_DOWNLOAD_HEADER_TIMEOUT_MS = 20_000;

export const GITHUB_CAPABILITIES: DriverCapabilitiesV2 = {
  uploadMode: 'proxy-chunk',
  directUpload: false,
  directDownload: false,
  browserDirectChunkRead: false,
  rangeRead: 'native',
  defaultChunkSize: 32 * 1024 * 1024, // 32 MiB
  maxChunkSize: 90 * 1024 * 1024, // 90 MiB (CF 100 MB request cap)
  maxSingleRequestChunks: 20,
  maxChunksPerResponse: 20,
  maxObjectSize: null,
  chunked: true,
  requiresClientSha256: false,
  supportsEmptyObject: true,
  recommendedConcurrency: 2,
  chinaFriendly: false,
};

interface GitHubRelease {
  id: number;
  tag_name: string;
  assets?: Array<{ id: number; name: string; state?: string }>;
}

export class GitHubReleaseDriver implements StorageDriverV2 {
  readonly id = 'github' as const;
  readonly type = 'github' as const;
  readonly instanceId: string;
  readonly capabilities = GITHUB_CAPABILITIES;

  private readonly owner: string;
  private readonly repo: string;
  private readonly tagPrefix: string;
  private readonly assetsPerRelease: number;
  private readonly apiBase: string;
  private readonly uploadsBase: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private activeReleaseId: number | null = null;

  constructor(private readonly ctx: DriverContext) {
    this.instanceId = ctx.instance.id;
    this.owner = String(ctx.config.owner ?? '').trim();
    this.repo = String(ctx.config.repo ?? '').trim();
    this.tagPrefix = String(ctx.config.tagPrefix ?? 'opendrive').trim() || 'opendrive';
    const perRel = Number(ctx.config.assetsPerRelease ?? 900);
    this.assetsPerRelease = Number.isFinite(perRel) && perRel >= 10 && perRel <= 980 ? Math.floor(perRel) : 900;
    this.apiBase = String(ctx.config.apiBaseUrl || ctx.env.GITHUB_API_BASE || 'https://api.github.com').replace(/\/+$/, '');
    this.uploadsBase = String(
      ctx.config.uploadsBaseUrl || ctx.env.GITHUB_UPLOADS_BASE || 'https://uploads.github.com'
    ).replace(/\/+$/, '');
    this.token = ctx.secrets.token || '';
    const rawFetch = ctx.fetch;
    this.fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) => rawFetch(input, init)) as typeof fetch;
  }

  private assertConfigured(): void {
    if (!this.owner || !this.repo) {
      throw new DriverError('fatal', 'GitHub 驱动未配置 owner 或 repo');
    }
    if (!this.token) {
      throw new DriverAuthError('GitHub 驱动未配置 Token（GITHUB_DRIVE_TOKEN）');
    }
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'OpenDrive/1.4',
      ...extra,
    };
  }

  private async handleErrorResponse(res: Response, context: string): Promise<never> {
    const text = await res.text().catch(() => '');
    if (res.status === 429 || (res.status === 403 && (res.headers.get('x-ratelimit-remaining') === '0' || res.headers.get('retry-after') || /rate limit/i.test(text)))) {
      throw new RateLimitedError(parseRetryAfterHeader(res.headers, 15), `GitHub API 限流（${context}）`);
    }
    if (res.status === 401 || res.status === 403) {
      throw new DriverAuthError(`GitHub 鉴权或权限失败（${context}，HTTP ${res.status}）`, res.status);
    }
    if (res.status === 404) {
      throw new DriverNotFoundError(`GitHub 资源不存在（${context}）`);
    }
    throw new DriverError(
      res.status >= 500 ? 'transient' : 'fatal',
      `GitHub ${context} 失败（HTTP ${res.status}）: ${text.slice(0, 200)}`,
      res.status
    );
  }

  private async ensureWritableRelease(): Promise<number> {
    this.assertConfigured();
    if (this.activeReleaseId !== null) {
      return this.activeReleaseId;
    }

    const escapedPrefix = this.tagPrefix.replace(/[.*+?^$()|[\]\\{}]/g, (ch) => '\\' + ch);
    const tagRegex = new RegExp(`^${escapedPrefix}-(\\d+)$`);
    let maxSeq = 0;
    const perPage = 100;
    for (let page = 1; page <= 50; page++) {
      const res = await this.fetchImpl(
        `${this.apiBase}/repos/${this.owner}/${this.repo}/releases?per_page=${perPage}&page=${page}`,
        { headers: this.authHeaders() }
      );
      if (!res.ok) await this.handleErrorResponse(res, '列出 Releases');
      const releases = (await res.json()) as GitHubRelease[];
      if (!Array.isArray(releases) || releases.length === 0) break;

      for (const rel of releases) {
        const m = rel.tag_name.match(tagRegex);
        if (m) {
          const seq = Number(m[1]);
          if (seq > maxSeq) maxSeq = seq;
          const count = Array.isArray(rel.assets) ? rel.assets.length : 0;
          if (count < this.assetsPerRelease) {
            this.activeReleaseId = rel.id;
            return rel.id;
          }
        }
      }
      if (releases.length < perPage) break;
    }

    // Create next rotated release
    const nextTag = `${this.tagPrefix}-${String(maxSeq + 1).padStart(4, '0')}`;
    const createRes = await this.fetchImpl(
      `${this.apiBase}/repos/${this.owner}/${this.repo}/releases`,
      {
        method: 'POST',
        headers: this.authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          tag_name: nextTag,
          name: `OpenDrive Storage ${nextTag}`,
          body: 'Managed by OpenDrive storage driver.',
          draft: false,
          prerelease: false,
        }),
      }
    );
    if (!createRes.ok) await this.handleErrorResponse(createRes, '创建 Release');
    const created = (await createRes.json()) as GitHubRelease;
    this.activeReleaseId = created.id;
    return created.id;
  }

  async initUpload(input: {
    fileId: string;
    fileName: string;
    totalSize: number;
    mime: string;
    chunkSize: number;
  }) {
    this.assertConfigured();
    const releaseId = input.totalSize > 0 ? await this.ensureWritableRelease() : 0;
    return {
      storageKey: `gh:${this.owner}/${this.repo}:${input.fileId}`,
      remoteUploadId: releaseId > 0 ? String(releaseId) : undefined,
    };
  }

  async uploadChunk(input: {
    fileId: string;
    storageKey: string;
    remoteUploadId?: string;
    chunkIndex: number;
    body: ReadableStream<Uint8Array> | ArrayBuffer;
    size: number;
  }) {
    this.assertConfigured();
    let releaseId = input.remoteUploadId ? Number(input.remoteUploadId) : 0;
    if (!Number.isFinite(releaseId) || releaseId <= 0) {
      releaseId = await this.ensureWritableRelease();
    }

    // Safe asset name [A-Za-z0-9._-] to avoid GitHub rewriting
    const safeFileId = input.fileId.replace(/[^A-Za-z0-9_-]/g, '');
    let assetName = `${safeFileId}.${input.chunkIndex}.bin`;

    const doUpload = async (name: string, bodyPayload: ReadableStream<Uint8Array> | ArrayBuffer) => {
      const url = `${this.uploadsBase}/repos/${this.owner}/${this.repo}/releases/${releaseId}/assets?name=${encodeURIComponent(name)}`;
      return this.fetchImpl(url, {
        method: 'POST',
        headers: this.authHeaders({
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(input.size),
        }),
        body: bodyPayload as BodyInit,
        // @ts-expect-error duplex required by undici/Node when streaming request bodies
        duplex: bodyPayload instanceof ReadableStream ? 'half' : undefined,
      });
    };

    // If body is an ArrayBuffer we can retry once on 422 duplicate name; if stream, send directly
    let res = await doUpload(assetName, input.body);
    if (res.status === 422 && input.body instanceof ArrayBuffer) {
      // Duplicate asset or leftover starter asset -> retry with unique suffix
      assetName = `${safeFileId}.${input.chunkIndex}.${Date.now().toString(36)}.bin`;
      res = await doUpload(assetName, input.body);
    }

    if (!res.ok) await this.handleErrorResponse(res, `上传附件 ${assetName}`);
    const asset = (await res.json()) as { id: number; name: string; size?: number; state?: string };
    if (asset.state === 'starter') {
      // Clean up broken starter asset and treat as transient error
      await this.deleteAsset(String(asset.id)).catch(() => {});
      throw new DriverError('transient', 'GitHub 附件停留在 starter 状态，已清理请重试', 502);
    }

    return {
      remoteId: String(asset.id),
      remoteMeta: { releaseId, assetName: asset.name || assetName },
    };
  }

  async completeUpload(input: {
    fileId: string;
    storageKey: string;
    remoteUploadId?: string;
    parts: Array<{ partNumber: number; etag?: string }>;
    expectedSize: number;
  }) {
    return { verifiedSize: input.expectedSize };
  }

  private async deleteAsset(assetId: string): Promise<void> {
    if (!assetId) return;
    const res = await this.fetchImpl(
      `${this.apiBase}/repos/${this.owner}/${this.repo}/releases/assets/${encodeURIComponent(assetId)}`,
      { method: 'DELETE', headers: this.authHeaders() }
    );
    if (res.status === 404) return;
    if (!res.ok) await this.handleErrorResponse(res, `删除附件 ${assetId}`);
  }

  async abortUpload(input: {
    storageKey: string;
    remoteUploadId?: string;
    chunks?: Array<{ remoteId: string; remoteMeta?: string }>;
  }) {
    await this.deleteObject({ storageKey: input.storageKey, chunks: input.chunks ?? [] });
  }

  /** Fetch that fails fast with a clear error instead of hanging when GitHub / its CDN stalls. */
  private async fetchWithTimeout(url: string, init: RequestInit, label: string): Promise<Response> {
    try {
      // Only the time-to-response-headers is bounded; the body stream itself is not aborted by this timer.
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), GITHUB_DOWNLOAD_HEADER_TIMEOUT_MS);
      try {
        return await this.fetchImpl(url, { ...init, signal: ctrl.signal });
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      if (name === 'AbortError') {
        throw new DriverError('transient', label + ' 响应超时（' + GITHUB_DOWNLOAD_HEADER_TIMEOUT_MS / 1000 + ' 秒），请稍后重试', 504);
      }
      throw new DriverError('transient', label + ' 连接失败：' + (err instanceof Error ? err.message : String(err)), 502);
    }
  }

  async openDownloadStream(input: {
    file: { id: string; size: number; mime: string; storageKey: string };
    chunks: Array<{ chunkIndex: number; size: number; remoteId: string; remoteMeta?: string }>;
    range: ByteRange;
    maxChunks?: number;
  }) {
    this.assertConfigured();
    const maxChunks = Math.min(input.maxChunks ?? this.capabilities.maxChunksPerResponse, 20);

    return openChunkedDownloadStream({
      chunks: input.chunks,
      range: input.range,
      maxChunks,
      fetchSlice: async (slice) => {
        const assetUrl = `${this.apiBase}/repos/${this.owner}/${this.repo}/releases/assets/${encodeURIComponent(slice.chunk.remoteId)}`;
        const rangeHeader = `bytes=${slice.localStart}-${slice.localEnd}`;

        // Step 1: request asset API with Accept: application/octet-stream (manual redirect so we don't leak token to CDN)
        const apiRes = await this.fetchWithTimeout(assetUrl, {
          headers: this.authHeaders({
            Accept: 'application/octet-stream',
            Range: rangeHeader,
          }),
          redirect: 'manual',
        }, 'GitHub 附件接口');

        let dataRes: Response;
        if (apiRes.status === 301 || apiRes.status === 302 || apiRes.status === 303 || apiRes.status === 307 || apiRes.status === 308) {
          const location = apiRes.headers.get('location');
          if (!location) {
            throw new DriverError('transient', 'GitHub 下载重定向缺少 Location 头', 502);
          }
          // Step 2: fetch signed CDN URL with Range and WITHOUT Authorization header
          dataRes = await this.fetchWithTimeout(location, {
            headers: { Range: rangeHeader },
          }, 'GitHub 附件 CDN');
        } else {
          dataRes = apiRes;
        }

        if (!dataRes.ok && dataRes.status !== 206) {
          await this.handleErrorResponse(dataRes, `下载附件 ${slice.chunk.remoteId}`);
        }

        if (hasFixedLengthStream()) {
          return exactUpstreamBody(dataRes, slice.localStart, slice.localEnd, slice.chunk.size, sliceReadableStream);
        }
        return normalizeUpstreamRangeStream(dataRes, slice.localStart, slice.localEnd, slice.chunk.size);
      },
    });
  }

  async deleteObject(input: {
    storageKey: string;
    chunks: Array<{ remoteId: string; remoteMeta?: string }>;
  }) {
    if (!this.token || !this.owner || !this.repo) return;
    for (const chunk of input.chunks) {
      await this.deleteAsset(chunk.remoteId);
    }
  }

  async healthCheck() {
    const start = Date.now();
    try {
      this.assertConfigured();
      const res = await this.fetchImpl(
        `${this.apiBase}/repos/${this.owner}/${this.repo}`,
        { headers: this.authHeaders() }
      );
      if (!res.ok) await this.handleErrorResponse(res, '健康检查');
      const repoInfo = (await res.json()) as { private?: boolean; full_name?: string; permissions?: { push?: boolean } };
      if (repoInfo.private !== true) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          message: '安全策略拒绝：目标 GitHub 仓库必须为私有仓库（private=true），禁止使用公开仓库',
          details: { private: false, fullName: repoInfo.full_name },
        };
      }
      return {
        ok: true,
        latencyMs: Date.now() - start,
        message: `私有仓库 ${repoInfo.full_name || `${this.owner}/${this.repo}`} 连接正常`,
        details: { private: true, remainingRateLimit: res.headers.get('x-ratelimit-remaining') },
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async reportQuota() {
    return {
      usedBytes: this.ctx.instance.used_bytes_cached ?? 0,
      totalBytes: this.ctx.instance.capacity_bytes ?? 50 * 1024 * 1024 * 1024,
      source: 'estimated' as const,
    };
  }

  async signChunkReadUrls() {
    return null; // GitHub Release CDN has no CORS headers -> always proxy via Worker
  }

  classifyError(err: unknown) {
    return classifyDriverError(err);
  }
}
