/* OpenDrive Service Worker — Concurrent Chunk Streaming Download & Media Range */
'use strict';

const SW_VERSION = '1.4.0';
const DL_PREFIX = '/__opendrive_dl/';
const MEDIA_PREFIX = '/__opendrive_media/';

/** @type {Map<string, any>} */
const plans = new Map();

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;

  if (data.type === 'REGISTER_PLAN' && data.plan && data.plan.planId) {
    // Prune expired plans
    const now = Date.now();
    for (const [id, p] of plans.entries()) {
      if (p.expiresAt && p.expiresAt < now - 60_000) {
        plans.delete(id);
      }
    }
    plans.set(data.plan.planId, {
      ...data.plan,
      clientId: event.source && 'id' in event.source ? event.source.id : null,
    });
    if (event.ports && event.ports[0]) {
      event.ports[0].postMessage({ ok: true, planId: data.plan.planId, version: SW_VERSION });
    }
  } else if (data.type === 'REMOVE_PLAN' && data.planId) {
    plans.delete(data.planId);
  } else if (data.type === 'PING') {
    if (event.ports && event.ports[0]) {
      event.ports[0].postMessage({ ok: true, version: SW_VERSION });
    }
  }
});

function parseRange(header, totalSize) {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed.toLowerCase().startsWith('bytes=')) return 'invalid';
  const spec = trimmed.slice(6).trim();
  if (!spec || spec.includes(',') || totalSize <= 0) return 'invalid';
  const dash = spec.indexOf('-');
  if (dash < 0) return 'invalid';
  const s = spec.slice(0, dash).trim();
  const e = spec.slice(dash + 1).trim();
  if (s === '' && e === '') return 'invalid';
  if (s === '') {
    const suffix = Number(e);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'invalid';
    return { start: Math.max(0, totalSize - suffix), end: totalSize - 1 };
  }
  const start = Number(s);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) return 'invalid';
  if (e === '') return { start, end: totalSize - 1 };
  const end = Math.min(Number(e), totalSize - 1);
  if (!Number.isSafeInteger(end) || end < start) return 'invalid';
  return { start, end };
}

