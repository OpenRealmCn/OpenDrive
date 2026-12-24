import { TG_CHUNK_SIZE, type DownloadUrlResponse } from '@shared/types';
import type { ProbedEndpoint } from '../api/client';

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let val = bytes / 1024;
  let u = 0;
  while (val >= 1024 && u < units.length - 1) {
    val /= 1024;
    u++;
  }
  return `${val.toFixed(val >= 100 ? 0 : val >= 10 ? 1 : 2)} ${units[u]}`;
}

export function triggerNativeDownload(url: string, fileName: string): void {
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.rel = 'noopener noreferrer';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

interface SaveFilePickerWindow extends Window {
  showSaveFilePicker?: (opts: {
    suggestedName?: string;
  }) => Promise<{
    createWritable: () => Promise<{
      write: (data: Uint8Array) => Promise<void>;
      close: () => Promise<void>;
      abort: () => Promise<void>;
    }>;
  }>;
}

/**
 * Segmented Range streaming downloader for Telegram files > 380 MiB (or when
 * failover across endpoints is desired). Requests 10 chunks (~190 MiB) per
 * Range call and streams directly to disk via File System Access API when
 * supported, falling back to Blob assembly otherwise.
 */
/**
 * Validate HTTP response status and Content-Range for a segmented Range download.
 * When expectedOffset > 0, a 200 full-file response or mismatched Content-Range start
 * MUST be rejected to prevent silent file corruption.
 */
export function validateSegmentResponse(
  status: number,
  contentRangeHeader: string | null,
  expectedOffset: number
): { ok: boolean; reason?: string } {
  if (expectedOffset === 0) {
    if (status === 200) return { ok: true };
    if (status !== 206) return { ok: false, reason: `HTTP ${status}` };
    if (!contentRangeHeader) return { ok: true };
    const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(contentRangeHeader.trim());
    if (!m || Number(m[1]) !== 0) {
      return { ok: false, reason: `非法的 Content-Range: ${contentRangeHeader}` };
    }
    return { ok: true };
  }

  // expectedOffset > 0: MUST be 206 with exact start byte match
  if (status !== 206) {
    return { ok: false, reason: `续传分片期望 HTTP 206，实际收到 HTTP ${status}` };
  }
  if (!contentRangeHeader) {
    return { ok: false, reason: 'HTTP 206 响应缺少 Content-Range 头' };
  }
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(contentRangeHeader.trim());
  if (!m) {
    return { ok: false, reason: `无法解析 Content-Range: ${contentRangeHeader}` };
  }
  const start = Number(m[1]);
  const end = Number(m[2]);
  if (start !== expectedOffset || end < start) {
    return {
      ok: false,
      reason: `Content-Range 起始偏移不匹配（期望 ${expectedOffset}，实际 ${start}）`,
    };
  }
  return { ok: true };
}

export async function downloadSegmentedWithFailover(opts: {
  getDownloadUrl: (endpointId?: string) => Promise<DownloadUrlResponse>;
  endpoints: ProbedEndpoint[];
  preferredEndpointId?: string;
  onProgress?: (loadedBytes: number, totalBytes: number, statusText: string) => void;
  signal?: AbortSignal;
}): Promise<void> {
  const { getDownloadUrl, endpoints, preferredEndpointId, onProgress, signal } = opts;
  const candidateIds: Array<string | undefined> = [];
  if (preferredEndpointId) candidateIds.push(preferredEndpointId);
  for (const ep of endpoints) {
    if (ep.enabled && !candidateIds.includes(ep.id)) {
      candidateIds.push(ep.id);
    }
  }
  if (candidateIds.length === 0) candidateIds.push(undefined);

  let epIdx = 0;
  let currentInfo = await getDownloadUrl(candidateIds[epIdx]);

  // Fast path: if not segmented-recommended (e.g. R2 presigned or small TG file), use native download
  if (!currentInfo.segmentedRecommended) {
    triggerNativeDownload(currentInfo.url, currentInfo.name);
    return;
  }

  const totalSize = currentInfo.size;
  const segmentBytes = 10 * TG_CHUNK_SIZE; // 10 Telegram chunks (~190 MiB) per segment

  const win = window as SaveFilePickerWindow;
  let writable: {
    write: (data: Uint8Array) => Promise<void>;
    close: () => Promise<void>;
    abort: () => Promise<void>;
  } | null = null;
  const fallbackParts: Uint8Array<ArrayBuffer>[] = [];

  if (typeof win.showSaveFilePicker === 'function') {
    const handle = await win.showSaveFilePicker({ suggestedName: currentInfo.name });
    writable = await handle.createWritable();
  }

  let offset = 0;
  try {
    while (offset < totalSize) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

      // Re-sign URL if within 60s of expiry
      if (Date.now() > currentInfo.expiresAt - 60_000) {
        currentInfo = await getDownloadUrl(candidateIds[epIdx]);
      }

      const end = Math.min(totalSize - 1, offset + segmentBytes - 1);
      onProgress?.(
        offset,
        totalSize,
        `分段流式下载中 (${formatBytes(offset)} / ${formatBytes(totalSize)})`
      );

      let resp: Response | null = null;
      let lastErr: unknown = null;

      for (let tryCount = 0; tryCount < candidateIds.length; tryCount++) {
        let resignedThisEndpoint = false;
        while (true) {
          try {
            const r = await fetch(currentInfo.url, {
              headers: { Range: `bytes=${offset}-${end}` },
              signal,
            });
            if (r.status === 403 && !resignedThisEndpoint) {
              // Re-sign expired link and immediately retry on the same endpoint
              resignedThisEndpoint = true;
              await r.body?.cancel().catch(() => {});
              currentInfo = await getDownloadUrl(candidateIds[epIdx]);
              continue;
            }
            const check = validateSegmentResponse(r.status, r.headers.get('Content-Range'), offset);
            if (check.ok) {
              resp = r;
              break;
            }
            await r.body?.cancel().catch(() => {});
            throw new Error(check.reason || `HTTP ${r.status}`);
          } catch (err) {
            lastErr = err;
            if (signal?.aborted) throw err;
            // Failover to next endpoint (if multiple endpoints exist)
            if (candidateIds.length > 1 && tryCount + 1 < candidateIds.length) {
              epIdx = (epIdx + 1) % candidateIds.length;
              onProgress?.(offset, totalSize, `当前入口异常，切换备用入口重试...`);
              currentInfo = await getDownloadUrl(candidateIds[epIdx]);
            }
            break;
          }
        }
        if (resp) break;
      }

      if (!resp || !resp.body) {
        throw lastErr instanceof Error ? lastErr : new Error('所有下载入口均不可用');
      }

      const reader = resp.body.getReader();
      let receivedInSeg = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          if (writable) {
            await writable.write(value);
          } else {
            const copy = new Uint8Array(value.byteLength);
            copy.set(value);
            fallbackParts.push(copy);
          }
          receivedInSeg += value.byteLength;
          onProgress?.(
            offset + receivedInSeg,
            totalSize,
            `分段流式下载中 (${formatBytes(offset + receivedInSeg)} / ${formatBytes(totalSize)})`
          );
        }
      }

      if (receivedInSeg === 0) {
        throw new Error('下载流提前中断');
      }
      offset += receivedInSeg;
    }

    if (writable) {
      await writable.close();
    } else {
      const blob = new Blob(fallbackParts, { type: currentInfo.mime || 'application/octet-stream' });
      const blobUrl = URL.createObjectURL(blob);
      triggerNativeDownload(blobUrl, currentInfo.name);
      window.setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
    }
    onProgress?.(totalSize, totalSize, '下载完成');
  } catch (err) {
    if (writable) {
      await writable.abort().catch(() => {});
    }
    throw err;
  }
}
