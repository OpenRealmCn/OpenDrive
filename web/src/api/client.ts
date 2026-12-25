import type { DownloadPlan, DriverId, DriverTypeMeta, StorageInstancePublic, StorageRouteMatch, StorageRouteRule } from '@shared/types';
import type {
  AlertConfig,
  AdminSettingsPayload,
  AuditLogListResult,
  BackupItem,
  BackupListResult,
  PasskeyItem,
  PublicShareBrowseResult,
  SecurityStatus,
  ShareStatsResponse,
  ShareTargetType,
  ApiResponse,
  CdnPreheatItemResult,
  CdnPreheatResponse,
  CdnTestUrlResponse,
  DownloadEndpoint,
  DownloadUrlResponse,
  FileItem,
  FolderItem,
  FolderListResult,
  PublicShareInfo,
  QuotaStatus,
  SiteConfig,
  UploadConfig,
  ShareItem,
  SignedPartUrl,
  UploadInitRequest,
  UploadInitResponse,
  UploadPrecheckRequest,
  UploadPrecheckResponse,
  UploadSessionStatus,
  OfflineConfig,
  OfflineJobItem,
  UploadDriverChoice,
  WebDavConfig,
  WebDavUpdatePayload,
} from '@shared/types';

export const API_BASE = ((import.meta.env.VITE_API_BASE as string | undefined) || '').replace(
  /\/+$/,
  ''
);

export class ApiClientError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
    public readonly retryAfterSec?: number
  ) {
    super(message);
    this.name = 'ApiClientError';
  }
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const url = `${API_BASE}${path}`;
  const headers = new Headers(init.headers);
  if (init.body && !(init.body instanceof ArrayBuffer) && !(init.body instanceof Blob) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const resp = await fetch(url, {
    ...init,
    headers,
    credentials: 'include',
  });

  const retryAfterHeader = resp.headers.get('Retry-After');
  const retryAfterSec = retryAfterHeader ? Number(retryAfterHeader) : undefined;

  const json = (await resp.json().catch(() => null)) as ApiResponse<T> | null;
  if (!resp.ok || !json || !json.ok) {
    const code = json && !json.ok ? json.error.code : `HTTP_${resp.status}`;
    const message =
      json && !json.ok ? json.error.message : `请求失败 (${resp.status})`;
    throw new ApiClientError(
      code,
      message,
      resp.status,
      Number.isFinite(retryAfterSec) ? retryAfterSec : undefined
    );
  }
  return json.data;
}

