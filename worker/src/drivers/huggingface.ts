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
import { readBodyToBytes, sha256Hex } from './helpers';
import type { ByteRange, ChunkRecord, DriverCapabilitiesV2, DriverContext, StorageDriverV2 } from './types';

export const HF_CAPABILITIES: DriverCapabilitiesV2 = {
  uploadMode: 'proxy-chunk',
  directUpload: false,
  directDownload: false,
  browserDirectChunkRead: false,
  rangeRead: 'native',
  defaultChunkSize: 32 * 1024 * 1024, // 32 MiB
  maxChunkSize: 90 * 1024 * 1024, // 90 MiB
  maxSingleRequestChunks: 20,
  maxChunksPerResponse: 20,
  maxObjectSize: null,
  chunked: true,
  requiresClientSha256: true,
  supportsEmptyObject: true,
  recommendedConcurrency: 2,
  chinaFriendly: false,
};

interface HfLfsBatchResponse {
  transfer?: string;
  objects?: Array<{
    oid: string;
    size: number;
    error?: { code: number; message: string };
    actions?: {
      upload?: {
        href: string;
        header?: Record<string, string>;
      };
      verify?: {
        href: string;
        header?: Record<string, string>;
      };
    };
  }>;
}

export class HuggingFaceDriver implements StorageDriverV2 {
  readonly id = 'huggingface' as const;
  readonly type = 'huggingface' as const;
  readonly instanceId: string;
  readonly capabilities = HF_CAPABILITIES;

