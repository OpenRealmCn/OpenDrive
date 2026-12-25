import type { DriverId, StorageRouteMatch } from '@shared/types';
import { Hono } from 'hono';
import { DRIVER_REGISTRY, listDriverTypeMetas } from '../drivers/registry';
import { getDriverForInstanceId } from '../drivers/router';
import {
  deleteStorageInstance,
  getStorageInstanceRow,
  getStorageUsageMap,
  listStorageInstanceRows,
  listStorageRoutes,
  replaceStorageRoutes,
  saveStorageInstance,
  toPublicStorageInstance,
  updateInstanceHealth,
  type SecretInputSpec,
} from '../drivers/store';
import type { Env } from '../env';
import { isTruthyEnv } from '../env';
import { requireAdmin } from '../middleware/auth';
import {
  getUploadChoiceSettings,
  listSelectableRoutes,
  setUploadChoiceSettings,
} from '../drivers/uploadChoice';
import { audit } from '../utils/audit';
import { jsonError, jsonOk } from '../utils/range';


function validateDriverConfigFields(
  type: DriverId,
  config: Record<string, unknown> | undefined
): Record<string, string> {
  const entry = DRIVER_REGISTRY[type];
  if (!entry) return { type: '不支持的驱动类型' };
  const errors: Record<string, string> = {};
  const cfg = config ?? {};
  for (const field of entry.configSchema) {
    if (!field.required) continue;
    const raw = cfg[field.key];
    const str = typeof raw === 'string' ? raw.trim() : raw === undefined || raw === null ? '' : String(raw).trim();
    if (!str) {
      errors[field.key] = `${field.label}不能为空`;
    }
  }
  return errors;
}

export const storageAdminRoutes = new Hono<{ Bindings: Env }>();

storageAdminRoutes.use('*', requireAdmin);

/**
 * GET /api/admin/storages/types
 * Lists all registered driver types with risk verdicts, config schemas, and secret specs.
 */
storageAdminRoutes.get('/types', (c) => {
  const isSelfhost = isTruthyEnv(c.env.SELFHOST_MODE) || isTruthyEnv(c.env.LOCAL_STORAGE);
  return jsonOk(c, { types: listDriverTypeMetas(isSelfhost) });
});

/**
 * GET /api/admin/storages
 * Lists all storage instances with masked secret status, live usage, and health.
 */
storageAdminRoutes.get('/', async (c) => {
  const [rows, usageMap, routes] = await Promise.all([
    listStorageInstanceRows(c.env.DB),
    getStorageUsageMap(c.env.DB),
    listStorageRoutes(c.env.DB),
  ]);
  const instances = await Promise.all(
    rows.map((r) => toPublicStorageInstance(c.env, r, usageMap))
  );
  return jsonOk(c, { instances, routes });
});

/**
 * POST /api/admin/storages
 * Creates a new storage driver instance.
 */
storageAdminRoutes.post('/', async (c) => {
  const body = await c.req
    .json<{
      id?: string;
      type: DriverId;
      name: string;
      enabled?: boolean;
      readOnly?: boolean;
      priority?: number;
      config?: Record<string, unknown>;
      secrets?: Record<string, SecretInputSpec>;
      capacityBytes?: number | null;
      hardLimitBytes?: number | null;
      maxFileBytes?: number | null;
    }>()
    .catch(() => null);

  if (!body || !body.type || !DRIVER_REGISTRY[body.type]) {
    return jsonError(c, 'INVALID_DRIVER_TYPE', '不支持的存储驱动类型', 400);
  }
  const name = (body.name || '').trim();
  if (!name || name.length > 80) {
    return jsonError(c, 'INVALID_NAME', '实例名称不能为空且不超过 80 字', 400);
  }
  if (body.id && !/^[a-zA-Z0-9_-]{2,64}$/.test(body.id)) {
    return jsonError(c, 'INVALID_ID', '实例 ID 仅支持字母、数字、下划线和连字符', 400);
  }
  if (body.id) {
    const existing = await getStorageInstanceRow(c.env.DB, body.id);
    if (existing) {
      return jsonError(c, 'INSTANCE_EXISTS', '该存储实例 ID 已存在', 409);
    }
  }

  const fieldErrors = validateDriverConfigFields(body.type, body.config);
  if (Object.keys(fieldErrors).length > 0) {
    return c.json(
      {
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: Object.values(fieldErrors).join('；'),
          fields: fieldErrors,
        },
      },
      400
    );
  }

  const row = await saveStorageInstance(c.env, {
    id: body.id,
    type: body.type,
    name,
    enabled: body.enabled ?? true,
    readOnly: body.readOnly ?? false,
    priority: typeof body.priority === 'number' ? Math.floor(body.priority) : 100,
    config: body.config ?? {},
    secrets: body.secrets,
    capacityBytes: body.capacityBytes ?? null,
    hardLimitBytes: body.hardLimitBytes ?? null,
    maxFileBytes: body.maxFileBytes ?? null,
  });

  await audit(c, 'storage.create', row.id, { type: row.type, name: row.name });
  const usageMap = await getStorageUsageMap(c.env.DB);
  return jsonOk(c, { instance: await toPublicStorageInstance(c.env, row, usageMap) }, 201);
});

