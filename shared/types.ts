export type DriverId =
  | 'r2'
  | 'local'
  | 'telegram'
  | 's3'
  | 'github'
  | 'huggingface'
  | 'modelscope'
  | 'feishu_drive'
  | 'b2';
export type UploadDriverChoice = 'auto' | DriverId | (string & {});
export type UploadMode = 'direct-single' | 'direct-multipart' | 'proxy-chunk';
export type R2DownloadMode = 'presigned' | 'proxy';
export type FileStatus = 'uploading' | 'ready' | 'deleted';

export type ThemeMode = 'system' | 'light' | 'dark';
export type ThemePresetId =
  | 'cloudBlue'
  | 'indigo'
  | 'teal'
  | 'emerald'
  | 'violet'
  | 'amber'
  | 'rose';
export type FileViewMode = 'list' | 'grid';

export interface SiteConfig {
  siteTitle: string;
  siteAnnouncement: string;
  defaultThemeMode: ThemeMode;
  defaultThemePreset: ThemePresetId;
  defaultViewMode: FileViewMode;
  defaultUploadDriver: UploadDriverChoice;
  defaultShareExpiryDays: number | null;
  /** 并发分片下载加速（Service Worker），默认关闭；关闭时一律使用浏览器原生下载 */
  concurrentDownloadAcceleration: boolean;
}

export interface UploadConfig {
  telegramConcurrency: number;
  proxyConcurrency: number;
  maxRetries: number;
  retryBaseDelayMs: number;
  autoDowngradeOn429: boolean;
  stepUpSuccessThreshold: number;
  stallTimeoutSec: number;
  instantUploadEnabled: boolean;
  /** Max number of files uploaded simultaneously (file-level queue). */
  fileConcurrency: number;
}

export const DEFAULT_UPLOAD_CONFIG: UploadConfig = {
  telegramConcurrency: 3,
  proxyConcurrency: 4,
  maxRetries: 5,
  retryBaseDelayMs: 1500,
  autoDowngradeOn429: true,
  stepUpSuccessThreshold: 8,
  stallTimeoutSec: 60,
  instantUploadEnabled: true,
  fileConcurrency: 2,
};

export interface DedupStats {
  enabled: boolean;
  logicalBytes: number;
  physicalBytes: number;
  savedBytes: number;
  dedupFileCount: number;
}

export interface TelegramStorageStats {
  enabled: boolean;
  configured: boolean;
  botCount: number;
  fileCount: number;
  usedBytes: number;
  channelIdMasked: string | null;
}

export interface R2RoutingLimits {
  softLimitBytes: number;
  hardLimitBytes: number;
  maxSoftLimitBytes: number;
  maxHardLimitBytes: number;
}

export const R2_SINGLE_UPLOAD_MAX = 10 * 1024 * 1024; // 10 MiB
export const R2_DEFAULT_CHUNK_SIZE = 10 * 1024 * 1024; // 10 MiB
export const R2_MIN_PART_SIZE = 5 * 1024 * 1024; // 5 MiB (R2/S3 multipart rule)
export const R2_MAX_SIGN_PARTS = 20;

export const TG_CHUNK_SIZE = 19 * 1024 * 1024; // 19,922,944 bytes (under Bot API 20 MB getFile limit)
export const TG_MAX_CHUNKS_PER_REQ = 20; // Worst-case 40 subrequests < 50 Workers limit
export const TG_SINGLE_REQ_MAX_BYTES = TG_CHUNK_SIZE * TG_MAX_CHUNKS_PER_REQ; // ~380 MiB

/** Smallest configurable proxy-chunk size. */
export const UPLOAD_CHUNK_SIZE_MIN_BYTES = 1 * 1024 * 1024; // 1 MiB
/** Cloudflare Workers request body is 100 MB; keep a 90 MiB safety cap. */
export const PROXY_UPLOAD_CHUNK_HARD_CAP_BYTES = 90 * 1024 * 1024;
/**
 * Soft budget for chunk bodies held in one Worker isolate.
 * Workers memory limit is 128 MB; leave headroom for the runtime and copies.
 */
export const WORKER_CHUNK_INFLIGHT_BUDGET_BYTES = 64 * 1024 * 1024;

