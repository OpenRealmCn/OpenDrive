import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Review round 7 [medium-1, medium-2, minor-1]: with R2 in presigned mode, share visitors
 * must never receive R2 presigned URLs (download-plan segments or inline preview) or URLs on
 * a CDN adapter domain. Selfhost uses LOCAL_STORAGE, so the R2 presigned branches are mocked
 * here. Owner downloads / previews keep presigned and CDN behaviour.
 */

const state = vi.hoisted(() => ({
  endpoints: [] as Array<Record<string, unknown>>,
}));

vi.mock('../src/utils/quota', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/quota')>();
  return {
    ...actual,
    getConfiguredEndpoints: vi.fn(async () => state.endpoints),
    getMonthlyQuota: vi.fn(async () => ({ r2ClassA: 0, r2ClassB: 0, tgUploads: 0, cdnEgressBytes: 0 })),
    getEffectiveR2DownloadMode: vi.fn(async () => 'presigned'),
    recordQuotaDelta: vi.fn(async () => {}),
  };
});

const PRESIGNED_BASE = 'https://zz-acct.r2.cloudflarestorage.com/opendrive/files/zz-file';

vi.mock('../src/drivers/router', () => ({
  getDriverForFile: vi.fn(async () => ({
    id: 'r2',
    type: 'r2',
    instanceId: 'r2-default',
    capabilities: { chunked: false, browserDirectChunkRead: true, recommendedConcurrency: 3 },
    getPresignedDownloadUrl: vi.fn(
      async (input: { inline?: boolean }) =>
        `${PRESIGNED_BASE}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Expires=${input.inline ? 600 : 600}&X-Amz-Signature=zzsig&disp=${input.inline ? 'inline' : 'attach'}`
    ),
    signChunkReadUrls: vi.fn(async () => [
      { chunkIndex: 0, url: `${PRESIGNED_BASE}?X-Amz-Expires=300&X-Amz-Signature=zzsig`, expiresAt: Date.now() + 300_000 },
    ]),
  })),
}));

vi.mock('../src/cdn/preheat', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/cdn/preheat')>();
  return {
    ...actual,
    buildSignedCdnUrlForFile: vi.fn(async (_env: unknown, ep: { baseUrl: string }, file: { id: string }) => ({
      signedUrl: `${ep.baseUrl}/c/f/${file.id}/zz.bin?sign=zzcdn&t=1`,
      expiresAt: Date.now() + 1_800_000,
    })),
  };
});

import { issueDownloadUrlForFile } from '../src/routes/files';
import { buildDownloadPlan } from '../src/utils/downloadPlan';
import type { Env } from '../src/env';

const CDN = { id: 'zz-edgeone', name: 'zz edgeone', baseUrl: 'https://zz-edgeone.example.invalid', enabled: true, priority: 1, monthlyQuotaBytes: null, type: 'edgeone' };
const DIRECT = { id: 'zz-direct', name: 'zz direct', baseUrl: 'https://zz-dl.example.invalid', enabled: true, priority: 2, monthlyQuotaBytes: null, type: 'direct' };

const env = {
  DB: {},
  DOWNLOAD_SIGN_SECRET: 'zz-test-download-sign-secret',
  DEFAULT_DL_ORIGIN: 'https://zz-default-dl.example.invalid',
  R2_DOWNLOAD_MODE: 'presigned',
} as unknown as Env;

const file = {
  id: 'zz-file',
  name: 'zz-file.bin',
  size: 20 * 1024 * 1024,
  mime: 'application/octet-stream',
  sha256: null,
  driver: 'r2' as const,
  storage_id: null,
  storage_key: 'files/zz-file',
  content_ref_id: null,
  created_at: 0,
  updated_at: 0,
};

const SHARE = 'zz-share-token';

function assertNoBypass(urls: Array<string | undefined>) {
  for (const u of urls) {
    expect(u).toBeTruthy();
    expect(u).not.toContain('r2.cloudflarestorage.com');
    expect(u).not.toContain('X-Amz-Signature');
    expect(u).not.toContain('zz-edgeone.example.invalid');
    expect(u).not.toContain('/c/');
    expect(new URL(u!).pathname.startsWith('/d/')).toBe(true);
    expect(new URL(u!).searchParams.get('share')).toBe(SHARE);
  }
}

