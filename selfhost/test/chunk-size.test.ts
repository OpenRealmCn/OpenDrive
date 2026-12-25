import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createSelfHostRuntime } from '../src/server';

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opendrive-chunk-size-'));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const BASE = 'http://localhost:8787';
const MIB = 1024 * 1024;

async function setup() {
  const runtime = await createSelfHostRuntime({
    dataDir: makeTempDir(),
    staticDir: null,
    processEnv: { LOCAL_STORAGE: 'true' },
  });
  const password = fs.readFileSync(runtime.generatedPasswordFile!, 'utf8').trim();
  const res = await runtime.fetch(
    new Request(BASE + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    })
  );
  expect(res.status).toBe(200);
  const cookie = (res.headers.get('set-cookie') || '').split(';')[0]!;
  return { runtime, cookie };
}

async function jsonOf<T>(res: Response): Promise<T> {
  return ((await res.json()) as { data: T }).data;
}

describe('automatic upload chunk size and resume', () => {
  it('chooses a memory-safe local chunk size automatically', async () => {
    const { runtime, cookie } = await setup();
    const content = Buffer.alloc(Math.floor(2.5 * MIB), 7);
    const sha256 = crypto.createHash('sha256').update(content).digest('hex');
    const initRes = await runtime.fetch(
      new Request(BASE + '/api/uploads/init', {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'default-chunk.bin',
          size: content.length,
          mime: 'application/octet-stream',
          sha256,
        }),
      })
    );
    expect(initRes.status).toBe(201);
    const init = await jsonOf<{ chunkSize: number; chunkCount: number; recommendedConcurrency?: number }>(initRes);
    expect(init.chunkSize).toBe(10 * MIB);
    expect(init.chunkCount).toBe(1);
    expect(init.recommendedConcurrency).toBe(4);
  });

  it('shrinks new proxy chunks when concurrency is raised to 8', async () => {
    const { runtime, cookie } = await setup();
    const save = await runtime.fetch(
      new Request(BASE + '/api/admin/settings', {
        method: 'PUT',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ uploadConfig: { proxyConcurrency: 8 } }),
      })
    );
    expect(save.status).toBe(200);

    const content = Buffer.alloc(Math.floor(2.5 * MIB), 9);
    const sha256 = crypto.createHash('sha256').update(content).digest('hex');
    const initRes = await runtime.fetch(
      new Request(BASE + '/api/uploads/init', {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'auto-small-chunk.bin',
          size: content.length,
          mime: 'application/octet-stream',
          sha256,
        }),
      })
    );
    expect(initRes.status).toBe(201);
    const init = await jsonOf<{ chunkSize: number; chunkCount: number }>(initRes);
    expect(init.chunkSize).toBe(8 * MIB);
    expect(init.chunkCount).toBe(1);
  });

  it('reuses the same session and already uploaded chunks after a partial failure', async () => {
    const { runtime, cookie } = await setup();
    await runtime.fetch(
      new Request(BASE + '/api/admin/settings', {
        method: 'PUT',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ uploadConfig: { proxyConcurrency: 8 } }),
      })
    );

    const content = Buffer.alloc(Math.floor(20 * MIB), 3);
    const sha256 = crypto.createHash('sha256').update(content).digest('hex');
    const initRes = await runtime.fetch(
      new Request(BASE + '/api/uploads/init', {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'resume-me.bin',
          size: content.length,
          mime: 'application/octet-stream',
          sha256,
        }),
      })
    );
    expect(initRes.status).toBe(201);
    const init = await jsonOf<{ sessionId: string; chunkSize: number; chunkCount: number }>(initRes);
    expect(init.chunkSize).toBe(8 * MIB);
    expect(init.chunkCount).toBe(3);

    const first = content.subarray(0, init.chunkSize);
    const put = await runtime.fetch(
      new Request(BASE + `/api/uploads/${init.sessionId}/chunks/0`, {
        method: 'PUT',
        headers: { Cookie: cookie, 'Content-Type': 'application/octet-stream' },
        body: first,
      })
    );
    expect(put.status).toBe(200);

    const retryInitRes = await runtime.fetch(
      new Request(BASE + '/api/uploads/init', {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'resume-me.bin',
          size: content.length,
          mime: 'application/octet-stream',
          sha256,
        }),
      })
    );
    expect(retryInitRes.status).toBe(200);
    const retryInit = await jsonOf<{
      sessionId: string;
      resumed?: boolean;
      uploadedParts?: Array<{ partNumber: number }>;
      chunkSize: number;
    }>(retryInitRes);
    expect(retryInit.resumed).toBe(true);
    expect(retryInit.sessionId).toBe(init.sessionId);
    expect(retryInit.chunkSize).toBe(init.chunkSize);
    expect(retryInit.uploadedParts?.map((p) => p.partNumber)).toEqual([0]);

    const statusRes = await runtime.fetch(
      new Request(BASE + `/api/uploads/${init.sessionId}`, {
        headers: { Cookie: cookie },
      })
    );
    expect(statusRes.status).toBe(200);
    const status = await jsonOf<{ uploadedParts: Array<{ partNumber: number }> }>(statusRes);
    expect(status.uploadedParts.map((p) => p.partNumber)).toEqual([0]);

    for (let idx = 1; idx < init.chunkCount; idx++) {
      const start = idx * init.chunkSize;
      const slice = content.subarray(start, Math.min(content.length, start + init.chunkSize));
      const chunkPut = await runtime.fetch(
        new Request(BASE + `/api/uploads/${init.sessionId}/chunks/${idx}`, {
          method: 'PUT',
          headers: { Cookie: cookie, 'Content-Type': 'application/octet-stream' },
          body: slice,
        })
      );
      expect(chunkPut.status).toBe(200);
    }

    const done = await runtime.fetch(
      new Request(BASE + `/api/uploads/${init.sessionId}/complete`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sha256 }),
      })
    );
    expect(done.status).toBe(200);
  });

  it('does not resume a same-name same-size session when the SHA-256 differs', async () => {
    const { runtime, cookie } = await setup();
    await runtime.fetch(
      new Request(BASE + '/api/admin/settings', {
        method: 'PUT',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ uploadConfig: { proxyConcurrency: 8 } }),
      })
    );

    const contentA = Buffer.alloc(Math.floor(20 * MIB), 1);
    const contentB = Buffer.alloc(Math.floor(20 * MIB), 2);
    const shaA = crypto.createHash('sha256').update(contentA).digest('hex');
    const shaB = crypto.createHash('sha256').update(contentB).digest('hex');

    const initARes = await runtime.fetch(
      new Request(BASE + '/api/uploads/init', {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'same-name.bin',
          size: contentA.length,
          mime: 'application/octet-stream',
          sha256: shaA,
        }),
      })
    );
    expect(initARes.status).toBe(201);
    const initA = await jsonOf<{ sessionId: string; chunkSize: number }>(initARes);
    const putA = await runtime.fetch(
      new Request(BASE + `/api/uploads/${initA.sessionId}/chunks/0`, {
        method: 'PUT',
        headers: { Cookie: cookie, 'Content-Type': 'application/octet-stream' },
        body: contentA.subarray(0, initA.chunkSize),
      })
    );
    expect(putA.status).toBe(200);

    const initBRes = await runtime.fetch(
      new Request(BASE + '/api/uploads/init', {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'same-name.bin',
          size: contentB.length,
          mime: 'application/octet-stream',
          sha256: shaB,
        }),
      })
    );
    expect(initBRes.status).toBe(201);
    const initB = await jsonOf<{ sessionId: string; resumed?: boolean; fileId: string }>(initBRes);
    expect(initB.resumed).not.toBe(true);
    expect(initB.sessionId).not.toBe(initA.sessionId);

    const statusA = await runtime.fetch(
      new Request(BASE + `/api/uploads/${initA.sessionId}`, {
        headers: { Cookie: cookie },
      })
    );
    expect(statusA.status).toBe(200);
    const partsA = await jsonOf<{ uploadedParts: Array<{ partNumber: number }> }>(statusA);
    expect(partsA.uploadedParts.map((p) => p.partNumber)).toEqual([0]);
  });

  it('rejects a chunk body larger than the session chunk size', async () => {
    const { runtime, cookie } = await setup();
    await runtime.fetch(
      new Request(BASE + '/api/admin/settings', {
        method: 'PUT',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ uploadConfig: { proxyConcurrency: 8 } }),
      })
    );

    const content = Buffer.alloc(Math.floor(20 * MIB), 4);
    const sha256 = crypto.createHash('sha256').update(content).digest('hex');
    const initRes = await runtime.fetch(
      new Request(BASE + '/api/uploads/init', {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'oversize-chunk.bin',
          size: content.length,
          mime: 'application/octet-stream',
          sha256,
        }),
      })
    );
    expect(initRes.status).toBe(201);
    const init = await jsonOf<{ sessionId: string; chunkSize: number }>(initRes);
    expect(init.chunkSize).toBe(8 * MIB);

    const oversized = Buffer.alloc(init.chunkSize + 1024, 5);
    const put = await runtime.fetch(
      new Request(BASE + `/api/uploads/${init.sessionId}/chunks/0`, {
        method: 'PUT',
        headers: {
          Cookie: cookie,
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(oversized.length),
        },
        body: oversized,
      })
    );
    expect(put.status).toBe(413);

    const putNoLength = await runtime.fetch(
      new Request(BASE + `/api/uploads/${init.sessionId}/chunks/0`, {
        method: 'PUT',
        headers: { Cookie: cookie, 'Content-Type': 'application/octet-stream' },
        body: oversized,
      })
    );
    expect(putNoLength.status).toBe(413);

    const statusRes = await runtime.fetch(
      new Request(BASE + `/api/uploads/${init.sessionId}`, {
        headers: { Cookie: cookie },
      })
    );
    const status = await jsonOf<{ uploadedParts: Array<{ partNumber: number }> }>(statusRes);
    expect(status.uploadedParts).toEqual([]);
  });
});