/** Cap concurrent proxy chunks so in-flight bodies stay near the isolate budget. */
export function recommendedProxyUploadConcurrency(chunkSize: number, configuredMax: number): number {
  const cap = Math.max(1, Math.floor(configuredMax) || 1);
  if (!Number.isFinite(chunkSize) || chunkSize <= 0) return cap;
  const byBudget = Math.max(1, Math.floor(WORKER_CHUNK_INFLIGHT_BUDGET_BYTES / chunkSize));
  return Math.max(1, Math.min(cap, byBudget));
}

/**
 * Choose a proxy-chunk size automatically.
 * Stays within the driver hard maximum and keeps concurrency * chunk size
 * inside the isolate memory budget.
 */
export function automaticUploadChunkSize(
  driver: DriverId,
  capabilities: { defaultChunkSize?: number; maxChunkSize?: number } | undefined,
  concurrency: number
): number {
  const limit = getDriverUploadChunkLimit(driver);
  const preferred =
    (capabilities?.defaultChunkSize && capabilities.defaultChunkSize > 0
      ? capabilities.defaultChunkSize
      : limit?.defaultChunkSize) || TG_CHUNK_SIZE;
  const capabilityMax =
    (capabilities?.maxChunkSize && capabilities.maxChunkSize > 0
      ? capabilities.maxChunkSize
      : limit?.maxChunkSize) || preferred;
  const tableMax = limit?.maxChunkSize ?? capabilityMax;
  const hardMax = Math.max(1, Math.min(capabilityMax, tableMax, PROXY_UPLOAD_CHUNK_HARD_CAP_BYTES));
  const minSize = Math.min(limit?.minChunkSize ?? UPLOAD_CHUNK_SIZE_MIN_BYTES, hardMax);
  const safeConcurrency = Math.max(1, Math.floor(concurrency) || 1);
  const byBudget = Math.max(minSize, Math.floor(WORKER_CHUNK_INFLIGHT_BUDGET_BYTES / safeConcurrency));
  return Math.max(minSize, Math.min(hardMax, preferred, byBudget));
}

export interface DriverUploadChunkLimit {
  driver: DriverId;
  label: string;
  defaultChunkSize: number;
  maxChunkSize: number;
  minChunkSize: number;
}

/**
 * Canonical per-driver upload chunk defaults and hard maxima.
 * Driver capability objects must stay in sync with these values.
 */
export const DRIVER_UPLOAD_CHUNK_LIMITS: readonly DriverUploadChunkLimit[] = [
  {
    driver: 'telegram',
    label: 'Telegram',
    defaultChunkSize: TG_CHUNK_SIZE,
    maxChunkSize: TG_CHUNK_SIZE,
    minChunkSize: UPLOAD_CHUNK_SIZE_MIN_BYTES,
  },
  {
    driver: 'github',
    label: 'GitHub',
    defaultChunkSize: 32 * 1024 * 1024,
    maxChunkSize: 90 * 1024 * 1024,
    minChunkSize: UPLOAD_CHUNK_SIZE_MIN_BYTES,
  },
  {
    driver: 'huggingface',
    label: 'Hugging Face',
    defaultChunkSize: 32 * 1024 * 1024,
    maxChunkSize: 90 * 1024 * 1024,
    minChunkSize: UPLOAD_CHUNK_SIZE_MIN_BYTES,
  },
  {
    driver: 'modelscope',
    label: 'ModelScope',
    defaultChunkSize: 16 * 1024 * 1024,
    maxChunkSize: 90 * 1024 * 1024,
    minChunkSize: UPLOAD_CHUNK_SIZE_MIN_BYTES,
  },
  {
    driver: 'feishu_drive',
    label: '飞书云空间',
    defaultChunkSize: 16 * 1024 * 1024,
    maxChunkSize: 40 * 1024 * 1024,
    minChunkSize: UPLOAD_CHUNK_SIZE_MIN_BYTES,
  },
  {
    driver: 'local',
    label: '本地磁盘',
    defaultChunkSize: R2_DEFAULT_CHUNK_SIZE,
    maxChunkSize: PROXY_UPLOAD_CHUNK_HARD_CAP_BYTES,
    minChunkSize: UPLOAD_CHUNK_SIZE_MIN_BYTES,
  },
  {
    driver: 'r2',
    label: 'Cloudflare R2',
    defaultChunkSize: R2_DEFAULT_CHUNK_SIZE,
    maxChunkSize: PROXY_UPLOAD_CHUNK_HARD_CAP_BYTES,
    minChunkSize: R2_MIN_PART_SIZE,
  },
];