/**
 * PATCH /api/admin/storages/:id
 * Updates an existing storage instance (never echoes secret values).
 */
storageAdminRoutes.patch('/:id', async (c) => {
  const id = c.req.param('id');
  const existing = await getStorageInstanceRow(c.env.DB, id);
  if (!existing) {
    return jsonError(c, 'NOT_FOUND', '存储实例不存在', 404);
  }

  const body = await c.req
    .json<{
      name?: string;
      enabled?: boolean;
      readOnly?: boolean;
      priority?: number;
      config?: Record<string, unknown>;
      secrets?: Record<string, SecretInputSpec>;
      capacityBytes?: number | null;
      hardLimitBytes?: number | null;
      maxFileBytes?: number | null;
    }>()
    .catch(() => null);

  if (!body) {
    return jsonError(c, 'INVALID_INPUT', '无效的请求参数', 400);
  }

  const name = body.name !== undefined ? body.name.trim() : existing.name;
  if (!name || name.length > 80) {
    return jsonError(c, 'INVALID_NAME', '实例名称不能为空且不超过 80 字', 400);
  }

  if (body.config !== undefined && existing.id !== 'default-r2' && existing.id !== 'default-telegram') {
    const fieldErrors = validateDriverConfigFields(existing.type, body.config);
    if (Object.keys(fieldErrors).length > 0) {
      return c.json(
        {
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: Object.values(fieldErrors).join('；'),
            fields: fieldErrors,
          },
        },
        400
      );
    }
  }

  const row = await saveStorageInstance(c.env, {
    id,
    type: existing.type,
    name,
    enabled: body.enabled,
    readOnly: body.readOnly,
    priority: typeof body.priority === 'number' ? Math.floor(body.priority) : undefined,
    config: body.config,
    secrets: body.secrets,
    capacityBytes: body.capacityBytes,
    hardLimitBytes: body.hardLimitBytes,
    maxFileBytes: body.maxFileBytes,
  });

  await audit(c, 'storage.update', row.id, {
    type: row.type,
    enabled: row.enabled === 1,
    readOnly: row.read_only === 1,
    priority: row.priority,
  });

  const usageMap = await getStorageUsageMap(c.env.DB);
  return jsonOk(c, { instance: await toPublicStorageInstance(c.env, row, usageMap) });
});

/**
 * DELETE /api/admin/storages/:id
 * Deletes a non-builtin storage instance that has no active files.
 */
storageAdminRoutes.delete('/:id', async (c) => {
  const id = c.req.param('id');
  const res = await deleteStorageInstance(c.env.DB, id);
  if (!res.deleted) {
    return jsonError(c, 'CANNOT_DELETE', res.reason || '无法删除该存储实例', 409);
  }
  await audit(c, 'storage.delete', id);
  return jsonOk(c, { deleted: true, id });
});

/**
 * POST /api/admin/storages/:id/test
 * Runs healthCheck() + reportQuota() on the instance and persists health status.
 */
