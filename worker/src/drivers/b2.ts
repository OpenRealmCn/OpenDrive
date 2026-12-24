import { presignS3Url } from '../crypto/s3v4';
import type { ByteRange, DriverCapabilities, StorageDriver } from './types';

export interface B2Config {
  endpoint: string; // e.g. https://s3.us-west-004.backblazeb2.com
  region: string;   // e.g. us-west-004
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

/**
 * Backblaze B2 S3-compatible driver skeleton (reserved for v1.1+).
 * Reuses the pure Web Crypto S3v4 presigner without @aws-sdk.
 */
export class B2Driver implements StorageDriver {
  readonly id = 'b2' as const;
  readonly capabilities: DriverCapabilities = {
    directUpload: true,
    directDownload: true,
    defaultChunkSize: 10 * 1024 * 1024,
    maxChunkSize: 100 * 1024 * 1024,
    maxSingleRequestChunks: 1,
  };

  constructor(private readonly config: B2Config) {}

  async initUpload(input: {
    fileId: string;
    fileName: string;
    totalSize: number;
    mime: string;
    chunkSize: number;
  }): Promise<{ storageKey: string; directUploadUrl?: string }> {
    const storageKey = `files/${input.fileId}`;
    const directUploadUrl = await presignS3Url({
      endpoint: this.config.endpoint,
      region: this.config.region,
      accessKeyId: this.config.accessKeyId,
      secretAccessKey: this.config.secretAccessKey,
      method: 'PUT',
      bucket: this.config.bucket,
      key: storageKey,
      expiresInSec: 900,
    });
    return { storageKey, directUploadUrl };
  }

  async completeUpload(input: {
    fileId: string;
    storageKey: string;
    remoteUploadId?: string;
    parts: Array<{ partNumber: number; etag?: string }>;
    expectedSize: number;
  }): Promise<{ verifiedSize: number }> {
    return { verifiedSize: input.expectedSize };
  }

  async abortUpload(): Promise<void> {
    // Reserved for v1.1 multipart abort via S3 REST API
  }

  async getPresignedDownloadUrl(input: {
    storageKey: string;
    fileName: string;
    mime: string;
    expiresInSec: number;
  }): Promise<string> {
    return presignS3Url({
      endpoint: this.config.endpoint,
      region: this.config.region,
      accessKeyId: this.config.accessKeyId,
      secretAccessKey: this.config.secretAccessKey,
      method: 'GET',
      bucket: this.config.bucket,
      key: input.storageKey,
      expiresInSec: input.expiresInSec,
    });
  }

  async openDownloadStream(_input: {
    file: { id: string; size: number; mime: string; storageKey: string };
    chunks: Array<{ chunkIndex: number; size: number; remoteId: string; remoteMeta?: string }>;
    range: ByteRange;
  }): Promise<{ stream: ReadableStream<Uint8Array>; actualRange: ByteRange }> {
    throw new Error('B2Driver proxy streaming is reserved for v1.1');
  }

  async deleteObject(): Promise<void> {
    throw new Error('B2Driver deleteObject is reserved for v1.1');
  }
}
