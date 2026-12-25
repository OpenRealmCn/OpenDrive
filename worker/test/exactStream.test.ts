import { describe, expect, it } from 'vitest';
import { errorIfShort, resumeExactStream, withExactContentLength } from '../src/utils/exactStream';
import { sliceReadableStream, openChunkedDownloadStream } from '../src/drivers/chunkStream';

function bytesStream(parts: Uint8Array[], failAtEnd = false): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < parts.length) {
        controller.enqueue(parts[i++]!);
        return;
      }
      if (failAtEnd) controller.error(new Error('upstream boom'));
      else controller.close();
    },
  });
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<{ data: Uint8Array; error: string | null }> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
  } catch (err) {
    const data = concat(chunks);
    return { data, error: err instanceof Error ? err.message : String(err) };
  }
  return { data: concat(chunks), error: null };
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const n = chunks.reduce((s, c) => s + c.byteLength, 0);
  const out = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  return out;
}

describe('exact download streams', () => {
  it('errors instead of closing when the source ends short', async () => {
    const src = bytesStream([new Uint8Array([1, 2, 3])]);
    const res = await readAll(errorIfShort(src, 6));
    expect(res.data.byteLength).toBe(3);
    expect(res.error).toMatch(/truncated/);
  });

  it('resumes from the emitted offset after an early upstream end', async () => {
    const full = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    let opens = 0;
    const stream = resumeExactStream({
      expectedBytes: full.byteLength,
      initial: bytesStream([full.subarray(0, 3)]),
      reopen: async (emitted) => {
        opens += 1;
        return bytesStream([full.subarray(emitted)]);
      },
      maxRetries: 3,
    });
    const res = await readAll(stream);
    expect(res.error).toBeNull();
    expect(Array.from(res.data)).toEqual(Array.from(full));
    expect(opens).toBe(1);
  });

  it('errors after retries are exhausted and never closes short', async () => {
    const stream = resumeExactStream({
      expectedBytes: 8,
      initial: bytesStream([new Uint8Array([1, 2])]),
      reopen: async () => bytesStream([]),
      maxRetries: 2,
    });
    const res = await readAll(stream);
    expect(res.error).toBeTruthy();
    expect(res.data.byteLength).toBeLessThan(8);
  });

  it('retries an upstream error at chunk N and completes', async () => {
    const full = new Uint8Array([1, 2, 3, 4, 5, 6]);
    let calls = 0;
    const stream = resumeExactStream({
      expectedBytes: full.byteLength,
      initial: bytesStream([full.subarray(0, 2)], true),
      reopen: async (emitted) => {
        calls += 1;
        return bytesStream([full.subarray(emitted)]);
      },
    });
    const res = await readAll(stream);
    expect(res.error).toBeNull();
    expect(Array.from(res.data)).toEqual(Array.from(full));
    expect(calls).toBe(1);
  });

  it('honours Retry-After before retrying', async () => {
    const full = new Uint8Array([4, 5, 6]);
    const err = Object.assign(new Error('rate limited'), { retryAfterSec: 0.05 });
    let failed = false;
    const initial = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!failed) {
          failed = true;
          controller.error(err);
        }
      },
    });
    const t0 = Date.now();
    const stream = resumeExactStream({
      expectedBytes: 3,
      initial,
      reopen: async () => bytesStream([full]),
    });
    const res = await readAll(stream);
    expect(res.error).toBeNull();
    expect(Array.from(res.data)).toEqual([4, 5, 6]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(40);
  });

  it('withExactContentLength uses FixedLengthStream when available', async () => {
    const src = bytesStream([new Uint8Array(4)]);
    const out = withExactContentLength(src, 4);
    const res = await readAll(out);
    expect(res.error).toBeNull();
    expect(res.data.byteLength).toBe(4);
  });
});

describe('chunk slice early EOF', () => {
  it('errors when a slice ends before its expected length', async () => {
    const sliced = sliceReadableStream(bytesStream([new Uint8Array([1, 2])]), 0, 5);
    const res = await readAll(sliced);
    expect(res.error).toMatch(/ended early/);
    expect(res.data.byteLength).toBe(2);
  });

  it('does not splice the next chunk after a short slice', async () => {
    const chunks = [
      { chunkIndex: 0, size: 4, remoteId: 'a' },
      { chunkIndex: 1, size: 4, remoteId: 'b' },
    ];
    const { stream } = openChunkedDownloadStream({
      chunks,
      range: { start: 0, end: 7 },
      maxChunks: 20,
      fetchSlice: async (slice) => {
        if (slice.chunk.chunkIndex === 0) return sliceReadableStream(bytesStream([new Uint8Array([1, 2])]), 0, 4);
        return bytesStream([new Uint8Array([5, 6, 7, 8])]);
      },
    });
    const res = await readAll(stream);
    expect(res.error).toBeTruthy();
    expect(Array.from(res.data)).toEqual([1, 2]);
  });
});
