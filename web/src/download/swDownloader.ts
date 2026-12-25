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
const MOBILE_MAX_BUFFER_BYTES = 64 * 1024 * 1024;   // 64 MiB on mobile
const DESKTOP_MAX_BUFFER_BYTES = 256 * 1024 * 1024; // 256 MiB on desktop
const HANDSHAKE_TIMEOUT_MS = 8000;

let regPromise: Promise<ServiceWorkerRegistration | null> | null = null;
const progressListeners = new Map<string, (p: SwDownloadProgress) => void>();
const startWaiters = new Map<string, { resolve: (ok: boolean) => void; timer: number }>();
const errorListeners = new Map<string, (message: string) => void>();
let messageListenerAttached = false;

function isMobileViewport(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  return (navigator.maxTouchPoints > 0 && window.innerWidth < 900) || /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
}

function ensureMessageListener(): void {
  if (messageListenerAttached || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return;
  }
  messageListenerAttached = true;
  navigator.serviceWorker.addEventListener('message', (event) => {
    const data = event.data as
      | (SwDownloadProgress & { type?: string; message?: string })
      | undefined;
    if (!data || !data.planId) return;

    if (data.type === 'DOWNLOAD_STARTED') {
      const waiter = startWaiters.get(data.planId);
      if (waiter) {
        window.clearTimeout(waiter.timer);
        startWaiters.delete(data.planId);
        waiter.resolve(true);
      }
      return;
    }

    if (data.type === 'DOWNLOAD_ERROR') {
      const msg = data.message || 'Service Worker 下载失败';
      const waiter = startWaiters.get(data.planId);
      if (waiter) {
        window.clearTimeout(waiter.timer);
        startWaiters.delete(data.planId);
        waiter.resolve(false);
      } else {
        const onErr = errorListeners.get(data.planId);
        if (onErr) {
          errorListeners.delete(data.planId);
          progressListeners.delete(data.planId);
          onErr(msg);
        }
      }
      return;
    }

    if (data.type === 'DOWNLOAD_PROGRESS') {
      const cb = progressListeners.get(data.planId);
      if (cb) {
        cb(data);
        if (data.done) {
          progressListeners.delete(data.planId);
          errorListeners.delete(data.planId);
        }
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

  // Ensure SW is actually controlling this page (otherwise iframe fetch won't be intercepted!)
  if (navigator.serviceWorker.controller) {
    return navigator.serviceWorker.controller;
  }

  await Promise.race([
    navigator.serviceWorker.ready,
    new Promise<null>((r) => window.setTimeout(() => r(null), 3000)),
  ]);

  if (!navigator.serviceWorker.controller) {
    await new Promise<void>((resolve) => {
      const t = window.setTimeout(resolve, 1500);
      navigator.serviceWorker.addEventListener(
        'controllerchange',
        () => {
          window.clearTimeout(t);
          resolve();
        },
        { once: true }
      );
    });
  }

  return navigator.serviceWorker.controller || null;
}

export async function registerPlanWithSw(plan: DownloadPlan): Promise<boolean> {
  const sw = await ensureDownloadServiceWorker();
  if (!sw) return false;

  const enrichedPlan: DownloadPlan = {
    ...plan,
    maxBufferBytes:
      plan.maxBufferBytes ??
      (isMobileViewport() ? MOBILE_MAX_BUFFER_BYTES : DESKTOP_MAX_BUFFER_BYTES),
  };

  return new Promise<boolean>((resolve) => {
    const channel = new MessageChannel();
    const timer = window.setTimeout(() => resolve(false), 3000);
    channel.port1.onmessage = (ev) => {
      window.clearTimeout(timer);
      resolve(Boolean(ev.data?.ok));
    };
    try {
      sw.postMessage({ type: 'REGISTER_PLAN', plan: enrichedPlan }, [channel.port2]);
    } catch {
      window.clearTimeout(timer);
      resolve(false);
    }
  });
}

/**
 * Registers a DownloadPlan with the Service Worker, triggers /__opendrive_dl/{planId},
 * and waits for the SW DOWNLOAD_STARTED handshake before returning true.
 * Returns false if SW is not controlling, registration fails, or the first segment fails,
 * so the caller automatically falls back to the normal downloader.
 */
export async function startSwAcceleratedDownload(
  plan: DownloadPlan,
  onProgress?: (p: SwDownloadProgress) => void,
  onRuntimeError?: (message: string) => void
): Promise<boolean> {
  const registered = await registerPlanWithSw(plan);
  if (!registered) return false;

  if (onProgress) {
    progressListeners.set(plan.planId, onProgress);
  }
  if (onRuntimeError) {
    errorListeners.set(plan.planId, onRuntimeError);
  }

  const handshakePromise = new Promise<boolean>((resolve) => {
    const timer = window.setTimeout(() => {
      startWaiters.delete(plan.planId);
      resolve(false);
    }, HANDSHAKE_TIMEOUT_MS);
    startWaiters.set(plan.planId, { resolve, timer });
  });

  const downloadUrl = `/__opendrive_dl/${encodeURIComponent(plan.planId)}`;
  // Anchor navigation: the SW responds with Content-Disposition: attachment,
  // so the browser download manager takes over the streamed response.
  const anchor = document.createElement('a');
  anchor.href = downloadUrl;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  const iframe = anchor;

  const started = await handshakePromise;
  if (!started) {
    progressListeners.delete(plan.planId);
    errorListeners.delete(plan.planId);
    iframe.remove();
    return false;
  }

  window.setTimeout(() => iframe.remove(), 60_000);
  return true;
}

export function getSwDownloadUrl(planId: string): string {
  return `/__opendrive_dl/${encodeURIComponent(planId)}`;
}

export function getSwMediaUrl(planId: string): string {
  return `/__opendrive_media/${encodeURIComponent(planId)}`;
}
