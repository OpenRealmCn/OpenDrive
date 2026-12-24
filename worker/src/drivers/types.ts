import type { DriverId, StorageHealthStatus, UploadMode } from '@shared/types';
import type { Env } from '../env';
import type { ByteRange } from '../utils/range';
import type { DriverErrorKind } from './errors';

export type { DriverId, ByteRange };

export interface DriverCapabilities {
  directUpload: boolean;
  directDownload: boolean;
  defaultChunkSize: number;
  maxChunkSize: number;
  maxSingleRequestChunks: number;
}

export interface DriverCapabilitiesV2 extends DriverCapabilities {
  uploadMode: UploadMode;
  browserDirectChunkRead: boolean;
  rangeRead: 'native' | 'slice-by-worker' | 'none';
  maxObjectSize: number | null;
  maxChunksPerResponse: number;
  chunked: boolean;
  requiresClientSha256: boolean;
  supportsEmptyObject: boolean;
  recommendedConcurrency: number;
  chinaFriendly: boolean;
}

export interface StorageInstanceRow {
  id: string;
  type: DriverId;
  name: string;
  enabled: number;
  read_only: number;
  priority: number;
  config_json: string;
  secret_refs_json: string;
  capacity_bytes: number | null;
  hard_limit_bytes: number | null;
  max_file_bytes: number | null;
  used_bytes_cached: number;
  object_count_cached: number;
  health_status: StorageHealthStatus;
  health_message: string | null;
  health_checked_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface ChunkRecord {
  chunkIndex: number;
  size: number;
  sha256?: string | null;
  remoteId: string;
  remoteMeta?: string;
}

export interface DriverContext {
  env: Env;
  instance: StorageInstanceRow;
  config: Record<string, unknown>;
  secrets: Record<string, string>;
  fetch: typeof fetch;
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
    remoteUploadId?: string;
    chunkIndex: number;
    body: ReadableStream<Uint8Array> | ArrayBuffer;
    size: number;
    sha256?: string;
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

export interface StorageDriverV2 extends StorageDriver {
  readonly type: DriverId;
  readonly instanceId: string;
  readonly capabilities: DriverCapabilitiesV2;

  /** Finalize chunks before completeUpload (e.g. HF/ModelScope single batched commit). */
  finalizeChunks?(input: {
    fileId: string;
    storageKey: string;
    chunks: ChunkRecord[];
  }): Promise<ChunkRecord[]>;

  healthCheck(): Promise<{
    ok: boolean;
    latencyMs: number;
    message?: string;
    details?: Record<string, unknown>;
  }>;

  reportQuota?(): Promise<{
    usedBytes: number | null;
    totalBytes: number | null;
    source: 'remote' | 'estimated';
  }>;

  /**
   * Issue short-lived, credential-free URLs for browser-direct concurrent chunk reads.
   * MUST return null if direct reading would expose any credential or lack CORS.
   */
  signChunkReadUrls?(input: {
    file: { id: string; name: string; size: number; mime: string; storageKey: string };
    chunks: ChunkRecord[];
    expiresInSec: number;
  }): Promise<Array<{ chunkIndex: number; url: string; expiresAt: number }> | null>;

  classifyError?(err: unknown): {
    kind: DriverErrorKind;
    retryAfterSec?: number;
  };
}
