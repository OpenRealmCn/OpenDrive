import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { hashPassword } from '../../worker/src/crypto/pbkdf2';

interface PersistedSecrets {
  sessionSecret: string;
  downloadSignSecret: string;
  adminPasswordHash?: string;
}

export interface ResolvedSecrets {
  adminPasswordHash: string;
  sessionSecret: string;
  downloadSignSecret: string;
  generatedPasswordFile?: string;
}

function readPersistedSecrets(secretsFile: string): Partial<PersistedSecrets> {
  try {
    const raw = fs.readFileSync(secretsFile, 'utf8');
    const parsed = JSON.parse(raw) as Partial<PersistedSecrets>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writePersistedSecrets(secretsFile: string, data: PersistedSecrets): void {
  fs.mkdirSync(path.dirname(secretsFile), { recursive: true });
  fs.writeFileSync(secretsFile, JSON.stringify(data, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
  try {
    fs.chmodSync(secretsFile, 0o600);
  } catch {
    // Ignore on platforms where chmod is unsupported
  }
}

export async function resolveRuntimeSecrets(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<ResolvedSecrets> {
  const secretsFile = path.join(dataDir, '.secrets.json');
  const persisted = readPersistedSecrets(secretsFile);
  let dirty = false;

  let sessionSecret = env.SESSION_SECRET?.trim() || persisted.sessionSecret || '';
  if (!sessionSecret) {
    sessionSecret = crypto.randomBytes(32).toString('hex');
    persisted.sessionSecret = sessionSecret;
    dirty = true;
  }

  let downloadSignSecret = env.DOWNLOAD_SIGN_SECRET?.trim() || persisted.downloadSignSecret || '';
  if (!downloadSignSecret) {
    downloadSignSecret = crypto.randomBytes(32).toString('hex');
    persisted.downloadSignSecret = downloadSignSecret;
    dirty = true;
  }

  let adminPasswordHash = env.ADMIN_PASSWORD_HASH?.trim() || '';
  let generatedPasswordFile: string | undefined;

  if (!adminPasswordHash && env.ADMIN_PASSWORD?.trim()) {
    adminPasswordHash = await hashPassword(env.ADMIN_PASSWORD.trim());
  }

  if (!adminPasswordHash && persisted.adminPasswordHash) {
    adminPasswordHash = persisted.adminPasswordHash;
  }

  if (!adminPasswordHash) {
    const randomPassword = crypto.randomBytes(15).toString('base64url');
    adminPasswordHash = await hashPassword(randomPassword);
    persisted.adminPasswordHash = adminPasswordHash;
    dirty = true;

    generatedPasswordFile = path.join(dataDir, 'admin-password.txt');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(generatedPasswordFile, randomPassword + '\n', {
      encoding: 'utf8',
      mode: 0o600,
    });
    try {
      fs.chmodSync(generatedPasswordFile, 0o600);
    } catch {
      // Ignore on unsupported platforms
    }
  }

  if (dirty) {
    writePersistedSecrets(secretsFile, {
      sessionSecret: persisted.sessionSecret || sessionSecret,
      downloadSignSecret: persisted.downloadSignSecret || downloadSignSecret,
      adminPasswordHash: persisted.adminPasswordHash,
    });
  }

  return {
    adminPasswordHash,
    sessionSecret,
    downloadSignSecret,
    generatedPasswordFile,
  };
}
