import { createSHA256 } from 'hash-wasm';

const DEFAULT_SLICE_BYTES = 4 * 1024 * 1024; // 4 MiB streaming slice

type WorkerRequest =
  | { type: 'hash-file'; id: number; file: Blob; sliceSize?: number }
  | { type: 'hash-blob'; id: number; blob: Blob }
  | { type: 'cancel'; id: number };

type WorkerResponse =
  | { type: 'progress'; id: number; loaded: number; total: number; percent: number }
  | { type: 'result'; id: number; sha256: string }
  | { type: 'canceled'; id: number }
  | { type: 'error'; id: number; message: string };

const canceledIds = new Set<number>();

function post(msg: WorkerResponse): void {
  self.postMessage(msg);
}

async function hashBlobStreaming(
  id: number,
  blob: Blob,
  sliceSize: number,
  emitProgress: boolean
): Promise<void> {
  const hasher = await createSHA256();
  hasher.init();

  const total = blob.size;
  let offset = 0;
  let lastProgressTs = 0;

  if (emitProgress) {
    post({ type: 'progress', id, loaded: 0, total, percent: 0 });
  }

  while (offset < total) {
    if (canceledIds.has(id)) {
      canceledIds.delete(id);
      post({ type: 'canceled', id });
      return;
    }

    const end = Math.min(total, offset + sliceSize);
    const buf = await blob.slice(offset, end).arrayBuffer();

    if (canceledIds.has(id)) {
      canceledIds.delete(id);
      post({ type: 'canceled', id });
      return;
    }

    hasher.update(new Uint8Array(buf));
    offset = end;

    if (emitProgress) {
      const now = performance.now();
      if (offset >= total || now - lastProgressTs >= 60) {
        lastProgressTs = now;
        const percent = total > 0 ? Math.min(100, Math.round((offset / total) * 100)) : 100;
        post({ type: 'progress', id, loaded: offset, total, percent });
      }
    }
  }

  if (canceledIds.has(id)) {
    canceledIds.delete(id);
    post({ type: 'canceled', id });
    return;
  }

  const sha256 = hasher.digest('hex');
  post({ type: 'result', id, sha256 });
}

self.onmessage = (ev: MessageEvent<WorkerRequest>) => {
  const msg = ev.data;
  if (!msg) return;

  if (msg.type === 'cancel') {
    canceledIds.add(msg.id);
    return;
  }

  if (msg.type === 'hash-file') {
    hashBlobStreaming(msg.id, msg.file, msg.sliceSize || DEFAULT_SLICE_BYTES, true).catch((err) => {
      canceledIds.delete(msg.id);
      post({
        type: 'error',
        id: msg.id,
        message: err instanceof Error ? err.message : 'Worker 哈希计算失败',
      });
    });
    return;
  }

  if (msg.type === 'hash-blob') {
    hashBlobStreaming(msg.id, msg.blob, DEFAULT_SLICE_BYTES, false).catch((err) => {
      canceledIds.delete(msg.id);
      post({
        type: 'error',
        id: msg.id,
        message: err instanceof Error ? err.message : 'Worker 分片哈希计算失败',
      });
    });
  }
};
