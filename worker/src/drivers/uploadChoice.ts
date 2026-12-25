import type { DriverId, StorageRouteRule, UploadDriverChoice } from '@shared/types';
import type { Env } from '../env';
import { getSetting, setSetting } from '../utils/quota';
import {
  getStorageUsageMap,
  listStorageInstanceRows,
  listStorageRoutes,
  synthesizeBuiltinRow,
} from './store';
import { checkInstanceWritable, loadRoutingContext, type RoutingContext } from './router';
import type { StorageInstanceRow } from './types';

export const UPLOAD_CHOICE_SETTINGS_KEY = 'upload_choice_settings';

export interface UploadChoiceSettings {
  /** 允许上传时选择路由规则 */
  allowRuleSelection: boolean;
  /** 允许上传时选择存储驱动器 */
  allowDriverSelection: boolean;
  /** 默认选项：'auto' | 'rule:<id>' | 'storage:<id>' */
  defaultChoice: string;
}

export const DEFAULT_UPLOAD_CHOICE_SETTINGS: UploadChoiceSettings = {
  allowRuleSelection: false,
  allowDriverSelection: false,
  defaultChoice: 'auto',
};

export async function getUploadChoiceSettings(db: D1Database): Promise<UploadChoiceSettings> {
  const raw = await getSetting<Partial<UploadChoiceSettings> | null>(db, UPLOAD_CHOICE_SETTINGS_KEY, null);
  return {
    allowRuleSelection: raw?.allowRuleSelection === true,
    allowDriverSelection: raw?.allowDriverSelection === true,
    defaultChoice:
      typeof raw?.defaultChoice === 'string' && /^(auto|rule:[A-Za-z0-9_-]{1,80}|storage:[A-Za-z0-9_-]{1,80})$/.test(raw.defaultChoice)
        ? raw.defaultChoice
        : 'auto',
  };
}

export async function setUploadChoiceSettings(
  db: D1Database,
  next: UploadChoiceSettings
): Promise<void> {
  await setSetting(db, UPLOAD_CHOICE_SETTINGS_KEY, next);
}

export class UploadChoiceError extends Error {
  constructor(
    public readonly status: 400 | 403,
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'UploadChoiceError';
  }
}

export type ResolvedUploadChoice =
  | { kind: 'auto' }
  | { kind: 'storage'; storageId: string }
  | { kind: 'rule'; ruleId: string }
  | { kind: 'driverType'; driver: string };

