import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

function computeEtagFromStat(size: number, mtimeMs: number): string {
  return crypto
    .createHash('md5')
    .update(`${size}:${Math.floor(mtimeMs)}`)
    .digest('hex');
}

export class LocalR2Bucket {
  private readonly rootDir: string;

  constructor(storageDir: string) {
    this.rootDir = path.resolve(storageDir);
    fs.mkdirSync(this.rootDir, { recursive: true });
  }

  private resolveSafePath(key: string): string {
    if (!key || key.includes('\0')) {
      throw new Error('Invalid storage key');
    }
    const normalized = path.posix.normalize(key.replace(/\\/g, '/')).replace(/^\/+/, '');
    if (!normalized || normalized === '.' || normalized.startsWith('..') || normalized.includes('/../')) {
      throw new Error(`Invalid storage key: ${key}`);
    }
    const target = path.resolve(this.rootDir, normalized);
    if (target !== this.rootDir && !target.startsWith(this.rootDir + path.sep)) {
      throw new Error(`Storage key escapes root directory: ${key}`);
    }
    return target;
  }

  private makeR2Object(key: string, size: number, mtimeMs: number, etag?: string): R2Object {
    const tag = etag ?? computeEtagFromStat(size, mtimeMs);
    return {
      key,
      version: '1',
      size,
      etag: tag,
      httpEtag: `"${tag}"`,
      checksums: { toJSON: () => ({}) },
      uploaded: new Date(mtimeMs),
      httpMetadata: {},
      customMetadata: {},
      storageClass: 'Standard',
      writeHttpMetadata: () => {},
    } as unknown as R2Object;
  }

