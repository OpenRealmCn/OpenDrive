import { WORKER_CHUNK_INFLIGHT_BUDGET_BYTES } from '@shared/types';

/**
 * Isolate-local counter of proxy-chunk bytes currently buffered in memory.
 * Cloudflare may place concurrent requests on the same isolate, so this is
 * shared across in-flight uploads in that isolate.
 */
let inFlightChunkBytes = 0;

export function getInFlightChunkBytes(): number {
  return inFlightChunkBytes;
}

export function resetInFlightChunkBytesForTests(): void {
  inFlightChunkBytes = 0;
}

/**
 * Reserve isolate memory for one chunk body.
 * A single chunk is always admitted when the isolate is idle, even if it is
 * larger than the soft budget, so a configured large chunk can still upload.
 * Additional concurrent chunks are rejected once the budget would be exceeded.
 */
export function tryAcquireChunkMemory(
  bytes: number,
  budgetBytes = WORKER_CHUNK_INFLIGHT_BUDGET_BYTES
): boolean {
  const size = Math.max(0, Math.floor(bytes) || 0);
  if (size <= 0) return true;
  if (inFlightChunkBytes > 0 && inFlightChunkBytes + size > budgetBytes) {
    return false;
  }
  inFlightChunkBytes += size;
  return true;
}

export function releaseChunkMemory(bytes: number): void {
  const size = Math.max(0, Math.floor(bytes) || 0);
  inFlightChunkBytes = Math.max(0, inFlightChunkBytes - size);
}