export const api = {
  auth: {
    me: () => apiFetch<{ authenticated: boolean; hasPasskeys?: boolean }>('/api/auth/me'),
    login: (password: string) =>
      apiFetch<{
        authenticated: boolean;
        requires2fa?: boolean;
        pendingToken?: string;
        expiresAt: number;
      }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ password }),
      }),
    login2fa: (pendingToken: string, code: string) =>
      apiFetch<{ authenticated: boolean; expiresAt: number; method?: string }>('/api/auth/login/2fa', {
        method: 'POST',
        body: JSON.stringify({ pendingToken, code }),
      }),
    passkeyOptions: () =>
      apiFetch<{ challengeId: string; options: unknown }>('/api/auth/passkey/options', {
        method: 'POST',
      }),
    passkeyVerify: (challengeId: string, response: unknown) =>
      apiFetch<{ authenticated: boolean; expiresAt: number; method?: string }>('/api/auth/passkey/verify', {
        method: 'POST',
        body: JSON.stringify({ challengeId, response }),
      }),
    logout: (all = false) =>
      apiFetch<{ loggedOut: boolean }>(`/api/auth/logout${all ? '?all=1' : ''}`, {
        method: 'POST',
      }),
  },
  config: {
    endpoints: () => apiFetch<{ endpoints: DownloadEndpoint[] }>('/api/config/endpoints'),
    site: () => apiFetch<{ siteConfig: SiteConfig; uploadConfig?: UploadConfig }>('/api/config/site'),
  },
  folders: {
    list: (params: { parentId?: string | null; q?: string; page?: number; limit?: number } = {}) => {
      const qs = new URLSearchParams();
      if (params.parentId) qs.set('parentId', params.parentId);
      if (params.q) qs.set('q', params.q);
      if (params.page) qs.set('page', String(params.page));
      if (params.limit) qs.set('limit', String(params.limit));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return apiFetch<FolderListResult>(`/api/folders${suffix}`);
    },
    create: (parentId: string | null, name: string) =>
      apiFetch<FolderItem>('/api/folders', {
        method: 'POST',
        body: JSON.stringify({ parentId, name }),
      }),
    update: (id: string, payload: { name?: string; parentId?: string | null }) =>
      apiFetch<FolderItem>(`/api/folders/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }),
    delete: (id: string, force = false) =>
      apiFetch<{ deleted: boolean }>(
        `/api/folders/${encodeURIComponent(id)}${force ? '?force=1' : ''}`,
        { method: 'DELETE' }
      ),
  },
  files: {
    update: (id: string, payload: { name?: string; folderId?: string | null }) =>
      apiFetch<FileItem>(`/api/files/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }),
    downloadPlan: (id: string, concurrency?: number, endpointId?: string) =>
      apiFetch<DownloadPlan>(`/api/files/${encodeURIComponent(id)}/download-plan`, {
        method: 'POST',
        body: JSON.stringify({
          ...(concurrency ? { concurrency } : {}),
          ...(endpointId ? { endpointId } : {}),
        }),
      }),
    preheat: (id: string, endpointId?: string) =>
      apiFetch<CdnPreheatResponse>(`/api/files/${encodeURIComponent(id)}/preheat`, {
        method: 'POST',
        body: JSON.stringify(endpointId ? { endpointId } : {}),
      }),
    delete: (id: string) =>
      apiFetch<{ deleted: boolean }>(`/api/files/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),
    downloadUrl: (id: string, payload: { endpointId?: string; inline?: boolean } = {}) =>
      apiFetch<DownloadUrlResponse>(`/api/files/${encodeURIComponent(id)}/download-url`, {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
  },
  uploads: {
    precheck: (payload: UploadPrecheckRequest) =>
      apiFetch<UploadPrecheckResponse>('/api/uploads/precheck', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    init: (payload: UploadInitRequest) =>
      apiFetch<UploadInitResponse>('/api/uploads/init', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    status: (sessionId: string) =>
      apiFetch<UploadSessionStatus>(`/api/uploads/${encodeURIComponent(sessionId)}`),
    signParts: (sessionId: string, partNumbers: number[]) =>
      apiFetch<{ parts: SignedPartUrl[] }>(
        `/api/uploads/${encodeURIComponent(sessionId)}/sign-parts`,
        {
          method: 'POST',
          body: JSON.stringify({ partNumbers }),
        }
      ),
    complete: (
      sessionId: string,
      parts?: Array<{ partNumber: number; etag?: string }>,
      sha256?: string
    ) =>
      apiFetch<FileItem>(`/api/uploads/${encodeURIComponent(sessionId)}/complete`, {
        method: 'POST',
        body: JSON.stringify({ parts, sha256 }),
      }),
    abort: (sessionId: string) =>
      apiFetch<{ aborted: boolean }>(`/api/uploads/${encodeURIComponent(sessionId)}`, {
        method: 'DELETE',
      }),
  },
  shares: {
    create: (payload: {
      fileId?: string;
      folderId?: string;
      targetType?: ShareTargetType;
      password?: string | null;
      expiresInSec?: number | null;
      expiresAt?: number | null;
      maxDownloads?: number | null;
      enabled?: boolean;
    }) =>
      apiFetch<ShareItem>('/api/shares', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    list: () => apiFetch<{ shares: ShareItem[] }>('/api/shares'),
    update: (
      token: string,
      payload: {
        enabled?: boolean;
        password?: string | null;
        expiresInSec?: number | null;
        expiresAt?: number | null;
        maxDownloads?: number | null;
      }
    ) =>
      apiFetch<ShareItem>(`/api/shares/${encodeURIComponent(token)}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }),
    stats: (token: string, days = 14) =>
      apiFetch<ShareStatsResponse>(`/api/shares/${encodeURIComponent(token)}/stats?days=${days}`),
    revoke: (token: string) =>
      apiFetch<{ revoked: boolean }>(`/api/shares/${encodeURIComponent(token)}`, {
        method: 'DELETE',
      }),
    publicInfo: (token: string, track = true) =>
      apiFetch<PublicShareInfo>(`/api/s/${encodeURIComponent(token)}${track ? '' : '?track=0'}`),
    publicVerify: (token: string, password: string) =>
      apiFetch<{ verified: boolean; unlockToken?: string }>(
        `/api/s/${encodeURIComponent(token)}/verify`,
        {
          method: 'POST',
          body: JSON.stringify({ password }),
        }
      ),
    publicBrowse: (
      token: string,
      params: {
        path?: string;
        folderId?: string;
        sort?: 'name' | 'size' | 'updatedAt';
        order?: 'asc' | 'desc';
        page?: number;
        limit?: number;
      } = {}
    ) => {
      const qs = new URLSearchParams();
      if (params.path) qs.set('path', params.path);
      if (params.folderId) qs.set('folderId', params.folderId);
      if (params.sort) qs.set('sort', params.sort);
      if (params.order) qs.set('order', params.order);
      if (params.page) qs.set('page', String(params.page));
      if (params.limit) qs.set('limit', String(params.limit));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return apiFetch<PublicShareBrowseResult>(
        `/api/s/${encodeURIComponent(token)}/browse${suffix}`
      );
    },
    publicDownloadUrl: (
      token: string,
      payload: { fileId?: string; endpointId?: string; inline?: boolean } = {}
    ) =>
      apiFetch<DownloadUrlResponse>(`/api/s/${encodeURIComponent(token)}/download-url`, {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
  },
  security: {
    status: () => apiFetch<SecurityStatus>('/api/admin/security/status'),
    totpSetup: () =>
      apiFetch<{ secret: string; otpauthUri: string; setupToken: string; expiresAt: number }>(
        '/api/admin/security/totp/setup',
        { method: 'POST' }
      ),
    totpEnable: (setupToken: string, code: string) =>
      apiFetch<{ enabled: boolean; recoveryCodes: string[] }>('/api/admin/security/totp/enable', {
        method: 'POST',
        body: JSON.stringify({ setupToken, code }),
      }),
    totpDisable: (password: string, code: string) =>
      apiFetch<{ disabled: boolean }>('/api/admin/security/totp/disable', {
        method: 'POST',
        body: JSON.stringify({ password, code }),
      }),
    passkeyRegisterOptions: () =>
      apiFetch<{ challengeId: string; options: unknown }>(
        '/api/admin/security/passkeys/register/options',
        { method: 'POST' }
      ),
    passkeyRegisterVerify: (challengeId: string, name: string, response: unknown) =>
      apiFetch<{ passkey: PasskeyItem }>('/api/admin/security/passkeys/register/verify', {
        method: 'POST',
        body: JSON.stringify({ challengeId, name, response }),
      }),
    passkeyRename: (id: string, name: string) =>
      apiFetch<{ id: string; name: string }>(
        `/api/admin/security/passkeys/${encodeURIComponent(id)}`,
        { method: 'PATCH', body: JSON.stringify({ name }) }
      ),
    passkeyDelete: (id: string) =>
      apiFetch<{ deleted: boolean }>(`/api/admin/security/passkeys/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),
  },
  audit: {
    list: (params: { action?: string; from?: string; to?: string; page?: number; limit?: number } = {}) => {
      const qs = new URLSearchParams();
      if (params.action) qs.set('action', params.action);
      if (params.from) qs.set('from', params.from);
      if (params.to) qs.set('to', params.to);
      if (params.page) qs.set('page', String(params.page));
      if (params.limit) qs.set('limit', String(params.limit));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return apiFetch<AuditLogListResult>(`/api/admin/audit-logs${suffix}`);
    },
    exportUrl: (params: { action?: string; from?: string; to?: string } = {}) => {
      const qs = new URLSearchParams();
      if (params.action) qs.set('action', params.action);
      if (params.from) qs.set('from', params.from);
      if (params.to) qs.set('to', params.to);
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return `${API_BASE}/api/admin/audit-logs/export${suffix}`;
    },
    updateConfig: (retentionDays: number) =>
      apiFetch<{ retentionDays: number }>('/api/admin/audit-logs/config', {
        method: 'PATCH',
        body: JSON.stringify({ retentionDays }),
      }),
  },
  backups: {
    list: () => apiFetch<BackupListResult>('/api/admin/backups'),
    create: () =>
      apiFetch<{ backup: BackupItem; pruned: number }>('/api/admin/backups', {
        method: 'POST',
      }),
    updateConfig: (retentionCount: number) =>
      apiFetch<{ retentionCount: number }>('/api/admin/backups/config', {
        method: 'PATCH',
        body: JSON.stringify({ retentionCount }),
      }),
    downloadUrl: (name: string) =>
      `${API_BASE}/api/admin/backups/${encodeURIComponent(name)}/download`,
    restore: (name: string) =>
      apiFetch<{ restored: boolean; name: string; restoredTables: number; restoredRows: number }>(
        `/api/admin/backups/${encodeURIComponent(name)}/restore`,
        { method: 'POST', body: JSON.stringify({ confirm: 'RESTORE' }) }
      ),
    delete: (name: string) =>
      apiFetch<{ deleted: boolean }>(`/api/admin/backups/${encodeURIComponent(name)}`, {
        method: 'DELETE',
      }),
  },
  alerts: {
    getConfig: () =>
      apiFetch<{ config: AlertConfig; hasBotToken: boolean; defaultChannelIdConfigured: boolean }>(
        '/api/admin/alerts/config'
      ),
    updateConfig: (patch: Partial<AlertConfig>) =>
      apiFetch<{ config: AlertConfig }>('/api/admin/alerts/config', {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),
    sendTest: (chatId?: string) =>
      apiFetch<{ sent: boolean; chatId?: string }>('/api/admin/alerts/test', {
        method: 'POST',
        body: JSON.stringify({ chatId }),
      }),
  },
  storages: {
    types: () => apiFetch<{ types: DriverTypeMeta[] }>('/api/admin/storages/types'),
    list: () => apiFetch<{ instances: StorageInstancePublic[]; routes: StorageRouteRule[] }>('/api/admin/storages'),
    create: (payload: {
      id?: string;
      type: DriverId;
      name: string;
      enabled?: boolean;
      readOnly?: boolean;
      priority?: number;
      config?: Record<string, unknown>;
      secrets?: Record<string, { mode: 'env' | 'enc' | 'keep'; envName?: string; value?: string }>;
      capacityBytes?: number | null;
      hardLimitBytes?: number | null;
      maxFileBytes?: number | null;
    }) =>
      apiFetch<{ instance: StorageInstancePublic }>('/api/admin/storages', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    update: (
      id: string,
      payload: {
        name?: string;
        enabled?: boolean;
        readOnly?: boolean;
        priority?: number;
        config?: Record<string, unknown>;
        secrets?: Record<string, { mode: 'env' | 'enc' | 'keep'; envName?: string; value?: string }>;
        capacityBytes?: number | null;
        hardLimitBytes?: number | null;
        maxFileBytes?: number | null;
      }
    ) =>
      apiFetch<{ instance: StorageInstancePublic }>(`/api/admin/storages/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }),
    remove: (id: string) =>
      apiFetch<{ deleted: boolean; id: string }>(`/api/admin/storages/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),
    test: (id: string) =>
      apiFetch<{
        health: { ok: boolean; latencyMs: number; message?: string; status: string };
        instance: StorageInstancePublic | null;
      }>(`/api/admin/storages/${encodeURIComponent(id)}/test`, { method: 'POST' }),
    saveRoutes: (
      routes: Array<{
        id?: string;
        name?: string;
        enabled: boolean;
        match: StorageRouteMatch;
        targetInstanceIds: string[];
      }>
    ) =>
      apiFetch<{ routes: StorageRouteRule[] }>('/api/admin/storages/routes', {
        method: 'PUT',
        body: JSON.stringify({ routes }),
      }),
  },
  admin: {
    quota: () => apiFetch<QuotaStatus>('/api/admin/quota'),
    updateSettings: (payload: AdminSettingsPayload) =>
      apiFetch<QuotaStatus>('/api/admin/settings', {
        method: 'PUT',
        body: JSON.stringify(payload),
      }),
    testEndpointUrl: (endpointId: string, fileId?: string) =>
      apiFetch<CdnTestUrlResponse>(
        `/api/admin/endpoints/${encodeURIComponent(endpointId)}/test-url`,
        {
          method: 'POST',
          body: JSON.stringify(fileId ? { fileId } : {}),
        }
      ),
    testEndpointPreheat: (endpointId: string, fileId?: string) =>
      apiFetch<CdnPreheatItemResult>(
        `/api/admin/endpoints/${encodeURIComponent(endpointId)}/test-preheat`,
        {
          method: 'POST',
          body: JSON.stringify(fileId ? { fileId } : {}),
        }
      ),
  },
  webdav: {
    getConfig: () => apiFetch<WebDavConfig>('/api/admin/webdav'),
    updateConfig: (payload: WebDavUpdatePayload) =>
      apiFetch<WebDavConfig>('/api/admin/webdav', {
        method: 'PUT',
        body: JSON.stringify(payload),
      }),
    resetPassword: () =>
      apiFetch<{ password: string; config: WebDavConfig }>('/api/admin/webdav/reset-password', {
        method: 'POST',
      }),
  },
  uploadOptions: () =>
    apiFetch<import('../components/UploadChoiceSelect').PublicUploadOptions>('/api/config/upload-options'),
  storagesUploadChoice: {
    get: () => apiFetch<{
      settings: { allowRuleSelection: boolean; allowDriverSelection: boolean; defaultChoice: string };
      instances: Array<{ id: string; name: string; type: string; frontendSelectable: boolean; frontendLabel: string | null }>;
      routes: Array<{ id: string; name?: string; position: number; enabled: boolean; frontendSelectable: boolean; frontendLabel: string | null; frontendDescription: string | null }>;
    }>('/api/admin/storages/upload-choice'),
    save: (payload: {
      allowRuleSelection?: boolean;
      allowDriverSelection?: boolean;
      defaultChoice?: string;
      instances?: Array<{ id: string; frontendSelectable?: boolean; frontendLabel?: string | null }>;
      routes?: Array<{ id: string; frontendSelectable?: boolean; frontendLabel?: string | null; frontendDescription?: string | null }>;
    }) =>
      apiFetch<{ settings: { allowRuleSelection: boolean; allowDriverSelection: boolean; defaultChoice: string } }>('/api/admin/storages/upload-choice', {
        method: 'PUT',
        body: JSON.stringify(payload),
      }),
  },
  offline: {
    list: () => apiFetch<{ jobs: OfflineJobItem[]; config: OfflineConfig }>('/api/offline'),
    create: (payload: {
      urls: string[];
      fileName?: string;
      folderId?: string | null;
      driver?: UploadDriverChoice;
      uploadChoice?: string;
    }) =>
      apiFetch<{ jobs: OfflineJobItem[] }>('/api/offline', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    tick: (id: string) =>
      apiFetch<{ job: OfflineJobItem }>(`/api/offline/${encodeURIComponent(id)}/tick`, {
        method: 'POST',
      }),
    cancel: (id: string) =>
      apiFetch<{ job: OfflineJobItem }>(`/api/offline/${encodeURIComponent(id)}/cancel`, {
        method: 'POST',
      }),
    retry: (id: string) =>
      apiFetch<{ job: OfflineJobItem }>(`/api/offline/${encodeURIComponent(id)}/retry`, {
        method: 'POST',
      }),
    delete: (id: string) =>
      apiFetch<{ deleted: boolean }>(`/api/offline/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),
    updateConfig: (payload: Partial<OfflineConfig>) =>
      apiFetch<OfflineConfig>('/api/offline/config', {
        method: 'PUT',
        body: JSON.stringify(payload),
      }),
  },
};

