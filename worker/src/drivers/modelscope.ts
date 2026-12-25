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
import { bytesToBase64, readBodyToBytes, sha256Hex } from './helpers';
import type { ByteRange, ChunkRecord, DriverCapabilitiesV2, DriverContext, StorageDriverV2 } from './types';

export const MODELSCOPE_CAPABILITIES: DriverCapabilitiesV2 = {
  uploadMode: 'proxy-chunk',
  directUpload: false,
  directDownload: false,
  browserDirectChunkRead: false,
  rangeRead: 'native',
  defaultChunkSize: 16 * 1024 * 1024, // 16 MiB
  maxChunkSize: 90 * 1024 * 1024, // 90 MiB
  maxSingleRequestChunks: 20,
  maxChunksPerResponse: 20,
  maxObjectSize: null,
  chunked: true,
  requiresClientSha256: true,
  supportsEmptyObject: true,
  recommendedConcurrency: 2,
  chinaFriendly: true,
};

const MODELSCOPE_LFS_THRESHOLD = 5 * 1024 * 1024; // 5 MiB

interface MsLfsBatchResponse {
  objects?: Array<{
    oid: string;
    size: number;
    error?: { code: number; message: string };
    actions?: {
      upload?: {
        href: string;
        header?: Record<string, string>;
      };
    };
  }>;
}

export class ModelScopeDriver implements StorageDriverV2 {
  readonly id = 'modelscope' as const;
  readonly type = 'modelscope' as const;
  readonly instanceId: string;
  readonly capabilities = MODELSCOPE_CAPABILITIES;

