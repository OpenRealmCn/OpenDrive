import { enforceUploadChoice, UploadChoiceError } from '../drivers/uploadChoice';
import type { OfflineConfig, UploadDriverChoice } from '@shared/types';
import { Hono } from 'hono';
import { isTruthyEnv, type Env } from '../env';
import { requireAdmin } from '../middleware/auth';
import {
  abortOfflineJobResources,
  getOfflineConfig,
  rowToOfflineJobItem,
  runOfflineJobLoop,
  saveOfflineConfig,
  stepOfflineJob,
  type OfflineJobRow,
} from '../utils/offline';
import { audit } from '../utils/audit';
import { recordQuotaDelta } from '../utils/quota';
import { jsonError, jsonOk, sanitizeFilename } from '../utils/range';
import { validateOfflineUrl } from '../utils/ssrf';

export const offlineRoutes = new Hono<{ Bindings: Env }>();
offlineRoutes.use('*', requireAdmin);

offlineRoutes.get('/', async (c) => {
  const [rows, config] = await Promise.all([
    c.env.DB.prepare('SELECT * FROM offline_jobs ORDER BY created_at DESC LIMIT 100').all<OfflineJobRow>(),
    getOfflineConfig(c.env.DB),
  ]);
  return jsonOk(c, {
    jobs: (rows.results ?? []).map(rowToOfflineJobItem),
    config,
  });
});

offlineRoutes.put('/config', async (c) => {
  const body = (await c.req.json().catch(() => null)) as Partial<OfflineConfig> | null;
  if (!body || typeof body !== 'object') {
    return jsonError(c, 'INVALID_INPUT', '无效的离线下载配置', 400);
  }
  const config = await saveOfflineConfig(c.env.DB, body);
  return jsonOk(c, config);
});

offlineRoutes.post('/', async (c) => {
  const body = (await c.req.json().catch(() => null)) as {
    urls?: string[];
    url?: string;
    fileName?: string;
    folderId?: string | null;
    driver?: UploadDriverChoice;
  } | null;

  const rawUrls: string[] = [];
  if (Array.isArray(body?.urls)) {
    for (const u of body.urls) {
      if (typeof u === 'string' && u.trim()) rawUrls.push(u.trim());
    }
  } else if (typeof body?.url === 'string' && body.url.trim()) {
    rawUrls.push(body.url.trim());
  }

  if (rawUrls.length === 0) {
    return jsonError(c, 'INVALID_INPUT', '请提供至少一个有效的下载链接', 400);
  }
  if (rawUrls.length > 20) {
    return jsonError(c, 'INVALID_INPUT', '单次最多提交 20 个离线下载任务', 400);
  }

  const allowPrivateHosts = isTruthyEnv(c.env.OFFLINE_ALLOW_PRIVATE_HOSTS);
  for (const u of rawUrls) {
    const check = validateOfflineUrl(u, { allowPrivateHosts });
    if (!check.ok) {
      return jsonError(c, 'SSRF_BLOCKED', `链接被拒绝（${u}）：${check.reason}`, 400);
    }
  }

  const folderId =
    typeof body?.folderId === 'string' && body.folderId.trim() ? body.folderId.trim() : null;
  if (folderId) {
    const folder = await c.env.DB.prepare(
      'SELECT id FROM folders WHERE id = ? AND deleted_at IS NULL'
    )
      .bind(folderId)
      .first();
    if (!folder) {
      return jsonError(c, 'NOT_FOUND', '目标文件夹不存在', 404);
    }
  }

  let driverChoice: UploadDriverChoice =
    body?.driver === 'r2' || body?.driver === 'telegram' ? body.driver : 'auto';
  try {
    const enforced = await enforceUploadChoice(c.env, (body ?? {}) as Record<string, unknown>);
    if (enforced.routeId) driverChoice = `rule:${enforced.routeId}`;
    else if (enforced.storageId) driverChoice = `storage:${enforced.storageId}`;
    else driverChoice = 'auto';
  } catch (err) {
    if (err instanceof UploadChoiceError) {
      return jsonError(c, err.code, err.message, err.status);
    }
    throw err;
  }

  const config = await getOfflineConfig(c.env.DB);
  const activeRes = await c.env.DB.prepare(
    `SELECT COUNT(*) AS cnt FROM offline_jobs WHERE status IN ('queued', 'running')`
  ).first<{ cnt: number }>();
  const activeCount = Number(activeRes?.cnt ?? 0);
  if (activeCount + rawUrls.length > config.maxConcurrentJobs) {
    return jsonError(
      c,
      'CONCURRENCY_LIMIT',
      `当前并发离线任务已达上限（最多 ${config.maxConcurrentJobs} 个进行中任务，当前已有 ${activeCount} 个）`,
      429
    );
  }

  const customFileName =
    rawUrls.length === 1 && typeof body?.fileName === 'string' && body.fileName.trim()
      ? sanitizeFilename(body.fileName.trim())
      : null;

  const now = Date.now();
  const createdIds: string[] = [];
  const stmts: D1PreparedStatement[] = [];

  for (const url of rawUrls) {
    const id = crypto.randomUUID();
    createdIds.push(id);
    stmts.push(
      c.env.DB.prepare(
        `INSERT INTO offline_jobs (
          id, url, file_name, folder_id, driver_choice, status,
          uploaded_parts, downloaded_bytes, chunk_size, next_chunk_index,
          accept_ranges, mime, retry_count, lease_until, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'queued', '[]', 0, 0, 0, 0, 'application/octet-stream', 0, 0, ?, ?)`
      ).bind(id, url, customFileName, folderId, driverChoice, now, now)
    );
  }

  await c.env.DB.batch(stmts);
  await recordQuotaDelta(c.env.DB, { workerRequests: 1 }).catch(() => {});

  const maxInitialSteps = isTruthyEnv(c.env.SELFHOST_MODE) ? 10_000 : 3;
  const bgTask = (async () => {
    for (const id of createdIds) {
      await runOfflineJobLoop(c.env, id, maxInitialSteps);
    }
  })();

  try {
    c.executionCtx.waitUntil(bgTask);
  } catch {
    void bgTask.catch(() => {});
  }

  const createdRows = await Promise.all(
    createdIds.map((id) =>
      c.env.DB.prepare('SELECT * FROM offline_jobs WHERE id = ?').bind(id).first<OfflineJobRow>()
    )
  );
  const jobs = createdRows
    .filter((r): r is OfflineJobRow => Boolean(r))
    .map(rowToOfflineJobItem);

  await audit(c, 'offline.create', createdIds.join(','), { count: createdIds.length, driverChoice });
  return jsonOk(c, { jobs }, 201);
});

