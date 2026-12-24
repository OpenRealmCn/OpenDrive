import { R2_DEFAULT_CHUNK_SIZE, TG_CHUNK_SIZE, TG_MAX_CHUNKS_PER_REQ } from '@shared/types';
import { isTruthyEnv } from '../env';
import { getEffectiveR2Limits, getR2UsedBytes } from '../utils/quota';
import { classifyDriverError } from './errors';
import { R2Driver } from './r2';
import { parseTelegramBotPool, TelegramDriver } from './telegram';
import type { ChunkRecord, DriverCapabilitiesV2, DriverContext, StorageDriverV2 } from './types';

export function buildR2Capabilities(isLocal: boolean): DriverCapabilitiesV2 {
  return {
    uploadMode: isLocal ? 'proxy-chunk' : 'direct-multipart',
    directUpload: !isLocal,
    directDownload: !isLocal,
    browserDirectChunkRead: !isLocal,
    rangeRead: 'native',
    defaultChunkSize: R2_DEFAULT_CHUNK_SIZE,
    maxChunkSize: 100 * 1024 * 1024,
    maxSingleRequestChunks: 1,
    maxChunksPerResponse: 1,
    maxObjectSize: null,
    chunked: false,
    requiresClientSha256: false,
    supportsEmptyObject: true,
    recommendedConcurrency: isLocal ? 4 : 3,
    chinaFriendly: isLocal,
  };
}

export const TELEGRAM_CAPABILITIES_V2: DriverCapabilitiesV2 = {
  uploadMode: 'proxy-chunk',
  directUpload: false,
  directDownload: false,
  browserDirectChunkRead: false,
  rangeRead: 'native',
  defaultChunkSize: TG_CHUNK_SIZE,
  maxChunkSize: TG_CHUNK_SIZE,
  maxSingleRequestChunks: TG_MAX_CHUNKS_PER_REQ,
  maxChunksPerResponse: TG_MAX_CHUNKS_PER_REQ,
  maxObjectSize: null,
  chunked: true,
  requiresClientSha256: false,
  supportsEmptyObject: true,
  recommendedConcurrency: 3,
  chinaFriendly: false,
};

export class R2DriverV2 implements StorageDriverV2 {
  readonly id: 'r2' | 'local';
  readonly type: 'r2' | 'local';
  readonly instanceId: string;
  readonly capabilities: DriverCapabilitiesV2;
  private readonly inner: R2Driver;
  private readonly isLocal: boolean;

  constructor(private readonly ctx: DriverContext, forceLocal = false) {
    this.isLocal = forceLocal || ctx.instance.type === 'local' || isTruthyEnv(ctx.env.LOCAL_STORAGE);
    this.id = this.isLocal ? 'local' : 'r2';
    this.type = this.id;
    this.instanceId = ctx.instance.id;
    this.capabilities = buildR2Capabilities(this.isLocal);
    this.inner = new R2Driver(ctx.env);
  }

  initUpload: StorageDriverV2['initUpload'] = (input) => this.inner.initUpload(input);
  signUploadParts: NonNullable<StorageDriverV2['signUploadParts']> = (input) =>
    this.inner.signUploadParts(input);
  uploadChunk: NonNullable<StorageDriverV2['uploadChunk']> = (input) =>
    this.inner.uploadChunk(input);
  completeUpload: StorageDriverV2['completeUpload'] = (input) => this.inner.completeUpload(input);
  abortUpload: StorageDriverV2['abortUpload'] = (input) => this.inner.abortUpload(input);
  getPresignedDownloadUrl: NonNullable<StorageDriverV2['getPresignedDownloadUrl']> = (input) =>
    this.inner.getPresignedDownloadUrl(input);
  openDownloadStream: StorageDriverV2['openDownloadStream'] = (input) =>
    this.inner.openDownloadStream(input);
  deleteObject: StorageDriverV2['deleteObject'] = (input) => this.inner.deleteObject(input);

