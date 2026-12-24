import {
  R2_MAX_SIGN_PARTS,
  type DriverId,
  type FileItem,
  type UploadDriverChoice,
} from '@shared/types';
import { API_BASE, api, ApiClientError } from '../api/client';

export interface UploadTaskState {
  localId: string;
  fileName: string;
  totalSize: number;
  uploadedBytes: number;
  driver: DriverId | UploadDriverChoice;
  sessionId?: string;
  status: 'pending' | 'uploading' | 'paused' | 'done' | 'error' | 'canceled';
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
  expiresAt: number;
  r2Parts: Array<{ partNumber: number; etag: string }>;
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

async function computeSha256Hex(buf: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buf);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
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

function putBlobWithProgress(
  url: string,
  blob: Blob,
  onProgress: (loaded: number) => void,
  signal?: AbortSignal
): Promise<{ etag: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url, true);

    const onAbort = () => xhr.abort();
    signal?.addEventListener('abort', onAbort, { once: true });

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) onProgress(ev.loaded);
    };
    xhr.onload = () => {
      signal?.removeEventListener('abort', onAbort);
      if (xhr.status >= 200 && xhr.status < 300) {
        const etag = (xhr.getResponseHeader('ETag') || '').replace(/^"|"$/g, '');
        onProgress(blob.size);
        resolve({ etag });
      } else {
        reject(new Error(`直传 R2 失败 (HTTP ${xhr.status})`));
      }
    };
    xhr.onerror = () => {
      signal?.removeEventListener('abort', onAbort);
      reject(new Error('直传 R2 网络异常'));
    };
    xhr.onabort = () => {
      signal?.removeEventListener('abort', onAbort);
      reject(new DOMException('Aborted', 'AbortError'));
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
 * Mode 3 (Telegram proxy-chunk) PUT via XMLHttpRequest so upload progress can be
 * reported in real time. Resolves with the HTTP response for any status; rejects
 * with a network Error, or DOMException('Aborted', 'AbortError') on abort.
 */
function putChunkWithProgress(
  url: string,
  chunkBuf: ArrayBuffer,
  sha256: string,
  onProgress: (loaded: number, total: number) => void,
  signal?: AbortSignal
): Promise<ChunkPutResponse> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url, true);
    xhr.withCredentials = true;
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-Chunk-Sha256', sha256);

    const onAbort = () => xhr.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => signal?.removeEventListener('abort', onAbort);

    xhr.upload.onprogress = (ev) => {
      onProgress(ev.loaded, ev.lengthComputable ? ev.total : chunkBuf.byteLength);
    };
    xhr.upload.onload = () => {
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
      reject(new Error('分片上传网络异常'));
    };
    xhr.ontimeout = () => {
      cleanup();
      reject(new Error('分片上传超时'));
    };
    xhr.onabort = () => {
      cleanup();
      reject(new DOMException('Aborted', 'AbortError'));
    };
    xhr.send(chunkBuf);
  });
}

