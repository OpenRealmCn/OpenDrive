import {
  R2_DEFAULT_CHUNK_SIZE,
  R2_MAX_SIGN_PARTS,
  R2_SINGLE_UPLOAD_MAX,
  UPLOAD_PRESIGN_TTL_SEC,
} from '@shared/types';
import { presignS3Url } from '../crypto/s3v4';
import { isTruthyEnv, type Env } from '../env';
import { buildContentDisposition } from '../utils/range';
import type { ByteRange, DriverCapabilities, StorageDriver } from './types';

export class R2Driver implements StorageDriver {
  readonly id = 'r2' as const;
  readonly capabilities: DriverCapabilities = {
    directUpload: true,
    directDownload: true,
    defaultChunkSize: R2_DEFAULT_CHUNK_SIZE,
    maxChunkSize: 100 * 1024 * 1024,
    maxSingleRequestChunks: 1,
  };

  constructor(private readonly env: Env) {}

  private get isLocalStorage(): boolean {
    return isTruthyEnv(this.env.LOCAL_STORAGE);
  }

  private requireS3Credentials(): {
    endpoint: string;
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
  } {
    const accountId = this.env.R2_ACCOUNT_ID?.trim();
    const accessKeyId = this.env.R2_ACCESS_KEY_ID?.trim();
    const secretAccessKey = this.env.R2_SECRET_ACCESS_KEY?.trim();
    const bucket = (this.env.R2_BUCKET_NAME || 'opendrive').trim();
    if (!accountId || !accessKeyId || !secretAccessKey) {
      throw new Error('R2 S3 credentials (R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY) are not configured');
    }
    return {
      endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
      bucket,
      accessKeyId,
      secretAccessKey,
    };
  }

  async initUpload(input: {
    fileId: string;
    fileName: string;
    totalSize: number;
    mime: string;
    chunkSize: number;
  }): Promise<{
    storageKey: string;
    remoteUploadId?: string;
    directUploadUrl?: string;
  }> {
    const storageKey = `files/${input.fileId}`;
    if (this.isLocalStorage) {
      return { storageKey };
    }
    const creds = this.requireS3Credentials();

    if (input.totalSize <= R2_SINGLE_UPLOAD_MAX) {
      const directUploadUrl = await presignS3Url({
        endpoint: creds.endpoint,
        region: 'auto',
        accessKeyId: creds.accessKeyId,
        secretAccessKey: creds.secretAccessKey,
        method: 'PUT',
        bucket: creds.bucket,
        key: storageKey,
        expiresInSec: UPLOAD_PRESIGN_TTL_SEC,
        signedHeaders: {
          'content-length': String(input.totalSize),
        },
      });
      return { storageKey, directUploadUrl };
    }

    const multipart = await this.env.R2_BUCKET.createMultipartUpload(storageKey, {
      httpMetadata: {
        contentType: input.mime || 'application/octet-stream',
      },
    });
    return {
      storageKey,
      remoteUploadId: multipart.uploadId,
    };
  }

  async signUploadParts(input: {
    storageKey: string;
    remoteUploadId: string;
    partNumbers: number[];
    expiresInSec: number;
  }): Promise<Array<{ partNumber: number; url: string }>> {
    if (input.partNumbers.length > R2_MAX_SIGN_PARTS) {
      throw new Error(`Cannot sign more than ${R2_MAX_SIGN_PARTS} parts at once`);
    }
    const creds = this.requireS3Credentials();
    const results = await Promise.all(
      input.partNumbers.map(async (partNumber) => {
        const url = await presignS3Url({
          endpoint: creds.endpoint,
          region: 'auto',
          accessKeyId: creds.accessKeyId,
          secretAccessKey: creds.secretAccessKey,
          method: 'PUT',
          bucket: creds.bucket,
          key: input.storageKey,
          expiresInSec: input.expiresInSec,
          query: {
            partNumber: String(partNumber),
            uploadId: input.remoteUploadId,
          },
        });
        return { partNumber, url };
      })
    );
    return results;
  }

  async uploadChunk(input: {
    fileId: string;
    storageKey: string;
    chunkIndex: number;
    body: ReadableStream<Uint8Array> | ArrayBuffer;
    size: number;
  }): Promise<{ remoteId: string; remoteMeta?: Record<string, unknown> }> {
    const partKey = `${input.storageKey}.part.${input.chunkIndex}`;
    await this.env.R2_BUCKET.put(partKey, input.body);
    return { remoteId: partKey, remoteMeta: { chunkIndex: input.chunkIndex, size: input.size } };
  }