export interface UploadChoiceInput {
  driver?: unknown;
  storageId?: unknown;
  routeId?: unknown;
  uploadChoice?: unknown;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

/**
 * Normalizes the request fields into a single choice. Precedence:
 * uploadChoice > routeId > storageId > legacy driver.
 */
export function parseUploadChoice(input: UploadChoiceInput): ResolvedUploadChoice {
  const uc = str(input.uploadChoice);
  if (uc) {
    if (uc === 'auto') return { kind: 'auto' };
    if (uc.startsWith('rule:')) return { kind: 'rule', ruleId: uc.slice(5) };
    if (uc.startsWith('storage:')) return { kind: 'storage', storageId: uc.slice(8) };
    if (uc.startsWith('driver:')) return { kind: 'driverType', driver: uc.slice(7) };
    return { kind: 'driverType', driver: uc };
  }
  const routeId = str(input.routeId);
  if (routeId) return { kind: 'rule', ruleId: routeId };
  const storageId = str(input.storageId);
  if (storageId) return { kind: 'storage', storageId: storageId };
  const driver = str(input.driver);
  if (!driver || driver === 'auto') return { kind: 'auto' };
  if (driver.startsWith('rule:')) return { kind: 'rule', ruleId: driver.slice(5) };
  if (driver.startsWith('storage:')) return { kind: 'storage', storageId: driver.slice(8) };
  return { kind: 'driverType', driver };
}

export interface SelectableInstanceRow extends StorageInstanceRow {
  frontend_selectable?: number | null;
  frontend_label?: string | null;
}

export interface SelectableRouteRule extends StorageRouteRule {
  frontendSelectable?: boolean;
  frontendLabel?: string;
  frontendDescription?: string;
}

async function loadInstances(env: Env): Promise<SelectableInstanceRow[]> {
  const rows = (await listStorageInstanceRows(env.DB)) as SelectableInstanceRow[];
  if (rows.length > 0) return rows;
  return [
    synthesizeBuiltinRow(env, 'default-r2'),
    synthesizeBuiltinRow(env, 'default-telegram'),
  ].filter((r): r is StorageInstanceRow => r !== null) as SelectableInstanceRow[];
}

/** Lists routes including the frontend-selectable columns (falls back when 0006 not applied). */
export async function listSelectableRoutes(db: D1Database): Promise<SelectableRouteRule[]> {
  const base = await listStorageRoutes(db);
  try {
    const res = await db
      .prepare('SELECT id, frontend_selectable, frontend_label, frontend_description FROM storage_routes')
      .all<{ id: string; frontend_selectable: number | null; frontend_label: string | null; frontend_description: string | null }>();
    const extra = new Map((res.results ?? []).map((r) => [r.id, r]));
    return base.map((r) => {
      const e = extra.get(r.id);
      return {
        ...r,
        frontendSelectable: e?.frontend_selectable === 1,
        frontendLabel: e?.frontend_label ?? undefined,
        frontendDescription: e?.frontend_description ?? undefined,
      };
    });
  } catch {
    return base.map((r) => ({ ...r, frontendSelectable: false }));
  }
}

function instanceLabel(row: SelectableInstanceRow): string {
  return (row.frontend_label && row.frontend_label.trim()) || row.name;
}

function ruleLabel(rule: SelectableRouteRule): string {
  return (rule.frontendLabel && rule.frontendLabel.trim()) || rule.name || `规则 ${rule.position}`;
}

function legacyStorageIdForDriver(driver: string): string | null {
  if (driver === 'r2' || driver === 'local') return 'default-r2';
  if (driver === 'telegram') return 'default-telegram';
  return null;
}

export interface EnforcedChoice {
  storageId?: string;
  routeId?: string;
  requested?: UploadDriverChoice;
}

/**
 * Server-side enforcement of a client upload choice.
 * - 'auto' (or absent) always allowed -> automatic routing.
 * - Explicit storage / legacy driver type requires allowDriverSelection and the instance marked frontend-selectable.
 * - Explicit rule requires allowRuleSelection and the rule marked frontend-selectable (and enabled).
 * Driver constraints (size, quota, health) are still applied afterwards by selectUploadDriverV2.
 */
export async function enforceUploadChoice(env: Env, input: UploadChoiceInput): Promise<EnforcedChoice> {
  const choice = parseUploadChoice(input);
  if (choice.kind === 'auto') return { requested: 'auto' };

  const settings = await getUploadChoiceSettings(env.DB);

  if (choice.kind === 'rule') {
    if (!settings.allowRuleSelection) {
      throw new UploadChoiceError(403, 'UPLOAD_CHOICE_DISABLED', '管理员未开启「允许上传时选择路由规则」，请使用自动分流');
    }
    const routes = await listSelectableRoutes(env.DB);
    const rule = routes.find((r) => r.id === choice.ruleId);
    if (!rule || !rule.frontendSelectable || !rule.enabled) {
      throw new UploadChoiceError(403, 'UPLOAD_CHOICE_NOT_ALLOWED', '所选路由规则不存在或未开放前端选择');
    }
    return { routeId: rule.id, requested: 'auto' };
  }

  if (!settings.allowDriverSelection) {
    throw new UploadChoiceError(403, 'UPLOAD_CHOICE_DISABLED', '管理员未开启「允许上传时选择存储驱动器」，请使用自动分流');
  }
  const instances = await loadInstances(env);

  if (choice.kind === 'storage') {
    const row = instances.find((r) => r.id === choice.storageId);
    if (!row || row.frontend_selectable !== 1) {
      throw new UploadChoiceError(403, 'UPLOAD_CHOICE_NOT_ALLOWED', '所选存储驱动器不存在或未开放前端选择');
    }
    return { storageId: row.id };
  }

  // Legacy driver type ('r2' | 'telegram' | ...)
  const legacyId = legacyStorageIdForDriver(choice.driver);
  const candidates = legacyId
    ? instances.filter((r) => r.id === legacyId)
    : instances.filter((r) => r.type === choice.driver);
  if (candidates.length === 0) {
    throw new UploadChoiceError(400, 'UPLOAD_CHOICE_INVALID', `未知的存储驱动：${choice.driver}`);
  }
  const selectable = candidates.filter((r) => r.frontend_selectable === 1);
  if (selectable.length === 0) {
    throw new UploadChoiceError(403, 'UPLOAD_CHOICE_NOT_ALLOWED', `存储驱动「${choice.driver}」未开放前端选择`);
  }
  if (legacyId) return { storageId: legacyId };
  return { requested: choice.driver as UploadDriverChoice, storageId: selectable.length === 1 ? selectable[0]!.id : undefined };
}

export interface PublicUploadOption {
  value: string;
  kind: 'rule' | 'storage';
  id: string;
  label: string;
  description?: string;
  available: boolean;
  reason?: string;
  maxFileBytes?: number | null;
  driverType?: DriverId;
}

export interface PublicUploadOptions {
  allowRuleSelection: boolean;
  allowDriverSelection: boolean;
  defaultChoice: string;
  options: PublicUploadOption[];
}

async function availability(
  env: Env,
  row: StorageInstanceRow,
  ctx: RoutingContext
): Promise<{ available: boolean; reason?: string }> {
  const chk = await checkInstanceWritable(env, row, 0, ctx.usageMap, ctx.r2Ctx, true);
  if (chk.ok) return { available: true };
  return { available: false, reason: chk.reason || '当前不可写入' };
}

/** Public, credential-free list of options the uploader may pick. */
export async function buildPublicUploadOptions(env: Env): Promise<PublicUploadOptions> {
  const settings = await getUploadChoiceSettings(env.DB);
  const options: PublicUploadOption[] = [];
  if (!settings.allowRuleSelection && !settings.allowDriverSelection) {
    return { ...settings, defaultChoice: 'auto', options };
  }
  const [instances, routes, ctx] = await Promise.all([
    loadInstances(env),
    listSelectableRoutes(env.DB),
    loadRoutingContext(env),
  ]);
  const byId = new Map(instances.map((r) => [r.id, r]));

  if (settings.allowRuleSelection) {
    for (const rule of routes) {
      if (!rule.enabled || !rule.frontendSelectable) continue;
      let avail: { available: boolean; reason?: string } = { available: false, reason: '规则目标存储均不可用' };
      for (const tid of rule.targetInstanceIds) {
        const row = byId.get(tid);
        if (!row) continue;
        const a = await availability(env, row, ctx);
        if (a.available) {
          avail = a;
          break;
        }
        avail = a;
      }
      options.push({
        value: `rule:${rule.id}`,
        kind: 'rule',
        id: rule.id,
        label: ruleLabel(rule),
        ...(rule.frontendDescription ? { description: rule.frontendDescription } : {}),
        available: avail.available,
        ...(avail.available ? {} : { reason: avail.reason }),
      });
    }
  }

  if (settings.allowDriverSelection) {
    for (const row of instances) {
      if (row.frontend_selectable !== 1) continue;
      const a = await availability(env, row, ctx);
      options.push({
        value: `storage:${row.id}`,
        kind: 'storage',
        id: row.id,
        label: instanceLabel(row),
        driverType: row.type,
        maxFileBytes: row.max_file_bytes,
        available: a.available,
        ...(a.available ? {} : { reason: a.reason }),
      });
    }
  }

  const defaultChoice = options.some((o) => o.value === settings.defaultChoice) ? settings.defaultChoice : 'auto';
  return { ...settings, defaultChoice, options };
}
