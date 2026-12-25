import { TG_CHUNK_SIZE, TG_MAX_CHUNKS_PER_REQ } from '@shared/types';
import { concatNativeBodies, exactUpstreamBody, hasFixedLengthStream } from '../utils/nativeStream';
import { sliceReadableStream } from './chunkStream';
import type { Env } from '../env';
import type { ByteRange, DriverCapabilities, StorageDriver } from './types';

export class TelegramRateLimitError extends Error {
  constructor(public readonly retryAfterSec: number, message?: string) {
    super(message ?? `Telegram rate limited, retry after ${retryAfterSec}s`);
    this.name = 'TelegramRateLimitError';
  }
}

export interface BotPoolEntry {
  /** Non-secret bot identifier (numeric prefix before ':', or 'bot_<idx>' fallback). NEVER stores the token secret. */
  id: string;
  token: string;
  index: number;
}

/**
 * Extract a non-secret bot identifier from a Telegram Bot Token (<numeric_id>:<secret>).
 * Never returns the secret portion of the token.
 */
export function extractBotId(token: string, fallbackIndex = 0): string {
  const colonIdx = token.indexOf(':');
  if (colonIdx > 0) {
    const prefix = token.slice(0, colonIdx).trim();
    if (/^\d+$/.test(prefix)) {
      return prefix;
    }
  }
  return `bot_${fallbackIndex}`;
}

/**
 * Parse single TG_BOT_TOKEN + optional multi-token TG_BOT_TOKENS (comma/newline separated)
 * into a deduplicated, ordered BotPoolEntry list.
 * TG_BOT_TOKEN is always placed first when present for 100% backward compatibility.
 */
export function parseTelegramBotPool(
  env: Pick<Env, 'TG_BOT_TOKEN' | 'TG_BOT_TOKENS'>
): BotPoolEntry[] {
  const rawTokens: string[] = [];
  const primary = env.TG_BOT_TOKEN?.trim();
  if (primary) {
    rawTokens.push(primary);
  }
  const extra = env.TG_BOT_TOKENS?.trim();
  if (extra) {
    for (const part of extra.split(/[\r\n,]+/)) {
      const cleaned = part.trim();
      if (cleaned) rawTokens.push(cleaned);
    }
  }

  const seen = new Set<string>();
  const pool: BotPoolEntry[] = [];
  for (const token of rawTokens) {
    if (seen.has(token)) continue;
    seen.add(token);
    const index = pool.length;
    pool.push({
      id: extractBotId(token, index),
      token,
      index,
    });
  }
  return pool;
}

/**
 * Deterministic round-robin bot selection per chunk index.
 */
export function selectBotForChunk(pool: BotPoolEntry[], chunkIndex: number): BotPoolEntry {
  if (pool.length === 0) {
    throw new Error('Telegram bot pool is empty');
  }
  const idx = Math.abs(Math.floor(chunkIndex)) % pool.length;
  return pool[idx]!;
}

/**
 * Resolve which bot in the pool owns a previously uploaded chunk from its remote_meta.
 * Falls back to pool[0] for legacy chunks that have no bot_id/bot_index metadata.
 */
export function resolveBotForMeta(
  pool: BotPoolEntry[],
  remoteMeta?: string | Record<string, unknown> | null
): BotPoolEntry {
  if (pool.length === 0) {
    throw new Error('Telegram bot pool is empty');
  }
  if (!remoteMeta) return pool[0]!;
  let meta: { bot_id?: string; bot_index?: number } | null = null;
  if (typeof remoteMeta === 'string') {
    try {
      meta = JSON.parse(remoteMeta) as { bot_id?: string; bot_index?: number };
    } catch {
      return pool[0]!;
    }
  } else {
    meta = remoteMeta as { bot_id?: string; bot_index?: number };
  }
  if (meta?.bot_id) {
    const byId = pool.find((b) => b.id === String(meta!.bot_id));
    if (byId) return byId;
  }
  if (typeof meta?.bot_index === 'number' && Number.isInteger(meta.bot_index)) {
    if (meta.bot_index >= 0 && meta.bot_index < pool.length) {
      return pool[meta.bot_index]!;
    }
  }
  return pool[0]!;
}


