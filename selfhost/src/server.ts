import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import type { R2DownloadMode } from '@shared/types';
import type { Env } from '../../worker/src/env';
import {
  app,
  checkAndNotifyQuotas,
  cleanupExpiredUploads,
  cleanupOldAuditLogs,
  runDailyBackupJob,
} from '../../worker/src/index';
import { resumeStalledOfflineJobs } from '../../worker/src/utils/offline';
import { LocalR2Bucket } from './local-r2';
import { resolveRuntimeSecrets } from './secrets';
import { SqliteD1Database } from './sqlite-d1';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
};

function findExistingPath(candidates: string[]): string | null {
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return path.resolve(p);
  }
  return null;
}

function resolveMigrationsDir(): string {
  const explicitSql = process.env.MIGRATION_SQL_PATH?.trim();
  if (explicitSql && fs.existsSync(explicitSql)) {
    const stat = fs.statSync(explicitSql);
    return stat.isDirectory()
      ? path.resolve(explicitSql)
      : path.dirname(path.resolve(explicitSql));
  }
  const candidates = [
    process.env.MIGRATIONS_DIR || '',
    path.resolve(__dirname, '../../worker/migrations'),
    path.resolve(__dirname, '../migrations'),
    path.resolve(process.cwd(), 'worker/migrations'),
  ];
  const found = findExistingPath(candidates);
  if (!found) {
    throw new Error('Could not locate worker/migrations directory');
  }
  return found;
}

function resolveStaticDir(): string | null {
  return findExistingPath([
    process.env.STATIC_DIR || '',
    path.resolve(__dirname, '../../web/dist'),
    path.resolve(__dirname, '../web-dist'),
    path.resolve(process.cwd(), 'web/dist'),
  ]);
}

async function serveStaticFile(staticDir: string, req: Request): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405 });
  }

  const url = new URL(req.url);
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(url.pathname);
  } catch {
    return new Response('Bad Request', { status: 400 });
  }

  const cleanRel = path.posix
    .normalize(decodedPath)
    .replace(/^\/+/, '')
    .replace(/^\.\.(\/|$)+/, '');

  const resolveInStatic = (rel: string): string | null => {
    const candidate = path.resolve(staticDir, rel);
    if (candidate !== staticDir && !candidate.startsWith(staticDir + path.sep)) {
      return null;
    }
    return candidate;
  };

  let targetPath = cleanRel ? resolveInStatic(cleanRel) : resolveInStatic('index.html');
  let isFallbackSpa = false;

  if (targetPath) {
    try {
      const st = await fsp.stat(targetPath);
      if (st.isDirectory()) {
        targetPath = resolveInStatic(path.posix.join(cleanRel, 'index.html'));
      }
    } catch {
      targetPath = null;
    }
  }

  // SPA fallback for client routes (e.g. /admin, /shares, /s/:token, /login)
  if (!targetPath) {
    const hasExtension = path.posix.basename(cleanRel).includes('.');
    if (hasExtension) {
      return new Response('Not Found', { status: 404 });
    }
    targetPath = resolveInStatic('index.html');
    isFallbackSpa = true;
  }

  if (!targetPath) {
    return new Response('Not Found', { status: 404 });
  }

  try {
    const st = await fsp.stat(targetPath);
    if (!st.isFile()) {
      return new Response('Not Found', { status: 404 });
    }
    const ext = path.extname(targetPath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const cacheControl =
      !isFallbackSpa && decodedPath.startsWith('/assets/')
        ? 'public, max-age=31536000, immutable'
        : 'no-cache';

    const headers = new Headers({
      'Content-Type': contentType,
      'Content-Length': String(st.size),
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff',
    });

    if (req.method === 'HEAD') {
      return new Response(null, { status: 200, headers });
    }

    const buf = await fsp.readFile(targetPath);
    return new Response(buf, { status: 200, headers });
  } catch {
    return new Response('Not Found', { status: 404 });
  }
}

