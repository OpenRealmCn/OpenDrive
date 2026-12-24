import { describe, expect, it } from 'vitest';
import {
  extractBotId,
  locateTelegramChunks,
  parseTelegramBotPool,
  resolveBotForMeta,
  selectBotForChunk,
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

describe('Multi-Bot token pool selection & remote_meta mapping', () => {
  it('parses primary TG_BOT_TOKEN + comma/newline TG_BOT_TOKENS, deduplicates, and extracts numeric bot IDs without secrets', () => {
    const pool = parseTelegramBotPool({
      TG_BOT_TOKEN: '111111:SECRET_AAA',
      TG_BOT_TOKENS: '111111:SECRET_AAA, 222222:SECRET_BBB\n333333:SECRET_CCC',
    });
    expect(pool).toHaveLength(3);
    expect(pool.map((b) => b.id)).toEqual(['111111', '222222', '333333']);
    expect(pool.map((b) => b.index)).toEqual([0, 1, 2]);
    expect(extractBotId('999888:XYZ_SECRET', 0)).toBe('999888');
    expect(extractBotId('NO_COLON_TOKEN', 2)).toBe('bot_2');
  });

  it('round-robins bots by chunkIndex and resolves bot from remote_meta (with legacy fallback)', () => {
    const pool = parseTelegramBotPool({
      TG_BOT_TOKENS: '111:AAA,222:BBB',
    });
    expect(selectBotForChunk(pool, 0).id).toBe('111');
    expect(selectBotForChunk(pool, 1).id).toBe('222');
    expect(selectBotForChunk(pool, 2).id).toBe('111');

    // Match by bot_id
    expect(resolveBotForMeta(pool, JSON.stringify({ bot_id: '222', bot_index: 0 })).id).toBe('222');
    // Match by bot_index when bot_id absent
    expect(resolveBotForMeta(pool, JSON.stringify({ bot_index: 1 })).id).toBe('222');
    // Legacy chunk without bot metadata -> falls back to first bot
    expect(resolveBotForMeta(pool, JSON.stringify({ message_id: 99, chat_id: '-1001' })).id).toBe('111');
    expect(resolveBotForMeta(pool, undefined).id).toBe('111');
  });

  it('uses per-chunk bot for upload, stores only bot_id/bot_index (never token), and uses matching bot for download & delete', async () => {
    const multiEnv = {
      TG_BOT_TOKEN: '111:TOK_ONE',
      TG_BOT_TOKENS: '222:TOK_TWO',
      TG_CHANNEL_ID: '-100999',
    } as unknown as Env;

    const seenUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      seenUrls.push(url);
      if (url.includes('/sendDocument')) {
        const isBot2 = url.includes('/bot222:TOK_TWO/');
        return Response.json({
          ok: true,
          result: {
            message_id: isBot2 ? 202 : 101,
            chat: { id: -100999 },
            document: { file_id: isBot2 ? 'fid_bot2' : 'fid_bot1', file_unique_id: 'u' },
          },
        });
      }
      if (url.includes('/getFile?file_id=fid_bot1')) {
        return Response.json({ ok: true, result: { file_path: 'p1.bin' } });
      }
      if (url.includes('/getFile?file_id=fid_bot2')) {
        return Response.json({ ok: true, result: { file_path: 'p2.bin' } });
      }
      if (url.includes('/p1.bin')) {
        return new Response(new TextEncoder().encode('AAAA'), { status: 206 });
      }
      if (url.includes('/p2.bin')) {
        return new Response(new TextEncoder().encode('BBBB'), { status: 206 });
      }
      if (url.includes('/deleteMessage')) {
        return Response.json({ ok: true, result: true });
      }
      return new Response('unexpected', { status: 500 });
    };

    const driver = new TelegramDriver(multiEnv, { fetchFn: mockFetch, filePathCache: createMemoryCache() });
    const up0 = await driver.uploadChunk({
      fileId: 'f1',
      storageKey: '-100999',
      chunkIndex: 0,
      body: new TextEncoder().encode('AAAA').buffer,
      size: 4,
    });
    const up1 = await driver.uploadChunk({
      fileId: 'f1',
      storageKey: '-100999',
      chunkIndex: 1,
      body: new TextEncoder().encode('BBBB').buffer,
      size: 4,
    });

    // Verify remoteMeta stores bot_id and NEVER the token secret
    expect(up0.remoteMeta?.bot_id).toBe('111');
    expect(up1.remoteMeta?.bot_id).toBe('222');
    expect(JSON.stringify(up0.remoteMeta)).not.toContain('TOK_ONE');
    expect(JSON.stringify(up1.remoteMeta)).not.toContain('TOK_TWO');

    // Download both chunks and verify each slice hits its own bot
    const { stream } = await driver.openDownloadStream({
      file: { id: 'f1', size: 8, mime: 'text/plain', storageKey: '-100999' },
      chunks: [
        { chunkIndex: 0, size: 4, remoteId: up0.remoteId, remoteMeta: JSON.stringify(up0.remoteMeta) },
        { chunkIndex: 1, size: 4, remoteId: up1.remoteId, remoteMeta: JSON.stringify(up1.remoteMeta) },
      ],
      range: { start: 0, end: 7 },
    });
    const downloaded = new TextDecoder().decode(await readAllBytes(stream));
    expect(downloaded).toBe('AAAABBBB');
    expect(seenUrls.some((u) => u.includes('/bot111:TOK_ONE/getFile?file_id=fid_bot1'))).toBe(true);
    expect(seenUrls.some((u) => u.includes('/bot222:TOK_TWO/getFile?file_id=fid_bot2'))).toBe(true);

    // Delete both chunks and verify each deleteMessage uses the owning bot
    await driver.deleteObject({
      storageKey: '-100999',
      chunks: [
        { remoteId: up0.remoteId, remoteMeta: JSON.stringify(up0.remoteMeta) },
        { remoteId: up1.remoteId, remoteMeta: JSON.stringify(up1.remoteMeta) },
      ],
    });
    expect(seenUrls.some((u) => u.includes('/bot111:TOK_ONE/deleteMessage'))).toBe(true);
    expect(seenUrls.some((u) => u.includes('/bot222:TOK_TWO/deleteMessage'))).toBe(true);
  });
});

