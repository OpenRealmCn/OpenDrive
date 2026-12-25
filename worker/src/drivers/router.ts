import type { DriverId, StorageRouteRule, UploadDriverChoice } from '@shared/types';
import type { Env } from '../env';
import { isTruthyEnv, parseIntEnv } from '../env';
import { getEffectiveR2Limits, getMonthlyQuota, getR2UsedBytes } from '../utils/quota';
import { R2Driver } from './r2';
import { DRIVER_REGISTRY, getDriverRegistryEntry } from './registry';
import { resolveInstanceSecrets } from './secrets';
import {
  getStorageInstanceRow,
  getStorageUsageMap,
  listStorageInstanceRows,
  listStorageRoutes,
  parseInstanceConfig,
  synthesizeBuiltinRow,
} from './store';
import { parseTelegramBotPool, TelegramDriver } from './telegram';
import type { StorageDriver, StorageDriverV2, StorageInstanceRow } from './types';

export class StorageQuotaError extends Error {
  constructor(
    public readonly status: 503 | 507,
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'StorageQuotaError';
  }
}

export interface RouteDecisionInput {
  requested: UploadDriverChoice;
  totalSize: number;
  r2UsedBytes: number;
  r2ClassAMonth: number;
  r2SoftLimitBytes: number;
  r2HardLimitBytes: number;
  r2ClassALimit: number;
  r2Configured: boolean;
  tgEnabled: boolean;
  tgConfigured: boolean;
}

/**
 * Pure legacy routing decision function (kept for unit tests & default R2/Telegram policy).
 */
export function decideUploadDriver(input: RouteDecisionInput): DriverId {
  const r2CanAuto =
    input.r2Configured &&
    input.r2UsedBytes + input.totalSize <= input.r2SoftLimitBytes &&
    input.r2ClassAMonth < input.r2ClassALimit;

  const r2CanHard =
    input.r2Configured &&
    input.r2UsedBytes + input.totalSize <= input.r2HardLimitBytes &&
    input.r2ClassAMonth < input.r2ClassALimit;

  const tgAvailable = input.tgEnabled && input.tgConfigured;

  if (input.requested === 'r2') {
    if (!input.r2Configured) {
      throw new StorageQuotaError(503, 'R2_NOT_CONFIGURED', 'Cloudflare R2 存储驱动未配置');
    }
    if (!r2CanHard) {
      throw new StorageQuotaError(
        507,
        'R2_QUOTA_EXCEEDED',
        'Cloudflare R2 已达免费额度硬上限（存储 ≥ 9.5 GiB 或本月 A 类操作已达上限），已拒绝写入以防超额扣费'
      );
    }
    return 'r2';
  }

  if (input.requested === 'telegram') {
    if (!tgAvailable) {
      throw new StorageQuotaError(
        503,
        'TELEGRAM_NOT_CONFIGURED',
        'Telegram 存储驱动未启用或未配置 TG_BOT_TOKEN / TG_CHANNEL_ID'
      );
    }
    return 'telegram';
  }

  // requested === 'auto'
  if (r2CanAuto) {
    return 'r2';
  }
  if (tgAvailable) {
    return 'telegram';
  }
  throw new StorageQuotaError(
    507,
    'INSUFFICIENT_STORAGE',
    'R2 已达自动分流软上限（8.5 GiB）且 Telegram 扩展驱动未配置，无法继续写入'
  );
}

export function isR2Configured(env: Env): boolean {
  if (isTruthyEnv(env.LOCAL_STORAGE) && Boolean(env.R2_BUCKET)) {
    return true;
  }
  return Boolean(
    env.R2_BUCKET &&
      env.R2_ACCOUNT_ID?.trim() &&
      env.R2_ACCESS_KEY_ID?.trim() &&
      env.R2_SECRET_ACCESS_KEY?.trim()
  );
}

export function isTelegramConfigured(env: Env): boolean {
  return parseTelegramBotPool(env).length > 0 && Boolean(env.TG_CHANNEL_ID?.trim());
}

export function defaultStorageIdForDriver(driver: DriverId): string {
  if (driver === 'r2' || driver === 'local') return 'default-r2';
  if (driver === 'telegram') return 'default-telegram';
  return `default-${driver}`;
}

export function getDriverById(env: Env, id: DriverId): StorageDriver {
  if (id === 'r2' || id === 'local') return new R2Driver(env);
  if (id === 'telegram') return new TelegramDriver(env);
  throw new Error(`Driver '${id}' requires an instance context; use getDriverForInstanceId()`);
}