export interface ChunkSlicePlan {
  chunkIndex: number;
  remoteId: string;
  remoteMeta?: string;
  chunkSize: number;
  localStart: number; // inclusive
  localEnd: number;   // inclusive
}

export interface ChunkLocalizationResult {
  slices: ChunkSlicePlan[];
  actualRange: ByteRange;
  truncated: boolean;
}

/**
 * Locate chunks intersecting `range` via O(N) prefix sums, enforcing a max
 * window of `maxChunksPerReq` chunks (default 20) to stay under Cloudflare
 * Workers' 50 subrequest limit.
 */
export function locateTelegramChunks(
  chunks: Array<{ chunkIndex: number; size: number; remoteId: string; remoteMeta?: string }>,
  range: ByteRange,
  maxChunksPerReq = TG_MAX_CHUNKS_PER_REQ
): ChunkLocalizationResult {
  const sorted = chunks.slice().sort((a, b) => a.chunkIndex - b.chunkIndex);
  const slices: ChunkSlicePlan[] = [];
  let offset = 0;
  let truncated = false;
  let actualEnd = range.end;

  for (const ch of sorted) {
    const chStart = offset;
    const chEnd = offset + ch.size - 1;
    offset += ch.size;

    if (chEnd < range.start) continue;
    if (chStart > range.end) break;

    if (slices.length >= maxChunksPerReq) {
      truncated = true;
      break;
    }

    const localStart = Math.max(0, range.start - chStart);
    const localEnd = Math.min(ch.size - 1, range.end - chStart);
    const slicePlan: ChunkSlicePlan = {
      chunkIndex: ch.chunkIndex,
      remoteId: ch.remoteId,
      chunkSize: ch.size,
      localStart,
      localEnd,
    };
    if (ch.remoteMeta !== undefined) {
      slicePlan.remoteMeta = ch.remoteMeta;
    }
    slices.push(slicePlan);
    actualEnd = chStart + localEnd;
  }

  if (slices.length === 0) {
    throw new Error('Requested byte range does not match any Telegram chunk');
  }

  return {
    slices,
    actualRange: { start: range.start, end: actualEnd },
    truncated,
  };
}

export interface FilePathCache {
  get(remoteId: string): Promise<string | null>;
  set(remoteId: string, filePath: string, ttlSec: number): Promise<void>;
  delete(remoteId: string): Promise<void>;
}

const TG_CACHE_PREFIX = 'https://tg-cache.internal/file-path/';
const TG_FILE_PATH_TTL_SEC = 1800;

export function createWorkersFilePathCache(): FilePathCache {
  return {
    async get(remoteId: string): Promise<string | null> {
      if (typeof caches === 'undefined' || !('default' in caches)) return null;
      const cache = (caches as unknown as { default: Cache }).default;
      const res = await cache.match(new Request(`${TG_CACHE_PREFIX}${encodeURIComponent(remoteId)}`));
      if (!res) return null;
      return (await res.text()) || null;
    },
    async set(remoteId: string, filePath: string, ttlSec: number): Promise<void> {
      if (typeof caches === 'undefined' || !('default' in caches)) return;
      const cache = (caches as unknown as { default: Cache }).default;
      const req = new Request(`${TG_CACHE_PREFIX}${encodeURIComponent(remoteId)}`);
      const res = new Response(filePath, {
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': `private, max-age=${ttlSec}`,
        },
      });
      await cache.put(req, res);
    },
    async delete(remoteId: string): Promise<void> {
      if (typeof caches === 'undefined' || !('default' in caches)) return;
      const cache = (caches as unknown as { default: Cache }).default;
      await cache.delete(new Request(`${TG_CACHE_PREFIX}${encodeURIComponent(remoteId)}`));
    },
  };
}

export interface TelegramDriverDeps {
  fetchFn?: typeof fetch;
  filePathCache?: FilePathCache;
}

