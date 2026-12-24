/**
 * Pure upload scheduling & rate-limit coordination utilities.
 * Designed to be environment-agnostic so it can be thoroughly unit-tested in Node/Vitest.
 */

export function computeBackoffMs(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs = 30_000,
  rand: () => number = Math.random
): number {
  const safeAttempt = Math.max(1, Math.floor(attempt));
  const safeBase = Math.max(100, baseDelayMs);
  const exp = Math.min(maxDelayMs, safeBase * Math.pow(2, safeAttempt - 1));
  const jitter = Math.floor(exp * 0.25 * Math.max(0, Math.min(1, rand())));
  return Math.round(exp + jitter);
}

export interface RateLimitCoordinatorOptions {
  maxConcurrency: number;
  autoDowngrade: boolean;
  stepUpSuccessThreshold: number;
  rand?: () => number;
}

export interface RateLimitHitResult {
  waitMs: number;
  waitSec: number;
  newConcurrency: number;
  downgraded: boolean;
}

export interface SuccessStepResult {
  steppedUp: boolean;
  newConcurrency: number;
}

/**
 * Coordinates global 429 cooldown and adaptive concurrency downgrade/step-up
 * across all concurrent upload channels for a file.
 */
export class RateLimitCoordinator {
  readonly maxConcurrency: number;
  readonly autoDowngrade: boolean;
  readonly stepUpSuccessThreshold: number;
  private readonly rand: () => number;

  private _currentConcurrency: number;
  private _consecutiveSuccesses = 0;
  private _pausedUntilMs = 0;

  constructor(opts: RateLimitCoordinatorOptions) {
    this.maxConcurrency = Math.max(1, Math.floor(opts.maxConcurrency));
    this._currentConcurrency = this.maxConcurrency;
    this.autoDowngrade = Boolean(opts.autoDowngrade);
    this.stepUpSuccessThreshold = Math.max(1, Math.floor(opts.stepUpSuccessThreshold));
    this.rand = opts.rand ?? Math.random;
  }

  get currentConcurrency(): number {
    return this._currentConcurrency;
  }

  get consecutiveSuccesses(): number {
    return this._consecutiveSuccesses;
  }

  get pausedUntilMs(): number {
    return this._pausedUntilMs;
  }

  getWaitMs(now = Date.now()): number {
    return Math.max(0, this._pausedUntilMs - now);
  }

  /**
   * Called whenever ANY channel receives HTTP 429 + Retry-After.
   * Pauses ALL channels until Retry-After + 1s + small jitter, and optionally
   * reduces concurrency by 1 (min 1).
   */
  onRateLimit(retryAfterSec: number, now = Date.now()): RateLimitHitResult {
    const baseSec = Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? Math.ceil(retryAfterSec) : 5;
    const jitterMs = Math.floor(this.rand() * 1000);
    const cooldownMs = (baseSec + 1) * 1000 + jitterMs;
    const targetUntil = now + cooldownMs;
    if (targetUntil > this._pausedUntilMs) {
      this._pausedUntilMs = targetUntil;
    }

    this._consecutiveSuccesses = 0;
    let downgraded = false;
    if (this.autoDowngrade && this._currentConcurrency > 1) {
      this._currentConcurrency -= 1;
      downgraded = true;
    }

    const waitMs = Math.max(0, this._pausedUntilMs - now);
    return {
      waitMs,
      waitSec: Math.max(1, Math.ceil(waitMs / 1000)),
      newConcurrency: this._currentConcurrency,
      downgraded,
    };
  }

  /**
   * Called when a chunk completes successfully.
   * After stepUpSuccessThreshold consecutive successes, steps concurrency back up by 1
   * until maxConcurrency is reached.
   */
  onSuccess(): SuccessStepResult {
    this._consecutiveSuccesses += 1;
    if (
      this._currentConcurrency < this.maxConcurrency &&
      this._consecutiveSuccesses >= this.stepUpSuccessThreshold
    ) {
      this._currentConcurrency += 1;
      this._consecutiveSuccesses = 0;
      return { steppedUp: true, newConcurrency: this._currentConcurrency };
    }
    return { steppedUp: false, newConcurrency: this._currentConcurrency };
  }
}

export type ChunkUploadOutcome =
  | { kind: 'ok' }
  | { kind: 'rate_limit'; retryAfterSec: number }
  | { kind: 'offline' }
  | { kind: 'retryable_error'; error: Error };

export interface ConcurrentPoolOptions<TPrepared> {
  indices: number[];
  coordinator: RateLimitCoordinator;
  maxRetries: number;
  retryBaseDelayMs: number;
  signal: AbortSignal;
  isOnline: () => boolean;
  waitForOnline: (signal: AbortSignal) => Promise<void>;
  sleepFn: (ms: number, signal: AbortSignal) => Promise<void>;
  prepareChunk: (idx: number) => Promise<TPrepared>;
  uploadChunk: (idx: number, prepared: TPrepared, attempt: number) => Promise<ChunkUploadOutcome>;
  onChunkDone?: (idx: number, activeConcurrency: number) => void;
  onRateLimitPause?: (info: RateLimitHitResult) => void;
  onOfflinePause?: () => void;
  onOnlineResume?: (activeConcurrency: number) => void;
  onConcurrencyChange?: (newConcurrency: number, reason: 'downgrade' | 'stepup') => void;
  onChunkRetry?: (idx: number, attempt: number, waitMs: number) => void;
  nowFn?: () => number;
}

/**
 * Dynamic-concurrency worker pool with:
 * - 1-chunk-ahead pipelined prefetch (slice + SHA-256)
 * - Global 429 cooldown pause across ALL workers + adaptive concurrency downgrade/step-up
 * - Offline pause/auto-resume without burning retry attempts
 * - Exponential backoff with jitter on transient errors
 */