export function getDriverUploadChunkLimit(driver: DriverId): DriverUploadChunkLimit | undefined {
  return DRIVER_UPLOAD_CHUNK_LIMITS.find((item) => item.driver === driver);
}


export const DOWNLOAD_SIGN_TTL_SEC = 600;
export const UPLOAD_PRESIGN_TTL_SEC = 900;
export const UPLOAD_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
export const PUBLIC_SHARE_CACHE_MAX_BYTES = 20 * 1024 * 1024;

export interface ApiSuccess<T> {
  ok: true;
  data: T;
}

export interface ApiError {
  ok: false;
  error: {
    code: string;
    message: string;
  };
}

export type ApiResponse<T> = ApiSuccess<T> | ApiError;

export interface FolderItem {
  id: string;
  parentId: string | null;
  name: string;
  createdAt: number;
  updatedAt: number;
}

export interface FileItem {
  id: string;
  folderId: string | null;
  name: string;
  size: number;
  mime: string;
  sha256: string | null;
  driver: DriverId;
  storageId?: string | null;
  storageName?: string;
  chunkSize: number;
  chunkCount: number;
  status: FileStatus;
  createdAt: number;
  updatedAt: number;
}

export interface FolderListResult {
  folder: FolderItem | null;
  breadcrumbs: Array<{ id: string; name: string }>;
  folders: FolderItem[];
  files: FileItem[];
  page: number;
  limit: number;
  totalFiles: number;
}

export interface UploadInitRequest {
  folderId: string | null;
  name: string;
  size: number;
  mime?: string;
  sha256?: string;
  driver?: UploadDriverChoice;
  storageId?: string;
}

export interface UploadPrecheckRequest {
  folderId: string | null;
  name: string;
  size: number;
  mime?: string;
  sha256: string;
  driver?: UploadDriverChoice;
  storageId?: string;
}

export interface UploadPrecheckResponse {
  matched: boolean;
  instant?: boolean;
  file?: FileItem;
}

export interface UploadInitResponse {
  sessionId: string;
  fileId: string;
  driver: DriverId;
  storageId?: string;
  mode: UploadMode;
  chunkSize: number;
  chunkCount: number;
  requiresChunkSha256?: boolean;
  /** Memory-safe concurrency for this session's chunk size. */
  recommendedConcurrency?: number;
  resumed?: boolean;
  uploadedParts?: UploadedPartRecord[];
  directUploadUrl?: string;
  expiresAt: number;
  instant?: boolean;
  file?: FileItem;
}

export interface UploadedPartRecord {
  partNumber: number; // 1-based for R2 multipart; 0-based chunkIndex for Telegram
  etag?: string;
  remoteId?: string;
  size?: number;
}

export interface UploadSessionStatus {
  sessionId: string;
  fileId: string;
  driver: DriverId;
  storageId?: string;
  mode: UploadMode;
  totalSize: number;
  chunkSize: number;
  chunkCount: number;
  recommendedConcurrency?: number;
  uploadedParts: UploadedPartRecord[];
  expiresAt: number;
}

export interface SignedPartUrl {
  partNumber: number;
  url: string;
}

export type DownloadEndpointType = 'direct' | 'esa' | 'edgeone' | 'cdn-custom';
export type CdnAuthType = 'A' | 'B' | 'C' | 'D' | 'none';
export type DownloadEndpointSecretField =
  | 'authKey'
  | 'authKeyBackup'
  | 'originAuthSecret'
  | 'apiAccessKeyId'
  | 'apiAccessKeySecret';