export async function deleteTelegramMessage(
  botToken: string,
  chatId: string,
  messageId: number,
  fetchFn: typeof fetch = fetch
): Promise<void> {
  try {
    await fetchFn(`https://api.telegram.org/bot${botToken}/deleteMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, message_id: messageId }),
    });
  } catch {
    // Best-effort cleanup
  }
}

export class TelegramDriver implements StorageDriver {
  readonly id = 'telegram' as const;
  readonly capabilities: DriverCapabilities = {
    directUpload: false,
    directDownload: false,
    defaultChunkSize: TG_CHUNK_SIZE,
    maxChunkSize: TG_CHUNK_SIZE,
    maxSingleRequestChunks: TG_MAX_CHUNKS_PER_REQ,
  };

  private readonly fetchFn: typeof fetch;
  private readonly filePathCache: FilePathCache;

  constructor(private readonly env: Env, deps: TelegramDriverDeps = {}) {
    this.fetchFn = deps.fetchFn ?? fetch.bind(globalThis);
    this.filePathCache = deps.filePathCache ?? createWorkersFilePathCache();
  }

  private requireConfig(): { pool: BotPoolEntry[]; channelId: string } {
    const pool = parseTelegramBotPool(this.env);
    const channelId = this.env.TG_CHANNEL_ID?.trim();
    if (pool.length === 0 || !channelId) {
      throw new Error('Telegram driver is not configured (missing TG_BOT_TOKEN/TG_BOT_TOKENS or TG_CHANNEL_ID)');
    }
    return { pool, channelId };
  }

  async initUpload(_input: {
    fileId: string;
    fileName: string;
    totalSize: number;
    mime: string;
    chunkSize: number;
  }): Promise<{ storageKey: string }> {
    const { channelId } = this.requireConfig();
    return { storageKey: channelId };
  }

  async uploadChunk(input: {
    fileId: string;
    storageKey: string;
    chunkIndex: number;
    body: ReadableStream<Uint8Array> | ArrayBuffer;
    size: number;
  }): Promise<{ remoteId: string; remoteMeta?: Record<string, unknown> }> {
    if (input.size <= 0 || input.size > TG_CHUNK_SIZE) {
      throw new Error(`Chunk size ${input.size} exceeds Telegram 19 MiB limit (${TG_CHUNK_SIZE})`);
    }
    const { pool, channelId } = this.requireConfig();
    const bot = selectBotForChunk(pool, input.chunkIndex);
    const botToken = bot.token;
    const chatId = input.storageKey && /^-?\d+$/.test(input.storageKey) ? input.storageKey : channelId;

    const bytes =
      input.body instanceof ArrayBuffer
        ? input.body
        : await new Response(input.body).arrayBuffer();

    if (bytes.byteLength !== input.size) {
      throw new Error(`Chunk byteLength mismatch: header=${input.size}, actual=${bytes.byteLength}`);
    }

    const form = new FormData();
    form.set('chat_id', chatId);
    form.set('disable_notification', 'true');
    form.set('caption', `od:${input.fileId}:${input.chunkIndex}`);
    // Force .bin filename and application/octet-stream to prevent Telegram media compression
    const blob = new Blob([bytes], { type: 'application/octet-stream' });
    form.set('document', blob, `${input.fileId}_p${input.chunkIndex}.bin`);

    const resp = await this.fetchFn(`https://api.telegram.org/bot${botToken}/sendDocument`, {
      method: 'POST',
      body: form,
    });

    const data = (await resp.json().catch(() => null)) as {
      ok?: boolean;
      error_code?: number;
      description?: string;
      parameters?: { retry_after?: number };
      result?: {
        message_id?: number;
        chat?: { id?: number | string };
        document?: { file_id?: string; file_unique_id?: string; file_size?: number };
      };
    } | null;

    if (resp.status === 429 || data?.error_code === 429) {
      const retryAfter = Number(data?.parameters?.retry_after ?? resp.headers.get('Retry-After') ?? 5);
      throw new TelegramRateLimitError(
        Number.isFinite(retryAfter) && retryAfter > 0 ? Math.ceil(retryAfter) : 5,
        data?.description
      );
    }

    if (!resp.ok || !data?.ok || !data.result?.document?.file_id) {
      throw new Error(
        `Telegram sendDocument failed (${resp.status}): ${data?.description ?? 'unknown error'}`
      );
    }

    return {
      remoteId: data.result.document.file_id,
      remoteMeta: {
        message_id: data.result.message_id,
        chat_id: String(data.result.chat?.id ?? chatId),
        file_unique_id: data.result.document.file_unique_id,
        bot_id: bot.id,
        bot_index: bot.index,
      },
    };
  }

  async completeUpload(input: {
    fileId: string;
    storageKey: string;
    remoteUploadId?: string;
    parts: Array<{ partNumber: number; etag?: string }>;
    expectedSize: number;
  }): Promise<{ verifiedSize: number }> {
    return { verifiedSize: input.expectedSize };
  }

  async abortUpload(input: {
    storageKey: string;
    remoteUploadId?: string;
    chunks?: Array<{ remoteId: string; remoteMeta?: string }>;
  }): Promise<void> {
    if (!input.chunks?.length) return;
    await this.deleteObject({ storageKey: input.storageKey, chunks: input.chunks });
  }

  private async resolveFilePath(botToken: string, remoteId: string, forceRefresh = false): Promise<string> {
    if (!forceRefresh) {
      const cached = await this.filePathCache.get(remoteId);
      if (cached) return cached;
    } else {
      await this.filePathCache.delete(remoteId);
    }

    const resp = await this.fetchFn(
      `https://api.telegram.org/bot${botToken}/getFile?file_id=${encodeURIComponent(remoteId)}`
    );
    const data = (await resp.json().catch(() => null)) as {
      ok?: boolean;
      description?: string;
      result?: { file_path?: string };
    } | null;

    if (!resp.ok || !data?.ok || !data.result?.file_path) {
      throw new Error(
        `Telegram getFile failed (${resp.status}): ${data?.description ?? 'unknown error'}`
      );
    }

    const filePath = data.result.file_path;
    await this.filePathCache.set(remoteId, filePath, TG_FILE_PATH_TTL_SEC);
    return filePath;
  }

  private async fetchSliceResponse(
    botToken: string,
    slice: ChunkSlicePlan
  ): Promise<Response> {
    let filePath = await this.resolveFilePath(botToken, slice.remoteId, false);
    const rangeHeader = `bytes=${slice.localStart}-${slice.localEnd}`;
    let resp = await this.fetchFn(
      `https://api.telegram.org/file/bot${botToken}/${filePath}`,
      { headers: { Range: rangeHeader } }
    );

    // If cached file_path expired (404), evict cache and retry getFile once
    if (resp.status === 404) {
      await resp.body?.cancel().catch(() => {});
      filePath = await this.resolveFilePath(botToken, slice.remoteId, true);
      resp = await this.fetchFn(
        `https://api.telegram.org/file/bot${botToken}/${filePath}`,
        { headers: { Range: rangeHeader } }
      );
    }

    if (resp.status !== 200 && resp.status !== 206) {
      await resp.body?.cancel().catch(() => {});
      const retryAfter = resp.headers.get("retry-after");
      const err = new Error("Telegram file download failed (" + String(resp.status) + ") for chunk " + String(slice.chunkIndex)) as Error & { retryAfterSec?: number };
      if (resp.status === 429) {
        const sec = retryAfter ? Number(retryAfter) : 2;
        err.retryAfterSec = Number.isFinite(sec) && sec > 0 ? sec : 2;
      }
      throw err;
    }
    return resp;
  }

  async openDownloadStream(input: {
    file: { id: string; size: number; mime: string; storageKey: string };
    chunks: Array<{ chunkIndex: number; size: number; remoteId: string; remoteMeta?: string }>;
    range: ByteRange;
    maxChunks?: number;
  }): Promise<{
    stream: ReadableStream<Uint8Array>;
    actualRange: ByteRange;
  }> {
    const { pool } = this.requireConfig();
    const { slices, actualRange } = locateTelegramChunks(
      input.chunks,
      input.range,
      input.maxChunks ?? TG_MAX_CHUNKS_PER_REQ
    );

    if (hasFixedLengthStream()) {
      const expectedBytes = actualRange.end - actualRange.start + 1;
      const stream = concatNativeBodies({
        expectedBytes,
        count: slices.length,
        openBody: async (index) => {
          const slice = slices[index]!;
          const sliceBot = resolveBotForMeta(pool, slice.remoteMeta);
          const resp = await this.fetchSliceResponse(sliceBot.token, slice);
          return exactUpstreamBody(
            resp,
            slice.localStart,
            slice.localEnd,
            slice.chunkSize,
            sliceReadableStream
          );
        },
      });
      return { stream, actualRange };
    }

    let sliceCursor = 0;
    let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let activeSkipRemaining = 0;
    let activeEmitRemaining = 0;

    const closeActiveReader = async () => {
      if (activeReader) {
        const r = activeReader;
        activeReader = null;
        await r.cancel().catch(() => {});
      }
    };

    const openNextSlice = async (): Promise<boolean> => {
      await closeActiveReader();
      if (sliceCursor >= slices.length) return false;
      const slice = slices[sliceCursor++]!;
      const sliceBot = resolveBotForMeta(pool, slice.remoteMeta);
      const resp = await this.fetchSliceResponse(sliceBot.token, slice);
      if (!resp.body) {
        throw new Error(`Empty response body for Telegram chunk ${slice.chunkIndex}`);
      }
      activeReader = resp.body.getReader();
      const needed = slice.localEnd - slice.localStart + 1;
      if (resp.status === 206) {
        activeSkipRemaining = 0;
        activeEmitRemaining = needed;
      } else {
        // Upstream ignored Range and returned 200: stream-discard leading bytes
        activeSkipRemaining = slice.localStart;
        activeEmitRemaining = needed;
      }
      return true;
    };

    const stream = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        try {
          while (true) {
            if (!activeReader) {
              const hasNext = await openNextSlice();
              if (!hasNext) {
                controller.close();
                return;
              }
            }

            const { done, value } = await activeReader!.read();
            if (done) {
              await closeActiveReader();
              if (activeEmitRemaining > 0 || activeSkipRemaining > 0) {
                throw new Error(
                  'Telegram chunk ended early: ' + activeEmitRemaining + ' bytes still expected'
                );
              }
              continue;
            }
            if (!value || value.byteLength === 0) continue;

            let view = value;
            if (activeSkipRemaining > 0) {
              if (view.byteLength <= activeSkipRemaining) {
                activeSkipRemaining -= view.byteLength;
                continue;
              }
              view = view.subarray(activeSkipRemaining);
              activeSkipRemaining = 0;
            }

            if (activeEmitRemaining <= 0) {
              await closeActiveReader();
              continue;
            }

            if (view.byteLength > activeEmitRemaining) {
              const out = view.subarray(0, activeEmitRemaining);
              activeEmitRemaining = 0;
              controller.enqueue(out);
              await closeActiveReader();
              return;
            }

            activeEmitRemaining -= view.byteLength;
            controller.enqueue(view);
            if (activeEmitRemaining === 0) {
              await closeActiveReader();
            }
            return;
          }
        } catch (err) {
          await closeActiveReader();
          controller.error(err);
        }
      },
      cancel: async () => {
        await closeActiveReader();
      },
    });

    return { stream, actualRange };
  }

  async deleteObject(input: {
    storageKey: string;
    chunks: Array<{ remoteId: string; remoteMeta?: string }>;
  }): Promise<void> {
    const pool = parseTelegramBotPool(this.env);
    if (pool.length === 0) return;
    for (const ch of input.chunks) {
      if (!ch.remoteMeta) continue;
      try {
        const meta = JSON.parse(ch.remoteMeta) as {
          message_id?: number;
          chat_id?: string;
          bot_id?: string;
          bot_index?: number;
        };
        const chatId = meta.chat_id || input.storageKey || this.env.TG_CHANNEL_ID;
        if (chatId && typeof meta.message_id === 'number') {
          const bot = resolveBotForMeta(pool, meta);
          await deleteTelegramMessage(bot.token, chatId, meta.message_id, this.fetchFn);
        }
      } catch {
        // Ignore malformed meta
      }
    }
  }
}