storageAdminRoutes.post('/:id/test', async (c) => {
  const id = c.req.param('id');
  const existing = await getStorageInstanceRow(c.env.DB, id);
  if (!existing) {
    return jsonError(c, 'NOT_FOUND', '存储实例不存在', 404);
  }

  const driver = await getDriverForInstanceId(c.env, id);
  const [health, quota, usageMap] = await Promise.all([
    driver.healthCheck(),
    driver.reportQuota ? driver.reportQuota().catch(() => null) : Promise.resolve(null),
    getStorageUsageMap(c.env.DB),
  ]);

  const usage = usageMap.get(id);
  const usedBytes = usage?.usedBytes ?? quota?.usedBytes ?? existing.used_bytes_cached ?? 0;
  const fileCount = usage?.fileCount ?? existing.object_count_cached ?? 0;
  const hardLimit = existing.hard_limit_bytes ?? existing.capacity_bytes;
  const status = !health.ok
    ? 'unhealthy'
    : hardLimit !== null && usedBytes >= hardLimit
      ? 'full'
      : 'healthy';

  await updateInstanceHealth(
    c.env.DB,
    id,
    status,
    health.message || (health.ok ? '连接正常' : '连接失败'),
    usedBytes,
    fileCount
  );

  await audit(c, 'storage.health_check', id, { ok: health.ok, status, latencyMs: health.latencyMs });

  const refreshed = await getStorageInstanceRow(c.env.DB, id);
  return jsonOk(c, {
    health: { ...health, status },
    quota,
    instance: refreshed ? await toPublicStorageInstance(c.env, refreshed, usageMap) : null,
  });
});

/**
 * GET /api/admin/storages/routes
 */
storageAdminRoutes.get('/routes', async (c) => {
  const routes = await listStorageRoutes(c.env.DB);
  return jsonOk(c, { routes });
});

/**
 * PUT /api/admin/storages/routes
 */
storageAdminRoutes.put('/routes', async (c) => {
  const body = await c.req
    .json<{
      routes: Array<{
        id?: string;
        name?: string;
        enabled: boolean;
        match: StorageRouteMatch;
        targetInstanceIds: string[];
        frontendSelectable?: boolean;
        frontendLabel?: string;
        frontendDescription?: string;
      }>;
    }>()
    .catch(() => null);

  if (!body || !Array.isArray(body.routes)) {
    return jsonError(c, 'INVALID_INPUT', 'routes 必须为数组', 400);
  }
  if (body.routes.length > 50) {
    return jsonError(c, 'TOO_MANY_ROUTES', '路由规则最多支持 50 条', 400);
  }

  for (const r of body.routes) {
    if (!Array.isArray(r.targetInstanceIds) || r.targetInstanceIds.length === 0) {
      return jsonError(c, 'INVALID_ROUTE', '每条路由规则至少需要指定一个目标存储实例', 400);
    }
  }

  for (const r of body.routes) {
    if (r.frontendSelectable !== undefined && typeof r.frontendSelectable !== 'boolean') {
      return jsonError(c, 'INVALID_ROUTE', 'frontendSelectable 必须为布尔值', 400);
    }
    if (r.frontendLabel !== undefined && typeof r.frontendLabel !== 'string') {
      return jsonError(c, 'INVALID_ROUTE', 'frontendLabel 必须为字符串', 400);
    }
    if (r.frontendDescription !== undefined && typeof r.frontendDescription !== 'string') {
      return jsonError(c, 'INVALID_ROUTE', 'frontendDescription 必须为字符串', 400);
    }
  }

  const saved = await replaceStorageRoutes(c.env.DB, body.routes);
  await audit(c, 'storage.routes_update', 'storage_routes', { count: saved.length });
  return jsonOk(c, { routes: saved });
});


/**
 * GET /api/admin/storages/upload-choice
 * Returns global switches for frontend upload choice plus per-instance / per-rule flags.
 */
storageAdminRoutes.get('/upload-choice', async (c) => {
  const [settings, rows, routes] = await Promise.all([
    getUploadChoiceSettings(c.env.DB),
    listStorageInstanceRows(c.env.DB),
    listSelectableRoutes(c.env.DB),
  ]);
  return jsonOk(c, {
    settings,
    instances: rows.map((r) => ({
      id: r.id,
      name: r.name,
      type: r.type,
      frontendSelectable: (r as typeof r & { frontend_selectable?: number | null }).frontend_selectable === 1,
      frontendLabel: (r as typeof r & { frontend_label?: string | null }).frontend_label ?? null,
    })),
    routes: routes.map((r) => ({
      id: r.id,
      name: r.name,
      position: r.position,
      enabled: r.enabled,
      frontendSelectable: Boolean(r.frontendSelectable),
      frontendLabel: r.frontendLabel ?? null,
      frontendDescription: r.frontendDescription ?? null,
    })),
  });
});

/**
 * PUT /api/admin/storages/upload-choice
 */
