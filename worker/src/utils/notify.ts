import { DEFAULT_ALERT_CONFIG, type AlertConfig, type QuotaStatus } from '@shared/types';
import { parseTelegramBotPool } from '../drivers/telegram';
import type { Env } from '../env';
import { buildQuotaStatus, getSetting, setSetting } from './quota';

function utcDateKey(d = new Date()): string {
  return d.toISOString().slice(0, 10);
}
function utcMonthKey(d = new Date()): string {
  return d.toISOString().slice(0, 7);
}

export async function getAlertConfig(db: D1Database, env?: Env): Promise<AlertConfig> {
  const saved = await getSetting<Partial<AlertConfig> | null>(db, 'alert_config', null);
  const fallbackChatId = env?.TG_NOTIFY_CHAT_ID?.trim() || '';
  if (!saved || typeof saved !== 'object') {
    return {
      ...DEFAULT_ALERT_CONFIG,
      chatId: fallbackChatId,
    };
  }
  return sanitizeAlertConfig(saved, {
    ...DEFAULT_ALERT_CONFIG,
    chatId: fallbackChatId,
  });
}

export function sanitizeAlertConfig(
  input: Partial<AlertConfig>,
  current: AlertConfig = DEFAULT_ALERT_CONFIG
): AlertConfig {
  const warn =
    typeof input.quotaWarningPercent === 'number' && Number.isFinite(input.quotaWarningPercent)
      ? Math.max(50, Math.min(98, Math.floor(input.quotaWarningPercent)))
      : current.quotaWarningPercent;
  const critRaw =
    typeof input.quotaCriticalPercent === 'number' && Number.isFinite(input.quotaCriticalPercent)
      ? Math.max(55, Math.min(100, Math.floor(input.quotaCriticalPercent)))
      : current.quotaCriticalPercent;
  const crit = Math.max(warn + 1, Math.min(100, critRaw));
  return {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : current.enabled,
    chatId: typeof input.chatId === 'string' ? input.chatId.trim().slice(0, 64) : current.chatId,
    quotaWarningPercent: warn,
    quotaCriticalPercent: crit,
    notifyLoginFailure:
      typeof input.notifyLoginFailure === 'boolean'
        ? input.notifyLoginFailure
        : current.notifyLoginFailure,
    notifyBackupFailure:
      typeof input.notifyBackupFailure === 'boolean'
        ? input.notifyBackupFailure
        : current.notifyBackupFailure,
  };
}

export async function saveAlertConfig(
  db: D1Database,
  patch: Partial<AlertConfig>,
  env?: Env
): Promise<AlertConfig> {
  const current = await getAlertConfig(db, env);
  const next = sanitizeAlertConfig(patch, current);
  await setSetting(db, 'alert_config', next);
  return next;
}

export function resolveTelegramApiBase(env: Env): string {
  const custom = env.TG_API_BASE?.trim();
  if (custom) return custom.replace(/\/+$/, '');
  return 'https://api.telegram.org';
}

export function resolveNotifyChatId(env: Env, config: AlertConfig): string | null {
  const chatId = config.chatId?.trim() || env.TG_NOTIFY_CHAT_ID?.trim() || env.TG_CHANNEL_ID?.trim();
  return chatId || null;
}

export async function sendTelegramAlertMessage(
  env: Env,
  chatId: string,
  text: string
): Promise<{ ok: boolean; error?: string }> {
  const pool = parseTelegramBotPool(env);
  const botToken = pool[0]?.token;
  if (!botToken) {
    return { ok: false, error: '未配置 TG_BOT_TOKEN，无法发送 Telegram 通知' };
  }
  const base = resolveTelegramApiBase(env);
  const url = `${base}/bot${botToken}/sendMessage`;
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        disable_web_page_preview: true,
      }),
    });
    const data = (await resp.json().catch(() => null)) as {
      ok?: boolean;
      description?: string;
    } | null;
    if (!resp.ok || !data?.ok) {
      return {
        ok: false,
        error: data?.description || `Telegram API 返回 HTTP ${resp.status}`,
      };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : '发送通知请求失败',
    };
  }
}

/**
 * Send a deduplicated notification. Returns true if sent, false if skipped (already sent or disabled).
 */
export async function sendDedupedAlert(
  env: Env,
  params: {
    dedupKey: string;
    category: string;
    text: string;
    chatId?: string;
  }
): Promise<{ sent: boolean; skipped?: boolean; error?: string }> {
  const config = await getAlertConfig(env.DB, env);
  if (!config.enabled) {
    return { sent: false, skipped: true };
  }
  const chatId = params.chatId || resolveNotifyChatId(env, config);
  if (!chatId) {
    return { sent: false, error: '未配置通知 Chat ID 或 TG_CHANNEL_ID' };
  }

  // Check dedup first before calling Telegram API
  const existing = await env.DB.prepare(
    'SELECT dedup_key FROM alert_notifications WHERE dedup_key = ?'
  )
    .bind(params.dedupKey)
    .first<{ dedup_key: string }>();

  if (existing) {
    return { sent: false, skipped: true };
  }

  const res = await sendTelegramAlertMessage(env, chatId, params.text);
  if (!res.ok) {
    return { sent: false, error: res.error };
  }

  await env.DB.prepare(
    `INSERT OR IGNORE INTO alert_notifications (dedup_key, category, sent_at, message)
     VALUES (?, ?, ?, ?)`
  )
    .bind(params.dedupKey, params.category, Date.now(), params.text.slice(0, 500))
    .run();

  return { sent: true };
}

