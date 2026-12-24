import { describe, expect, it } from 'vitest';
import {
  downloadSegmentedWithFailover,
  validateSegmentResponse,
} from '../src/download/downloader';

describe('Review fix 5: frontend segmented downloader boundary validation & 403 single-endpoint retry', () => {
  it('rejects HTTP 200 or mismatched Content-Range when offset > 0', () => {
    expect(validateSegmentResponse(200, null, 0).ok).toBe(true);
    expect(validateSegmentResponse(206, 'bytes 0-99/500', 0).ok).toBe(true);
    expect(validateSegmentResponse(200, null, 100).ok).toBe(false);
    expect(validateSegmentResponse(206, null, 100).ok).toBe(false);
    expect(validateSegmentResponse(206, 'bytes 0-199/500', 100).ok).toBe(false);
    expect(validateSegmentResponse(206, 'bytes 100-199/500', 100).ok).toBe(true);
  });

  it('re-signs and retries immediately on 403 even with a single endpoint', async () => {
    const origWindow = (globalThis as Record<string, unknown>).window;
    const origFetch = globalThis.fetch;
    const written: Uint8Array[] = [];

    (globalThis as Record<string, unknown>).window = {
      showSaveFilePicker: async () => ({
        createWritable: async () => ({
          write: async (chunk: Uint8Array) => {
            written.push(new Uint8Array(chunk));
          },
          close: async () => {},
          abort: async () => {},
        }),
      }),
    };

    let signCalls = 0;
    let fetchCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      fetchCalls++;
      const url = String(input);
      if (url.includes('sig=expired')) {
        return new Response('Forbidden', { status: 403 });
      }
      return new Response(new Uint8Array([10, 20, 30, 40]), {
        status: 206,
        headers: { 'Content-Range': 'bytes 0-3/4' },
      });
    }) as typeof fetch;

    try {
      await downloadSegmentedWithFailover({
        endpoints: [
          {
            id: 'dl-cf',
            name: 'CF',
            baseUrl: 'https://dl-cf.example.com',
            enabled: true,
            priority: 100,
            monthlyQuotaBytes: null,
            isCdn: false,
            healthy: true,
            latencyMs: 50,
          },
        ],
        preferredEndpointId: 'dl-cf',
        getDownloadUrl: async () => {
          signCalls++;
          return {
            url:
              signCalls === 1
                ? 'https://dl-cf.example.com/d/f1?sig=expired'
                : 'https://dl-cf.example.com/d/f1?sig=fresh',
            expiresAt: Date.now() + 600_000,
            driver: 'telegram',
            mode: 'proxy',
            size: 4,
            name: 'big.bin',
            mime: 'application/octet-stream',
            segmentedRecommended: true,
            maxSingleRequestBytes: 398_458_880,
            endpointId: 'dl-cf',
          };
        },
      });
      expect(signCalls).toBe(2);
      expect(fetchCalls).toBe(2);
      expect(written.length).toBe(1);
      expect(Array.from(written[0]!)).toEqual([10, 20, 30, 40]);
    } finally {
      globalThis.fetch = origFetch;
      if (origWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = origWindow;
      }
    }
  });
});
