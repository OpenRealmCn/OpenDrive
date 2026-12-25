import { afterEach, describe, expect, it } from 'vitest';
import {
  recommendedProxyUploadConcurrency,
  WORKER_CHUNK_INFLIGHT_BUDGET_BYTES,
} from '@shared/types';
import {
  getInFlightChunkBytes,
  releaseChunkMemory,
  resetInFlightChunkBytesForTests,
  tryAcquireChunkMemory,
} from '../src/utils/chunkMemory';
import { readBoundedArrayBuffer } from '../src/routes/uploads';

afterEach(() => {
  resetInFlightChunkBytesForTests();
});

describe('recommendedProxyUploadConcurrency', () => {
  it('caps 32 MiB chunks so eight concurrent uploads cannot fill a 128 MB isolate', () => {
    expect(recommendedProxyUploadConcurrency(32 * 1024 * 1024, 8)).toBe(2);
    expect(recommendedProxyUploadConcurrency(19 * 1024 * 1024, 3)).toBe(3);
    expect(recommendedProxyUploadConcurrency(8 * 1024 * 1024, 8)).toBe(8);
    expect(recommendedProxyUploadConcurrency(10 * 1024 * 1024, 4)).toBe(4);
  });
});

describe('isolate chunk memory budget', () => {
  it('admits concurrent chunks until the soft budget is reached', () => {
    const chunk = 32 * 1024 * 1024;
    expect(tryAcquireChunkMemory(chunk)).toBe(true);
    expect(tryAcquireChunkMemory(chunk)).toBe(true);
    expect(getInFlightChunkBytes()).toBe(WORKER_CHUNK_INFLIGHT_BUDGET_BYTES);
    expect(tryAcquireChunkMemory(chunk)).toBe(false);
    releaseChunkMemory(chunk);
    expect(tryAcquireChunkMemory(chunk)).toBe(true);
  });

  it('always admits a single oversized chunk when the isolate is idle', () => {
    expect(tryAcquireChunkMemory(90 * 1024 * 1024)).toBe(true);
    expect(tryAcquireChunkMemory(1 * 1024 * 1024)).toBe(false);
    releaseChunkMemory(90 * 1024 * 1024);
    expect(getInFlightChunkBytes()).toBe(0);
  });
});

describe('readBoundedArrayBuffer single allocation', () => {
  it('reads into one buffer when Content-Length is known', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        controller.enqueue(new Uint8Array([4, 5]));
        controller.close();
      },
    });
    const buf = await readBoundedArrayBuffer(stream, 10, 5);
    expect(Array.from(new Uint8Array(buf))).toEqual([1, 2, 3, 4, 5]);
  });
});