export async function instantiateDriverFromRow(
  env: Env,
  row: StorageInstanceRow,
  customFetch?: typeof fetch
): Promise<StorageDriverV2> {
  const effectiveType: DriverId =
    row.id === 'default-r2' && isTruthyEnv(env.LOCAL_STORAGE) ? 'local' : row.type;
  const entry = getDriverRegistryEntry(effectiveType);
  const defaultEnvMap: Record<string, string> = {};
  for (const s of entry.secretFields) {
    defaultEnvMap[s.field] = s.defaultEnvName;
  }
  const secrets = await resolveInstanceSecrets(env, row.id, row.secret_refs_json, defaultEnvMap);
  const config = parseInstanceConfig(row.config_json);
  return entry.create({
    env,
    instance: row,
    config,
    secrets,
    fetch: ((input: RequestInfo | URL, init?: RequestInit) => (customFetch ?? globalThis.fetch)(input, init)) as typeof fetch,
  });
}

export async function getDriverForInstanceId(
  env: Env,
  instanceId: string,
  customFetch?: typeof fetch
): Promise<StorageDriverV2> {
  let row = await getStorageInstanceRow(env.DB, instanceId);
  if (!row) {
    row = synthesizeBuiltinRow(env, instanceId);
  }
  if (!row) {
    throw new StorageQuotaError(503, 'STORAGE_INSTANCE_NOT_FOUND', `存储实例不存在：${instanceId}`);
  }
  return instantiateDriverFromRow(env, row, customFetch);
}

export async function getDriverForFile(
  env: Env,
  file: { driver: DriverId; storage_id?: string | null; storageId?: string | null },
  customFetch?: typeof fetch
): Promise<StorageDriverV2> {
  const sid = file.storage_id || file.storageId || defaultStorageIdForDriver(file.driver);
  return getDriverForInstanceId(env, sid, customFetch);
}

export interface RouteMatchContext {
  totalSize: number;
  mime?: string;
  fileName?: string;
  folderId?: string | null;
  country?: string | null;
}

