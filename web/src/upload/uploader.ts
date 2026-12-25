import {
  DEFAULT_UPLOAD_CONFIG,
  R2_MAX_SIGN_PARTS,
  recommendedProxyUploadConcurrency,
  type DriverId,
  type FileItem,
  type UploadConfig,
  type UploadDriverChoice,
} from '@shared/types';
import { API_BASE, api, ApiClientError } from '../api/client';
import { uploadChoiceFields } from '../components/UploadChoiceSelect';
import { hashBlobInWorker, hashFileInWorker } from './hasher';
import {
  computeBackoffMs,
  RateLimitCoordinator,
  runConcurrentChunkPool,
  type ChunkUploadOutcome,
} from './scheduler';

export interface UploadTaskState {
  localId: string;
  fileName: string;
  totalSize: number;
  uploadedBytes: number;
  driver: DriverId | UploadDriverChoice;
  sessionId?: string;
  status: 'pending' | 'hashing' | 'uploading' | 'paused' | 'done' | 'error' | 'canceled';
  hashPercent?: number;
  instant?: boolean;
  message?: string;
  result?: FileItem;
}

interface PersistedUploadSession {
  sessionId: string;
  fileId: string;
  driver: DriverId;
  mode: 'direct-single' | 'direct-multipart' | 'proxy-chunk';
  chunkSize: number;
  chunkCount: number;
  recommendedConcurrency?: number;
  uploadedChunkIndices?: number[];
  expiresAt: number;
  r2Parts: Array<{ partNumber: number; etag: string }>;
}

class StallTimeoutError extends Error {
  constructor(sec: number) {
    super(`上传超过 ${sec}s 无进度，已中断准备重试`);
    this.name = 'StallTimeoutError';
  }
}

class OfflinePauseError extends Error {
  constructor() {
    super('网络已断开');
    this.name = 'OfflinePauseError';
  }
}

function resumeKey(file: File, folderId: string | null): string {
  return `od_resume:${folderId ?? 'root'}:${file.name}:${file.size}:${file.lastModified}`;
}

function loadPersistedSession(key: string): PersistedUploadSession | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PersistedUploadSession;
    if (parsed.expiresAt <= Date.now() + 30_000) {
      localStorage.removeItem(key);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function savePersistedSession(key: string, session: PersistedUploadSession): void {
  try {
    localStorage.setItem(key, JSON.stringify(session));
  } catch {
    // Ignore storage errors
  }
}

function clearPersistedSession(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // Ignore
  }
}

export function clearUploadResumeKey(file: File, folderId: string | null): void {
  clearPersistedSession(resumeKey(file, folderId));
}

export function getPersistedSessionId(file: File, folderId: string | null): string | null {
  return loadPersistedSession(resumeKey(file, folderId))?.sessionId ?? null;
}

async function computeSha256Hex(buf: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buf);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

function isBrowserOnline(): boolean {
  if (typeof navigator === 'undefined') return true;
  return navigator.onLine !== false;
}

function waitForBrowserOnline(signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    if (isBrowserOnline()) {
      resolve();
      return;
    }
    const onOnline = () => {
      cleanup();
      resolve();
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const cleanup = () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', onOnline);
      }
      signal?.removeEventListener('abort', onAbort);
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('online', onOnline, { once: true });
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = window.setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        window.clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
      },
      { once: true }
    );
  });
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