const METRIC_LABELS: Record<
  keyof QuotaStatus['metrics'],
  { label: string; period: 'day' | 'month' }
> = {
  workerRequestsToday: { label: 'Worker 今日请求数', period: 'day' },
  d1WritesToday: { label: 'D1 今日写入次数', period: 'day' },
  r2StorageBytes: { label: 'R2 存储空间', period: 'month' },
  r2ClassAMonth: { label: 'R2 本月 Class A 写入', period: 'month' },
  r2ClassBMonth: { label: 'R2 本月 Class B 读取', period: 'month' },
  cdnEgressMonth: { label: 'CDN 本月出站流量', period: 'month' },
};

export async function checkAndNotifyQuotas(
  env: Env,
  precomputedStatus?: QuotaStatus
): Promise<{ checked: number; sent: number }> {
  const config = await getAlertConfig(env.DB, env);
  if (!config.enabled) {
    return { checked: 0, sent: 0 };
  }
  const status = precomputedStatus ?? (await buildQuotaStatus(env));
  const dayKey = utcDateKey();
  const monthKey = utcMonthKey();
  let sent = 0;
  let checked = 0;

  const entries = Object.entries(status.metrics) as Array<
    [keyof QuotaStatus['metrics'], QuotaStatus['metrics'][keyof QuotaStatus['metrics']]]
  >;

  for (const [key, metric] of entries) {
    checked++;
    if (metric.hardLimit <= 0) continue;
    const pct = Math.round((metric.used / metric.hardLimit) * 100);
    const meta = METRIC_LABELS[key];
    const periodKey = meta.period === 'day' ? dayKey : monthKey;

    let threshold: number | null = null;
    let level = '';
    if (pct >= config.quotaCriticalPercent) {
      threshold = config.quotaCriticalPercent;
      level = '严重告警';
    } else if (pct >= config.quotaWarningPercent) {
      threshold = config.quotaWarningPercent;
      level = '配额预警';
    }
    if (threshold === null) continue;

    const dedupKey = `quota:${key}:${threshold}:${periodKey}`;
    const text =
      `⚠️ [OpenDrive ${level}]\n` +
      `指标: ${meta.label}\n` +
      `当前用量: ${pct}% (${metric.used} / ${metric.hardLimit})\n` +
      `周期: ${periodKey}`;

    const res = await sendDedupedAlert(env, {
      dedupKey,
      category: 'quota',
      text,
    });
    if (res.sent) sent++;
  }

  return { checked, sent };
}

export async function notifyLoginLockout(env: Env, ip: string): Promise<void> {
  const config = await getAlertConfig(env.DB, env);
  if (!config.enabled || !config.notifyLoginFailure) return;
  const hourBucket = Math.floor(Date.now() / 3_600_000);
  await sendDedupedAlert(env, {
    dedupKey: `login_lockout:${ip}:${hourBucket}`,
    category: 'security',
    text:
      `🚨 [OpenDrive 安全告警]\n` +
      `管理员登录连续失败并触发锁定\n` +
      `来源 IP: ${ip}\n` +
      `时间: ${new Date().toISOString()}`,
  });
}

export async function notifyBackupFailure(env: Env, errorMessage: string): Promise<void> {
  const config = await getAlertConfig(env.DB, env);
  if (!config.enabled || !config.notifyBackupFailure) return;
  const dayKey = utcDateKey();
  await sendDedupedAlert(env, {
    dedupKey: `backup_fail:${dayKey}`,
    category: 'backup',
    text:
      `❌ [OpenDrive 备份失败]\n` +
      `日期: ${dayKey}\n` +
      `错误: ${errorMessage.slice(0, 300)}`,
  });
}

export async function sendTestNotification(
  env: Env,
  overrideChatId?: string
): Promise<{ ok: boolean; chatId?: string; error?: string }> {
  const config = await getAlertConfig(env.DB, env);
  const chatId = overrideChatId?.trim() || resolveNotifyChatId(env, config);
  if (!chatId) {
    return { ok: false, error: '请先配置通知 Chat ID 或 TG_CHANNEL_ID' };
  }
  const text =
    `✅ [OpenDrive 测试通知]\n` +
    `Telegram 告警通道已连通\n` +
    `时间: ${new Date().toISOString()}`;
  const res = await sendTelegramAlertMessage(env, chatId, text);
  return { ok: res.ok, chatId, error: res.error };
}