export async function runConcurrentChunkPool<TPrepared>(
  opts: ConcurrentPoolOptions<TPrepared>
): Promise<void> {
  const {
    indices,
    coordinator,
    maxRetries,
    retryBaseDelayMs,
    signal,
    isOnline,
    waitForOnline,
    sleepFn,
    prepareChunk,
    uploadChunk,
    onChunkDone,
    onRateLimitPause,
    onOfflinePause,
    onOnlineResume,
    onConcurrencyChange,
    onChunkRetry,
    nowFn = Date.now,
  } = opts;

  if (indices.length === 0) return;

  const queue: number[] = indices.slice();
  const attempts = new Map<number, number>();
  const preparedCache = new Map<number, Promise<TPrepared>>();

  let activeUploading = 0;
  let fatalError: unknown = null;
  let slotWaiters: Array<() => void> = [];

  const notifyWaiters = () => {
    const list = slotWaiters;
    slotWaiters = [];
    for (const wake of list) wake();
  };

  const waitForSignalOrWake = (): Promise<void> =>
    new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      const onAbort = () => {
        slotWaiters = slotWaiters.filter((w) => w !== onWake);
        reject(new DOMException('Aborted', 'AbortError'));
      };
      const onWake = () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      slotWaiters.push(onWake);
    });

  const prefetchAhead = () => {
    // Keep at most 2 upcoming chunks prefetched so memory stays bounded (< 60 MiB)
    const prefetchLimit = Math.min(2, queue.length);
    for (let i = 0; i < prefetchLimit; i++) {
      const nextIdx = queue[i]!;
      if (!preparedCache.has(nextIdx)) {
        const p = prepareChunk(nextIdx);
        // Prevent unhandled rejection if aborted before consumed
        p.catch(() => {});
        preparedCache.set(nextIdx, p);
      }
    }
  };

  const getPrepared = (idx: number): Promise<TPrepared> => {
    const cached = preparedCache.get(idx);
    if (cached) return cached;
    const p = prepareChunk(idx);
    preparedCache.set(idx, p);
    return p;
  };

  const worker = async () => {
    while (true) {
      if (fatalError !== null) return;
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');

      // 1. Wait if browser is offline (does not burn retry attempts)
      if (!isOnline()) {
        onOfflinePause?.();
        await waitForOnline(signal);
        onOnlineResume?.(coordinator.currentConcurrency);
        notifyWaiters();
        continue;
      }

      // 2. Wait if global 429 cooldown is active
      const waitMs = coordinator.getWaitMs(nowFn());
      if (waitMs > 0) {
        await sleepFn(waitMs, signal);
        continue;
      }

      // 3. Respect dynamic concurrency cap
      if (activeUploading >= coordinator.currentConcurrency) {
        if (queue.length === 0) return;
        await waitForSignalOrWake();
        continue;
      }

      // 4. Take next chunk from queue
      const idx = queue.shift();
      if (idx === undefined) {
        if (activeUploading === 0) {
          notifyWaiters();
          return;
        }
        // Other workers might re-enqueue a chunk on 429/offline, so wait until they finish or re-queue
        await waitForSignalOrWake();
        continue;
      }

      activeUploading += 1;
      prefetchAhead();

      let prepared: TPrepared;
      try {
        prepared = await getPrepared(idx);
      } catch (err) {
        activeUploading -= 1;
        fatalError = err;
        notifyWaiters();
        throw err;
      }

      const prevAttempt = attempts.get(idx) ?? 0;
      const attempt = prevAttempt + 1;

      let outcome: ChunkUploadOutcome;
      try {
        outcome = await uploadChunk(idx, prepared, attempt);
      } catch (err) {
        activeUploading -= 1;
        fatalError = err;
        notifyWaiters();
        throw err;
      }

      activeUploading -= 1;

      if (outcome.kind === 'ok') {
        preparedCache.delete(idx);
        const step = coordinator.onSuccess();
        if (step.steppedUp) {
          onConcurrencyChange?.(step.newConcurrency, 'stepup');
        }
        onChunkDone?.(idx, coordinator.currentConcurrency);
        notifyWaiters();
        continue;
      }

      if (outcome.kind === 'offline') {
        // Re-queue without incrementing attempt count!
        queue.unshift(idx);
        onOfflinePause?.();
        notifyWaiters();
        await waitForOnline(signal);
        onOnlineResume?.(coordinator.currentConcurrency);
        notifyWaiters();
        continue;
      }

      if (outcome.kind === 'rate_limit') {
        // Global 429 pause & optional downgrade; do not burn normal error retries
        queue.unshift(idx);
        const hit = coordinator.onRateLimit(outcome.retryAfterSec, nowFn());
        onRateLimitPause?.(hit);
        if (hit.downgraded) {
          onConcurrencyChange?.(hit.newConcurrency, 'downgrade');
        }
        notifyWaiters();
        await sleepFn(hit.waitMs, signal);
        notifyWaiters();
        continue;
      }

      // Retryable error (network/timeout/5xx/4xx)
      attempts.set(idx, attempt);
      if (attempt >= maxRetries) {
        preparedCache.delete(idx);
        fatalError = outcome.error;
        notifyWaiters();
        throw outcome.error;
      }
      const backoffMs = computeBackoffMs(attempt, retryBaseDelayMs);
      onChunkRetry?.(idx, attempt, backoffMs);
      queue.unshift(idx);
      notifyWaiters();
      await sleepFn(backoffMs, signal);
      notifyWaiters();
    }
  };

  const workerCount = Math.min(coordinator.maxConcurrency, indices.length);
  const workers = Array.from({ length: workerCount }, () => worker());
  await Promise.all(workers);
  if (fatalError !== null) {
    throw fatalError;
  }
}