function putBlobWithProgress(
  url: string,
  blob: Blob,
  onProgress: (loaded: number) => void,
  stallTimeoutSec: number,
  signal?: AbortSignal
): Promise<{ etag: string }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    if (!isBrowserOnline()) {
      reject(new OfflinePauseError());
      return;
    }

    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url, true);

    let abortReason: 'signal' | 'stall' | 'offline' | null = null;
    let lastLoaded = -1;
    let stallTimer: number | undefined;

    const resetStallTimer = (timeoutMs: number) => {
      if (stallTimer !== undefined) window.clearTimeout(stallTimer);
      stallTimer = window.setTimeout(() => {
        abortReason = 'stall';
        xhr.abort();
      }, timeoutMs);
    };

    const onAbort = () => {
      abortReason = 'signal';
      xhr.abort();
    };
    const onOffline = () => {
      abortReason = 'offline';
      xhr.abort();
    };

    const cleanup = () => {
      if (stallTimer !== undefined) {
        window.clearTimeout(stallTimer);
        stallTimer = undefined;
      }
      signal?.removeEventListener('abort', onAbort);
      if (typeof window !== 'undefined') {
        window.removeEventListener('offline', onOffline);
      }
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    if (typeof window !== 'undefined') {
      window.addEventListener('offline', onOffline, { once: true });
    }
    resetStallTimer(stallTimeoutSec * 1000);

    xhr.upload.onprogress = (ev) => {
      if (ev.loaded > lastLoaded) {
        lastLoaded = ev.loaded;
        resetStallTimer(stallTimeoutSec * 1000);
      }
      if (ev.lengthComputable) onProgress(ev.loaded);
    };
    xhr.upload.onload = () => {
      resetStallTimer(Math.max(stallTimeoutSec * 2, 120) * 1000);
    };
    xhr.onload = () => {
      cleanup();
      if (xhr.status >= 200 && xhr.status < 300) {
        const etag = (xhr.getResponseHeader('ETag') || '').replace(/^"|"$/g, '');
        onProgress(blob.size);
        resolve({ etag });
      } else {
        reject(new Error(`直传 R2 失败 (HTTP ${xhr.status})`));
      }
    };
    xhr.onerror = () => {
      cleanup();
      if (!isBrowserOnline()) {
        reject(new OfflinePauseError());
      } else {
        reject(new Error('直传 R2 网络异常'));
      }
    };
    xhr.onabort = () => {
      cleanup();
      if (abortReason === 'stall') {
        reject(new StallTimeoutError(stallTimeoutSec));
      } else if (abortReason === 'offline') {
        reject(new OfflinePauseError());
      } else {
        reject(new DOMException('Aborted', 'AbortError'));
      }
    };
    xhr.send(blob);
  });
}

interface ChunkPutResponse {
  status: number;
  retryAfter: string | null;
  bodyText: string;
}

/**
 * Mode 3 (Telegram / Local proxy-chunk) PUT via XMLHttpRequest with real-time progress,
 * per-request stall timeout, and offline detection.
 */
function putChunkWithProgress(
  url: string,
  chunkBuf: ArrayBuffer,
  sha256: string,
  onProgress: (loaded: number, total: number) => void,
  stallTimeoutSec: number,
  signal?: AbortSignal
): Promise<ChunkPutResponse> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    if (!isBrowserOnline()) {
      reject(new OfflinePauseError());
      return;
    }

    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url, true);
    xhr.withCredentials = true;
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-Chunk-Sha256', sha256);

    let abortReason: 'signal' | 'stall' | 'offline' | null = null;
    let lastLoaded = -1;
    let stallTimer: number | undefined;

    const resetStallTimer = (timeoutMs: number) => {
      if (stallTimer !== undefined) window.clearTimeout(stallTimer);
      stallTimer = window.setTimeout(() => {
        abortReason = 'stall';
        xhr.abort();
      }, timeoutMs);
    };

    const onAbort = () => {
      abortReason = 'signal';
      xhr.abort();
    };
    const onOffline = () => {
      abortReason = 'offline';
      xhr.abort();
    };
    const cleanup = () => {
      if (stallTimer !== undefined) {
        window.clearTimeout(stallTimer);
        stallTimer = undefined;
      }
      signal?.removeEventListener('abort', onAbort);
      if (typeof window !== 'undefined') {
        window.removeEventListener('offline', onOffline);
      }
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    if (typeof window !== 'undefined') {
      window.addEventListener('offline', onOffline, { once: true });
    }
    resetStallTimer(stallTimeoutSec * 1000);

    xhr.upload.onprogress = (ev) => {
      if (ev.loaded > lastLoaded) {
        lastLoaded = ev.loaded;
        resetStallTimer(stallTimeoutSec * 1000);
      }
      onProgress(ev.loaded, ev.lengthComputable ? ev.total : chunkBuf.byteLength);
    };
    xhr.upload.onload = () => {
      // Bytes reached Worker; give generous window for Worker -> Telegram forwarding
      resetStallTimer(Math.max(stallTimeoutSec * 2, 120) * 1000);
      onProgress(chunkBuf.byteLength, chunkBuf.byteLength);
    };
    xhr.onload = () => {
      cleanup();
      resolve({
        status: xhr.status,
        retryAfter: xhr.getResponseHeader('Retry-After'),
        bodyText: xhr.responseText || '',
      });
    };
    xhr.onerror = () => {
      cleanup();
      if (!isBrowserOnline()) {
        reject(new OfflinePauseError());
      } else {
        reject(new Error('分片上传网络异常'));
      }
    };
    xhr.ontimeout = () => {
      cleanup();
      reject(new StallTimeoutError(stallTimeoutSec));
    };
    xhr.onabort = () => {
      cleanup();
      if (abortReason === 'stall') {
        reject(new StallTimeoutError(stallTimeoutSec));
      } else if (abortReason === 'offline') {
        reject(new OfflinePauseError());
      } else {
        reject(new DOMException('Aborted', 'AbortError'));
      }
    };
    xhr.send(chunkBuf);
  });
}