  async head(key: string): Promise<R2Object | null> {
    const filePath = this.resolveSafePath(key);
    try {
      const st = await fsp.stat(filePath);
      if (!st.isFile()) return null;
      return this.makeR2Object(key, st.size, st.mtimeMs);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  async put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null
  ): Promise<R2Object> {
    const filePath = this.resolveSafePath(key);
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp.${crypto.randomUUID()}`;
    const hash = crypto.createHash('md5');

    try {
      if (value === null) {
        await fsp.writeFile(tmpPath, Buffer.alloc(0));
      } else if (typeof value === 'string') {
        const buf = Buffer.from(value, 'utf8');
        hash.update(buf);
        await fsp.writeFile(tmpPath, buf);
      } else if (value instanceof ArrayBuffer) {
        const buf = Buffer.from(value);
        hash.update(buf);
        await fsp.writeFile(tmpPath, buf);
      } else if (ArrayBuffer.isView(value)) {
        const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        hash.update(buf);
        await fsp.writeFile(tmpPath, buf);
      } else if (typeof Blob !== 'undefined' && value instanceof Blob) {
        const buf = Buffer.from(await value.arrayBuffer());
        hash.update(buf);
        await fsp.writeFile(tmpPath, buf);
      } else if (typeof (value as ReadableStream<Uint8Array>).getReader === 'function') {
        const ws = fs.createWriteStream(tmpPath);
        const reader = (value as ReadableStream<Uint8Array>).getReader();
        const nodeReadable = new Readable({
          async read() {
            try {
              const { done, value: chunk } = await reader.read();
              if (done) {
                this.push(null);
              } else {
                const buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
                hash.update(buf);
                this.push(buf);
              }
            } catch (err) {
              this.destroy(err instanceof Error ? err : new Error(String(err)));
            }
          },
        });
        await pipeline(nodeReadable, ws);
      } else {
        throw new Error('Unsupported value type for LocalR2Bucket.put');
      }

      await fsp.rename(tmpPath, filePath);
      const st = await fsp.stat(filePath);
      return this.makeR2Object(key, st.size, st.mtimeMs, hash.digest('hex'));
    } catch (err) {
      await fsp.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  async get(key: string, options?: R2GetOptions): Promise<R2ObjectBody | null> {
    const filePath = this.resolveSafePath(key);
    let st: fs.Stats;
    try {
      st = await fsp.stat(filePath);
      if (!st.isFile()) return null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }

    let start = 0;
    let end = st.size > 0 ? st.size - 1 : -1;

    const range = options?.range;
    if (range && !(range instanceof Headers)) {
      if ('suffix' in range && typeof range.suffix === 'number') {
        start = Math.max(0, st.size - range.suffix);
        end = st.size - 1;
      } else {
        const offset = 'offset' in range && typeof range.offset === 'number' ? range.offset : 0;
        const length = 'length' in range && typeof range.length === 'number' ? range.length : undefined;
        start = Math.max(0, offset);
        end = length !== undefined ? Math.min(st.size - 1, start + length - 1) : st.size - 1;
      }
    }

    const createWebStream = (): ReadableStream<Uint8Array> => {
      if (st.size === 0 || start > end) {
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        });
      }
      const nodeStream = fs.createReadStream(filePath, { start, end });
      return Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>;
    };

    const body = createWebStream();
    const base = this.makeR2Object(key, st.size, st.mtimeMs);

    const readAllBytes = async (): Promise<Uint8Array> => {
      const reader = body.getReader();
      const parts: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            parts.push(value);
            total += value.byteLength;
          }
        }
      } finally {
        reader.releaseLock();
      }
      const out = new Uint8Array(total);
      let pos = 0;
      for (const p of parts) {
        out.set(p, pos);
        pos += p.byteLength;
      }
      return out;
    };

    return {
      ...base,
      body,
      bodyUsed: false,
      async arrayBuffer() {
        const bytes = await readAllBytes();
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      },
      async bytes() {
        return readAllBytes();
      },
      async text() {
        const bytes = await readAllBytes();
        return new TextDecoder().decode(bytes);
      },
      async json<T>() {
        const bytes = await readAllBytes();
        return JSON.parse(new TextDecoder().decode(bytes)) as T;
      },
      async blob() {
        const bytes = await readAllBytes();
        return new Blob([bytes]);
      },
    } as unknown as R2ObjectBody;
  }

  async delete(keys: string | string[]): Promise<void> {
    const list = Array.isArray(keys) ? keys : [keys];
    await Promise.all(
      list.map(async (key) => {
        const filePath = this.resolveSafePath(key);
        await fsp.unlink(filePath).catch((err) => {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        });
      })
    );
  }

  async list(options?: R2ListOptions): Promise<R2Objects> {
    const prefix = options?.prefix ?? '';
    const limit = options?.limit ?? 1000;
    const objects: R2Object[] = [];

    const walk = async (dir: string): Promise<void> => {
      if (objects.length >= limit) return;
      const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (objects.length >= limit) break;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile() && !entry.name.includes('.tmp.')) {
          const rel = path.relative(this.rootDir, full).replace(/\\/g, '/');
          if (!prefix || rel.startsWith(prefix)) {
            const st = await fsp.stat(full);
            objects.push(this.makeR2Object(rel, st.size, st.mtimeMs));
          }
        }
      }
    };

    await walk(this.rootDir);
    return {
      objects,
      truncated: false,
      delimitedPrefixes: [],
    };
  }


  private multipartPartKey(uploadId: string, partNumber: number): string {
    return `.multipart/${uploadId}/part-${String(partNumber).padStart(6, '0')}`;
  }

  private multipartDir(uploadId: string): string {
    return this.resolveSafePath(`.multipart/${uploadId}`);
  }

  async createMultipartUpload(
    key: string,
    _options?: R2MultipartOptions
  ): Promise<R2MultipartUpload> {
    this.resolveSafePath(key);
    const uploadId = crypto.randomUUID();
    await fsp.mkdir(this.multipartDir(uploadId), { recursive: true });
    return this.resumeMultipartUpload(key, uploadId);
  }

  resumeMultipartUpload(key: string, uploadId: string): R2MultipartUpload {
    this.resolveSafePath(key);
    const self = this;
    return {
      key,
      uploadId,
      async uploadPart(
        partNumber: number,
        value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob
      ): Promise<R2UploadedPart> {
        const partKey = self.multipartPartKey(uploadId, partNumber);
        const obj = await self.put(partKey, value);
        return {
          partNumber,
          etag: obj.etag,
        };
      },
      async abort(): Promise<void> {
        const dir = self.multipartDir(uploadId);
        await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
      },
      async complete(uploadedParts: R2UploadedPart[]): Promise<R2Object> {
        const sorted = uploadedParts.slice().sort((a, b) => a.partNumber - b.partNumber);
        const filePath = self.resolveSafePath(key);
        await fsp.mkdir(path.dirname(filePath), { recursive: true });
        const tmpPath = `${filePath}.tmp.${crypto.randomUUID()}`;
        const hash = crypto.createHash('md5');
        const ws = fs.createWriteStream(tmpPath);

        try {
          for (const part of sorted) {
            const partPath = self.resolveSafePath(self.multipartPartKey(uploadId, part.partNumber));
            const rs = fs.createReadStream(partPath);
            for await (const chunk of rs) {
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              hash.update(buf);
              if (!ws.write(buf)) {
                await new Promise<void>((resolve) => ws.once('drain', resolve));
              }
            }
          }
          await new Promise<void>((resolve, reject) => {
            ws.end((err?: Error | null) => (err ? reject(err) : resolve()));
          });
          await fsp.rename(tmpPath, filePath);
          const st = await fsp.stat(filePath);
          await fsp.rm(self.multipartDir(uploadId), { recursive: true, force: true }).catch(() => {});
          return self.makeR2Object(key, st.size, st.mtimeMs, hash.digest('hex'));
        } catch (err) {
          ws.destroy();
          await fsp.unlink(tmpPath).catch(() => {});
          throw err;
        }
      },
    } as unknown as R2MultipartUpload;
  }

  asR2Bucket(): R2Bucket {
    return this as unknown as R2Bucket;
  }
}