export async function createSelfHostRuntime(opts?: {
  dataDir?: string;
  staticDir?: string | null;
  processEnv?: NodeJS.ProcessEnv;
}): Promise<{
  env: Env;
  sqliteDb: SqliteD1Database;
  fetch: (req: Request) => Promise<Response>;
  generatedPasswordFile?: string;
}> {
  const procEnv = opts?.processEnv ?? process.env;
  const dataDir = path.resolve(opts?.dataDir ?? procEnv.DATA_DIR ?? './data');
  fs.mkdirSync(dataDir, { recursive: true });

  const migrationsDir = resolveMigrationsDir();
  const sqliteDb = new SqliteD1Database(path.join(dataDir, 'opendrive.db'));
  sqliteDb.applyMigrationsFromDir(migrationsDir);
  const localBucket = new LocalR2Bucket(path.join(dataDir, 'storage'));
  const secrets = await resolveRuntimeSecrets(dataDir, procEnv);

  const hasRemoteR2 = Boolean(
    procEnv.R2_ACCOUNT_ID?.trim() &&
      procEnv.R2_ACCESS_KEY_ID?.trim() &&
      procEnv.R2_SECRET_ACCESS_KEY?.trim()
  );
  const localStorageFlag =
    procEnv.LOCAL_STORAGE !== undefined ? procEnv.LOCAL_STORAGE : hasRemoteR2 ? 'false' : 'true';

  const r2DownloadMode: R2DownloadMode =
    procEnv.R2_DOWNLOAD_MODE === 'proxy' || localStorageFlag === 'true' ? 'proxy' : 'presigned';

  const env: Env = {
    DB: sqliteDb.asD1(),
    R2_BUCKET: localBucket.asR2Bucket(),
    APP_ORIGIN: procEnv.APP_ORIGIN ?? '',
    DEFAULT_DL_ORIGIN: procEnv.DEFAULT_DL_ORIGIN ?? '',
    R2_DOWNLOAD_MODE: r2DownloadMode,
    R2_BUCKET_NAME: procEnv.R2_BUCKET_NAME || 'opendrive',
    R2_SOFT_LIMIT_BYTES: procEnv.R2_SOFT_LIMIT_BYTES || String(1024 * 1024 * 1024 * 1024), // 1 TiB default for local disk
    R2_HARD_LIMIT_BYTES: procEnv.R2_HARD_LIMIT_BYTES || String(2 * 1024 * 1024 * 1024 * 1024), // 2 TiB default for local disk
    R2_CLASS_A_LIMIT: procEnv.R2_CLASS_A_LIMIT || '1000000000',
    R2_CLASS_B_LIMIT: procEnv.R2_CLASS_B_LIMIT || '1000000000',
    WORKER_DAILY_SOFT_LIMIT: procEnv.WORKER_DAILY_SOFT_LIMIT || '1000000000',
    WORKER_DAILY_HARD_LIMIT: procEnv.WORKER_DAILY_HARD_LIMIT || '1000000000',
    TG_ENABLED: procEnv.TG_ENABLED ?? ((procEnv.TG_BOT_TOKEN || procEnv.TG_BOT_TOKENS) && procEnv.TG_CHANNEL_ID ? 'true' : 'false'),
    TG_CHANNEL_ID: procEnv.TG_CHANNEL_ID || '',
    LOCAL_STORAGE: localStorageFlag,
    SELFHOST_MODE: 'true',
    OFFLINE_ALLOW_PRIVATE_HOSTS: procEnv.OFFLINE_ALLOW_PRIVATE_HOSTS,
    WEBAUTHN_RP_ID: procEnv.WEBAUTHN_RP_ID,
    WEBAUTHN_ORIGIN: procEnv.WEBAUTHN_ORIGIN,
    TG_NOTIFY_CHAT_ID: procEnv.TG_NOTIFY_CHAT_ID,
    TG_API_BASE: procEnv.TG_API_BASE,
    ADMIN_PASSWORD_HASH: secrets.adminPasswordHash,
    SESSION_SECRET: secrets.sessionSecret,
    DOWNLOAD_SIGN_SECRET: secrets.downloadSignSecret,
    R2_ACCOUNT_ID: procEnv.R2_ACCOUNT_ID,
    R2_ACCESS_KEY_ID: procEnv.R2_ACCESS_KEY_ID,
    R2_SECRET_ACCESS_KEY: procEnv.R2_SECRET_ACCESS_KEY,
    TG_BOT_TOKEN: procEnv.TG_BOT_TOKEN,
    TG_BOT_TOKENS: procEnv.TG_BOT_TOKENS,
    GITHUB_DRIVE_TOKEN: procEnv.GITHUB_DRIVE_TOKEN,
    HF_TOKEN: procEnv.HF_TOKEN,
    MODELSCOPE_TOKEN: procEnv.MODELSCOPE_TOKEN,
    FEISHU_APP_ID: procEnv.FEISHU_APP_ID,
    FEISHU_APP_SECRET: procEnv.FEISHU_APP_SECRET,
    GITHUB_API_BASE: procEnv.GITHUB_API_BASE,
    GITHUB_UPLOADS_BASE: procEnv.GITHUB_UPLOADS_BASE,
    HF_API_BASE: procEnv.HF_API_BASE,
    MODELSCOPE_API_BASE: procEnv.MODELSCOPE_API_BASE,
    FEISHU_API_BASE: procEnv.FEISHU_API_BASE,
  };
  // Forward any additional custom uppercase env vars for user-defined storage secret references
  for (const [k, v] of Object.entries(procEnv)) {
    if (typeof v === 'string' && /^[A-Z0-9_]{2,64}$/.test(k) && env[k] === undefined) {
      env[k] = v;
    }
  }

  const staticDir = opts?.staticDir !== undefined ? opts.staticDir : resolveStaticDir();
  const executionCtx = {
    waitUntil(promise: Promise<unknown>) {
      promise.catch((err) => console.error('[OpenDrive background task error]', err));
    },
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;

  const fetchHandler = async (req: Request): Promise<Response> => {
    const { pathname } = new URL(req.url);
    if (
      pathname.startsWith('/api/') ||
      pathname === '/api' ||
      pathname.startsWith('/d/') ||
      pathname.startsWith('/c/') ||
      pathname === '/dav' ||
      pathname.startsWith('/dav/')
    ) {
      return app.fetch(req, env, executionCtx);
    }
    if (staticDir) {
      return serveStaticFile(staticDir, req);
    }
    return new Response('OpenDrive API server is running (static web/dist not found).', {
      status: 200,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  };

  return {
    env,
    sqliteDb,
    fetch: fetchHandler,
    generatedPasswordFile: secrets.generatedPasswordFile,
  };
}

async function main(): Promise<void> {
  const port = Number(process.env.PORT || '8787');
  const hostname = process.env.HOST || '0.0.0.0';
  const runtime = await createSelfHostRuntime();

  const server = serve(
    {
      fetch: runtime.fetch,
      port,
      hostname,
    },
    (info) => {
      console.log(
        `[OpenDrive Self-Hosted] Listening on http://${hostname}:${info.port} (storage: ${
          runtime.env.LOCAL_STORAGE === 'true' ? 'local-disk' : 'cloudflare-r2'
        }, telegram: ${runtime.env.TG_ENABLED === 'true' && (runtime.env.TG_BOT_TOKEN || runtime.env.TG_BOT_TOKENS) ? 'enabled' : 'disabled'})`
      );
      if (runtime.generatedPasswordFile) {
        console.log(
          `[OpenDrive Self-Hosted] Initial admin password generated and saved to: ${runtime.generatedPasswordFile}`
        );
      }
    }
  );

  // Run expired-upload, audit retention & quota alert check every 6 hours
  const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
  const cleanupTimer = setInterval(() => {
    Promise.all([
      cleanupExpiredUploads(runtime.env),
      resumeStalledOfflineJobs(runtime.env).catch(() => ({ resumed: 0, errors: 0 })),
      cleanupOldAuditLogs(runtime.env.DB).catch(() => 0),
      checkAndNotifyQuotas(runtime.env).catch(() => ({ checked: 0, sent: 0 })),
    ])
      .then(([summary, auditDeleted, quotaAlerts]) => {
        console.log('[OpenDrive Cleanup]', JSON.stringify({ ...summary, auditDeleted, quotaAlerts }));
      })
      .catch((err) => {
        console.error('[OpenDrive Cleanup Error]', err);
      });
  }, SIX_HOURS_MS);
  cleanupTimer.unref();

  // Run daily database backup every 24 hours
  const ONE_DAY_MS = 24 * 60 * 60 * 1000;
  const backupTimer = setInterval(() => {
    runDailyBackupJob(runtime.env)
      .then((res) => {
        console.log('[OpenDrive Daily Backup]', JSON.stringify(res));
      })
      .catch((err) => {
        console.error('[OpenDrive Daily Backup Error]', err);
      });
  }, ONE_DAY_MS);
  backupTimer.unref();

  const shutdown = (signal: string) => {
    console.log(`[OpenDrive Self-Hosted] Received ${signal}, shutting down...`);
    clearInterval(cleanupTimer);
    clearInterval(backupTimer);
    server.close(() => {
      runtime.sqliteDb.close();
      process.exit(0);
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isEntrypoint) {
  main().catch((err) => {
    console.error('[OpenDrive Self-Hosted] Fatal startup error:', err);
    process.exit(1);
  });
}
