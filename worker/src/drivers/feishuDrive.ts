import { normalizeUpstreamRangeStream, openChunkedDownloadStream, sliceReadableStream } from './chunkStream';
import { exactUpstreamBody, hasFixedLengthStream } from '../utils/nativeStream';
import {
  classifyDriverError,
  DriverAuthError,
  DriverError,
  DriverNotFoundError,
  DriverQuotaError,
  parseRetryAfterHeader,
  RateLimitedError,
} from './errors';
import { adler32Decimal, buildMultipartFormBody, readBodyToBytes } from './helpers';
import type { ByteRange, DriverCapabilitiesV2, DriverContext, StorageDriverV2 } from './types';

export const FEISHU_PART_SIZE = 4 * 1024 * 1024; // 4 MiB fixed Feishu Drive part size

export const FEISHU_DRIVE_CAPABILITIES: DriverCapabilitiesV2 = {
  uploadMode: 'proxy-chunk',
  directUpload: false,
  directDownload: false,
  browserDirectChunkRead: false,
  rangeRead: 'native',
  defaultChunkSize: 16 * 1024 * 1024, // 16 MiB OpenDrive chunk (uploaded as 4 x 4 MiB Feishu parts)
  maxChunkSize: 40 * 1024 * 1024, // 40 MiB (10 Feishu parts, safely within Worker subrequest/memory budgets)
  maxSingleRequestChunks: 20,
  maxChunksPerResponse: 20,
  maxObjectSize: null,
  chunked: true,
  requiresClientSha256: false,
  supportsEmptyObject: true,
  recommendedConcurrency: 1, // Feishu Drive upload API is capped at 5 QPS
  chinaFriendly: true,
};

const tokenCache = new Map<string, { token: string; expiresAt: number }>();
const subfolderCache = new Map<string, string>();

// Simple 5 QPS pacer per instance (minimum 210ms spacing between upload_part calls)
const lastRequestAt = new Map<string, number>();

async function paceFeishuRequest(key: string, minIntervalMs = 210): Promise<void> {
  const prev = lastRequestAt.get(key) ?? 0;
  const now = Date.now();
  const wait = prev + minIntervalMs - now;
  if (wait > 0 && wait < 5000) {
    await new Promise((r) => setTimeout(r, wait));
  }
  lastRequestAt.set(key, Date.now());
}

export class FeishuDriveDriver implements StorageDriverV2 {
  readonly id = 'feishu_drive' as const;
  readonly type = 'feishu_drive' as const;
  readonly instanceId: string;
  readonly capabilities = FEISHU_DRIVE_CAPABILITIES;

  private readonly folderToken: string;
  private readonly apiBase: string;
  private readonly appId: string;
  private readonly appSecret: string;
  private readonly fetchImpl: typeof fetch;
  private readonly paceMs: number;