  async healthCheck() {
    const start = Date.now();
    try {
      if (!this.ctx.env.R2_BUCKET) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          message: this.isLocal ? '本地存储目录未初始化' : 'R2_BUCKET 绑定未配置',
        };
      }
      await this.ctx.env.R2_BUCKET.list({ limit: 1 });
      return {
        ok: true,
        latencyMs: Date.now() - start,
        message: this.isLocal ? '本地磁盘存储正常' : 'Cloudflare R2 存储桶连接正常',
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
    const [usedBytes, limits] = await Promise.all([
      getR2UsedBytes(this.ctx.env.DB).catch(() => this.ctx.instance.used_bytes_cached ?? 0),
      getEffectiveR2Limits(this.ctx.env).catch(() => ({
        softLimitBytes: 8.5 * 1024 * 1024 * 1024,
        hardLimitBytes: 9.5 * 1024 * 1024 * 1024,
      })),
    ]);
    return {
      usedBytes,
      totalBytes: this.ctx.instance.capacity_bytes ?? (this.isLocal ? null : limits.hardLimitBytes),
      source: 'estimated' as const,
    };
  }

  async signChunkReadUrls(input: {
    file: { id: string; name: string; size: number; mime: string; storageKey: string };
    chunks: ChunkRecord[];
    expiresInSec: number;
  }) {
    if (this.isLocal) return null;
    if (
      !this.ctx.env.R2_ACCOUNT_ID?.trim() ||
      !this.ctx.env.R2_ACCESS_KEY_ID?.trim() ||
      !this.ctx.env.R2_SECRET_ACCESS_KEY?.trim()
    ) {
      return null;
    }
    const url = await this.inner.getPresignedDownloadUrl({
      storageKey: input.file.storageKey,
      fileName: input.file.name,
      mime: input.file.mime,
      expiresInSec: input.expiresInSec,
    });
    const expiresAt = Date.now() + input.expiresInSec * 1000;
    return [{ chunkIndex: 0, url, expiresAt }];
  }

  classifyError(err: unknown) {
    return classifyDriverError(err);
  }
}

export class TelegramDriverV2 implements StorageDriverV2 {
  readonly id = 'telegram' as const;
  readonly type = 'telegram' as const;
  readonly instanceId: string;
  readonly capabilities = TELEGRAM_CAPABILITIES_V2;
  private readonly inner: TelegramDriver;

  constructor(private readonly ctx: DriverContext) {
    this.instanceId = ctx.instance.id;
    // Allow per-instance channelId / botToken overrides while defaulting to env
    const channelId = String(ctx.config.channelId || ctx.env.TG_CHANNEL_ID || '').trim();
    const effectiveEnv = {
      ...ctx.env,
      TG_CHANNEL_ID: channelId,
      ...(ctx.secrets.botToken ? { TG_BOT_TOKEN: ctx.secrets.botToken } : {}),
      ...(ctx.secrets.botTokens ? { TG_BOT_TOKENS: ctx.secrets.botTokens } : {}),
    };
    this.inner = new TelegramDriver(effectiveEnv);
  }

  initUpload: StorageDriverV2['initUpload'] = (input) => this.inner.initUpload(input);
  uploadChunk: NonNullable<StorageDriverV2['uploadChunk']> = (input) =>
    this.inner.uploadChunk(input);
  completeUpload: StorageDriverV2['completeUpload'] = (input) => this.inner.completeUpload(input);
  abortUpload: StorageDriverV2['abortUpload'] = (input) => this.inner.abortUpload(input);
  openDownloadStream: StorageDriverV2['openDownloadStream'] = (input) =>
    this.inner.openDownloadStream(input);
  deleteObject: StorageDriverV2['deleteObject'] = (input) => this.inner.deleteObject(input);

  async healthCheck() {
    const start = Date.now();
    try {
      const pool = parseTelegramBotPool(this.ctx.env);
      const token = this.ctx.secrets.botToken || pool[0]?.token;
      const channelId = String(this.ctx.config.channelId || this.ctx.env.TG_CHANNEL_ID || '').trim();
      if (!token || !channelId) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          message: 'Telegram 未配置 TG_BOT_TOKEN 或 TG_CHANNEL_ID',
        };
      }
      const apiBase = (this.ctx.env.TG_API_BASE || 'https://api.telegram.org').replace(/\/+$/, '');
      const res = await this.ctx.fetch(`${apiBase}/bot${token}/getChat?chat_id=${encodeURIComponent(channelId)}`);
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string };
      if (!res.ok || !data.ok) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          message: `Telegram 频道检查失败: ${data.description || `HTTP ${res.status}`}`,
        };
      }
      return {
        ok: true,
        latencyMs: Date.now() - start,
        message: `Telegram 频道连接正常（${Math.max(1, pool.length)} 个 Bot）`,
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
    // SECURITY: Telegram file URLs contain the Bot Token -> NEVER expose to browser!
    return null;
  }

  classifyError(err: unknown) {
    return classifyDriverError(err);
  }
}
