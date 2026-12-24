import type { DriverId } from '@shared/types';
import type { ByteRange } from '../utils/range';

export type { DriverId, ByteRange };

export interface DriverCapabilities {
  directUpload: boolean;
  directDownload: boolean;
  defaultChunkSize: number;
  maxChunkSize: number;
  maxSingleRequestChunks: number;
}

export interface StorageDriver {
  readonly id: DriverId;
  readonly capabilities: DriverCapabilities;

  initUpload(input: {
    fileId: string;
    fileName: string;
    totalSize: number;
    mime: string;
    chunkSize: number;
  }): Promise<{
    storageKey: string;
    remoteUploadId?: string;
    directUploadUrl?: string;
  }>;

  signUploadParts?(input: {
    storageKey: string;
    remoteUploadId: string;
    partNumbers: number[];
    expiresInSec: number;
  }): Promise<Array<{ partNumber: number; url: string }>>;

  uploadChunk?(input: {
    fileId: string;
    storageKey: string;
    chunkIndex: number;
    body: ReadableStream<Uint8Array> | ArrayBuffer;
    size: number;
  }): Promise<{ remoteId: string; remoteMeta?: Record<string, unknown> }>;

  completeUpload(input: {
    fileId: string;
    storageKey: string;
    remoteUploadId?: string;
    parts: Array<{ partNumber: number; etag?: string }>;
    expectedSize: number;
  }): Promise<{ verifiedSize: number }>;

  abortUpload(input: {
    storageKey: string;
    remoteUploadId?: string;
    chunks?: Array<{ remoteId: string; remoteMeta?: string }>;
  }): Promise<void>;

  getPresignedDownloadUrl?(input: {
    storageKey: string;
    fileName: string;
    mime: string;
    expiresInSec: number;
    inline?: boolean;
  }): Promise<string>;

  openDownloadStream(input: {
    file: { id: string; size: number; mime: string; storageKey: string };
    chunks: Array<{ chunkIndex: number; size: number; remoteId: string; remoteMeta?: string }>;
    range: ByteRange;
    maxChunks?: number;
  }): Promise<{
    stream: ReadableStream<Uint8Array>;
    actualRange: ByteRange;
    etag?: string;
  }>;

  deleteObject(input: {
    storageKey: string;
    chunks: Array<{ remoteId: string; remoteMeta?: string }>;
  }): Promise<void>;
}
