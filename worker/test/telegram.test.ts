import { describe, expect, it } from 'vitest';
import {
  locateTelegramChunks,
  TelegramDriver,
  TelegramRateLimitError,
  type FilePathCache,
} from '../src/drivers/telegram';
import type { Env } from '../src/env';

function createMemoryCache(): FilePathCache & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    async get(id) {
      return store.get(id) ?? null;
    },
    async set(id, val) {
      store.set(id, val);
    },
    async delete(id) {
      store.delete(id);
    },
  };
}

async function readAllBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      parts.push(value);
      total += value.byteLength;
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

describe('TelegramDriver chunk localization & windowed 206', () => {
  it('locates exact slices across chunk boundaries', () => {
    const chunks = [
      { chunkIndex: 0, size: 10, remoteId: 'c0' },
      { chunkIndex: 1, size: 10, remoteId: 'c1' },
      { chunkIndex: 2, size: 5, remoteId: 'c2' },
    ];
    const res = locateTelegramChunks(chunks, { start: 7, end: 22 });
    expect(res.truncated).toBe(false);
    expect(res.actualRange).toEqual({ start: 7, end: 22 });
    expect(res.slices).toEqual([
      { chunkIndex: 0, remoteId: 'c0', chunkSize: 10, localStart: 7, localEnd: 9 },
      { chunkIndex: 1, remoteId: 'c1', chunkSize: 10, localStart: 0, localEnd: 9 },
      { chunkIndex: 2, remoteId: 'c2', chunkSize: 5, localStart: 0, localEnd: 2 },
    ]);
  });

  it('truncates range to max 20 chunks to stay under 50 Workers subrequests', () => {
    const chunks = Array.from({ length: 25 }, (_, i) => ({
      chunkIndex: i,
      size: 100,
      remoteId: `c${i}`,
    }));
    const res = locateTelegramChunks(chunks, { start: 0, end: 2499 }, 20);
    expect(res.truncated).toBe(true);
    expect(res.slices.length).toBe(20);
    expect(res.actualRange).toEqual({ start: 0, end: 1999 });
  });
});

describe('TelegramDriver streaming splice & 404/429 handling', () => {
  const mockEnv = {
    TG_BOT_TOKEN: 'TEST_TOKEN',
    TG_CHANNEL_ID: '-100123456',
  } as unknown as Env;

  it('splices chunks when upstream returns 200 (ignoring Range) and retries on 404 expired path', async () => {
    const payload0 = new TextEncoder().encode('0123456789'); // 10 bytes
    const payload1 = new TextEncoder().encode('abcdefghij'); // 10 bytes
    const cache = createMemoryCache();
    // Seed stale cached path for c0 to test 404 eviction & refresh
    cache.store.set('c0', 'stale/path0.bin');

    let getFileCalls = 0;
    const mockFetch: typeof fetch = async (input, _init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/getFile?file_id=c0')) {
        getFileCalls++;
        return Response.json({ ok: true, result: { file_path: 'fresh/path0.bin' } });
      }
      if (url.includes('/getFile?file_id=c1')) {
        getFileCalls++;
        return Response.json({ ok: true, result: { file_path: 'fresh/path1.bin' } });
      }
      if (url.includes('/stale/path0.bin')) {
        return new Response('Not Found', { status: 404 });
      }
      if (url.includes('/fresh/path0.bin')) {
        // Simulate upstream ignoring Range and returning full 200
        return new Response(payload0, { status: 200 });
      }
      if (url.includes('/fresh/path1.bin')) {
        // Simulate upstream honoring Range with 206 (bytes 0-3 -> 'abcd')
        return new Response(payload1.subarray(0, 4), { status: 206 });
      }
      return new Response('Unexpected URL', { status: 500 });
    };

    const driver = new TelegramDriver(mockEnv, { fetchFn: mockFetch, filePathCache: cache });
    const { stream, actualRange } = await driver.openDownloadStream({
      file: { id: 'f1', size: 20, mime: 'text/plain', storageKey: '-100123456' },
      chunks: [
        { chunkIndex: 0, size: 10, remoteId: 'c0' },
        { chunkIndex: 1, size: 10, remoteId: 'c1' },
      ],
      range: { start: 6, end: 13 }, // '6789' + 'abcd'
    });

    expect(actualRange).toEqual({ start: 6, end: 13 });
    const bytes = await readAllBytes(stream);
    expect(new TextDecoder().decode(bytes)).toBe('6789abcd');
    expect(getFileCalls).toBe(2); // c0 refreshed after 404, c1 fetched once
    expect(cache.store.get('c0')).toBe('fresh/path0.bin');
  });

  it('throws TelegramRateLimitError with retry_after on 429 without sleeping', async () => {
    const mockFetch: typeof fetch = async () =>
      Response.json(
        {
          ok: false,
          error_code: 429,
          description: 'Too Many Requests: retry after 12',
          parameters: { retry_after: 12 },
        },
        { status: 429 }
      );

    const driver = new TelegramDriver(mockEnv, { fetchFn: mockFetch });
    const buf = new Uint8Array([1, 2, 3, 4]).buffer;

    await expect(
      driver.uploadChunk({
        fileId: 'f1',
        storageKey: '-100123456',
        chunkIndex: 0,
        body: buf,
        size: 4,
      })
    ).rejects.toSatisfy((err: unknown) => err instanceof TelegramRateLimitError && err.retryAfterSec === 12);
  });
});