  async completeUpload(input: {
    fileId: string;
    storageKey: string;
    remoteUploadId?: string;
    parts: Array<{ partNumber: number; etag?: string }>;
    expectedSize: number;
  }): Promise<{ verifiedSize: number }> {
    if (this.isLocalStorage) {
      const sorted = input.parts.slice().sort((a, b) => a.partNumber - b.partNumber);
      const partKeys = sorted.map((p) => `${input.storageKey}.part.${p.partNumber}`);
      if (partKeys.length === 0) {
        if (input.expectedSize === 0) {
          // 0-byte file: store an empty object
          await this.env.R2_BUCKET.put(input.storageKey, new Uint8Array(0));
          return { verifiedSize: 0 };
        }
        throw new Error('No uploaded chunks found for local storage');
      }
      const bucket = this.env.R2_BUCKET;
      const combinedStream = new ReadableStream<Uint8Array>({
        async start(controller) {
          try {
            for (const key of partKeys) {
              const obj = await bucket.get(key);
              if (!obj || !obj.body) {
                throw new Error(`Missing uploaded chunk: ${key}`);
              }
              const reader = obj.body.getReader();
              try {
                while (true) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  if (value && value.byteLength > 0) {
                    controller.enqueue(value);
                  }
                }
              } finally {
                reader.releaseLock();
              }
            }
            controller.close();
          } catch (err) {
            controller.error(err);
          }
        },
      });
      await bucket.put(input.storageKey, combinedStream);
      await Promise.all(partKeys.map((k) => bucket.delete(k).catch(() => {})));
    } else if (input.remoteUploadId) {
      const sortedParts: R2UploadedPart[] = input.parts
        .slice()
        .sort((a, b) => a.partNumber - b.partNumber)
        .map((p) => {
          if (!p.etag) {
            throw new Error(`Missing etag for part ${p.partNumber}`);
          }
          return {
            partNumber: p.partNumber,
            etag: p.etag.replace(/^"|"$/g, ''),
          };
        });
      const multipart = this.env.R2_BUCKET.resumeMultipartUpload(
        input.storageKey,
        input.remoteUploadId
      );
      await multipart.complete(sortedParts);
    }

    const head = await this.env.R2_BUCKET.head(input.storageKey);
    if (!head) {
      throw new Error('Uploaded object not found in R2');
    }
    if (head.size !== input.expectedSize) {
      // Remove mismatched object to avoid billing/corruption
      await this.env.R2_BUCKET.delete(input.storageKey).catch(() => {});
      throw new Error(
        `R2 object size mismatch: expected ${input.expectedSize}, got ${head.size}`
      );
    }
    return { verifiedSize: head.size };
  }

  async abortUpload(input: {
    storageKey: string;
    remoteUploadId?: string;
    chunks?: Array<{ remoteId: string; remoteMeta?: string }>;
  }): Promise<void> {
    if (this.isLocalStorage && input.chunks && input.chunks.length > 0) {
      await Promise.all(
        input.chunks.map((ch) => this.env.R2_BUCKET.delete(ch.remoteId).catch(() => {}))
      );
    }
    if (input.remoteUploadId) {
      try {
        const multipart = this.env.R2_BUCKET.resumeMultipartUpload(
          input.storageKey,
          input.remoteUploadId
        );
        await multipart.abort();
      } catch {
        // Ignore if already aborted or expired
      }
    }
    try {
      await this.env.R2_BUCKET.delete(input.storageKey);
    } catch {
      // Ignore if not present
    }
  }

  async getPresignedDownloadUrl(input: {
    storageKey: string;
    fileName: string;
    mime: string;
    expiresInSec: number;
    inline?: boolean;
  }): Promise<string> {
    const creds = this.requireS3Credentials();
    const disposition = buildContentDisposition(
      input.fileName,
      input.inline ? 'inline' : 'attach',
      input.mime
    );
    return presignS3Url({
      endpoint: creds.endpoint,
      region: 'auto',
      accessKeyId: creds.accessKeyId,
      secretAccessKey: creds.secretAccessKey,
      method: 'GET',
      bucket: creds.bucket,
      key: input.storageKey,
      expiresInSec: input.expiresInSec,
      query: {
        'response-content-disposition': disposition,
        'response-content-type': input.mime || 'application/octet-stream',
      },
    });
  }

  async openDownloadStream(input: {
    file: { id: string; size: number; mime: string; storageKey: string };
    chunks: Array<{ chunkIndex: number; size: number; remoteId: string; remoteMeta?: string }>;
    range: ByteRange;
  }): Promise<{
    stream: ReadableStream<Uint8Array>;
    actualRange: ByteRange;
    etag?: string;
  }> {
    const length = input.range.end - input.range.start + 1;
    const obj = await this.env.R2_BUCKET.get(input.file.storageKey, {
      range: { offset: input.range.start, length },
    });
    if (!obj || !obj.body) {
      throw new Error('Object not found in R2');
    }
    return {
      stream: obj.body,
      actualRange: input.range,
      etag: obj.httpEtag,
    };
  }

  async deleteObject(input: {
    storageKey: string;
    chunks: Array<{ remoteId: string; remoteMeta?: string }>;
  }): Promise<void> {
    await this.env.R2_BUCKET.delete(input.storageKey);
  }
}
