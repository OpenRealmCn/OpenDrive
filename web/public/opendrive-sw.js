/* eslint-disable no-restricted-globals */
/**
 * OpenDrive Service Worker — Concurrent Streaming Download & Media Assembly
 *
 * Intercepts:
 *   - GET /__opendrive_dl/{planId}      -> attachment streaming download
 *   - GET /__opendrive_media/{planId}   -> inline media streaming with 206 Range seeking
 *
 * Features:
 *   - Cross-origin CORS fetch with credentials:'omit' (auth is in HMAC-signed chunk ticket)
 *   - Byte-capped buffering backpressure (64 MiB mobile / 256 MiB desktop)
 *   - Cache API plan persistence so iOS/Safari SW restarts can resume cleanly
 *   - Handshake (DOWNLOAD_STARTED) and fatal error (DOWNLOAD_ERROR) signaling to clients
 *   - Per-segment retry with exponential backoff, 429 Retry-After, intra-segment Range resume,
 *     and direct -> fallbackUrl proxy fallback
 */

const SW_VERSION = '2.0.0';
const PLAN_CACHE_NAME = 'opendrive-dl-plans-v1';
const DEFAULT_MAX_BUFFER_BYTES = 128 * 1024 * 1024; // 128 MiB fallback
const plans = new Map(); // planId -> DownloadPlan

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

async function persistPlan(plan) {
  try {
    if (typeof caches === 'undefined') return;
    const cache = await caches.open(PLAN_CACHE_NAME);
    const req = new Request('/__opendrive_plan_store/' + encodeURIComponent(plan.planId));
    const res = new Response(JSON.stringify(plan), {
      headers: { 'Content-Type': 'application/json' },
    });
    await cache.put(req, res);
  } catch {
    // Non-fatal: Cache API may be unavailable in private browsing
  }
}

async function loadPersistedPlan(planId) {
  try {
    if (typeof caches === 'undefined') return null;
    const cache = await caches.open(PLAN_CACHE_NAME);
    const req = new Request('/__opendrive_plan_store/' + encodeURIComponent(planId));
    const res = await cache.match(req);
    if (!res) return null;
    const plan = await res.json();
    if (!plan || (plan.expiresAt && plan.expiresAt <= Date.now())) {
      await cache.delete(req).catch(() => {});
      return null;
    }
    plans.set(planId, plan);
    return plan;
  } catch {
    return null;
  }
}

async function deletePersistedPlan(planId) {
  try {
    if (typeof caches === 'undefined') return;
    const cache = await caches.open(PLAN_CACHE_NAME);
    await cache.delete(new Request('/__opendrive_plan_store/' + encodeURIComponent(planId)));
  } catch {}
}

function pruneExpiredPlans() {
  const now = Date.now();
  for (const [id, plan] of plans.entries()) {
    if (plan.expiresAt && plan.expiresAt <= now) {
      plans.delete(id);
      void deletePersistedPlan(id);
    }
  }
}

async function broadcastToClients(msg) {
  try {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of all) {
      client.postMessage(msg);
    }
  } catch {}
}

self.addEventListener('message', (event) => {
  const data = event.data || {};
  const port = event.ports && event.ports[0];

  if (data.type === 'PING') {
    if (port) port.postMessage({ ok: true, version: SW_VERSION });
    return;
  }

  if (data.type === 'REGISTER_PLAN' && data.plan && data.plan.planId) {
    pruneExpiredPlans();
    plans.set(data.plan.planId, data.plan);
    event.waitUntil(
      persistPlan(data.plan).finally(() => {
        if (port) port.postMessage({ ok: true, planId: data.plan.planId, version: SW_VERSION });
      })
    );
    return;
  }

  if (data.type === 'CANCEL_PLAN' && data.planId) {
    plans.delete(data.planId);
    event.waitUntil(
      deletePersistedPlan(data.planId).finally(() => {
        if (port) port.postMessage({ ok: true });
      })
    );
    return;
  }
});

