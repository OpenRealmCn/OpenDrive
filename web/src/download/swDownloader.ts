import type { DownloadPlan } from '@shared/types';

export interface SwDownloadProgress {
  planId: string;
  bytesSent: number;
  totalBytes: number;
  speedBps?: number;
  activeWorkers?: number;
  retries?: number;
  done: boolean;
}

const SW_PATH = '/opendrive-sw.js';
let regPromise: Promise<ServiceWorkerRegistration | null> | null = null;
const progressListeners = new Map<string, (p: SwDownloadProgress) => void>();
let messageListenerAttached = false;

function ensureMessageListener(): void {
  if (messageListenerAttached || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return;
  }
  messageListenerAttached = true;
  navigator.serviceWorker.addEventListener('message', (event) => {
    const data = event.data as (SwDownloadProgress & { type?: string }) | undefined;
    if (!data || data.type !== 'DOWNLOAD_PROGRESS' || !data.planId) return;
    const cb = progressListeners.get(data.planId);
    if (cb) {
      cb(data);
      if (data.done) {
        progressListeners.delete(data.planId);
      }
    }
  });
}

export function isSwDownloadSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    window.isSecureContext
  );
}

export async function ensureDownloadServiceWorker(): Promise<ServiceWorker | null> {
  if (!isSwDownloadSupported()) return null;
  ensureMessageListener();

  if (!regPromise) {
    regPromise = navigator.serviceWorker
      .register(SW_PATH, { scope: '/' })
      .catch(() => null);
  }
  const reg = await regPromise;
  if (!reg) return null;

  // Wait until active controller is ready (up to 4s)
  if (navigator.serviceWorker.controller) {
    return navigator.serviceWorker.controller;
  }
  const readyReg = await Promise.race([
    navigator.serviceWorker.ready,
    new Promise<null>((r) => window.setTimeout(() => r(null), 4000)),
  ]);
  return navigator.serviceWorker.controller || readyReg?.active || reg.active || null;
}

export async function registerPlanWithSw(plan: DownloadPlan): Promise<boolean> {
  const sw = await ensureDownloadServiceWorker();
  if (!sw) return false;

  return new Promise<boolean>((resolve) => {
    const channel = new MessageChannel();
    const timer = window.setTimeout(() => resolve(false), 3000);
    channel.port1.onmessage = (ev) => {
      window.clearTimeout(timer);
      resolve(Boolean(ev.data?.ok));
    };
    try {
      sw.postMessage({ type: 'REGISTER_PLAN', plan }, [channel.port2]);
    } catch {
      window.clearTimeout(timer);
      resolve(false);
    }
  });
}

/**
 * Registers a DownloadPlan with the Service Worker and triggers a native browser
 * streaming download via /__opendrive_dl/{planId}.
 * Returns true if SW download was started, false if caller should fall back.
 */
export async function startSwAcceleratedDownload(
  plan: DownloadPlan,
  onProgress?: (p: SwDownloadProgress) => void
): Promise<boolean> {
  const registered = await registerPlanWithSw(plan);
  if (!registered) return false;

  if (onProgress) {
    progressListeners.set(plan.planId, onProgress);
  }

  const downloadUrl = `/__opendrive_dl/${encodeURIComponent(plan.planId)}`;
  // Use a hidden iframe (not <a download>) so Chromium routes the navigation through the Service Worker!
  const iframe = document.createElement('iframe');
  iframe.style.display = 'none';
  iframe.src = downloadUrl;
  document.body.appendChild(iframe);
  window.setTimeout(() => iframe.remove(), 60_000);
  return true;
}

export function getSwDownloadUrl(planId: string): string {
  return `/__opendrive_dl/${encodeURIComponent(planId)}`;
}

export function getSwMediaUrl(planId: string): string {
  return `/__opendrive_media/${encodeURIComponent(planId)}`;
}
