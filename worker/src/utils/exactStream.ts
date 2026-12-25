/**
 * Download integrity helpers.
 *
 * Cloudflare Workers strips Content-Length from responses whose body is an
 * ordinary ReadableStream and sends Transfer-Encoding: chunked instead. If that
 * stream ends early (upstream EOF, upstream error, or the runtime cancelling a
 * stalled invocation) the chunked body is terminated normally, so clients accept
 * a truncated file as HTTP 200/206 success.
 *
 * FixedLengthStream makes the runtime send an exact Content-Length and abort the
 * connection if fewer bytes are written. Clients then see a transport error and
 * can resume with Range instead of saving a truncated file.
 */

export function errorIfShort(
  source: ReadableStream<Uint8Array>,
  expectedBytes: number
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let emitted = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          if (emitted < expectedBytes) {
            controller.error(
              new Error('download truncated: sent ' + emitted + ' of ' + expectedBytes + ' bytes')
            );
            return;
          }
          controller.close();
          return;
        }
        if (!value || value.byteLength === 0) return;
        let out = value;
        if (emitted + out.byteLength > expectedBytes) {
          out = out.subarray(0, expectedBytes - emitted);
        }
        emitted += out.byteLength;
        if (out.byteLength > 0) controller.enqueue(out);
        if (emitted >= expectedBytes) {
          controller.close();
          await reader.cancel().catch(() => {});
        }
      } catch (err) {
        controller.error(err);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => {});
    },
  });
}

export function withExactContentLength(
  source: ReadableStream<Uint8Array>,
  expectedBytes: number
): ReadableStream<Uint8Array> {
  const guarded = errorIfShort(source, expectedBytes);
  const FLS = (globalThis as {
    FixedLengthStream?: new (n: number) => {
      readable: ReadableStream<Uint8Array>;
      writable: WritableStream<Uint8Array>;
    };
  }).FixedLengthStream;
  if (typeof FLS !== 'function') return guarded;
  const fixed = new FLS(expectedBytes);
  guarded.pipeTo(fixed.writable).catch(() => {});
  return fixed.readable;
}

function retryDelayMs(attempt: number, err: unknown): number {
  const retryAfterSec =
    err && typeof err === 'object' && 'retryAfterSec' in err
      ? Number((err as { retryAfterSec?: number }).retryAfterSec)
      : NaN;
  if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
    return Math.min(retryAfterSec * 1000, 15_000);
  }
  const base = Math.min(250 * 2 ** attempt, 4_000);
  return base + Math.floor(Math.random() * 100);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleTimeoutMs: number
): Promise<ReadableStreamReadResult<Uint8Array>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error('upstream idle timeout after ' + idleTimeoutMs + 'ms'));
        }, idleTimeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Streams exactly expectedBytes, reopening the upstream at the next byte
 * offset when the current stream ends early, errors, or stalls.
 * If retries are exhausted, the returned stream errors. It never closes short.
 */
export function resumeExactStream(opts: {
  expectedBytes: number;
  initial: ReadableStream<Uint8Array>;
  reopen: (emitted: number) => Promise<ReadableStream<Uint8Array>>;
  maxRetries?: number;
  idleTimeoutMs?: number;
}): ReadableStream<Uint8Array> {
  const maxRetries = opts.maxRetries ?? 5;
  const idleTimeoutMs = opts.idleTimeoutMs ?? 20_000;
  let emitted = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = opts.initial.getReader();
  let failures = 0;
  let cancelled = false;

  const dropReader = async () => {
    if (!reader) return;
    const current = reader;
    reader = null;
    await Promise.race([
      current.cancel().catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 1000)),
    ]);
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (!cancelled) {
        if (emitted >= opts.expectedBytes) {
          await dropReader();
          controller.close();
          return;
        }
        try {
          if (!reader) {
            reader = (await opts.reopen(emitted)).getReader();
          }
          const { done, value } = await readWithIdleTimeout(reader, idleTimeoutMs);
          if (done) {
            reader = null;
            if (emitted >= opts.expectedBytes) {
              controller.close();
              return;
            }
            throw new Error('upstream ended early at ' + emitted + ' of ' + opts.expectedBytes + ' bytes');
          }
          if (!value || value.byteLength === 0) continue;
          let out = value;
          const remaining = opts.expectedBytes - emitted;
          if (out.byteLength > remaining) out = out.subarray(0, remaining);
          emitted += out.byteLength;
          failures = 0;
          controller.enqueue(out);
          if (emitted >= opts.expectedBytes) {
            await dropReader();
            controller.close();
          }
          return;
        } catch (err) {
          await dropReader();
          if (cancelled) return;
          failures += 1;
          if (failures > maxRetries) {
            controller.error(
              err instanceof Error
                ? err
                : new Error('download failed at ' + emitted + ' of ' + opts.expectedBytes + ' bytes')
            );
            return;
          }
          await sleep(retryDelayMs(failures - 1, err));
        }
      }
    },
    async cancel(reason) {
      cancelled = true;
      await dropReader();
      void reason;
    },
  });
}