  private readonly repo: string;
  private readonly revision: string;
  private readonly pathPrefix: string;
  private readonly apiBase: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly ctx: DriverContext) {
    this.instanceId = ctx.instance.id;
    this.repo = String(ctx.config.repo ?? '').trim().replace(/^\/+|\/+$/g, '');
    this.revision = String(ctx.config.revision ?? 'master').trim() || 'master';
    this.pathPrefix = String(ctx.config.pathPrefix ?? 'f').trim().replace(/^\/+|\/+$/g, '') || 'f';
    this.apiBase = String(
      ctx.config.apiBaseUrl || ctx.env.MODELSCOPE_API_BASE || 'https://www.modelscope.cn'
    ).replace(/\/+$/, '');
    this.token = ctx.secrets.token || '';
    const rawFetch = ctx.fetch;
    this.fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) => rawFetch(input, init)) as typeof fetch;
  }

  private assertConfigured(): void {
    if (!this.repo || !this.repo.includes('/')) {
      throw new DriverError('fatal', 'ModelScope 驱动未配置有效的 repo（格式：owner/dataset）');
    }
    if (!this.token) {
      throw new DriverAuthError('ModelScope 驱动未配置访问令牌（MODELSCOPE_TOKEN）');
    }
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      Cookie: `m_session_id=${this.token}`,
      ...extra,
    };
  }

  private async handleErrorResponse(res: Response, context: string): Promise<never> {
    const text = await res.text().catch(() => '');
    if (res.status === 429) {
      throw new RateLimitedError(parseRetryAfterHeader(res.headers, 15), `ModelScope 限流（${context}）`);
    }
    if (res.status === 401 || res.status === 403) {
      throw new DriverAuthError(`ModelScope 鉴权失败（${context}，HTTP ${res.status}）`, res.status);
    }
    if (res.status === 404) {
      throw new DriverNotFoundError(`ModelScope 资源不存在（${context}）`);
    }
    throw new DriverError(
      res.status >= 500 ? 'transient' : 'fatal',
      `ModelScope ${context} 失败（HTTP ${res.status}）: ${text.slice(0, 200)}`,
      res.status
    );
  }

  async initUpload(input: { fileId: string }) {
    this.assertConfigured();
    return {
      storageKey: `ms:${this.repo}:${input.fileId}`,
    };
  }

  async uploadChunk(input: {
    fileId: string;
    storageKey: string;
    chunkIndex: number;
    body: ReadableStream<Uint8Array> | ArrayBuffer;
    size: number;
    sha256?: string;
  }) {
    this.assertConfigured();

    let oid = input.sha256?.trim().toLowerCase() || '';
    let uploadBody: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array = input.body;
    if (!/^[a-f0-9]{64}$/.test(oid)) {
      const bytes = await readBodyToBytes(input.body);
      oid = await sha256Hex(bytes);
      uploadBody = bytes;
    }

    const remotePath = `${this.pathPrefix}/${input.fileId}/${input.chunkIndex}.bin`;

    // Try LFS batch upload (works for all chunks > 5 MiB and also tested for smaller chunks)
    const batchUrl = `${this.apiBase}/api/v1/repos/datasets/${this.repo}/info/lfs/objects/batch`;
    const batchRes = await this.fetchImpl(batchUrl, {
      method: 'POST',
      headers: this.authHeaders({
        Accept: 'application/vnd.git-lfs+json',
        'Content-Type': 'application/vnd.git-lfs+json',
      }),
      body: JSON.stringify({
        operation: 'upload',
        objects: [{ oid, size: input.size }],
      }),
    });

    if (!batchRes.ok) {
      // Fallback: if server rejects small tail chunk for LFS (<= 5 MiB), store inline base64 for commit
      if (batchRes.status === 400 && input.size <= MODELSCOPE_LFS_THRESHOLD) {
        const bytes = uploadBody instanceof Uint8Array ? uploadBody : await readBodyToBytes(uploadBody);
        return {
          remoteId: remotePath,
          remoteMeta: {
            oid,
            size: input.size,
            mode: 'inline',
            inlineBase64: bytesToBase64(bytes),
            committed: false,
          },
        };
      }
      await this.handleErrorResponse(batchRes, 'LFS batch');
    }

    const batch = (await batchRes.json()) as MsLfsBatchResponse;
    const obj = batch.objects?.[0];
    if (obj?.error) {
      throw new DriverError('fatal', `ModelScope LFS 错误 (${obj.error.code}): ${obj.error.message}`, obj.error.code);
    }

    const uploadAction = obj?.actions?.upload;
    if (uploadAction?.href) {
      let sameOrigin = false;
      try {
        sameOrigin = new URL(uploadAction.href, this.apiBase).origin === new URL(this.apiBase).origin;
      } catch {
        sameOrigin = false;
      }
      const baseHeaders: Record<string, string> = {
        ...(uploadAction.header ?? {}),
        'Content-Length': String(input.size),
      };
      const putHeaders = sameOrigin ? this.authHeaders(baseHeaders) : baseHeaders;
      const putRes = await this.fetchImpl(uploadAction.href, {
        method: 'PUT',
        headers: putHeaders,
        body: uploadBody as BodyInit,
        // @ts-expect-error duplex for streaming bodies in Node
        duplex: uploadBody instanceof ReadableStream ? 'half' : undefined,
      });
      if (!putRes.ok) await this.handleErrorResponse(putRes, 'LFS PUT');
    }

    return {
      remoteId: remotePath,
      remoteMeta: { oid, size: input.size, mode: 'lfs', committed: false },
    };
  }

  async finalizeChunks(input: { fileId: string; storageKey: string; chunks: ChunkRecord[] }): Promise<ChunkRecord[]> {
    this.assertConfigured();
    if (input.chunks.length === 0) return [];

    const sorted = [...input.chunks].sort((a, b) => a.chunkIndex - b.chunkIndex);
    const actions: Array<Record<string, unknown>> = [];

    for (const ch of sorted) {
      let meta: { oid?: string; mode?: string; inlineBase64?: string } = {};
      if (ch.remoteMeta) {
        try {
          meta = JSON.parse(ch.remoteMeta) as typeof meta;
        } catch {
          // ignore
        }
      }
      const oid = ch.sha256 || meta.oid || '';
      if (meta.mode === 'inline' && meta.inlineBase64) {
        actions.push({
          action: 'create',
          path: ch.remoteId,
          encoding: 'base64',
          content: meta.inlineBase64,
        });
      } else {
        actions.push({
          action: 'create',
          path: ch.remoteId,
          type: 'lfs',
          size: ch.size,
          sha256: oid,
        });
      }
    }

    const commitUrl = `${this.apiBase}/api/v1/repos/datasets/${this.repo}/commit/${encodeURIComponent(this.revision)}`;
    const res = await this.fetchImpl(commitUrl, {
      method: 'POST',
      headers: this.authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        commit_message: `opendrive upload ${input.fileId} (${sorted.length} chunks)`,
        actions,
      }),
    });
    if (!res.ok) await this.handleErrorResponse(res, 'commit');

    return sorted.map((ch) => ({
      ...ch,
      remoteMeta: JSON.stringify({
        oid: ch.sha256 || undefined,
        size: ch.size,
        committed: true,
      }),
    }));
  }

  async completeUpload(input: { expectedSize: number }) {
    return { verifiedSize: input.expectedSize };
  }

  async abortUpload() {
    // Uncommitted LFS blobs are not linked to repo history.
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
        const qs = new URLSearchParams({
          Revision: this.revision,
          FilePath: slice.chunk.remoteId,
        });
        const dlUrl = `${this.apiBase}/api/v1/datasets/${this.repo}/repo?${qs.toString()}`;
        const rangeHeader = `bytes=${slice.localStart}-${slice.localEnd}`;
        const firstRes = await this.fetchImpl(dlUrl, {
          headers: this.authHeaders({ Range: rangeHeader }),
          redirect: 'manual',
        });
        let dataRes = firstRes;
        if (firstRes.status >= 300 && firstRes.status < 400) {
          const location = firstRes.headers.get('location');
          if (!location) {
            throw new DriverError('transient', 'ModelScope 下载重定向缺少 Location 头', 502);
          }
          const targetUrl = new URL(location, dlUrl).toString();
          const sameOrigin = new URL(targetUrl).origin === new URL(this.apiBase).origin;
          dataRes = await this.fetchImpl(targetUrl, {
            headers: sameOrigin ? this.authHeaders({ Range: rangeHeader }) : { Range: rangeHeader },
          });
        }
        if (!dataRes.ok && dataRes.status !== 206) {
          await this.handleErrorResponse(dataRes, `下载分片 ${slice.chunk.remoteId}`);
        }
        // normalizeUpstreamRangeStream handles ModelScope's non-standard HTTP 200 with exact Content-Length!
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
    if (!this.token || !this.repo || input.chunks.length === 0) return;
    for (const ch of input.chunks) {
      const qs = new URLSearchParams({ FilePath: ch.remoteId });
      const delUrl = `${this.apiBase}/api/v1/datasets/${this.repo}/repo?${qs.toString()}`;
      const res = await this.fetchImpl(delUrl, {
        method: 'DELETE',
        headers: this.authHeaders(),
      });
      if (res.status === 404) continue;
      if (!res.ok) await this.handleErrorResponse(res, `删除分片 ${ch.remoteId}`);
    }
  }

  async healthCheck() {
    const start = Date.now();
    try {
      this.assertConfigured();
      const res = await this.fetchImpl(`${this.apiBase}/api/v1/datasets/${this.repo}`, {
        headers: this.authHeaders(),
      });
      if (!res.ok) await this.handleErrorResponse(res, '健康检查');
      const data = (await res.json()) as { Code?: number; Message?: string; Data?: { Name?: string; Visibility?: number } };
      if (data.Code !== undefined && data.Code !== 200) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          message: `ModelScope 返回错误码 ${data.Code}: ${data.Message || '未知错误'}`,
        };
      }
      return {
        ok: true,
        latencyMs: Date.now() - start,
        message: `ModelScope 数据集 ${this.repo} 连接正常`,
        details: { visibility: data.Data?.Visibility },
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
    return null; // ModelScope API has no CORS -> always proxy via Worker
  }

  classifyError(err: unknown) {
    return classifyDriverError(err);
  }
}