beforeEach(() => {
  state.endpoints = [CDN, DIRECT];
});

describe('share visitors never get R2 presigned or CDN URLs (R2 presigned mode mocked)', () => {
  for (const inline of [false, true]) {
    it(`download-url inline=${inline}: visitor gets Worker /d/ on a non-CDN host, owner keeps presigned`, async () => {
      const visitor = await issueDownloadUrlForFile(env, file, { inline, shareToken: SHARE, fallbackOrigin: 'https://api.example.invalid' });
      expect(visitor.mode).toBe('proxy');
      assertNoBypass([visitor.url]);
      expect(new URL(visitor.url).host).toBe('zz-dl.example.invalid');
      expect(new URL(visitor.url).searchParams.get('disp')).toBe(inline ? 'inline' : 'attach');

      const owner = await issueDownloadUrlForFile(env, file, { inline });
      if (inline) {
        expect(owner.mode).toBe('presigned');
        expect(owner.url).toContain('X-Amz-Signature');
      } else {
        // Owner attachment download still uses the CDN adapter node.
        expect(owner.mode).toBe('cdn');
        expect(owner.url).toContain('zz-edgeone.example.invalid/c/');
      }
    });
  }

  it('owner inline preview keeps R2 presigned when no CDN node is preferred', async () => {
    state.endpoints = [DIRECT];
    const owner = await issueDownloadUrlForFile(env, file, { inline: true });
    expect(owner.mode).toBe('presigned');
    expect(owner.url).toContain('r2.cloudflarestorage.com');
    const ownerAttach = await issueDownloadUrlForFile(env, file, {});
    expect(ownerAttach.mode).toBe('presigned');
  });

  it('visitor inline preview falls back to DEFAULT_DL_ORIGIN when only CDN nodes exist', async () => {
    state.endpoints = [CDN];
    for (const inline of [true, false]) {
      const visitor = await issueDownloadUrlForFile(env, file, { inline, shareToken: SHARE, endpointId: CDN.id });
      expect(visitor.mode).toBe('proxy');
      assertNoBypass([visitor.url]);
      expect(new URL(visitor.url).host).toBe('zz-default-dl.example.invalid');
    }
  });

  it('visitor forcing the CDN endpointId still gets a non-CDN /d/ URL', async () => {
    const visitor = await issueDownloadUrlForFile(env, file, { inline: true, shareToken: SHARE, endpointId: CDN.id });
    assertNoBypass([visitor.url]);
  });

  it('download-plan: visitor segments are proxied /d/chunk (direct:false), owner keeps R2 presigned segments', async () => {
    state.endpoints = [DIRECT];
    const visitor = await buildDownloadPlan(env, file, { baseOrigin: 'https://zz-default-dl.example.invalid', shareToken: SHARE });
    expect(visitor.segments.length).toBe(2);
    for (const seg of visitor.segments) {
      expect(seg.direct).toBe(false);
      expect(seg.url).toContain('/d/chunk/');
      expect(seg.url).not.toContain('X-Amz-Signature');
      expect(seg.url).not.toContain('r2.cloudflarestorage.com');
    }
    expect(JSON.stringify(visitor)).not.toContain('X-Amz-Signature');

    const owner = await buildDownloadPlan(env, file, { baseOrigin: 'https://zz-default-dl.example.invalid' });
    expect(owner.segments.length).toBe(2);
    for (const seg of owner.segments) {
      expect(seg.direct).toBe(true);
      expect(seg.url).toContain('X-Amz-Signature');
      expect(seg.fallbackUrl).toContain('/d/chunk/');
    }
  });

  it('download-plan: visitor with CDN node preferred gets no CDN URL, owner keeps CDN', async () => {
    const visitor = await buildDownloadPlan(env, file, { baseOrigin: 'https://zz-default-dl.example.invalid', shareToken: SHARE, endpointId: CDN.id });
    for (const seg of visitor.segments) {
      expect(seg.direct).toBe(false);
      expect(seg.url).toContain('/d/chunk/');
      expect(seg.url).not.toContain('zz-edgeone');
    }
    const owner = await buildDownloadPlan(env, file, { baseOrigin: 'https://zz-default-dl.example.invalid' });
    expect(owner.segments[0]?.url).toContain('zz-edgeone.example.invalid/c/');
  });
});
