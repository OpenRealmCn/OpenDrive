import { describe, expect, it } from 'vitest';
import {
  automaticUploadChunkSize,
  DRIVER_UPLOAD_CHUNK_LIMITS,
  PROXY_UPLOAD_CHUNK_HARD_CAP_BYTES,
  recommendedProxyUploadConcurrency,
  TG_CHUNK_SIZE,
} from '@shared/types';
import { TELEGRAM_CAPABILITIES_V2, buildR2Capabilities } from '../src/drivers/adapters';
import { FEISHU_DRIVE_CAPABILITIES } from '../src/drivers/feishuDrive';
import { GITHUB_CAPABILITIES } from '../src/drivers/github';
import { HF_CAPABILITIES } from '../src/drivers/huggingface';
import { MODELSCOPE_CAPABILITIES } from '../src/drivers/modelscope';

describe('automaticUploadChunkSize', () => {
  it('keeps Telegram at 19 MiB when concurrency fits the isolate budget', () => {
    expect(automaticUploadChunkSize('telegram', TELEGRAM_CAPABILITIES_V2, 3)).toBe(TG_CHUNK_SIZE);
  });

  it('shrinks GitHub/HF chunks when proxy concurrency is 8 so peak memory stays in budget', () => {
    expect(automaticUploadChunkSize('github', GITHUB_CAPABILITIES, 8)).toBe(8 * 1024 * 1024);
    expect(automaticUploadChunkSize('huggingface', HF_CAPABILITIES, 8)).toBe(8 * 1024 * 1024);
    expect(automaticUploadChunkSize('github', GITHUB_CAPABILITIES, 8)).toBeLessThanOrEqual(
      GITHUB_CAPABILITIES.maxChunkSize
    );
  });

  it('never exceeds driver hard maxima', () => {
    expect(automaticUploadChunkSize('telegram', TELEGRAM_CAPABILITIES_V2, 1)).toBeLessThanOrEqual(TG_CHUNK_SIZE);
    expect(automaticUploadChunkSize('feishu_drive', FEISHU_DRIVE_CAPABILITIES, 1)).toBeLessThanOrEqual(
      FEISHU_DRIVE_CAPABILITIES.maxChunkSize
    );
    expect(automaticUploadChunkSize('modelscope', MODELSCOPE_CAPABILITIES, 1)).toBeLessThanOrEqual(
      MODELSCOPE_CAPABILITIES.maxChunkSize
    );
    expect(automaticUploadChunkSize('local', buildR2Capabilities(true), 1)).toBeLessThanOrEqual(
      PROXY_UPLOAD_CHUNK_HARD_CAP_BYTES
    );
  });

  it('caps concurrency for leftover 32 MiB sessions', () => {
    expect(recommendedProxyUploadConcurrency(32 * 1024 * 1024, 8)).toBe(2);
  });
});

describe('DRIVER_UPLOAD_CHUNK_LIMITS stay aligned with driver capabilities', () => {
  it('matches default and max chunk sizes for registered drivers', () => {
    const byDriver = Object.fromEntries(DRIVER_UPLOAD_CHUNK_LIMITS.map((item) => [item.driver, item]));
    expect(byDriver.telegram?.defaultChunkSize).toBe(TELEGRAM_CAPABILITIES_V2.defaultChunkSize);
    expect(byDriver.telegram?.maxChunkSize).toBe(TELEGRAM_CAPABILITIES_V2.maxChunkSize);
    expect(byDriver.github?.defaultChunkSize).toBe(GITHUB_CAPABILITIES.defaultChunkSize);
    expect(byDriver.github?.maxChunkSize).toBe(GITHUB_CAPABILITIES.maxChunkSize);
    expect(byDriver.huggingface?.defaultChunkSize).toBe(HF_CAPABILITIES.defaultChunkSize);
    expect(byDriver.huggingface?.maxChunkSize).toBe(HF_CAPABILITIES.maxChunkSize);
    expect(byDriver.modelscope?.defaultChunkSize).toBe(MODELSCOPE_CAPABILITIES.defaultChunkSize);
    expect(byDriver.modelscope?.maxChunkSize).toBe(MODELSCOPE_CAPABILITIES.maxChunkSize);
    expect(byDriver.feishu_drive?.defaultChunkSize).toBe(FEISHU_DRIVE_CAPABILITIES.defaultChunkSize);
    expect(byDriver.feishu_drive?.maxChunkSize).toBe(FEISHU_DRIVE_CAPABILITIES.maxChunkSize);
    expect(byDriver.local?.defaultChunkSize).toBe(buildR2Capabilities(true).defaultChunkSize);
    expect(byDriver.r2?.defaultChunkSize).toBe(buildR2Capabilities(false).defaultChunkSize);
  });
});