  private readonly repo: string;
  private readonly revision: string;
  private readonly pathPrefix: string;
  private readonly apiBase: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly ctx: DriverContext) {
    this.instanceId = ctx.instance.id;
    this.repo = String(ctx.config.repo ?? '').trim().replace(/^\/+|\/+$/g, '');
    this.revision = String(ctx.config.revision ?? 'main').trim() || 'main';
    this.pathPrefix = String(ctx.config.pathPrefix ?? 'f').trim().replace(/^\/+|\/+$/g, '') || 'f';
    this.apiBase = String(ctx.config.apiBaseUrl || ctx.env.HF_API_BASE || 'https://huggingface.co').replace(/\/+$/, '');
    this.token = ctx.secrets.token || '';
    const rawFetch = ctx.fetch;
    this.fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) => rawFetch(input, init)) as typeof fetch;
  }

  private assertConfigured(): void {
    if (!this.repo || !this.repo.includes('/')) {
      throw new DriverError('fatal', 'Hugging Face 驱动未配置有效的 repo（格式：owner/dataset）');
    }
    if (!this.token) {
      throw new DriverAuthError('Hugging Face 驱动未配置 Token（HF_TOKEN）');
    }
  }

  private async handleErrorResponse(res: Response, context: string): Promise<never> {
    const text = await res.text().catch(() => '');
    if (res.status === 429) {
      throw new RateLimitedError(parseRetryAfterHeader(res.headers, 15), `Hugging Face 限流（${context}）`);
    }
    if (res.status === 401 || res.status === 403) {
      throw new DriverAuthError(`Hugging Face 鉴权或权限失败（${context}，HTTP ${res.status}）`, res.status);
    }
    if (res.status === 404) {
      throw new DriverNotFoundError(`Hugging Face 资源不存在（${context}）`);
    }
    throw new DriverError(
      res.status >= 500 ? 'transient' : 'fatal',
      `Hugging Face ${context} 失败（HTTP ${res.status}）: ${text.slice(0, 200)}`,
      res.status
    );
  }

  async initUpload(input: {
    fileId: string;
    fileName: string;
    totalSize: number;
    mime: string;
    chunkSize: number;
  }) {
    this.assertConfigured();
    return {
      storageKey: `hf:${this.repo}:${input.fileId}`,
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

    // Step 1: LFS batch negotiation
    const batchUrl = `${this.apiBase}/datasets/${this.repo}.git/info/lfs/objects/batch`;
    const batchRes = await this.fetchImpl(batchUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: 'application/vnd.git-lfs+json',
        'Content-Type': 'application/vnd.git-lfs+json',
      },
      body: JSON.stringify({
        operation: 'upload',
        transfers: ['basic', 'multipart'],
        hash_algo: 'sha256',
        objects: [{ oid, size: input.size }],
      }),
    });
    if (!batchRes.ok) await this.handleErrorResponse(batchRes, 'LFS batch');
    const batch = (await batchRes.json()) as HfLfsBatchResponse;
    const obj = batch.objects?.[0];
    if (!obj) {
      throw new DriverError('transient', 'Hugging Face LFS batch 返回空对象列表', 502);
    }
    if (obj.error) {
      throw new DriverError('fatal', `Hugging Face LFS 错误 (${obj.error.code}): ${obj.error.message}`, obj.error.code);
    }

    // Step 2: Upload LFS object if not already deduplicated on HF
    const uploadAction = obj.actions?.upload;
    if (uploadAction?.href) {
      if (batch.transfer === 'multipart' && uploadAction.header) {
        // Multipart LFS upload: header keys are 1-based part numbers -> presigned URLs
        const chunkSizeHeader = Number(uploadAction.header.chunk_size || 0);
        const partEntries = Object.entries(uploadAction.header)
          .filter(([k]) => /^\d+$/.test(k))
          .sort((a, b) => Number(a[0]) - Number(b[0]));

        if (partEntries.length > 0 && chunkSizeHeader > 0) {
          const fullBytes = uploadBody instanceof Uint8Array ? uploadBody : await readBodyToBytes(uploadBody);
          const completedParts: Array<{ partNumber: number; etag: string }> = [];
          for (const [partNumStr, partUrl] of partEntries) {
            const partNum = Number(partNumStr);
            const start = (partNum - 1) * chunkSizeHeader;
            const end = Math.min(fullBytes.byteLength, start + chunkSizeHeader);
            const partBytes = fullBytes.subarray(start, end);
            const putRes = await this.fetchImpl(partUrl, {
              method: 'PUT',
              headers: { 'Content-Length': String(partBytes.byteLength) },
              body: partBytes as unknown as BodyInit,
            });
            if (!putRes.ok) await this.handleErrorResponse(putRes, `LFS multipart 分片 ${partNum}`);
            const etag = (putRes.headers.get('etag') || '').replace(/^"|"$/g, '').trim();
            if (!etag) {
              throw new DriverError('transient', `Hugging Face LFS multipart 分片 ${partNum} 响应缺少 ETag`, 502);
            }
            completedParts.push({ partNumber: partNum, etag });
          }
          // Complete multipart
          const completeRes = await this.fetchImpl(uploadAction.href, {
            method: 'POST',
            headers: {
              Accept: 'application/vnd.git-lfs+json',
              'Content-Type': 'application/vnd.git-lfs+json',
            },
            body: JSON.stringify({ oid, parts: completedParts }),
          });
          if (!completeRes.ok) await this.handleErrorResponse(completeRes, 'LFS multipart 完成');
        }
      } else {
        // Basic single PUT
        const putHeaders: Record<string, string> = {
          ...(uploadAction.header ?? {}),
          'Content-Length': String(input.size),
        };
        const putRes = await this.fetchImpl(uploadAction.href, {
          method: 'PUT',
          headers: putHeaders,
          body: uploadBody as BodyInit,
          // @ts-expect-error duplex for streaming bodies in Node
          duplex: uploadBody instanceof ReadableStream ? 'half' : undefined,
        });
        if (!putRes.ok) await this.handleErrorResponse(putRes, 'LFS PUT');
      }
    }

    // Optional verify action
    if (obj.actions?.verify?.href) {
      const verifyRes = await this.fetchImpl(obj.actions.verify.href, {
        method: 'POST',
        headers: {
          ...(obj.actions.verify.header ?? {}),
          Accept: 'application/vnd.git-lfs+json',
          'Content-Type': 'application/vnd.git-lfs+json',
        },
        body: JSON.stringify({ oid, size: input.size }),
      });
      if (!verifyRes.ok) await this.handleErrorResponse(verifyRes, 'LFS verify');
    }

    const remotePath = `${this.pathPrefix}/${input.fileId}/${input.chunkIndex}.bin`;
    return {
      remoteId: remotePath,
      remoteMeta: { oid, size: input.size, committed: false },
    };
  }

  /**
   * Batches all chunks of a file into a single NDJSON commit on Hugging Face.
   */
  async finalizeChunks(input: { fileId: string; storageKey: string; chunks: ChunkRecord[] }): Promise<ChunkRecord[]> {
    this.assertConfigured();
    if (input.chunks.length === 0) return [];

    const sorted = [...input.chunks].sort((a, b) => a.chunkIndex - b.chunkIndex);
    const lines: string[] = [
      JSON.stringify({
        key: 'header',
        value: { summary: `opendrive upload ${input.fileId} (${sorted.length} chunks)` },
      }),
    ];

    for (const ch of sorted) {
      let oid = ch.sha256 || '';
      if (!oid && ch.remoteMeta) {
        try {
          const parsed = JSON.parse(ch.remoteMeta) as { oid?: string };
          if (parsed.oid) oid = parsed.oid;
        } catch {
          // ignore
        }
      }
      if (!oid) {
        throw new DriverError('fatal', `Hugging Face 分片 ${ch.chunkIndex} 缺少 SHA-256 oid`);
      }
      lines.push(
        JSON.stringify({
          key: 'lfsFile',
          value: {
            path: ch.remoteId,
            algo: 'sha256',
            oid,
            size: ch.size,
          },
        })
      );
    }

    const commitUrl = `${this.apiBase}/api/datasets/${this.repo}/commit/${encodeURIComponent(this.revision)}`;
    const res = await this.fetchImpl(commitUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/x-ndjson',
      },
      body: lines.join('\n') + '\n',
    });
    if (!res.ok) await this.handleErrorResponse(res, 'commit');
    const commitData = (await res.json().catch(() => ({}))) as { commitOid?: string };

    return sorted.map((ch) => ({
      ...ch,
      remoteMeta: JSON.stringify({
        ...(ch.remoteMeta ? (() => { try { return JSON.parse(ch.remoteMeta); } catch { return {}; } })() : {}),
        committed: true,
        commitOid: commitData.commitOid,
      }),
    }));
  }

  async completeUpload(input: { expectedSize: number }) {
    return { verifiedSize: input.expectedSize };
  }

  async abortUpload() {
    // Uncommitted LFS objects are not referenced by any commit and are GC'd by HF automatically.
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
        const resolveUrl = `${this.apiBase}/datasets/${this.repo}/resolve/${encodeURIComponent(this.revision)}/${slice.chunk.remoteId}`;
        const rangeHeader = `bytes=${slice.localStart}-${slice.localEnd}`;

        // Step 1: resolve with token (manual redirect so we don't send HF token to external CDN)
        const firstRes = await this.fetchImpl(resolveUrl, {
          headers: {
            Authorization: `Bearer ${this.token}`,
            Range: rangeHeader,
          },
          redirect: 'manual',
        });

        let dataRes: Response;
        if (firstRes.status === 301 || firstRes.status === 302 || firstRes.status === 303 || firstRes.status === 307 || firstRes.status === 308) {
          const location = firstRes.headers.get('location');
          if (!location) {
            throw new DriverError('transient', 'Hugging Face 下载重定向缺少 Location 头', 502);
          }
          const targetUrl = new URL(location, resolveUrl).toString();
          const sameHost = new URL(targetUrl).origin === new URL(this.apiBase).origin;
          dataRes = await this.fetchImpl(targetUrl, {
            headers: sameHost
              ? { Authorization: `Bearer ${this.token}`, Range: rangeHeader }
              : { Range: rangeHeader },
          });
        } else {
          dataRes = firstRes;
        }

        if (!dataRes.ok && dataRes.status !== 206) {
          await this.handleErrorResponse(dataRes, `下载分片 ${slice.chunk.remoteId}`);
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
    if (!this.token || !this.repo || input.chunks.length === 0) return;
    const lines = [
      JSON.stringify({
        key: 'header',
        value: { summary: `opendrive delete (${input.chunks.length} chunks)` },
      }),
      ...input.chunks.map((ch) =>
        JSON.stringify({
          key: 'deletedFile',
          value: { path: ch.remoteId },
        })
      ),
    ];
    const commitUrl = `${this.apiBase}/api/datasets/${this.repo}/commit/${encodeURIComponent(this.revision)}`;
    const res = await this.fetchImpl(commitUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/x-ndjson',
      },
      body: lines.join('\n') + '\n',
    });
    if (res.status === 404) return;
    if (!res.ok) await this.handleErrorResponse(res, '删除文件 commit');
  }

  async healthCheck() {
    const start = Date.now();
    try {
      this.assertConfigured();
      const res = await this.fetchImpl(`${this.apiBase}/api/datasets/${this.repo}`, {
        headers: { Authorization: `Bearer ${this.token}` },
      });
      if (!res.ok) await this.handleErrorResponse(res, '健康检查');
      const info = (await res.json()) as { id?: string; private?: boolean };
      if (info.private !== true) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          message: '安全策略拒绝：目标 Hugging Face 数据集必须设为 Private（私有）',
          details: { private: false, id: info.id },
        };
      }
      return {
        ok: true,
        latencyMs: Date.now() - start,
        message: `私有数据集 ${info.id || this.repo} 连接正常`,
        details: { private: true },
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
      totalBytes: this.ctx.instance.capacity_bytes ?? 90 * 1024 * 1024 * 1024, // 90 GiB soft default (100 GB free private)
      source: 'estimated' as const,
    };
  }

  async signChunkReadUrls() {
    // Private repo CDN CORS/TTL not yet live-verified with real private token; proxy via Worker for safety.
    return null;
  }

  classifyError(err: unknown) {
    return classifyDriverError(err);
  }
}
