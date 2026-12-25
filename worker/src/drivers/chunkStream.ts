import { concatNativeBodies, exactUpstreamBody, hasFixedLengthStream } from '../utils/nativeStream';
import type { ByteRange } from '../utils/range';

export interface ChunkDescriptor {
  chunkIndex: number;
  size: number;
  remoteId: string;
  remoteMeta?: string;
}

export interface ChunkSlicePlan {
  chunk: ChunkDescriptor;
  localStart: number;
  localEnd: number;
  length: number;
}

/**
 * Computes which chunks intersect `range`, optionally truncating to `maxChunks`
 * to stay within Cloudflare Workers' subrequest budget.
 */
export function planChunkSlices(
  chunks: ChunkDescriptor[],
  range: ByteRange,
  maxChunks: number
): { slices: ChunkSlicePlan[]; actualRange: ByteRange } {
  const sorted = [...chunks].sort((a, b) => a.chunkIndex - b.chunkIndex);
  const slices: ChunkSlicePlan[] = [];
  let offset = 0;

  for (const chunk of sorted) {
    const chunkStart = offset;
    const chunkEnd = offset + chunk.size - 1;
    offset += chunk.size;

    if (chunkEnd < range.start) continue;
    if (chunkStart > range.end) break;

    const localStart = Math.max(0, range.start - chunkStart);
    const localEnd = Math.min(chunk.size - 1, range.end - chunkStart);
    slices.push({
      chunk,
      localStart,
      localEnd,
      length: localEnd - localStart + 1,
    });
    if (slices.length >= maxChunks) break;
  }

  if (slices.length === 0) {
    throw new Error('Requested byte range has no matching chunks');
  }

  const totalOut = slices.reduce((sum, s) => sum + s.length, 0);
  const actualRange: ByteRange = {
    start: range.start,
    end: range.start + totalOut - 1,
  };

  return { slices, actualRange };
}

/**
 * Normalizes an upstream HTTP Response for a requested byte slice [localStart..localEnd]
 * of a chunk of total size `chunkSize`.
 *
 * Handles:
 * - Standard 206 Partial Content
 * - Non-standard 200 OK containing ONLY the requested slice (e.g., ModelScope)
 * - 200 OK containing the full chunk (slices [localStart..localEnd] on the fly)
 */
export function normalizeUpstreamRangeStream(
  res: Response,
  localStart: number,
  localEnd: number,
  chunkSize: number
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

  // Case 1: 206 Partial Content -> stream as-is (trimmed to expectedLen just in case)
  if (res.status === 206) {
    return sliceReadableStream(body, 0, expectedLen);
  }

  // Case 2: 200 OK
  const contentLengthHeader = res.headers.get('content-length');
  const contentLength = contentLengthHeader ? Number(contentLengthHeader) : NaN;
  const contentRange = res.headers.get('content-range');

  // If Content-Range is present or Content-Length equals the requested partial length
  // (ModelScope returns HTTP 200 with exact requested Content-Length), stream directly.
  if (
    contentRange ||
    (Number.isFinite(contentLength) && contentLength === expectedLen && expectedLen < chunkSize)
  ) {
    return sliceReadableStream(body, 0, expectedLen);
  }

  // Otherwise upstream ignored Range and sent full chunk -> slice [localStart..localEnd]
  return sliceReadableStream(body, localStart, expectedLen);
}

export function sliceReadableStream(
  source: ReadableStream<Uint8Array>,
  skipBytes: number,
  takeBytes: number
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let skipped = 0;
  let emitted = 0;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (emitted < takeBytes) {
        const { done, value } = await reader.read();
        if (done) {
          // Upstream ended before the requested slice was fully delivered.
          // Closing here would look like success and, for non-final slices,
          // would splice the next chunk onto a gap. Error instead so the
          // download route can resume from the bytes already emitted.
          if (emitted < takeBytes) {
            controller.error(
              new Error('upstream chunk ended early: sent ' + emitted + ' of ' + takeBytes + ' bytes')
            );
            return;
          }
          controller.close();
          return;
        }
        if (!value || value.byteLength === 0) continue;

        let chunk = value;
        if (skipped < skipBytes) {
          const needSkip = skipBytes - skipped;
          if (chunk.byteLength <= needSkip) {
            skipped += chunk.byteLength;
            continue;
          }
          chunk = chunk.subarray(needSkip);
          skipped = skipBytes;
        }

        const remaining = takeBytes - emitted;
        if (chunk.byteLength > remaining) {
          chunk = chunk.subarray(0, remaining);
        }

        emitted += chunk.byteLength;
        controller.enqueue(chunk);
        if (emitted >= takeBytes) {
          controller.close();
          await reader.cancel().catch(() => {});
        }
        return;
      }
      controller.close();
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => {});
    },
  });
}

/**
 * Concatenates multiple chunk slices into a single ReadableStream with backpressure.
 */
export function openChunkedDownloadStream(input: {
  chunks: ChunkDescriptor[];
  range: ByteRange;
  maxChunks: number;
  fetchSlice: (slice: ChunkSlicePlan) => Promise<ReadableStream<Uint8Array>>;
}): { stream: ReadableStream<Uint8Array>; actualRange: ByteRange } {
  const { slices, actualRange } = planChunkSlices(input.chunks, input.range, input.maxChunks);
  if (hasFixedLengthStream()) {
    const expectedBytes = actualRange.end - actualRange.start + 1;
    const stream = concatNativeBodies({
      expectedBytes,
      count: slices.length,
      openBody: (index) => input.fetchSlice(slices[index]!),
    });
    return { stream, actualRange };
  }
  let sliceIdx = 0;
  let currentReader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (true) {
        if (!currentReader) {
          if (sliceIdx >= slices.length) {
            controller.close();
            return;
          }
          const slice = slices[sliceIdx++]!;
          const subStream = await input.fetchSlice(slice);
          currentReader = subStream.getReader();
        }

        const { done, value } = await currentReader.read();
        if (done) {
          currentReader.releaseLock();
          currentReader = null;
          continue;
        }
        if (value && value.byteLength > 0) {
          controller.enqueue(value);
          return;
        }
      }
    },
    async cancel(reason) {
      if (currentReader) {
        await currentReader.cancel(reason).catch(() => {});
        currentReader = null;
      }
    },
  });

  return { stream, actualRange };
}