export interface DownloadEndpointCdnConfig {
  /** Cacheable path prefix (must start with '/c', default '/c') */
  cachePathPrefix?: string;
  /** URL authentication algorithm type */
  authType?: CdnAuthType;
  /** Query param name for auth token (Type A/D) */
  authParam?: string;
  /** Query param name for timestamp (Type D, default 't') */
  timeParam?: string;
  /** Timestamp format: Type D ('dec'|'hex'), ESA Type B ('unix'|'yyyyMMddHHmm') */
  timestampFormat?: 'dec' | 'hex' | 'unix' | 'yyyyMMddHHmm';
  /** Auth URL validity in seconds (default 1800) */
  authTtlSec?: number;
  /** Cache-Control max-age in seconds (default 2592000 = 30 days) */
  cacheTtlSec?: number;
  /** Custom back-to-origin auth header name (default 'X-OpenDrive-Origin-Auth') */
  originAuthHeader?: string;
  /** EdgeOne ZoneId or ESA SiteId */
  zoneId?: string;
  /** OpenAPI host (e.g. teo.tencentcloudapi.com or esa.cn-hangzhou.aliyuncs.com) */
  apiEndpoint?: string;
  /** Trigger CDN preheat automatically after upload completes */
  autoPreheat?: boolean;
  /** Max file size (bytes) eligible for auto-preheat (default 500 MiB) */
  autoPreheatMaxBytes?: number;
  /** Trigger CDN purge automatically when file is deleted */
  autoPurgeOnDelete?: boolean;
}

export interface DownloadEndpointSecretStatus {
  authKey?: SecretRefStatus;
  authKeyBackup?: SecretRefStatus;
  originAuthSecret?: SecretRefStatus;
  apiAccessKeyId?: SecretRefStatus;
  apiAccessKeySecret?: SecretRefStatus;
}

export interface DownloadEndpointSecretsInput {
  authKey?: string | null;
  authKeyBackup?: string | null;
  originAuthSecret?: string | null;
  apiAccessKeyId?: string | null;
  apiAccessKeySecret?: string | null;
}

export interface DownloadUrlResponse {
  url: string;
  expiresAt: number;
  driver: DriverId;
  mode: 'presigned' | 'proxy' | 'cdn';
  size: number;
  name: string;
  mime: string;
  segmentedRecommended: boolean;
  maxSingleRequestBytes: number;
  endpointId?: string;
}

export interface DownloadEndpoint {
  id: string;
  name: string;
  baseUrl: string;
  enabled: boolean;
  priority: number;
  monthlyQuotaBytes: number | null; // null = unlimited (e.g. dl-cf)
  isCdn?: boolean;
  type?: DownloadEndpointType;
  cdnConfig?: DownloadEndpointCdnConfig;
  secretStatus?: DownloadEndpointSecretStatus;
  /** Write-only when saving via admin API; never returned in responses */
  secrets?: DownloadEndpointSecretsInput;
}

export interface CdnTestUrlResponse {
  endpointId: string;
  endpointType: DownloadEndpointType;
  url: string;
  cachePath: string;
  sampleFileId: string;
  sampleFileName: string;
  isSyntheticSample: boolean;
  originAuthHeader: string;
  originAuthConfigured: boolean;
  expiresAt: number;
}

export interface CdnPreheatItemResult {
  endpointId: string;
  endpointName: string;
  endpointType: DownloadEndpointType;
  ok: boolean;
  taskId?: string;
  requestId?: string;
  errorCode?: string;
  errorMessage?: string;
  url?: string;
}

export interface CdnPreheatResponse {
  results: CdnPreheatItemResult[];
}

export type ShareTargetType = 'file' | 'folder';

export interface ShareItem {
  token: string;
  targetType?: ShareTargetType;
  fileId: string;
  folderId?: string | null;
  fileName?: string;
  fileSize?: number;
  hasPassword: boolean;
  enabled?: boolean;
  expiresAt: number | null;
  maxDownloads: number | null;
  downloadCount: number;
  viewCount?: number;
  uniqueVisitors?: number;
  lastAccessedAt?: number | null;
  createdAt: number;
  url: string;
}

export interface PublicShareInfo {
  token: string;
  targetType?: ShareTargetType;
  fileName: string;
  fileSize: number;
  mime: string;
  driver: DriverId;
  hasPassword: boolean;
  verified: boolean;
  enabled?: boolean;
  disabled?: boolean;
  expired: boolean;
  exhausted: boolean;
  expiresAt: number | null;
  maxDownloads: number | null;
  downloadCount: number;
  viewCount?: number;
}

