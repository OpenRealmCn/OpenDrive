import { createSHA256 } from 'hash-wasm';

export interface HashProgress {
  loaded: number;
  total: number;
  percent: number;
}

export interface HashOptions {
  onProgress?: (p: HashProgress) => void;
  signal?: AbortSignal;
}

const FALLBACK_SUBTLE_MAX_BYTES = 32 * 1024 * 1024; // 32 MiB
const FALLBACK_SLICE_BYTES = 4 * 1024 * 1024;

interface PendingJob {
  resolve: (sha256: string) => void;
  reject: (err: unknown) => void;
  onProgress?: (p: HashProgress) => void;
  cleanupAbort?: () => void;
}

let sharedWorker: Worker | null = null;
let workerDisabled = false;
let nextJobId = 1;
const pendingJobs = new Map<number, PendingJob>();

function ensureWorker(): Worker | null {
  if (workerDisabled || typeof Worker === 'undefined') {
    return null;
  }
  if (sharedWorker) return sharedWorker;

  try {
    const worker = new Worker(new URL('./hashWorker.ts', import.meta.url), {
      type: 'module',
    });
    worker.onmessage = (ev: MessageEvent) => {
      const msg = ev.data as
        | { type: 'progress'; id: number; loaded: number; total: number; percent: number }
        | { type: 'result'; id: number; sha256: string }
        | { type: 'canceled'; id: number }
        | { type: 'error'; id: number; message: string }
        | undefined;
      if (!msg) return;
      const job = pendingJobs.get(msg.id);
      if (!job) return;

      if (msg.type === 'progress') {
        job.onProgress?.({ loaded: msg.loaded, total: msg.total, percent: msg.percent });
        return;
      }

      pendingJobs.delete(msg.id);
      job.cleanupAbort?.();

      if (msg.type === 'result') {
        job.resolve(msg.sha256);
      } else if (msg.type === 'canceled') {
        job.reject(new DOMException('Aborted', 'AbortError'));
      } else {
        job.reject(new Error(msg.message || '哈希计算失败'));
      }
    };
    worker.onerror = () => {
      // Fail over to main-thread fallback on worker load/runtime error
      workerDisabled = true;
      sharedWorker = null;
      for (const [id, job] of pendingJobs.entries()) {
        pendingJobs.delete(id);
        job.cleanupAbort?.();
        job.reject(new Error('WORKER_UNAVAILABLE'));
      }
    };
    sharedWorker = worker;
    return worker;
  } catch {
    workerDisabled = true;
    return null;
  }
}

async function sha256Subtle(buf: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buf);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

export async function hashBlobMainThreadFallback(
  blob: Blob,
  opts: HashOptions = {}
): Promise<string> {
  const { onProgress, signal } = opts;
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  if (blob.size <= FALLBACK_SUBTLE_MAX_BYTES && typeof crypto !== 'undefined' && crypto.subtle) {
    onProgress?.({ loaded: 0, total: blob.size, percent: 0 });
    const buf = await blob.arrayBuffer();
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const hex = await sha256Subtle(buf);
    onProgress?.({ loaded: blob.size, total: blob.size, percent: 100 });
    return hex;
  }

  // Streaming hash-wasm fallback with event-loop yields
  const hasher = await createSHA256();
  hasher.init();
  let offset = 0;
  onProgress?.({ loaded: 0, total: blob.size, percent: 0 });
  while (offset < blob.size) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const end = Math.min(blob.size, offset + FALLBACK_SLICE_BYTES);
    const buf = await blob.slice(offset, end).arrayBuffer();
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    hasher.update(new Uint8Array(buf));
    offset = end;
    const percent = blob.size > 0 ? Math.min(100, Math.round((offset / blob.size) * 100)) : 100;
    onProgress?.({ loaded: offset, total: blob.size, percent });
    await new Promise((r) => setTimeout(r, 0));
  }
  return hasher.digest('hex');
}

function runWorkerJob(
  type: 'hash-file' | 'hash-blob',
  blob: Blob,
  opts: HashOptions = {}
): Promise<string> {
  const { onProgress, signal } = opts;
  if (signal?.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }

  const worker = ensureWorker();
  if (!worker) {
    return hashBlobMainThreadFallback(blob, opts);
  }

  return new Promise<string>((resolve, reject) => {
    const id = nextJobId++;
    const onAbort = () => {
      const job = pendingJobs.get(id);
      if (job) {
        pendingJobs.delete(id);
        job.cleanupAbort?.();
        try {
          worker.postMessage({ type: 'cancel', id });
        } catch {
          // Ignore
        }
        reject(new DOMException('Aborted', 'AbortError'));
      }
    };
    const cleanupAbort = () => {
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    pendingJobs.set(id, {
      resolve,
      reject: (err) => {
        if (err instanceof Error && err.message === 'WORKER_UNAVAILABLE') {
          hashBlobMainThreadFallback(blob, opts).then(resolve, reject);
          return;
        }
        reject(err);
      },
      onProgress,
      cleanupAbort,
    });

    try {
      if (type === 'hash-file') {
        worker.postMessage({ type: 'hash-file', id, file: blob });
      } else {
        worker.postMessage({ type: 'hash-blob', id, blob });
      }
    } catch {
      pendingJobs.delete(id);
      cleanupAbort();
      workerDisabled = true;
      hashBlobMainThreadFallback(blob, opts).then(resolve, reject);
    }
  });
}

export function hashFileInWorker(file: Blob, opts: HashOptions = {}): Promise<string> {
  return runWorkerJob('hash-file', file, opts);
}

export function hashBlobInWorker(blob: Blob, opts: HashOptions = {}): Promise<string> {
  return runWorkerJob('hash-blob', blob, opts);
}