function encodeRfc5987(str) {
  return encodeURIComponent(str).replace(
    /['()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()
  );
}

async function notifyClient(clientId, message) {
  if (!clientId) return;
  try {
    const client = await self.clients.get(clientId);
    if (client) client.postMessage(message);
  } catch {
    // ignore
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Fetches a byte slice [sliceStart..sliceEnd] of a segment with retry, 429 global backoff,
 * intra-segment Range resume, and direct->proxy fallback.
 */
async function fetchSegmentBytes(seg, sliceStart, sliceEnd, state) {
  const expectedLen = sliceEnd - sliceStart + 1;
  const maxRetries = 5;
  let useFallback = false;
  let receivedParts = [];
  let receivedLen = 0;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (state.aborted) throw new Error('Download aborted');

    // Global 429 cooldown
    const cooldown = state.pausedUntil - Date.now();
    if (cooldown > 0) {
      await sleep(cooldown);
    }

    const url = useFallback && seg.fallbackUrl ? seg.fallbackUrl : seg.url;
    const isDirect = !useFallback && seg.direct;
    const reqStart = sliceStart + receivedLen;
    const reqEnd = sliceEnd;
    const needRange = isDirect
      ? true // Direct R2/CDN URL is whole-file, always send absolute file Range
      : reqStart > seg.start || reqEnd < seg.end; // Proxy URL is per-segment

    const headers = {};
    if (isDirect) {
      headers['Range'] = 'bytes=' + reqStart + '-' + reqEnd;
    } else if (needRange) {
      const localStart = reqStart - seg.start;
      const localEnd = reqEnd - seg.start;
      headers['Range'] = 'bytes=' + localStart + '-' + localEnd;
    }

    try {
      const res = await fetch(url, {
        method: 'GET',
        headers,
        credentials: isDirect ? 'omit' : 'include',
        mode: isDirect ? 'cors' : 'same-origin',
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
        throw new Error('HTTP ' + res.status);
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
        // Merge into single Uint8Array of exact expectedLen
        const merged = new Uint8Array(expectedLen);
        let pos = 0;
        for (const p of receivedParts) {
          const take = Math.min(p.byteLength, expectedLen - pos);
          if (take > 0) {
            merged.set(p.subarray(0, take), pos);
            pos += take;
          }
          if (pos >= expectedLen) break;
        }
        return merged;
      }

      // Partial read interrupted mid-segment -> retry resuming from receivedLen
      state.retries++;
      await sleep(Math.min(8000, 500 * Math.pow(2, attempt)));
    } catch (err) {
      if (state.aborted) throw err;
      if (isDirect && seg.fallbackUrl && !useFallback) {
        useFallback = true;
        receivedParts = [];
        receivedLen = 0;
        state.retries++;
        continue;
      }
      if (attempt >= maxRetries) throw err;
      state.retries++;
      await sleep(Math.min(10000, 600 * Math.pow(2, attempt)));
    }
  }
  throw new Error('Exceeded max retries for segment ' + seg.index);
}

function handlePlanRequest(request, plan, isMedia) {
  if (plan.size === 0) {
    const headers = new Headers({
      'Content-Type': isMedia ? plan.mime || 'application/octet-stream' : 'application/octet-stream',
      'Content-Length': '0',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    });
    if (!isMedia) {
      headers.set('Content-Disposition', "attachment; filename*=UTF-8''" + encodeRfc5987(plan.name));
    }
    return new Response(new Uint8Array(0), { status: 200, headers });
  }

  const rangeHeader = request.headers.get('Range');
  const parsedRange = parseRange(rangeHeader, plan.size);
  if (parsedRange === 'invalid') {
    return new Response('Range Not Satisfiable', {
      status: 416,
      headers: { 'Content-Range': 'bytes */' + plan.size },
    });
  }

  const reqStart = parsedRange ? parsedRange.start : 0;
  const reqEnd = parsedRange ? parsedRange.end : plan.size - 1;
  const totalOut = reqEnd - reqStart + 1;

  // Build ordered list of segment slices intersecting [reqStart..reqEnd]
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

  const maxConcurrency = isMedia ? 2 : Math.max(1, Math.min(8, Number(plan.concurrency) || 4));
  // Bounded memory: hold at most concurrency + 2 completed/in-flight segments in RAM!
  const maxBufferedSlots = maxConcurrency + 2;

  const state = {
    aborted: false,
    pausedUntil: 0,
    concurrency: maxConcurrency,
    retries: 0,
    nextFetchIdx: 0,
    nextEmitIdx: 0,
    inFlight: 0,
    bytesSent: 0,
    startedAt: Date.now(),
    lastReportAt: 0,
  };

  /** @type {Map<number, Uint8Array>} */
  const readyBuffers = new Map();
  let streamError = null;
  let wakeUp = null;

  const notifyWake = () => {
    if (wakeUp) {
      const fn = wakeUp;
      wakeUp = null;
      fn();
    }
  };

  const pumpFetches = () => {
    if (state.aborted || streamError) return;
    while (
      state.inFlight < state.concurrency &&
      state.nextFetchIdx < tasks.length &&
      readyBuffers.size + state.inFlight < maxBufferedSlots
    ) {
      const idx = state.nextFetchIdx++;
      const task = tasks[idx];
      state.inFlight++;
      fetchSegmentBytes(task.seg, task.sliceStart, task.sliceEnd, state)
        .then((bytes) => {
          state.inFlight--;
          if (!state.aborted) {
            readyBuffers.set(idx, bytes);
            notifyWake();
            pumpFetches();
          }
        })
        .catch((err) => {
          state.inFlight--;
          streamError = err;
          notifyWake();
        });
    }
  };

  const stream = new ReadableStream({
    start() {
      pumpFetches();
    },
    async pull(controller) {
      while (true) {
        if (streamError) {
          controller.error(streamError);
          return;
        }
        if (state.nextEmitIdx >= tasks.length) {
          controller.close();
          notifyClient(plan.clientId, {
            type: 'DOWNLOAD_PROGRESS',
            planId: plan.planId,
            bytesSent: totalOut,
            totalBytes: totalOut,
            done: true,
            retries: state.retries,
          });
          return;
        }
        const buf = readyBuffers.get(state.nextEmitIdx);
        if (buf) {
          readyBuffers.delete(state.nextEmitIdx);
          state.nextEmitIdx++;
          state.bytesSent += buf.byteLength;
          controller.enqueue(buf);
          // Immediately trigger backpressure-aware prefetch for next slot
          pumpFetches();

          const now = Date.now();
          if (now - state.lastReportAt >= 250 || state.bytesSent >= totalOut) {
            state.lastReportAt = now;
            const elapsedSec = Math.max(0.1, (now - state.startedAt) / 1000);
            notifyClient(plan.clientId, {
              type: 'DOWNLOAD_PROGRESS',
              planId: plan.planId,
              bytesSent: state.bytesSent,
              totalBytes: totalOut,
              speedBps: Math.round(state.bytesSent / elapsedSec),
              activeWorkers: state.inFlight,
              retries: state.retries,
              done: state.bytesSent >= totalOut,
            });
          }
          return;
        }
        pumpFetches();
        await new Promise((r) => {
          wakeUp = r;
        });
      }
    },
    cancel() {
      state.aborted = true;
      readyBuffers.clear();
      notifyWake();
    },
  });

  const headers = new Headers({
    'Content-Type': isMedia ? plan.mime || 'application/octet-stream' : 'application/octet-stream',
    'Content-Length': String(totalOut),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  if (!isMedia) {
    headers.set('Content-Disposition', "attachment; filename*=UTF-8''" + encodeRfc5987(plan.name));
  }
  if (parsedRange) {
    headers.set('Content-Range', 'bytes ' + reqStart + '-' + reqEnd + '/' + plan.size);
  }

  return new Response(stream, {
    status: parsedRange ? 206 : 200,
    headers,
  });
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (event.request.method !== 'GET') return;

  if (url.pathname.startsWith(DL_PREFIX)) {
    const planId = decodeURIComponent(url.pathname.slice(DL_PREFIX.length));
    const plan = plans.get(planId);
    if (!plan) {
      event.respondWith(new Response('Download plan not found or expired', { status: 404 }));
      return;
    }
    event.respondWith(handlePlanRequest(event.request, plan, false));
    return;
  }

  if (url.pathname.startsWith(MEDIA_PREFIX)) {
    const planId = decodeURIComponent(url.pathname.slice(MEDIA_PREFIX.length));
    const plan = plans.get(planId);
    if (!plan) {
      event.respondWith(new Response('Media plan not found or expired', { status: 404 }));
      return;
    }
    event.respondWith(handlePlanRequest(event.request, plan, true));
  }
});