export function matchesStorageRoute(rule: StorageRouteRule, ctx: RouteMatchContext): boolean {
  if (!rule.enabled) return false;
  const m = rule.match;
  if (typeof m.minSize === 'number' && ctx.totalSize < m.minSize) return false;
  if (typeof m.maxSize === 'number' && ctx.totalSize > m.maxSize) return false;
  if (m.folderId && m.folderId !== ctx.folderId) return false;
  if (m.mimePrefix && m.mimePrefix.length > 0) {
    const mime = (ctx.mime || 'application/octet-stream').toLowerCase();
    if (!m.mimePrefix.some((p) => mime.startsWith(p.toLowerCase()))) return false;
  }
  if (m.ext && m.ext.length > 0) {
    const lowerName = (ctx.fileName || '').toLowerCase();
    const matchedExt = m.ext.some((e) => {
      const normalized = e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`;
      return lowerName.endsWith(normalized);
    });
    if (!matchedExt) return false;
  }
  if (m.region && m.region !== 'any') {
    const isCn = (ctx.country || '').toUpperCase() === 'CN';
    if (m.region === 'cn' && !isCn) return false;
    if (m.region === 'overseas' && isCn) return false;
  }
  return true;
}

export async function checkInstanceWritable(
  env: Env,
  row: StorageInstanceRow,
  totalSize: number,
  usageMap: Map<string, { usedBytes: number; fileCount: number }>,
  r2Ctx: {
    usedBytes: number;
    classAMonth: number;
    softLimit: number;
    hardLimit: number;
    classALimit: number;
  },
  isExplicit: boolean
): Promise<{ ok: boolean; status?: 503 | 507; code?: string; reason?: string }> {
  if (row.enabled !== 1) {
    return { ok: false, status: 503, code: 'STORAGE_DISABLED', reason: `存储实例「${row.name}」已停用` };
  }
  if (row.read_only === 1) {
    return { ok: false, status: 503, code: 'STORAGE_READ_ONLY', reason: `存储实例「${row.name}」为只读状态` };
  }
  if (row.health_status === 'unhealthy') {
    return { ok: false, status: 503, code: 'STORAGE_UNHEALTHY', reason: `存储实例「${row.name}」健康检查异常` };
  }
  if (row.health_status === 'full') {
    return { ok: false, status: 507, code: 'STORAGE_FULL', reason: `存储实例「${row.name}」空间已满` };
  }

  const effectiveType: DriverId =
    row.id === 'default-r2' && isTruthyEnv(env.LOCAL_STORAGE) ? 'local' : row.type;
  const entry = DRIVER_REGISTRY[effectiveType];
  if (!entry) {
    return { ok: false, status: 503, code: 'DRIVER_UNSUPPORTED', reason: `不支持的驱动类型：${effectiveType}` };
  }

  if (row.max_file_bytes !== null && totalSize > row.max_file_bytes) {
    return {
      ok: false,
      status: 507,
      code: 'FILE_TOO_LARGE_FOR_STORAGE',
      reason: `文件超出「${row.name}」单文件大小上限`,
    };
  }
  if (entry.capabilities.maxObjectSize !== null && totalSize > entry.capabilities.maxObjectSize) {
    return {
      ok: false,
      status: 507,
      code: 'FILE_TOO_LARGE_FOR_DRIVER',
      reason: `文件超出驱动「${entry.label}」单对象上限`,
    };
  }

  // Builtin R2 & Telegram checks
  if (row.id === 'default-r2') {
    if (!isR2Configured(env)) {
      return { ok: false, status: 503, code: 'R2_NOT_CONFIGURED', reason: 'Cloudflare R2 存储驱动未配置' };
    }
    if (!isTruthyEnv(env.LOCAL_STORAGE)) {
      const limit = isExplicit ? r2Ctx.hardLimit : r2Ctx.softLimit;
      if (r2Ctx.usedBytes + totalSize > limit || r2Ctx.classAMonth >= r2Ctx.classALimit) {
        return {
          ok: false,
          status: 507,
          code: 'R2_QUOTA_EXCEEDED',
          reason: 'Cloudflare R2 已达免费额度上限，已拒绝写入以防超额扣费',
        };
      }
    }
    return { ok: true };
  }

  if (row.id === 'default-telegram') {
    if (!isTruthyEnv(env.TG_ENABLED) || !isTelegramConfigured(env)) {
      return {
        ok: false,
        status: 503,
        code: 'TELEGRAM_NOT_CONFIGURED',
        reason: 'Telegram 存储驱动未启用或未配置 TG_BOT_TOKEN / TG_CHANNEL_ID',
      };
    }
    return { ok: true };
  }

  // Custom instance capacity check
  const used = usageMap.get(row.id)?.usedBytes ?? row.used_bytes_cached ?? 0;
  const hardLimit = row.hard_limit_bytes ?? row.capacity_bytes;
  if (hardLimit !== null && used + totalSize > hardLimit) {
    return {
      ok: false,
      status: 507,
      code: 'STORAGE_QUOTA_EXCEEDED',
      reason: `存储实例「${row.name}」已达容量上限`,
    };
  }

  return { ok: true };
}

export interface RoutingContext {
  usageMap: Map<string, { usedBytes: number; fileCount: number }>;
  r2Ctx: {
    usedBytes: number;
    classAMonth: number;
    softLimit: number;
    hardLimit: number;
    classALimit: number;
  };
}

/** Loads usage + R2 quota context shared by routing and the public upload-options endpoint. */
export async function loadRoutingContext(env: Env): Promise<RoutingContext> {
  const [usageMap, r2Used, limits, monthly] = await Promise.all([
    getStorageUsageMap(env.DB),
    getR2UsedBytes(env.DB),
    getEffectiveR2Limits(env),
    getMonthlyQuota(env.DB),
  ]);
  return {
    usageMap,
    r2Ctx: {
      usedBytes: r2Used,
      classAMonth: monthly.r2ClassA,
      softLimit: limits.softLimitBytes,
      hardLimit: limits.hardLimitBytes,
      classALimit: parseIntEnv(env.R2_CLASS_A_LIMIT, 800_000),
    },
  };
}

export interface SelectUploadOptions {
  requested?: UploadDriverChoice | DriverId | 'auto';
  storageId?: string | null;
  /** Explicit routing rule chosen by the uploader (already authorized by enforceUploadChoice). */
  routeId?: string | null;
  totalSize: number;
  mime?: string;
  fileName?: string;
  folderId?: string | null;
  country?: string | null;
  customFetch?: typeof fetch;
}

/**
 * Selects a writable StorageDriverV2 for a new upload:
 *   1. Explicit storageId (highest priority)
 *   2. Explicit driver type (e.g. 'r2', 'telegram', 'github', ...)
 *   3. Ordered storage_routes matching size/mime/ext/folder/region
 *   4. Priority-ordered enabled writable instances (default-r2 -> default-telegram -> others)
 */
export async function selectUploadDriverV2(
  env: Env,
  opts: SelectUploadOptions
): Promise<StorageDriverV2> {
  const [rows, usageMap, routes, r2Used, limits, monthly] = await Promise.all([
    listStorageInstanceRows(env.DB),
    getStorageUsageMap(env.DB),
    listStorageRoutes(env.DB),
    getR2UsedBytes(env.DB),
    getEffectiveR2Limits(env),
    getMonthlyQuota(env.DB),
  ]);

  const r2Ctx = {
    usedBytes: r2Used,
    classAMonth: monthly.r2ClassA,
    softLimit: limits.softLimitBytes,
    hardLimit: limits.hardLimitBytes,
    classALimit: parseIntEnv(env.R2_CLASS_A_LIMIT, 800_000),
  };

  let effectiveRows = rows;
  if (effectiveRows.length === 0) {
    const builtins = [
      synthesizeBuiltinRow(env, 'default-r2'),
      synthesizeBuiltinRow(env, 'default-telegram'),
    ].filter((r): r is StorageInstanceRow => r !== null);
    effectiveRows = builtins;
  }
  const rowMap = new Map<string, StorageInstanceRow>(effectiveRows.map((row: StorageInstanceRow) => [row.id, row]));

  // 1. Explicit storageId
  if (opts.storageId) {
    const row = rowMap.get(opts.storageId);
    if (!row) {
      throw new StorageQuotaError(503, 'STORAGE_NOT_FOUND', '指定的存储实例不存在');
    }
    const chk = await checkInstanceWritable(env, row, opts.totalSize, usageMap, r2Ctx, true);
    if (!chk.ok) {
      throw new StorageQuotaError(
        chk.status || 503,
        chk.code || 'STORAGE_UNAVAILABLE',
        chk.reason || '指定存储实例不可写入'
      );
    }
    return instantiateDriverFromRow(env, row, opts.customFetch);
  }

  // 1b. Explicit routing rule chosen by the uploader: try its targets in order.
  if (opts.routeId) {
    const rule = routes.find((r) => r.id === opts.routeId);
    if (!rule || !rule.enabled) {
      throw new StorageQuotaError(503, 'ROUTE_NOT_FOUND', '所选路由规则不存在或已停用');
    }
    let lastRuleFail: { reason?: string; code?: string; status?: 503 | 507 } = {};
    for (const targetId of rule.targetInstanceIds) {
      const targetRow = rowMap.get(targetId);
      if (!targetRow) continue;
      const chk = await checkInstanceWritable(env, targetRow, opts.totalSize, usageMap, r2Ctx, true);
      if (chk.ok) {
        return instantiateDriverFromRow(env, targetRow, opts.customFetch);
      }
      lastRuleFail = chk;
    }
    throw new StorageQuotaError(
      lastRuleFail.status || 507,
      lastRuleFail.code || 'ROUTE_TARGETS_UNAVAILABLE',
      lastRuleFail.reason || '所选路由规则的目标存储当前均不可写入'
    );
  }

  // 2. Explicit driver type
  if (opts.requested && opts.requested !== 'auto') {
    const targetType = opts.requested === 'local' ? 'r2' : opts.requested;
    const candidates = effectiveRows.filter(
      (row: StorageInstanceRow) => row.type === opts.requested || (targetType === 'r2' && row.id === 'default-r2')
    );
    if (candidates.length === 0) {
      throw new StorageQuotaError(
        503,
        'STORAGE_NOT_FOUND',
        `未找到类型为 ${opts.requested} 的存储实例`
      );
    }
    let lastFail: { reason?: string; code?: string; status?: 503 | 507 } = {};
    for (const row of candidates) {
      const chk = await checkInstanceWritable(env, row, opts.totalSize, usageMap, r2Ctx, true);
      if (chk.ok) {
        return instantiateDriverFromRow(env, row, opts.customFetch);
      }
      lastFail = chk;
    }
    throw new StorageQuotaError(
      lastFail.status || 503,
      lastFail.code || 'STORAGE_UNAVAILABLE',
      lastFail.reason || `存储驱动 ${opts.requested} 当前不可用`
    );
  }

  // 3. Ordered routing rules
  const routeCtx: RouteMatchContext = {
    totalSize: opts.totalSize,
    mime: opts.mime,
    fileName: opts.fileName,
    folderId: opts.folderId,
    country: opts.country,
  };
  for (const rule of routes) {
    if (!rule.enabled) continue;
    if (!matchesStorageRoute(rule, routeCtx)) continue;
    for (const targetId of rule.targetInstanceIds) {
      const targetRow = rowMap.get(targetId);
      if (!targetRow) continue;
      const chk = await checkInstanceWritable(env, targetRow, opts.totalSize, usageMap, r2Ctx, false);
      if (chk.ok) {
        return instantiateDriverFromRow(env, targetRow, opts.customFetch);
      }
    }
  }

  // 4. Priority-ordered fallback across all enabled writable instances
  let lastFail: { reason?: string; code?: string; status?: 503 | 507 } = {};
  for (const row of effectiveRows) {
    const chk = await checkInstanceWritable(env, row, opts.totalSize, usageMap, r2Ctx, false);
    if (chk.ok) {
      return instantiateDriverFromRow(env, row, opts.customFetch);
    }
    lastFail = chk;
  }

  throw new StorageQuotaError(
    lastFail.status || 507,
    lastFail.code || 'NO_WRITABLE_STORAGE',
    lastFail.reason || '所有存储驱动当前均不可写入，请检查存储配置或额度'
  );
}