describe('Telegram multi-chunk HTTP Range streaming', () => {
  it('streams arbitrary byte ranges spanning 3 chunks with exact offsets (including upstream 200 fallback)', async () => {
    const chunkData = [
      new TextEncoder().encode('0123456789'), // 0..9
      new TextEncoder().encode('ABCDEFGHIJ'), // 10..19
      new TextEncoder().encode('abcdefghij'), // 20..29
    ];

    const fetchFn: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/getFile?file_id=')) {
        const fid = new URL(url).searchParams.get('file_id')!;
        return new Response(JSON.stringify({ ok: true, result: { file_path: `docs/${fid}` } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const match = url.match(/docs\/chunk_(\d)$/);
      const idx = Number(match?.[1] ?? 0);
      const data = chunkData[idx]!;
      const rangeHeader = new Headers(init?.headers).get('Range');
      // Chunk 1 simulates upstream returning 200 full body (tests local skipping/slicing)
      if (idx === 1 || !rangeHeader) {
        return new Response(data, { status: 200 });
      }
      const m = rangeHeader.match(/bytes=(\d+)-(\d+)/);
      const s = Number(m![1]);
      const e = Number(m![2]);
      return new Response(data.subarray(s, e + 1), {
        status: 206,
        headers: { 'Content-Range': `bytes ${s}-${e}/${data.byteLength}` },
      });
    };

    const driver = new TelegramDriver(
      { TG_BOT_TOKEN: '111:SECRET', TG_CHANNEL_ID: '-100999' } as Env,
      { fetchFn }
    );
    const chunks = [
      { chunkIndex: 0, size: 10, remoteId: 'chunk_0' },
      { chunkIndex: 1, size: 10, remoteId: 'chunk_1' },
      { chunkIndex: 2, size: 10, remoteId: 'chunk_2' },
    ];

    // Cross-chunk range: bytes 7..23 -> "789" + "ABCDEFGHIJ" + "abcd"
    const res1 = await driver.openDownloadStream({
      file: { id: 'f_range', size: 30, mime: 'video/mp4', storageKey: '-100999' },
      chunks,
      range: { start: 7, end: 23 },
    });
    expect(res1.actualRange).toEqual({ start: 7, end: 23 });
    expect(new TextDecoder().decode(await readAllBytes(res1.stream))).toBe('789ABCDEFGHIJabcd');

    // Mid-chunk seek (single chunk 1): bytes 13..17 -> "DEFGH"
    const res2 = await driver.openDownloadStream({
      file: { id: 'f_range', size: 30, mime: 'video/mp4', storageKey: '-100999' },
      chunks,
      range: { start: 13, end: 17 },
    });
    expect(res2.actualRange).toEqual({ start: 13, end: 17 });
    expect(new TextDecoder().decode(await readAllBytes(res2.stream))).toBe('DEFGH');
  });
});