function encodeContentDisposition(filename, inline) {
  const safe = String(filename || 'download').replace(/[\r\n"\\]/g, '_');
  const encoded = encodeURIComponent(filename || 'download')
    .replace(/'/g, '%27')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/\*/g, '%2A');
  const type = inline ? 'inline' : 'attachment';
  return type + '; filename="' + safe + '"; filename*=UTF-8\'\'' + encoded;
}

function parseSingleRange(rangeHeader, totalSize) {
  if (!rangeHeader || !rangeHeader.startsWith('bytes=')) return null;
  const spec = rangeHeader.slice(6).split(',')[0].trim();
  const dash = spec.indexOf('-');
  if (dash < 0) return null;
  const startStr = spec.slice(0, dash).trim();
  const endStr = spec.slice(dash + 1).trim();

  if (startStr === '' && endStr !== '') {
    const suffix = Number(endStr);
    if (!Number.isInteger(suffix) || suffix <= 0) return 'invalid';
    const start = Math.max(0, totalSize - suffix);
    return { start, end: totalSize - 1 };
  }
  const start = Number(startStr);
  const end = endStr === '' ? totalSize - 1 : Number(endStr);
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end < start ||
    start >= totalSize
  ) {
    return 'invalid';
  }
  return { start, end: Math.min(end, totalSize - 1) };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isSameOriginUrl(url) {
  try {
    return new URL(url, self.location.href).origin === self.location.origin;
  } catch {
    return false;
  }
}

/**
 * Fetches one segment slice [sliceStart..sliceEnd] (file-global byte coordinates)
 * with retry, 429 Retry-After backoff, intra-segment Range resume, and direct->proxy fallback.
 */
async function fetchSegmentSlice(seg, sliceStart, sliceEnd, state) {
  const expectedLen = sliceEnd - sliceStart + 1;
  let receivedParts = [];
  let receivedLen = 0;
  let useFallback = false;
  const maxAttempts = 5;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (state.aborted) {
      throw new Error('Download aborted');
    }

    if (state.pausedUntil > Date.now()) {
      await sleep(state.pausedUntil - Date.now());
    }

    const isDirect = Boolean(seg.direct) && !useFallback;
    const url = isDirect ? seg.url : seg.fallbackUrl || seg.url;
    const reqStart = sliceStart + receivedLen;
    const reqEnd = sliceEnd;
    const needRange = isDirect || reqStart > seg.start || reqEnd < seg.end;

    const headers = {};
    if (isDirect) {
      headers['Range'] = 'bytes=' + reqStart + '-' + reqEnd;
    } else if (needRange) {
      const localStart = reqStart - seg.start;
      const localEnd = reqEnd - seg.start;
      headers['Range'] = 'bytes=' + localStart + '-' + localEnd;
    }

    const sameOrigin = isSameOriginUrl(url);

    try {
      const res = await fetch(url, {
        method: 'GET',
        headers,
        credentials: 'omit',
        mode: sameOrigin ? 'same-origin' : 'cors',
      });

      if (res.status === 429) {
        const ra = Number(res.headers.get('retry-after') || '5');
        const waitMs = (Number.isFinite(ra) && ra > 0 ? ra : 5) * 1000;
        state.pausedUntil = Math.max(state.pausedUntil, Date.now() + waitMs);
        state.concurrency = Math.max(1, state.concurrency - 1);
        state.retries++;
        continue;
      }

      if ((res.status === 403 || res.status === 401 || res.status === 0) && isDirect && seg.fallbackUrl) {
        useFallback = true;
        state.retries++;
        continue;
      }

      if (!res.ok && res.status !== 206) {
        if (res.status === 404 || res.status === 410 || res.status === 403) {
          throw new Error('FATAL_HTTP_' + res.status);
        }
        throw new Error('HTTP ' + res.status);
      }

      // First successful upstream response confirms download has truly started
      if (!state.startedNotified) {
        state.startedNotified = true;
        void broadcastToClients({ type: 'DOWNLOAD_STARTED', planId: state.planId });
      }

      const reader = res.body && res.body.getReader();
      if (!reader) {
        const buf = new Uint8Array(await res.arrayBuffer());
        receivedParts.push(buf);
        receivedLen += buf.byteLength;
      } else {
        while (true) {
          if (state.aborted) {
            await reader.cancel().catch(() => {});
            throw new Error('Download aborted');
          }
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            receivedParts.push(value);
            receivedLen += value.byteLength;
          }
        }
      }

      if (receivedLen >= expectedLen) {
        const merged = new Uint8Array(expectedLen);
        let pos = 0;
        for (const p of receivedParts) {
          const take = Math.min(p.byteLength, expectedLen - pos);
          if (take > 0) {
            merged.set(p.subarray(0, take), pos);
            pos += take;
          }
        }
        return merged;
      }

      state.retries++;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (state.aborted) throw err;
      if (msg.startsWith('FATAL_HTTP_')) {
        throw err;
      }
      if (isDirect && seg.fallbackUrl && attempt >= 1) {
        useFallback = true;
      }
      state.retries++;
      if (attempt === maxAttempts - 1) {
        throw err;
      }
      const backoffMs = Math.min(10000, 600 * Math.pow(2, attempt) + Math.floor(Math.random() * 250));
      await sleep(backoffMs);
    }
  }

  throw new Error('Segment ' + seg.index + ' failed after retries');
}

function buildStreamingResponse(plan, rangeObj, inline) {
  const totalSize = plan.size;

  if (totalSize === 0) {
    void broadcastToClients({ type: 'DOWNLOAD_STARTED', planId: plan.planId });
    const headers = new Headers({
      'Content-Type': plan.mime || 'application/octet-stream',
      'Content-Length': '0',
      'Content-Disposition': encodeContentDisposition(plan.name, inline),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    });
    return new Response(new Uint8Array(0), { status: 200, headers });
  }

  const reqStart = rangeObj ? rangeObj.start : 0;
  const reqEnd = rangeObj ? rangeObj.end : totalSize - 1;
  const outLen = reqEnd - reqStart + 1;

  const tasks = [];
  for (const seg of plan.segments) {
    if (seg.end < reqStart) continue;
    if (seg.start > reqEnd) break;
    tasks.push({
      seg,
      sliceStart: Math.max(seg.start, reqStart),
      sliceEnd: Math.min(seg.end, reqEnd),
    });
  }

  const maxBufferBytes =
    typeof plan.maxBufferBytes === 'number' && plan.maxBufferBytes >= 8 * 1024 * 1024
      ? plan.maxBufferBytes
      : DEFAULT_MAX_BUFFER_BYTES;

  const state = {
    planId: plan.planId,
    aborted: false,
    pausedUntil: 0,
    concurrency: Math.max(1, Math.min(6, plan.concurrency || 4)),
    maxBufferBytes,
    bufferedBytes: 0,
    inFlightBytes: 0,
    retries: 0,
    bytesSent: 0,
    startedAt: Date.now(),
    lastProgressAt: 0,
    startedNotified: false,
  };

  let nextToFetch = 0;
  let nextToEmit = 0;
  let activeWorkers = 0;
  const readyBuffers = new Map(); // taskIdx -> Uint8Array
  let fatalError = null;
  let waiterResolve = null;

  function notifyWaiter() {
    if (waiterResolve) {
      const fn = waiterResolve;
      waiterResolve = null;
      fn();
    }
  }

  function scheduleWorkers() {
    if (state.aborted || fatalError) return;
    while (activeWorkers < state.concurrency && nextToFetch < tasks.length) {
      const nextTask = tasks[nextToFetch];
      const taskBytes = nextTask.sliceEnd - nextTask.sliceStart + 1;
      // Byte-capped buffering backpressure: always allow at least 1 active worker so large chunks never deadlock
      if (
        activeWorkers > 0 &&
        state.bufferedBytes + state.inFlightBytes + taskBytes > state.maxBufferBytes
      ) {
        break;
      }
      const taskIdx = nextToFetch++;
      activeWorkers++;
      state.inFlightBytes += taskBytes;
      fetchSegmentSlice(nextTask.seg, nextTask.sliceStart, nextTask.sliceEnd, state)
        .then((buf) => {
          state.inFlightBytes = Math.max(0, state.inFlightBytes - taskBytes);
          readyBuffers.set(taskIdx, buf);
          state.bufferedBytes += buf.byteLength;
          activeWorkers--;
          scheduleWorkers();
          notifyWaiter();
        })
        .catch((err) => {
          state.inFlightBytes = Math.max(0, state.inFlightBytes - taskBytes);
          fatalError = err;
          activeWorkers--;
          void broadcastToClients({
            type: 'DOWNLOAD_ERROR',
            planId: plan.planId,
            message: err instanceof Error ? err.message : String(err),
          });
          notifyWaiter();
        });
    }
  }

  function emitProgress(done) {
    const now = Date.now();
    if (!done && now - state.lastProgressAt < 250) return;
    state.lastProgressAt = now;
    const elapsedSec = Math.max(0.05, (now - state.startedAt) / 1000);
    void broadcastToClients({
      type: 'DOWNLOAD_PROGRESS',
      planId: plan.planId,
      bytesSent: state.bytesSent,
      totalBytes: outLen,
      speedBps: Math.round(state.bytesSent / elapsedSec),
      activeWorkers,
      retries: state.retries,
      done,
    });
  }

  const stream = new ReadableStream({
    start() {
      scheduleWorkers();
    },
    async pull(controller) {
      while (true) {
        if (state.aborted) {
          controller.close();
          return;
        }
        if (fatalError) {
          controller.error(fatalError);
          return;
        }
        if (nextToEmit >= tasks.length) {
          emitProgress(true);
          controller.close();
          return;
        }
        const buf = readyBuffers.get(nextToEmit);
        if (buf) {
          readyBuffers.delete(nextToEmit);
          state.bufferedBytes = Math.max(0, state.bufferedBytes - buf.byteLength);
          nextToEmit++;
          state.bytesSent += buf.byteLength;
          controller.enqueue(buf);
          emitProgress(nextToEmit >= tasks.length);
          scheduleWorkers();
          return;
        }
        scheduleWorkers();
        await new Promise((resolve) => {
          waiterResolve = resolve;
        });
      }
    },
    cancel() {
      state.aborted = true;
      readyBuffers.clear();
      state.bufferedBytes = 0;
      notifyWaiter();
    },
  });

  const headers = new Headers({
    'Content-Type': plan.mime || 'application/octet-stream',
    'Content-Length': String(outLen),
    'Content-Disposition': encodeContentDisposition(plan.name, inline),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
  });
  if (rangeObj) {
    headers.set('Content-Range', 'bytes ' + reqStart + '-' + reqEnd + '/' + totalSize);
  }

  return new Response(stream, {
    status: rangeObj ? 206 : 200,
    headers,
  });
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  const isDl = url.pathname.startsWith('/__opendrive_dl/');
  const isMedia = url.pathname.startsWith('/__opendrive_media/');
  if (!isDl && !isMedia) return;

  const prefix = isDl ? '/__opendrive_dl/' : '/__opendrive_media/';
  const planId = decodeURIComponent(url.pathname.slice(prefix.length));

  event.respondWith(
    (async () => {
      pruneExpiredPlans();
      let plan = plans.get(planId);
      if (!plan) {
        plan = await loadPersistedPlan(planId);
      }
      if (!plan) {
        void broadcastToClients({
          type: 'DOWNLOAD_ERROR',
          planId,
          message: 'Download plan not found or expired',
        });
        return new Response('Download plan not found or expired', { status: 404 });
      }

      const rangeHeader = event.request.headers.get('Range');
      let rangeObj = null;
      if (rangeHeader && plan.size > 0) {
        const parsed = parseSingleRange(rangeHeader, plan.size);
        if (parsed === 'invalid') {
          return new Response('Range Not Satisfiable', {
            status: 416,
            headers: { 'Content-Range': 'bytes */' + plan.size },
          });
        }
        rangeObj = parsed;
      }

      return buildStreamingResponse(plan, rangeObj, isMedia);
    })()
  );
});