offlineRoutes.post('/:id/tick', async (c) => {
  const id = c.req.param('id');
  const existing = await c.env.DB.prepare('SELECT * FROM offline_jobs WHERE id = ?')
    .bind(id)
    .first<OfflineJobRow>();
  if (!existing) {
    return jsonError(c, 'NOT_FOUND', '离线任务不存在', 404);
  }

  if (existing.status === 'done' || existing.status === 'error' || existing.status === 'canceled') {
    return jsonOk(c, { job: rowToOfflineJobItem(existing) });
  }

  // Advance up to 2 steps (init + first chunk, or 1 chunk)
  const first = await stepOfflineJob(c.env, id);
  let latest = first.job ?? existing;
  if (!first.finished && first.progressed && latest.file_id && latest.downloaded_bytes === 0) {
    const second = await stepOfflineJob(c.env, id);
    if (second.job) latest = second.job;
  }

  return jsonOk(c, { job: rowToOfflineJobItem(latest) });
});

offlineRoutes.post('/:id/cancel', async (c) => {
  const id = c.req.param('id');
  const job = await c.env.DB.prepare('SELECT * FROM offline_jobs WHERE id = ?')
    .bind(id)
    .first<OfflineJobRow>();
  if (!job) {
    return jsonError(c, 'NOT_FOUND', '离线任务不存在', 404);
  }

  const now = Date.now();
  if (job.status === 'queued' || job.status === 'running') {
    await c.env.DB.prepare(
      `UPDATE offline_jobs SET status = 'canceled', lease_until = 0, updated_at = ? WHERE id = ?`
    )
      .bind(now, id)
      .run();
    await abortOfflineJobResources(c.env, job);
  }

  await audit(c, 'offline.cancel', id, { previousStatus: job.status });
  const updated = await c.env.DB.prepare('SELECT * FROM offline_jobs WHERE id = ?')
    .bind(id)
    .first<OfflineJobRow>();
  return jsonOk(c, { job: rowToOfflineJobItem(updated ?? job) });
});

offlineRoutes.post('/:id/retry', async (c) => {
  const id = c.req.param('id');
  const job = await c.env.DB.prepare('SELECT * FROM offline_jobs WHERE id = ?')
    .bind(id)
    .first<OfflineJobRow>();
  if (!job) {
    return jsonError(c, 'NOT_FOUND', '离线任务不存在', 404);
  }
  if (job.status === 'done' || job.status === 'running') {
    return jsonError(c, 'INVALID_STATE', '当前状态不允许重试', 409);
  }

  await abortOfflineJobResources(c.env, job);
  const now = Date.now();
  await c.env.DB.prepare(
    `UPDATE offline_jobs
     SET status = 'queued', resolved_driver = NULL, file_id = NULL, storage_key = NULL,
         remote_upload_id = NULL, uploaded_parts = '[]', total_bytes = NULL,
         downloaded_bytes = 0, chunk_size = 0, next_chunk_index = 0, accept_ranges = 0,
         error_message = NULL, retry_count = retry_count + 1, lease_until = 0,
         completed_at = NULL, updated_at = ?
     WHERE id = ?`
  )
    .bind(now, id)
    .run();

  const maxInitialSteps = isTruthyEnv(c.env.SELFHOST_MODE) ? 10_000 : 3;
  const bgTask = runOfflineJobLoop(c.env, id, maxInitialSteps);
  try {
    c.executionCtx.waitUntil(bgTask);
  } catch {
    void bgTask.catch(() => {});
  }

  const updated = await c.env.DB.prepare('SELECT * FROM offline_jobs WHERE id = ?')
    .bind(id)
    .first<OfflineJobRow>();
  return jsonOk(c, { job: rowToOfflineJobItem(updated ?? job) });
});

offlineRoutes.delete('/:id', async (c) => {
  const id = c.req.param('id');
  const job = await c.env.DB.prepare('SELECT * FROM offline_jobs WHERE id = ?')
    .bind(id)
    .first<OfflineJobRow>();
  if (!job) {
    return jsonError(c, 'NOT_FOUND', '离线任务不存在', 404);
  }
  if (job.status === 'queued' || job.status === 'running') {
    await abortOfflineJobResources(c.env, job);
  }
  await c.env.DB.prepare('DELETE FROM offline_jobs WHERE id = ?').bind(id).run();
  await audit(c, 'offline.delete', id, { status: job.status });
  return jsonOk(c, { deleted: true });
});