storageAdminRoutes.put('/upload-choice', async (c) => {
  const body = await c.req
    .json<{
      allowRuleSelection?: boolean;
      allowDriverSelection?: boolean;
      defaultChoice?: string;
      instances?: Array<{ id: string; frontendSelectable?: boolean; frontendLabel?: string | null }>;
      routes?: Array<{ id: string; frontendSelectable?: boolean; frontendLabel?: string | null; frontendDescription?: string | null }>;
    }>()
    .catch(() => null);
  if (!body || typeof body !== 'object') {
    return jsonError(c, 'INVALID_INPUT', '无效的请求参数', 400);
  }
  const current = await getUploadChoiceSettings(c.env.DB);
  const next = { ...current };
  if (body.allowRuleSelection !== undefined) {
    if (typeof body.allowRuleSelection !== 'boolean') return jsonError(c, 'INVALID_INPUT', 'allowRuleSelection 必须为布尔值', 400);
    next.allowRuleSelection = body.allowRuleSelection;
  }
  if (body.allowDriverSelection !== undefined) {
    if (typeof body.allowDriverSelection !== 'boolean') return jsonError(c, 'INVALID_INPUT', 'allowDriverSelection 必须为布尔值', 400);
    next.allowDriverSelection = body.allowDriverSelection;
  }
  if (body.defaultChoice !== undefined) {
    if (typeof body.defaultChoice !== 'string' || !/^(auto|rule:[A-Za-z0-9_-]{1,80}|storage:[A-Za-z0-9_-]{1,80})$/.test(body.defaultChoice)) {
      return jsonError(c, 'INVALID_INPUT', 'defaultChoice 只能为 auto、rule:<id> 或 storage:<id>', 400);
    }
    next.defaultChoice = body.defaultChoice;
  }

  const cleanLabel = (v: unknown, max: number): string | null =>
    typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;

  if (body.instances !== undefined) {
    if (!Array.isArray(body.instances)) return jsonError(c, 'INVALID_INPUT', 'instances 必须为数组', 400);
    for (const it of body.instances) {
      if (!it || typeof it.id !== 'string') return jsonError(c, 'INVALID_INPUT', 'instances[].id 无效', 400);
      const row = await getStorageInstanceRow(c.env.DB, it.id);
      if (!row) return jsonError(c, 'NOT_FOUND', `存储实例不存在：${it.id}`, 404);
      const sel = it.frontendSelectable === undefined
        ? ((row as typeof row & { frontend_selectable?: number | null }).frontend_selectable === 1 ? 1 : 0)
        : it.frontendSelectable ? 1 : 0;
      const label = it.frontendLabel === undefined
        ? ((row as typeof row & { frontend_label?: string | null }).frontend_label ?? null)
        : cleanLabel(it.frontendLabel, 60);
      await c.env.DB.prepare('UPDATE storage_instances SET frontend_selectable = ?, frontend_label = ?, updated_at = ? WHERE id = ?')
        .bind(sel, label, Date.now(), it.id)
        .run();
    }
  }

  if (body.routes !== undefined) {
    if (!Array.isArray(body.routes)) return jsonError(c, 'INVALID_INPUT', 'routes 必须为数组', 400);
    for (const rt of body.routes) {
      if (!rt || typeof rt.id !== 'string') return jsonError(c, 'INVALID_INPUT', 'routes[].id 无效', 400);
      const existing = await c.env.DB.prepare('SELECT id, frontend_selectable, frontend_label, frontend_description FROM storage_routes WHERE id = ?')
        .bind(rt.id)
        .first<{ id: string; frontend_selectable: number | null; frontend_label: string | null; frontend_description: string | null }>();
      if (!existing) return jsonError(c, 'NOT_FOUND', `路由规则不存在：${rt.id}`, 404);
      const sel = rt.frontendSelectable === undefined ? (existing.frontend_selectable === 1 ? 1 : 0) : rt.frontendSelectable ? 1 : 0;
      const label = rt.frontendLabel === undefined ? existing.frontend_label : cleanLabel(rt.frontendLabel, 60);
      const desc = rt.frontendDescription === undefined ? existing.frontend_description : cleanLabel(rt.frontendDescription, 200);
      await c.env.DB.prepare('UPDATE storage_routes SET frontend_selectable = ?, frontend_label = ?, frontend_description = ?, updated_at = ? WHERE id = ?')
        .bind(sel, label, desc, Date.now(), rt.id)
        .run();
    }
  }

  await setUploadChoiceSettings(c.env.DB, next);
  await audit(c, 'storage.upload_choice_update', 'upload_choice_settings', {
    allowRuleSelection: next.allowRuleSelection,
    allowDriverSelection: next.allowDriverSelection,
    defaultChoice: next.defaultChoice,
  });
  return jsonOk(c, { settings: next });
});
