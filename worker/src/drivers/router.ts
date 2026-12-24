import type { DriverId, UploadDriverChoice } from '@shared/types';
import type { Env } from '../env';
import { isTruthyEnv, parseIntEnv } from '../env';
import { getEffectiveR2Limits, getMonthlyQuota, getR2UsedBytes } from '../utils/quota';
import { R2Driver } from './r2';
import { parseTelegramBotPool, TelegramDriver } from './telegram';
import type { StorageDriver } from './types';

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
 * Pure routing decision function (unit-testable without D1/Env).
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

export function getDriverById(env: Env, id: DriverId): StorageDriver {
  if (id === 'r2') return new R2Driver(env);
  if (id === 'telegram') return new TelegramDriver(env);
  throw new Error(`Driver '${id}' is not enabled in v1.0`);
}

export async function selectUploadDriver(
  env: Env,
  requested: UploadDriverChoice,
  totalSize: number
): Promise<StorageDriver> {
  const [r2UsedBytes, monthly, r2Limits] = await Promise.all([
    getR2UsedBytes(env.DB),
    getMonthlyQuota(env.DB),
    getEffectiveR2Limits(env),
  ]);

  const driverId = decideUploadDriver({
    requested,
    totalSize,
    r2UsedBytes,
    r2ClassAMonth: monthly.r2ClassA,
    r2SoftLimitBytes: r2Limits.softLimitBytes,
    r2HardLimitBytes: r2Limits.hardLimitBytes,
    r2ClassALimit: parseIntEnv(env.R2_CLASS_A_LIMIT, 800_000),
    r2Configured: isR2Configured(env),
    tgEnabled: isTruthyEnv(env.TG_ENABLED),
    tgConfigured: isTelegramConfigured(env),
  });

  return getDriverById(env, driverId);
}