/**
 * Runs a control-plane API call (precheck / init / status / sign-parts / complete) and
 * transparently retries HTTP 429 responses, honouring Retry-After, instead of failing the task.
 */
async function withRateLimitRetry<T>(
  fn: () => Promise<T>,
  signal: AbortSignal,
  onUpdate: (patch: Partial<UploadTaskState>) => void,
  label: string,
  maxAttempts = 12
): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      if (signal.aborted) throw err;
      if (!(err instanceof ApiClientError) || err.status !== 429 || attempt >= maxAttempts) {
        throw err;
      }
      attempt++;
      const retryAfter =
        err.retryAfterSec && Number.isFinite(err.retryAfterSec) && err.retryAfterSec > 0
          ? err.retryAfterSec
          : Math.min(60, 2 * attempt);
      const waitMs = Math.min(120_000, retryAfter * 1000 + Math.floor(Math.random() * 400));
      onUpdate({
        message: `请求频率受限，${Math.ceil(waitMs / 1000)}s 后自动重试${label}（${attempt}/${maxAttempts}）...`,
      });
      await sleep(waitMs, signal);
    }
  }
}

export async function runFileUpload(opts: {
  file: File;
  folderId: string | null;
  driverChoice: UploadDriverChoice;
  signal: AbortSignal;
  uploadConfig?: Partial<UploadConfig>;
  onUpdate: (patch: Partial<UploadTaskState>) => void;
}): Promise<FileItem> {
  const { file, folderId, driverChoice, signal, onUpdate } = opts;
  const cfg: UploadConfig = { ...DEFAULT_UPLOAD_CONFIG, ...(opts.uploadConfig ?? {}) };
  const rKey = resumeKey(file, folderId);

  if (!isBrowserOnline()) {
    onUpdate({ status: 'uploading', message: '网络已断开，恢复后自动继续' });
    await waitForBrowserOnline(signal);
  }

  let session = loadPersistedSession(rKey);
  let directUploadUrl: string | undefined;
  let uploadedChunkIndices = new Set<number>();

  // Try resuming an existing session from server
  if (session) {
    try {
      const sid = session.sessionId;
        const serverStatus = await withRateLimitRetry(
          () => api.uploads.status(sid),
          signal,
          onUpdate,
          '恢复会话'
        );
      if (serverStatus.mode === 'proxy-chunk') {
        uploadedChunkIndices = new Set(serverStatus.uploadedParts.map((p) => p.partNumber));
      }
      session = {
        ...session,
        driver: serverStatus.driver,
        mode: serverStatus.mode,
        chunkSize: serverStatus.chunkSize,
        chunkCount: serverStatus.chunkCount,
        recommendedConcurrency: serverStatus.recommendedConcurrency,
        expiresAt: serverStatus.expiresAt,
      };
      onUpdate({
        sessionId: session.sessionId,
        driver: session.driver,
        status: 'uploading',
        message: '已恢复断点续传会话',
      });
    } catch (err) {
      const status = err instanceof ApiClientError ? err.status : 0;
      if (status === 404 || status === 410) {
        clearPersistedSession(rKey);
        session = null;
      } else {
        throw err;
      }
    }
  }

  let fullFileSha256: string | undefined;

  if (!session) {
    onUpdate({
      status: 'hashing',
      hashPercent: 0,
      message: '正在计算校验值 0%',
    });
    fullFileSha256 = await hashFileInWorker(file, {
      signal,
      onProgress: (p) => {
        onUpdate({
          status: 'hashing',
          hashPercent: p.percent,
          message: `正在计算校验值 ${p.percent}%`,
        });
      },
    });
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');

    // Instant upload precheck when enabled
    if (cfg.instantUploadEnabled !== false) {
      onUpdate({
        status: 'hashing',
        hashPercent: 100,
        message: '正在检查秒传...',
      });
      try {
        const pre = await withRateLimitRetry(
          () =>
            api.uploads.precheck({
          folderId,
          name: file.name,
          size: file.size,
          mime: file.type || 'application/octet-stream',
          sha256: fullFileSha256!,
          ...uploadChoiceFields(driverChoice),
            }),
          signal,
          onUpdate,
          '秒传检查'
        );
        if (pre.matched && pre.file) {
          clearPersistedSession(rKey);
          onUpdate({
            driver: pre.file.driver,
            uploadedBytes: file.size,
            status: 'done',
            instant: true,
            message: '秒传成功',
            result: pre.file,
          });
          return pre.file;
        }
      } catch (err) {
        if (signal.aborted || isAbortError(err)) throw err;
        // Precheck failure is non-fatal; fall through to normal upload
      }
    }

    const init = await withRateLimitRetry(
      () =>
        api.uploads.init({
      folderId,
      name: file.name,
      size: file.size,
      mime: file.type || 'application/octet-stream',
      sha256: fullFileSha256!,
      ...uploadChoiceFields(driverChoice),
        }),
      signal,
      onUpdate,
      '初始化上传'
    );
    if (init.instant && init.file) {
      clearPersistedSession(rKey);
      onUpdate({
        driver: init.file.driver,
        uploadedBytes: file.size,
        status: 'done',
        instant: true,
        message: '秒传成功',
        result: init.file,
      });
      return init.file;
    }
    directUploadUrl = init.directUploadUrl;
    session = {
      sessionId: init.sessionId,
      fileId: init.fileId,
      driver: init.driver,
      mode: init.mode,
      chunkSize: init.chunkSize,
      chunkCount: init.chunkCount,
      recommendedConcurrency: init.recommendedConcurrency,
      expiresAt: init.expiresAt,
      r2Parts: [],
    };
    if (init.mode === 'proxy-chunk') {
      const resumedParts = init.uploadedParts;
      if (resumedParts && resumedParts.length > 0) {
        uploadedChunkIndices = new Set(resumedParts.map((p) => p.partNumber));
      } else if (init.resumed) {
        const serverStatus = await withRateLimitRetry(
          () => api.uploads.status(init.sessionId),
          signal,
          onUpdate,
          '恢复会话'
        );
        uploadedChunkIndices = new Set(serverStatus.uploadedParts.map((p) => p.partNumber));
        session.chunkSize = serverStatus.chunkSize;
        session.chunkCount = serverStatus.chunkCount;
        session.recommendedConcurrency = serverStatus.recommendedConcurrency;
      }
    }
    if (init.mode !== 'direct-single') {
      savePersistedSession(rKey, session);
    }
    onUpdate({
      sessionId: session.sessionId,
      driver: session.driver,
      status: 'uploading',
      message: init.resumed
        ? `已恢复未完成上传，跳过 ${uploadedChunkIndices.size} 个已成功分片`
        : `已分配 ${session.driver.toUpperCase()} 驱动`,
    });
  }

  // Mode 1: R2 direct single PUT (with offline pause + exponential backoff retries)
  if (session.mode === 'direct-single') {
    if (!directUploadUrl) {
      throw new Error('缺少 R2 单片直传 URL');
    }
    let attempt = 0;
    while (true) {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      if (!isBrowserOnline()) {
        onUpdate({ message: '网络已断开，恢复后自动继续' });
        await waitForBrowserOnline(signal);
        continue;
      }
      attempt++;
      onUpdate({
        message: attempt === 1 ? '正在直传 R2...' : `正在直传 R2（第 ${attempt} 次重试）...`,
      });
      try {
        await putBlobWithProgress(
          directUploadUrl,
          file,
          (loaded) => onUpdate({ uploadedBytes: loaded }),
          cfg.stallTimeoutSec,
          signal
        );
        break;
      } catch (err) {
        if (signal.aborted || isAbortError(err)) throw err;
        if (err instanceof OfflinePauseError) {
          attempt--; // Do not burn retry attempts on network disconnect
          onUpdate({ message: '网络已断开，恢复后自动继续' });
          await waitForBrowserOnline(signal);
          continue;
        }
        onUpdate({ uploadedBytes: 0 });
        if (attempt >= cfg.maxRetries) throw err;
        const waitMs = computeBackoffMs(attempt, cfg.retryBaseDelayMs);
        onUpdate({
          message: `R2 上传异常，${Math.ceil(waitMs / 1000)}s 后重试（${attempt}/${cfg.maxRetries}）...`,
        });
        await sleep(waitMs, signal);
      }
    }
    onUpdate({ message: '正在校验上传完整性...' });
    const sid1 = session.sessionId;
    const doneFile = await withRateLimitRetry(
      () => api.uploads.complete(sid1, [], fullFileSha256),
      signal,
      onUpdate,
      '完成校验'
    );
    clearPersistedSession(rKey);
    return doneFile;
  }

  // Mode 2: R2 direct multipart presigned upload (10 MiB parts, concurrency 3, offline + backoff)
  if (session.mode === 'direct-multipart') {
    const completedMap = new Map<number, string>();
    for (const p of session.r2Parts) {
      completedMap.set(p.partNumber, p.etag);
    }

    const pendingParts: number[] = [];
    for (let pn = 1; pn <= session.chunkCount; pn++) {
      if (!completedMap.has(pn)) pendingParts.push(pn);
    }

    const calcUploadedBytes = () => {
      let sum = 0;
      for (const pn of completedMap.keys()) {
        const start = (pn - 1) * session!.chunkSize;
        sum += Math.min(session!.chunkSize, file.size - start);
      }
      return sum;
    };
    onUpdate({ uploadedBytes: calcUploadedBytes() });

    // Batch sign up to 20 parts per request
    for (let i = 0; i < pendingParts.length; i += R2_MAX_SIGN_PARTS) {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      if (!isBrowserOnline()) {
        onUpdate({ message: '网络已断开，恢复后自动继续' });
        await waitForBrowserOnline(signal);
      }
      const batch = pendingParts.slice(i, i + R2_MAX_SIGN_PARTS);
      const sidS = session.sessionId;
      const { parts: signedUrls } = await withRateLimitRetry(
        () => api.uploads.signParts(sidS, batch),
        signal,
        onUpdate,
        '获取分片签名'
      );

      // Upload batch with concurrency 3
      const queue = signedUrls.slice();
      const inFlightBytes = new Map<number, number>();
      const emitProgress = () => {
        let extra = 0;
        for (const v of inFlightBytes.values()) extra += v;
        onUpdate({ uploadedBytes: Math.min(file.size, calcUploadedBytes() + extra) });
      };

      const worker = async () => {
        while (queue.length > 0) {
          if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
          const item = queue.shift()!;
          const start = (item.partNumber - 1) * session!.chunkSize;
          const end = Math.min(file.size, start + session!.chunkSize);
          const slice = file.slice(start, end);

          let attempt = 0;
          while (true) {
            if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
            if (!isBrowserOnline()) {
              onUpdate({ message: '网络已断开，恢复后自动继续' });
              await waitForBrowserOnline(signal);
              continue;
            }
            attempt++;
            onUpdate({
              message: `R2 并发直传中 · 已完成 ${completedMap.size}/${session!.chunkCount} 片`,
            });
            try {
              const { etag } = await putBlobWithProgress(
                item.url,
                slice,
                (loaded) => {
                  inFlightBytes.set(item.partNumber, loaded);
                  emitProgress();
                },
                cfg.stallTimeoutSec,
                signal
              );
              inFlightBytes.delete(item.partNumber);
              completedMap.set(item.partNumber, etag);
              session!.r2Parts = Array.from(completedMap.entries()).map(([partNumber, tag]) => ({
                partNumber,
                etag: tag,
              }));
              savePersistedSession(rKey, session!);
              emitProgress();
              break;
            } catch (err) {
              inFlightBytes.delete(item.partNumber);
              emitProgress();
              if (signal.aborted || isAbortError(err)) throw err;
              if (err instanceof OfflinePauseError) {
                attempt--;
                onUpdate({ message: '网络已断开，恢复后自动继续' });
                await waitForBrowserOnline(signal);
                continue;
              }
              if (attempt >= cfg.maxRetries) throw err;
              const waitMs = computeBackoffMs(attempt, cfg.retryBaseDelayMs);
              onUpdate({
                message: `R2 分片 ${item.partNumber} 异常，${Math.ceil(waitMs / 1000)}s 后重试...`,
              });
              await sleep(waitMs, signal);
            }
          }
        }
      };

      await Promise.all([worker(), worker(), worker()]);
    }

    onUpdate({ message: '正在合并 R2 分片...' });
    const partsPayload = Array.from(completedMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([partNumber, etag]) => ({ partNumber, etag }));
    const sidM = session.sessionId;
    const doneFile = await withRateLimitRetry(
      () => api.uploads.complete(sidM, partsPayload, fullFileSha256),
      signal,
      onUpdate,
      '完成校验'
    );
    clearPersistedSession(rKey);
    return doneFile;
  }

  // Mode 3: Concurrent proxy-chunk upload (Telegram 19 MiB or Local-Storage)
  // with pipelined SHA-256, global 429 adaptive backoff, offline pause, and stall timeout
  const isTelegram = session.driver === 'telegram';
  const configuredConcurrency = isTelegram ? cfg.telegramConcurrency : cfg.proxyConcurrency;
  const budgetConcurrency = recommendedProxyUploadConcurrency(session.chunkSize, configuredConcurrency);
  const maxConcurrency = session.recommendedConcurrency
    ? Math.max(1, Math.min(budgetConcurrency, session.recommendedConcurrency))
    : budgetConcurrency;

  let doneBytes = 0;
  for (const idx of uploadedChunkIndices) {
    const start = idx * session.chunkSize;
    doneBytes += Math.min(session.chunkSize, file.size - start);
  }
  const inFlightBytes = new Map<number, number>();
  const emitProgress = () => {
    let extra = 0;
    for (const v of inFlightBytes.values()) extra += v;
    onUpdate({ uploadedBytes: Math.min(file.size, doneBytes + extra) });
  };
  emitProgress();

  const pendingIndices: number[] = [];
  for (let idx = 0; idx < session.chunkCount; idx++) {
    if (!uploadedChunkIndices.has(idx)) {
      pendingIndices.push(idx);
    }
  }

  const coordinator = new RateLimitCoordinator({
    maxConcurrency: Math.min(maxConcurrency, Math.max(1, pendingIndices.length)),
    autoDowngrade: isTelegram ? cfg.autoDowngradeOn429 : false,
    stepUpSuccessThreshold: cfg.stepUpSuccessThreshold,
  });

  const formatActiveStatus = (concurrency: number) =>
    `并发 ${concurrency} 路上传中 · 已完成 ${uploadedChunkIndices.size}/${session!.chunkCount} 片`;

  if (pendingIndices.length > 0) {
    onUpdate({ message: formatActiveStatus(coordinator.currentConcurrency) });
  }

  interface PreparedChunk {
    buf: ArrayBuffer;
    sha256: string;
  }

  await runConcurrentChunkPool<PreparedChunk>({
    indices: pendingIndices,
    coordinator,
    maxRetries: cfg.maxRetries,
    retryBaseDelayMs: cfg.retryBaseDelayMs,
    signal,
    isOnline: isBrowserOnline,
    waitForOnline: waitForBrowserOnline,
    sleepFn: sleep,
    prepareChunk: async (idx) => {
      const start = idx * session!.chunkSize;
      const end = Math.min(file.size, start + session!.chunkSize);
      const slice = file.slice(start, end);
      if (session!.chunkCount === 1 && fullFileSha256) {
        const buf = await slice.arrayBuffer();
        return { buf, sha256: fullFileSha256 };
      }
      const [buf, sha256] = await Promise.all([
        slice.arrayBuffer(),
        hashBlobInWorker(slice, { signal }).catch(() =>
          slice.arrayBuffer().then((b) => computeSha256Hex(b))
        ),
      ]);
      return { buf, sha256 };
    },
    uploadChunk: async (idx, prepared): Promise<ChunkUploadOutcome> => {
      const { buf: chunkBuf, sha256 } = prepared;
      inFlightBytes.set(idx, 0);
      emitProgress();

      let resp: ChunkPutResponse;
      try {
        resp = await putChunkWithProgress(
          `${API_BASE}/api/uploads/${encodeURIComponent(session!.sessionId)}/chunks/${idx}`,
          chunkBuf,
          sha256,
          (loaded, total) => {
            inFlightBytes.set(idx, Math.min(loaded, chunkBuf.byteLength));
            emitProgress();
            if (isTelegram && coordinator.currentConcurrency === 1 && total > 0 && loaded >= total) {
              onUpdate({
                message: `分片 ${idx + 1}/${session!.chunkCount} 已传至节点，正在转存 Telegram...`,
              });
            }
          },
          cfg.stallTimeoutSec,
          signal
        );
      } catch (err) {
        inFlightBytes.delete(idx);
        emitProgress();
        if (signal.aborted || isAbortError(err)) {
          throw err;
        }
        if (err instanceof OfflinePauseError) {
          return { kind: 'offline' };
        }
        const msg =
          err instanceof Error && err.message
            ? err.message
            : `分片 ${idx + 1} 上传失败（网络异常）`;
        return {
          kind: 'retryable_error',
          error: new ApiClientError('NETWORK_ERROR', msg, 0),
        };
      }

      if (resp.status >= 200 && resp.status < 300) {
        inFlightBytes.delete(idx);
        if (!uploadedChunkIndices.has(idx)) {
          uploadedChunkIndices.add(idx);
          doneBytes += chunkBuf.byteLength;
        }
        emitProgress();
        return { kind: 'ok' };
      }

      inFlightBytes.delete(idx);
      emitProgress();

      if (resp.status === 429 || resp.status === 503) {
        const ra = Number(resp.retryAfter || (resp.status === 503 ? '1' : '5'));
        return {
          kind: 'rate_limit',
          retryAfterSec: Number.isFinite(ra) && ra > 0 ? Math.ceil(ra) : resp.status === 503 ? 1 : 5,
        };
      }

      let errJson: { error?: { code?: string; message?: string } } | null = null;
      try {
        errJson = resp.bodyText ? JSON.parse(resp.bodyText) : null;
      } catch {
        errJson = null;
      }
      return {
        kind: 'retryable_error',
        error: new ApiClientError(
          errJson?.error?.code || `HTTP_${resp.status}`,
          errJson?.error?.message || `分片 ${idx + 1} 上传失败 (${resp.status})`,
          resp.status
        ),
      };
    },
    onChunkDone: (_idx, activeConcurrency) => {
      onUpdate({ message: formatActiveStatus(activeConcurrency) });
    },
    onRateLimitPause: (hit) => {
      const suffix = hit.downgraded ? `（并发降为 ${hit.newConcurrency}）` : '';
      onUpdate({
        message: isTelegram
          ? `触发 Telegram 频控，全部通道 ${hit.waitSec}s 后恢复${suffix}`
          : `上传节点繁忙，全部通道 ${hit.waitSec}s 后恢复${suffix}`,
      });
    },
    onOfflinePause: () => {
      onUpdate({ message: '网络已断开，恢复后自动继续' });
    },
    onOnlineResume: (activeConcurrency) => {
      onUpdate({ message: `网络已恢复 · ${formatActiveStatus(activeConcurrency)}` });
    },
    onConcurrencyChange: (newConcurrency, reason) => {
      if (reason === 'stepup') {
        onUpdate({ message: `网络稳定，并发恢复至 ${newConcurrency} 路 · 已完成 ${uploadedChunkIndices.size}/${session!.chunkCount} 片` });
      }
    },
    onChunkRetry: (idx, attempt, waitMs) => {
      onUpdate({
        message: `分片 ${idx + 1} 异常，${Math.ceil(waitMs / 1000)}s 后重试（${attempt}/${cfg.maxRetries}）...`,
      });
    },
  });

  onUpdate({ message: '正在校验分片完整性...' });
  const sid2 = session.sessionId;
  const doneFile = await withRateLimitRetry(
    () => api.uploads.complete(sid2, undefined, fullFileSha256),
    signal,
    onUpdate,
    '完成校验'
  );
  clearPersistedSession(rKey);
  return doneFile;
}
