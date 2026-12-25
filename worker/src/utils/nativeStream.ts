/**
 * Zero-JS-per-byte download bodies for Cloudflare Workers.
 *
 * Workers Free allows about 10 ms of CPU per request. Any JS reader loop,
 * TransformStream, or byte counter runs once per chunk and burns CPU in
 * proportion to the file size, which kills proxied downloads with
 * exceededCpu. Network waits and native pipeTo do not.
 *
 * FixedLengthStream is required for integrity: a plain upstream ReadableStream
 * makes Workers drop Content-Length and finish a short body as a clean chunked
 * response. Piping into FixedLengthStream keeps the exact Content-Length and
 * aborts the connection if fewer bytes are written. The pipe itself is
 * performed by the runtime.
 */

type FixedLengthCtor = new (n: number) => {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
};

export function fixedLengthStreamCtor(): FixedLengthCtor | null {
  const FLS = (globalThis as { FixedLengthStream?: FixedLengthCtor }).FixedLengthStream;
  return typeof FLS === 'function' ? FLS : null;
}

export function hasFixedLengthStream(): boolean {
  return fixedLengthStreamCtor() !== null;
}

/**
 * Pipes `source` into a FixedLengthStream of `expectedBytes` and returns the
 * fixed readable stream, which must be the Response body.
 * Returns null when FixedLengthStream is unavailable (Node selfhost).
 */
export function pipeToFixedLength(
  source: ReadableStream<Uint8Array>,
  expectedBytes: number,
  onDone?: () => void,
  waitUntil?: (promise: Promise<unknown>) => void
): ReadableStream<Uint8Array> | null {
  const FLS = fixedLengthStreamCtor();
  if (!FLS) return null;
  const existing = fixedLengthCompletion(source);
  if (existing) {
    // Piping one FixedLengthStream readable into another stalls in workerd.
    // The driver already produced an exact-length body, so return it as-is.
    const completion = existing.finally(() => {
      onDone?.();
    });
    if (waitUntil) waitUntil(completion);
    else void completion;
    return source;
  }
  const fixed = new FLS(expectedBytes);
  const completion = source
    .pipeTo(fixed.writable)
    .catch(async (err) => {
      await fixed.writable.abort(err).catch(() => {});
    })
    .finally(() => {
      onDone?.();
    });
  if (waitUntil) waitUntil(completion);
  else void completion;
  return fixed.readable;
}

/**
 * Concatenates exact upstream bodies with native pipeTo into one
 * FixedLengthStream. Prefetches the next body while the current one pipes.
 */
export function concatNativeBodies(opts: {
  expectedBytes: number;
  count: number;
  openBody: (index: number) => Promise<ReadableStream<Uint8Array>>;
}): ReadableStream<Uint8Array> {
  const FLS = fixedLengthStreamCtor();
  if (!FLS) throw new Error('FixedLengthStream unavailable');
  const fixed = new FLS(opts.expectedBytes);

  type Opened = { body: ReadableStream<Uint8Array> } | { err: unknown };
  const start = (index: number): Promise<Opened> =>
    opts.openBody(index).then(
      (body) => ({ body }),
      (err) => ({ err })
    );

  const run = (async () => {
    let next: Promise<Opened> | null = opts.count > 0 ? start(0) : null;
    try {
      for (let i = 0; i < opts.count; i++) {
        const opened = await next!;
        next = i + 1 < opts.count ? start(i + 1) : null;
        if ('err' in opened) throw opened.err;
        await opened.body.pipeTo(fixed.writable, { preventClose: true });
      }
      await fixed.writable.close();
    } catch (err) {
      if (next) {
        const pending = next;
        void pending.then((opened) => {
          if ('body' in opened) return opened.body.cancel().catch(() => {});
        });
      }
      await fixed.writable.abort(err).catch(() => {});
    }
  })();
  markFixedLength(fixed.readable, run);
  return fixed.readable;
}

const FIXED_MARK = Symbol.for('opendrive.fixedLengthBody');

function markFixedLength(stream: ReadableStream<Uint8Array>, completion: Promise<unknown>): void {
  Object.defineProperty(stream, FIXED_MARK, { value: completion, enumerable: false });
}

export function fixedLengthCompletion(stream: ReadableStream<Uint8Array>): Promise<unknown> | null {
  const value = (stream as unknown as Record<symbol, unknown>)[FIXED_MARK];
  return value instanceof Promise ? value : null;
}

export function isFixedLengthBody(stream: ReadableStream<Uint8Array>): boolean {
  return fixedLengthCompletion(stream) !== null;
}

/**
 * Returns the upstream body when it is exactly the requested slice, so the
 * bytes never pass through a JS reader. Falls back to the slicing wrapper
 * only when the upstream ignored Range and sent a larger object.
 */
export function exactUpstreamBody(
  res: Response,
  localStart: number,
  localEnd: number,
  chunkSize: number,
  sliceFallback: (
    body: ReadableStream<Uint8Array>,
    skipBytes: number,
    takeBytes: number
  ) => ReadableStream<Uint8Array>
): ReadableStream<Uint8Array> {
  const expectedLen = localEnd - localStart + 1;
  const body = res.body;
  if (!body) {
    return new ReadableStream({
      start(controller) {
        controller.close();
      },
    });
  }
  if (!hasFixedLengthStream()) {
    return sliceFallback(body, res.status === 206 ? 0 : localStart, expectedLen);
  }

  if (res.status === 206) return body;

  const contentRange = res.headers.get('content-range');
  const contentLengthHeader = res.headers.get('content-length');
  const contentLength = contentLengthHeader ? Number(contentLengthHeader) : NaN;

  if (contentRange) return body;
  if (Number.isFinite(contentLength) && contentLength === expectedLen) return body;

  const wantsWholeChunk = localStart === 0 && expectedLen === chunkSize;
  if (wantsWholeChunk) return body;

  // Upstream ignored Range and returned the whole chunk. Skipping leading
  // bytes needs a reader, but only on this uncommon path.
  if (Number.isFinite(contentLength) && contentLength === chunkSize) {
    return sliceFallback(body, localStart, expectedLen);
  }
  if (localStart === 0) return body;
  return sliceFallback(body, localStart, expectedLen);
}
