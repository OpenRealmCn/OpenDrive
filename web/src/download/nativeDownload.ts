import type { DownloadUrlResponse } from '@shared/types';
import { isSwDownloadSupported, startSwAcceleratedDownload } from './swDownloader';

/**
 * Default download path: hand a signed direct / dl-node URL (served with
 * Content-Disposition: attachment) to the browser, so the browser's own
 * download manager (with its own Range/resume support) handles the transfer.
 * Nothing is buffered in page memory.
 */
export function triggerBrowserDownload(url: string, fileName?: string): void {
  const a = document.createElement('a');
  a.href = url;
  if (fileName) a.download = fileName;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  window.setTimeout(() => a.remove(), 1000);
}

export const SW_ACCEL_PREF_KEY = 'opendrive.swDownloadAcceleration';

/** Per-browser user preference: 'on' | 'off' | null (follow admin default). */
export function getSwAccelUserPref(): 'on' | 'off' | null {
  try {
    const v = localStorage.getItem(SW_ACCEL_PREF_KEY);
    return v === 'on' || v === 'off' ? v : null;
  } catch {
    return null;
  }
}

export function setSwAccelUserPref(v: 'on' | 'off' | null): void {
  try {
    if (v === null) localStorage.removeItem(SW_ACCEL_PREF_KEY);
    else localStorage.setItem(SW_ACCEL_PREF_KEY, v);
  } catch {
    // ignore
  }
}

export function isMobileBrowser(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/Android|iPhone|iPad|iPod|Mobile|Silk|Opera Mini/i.test(ua)) return true;
  // iPadOS desktop UA
  return navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
}

/** Concurrent SW acceleration is opt-in and only used on desktop browsers with SW support. */
export function shouldUseSwAcceleration(adminEnabled: boolean): boolean {
  if (!adminEnabled) return false;
  if (getSwAccelUserPref() === 'off') return false;
  if (!isSwDownloadSupported()) return false;
  if (isMobileBrowser()) return false;
  return true;
}

export async function downloadViaBrowser(opts: {
  getDownloadUrl: () => Promise<DownloadUrlResponse>;
  getPlan?: () => Promise<import('@shared/types').DownloadPlan>;
  allowSwAcceleration: boolean;
  onNote?: (note: string) => void;
}): Promise<'native' | 'sw'> {
  const info = await opts.getDownloadUrl();
  if (opts.allowSwAcceleration && opts.getPlan && info.size >= 8 * 1024 * 1024) {
    try {
      const plan = await opts.getPlan();
      const started = await startSwAcceleratedDownload(plan);
      if (started) return 'sw';
    } catch {
      // fall through to native
    }
    opts.onNote?.('并发加速不可用，已改用浏览器下载');
  }
  triggerBrowserDownload(info.url, info.name);
  return 'native';
}