// Multi-endpoint latency probing (timeout 2500ms, cached 10 min per SPEC §5.1)
export interface ProbedEndpoint extends DownloadEndpoint {
  healthy: boolean;
  latencyMs: number | null;
}

const PROBE_CACHE_KEY = 'opendrive_endpoint_probe_v1';
const PROBE_TTL_MS = 10 * 60 * 1000;
const PROBE_TIMEOUT_MS = 2500;

export async function probeSingleEndpoint(ep: DownloadEndpoint): Promise<ProbedEndpoint> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  const start = performance.now();
  try {
    const resp = await fetch(`${ep.baseUrl.replace(/\/+$/, '')}/api/health`, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    });
    const latencyMs = Math.round(performance.now() - start);
    return { ...ep, healthy: resp.ok, latencyMs: resp.ok ? latencyMs : null };
  } catch {
    return { ...ep, healthy: false, latencyMs: null };
  } finally {
    window.clearTimeout(timer);
  }
}

export async function getProbedEndpoints(forceRefresh = false): Promise<ProbedEndpoint[]> {
  if (!forceRefresh) {
    try {
      const raw = localStorage.getItem(PROBE_CACHE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as { ts: number; items: ProbedEndpoint[] };
        if (Date.now() - parsed.ts < PROBE_TTL_MS && Array.isArray(parsed.items)) {
          return parsed.items;
        }
      }
    } catch {
      // Ignore storage errors
    }
  }

  const { endpoints } = await api.config.endpoints();
  const probed = await Promise.all(endpoints.map(probeSingleEndpoint));
  // Sort: healthy first, then by priority, then by latency
  probed.sort((a, b) => {
    if (a.healthy !== b.healthy) return a.healthy ? -1 : 1;
    if (a.priority !== b.priority) return a.priority - b.priority;
    return (a.latencyMs ?? 99999) - (b.latencyMs ?? 99999);
  });

  try {
    localStorage.setItem(PROBE_CACHE_KEY, JSON.stringify({ ts: Date.now(), items: probed }));
  } catch {
    // Ignore storage quota errors
  }
  return probed;
}
