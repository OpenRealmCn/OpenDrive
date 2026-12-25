import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword } from '../../worker/src/crypto/pbkdf2';
import { createSelfHostRuntime } from '../src/server';
import { SqliteD1Database } from '../src/sqlite-d1';

function sha256(buf: Buffer | Uint8Array): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function readReqBody(req: http.IncomingMessage): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of req) parts.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(parts);
}

/**
 * Combined local mock server emulating GitHub, Hugging Face, ModelScope, and Feishu Drive APIs.
 */
function startCombinedMockServer() {
  const ghAssets = new Map<string, Buffer>();
  const ghReleases: Array<{ id: number; tag_name: string; assets: Array<{ id: number; name: string }> }> = [];
  let nextId = 100;

  const hfBlobs = new Map<string, Buffer>();
  const hfFiles = new Map<string, string>();

  const msBlobs = new Map<string, Buffer>();
  const msFiles = new Map<string, Buffer>();

  const fsUploads = new Map<string, { parts: Map<number, Buffer>; blockNum: number }>();
  const fsFiles = new Map<string, Buffer>();

  let baseUrl = '';

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');

    // --- GitHub Mock ---
    if (url.pathname.startsWith('/gh/')) {
      const p = url.pathname.slice(3);
      if (p.startsWith('/cdn/')) {
        const data = ghAssets.get(p.slice(5));
        if (!data) { res.writeHead(404); res.end(); return; }
        const r = req.headers.range;
        if (r && /^bytes=\d+-\d+$/.test(r)) {
          const [s, e] = r.slice(6).split('-').map(Number);
          const slice = data.subarray(s!, e! + 1);
          res.writeHead(206, { 'Content-Length': String(slice.length), 'Content-Range': `bytes ${s}-${e}/${data.length}` });
          res.end(slice);
          return;
        }
        res.writeHead(200, { 'Content-Length': String(data.length) });
        res.end(data);
        return;
      }
      if (req.headers.authorization !== 'Bearer gh_e2e_tok') { res.writeHead(401); res.end(); return; }
      if (req.method === 'GET' && p === '/repos/u/r') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ full_name: 'u/r', private: true }));
        return;
      }
      if (req.method === 'GET' && p === '/repos/u/r/releases') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(ghReleases));
        return;
      }
      if (req.method === 'POST' && p === '/repos/u/r/releases') {
        const b = JSON.parse((await readReqBody(req)).toString()) as { tag_name: string };
        const rel = { id: ghReleases.length + 1, tag_name: b.tag_name, assets: [] };
        ghReleases.push(rel);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(rel));
        return;
      }
      const upM = p.match(/^\/repos\/u\/r\/releases\/(\d+)\/assets$/);
      if (req.method === 'POST' && upM) {
        const data = await readReqBody(req);
        const id = nextId++;
        ghAssets.set(String(id), data);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id, name: url.searchParams.get('name') || 'a.bin', state: 'uploaded' }));
        return;
      }
      const aM = p.match(/^\/repos\/u\/r\/releases\/assets\/(\d+)$/);
      if (aM) {
        if (req.method === 'GET') {
          res.writeHead(302, { Location: `${baseUrl}/gh/cdn/${aM[1]}` });
          res.end();
          return;
        }
        if (req.method === 'DELETE') {
          ghAssets.delete(aM[1]!);
          res.writeHead(204);
          res.end();
          return;
        }
      }
    }

    // --- Hugging Face Mock ---
    if (url.pathname.startsWith('/hf/')) {
      const p = url.pathname.slice(3);
      if (p.startsWith('/put/')) {
        hfBlobs.set(p.slice(5), await readReqBody(req));
        res.writeHead(200);
        res.end();
        return;
      }
      if (p.startsWith('/cdn/')) {
        const data = hfBlobs.get(p.slice(5));
        if (!data) { res.writeHead(404); res.end(); return; }
        const r = req.headers.range;
        if (r && /^bytes=\d+-\d+$/.test(r)) {
          const [s, e] = r.slice(6).split('-').map(Number);
          const slice = data.subarray(s!, e! + 1);
          res.writeHead(206, { 'Content-Length': String(slice.length), 'Content-Range': `bytes ${s}-${e}/${data.length}` });
          res.end(slice);
          return;
        }
        res.writeHead(200, { 'Content-Length': String(data.length) });
        res.end(data);
        return;
      }
      if (req.headers.authorization !== 'Bearer hf_e2e_tok') { res.writeHead(401); res.end(); return; }
      if (req.method === 'GET' && p === '/api/datasets/u/ds') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'u/ds', private: true }));
        return;
      }
      if (req.method === 'POST' && p === '/datasets/u/ds.git/info/lfs/objects/batch') {
        const b = JSON.parse((await readReqBody(req)).toString()) as { objects: Array<{ oid: string; size: number }> };
        res.writeHead(200, { 'Content-Type': 'application/vnd.git-lfs+json' });
        res.end(JSON.stringify({
          transfer: 'basic',
          objects: b.objects.map((o) => ({ oid: o.oid, size: o.size, actions: { upload: { href: `${baseUrl}/hf/put/${o.oid}` } } })),
        }));
        return;
      }
      if (req.method === 'POST' && p === '/api/datasets/u/ds/commit/main') {
        const raw = (await readReqBody(req)).toString().trim();
        for (const line of raw.split('\n')) {
          const obj = JSON.parse(line) as { key: string; value: { path?: string; oid?: string } };
          if (obj.key === 'lfsFile' && obj.value.path && obj.value.oid) hfFiles.set(obj.value.path, obj.value.oid);
          if (obj.key === 'deletedFile' && obj.value.path) hfFiles.delete(obj.value.path);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ commitOid: 'c1' }));
        return;
      }
      if (req.method === 'GET' && p.startsWith('/datasets/u/ds/resolve/main/')) {
        const oid = hfFiles.get(p.slice('/datasets/u/ds/resolve/main/'.length));
        if (!oid) { res.writeHead(404); res.end(); return; }
        res.writeHead(302, { Location: `${baseUrl}/hf/cdn/${oid}` });
        res.end();
        return;
      }
    }

    // --- ModelScope Mock ---
    if (url.pathname.startsWith('/ms/')) {
      const p = url.pathname.slice(3);
      if (req.headers.authorization !== 'Bearer ms_e2e_tok') { res.writeHead(401); res.end(); return; }
      if (req.method === 'GET' && p === '/api/v1/datasets/u/ms') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ Code: 200, Data: { Name: 'ms' } }));
        return;
      }
      if (req.method === 'POST' && p === '/api/v1/repos/datasets/u/ms/info/lfs/objects/batch') {
        const b = JSON.parse((await readReqBody(req)).toString()) as { objects: Array<{ oid: string; size: number }> };
        res.writeHead(200, { 'Content-Type': 'application/vnd.git-lfs+json' });
        res.end(JSON.stringify({
          objects: b.objects.map((o) => ({ oid: o.oid, size: o.size, actions: { upload: { href: `${baseUrl}/ms/put/${o.oid}` } } })),
        }));
        return;
      }
      if (req.method === 'PUT' && p.startsWith('/put/')) {
        msBlobs.set(p.slice(5), await readReqBody(req));
        res.writeHead(200);
        res.end();
        return;
      }
      if (req.method === 'POST' && p === '/api/v1/repos/datasets/u/ms/commit/master') {
        const b = JSON.parse((await readReqBody(req)).toString()) as { actions: Array<{ path: string; sha256?: string }> };
        for (const a of b.actions) {
          if (a.sha256 && msBlobs.has(a.sha256)) msFiles.set(a.path, msBlobs.get(a.sha256)!);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ Code: 200 }));
        return;
      }
      if (p === '/api/v1/datasets/u/ms/repo') {
        const fp = url.searchParams.get('FilePath') || '';
        if (req.method === 'DELETE') { msFiles.delete(fp); res.writeHead(200); res.end('{}'); return; }
        const data = msFiles.get(fp);
        if (!data) { res.writeHead(404); res.end(); return; }
        const r = req.headers.range;
        if (r && /^bytes=\d+-\d+$/.test(r)) {
          const [s, e] = r.slice(6).split('-').map(Number);
          const slice = data.subarray(s!, e! + 1);
          res.writeHead(200, { 'Content-Length': String(slice.length) });
          res.end(slice);
          return;
        }
        res.writeHead(200, { 'Content-Length': String(data.length) });
        res.end(data);
        return;
      }
    }

    // --- Feishu Drive Mock ---
    if (url.pathname.startsWith('/fs/')) {
      const p = url.pathname.slice(3);
      if (req.method === 'POST' && p === '/open-apis/auth/v3/tenant_access_token/internal') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, tenant_access_token: 'fs_tok', expire: 7200 }));
        return;
      }
      if (req.headers.authorization !== 'Bearer fs_tok') { res.writeHead(401); res.end(); return; }
      if (req.method === 'GET' && p === '/open-apis/drive/v1/files') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: { files: [] } }));
        return;
      }
      if (req.method === 'POST' && p === '/open-apis/drive/v1/files/create_folder') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: { token: 'fld_m' } }));
        return;
      }
      if (req.method === 'POST' && p === '/open-apis/drive/v1/files/upload_prepare') {
        const b = JSON.parse((await readReqBody(req)).toString()) as { size: number };
        const blockNum = Math.max(1, Math.ceil(b.size / (4 * 1024 * 1024)));
        const uploadId = `u_${nextId++}`;
        fsUploads.set(uploadId, { parts: new Map(), blockNum });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: { upload_id: uploadId, block_size: 4 * 1024 * 1024, block_num: blockNum } }));
        return;
      }
      if (req.method === 'POST' && p === '/open-apis/drive/v1/files/upload_part') {
        const raw = await readReqBody(req);
        const ct = req.headers['content-type'] || '';
        const boundary = ct.match(/boundary=([^;\s]+)/)?.[1] || '';
        const text = raw.toString('latin1');
        const idM = text.match(/name="upload_id"\r\n\r\n([^\r\n]+)/);
        const seqM = text.match(/name="seq"\r\n\r\n(\d+)/);
        const fIdx = raw.indexOf(Buffer.from('name="file"'));
        const dStart = raw.indexOf(Buffer.from('\r\n\r\n'), fIdx) + 4;
        const dEnd = raw.indexOf(Buffer.from(`\r\n--${boundary}--`), dStart);
        fsUploads.get(idM![1]!)?.parts.set(Number(seqM![1]!), Buffer.from(raw.subarray(dStart, dEnd)));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0 }));
        return;
      }
      if (req.method === 'POST' && p === '/open-apis/drive/v1/files/upload_finish') {
        const b = JSON.parse((await readReqBody(req)).toString()) as { upload_id: string; block_num: number };
        const up = fsUploads.get(b.upload_id)!;
        const merged = Buffer.concat(Array.from({ length: b.block_num }, (_, i) => up.parts.get(i)!));
        const tok = `ft_${nextId++}`;
        fsFiles.set(tok, merged);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: { file_token: tok } }));
        return;
      }
      const dlM = p.match(/^\/open-apis\/drive\/v1\/files\/([^/]+)\/download$/);
      if (req.method === 'GET' && dlM) {
        const data = fsFiles.get(dlM[1]!);
        if (!data) { res.writeHead(404); res.end(); return; }
        const r = req.headers.range;
        if (r && /^bytes=\d+-\d+$/.test(r)) {
          const [s, e] = r.slice(6).split('-').map(Number);
          const slice = data.subarray(s!, e! + 1);
          res.writeHead(206, { 'Content-Length': String(slice.length), 'Content-Range': `bytes ${s}-${e}/${data.length}` });
          res.end(slice);
          return;
        }
        res.writeHead(200, { 'Content-Length': String(data.length) });
        res.end(data);
        return;
      }
      const delM = p.match(/^\/open-apis\/drive\/v1\/files\/([^/]+)$/);
      if (req.method === 'DELETE' && delM) {
        fsFiles.delete(delM[1]!);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0 }));
        return;
      }
    }

    res.writeHead(404);
    res.end();
  });

  return {
    async listen() {
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const addr = server.address() as { port: number };
      baseUrl = `http://127.0.0.1:${addr.port}`;
      return baseUrl;
    },
    async close() {
      await new Promise<void>((r) => server.close(() => r()));
    },
    counts: () => ({ gh: ghAssets.size, hf: hfFiles.size, ms: msFiles.size, fs: fsFiles.size }),
  };
}