  constructor(private readonly ctx: DriverContext) {
    this.instanceId = ctx.instance.id;
    this.folderToken = String(ctx.config.folderToken ?? '').trim();
    this.apiBase = String(
      ctx.config.apiBaseUrl || ctx.env.FEISHU_API_BASE || 'https://open.feishu.cn'
    ).replace(/\/+$/, '');
    this.appId = ctx.secrets.appId || '';
    this.appSecret = ctx.secrets.appSecret || '';
    const rawFetch = ctx.fetch;
    this.fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) => rawFetch(input, init)) as typeof fetch;
    // Allow disabling artificial pacing in unit tests against local mocks
    this.paceMs = this.apiBase.includes('127.0.0.1') || this.apiBase.includes('localhost') ? 0 : 210;
  }

  private assertConfigured(): void {
    if (!this.folderToken) {
      throw new DriverError('fatal', '飞书云空间驱动未配置目标文件夹 folderToken');
    }
    if (!this.appId || !this.appSecret) {
      throw new DriverAuthError('飞书云空间驱动未配置 FEISHU_APP_ID / FEISHU_APP_SECRET');
    }
  }

  private handleFeishuCode(code: number | undefined, msg: string | undefined, res: Response, context: string): void {
    if (res.status === 429 || code === 99991400) {
      throw new RateLimitedError(parseRetryAfterHeader(res.headers, 5), `飞书接口限流（${context}）`);
    }
    if (code === 1061101 || code === 1061061) {
      throw new DriverQuotaError(`飞书云空间容量已满（${code}: ${msg || ''}）`);
    }
    if (code === 1061043) {
      throw new DriverError('fatal', `飞书文件大小超限（${code}: ${msg || ''}）`, 413);
    }
    if (res.status === 401 || res.status === 403 || code === 99991663 || code === 99991668) {
      tokenCache.delete(`${this.apiBase}:${this.appId}`);
      throw new DriverAuthError(`飞书鉴权失败（${context}，${code ?? res.status}: ${msg || ''}）`, res.status || 401);
    }
    if (res.status === 404 || code === 1061007) {
      throw new DriverNotFoundError(`飞书文件或目录不存在（${context}）`);
    }
    if (!res.ok || (code !== undefined && code !== 0)) {
      throw new DriverError(
        res.status >= 500 ? 'transient' : 'fatal',
        `飞书 ${context} 失败（HTTP ${res.status}, code ${code ?? 'n/a'}）: ${msg || ''}`,
        res.status
      );
    }
  }

  private async getTenantAccessToken(): Promise<string> {
    this.assertConfigured();
    const cacheKey = `${this.apiBase}:${this.appId}`;
    const cached = tokenCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now() + 60_000) {
      return cached.token;
    }

    const res = await this.fetchImpl(`${this.apiBase}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ app_id: this.appId, app_secret: this.appSecret }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      code?: number;
      msg?: string;
      tenant_access_token?: string;
      expire?: number;
    };
    this.handleFeishuCode(data.code, data.msg, res, '获取 tenant_access_token');
    if (!data.tenant_access_token) {
      throw new DriverAuthError('飞书未返回 tenant_access_token');
    }
    const ttlSec = Math.max(300, (data.expire ?? 7200) - 300);
    tokenCache.set(cacheKey, {
      token: data.tenant_access_token,
      expiresAt: Date.now() + ttlSec * 1000,
    });
    return data.tenant_access_token;
  }

  /**
   * Shards uploads into yyyy-mm subfolders under folderToken to stay well below
   * Feishu's 1500 items per folder limit.
   */
  private async ensureMonthlySubfolder(token: string): Promise<string> {
    const now = new Date();
    const monthName = `opendrive-${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    const cacheKey = `${this.apiBase}:${this.folderToken}:${monthName}`;
    const cached = subfolderCache.get(cacheKey);
    if (cached) return cached;

    // Check if subfolder already exists
    const listRes = await this.fetchImpl(
      `${this.apiBase}/open-apis/drive/v1/files?folder_token=${encodeURIComponent(this.folderToken)}&page_size=200`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (listRes.ok) {
      const listData = (await listRes.json().catch(() => ({}))) as {
        code?: number;
        data?: { files?: Array<{ token: string; name: string; type: string }> };
      };
      const existing = listData.data?.files?.find((f) => f.type === 'folder' && f.name === monthName);
      if (existing?.token) {
        subfolderCache.set(cacheKey, existing.token);
        return existing.token;
      }
    }

    // Create monthly subfolder; fall back to root folderToken if create_folder is not supported
    const createRes = await this.fetchImpl(`${this.apiBase}/open-apis/drive/v1/files/create_folder`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({ name: monthName, folder_token: this.folderToken }),
    });
    if (createRes.ok) {
      const createData = (await createRes.json().catch(() => ({}))) as {
        code?: number;
        data?: { token?: string };
      };
      if (createData.code === 0 && createData.data?.token) {
        subfolderCache.set(cacheKey, createData.data.token);
        return createData.data.token;
      }
    }

    return this.folderToken;
  }

  async initUpload(input: { fileId: string }) {
    this.assertConfigured();
    return {
      storageKey: `feishu:${this.folderToken}:${input.fileId}`,
    };
  }

  async uploadChunk(input: {
    fileId: string;
    storageKey: string;
    chunkIndex: number;
    body: ReadableStream<Uint8Array> | ArrayBuffer;
    size: number;
  }) {
    const token = await this.getTenantAccessToken();
    const parentNode = await this.ensureMonthlySubfolder(token);
    const bytes = await readBodyToBytes(input.body);
    const fileName = `${input.fileId}.${input.chunkIndex}.bin`;

    // Step 1: upload_prepare
    if (this.paceMs > 0) await paceFeishuRequest(this.instanceId, this.paceMs);
    const prepRes = await this.fetchImpl(`${this.apiBase}/open-apis/drive/v1/files/upload_prepare`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({
        file_name: fileName,
        parent_type: 'explorer',
        parent_node: parentNode,
        size: bytes.byteLength,
      }),
    });
    const prepData = (await prepRes.json().catch(() => ({}))) as {
      code?: number;
      msg?: string;
      data?: { upload_id?: string; block_size?: number; block_num?: number };
    };
    this.handleFeishuCode(prepData.code, prepData.msg, prepRes, 'upload_prepare');

    const uploadId = prepData.data?.upload_id;
    const blockSize = prepData.data?.block_size || FEISHU_PART_SIZE;
    const blockNum = prepData.data?.block_num || Math.max(1, Math.ceil(bytes.byteLength / blockSize));
    if (!uploadId) {
      throw new DriverError('transient', '飞书 upload_prepare 未返回 upload_id', 502);
    }

    // Step 2: upload_part (4 MiB parts sequentially to obey 5 QPS limit)
    for (let seq = 0; seq < blockNum; seq++) {
      if (this.paceMs > 0) await paceFeishuRequest(this.instanceId, this.paceMs);
      const start = seq * blockSize;
      const end = Math.min(bytes.byteLength, start + blockSize);
      const partBytes = bytes.subarray(start, end);
      const checksum = adler32Decimal(partBytes);

      const { body, contentType } = buildMultipartFormBody(
        [
          { name: 'upload_id', value: uploadId },
          { name: 'seq', value: String(seq) },
          { name: 'size', value: String(partBytes.byteLength) },
          { name: 'checksum', value: checksum },
        ],
        {
          name: 'file',
          filename: fileName,
          contentType: 'application/octet-stream',
          bytes: partBytes,
        }
      );

      const partRes = await this.fetchImpl(`${this.apiBase}/open-apis/drive/v1/files/upload_part`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': contentType,
          'Content-Length': String(body.byteLength),
        },
        body: body as unknown as BodyInit,
      });
      const partData = (await partRes.json().catch(() => ({}))) as { code?: number; msg?: string };
      this.handleFeishuCode(partData.code, partData.msg, partRes, `upload_part seq=${seq}`);
    }

    // Step 3: upload_finish
    if (this.paceMs > 0) await paceFeishuRequest(this.instanceId, this.paceMs);
    const finRes = await this.fetchImpl(`${this.apiBase}/open-apis/drive/v1/files/upload_finish`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({
        upload_id: uploadId,
        block_num: blockNum,
      }),
    });
    const finData = (await finRes.json().catch(() => ({}))) as {
      code?: number;
      msg?: string;
      data?: { file_token?: string };
    };
    this.handleFeishuCode(finData.code, finData.msg, finRes, 'upload_finish');

    const fileToken = finData.data?.file_token;
    if (!fileToken) {
      throw new DriverError('transient', '飞书 upload_finish 未返回 file_token', 502);
    }

    return {
      remoteId: fileToken,
      remoteMeta: { parentNode, fileName, blockNum },
    };
  }

  async completeUpload(input: { expectedSize: number }) {
    return { verifiedSize: input.expectedSize };
  }

  async abortUpload(input: { chunks?: Array<{ remoteId: string; remoteMeta?: string }> }) {
    await this.deleteObject({ storageKey: '', chunks: input.chunks ?? [] });
  }

  async openDownloadStream(input: {
    file: { id: string; size: number; mime: string; storageKey: string };
    chunks: Array<{ chunkIndex: number; size: number; remoteId: string; remoteMeta?: string }>;
    range: ByteRange;
    maxChunks?: number;
  }) {
    const token = await this.getTenantAccessToken();
    const maxChunks = Math.min(input.maxChunks ?? this.capabilities.maxChunksPerResponse, 20);

    return openChunkedDownloadStream({
      chunks: input.chunks,
      range: input.range,
      maxChunks,
      fetchSlice: async (slice) => {
        await paceFeishuRequest(this.appId);
        const dlUrl = `${this.apiBase}/open-apis/drive/v1/files/${encodeURIComponent(slice.chunk.remoteId)}/download`;
        const rangeHeader = `bytes=${slice.localStart}-${slice.localEnd}`;
        const firstRes = await this.fetchImpl(dlUrl, {
          headers: {
            Authorization: `Bearer ${token}`,
            Range: rangeHeader,
          },
          redirect: 'manual',
        });
        let dataRes = firstRes;
        if (firstRes.status >= 300 && firstRes.status < 400) {
          const location = firstRes.headers.get('location');
          if (!location) {
            throw new DriverError('transient', '飞书下载重定向缺少 Location 头', 502);
          }
          const targetUrl = new URL(location, dlUrl).toString();
          const sameOrigin = new URL(targetUrl).origin === new URL(this.apiBase).origin;
          dataRes = await this.fetchImpl(targetUrl, {
            headers: sameOrigin
              ? { Authorization: `Bearer ${token}`, Range: rangeHeader }
              : { Range: rangeHeader },
          });
        }
        if (!dataRes.ok && dataRes.status !== 206) {
          const data = (await dataRes.json().catch(() => ({}))) as { code?: number; msg?: string };
          this.handleFeishuCode(data.code, data.msg, dataRes, `下载分片 ${slice.chunk.remoteId}`);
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
    if (!this.appId || !this.appSecret || input.chunks.length === 0) return;
    const token = await this.getTenantAccessToken();
    for (const ch of input.chunks) {
      await paceFeishuRequest(this.appId);
      const delUrl = `${this.apiBase}/open-apis/drive/v1/files/${encodeURIComponent(ch.remoteId)}?type=file`;
      const res = await this.fetchImpl(delUrl, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.status === 404) continue;
      const data = (await res.json().catch(() => ({}))) as { code?: number; msg?: string };
      if (data.code === 1061007) continue;
      this.handleFeishuCode(data.code, data.msg, res, `删除文件 ${ch.remoteId}`);
    }
  }

  async healthCheck() {
    const start = Date.now();
    try {
      const token = await this.getTenantAccessToken();
      const res = await this.fetchImpl(
        `${this.apiBase}/open-apis/drive/v1/files?folder_token=${encodeURIComponent(this.folderToken)}&page_size=1`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      const data = (await res.json().catch(() => ({}))) as { code?: number; msg?: string };
      this.handleFeishuCode(data.code, data.msg, res, '健康检查');
      return {
        ok: true,
        latencyMs: Date.now() - start,
        message: '飞书云空间文件夹连接正常',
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
      totalBytes: this.ctx.instance.capacity_bytes ?? null,
      source: 'estimated' as const,
    };
  }

  async signChunkReadUrls() {
    return null; // Feishu download requires Authorization header -> always proxy via Worker
  }

  classifyError(err: unknown) {
    return classifyDriverError(err);
  }
}
