import type { R2DownloadMode } from '@shared/types';

export interface Env {
  DB: D1Database;
  R2_BUCKET: R2Bucket;

  // Non-sensitive vars
  APP_ORIGIN: string;
  DEFAULT_DL_ORIGIN: string;
  R2_DOWNLOAD_MODE: R2DownloadMode;
  R2_BUCKET_NAME: string;
  R2_SOFT_LIMIT_BYTES: string;
  R2_HARD_LIMIT_BYTES: string;
  R2_CLASS_A_LIMIT: string;
  R2_CLASS_B_LIMIT: string;
  WORKER_DAILY_SOFT_LIMIT: string;
  WORKER_DAILY_HARD_LIMIT: string;
  TG_ENABLED: string;
  TG_CHANNEL_ID: string;
  LOCAL_STORAGE?: string;
  SELFHOST_MODE?: string;
  OFFLINE_ALLOW_PRIVATE_HOSTS?: string;
  WEBAUTHN_RP_ID?: string;
  WEBAUTHN_ORIGIN?: string;
  TG_NOTIFY_CHAT_ID?: string;
  TG_API_BASE?: string;

  // Optional test-only API base URL overrides for mock servers
  GITHUB_API_BASE?: string;
  GITHUB_UPLOADS_BASE?: string;
  HF_API_BASE?: string;
  MODELSCOPE_API_BASE?: string;
  FEISHU_API_BASE?: string;

  // Secrets (injected via `wrangler secret put` or selfhost .env)
  ADMIN_PASSWORD_HASH: string;
  SESSION_SECRET: string;
  STORAGE_ENC_KEY?: string;
  STORAGE_ENC_KEY_PREV?: string;
  DOWNLOAD_SIGN_SECRET: string;
  R2_ACCOUNT_ID?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  TG_BOT_TOKEN?: string;
  TG_BOT_TOKENS?: string;

  // Optional new storage driver secrets (referenced by env name in storage_instances)
  GITHUB_DRIVE_TOKEN?: string;
  HF_TOKEN?: string;
  MODELSCOPE_TOKEN?: string;
  FEISHU_APP_ID?: string;
  FEISHU_APP_SECRET?: string;

  // Allow dynamic env-var references for user-defined storage instances
  [key: string]: unknown;
}

export function parseIntEnv(val: string | undefined, fallback: number): number {
  if (!val) return fallback;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

export function isTruthyEnv(val: string | undefined): boolean {
  if (!val) return false;
  return val === 'true' || val === '1' || val === 'yes';
}