describe('Selfhost E2E: Pluggable Storage Drivers, Download Plan & Filename Uniqueness', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opendrive-drivers-e2e-'));
  const mock = startCombinedMockServer();
  let mockUrl = '';
  let runtime: Awaited<ReturnType<typeof createSelfHostRuntime>>;
  let cookie = '';

  beforeAll(async () => {
    mockUrl = await mock.listen();
    const passHash = await hashPassword('e2e-password-123');
    process.env.ADMIN_PASSWORD_HASH = passHash;
    process.env.GITHUB_DRIVE_TOKEN = 'gh_e2e_tok';
    process.env.HF_TOKEN = 'hf_e2e_tok';
    runtime = await createSelfHostRuntime({
      dataDir: tmpDir,
      staticDir: null,
      processEnv: {
        ...process.env,
        APP_ORIGIN: 'http://127.0.0.1:8787',
        DEFAULT_DL_ORIGIN: 'http://127.0.0.1:8787',
        ADMIN_PASSWORD_HASH: passHash,
        GITHUB_DRIVE_TOKEN: 'gh_e2e_tok',
        HF_TOKEN: 'hf_e2e_tok',
      },
    });

    const loginRes = await runtime.fetch(
      new Request('http://127.0.0.1:8787/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'e2e-password-123' }),
      })
    );
    expect(loginRes.status).toBe(200);
    cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0]!;
  });

  afterAll(async () => {
    runtime?.sqliteDb.close();
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function apiJson<T>(p: string, init?: RequestInit): Promise<{ status: number; body: { ok: boolean; data: T } }> {
    const res = await runtime.fetch(
      new Request(`http://127.0.0.1:8787${p}`, {
        ...init,
        headers: {
          Cookie: cookie,
          ...(init?.body && typeof init.body === 'string' ? { 'Content-Type': 'application/json' } : {}),
          ...(init?.headers ?? {}),
        },
      })
    );
    return { status: res.status, body: (await res.json()) as { ok: boolean; data: T } };
  }

  it('creates all 4 new drivers (env + encrypted secrets), health-checks, uploads, Range-downloads, builds download-plan, dedups, shares, and deletes', async () => {
    const instancesToCreate = [
      {
        id: 'inst-gh',
        type: 'github',
        name: 'GitHub Mock',
        config: { owner: 'u', repo: 'r', apiBaseUrl: `${mockUrl}/gh`, uploadsBaseUrl: `${mockUrl}/gh` },
        secrets: { token: { mode: 'env', envName: 'GITHUB_DRIVE_TOKEN' } },
      },
      {
        id: 'inst-hf',
        type: 'huggingface',
        name: 'HF Mock',
        config: { repo: 'u/ds', apiBaseUrl: `${mockUrl}/hf` },
        secrets: { token: { mode: 'env', envName: 'HF_TOKEN' } },
      },
      {
        id: 'inst-ms',
        type: 'modelscope',
        name: 'ModelScope Mock',
        config: { repo: 'u/ms', apiBaseUrl: `${mockUrl}/ms` },
        // Encrypted secret stored in D1!
        secrets: { token: { mode: 'enc', value: 'ms_e2e_tok' } },
      },
      {
        id: 'inst-fs',
        type: 'feishu_drive',
        name: 'Feishu Mock',
        config: { folderToken: 'fld_root', apiBaseUrl: `${mockUrl}/fs` },
        secrets: {
          appId: { mode: 'enc', value: 'cli_e2e' },
          appSecret: { mode: 'enc', value: 'sec_e2e' },
        },
      },
    ];

    for (const spec of instancesToCreate) {
      const created = await apiJson<{ instance: { id: string } }>('/api/admin/storages', {
        method: 'POST',
        body: JSON.stringify(spec),
      });
      expect(created.status).toBe(201);
      // Verify NO secret value ever leaked in response
      const rawJson = JSON.stringify(created.body);
      expect(rawJson).not.toContain('gh_e2e_tok');
      expect(rawJson).not.toContain('hf_e2e_tok');
      expect(rawJson).not.toContain('ms_e2e_tok');
      expect(rawJson).not.toContain('sec_e2e');

      // Health check
      const health = await apiJson<{ health: { ok: boolean } }>(`/api/admin/storages/${spec.id}/test`, {
        method: 'POST',
      });
      expect(health.body.data.health.ok).toBe(true);

      // Admin enables frontend driver selection and marks this instance selectable
      const enableRes = await apiJson('/api/admin/storages/upload-choice', {
        method: 'PUT',
        body: JSON.stringify({ allowDriverSelection: true, instances: [{ id: spec.id, frontendSelectable: true }] }),
      });
      expect(enableRes.status).toBe(200);

      // Upload a file specifically to this driver instance
      const payload = Buffer.from(`Payload for ${spec.id}: ${'X'.repeat(4096)}`);
      const fileSha = sha256(payload);
      const initRes = await apiJson<{ sessionId: string; fileId: string; storageId: string }>(
        '/api/uploads/init',
        {
          method: 'POST',
          body: JSON.stringify({
            folderId: null,
            name: `${spec.id}.bin`,
            size: payload.length,
            mime: 'application/octet-stream',
            storageId: spec.id,
          }),
        }
      );
      expect(initRes.status).toBe(201);
      expect(initRes.body.data.storageId).toBe(spec.id);

      const putRes = await runtime.fetch(
        new Request(`http://127.0.0.1:8787/api/uploads/${initRes.body.data.sessionId}/chunks/0`, {
          method: 'PUT',
          headers: { Cookie: cookie, 'X-Chunk-Sha256': fileSha },
          body: payload,
        })
      );
      expect(putRes.status).toBe(200);

      const compRes = await apiJson<{ id: string }>(`/api/uploads/${initRes.body.data.sessionId}/complete`, {
        method: 'POST',
        body: JSON.stringify({ sha256: fileSha }),
      });
      expect(compRes.status).toBe(200);

      // Download Plan + /d/chunk/:ticket/:index verification
      const planRes = await apiJson<{
        planId: string;
        segments: Array<{ index: number; start: number; end: number; url: string; direct: boolean }>;
      }>(`/api/files/${initRes.body.data.fileId}/download-plan`, {
        method: 'POST',
        body: JSON.stringify({ concurrency: 4 }),
      });
      expect(planRes.status).toBe(200);
      expect(planRes.body.data.segments.length).toBe(1);
      expect(planRes.body.data.segments[0]!.direct).toBe(false);
      // Verify no secret leaked in plan URLs
      expect(JSON.stringify(planRes.body)).not.toContain('tok');

      const segRes = await runtime.fetch(
        new Request(planRes.body.data.segments[0]!.url, { headers: { Range: 'bytes=0-31' } })
      );
      expect(segRes.status).toBe(206);
      const segBuf = Buffer.from(await segRes.arrayBuffer());
      expect(segBuf.equals(payload.subarray(0, 32))).toBe(true);

      // Instant upload (dedup) into same folder -> auto-renamed to "(1)"!
      const dupRes = await apiJson<{ instant: boolean; file: { id: string; name: string } }>(
        '/api/uploads/init',
        {
          method: 'POST',
          body: JSON.stringify({
            folderId: null,
            name: `${spec.id}.bin`,
            size: payload.length,
            sha256: fileSha,
            storageId: spec.id,
          }),
        }
      );
      expect(dupRes.body.data.instant).toBe(true);
      expect(dupRes.body.data.file.name).toBe(`${spec.id} (1).bin`);

      // Delete first copy -> remote blob still intact because dedup copy references it
      await apiJson(`/api/files/${initRes.body.data.fileId}`, { method: 'DELETE' });
      // Second copy still downloadable via /download-plan
      const plan2 = await apiJson<{ segments: Array<{ url: string }> }>(
        `/api/files/${dupRes.body.data.file.id}/download-plan`,
        { method: 'POST', body: '{}' }
      );
      const fullRes = await runtime.fetch(new Request(plan2.body.data.segments[0]!.url));
      expect(fullRes.status).toBe(200);
      expect(sha256(Buffer.from(await fullRes.arrayBuffer()))).toBe(fileSha);

      // Delete second copy -> remote blob cleaned up!
      await apiJson(`/api/files/${dupRes.body.data.file.id}`, { method: 'DELETE' });
    }

    expect(mock.counts()).toEqual({ gh: 0, hf: 0, ms: 0, fs: 0 });
  });

  it('enforces unique filenames per folder on precheck + init + rename', async () => {
    const payload = Buffer.from('unique-name-test-content');
    const fileSha = sha256(payload);

    // 1st upload: report.txt
    const init1 = await apiJson<{ sessionId: string; fileId: string }>('/api/uploads/init', {
      method: 'POST',
      body: JSON.stringify({ folderId: null, name: 'report.txt', size: payload.length, mime: 'text/plain' }),
    });
    await runtime.fetch(
      new Request(`http://127.0.0.1:8787/api/uploads/${init1.body.data.sessionId}/chunks/0`, {
        method: 'PUT',
        headers: { Cookie: cookie },
        body: payload,
      })
    );
    await apiJson(`/api/uploads/${init1.body.data.sessionId}/complete`, {
      method: 'POST',
      body: JSON.stringify({ sha256: fileSha }),
    });

    // 2nd upload via precheck: should auto-rename to report (1).txt
    const pre = await apiJson<{ matched: boolean; file: { id: string; name: string } }>('/api/uploads/precheck', {
      method: 'POST',
      body: JSON.stringify({ folderId: null, name: 'report.txt', size: payload.length, sha256: fileSha }),
    });
    expect(pre.body.data.matched).toBe(true);
    expect(pre.body.data.file.name).toBe('report (1).txt');

    // 3rd upload via init (no sha256): should auto-rename to report (2).txt
    const init3 = await apiJson<{ sessionId: string; fileId: string }>('/api/uploads/init', {
      method: 'POST',
      body: JSON.stringify({ folderId: null, name: 'report.txt', size: 5, mime: 'text/plain' }),
    });
    await runtime.fetch(
      new Request(`http://127.0.0.1:8787/api/uploads/${init3.body.data.sessionId}/chunks/0`, {
        method: 'PUT',
        headers: { Cookie: cookie },
        body: Buffer.from('hello'),
      })
    );
    const comp3 = await apiJson<{ name: string; id: string }>(`/api/uploads/${init3.body.data.sessionId}/complete`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    expect(comp3.body.data.name).toBe('report (2).txt');

    // Rename report (2).txt back to report.txt -> collision keeps unique name report (2).txt (excluding self)
    const ren = await apiJson<{ name: string }>(`/api/files/${comp3.body.data.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ name: 'report.txt' }),
    });
    expect(ren.body.data.name).toBe('report (2).txt');
  });

  it('migrates a copy of live backup data cleanly through 0001..0005 with storage_id backfill', async () => {
    const migrationsDir = path.resolve(__dirname, '../../worker/migrations');
    const backupPath = '/workspace/opendrive/acceptance/live/pre-migration-backup.json';
    const db = new SqliteD1Database(':memory:');
    const d1 = db.asD1();

    // Apply 0001..0004 first
    const allSql = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
    for (const f of allSql.filter((n) => n < '0005')) {
      const sql = fs.readFileSync(path.join(migrationsDir, f), 'utf8');
      await d1.exec(sql);
    }

    // Seed with real live backup rows if present, plus synthetic r2 & telegram rows
    let seededFiles = 0;
    if (fs.existsSync(backupPath)) {
      const raw = JSON.parse(fs.readFileSync(backupPath, 'utf8')) as {
        tables?: { files?: Array<Record<string, unknown>> };
      };
      for (const f of raw.tables?.files ?? []) {
        await d1
          .prepare(
            `INSERT OR IGNORE INTO files (id, folder_id, name, size, mime, sha256, driver, storage_key, chunk_size, chunk_count, status, created_at, updated_at, deleted_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            f.id, f.folder_id ?? null, f.name, f.size, f.mime ?? 'application/octet-stream',
            f.sha256 ?? null, f.driver, f.storage_key ?? null, f.chunk_size ?? 0,
            f.chunk_count ?? 1, f.status ?? 'ready', f.created_at ?? 1, f.updated_at ?? 1, f.deleted_at ?? null
          )
          .run();
        seededFiles++;
      }
    }
    // Also insert guaranteed r2 + telegram rows
    await d1
      .prepare(
        `INSERT OR IGNORE INTO files (id, folder_id, name, size, mime, driver, storage_key, chunk_size, chunk_count, status, created_at, updated_at)
         VALUES ('mig-r2', NULL, 'a.bin', 10, 'application/octet-stream', 'r2', 'files/mig-r2', 0, 1, 'ready', 1, 1),
                ('mig-tg', NULL, 'b.bin', 20, 'application/octet-stream', 'telegram', '-1001', 10, 2, 'ready', 1, 1)`
      )
      .run();

    // Now apply 0005_storage_drivers.sql
    const sql0005 = fs.readFileSync(path.join(migrationsDir, '0005_storage_drivers.sql'), 'utf8');
    await d1.exec(sql0005);

    const checkRows = await d1
      .prepare('SELECT id, driver, storage_id FROM files')
      .all<{ id: string; driver: string; storage_id: string | null }>();
    expect((checkRows.results ?? []).length).toBeGreaterThanOrEqual(seededFiles + 2);
    for (const r of checkRows.results ?? []) {
      if (r.driver === 'r2') expect(r.storage_id).toBe('default-r2');
      if (r.driver === 'telegram') expect(r.storage_id).toBe('default-telegram');
    }

    const instances = await d1.prepare('SELECT id, type FROM storage_instances').all<{ id: string; type: string }>();
    expect((instances.results ?? []).map((i) => i.id).sort()).toEqual(['default-r2', 'default-telegram']);
    db.close();
  });

  it('enforces /d/chunk CORS, revoked-share 404, strict index/range binding, storage validation, and folders storageId', async () => {
    const content = Buffer.from('chunk-security-e2e-payload-' + 'x'.repeat(2048));
    const hash = sha256(content);

    // Upload file via local/r2
    const init = await apiJson<{ sessionId: string; directUploadUrl?: string }>('/api/uploads/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'sec-chunk-test.bin', size: content.length, mime: 'application/octet-stream', sha256: hash,  }),
    });
    expect([200, 201]).toContain(init.status);
    const sid = init.body.data.sessionId;
    const put = await runtime.fetch(
      new Request(init.body.data.directUploadUrl ? new URL(init.body.data.directUploadUrl, 'http://localhost').toString() : `http://localhost/api/uploads/${sid}/chunks/0`, {
        method: 'PUT',
        headers: { Cookie: cookie, 'Content-Type': 'application/octet-stream' },
        body: content,
      })
    );
    expect(put.status).toBe(200);
    const comp = await apiJson<{ id?: string; file?: { id: string } }>(`/api/uploads/${sid}/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sha256: hash }),
    });
    expect([200, 201]).toContain(comp.status);
    const fileId = (comp.body.data.file?.id ?? comp.body.data.id)!;

    // 1. GET /api/folders must return non-null storageId
    const folderList = await apiJson<{ files: Array<{ id: string; storageId: string | null }> }>('/api/folders');
    expect(folderList.status).toBe(200);
    const listed = folderList.body.data.files.find((x) => x.id === fileId);
    expect(listed?.storageId).toBe('default-r2');

    // 2. Create share & request download-plan
    const sh = await apiJson<{ token?: string; share?: { token: string } }>('/api/shares', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileId, expiresInHours: 1 }),
    });
    expect([200, 201]).toContain(sh.status);
    const st = sh.body.data.token || sh.body.data.share!.token;

    const spRes = await runtime.fetch(
      new Request(`http://localhost/api/s/${st}/download-plan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
    );
    expect(spRes.status).toBe(200);
    const spJson = (await spRes.json()) as { data: { segments: Array<{ url: string; fallbackUrl?: string }> } };
    const seg0 = spJson.data.segments[0]!;
    const proxyUrl = seg0.fallbackUrl || seg0.url;

    // 3. CORS preflight + GET with cross-origin Origin header
    const optRes = await runtime.fetch(
      new Request(proxyUrl, { method: 'OPTIONS', headers: { Origin: 'http://localhost:5173' } })
    );
    expect(optRes.status).toBe(204);
    expect(optRes.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
    expect(optRes.headers.get('access-control-expose-headers')).toContain('Content-Range');

    const okChunk = await runtime.fetch(
      new Request(proxyUrl, { headers: { Origin: 'http://localhost:5173' } })
    );
    expect(okChunk.status).toBe(200);
    expect(okChunk.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
    expect((await okChunk.arrayBuffer()).byteLength).toBe(content.length);

    // 4. Tampering with ?start/&end or /:index must return 403
    const baseNoQuery = proxyUrl.split('?')[0]!;
    const badRange = await runtime.fetch(new Request(baseNoQuery + '?start=0&end=15'));
    expect(badRange.status).toBe(403);
    const badIndex = await runtime.fetch(new Request(baseNoQuery.replace(/\/\d+$/, '/99') + '?start=0&end=15'));
    expect(badIndex.status).toBe(403);

    // 5. Revoking share must immediately return 404/410 on /d/chunk
    const rev = await apiJson(`/api/shares/${st}`, { method: 'DELETE' });
    expect(rev.status).toBe(200);
    const afterRevoke = await runtime.fetch(new Request(proxyUrl));
    expect([404, 410]).toContain(afterRevoke.status);

    // 6. Server-side required field validation on POST /api/admin/storages
    const badCreateRes = await runtime.fetch(
      new Request('http://localhost/api/admin/storages', {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'github', name: 'Empty GH', config: {} }),
      })
    );
    expect(badCreateRes.status).toBe(400);
    const badJson = (await badCreateRes.json()) as { error: { code: string; fields?: Record<string, string> } };
    expect(badJson.error.code).toBe('VALIDATION_ERROR');
    expect(badJson.error.fields?.repo).toBeTruthy();
  });
});