export async function runFileUpload(opts: {
  file: File;
  folderId: string | null;
  driverChoice: UploadDriverChoice;
  signal: AbortSignal;
  onUpdate: (patch: Partial<UploadTaskState>) => void;
}): Promise<FileItem> {
  const { file, folderId, driverChoice, signal, onUpdate } = opts;
  const rKey = resumeKey(file, folderId);

  let session = loadPersistedSession(rKey);
  let directUploadUrl: string | undefined;
  let uploadedChunkIndices = new Set<number>();

  // Try resuming an existing session from server
  if (session) {
    try {
      const serverStatus = await api.uploads.status(session.sessionId);
      if (serverStatus.mode === 'proxy-chunk') {
        uploadedChunkIndices = new Set(serverStatus.uploadedParts.map((p) => p.partNumber));
      }
      onUpdate({
        sessionId: session.sessionId,
        driver: session.driver,
        status: 'uploading',
        message: '已恢复断点续传会话',
      });
    } catch {
      clearPersistedSession(rKey);
      session = null;
    }
  }

  if (!session) {
    const init = await api.uploads.init({
      folderId,
      name: file.name,
      size: file.size,
      mime: file.type || 'application/octet-stream',
      driver: driverChoice,
    });
    directUploadUrl = init.directUploadUrl;
    session = {
      sessionId: init.sessionId,
      fileId: init.fileId,
      driver: init.driver,
      mode: init.mode,
      chunkSize: init.chunkSize,
      chunkCount: init.chunkCount,
      expiresAt: init.expiresAt,
      r2Parts: [],
    };
    if (init.mode !== 'direct-single') {
      savePersistedSession(rKey, session);
    }
    onUpdate({
      sessionId: session.sessionId,
      driver: session.driver,
      status: 'uploading',
      message: `已分配 ${session.driver.toUpperCase()} 驱动`,
    });
  }

  // Mode 1: R2 direct single PUT
  if (session.mode === 'direct-single') {
    if (!directUploadUrl) {
      throw new Error('缺少 R2 单片直传 URL');
    }
    await putBlobWithProgress(
      directUploadUrl,
      file,
      (loaded) => onUpdate({ uploadedBytes: loaded }),
      signal
    );
    const doneFile = await api.uploads.complete(session.sessionId, []);
    clearPersistedSession(rKey);
    return doneFile;
  }

  // Mode 2: R2 direct multipart presigned upload (10 MiB parts, concurrency 3)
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
      const batch = pendingParts.slice(i, i + R2_MAX_SIGN_PARTS);
      const { parts: signedUrls } = await api.uploads.signParts(session.sessionId, batch);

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
            attempt++;
            try {
              const { etag } = await putBlobWithProgress(
                item.url,
                slice,
                (loaded) => {
                  inFlightBytes.set(item.partNumber, loaded);
                  emitProgress();
                },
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
              if (signal.aborted || attempt >= 3) throw err;
              await sleep(1000 * attempt, signal);
            }
          }
        }
      };

      await Promise.all([worker(), worker(), worker()]);
    }

    const partsPayload = Array.from(completedMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([partNumber, etag]) => ({ partNumber, etag }));
    const doneFile = await api.uploads.complete(session.sessionId, partsPayload);
    clearPersistedSession(rKey);
    return doneFile;
  }

  // Mode 3: Telegram 19 MiB proxy-chunk upload (concurrency 1, SHA-256 + 429 Retry-After backoff)
  let doneBytes = 0;
  for (const idx of uploadedChunkIndices) {
    const start = idx * session.chunkSize;
    doneBytes += Math.min(session.chunkSize, file.size - start);
  }
  onUpdate({ uploadedBytes: doneBytes });

  for (let idx = 0; idx < session.chunkCount; idx++) {
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    if (uploadedChunkIndices.has(idx)) continue;

    const start = idx * session.chunkSize;
    const end = Math.min(file.size, start + session.chunkSize);
    const chunkBuf = await file.slice(start, end).arrayBuffer();
    const sha256 = await computeSha256Hex(chunkBuf);

    let attempt = 0;
    while (true) {
      attempt++;
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      onUpdate({
        message:
          session.driver === 'telegram'
            ? `正在上传 Telegram 分片 ${idx + 1}/${session.chunkCount}`
            : `正在上传分片 ${idx + 1}/${session.chunkCount}`,
      });

      let resp: ChunkPutResponse;
      try {
        resp = await putChunkWithProgress(
          `${API_BASE}/api/uploads/${encodeURIComponent(session.sessionId)}/chunks/${idx}`,
          chunkBuf,
          sha256,
          (loaded, total) => {
            onUpdate({
              uploadedBytes: Math.min(file.size, doneBytes + Math.min(loaded, chunkBuf.byteLength)),
            });
            if (total > 0 && loaded >= total) {
              onUpdate({
                message:
                  session.driver === 'telegram'
                    ? `分片 ${idx + 1}/${session.chunkCount} 已传至节点，正在转存 Telegram...`
                    : `分片 ${idx + 1}/${session.chunkCount} 已传至服务器，正在写入存储...`,
              });
            }
          },
          signal
        );
      } catch (err) {
        if (
          signal.aborted ||
          (err instanceof DOMException && err.name === 'AbortError')
        ) {
          throw err;
        }
        // Network error: retry up to 4 attempts with 1500 * attempt ms backoff
        onUpdate({
          uploadedBytes: Math.min(file.size, doneBytes),
          message: `分片 ${idx + 1} 网络异常，准备重试...`,
        });
        if (attempt >= 4) {
          throw new ApiClientError(
            'NETWORK_ERROR',
            `分片 ${idx + 1} 上传失败（网络异常）`,
            0
          );
        }
        await sleep(1500 * attempt, signal);
        continue;
      }

      if (resp.status >= 200 && resp.status < 300) {
        uploadedChunkIndices.add(idx);
        doneBytes += chunkBuf.byteLength;
        onUpdate({ uploadedBytes: Math.min(file.size, doneBytes) });
        break;
      }

      // SPEC §4.4: On Telegram 429, honor Retry-After + 1s backoff
      if (resp.status === 429) {
        const ra = Number(resp.retryAfter || '5');
        const waitSec = (Number.isFinite(ra) && ra > 0 ? Math.ceil(ra) : 5) + 1;
        onUpdate({ message: `触发 Telegram 频控，${waitSec}s 后自动重试分片 ${idx + 1}...` });
        await sleep(waitSec * 1000, signal);
        continue;
      }

      let errJson: { error?: { code?: string; message?: string } } | null = null;
      try {
        errJson = resp.bodyText ? JSON.parse(resp.bodyText) : null;
      } catch {
        errJson = null;
      }
      onUpdate({ uploadedBytes: Math.min(file.size, doneBytes) });
      if (attempt >= 4) {
        throw new ApiClientError(
          errJson?.error?.code || `HTTP_${resp.status}`,
          errJson?.error?.message || `分片 ${idx + 1} 上传失败 (${resp.status})`,
          resp.status
        );
      }
      await sleep(1500 * attempt, signal);
    }
  }

  onUpdate({ message: '正在校验分片完整性...' });
  const doneFile = await api.uploads.complete(session.sessionId);
  clearPersistedSession(rKey);
  return doneFile;
}