export interface QuotaMetric {
  used: number;
  softLimit: number;
  hardLimit: number;
  percent: number;
  status: 'ok' | 'soft' | 'hard';
}

export interface QuotaStatus {
  dateUtc: string;
  monthUtc: string;
  readOnlyCircuitBreaker: boolean;
  r2DownloadMode: R2DownloadMode;
  publicShareCacheEnabled: boolean;
  endpoints: DownloadEndpoint[];
  metrics: {
    workerRequestsToday: QuotaMetric;
    r2StorageBytes: QuotaMetric;
    r2ClassAMonth: QuotaMetric;
    r2ClassBMonth: QuotaMetric;
    d1WritesToday: QuotaMetric;
    cdnEgressMonth: QuotaMetric;
  };
  telegramUploadsMonth: number;
  siteConfig?: SiteConfig;
  uploadConfig?: UploadConfig;
  shareDownloadMaxConcurrent?: number;
  telegramStats?: TelegramStorageStats;
  r2RoutingLimits?: R2RoutingLimits;
  dedupStats?: DedupStats;
}

export interface AdminSettingsPayload {
  downloadEndpoints?: DownloadEndpoint[];
  r2DownloadMode?: R2DownloadMode;
  readOnlyCircuitBreaker?: boolean;
  publicShareCacheEnabled?: boolean;
  siteConfig?: Partial<SiteConfig>;
  uploadConfig?: Partial<UploadConfig>;
  shareDownloadMaxConcurrent?: number;
  r2SoftLimitBytes?: number;
  r2HardLimitBytes?: number;
}

// ---- WebDAV & Offline Download ----

export interface WebDavConfig {
  enabled: boolean;
  readOnly: boolean;
  username: string;
  hasPassword: boolean;
  passwordUpdatedAt: number | null;
}

export interface WebDavUpdatePayload {
  enabled?: boolean;
  readOnly?: boolean;
  username?: string;
}

export type OfflineJobStatus = 'queued' | 'running' | 'done' | 'error' | 'canceled';

