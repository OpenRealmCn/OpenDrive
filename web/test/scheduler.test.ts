import { describe, expect, it } from 'vitest';
import {
  computeBackoffMs,
  RateLimitCoordinator,
  runConcurrentChunkPool,
  type ChunkUploadOutcome,
} from '../src/upload/scheduler';

describe('computeBackoffMs', () => {
  it('applies exponential backoff with jitter and respects maxDelayMs', () => {
    expect(computeBackoffMs(1, 1000, 30_000, () => 0)).toBe(1000);
    expect(computeBackoffMs(2, 1000, 30_000, () => 0)).toBe(2000);
    expect(computeBackoffMs(3, 1000, 30_000, () => 0.5)).toBe(4500); // 4000 + 12.5%
    expect(computeBackoffMs(10, 1000, 10_000, () => 1)).toBe(12500); // capped 10000 + 25% jitter
  });
});

describe('RateLimitCoordinator', () => {
  it('pauses globally on 429, downgrades concurrency to min 1, and steps back up after N successes', () => {
    const coord = new RateLimitCoordinator({
      maxConcurrency: 3,
      autoDowngrade: true,
      stepUpSuccessThreshold: 3,
      rand: () => 0.5, // +500ms jitter
    });

    expect(coord.currentConcurrency).toBe(3);

    const hit1 = coord.onRateLimit(4, 1000);
    expect(hit1.waitMs).toBe(5500); // (4 + 1)s + 500ms
    expect(hit1.waitSec).toBe(6);
    expect(hit1.downgraded).toBe(true);
    expect(hit1.newConcurrency).toBe(2);
    expect(coord.getWaitMs(3000)).toBe(3500);
    expect(coord.getWaitMs(7000)).toBe(0);

    // Hit again -> downgrade to 1
    const hit2 = coord.onRateLimit(2, 8000);
    expect(hit2.newConcurrency).toBe(1);
    expect(hit2.downgraded).toBe(true);

    // Hit at min 1 -> stays 1
    const hit3 = coord.onRateLimit(2, 15000);
    expect(hit3.newConcurrency).toBe(1);
    expect(hit3.downgraded).toBe(false);

    // 3 consecutive successes -> steps up to 2
    expect(coord.onSuccess()).toEqual({ steppedUp: false, newConcurrency: 1 });
    expect(coord.onSuccess()).toEqual({ steppedUp: false, newConcurrency: 1 });
    expect(coord.onSuccess()).toEqual({ steppedUp: true, newConcurrency: 2 });

    // 3 more -> steps up to max 3
    coord.onSuccess();
    coord.onSuccess();
    expect(coord.onSuccess()).toEqual({ steppedUp: true, newConcurrency: 3 });

    // Never exceeds maxConcurrency
    coord.onSuccess();
    coord.onSuccess();
    expect(coord.onSuccess()).toEqual({ steppedUp: false, newConcurrency: 3 });
  });

  it('does not downgrade concurrency when autoDowngrade is false', () => {
    const coord = new RateLimitCoordinator({
      maxConcurrency: 3,
      autoDowngrade: false,
      stepUpSuccessThreshold: 4,
      rand: () => 0,
    });
    const hit = coord.onRateLimit(3, 0);
    expect(hit.downgraded).toBe(false);
    expect(hit.newConcurrency).toBe(3);
    expect(hit.waitMs).toBe(4000);
  });
});

describe('runConcurrentChunkPool', () => {
  it('runs chunks concurrently up to maxConcurrency and completes all chunks', async () => {
    const coord = new RateLimitCoordinator({
      maxConcurrency: 3,
      autoDowngrade: true,
      stepUpSuccessThreshold: 8,
    });
    let inFlight = 0;
    let peakInFlight = 0;
    const done: number[] = [];

    await runConcurrentChunkPool({
      indices: [0, 1, 2, 3, 4, 5],
      coordinator: coord,
      maxRetries: 3,
      retryBaseDelayMs: 10,
      signal: new AbortController().signal,
      isOnline: () => true,
      waitForOnline: async () => {},
      sleepFn: async () => {},
      prepareChunk: async (idx) => `buf_${idx}`,
      uploadChunk: async (idx): Promise<ChunkUploadOutcome> => {
        inFlight++;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        inFlight--;
        done.push(idx);
        return { kind: 'ok' };
      },
    });

    expect(peakInFlight).toBe(3);
    expect(done.sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('handles global 429 downgrade and offline pause without burning retry attempts', async () => {
    let now = 10_000;
    let online = true;
    const coord = new RateLimitCoordinator({
      maxConcurrency: 2,
      autoDowngrade: true,
      stepUpSuccessThreshold: 2,
      rand: () => 0,
    });

    let triggered429 = false;
    let triggeredOffline = false;
    const events: string[] = [];
    const attemptsSeen: Record<number, number> = {};

    await runConcurrentChunkPool({
      indices: [0, 1, 2],
      coordinator: coord,
      maxRetries: 2, // Very tight: would fail if 429 or offline burned attempts
      retryBaseDelayMs: 10,
      signal: new AbortController().signal,
      isOnline: () => online,
      waitForOnline: async () => {
        online = true;
      },
      sleepFn: async (ms) => {
        now += ms;
      },
      nowFn: () => now,
      prepareChunk: async (idx) => idx,
      uploadChunk: async (idx, _prep, attempt): Promise<ChunkUploadOutcome> => {
        attemptsSeen[idx] = Math.max(attemptsSeen[idx] ?? 0, attempt);
        if (idx === 0 && !triggered429) {
          triggered429 = true;
          return { kind: 'rate_limit', retryAfterSec: 2 };
        }
        if (idx === 1 && !triggeredOffline) {
          triggeredOffline = true;
          online = false;
          return { kind: 'offline' };
        }
        return { kind: 'ok' };
      },
      onRateLimitPause: (hit) => events.push(`429:${hit.newConcurrency}`),
      onOfflinePause: () => events.push('offline'),
      onOnlineResume: () => events.push('online'),
    });

    expect(events).toContain('429:1');
    expect(events).toContain('offline');
    expect(events).toContain('online');
    // Neither 429 nor offline burned retry attempts
    expect(attemptsSeen[0]).toBe(1);
    expect(attemptsSeen[1]).toBe(1);
    expect(attemptsSeen[2]).toBe(1);
  });

  it('throws after maxRetries on persistent retryable errors', async () => {
    const coord = new RateLimitCoordinator({
      maxConcurrency: 2,
      autoDowngrade: true,
      stepUpSuccessThreshold: 8,
    });
    let calls = 0;

    await expect(
      runConcurrentChunkPool({
        indices: [0],
        coordinator: coord,
        maxRetries: 3,
        retryBaseDelayMs: 10,
        signal: new AbortController().signal,
        isOnline: () => true,
        waitForOnline: async () => {},
        sleepFn: async () => {},
        prepareChunk: async (idx) => idx,
        uploadChunk: async (): Promise<ChunkUploadOutcome> => {
          calls++;
          return { kind: 'retryable_error', error: new Error('boom') };
        },
      })
    ).rejects.toThrow('boom');

    expect(calls).toBe(3);
  });
});