export interface OfflineJobItem {
  id: string;
  url: string;
  fileName: string | null;
  folderId: string | null;
  driverChoice: UploadDriverChoice;
  resolvedDriver: DriverId | null;
  fileId: string | null;
  status: OfflineJobStatus;
  totalBytes: number | null;
  downloadedBytes: number;
  acceptRanges: boolean;
  mime: string;
  errorMessage: string | null;
  retryCount: number;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

export interface OfflineConfig {
  maxFileSizeBytes: number;
  maxConcurrentJobs: number;
  singleStepMaxBytes: number;
}

// --- Share Enhancements & Ops/Security Types ---

export interface ShareDailyStat {
  date: string;
  views: number;
  downloads: number;
  uniqueVisitors: number;
}

export interface ShareStatsResponse {
  token: string;
  viewCount: number;
  downloadCount: number;
  uniqueVisitors: number;
  lastAccessedAt: number | null;
  daily: ShareDailyStat[];
}

export interface PublicShareBrowseResult {
  folder: { id: string; name: string; path: string };
  breadcrumbs: Array<{ id: string; name: string; path: string }>;
  folders: FolderItem[];
  files: FileItem[];
  page: number;
  limit: number;
  totalFiles: number;
  totalFolders: number;
}

export interface PasskeyItem {
  id: string;
  credentialId: string;
  name: string;
  deviceType: string | null;
  backedUp: boolean;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface SecurityStatus {
  totpEnabled: boolean;
  totpEnabledAt: number | null;
  remainingRecoveryCodes: number;
  passkeys: PasskeyItem[];
  webauthnRpId: string;
  webauthnOrigin: string;
}

export interface AuditLogItem {
  id: string;
  action: string;
  target: string | null;
  meta: Record<string, unknown> | null;
  ip: string | null;
  userAgent: string | null;
  createdAt: number;
}

export interface AuditLogListResult {
  items: AuditLogItem[];
  total: number;
  page: number;
  limit: number;
  retentionDays: number;
}

export interface BackupItem {
  name: string;
  key: string;
  size: number;
  uploadedAt: number;
  rowCount?: number;
  tableCount?: number;
}

export interface BackupListResult {
  backups: BackupItem[];
  retentionCount: number;
}

export interface AlertConfig {
  enabled: boolean;
  chatId: string;
  quotaWarningPercent: number;
  quotaCriticalPercent: number;
  notifyLoginFailure: boolean;
  notifyBackupFailure: boolean;
}

export const DEFAULT_ALERT_CONFIG: AlertConfig = {
  enabled: false,
  chatId: '',
  quotaWarningPercent: 80,
  quotaCriticalPercent: 95,
  notifyLoginFailure: true,
  notifyBackupFailure: true,
};


// ============================================================================
// Pluggable Storage Drivers & Download Acceleration Types
// ============================================================================

export type StorageHealthStatus = 'unknown' | 'healthy' | 'degraded' | 'unhealthy' | 'full';

export type DriverRiskVerdict = '主力推荐' | '可用但限量';

export interface DriverFieldSpec {
  key: string;
  label: string;
  type: 'text' | 'number' | 'boolean';
  required?: boolean;
  placeholder?: string;
  helpText?: string;
  defaultValue?: string | number | boolean;
}

export interface DriverSecretSpec {
  field: string;
  label: string;
  defaultEnvName: string;
  required: boolean;
  helpText?: string;
}

export interface DriverTypeMeta {
  type: DriverId;
  label: string;
  description: string;
  riskVerdict: DriverRiskVerdict;
  riskNote: string;
  safeLimitHint: string;
  chinaFriendly: boolean;
  availableOn: { workers: boolean; selfhost: boolean };
  configSchema: DriverFieldSpec[];
  secretFields: DriverSecretSpec[];
  capabilities: {
    uploadMode: UploadMode;
    defaultChunkSize: number;
    maxChunkSize: number;
    maxObjectSize: number | null;
    chunked: boolean;
    requiresClientSha256: boolean;
    recommendedConcurrency: number;
    browserDirectChunkRead: boolean;
  };
}

export interface SecretRefStatus {
  configured: boolean;
  source: 'env' | 'enc' | 'binding' | 'missing';
  envName?: string;
}

export interface StorageInstancePublic {
  id: string;
  type: DriverId;
  name: string;
  enabled: boolean;
  readOnly: boolean;
  priority: number;
  config: Record<string, unknown>;
  secretStatus: Record<string, SecretRefStatus>;
  capacityBytes: number | null;
  hardLimitBytes: number | null;
  maxFileBytes: number | null;
  usedBytes: number;
  fileCount: number;
  healthStatus: StorageHealthStatus;
  healthMessage: string | null;
  healthCheckedAt: number | null;
  isBuiltin: boolean;
  /** 前端可选：允许上传者在前端选择该存储实例 */
  frontendSelectable?: boolean;
  /** 展示给上传者的名称 */
  frontendLabel?: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface StorageRouteMatch {
  minSize?: number | null;
  maxSize?: number | null;
  mimePrefix?: string[];
  ext?: string[];
  folderId?: string | null;
  region?: 'cn' | 'overseas' | 'any';
}

export interface StorageRouteRule {
  id: string;
  position: number;
  enabled: boolean;
  name?: string;
  match: StorageRouteMatch;
  targetInstanceIds: string[];
  /** 前端可选：允许上传者在前端选择该路由规则 */
  frontendSelectable?: boolean;
  /** 展示给上传者的名称 */
  frontendLabel?: string;
  /** 展示给上传者的说明 */
  frontendDescription?: string;
  createdAt: number;
  updatedAt: number;
}

export interface DownloadPlanSegment {
  index: number;
  start: number;
  end: number;
  url: string;
  fallbackUrl?: string;
  direct: boolean;
  sha256?: string | null;
  expiresAt?: number;
}

export interface DownloadPlan {
  planId: string;
  fileId: string;
  name: string;
  size: number;
  mime: string;
  sha256: string | null;
  driver: DriverId;
  storageId: string | null;
  segments: DownloadPlanSegment[];
  concurrency: number;
  maxBufferBytes?: number;
  expiresAt: number;
}
