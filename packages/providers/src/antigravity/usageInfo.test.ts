/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'bun:test';
import {
  ANTIGRAVITY_USER_AGENT,
  fetchAntigravityUsage,
  formatAntigravityUsage,
} from './usageInfo.js';

interface RecordedRequest {
  url: string;
  init: RequestInit | undefined;
}

function recordingFetch(
  responses: Array<{ status: number; body?: unknown } | Error>,
): {
  fetch: typeof globalThis.fetch;
  requests: RecordedRequest[];
} {
  const requests: RecordedRequest[] = [];
  let index = 0;
  const fetchMock = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(input), init });
      const response = responses[index++] as
        | { status: number; body?: unknown }
        | Error;
      if (response instanceof Error) {
        throw response;
      }
      const body = response.body;
      return {
        ok: response.status >= 200 && response.status < 300,
        status: response.status,
        statusText: '',
        json: async () => {
          if (typeof body === 'string') {
            return JSON.parse(body);
          }
          return body;
        },
      } as Response;
    },
  );
  return { fetch: fetchMock as unknown as typeof globalThis.fetch, requests };
}

const LOAD_CODE_ASSIST_URL =
  'https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist';
const RETRIEVE_QUOTA_URL =
  'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary';

const quotaSummaryBody = {
  groups: [
    {
      id: 'g1',
      buckets: [
        {
          id: 'gemini-5h',
          remainingFraction: 0.5,
          resetTime: '2026-02-05T14:00:00Z',
        },
        {
          id: 'gemini-weekly',
          remainingFraction: 0.8,
          resetTime: '2026-02-10T10:00:00Z',
        },
      ],
    },
  ],
};

describe('antigravity usageInfo', () => {
  describe('fetchAntigravityUsage', () => {
    it('should return null for empty access token without any request', async () => {
      const { fetch, requests } = recordingFetch([]);
      const result = await fetchAntigravityUsage(fetch, '');
      expect(result).toBeNull();
      expect(requests).toHaveLength(0);
    });

    it('resolves the project via loadCodeAssist then fetches the quota summary', async () => {
      const { fetch, requests } = recordingFetch([
        { status: 200, body: { cloudaicompanionProject: 'proj-42' } },
        { status: 200, body: quotaSummaryBody },
      ]);

      const result = await fetchAntigravityUsage(fetch, 'token-abc');

      expect(requests).toHaveLength(2);
      expect(requests[0]?.url).toBe(LOAD_CODE_ASSIST_URL);
      expect(requests[0]?.init?.method).toBe('POST');
      expect(requests[0]?.init?.body).toBe(
        JSON.stringify({ metadata: { ideType: 'ANTIGRAVITY' } }),
      );
      expect(new Headers(requests[0]?.init?.headers).get('authorization')).toBe(
        'Bearer token-abc',
      );
      expect(new Headers(requests[0]?.init?.headers).get('user-agent')).toBe(
        ANTIGRAVITY_USER_AGENT,
      );
      expect(requests[1]?.url).toBe(RETRIEVE_QUOTA_URL);
      expect(requests[1]?.init?.method).toBe('POST');
      expect(requests[1]?.init?.body).toBe(
        JSON.stringify({ project: 'proj-42' }),
      );
      expect(new Headers(requests[1]?.init?.headers).get('authorization')).toBe(
        'Bearer token-abc',
      );
      expect(requests[0]?.init?.signal).toBeInstanceOf(AbortSignal);
      expect(requests[1]?.init?.signal).toBeInstanceOf(AbortSignal);
      expect(result).toStrictEqual(quotaSummaryBody);
    });

    it('returns null when loadCodeAssist reports no companion project (no onboarding)', async () => {
      const { fetch, requests } = recordingFetch([
        { status: 200, body: { allowedTiers: [] } },
      ]);

      const result = await fetchAntigravityUsage(fetch, 'token-abc');

      expect(result).toBeNull();
      expect(requests).toHaveLength(1);
    });

    it('returns null when loadCodeAssist fails with 403 (generic user agent guard)', async () => {
      const { fetch } = recordingFetch([
        { status: 403, body: { error: 'forbidden' } },
      ]);

      const result = await fetchAntigravityUsage(fetch, 'token-abc');
      expect(result).toBeNull();
    });

    it('returns null when the quota summary call gets a 401 (auth problem, not quota)', async () => {
      const { fetch, requests } = recordingFetch([
        { status: 200, body: { cloudaicompanionProject: 'proj-42' } },
        { status: 401, body: { error: 'unauthenticated' } },
      ]);

      const result = await fetchAntigravityUsage(fetch, 'token-abc');
      expect(result).toBeNull();
      expect(requests).toHaveLength(2);
    });

    it('returns null when the quota summary response is malformed JSON', async () => {
      const { fetch } = recordingFetch([
        { status: 200, body: { cloudaicompanionProject: 'proj-42' } },
        { status: 200, body: '<html>not json</html>' },
      ]);

      const result = await fetchAntigravityUsage(fetch, 'token-abc');
      expect(result).toBeNull();
    });

    it('returns null on network failure', async () => {
      const { fetch } = recordingFetch([new Error('Network error')]);

      const result = await fetchAntigravityUsage(fetch, 'token-abc');
      expect(result).toBeNull();
    });
  });

  describe('formatAntigravityUsage', () => {
    beforeEach(() => {
      vi.useFakeTimers({ now: new Date('2026-02-05T10:00:00Z') });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('formats buckets with percentage rounding and relative reset time', () => {
      const summary = {
        groups: [
          {
            id: 'g1',
            buckets: [
              {
                id: 'gemini-5h',
                remainingFraction: 0.5,
                resetTime: '2026-02-05T14:00:00Z',
              },
              {
                id: 'gemini-weekly',
                remainingFraction: 0.8,
                resetTime: '2026-02-10T10:45:00Z',
              },
              {
                id: '3p-5h',
                remainingFraction: 0.4352,
                resetTime: '2026-02-05T14:00:00Z',
              },
              {
                id: '3p-weekly',
                remainingFraction: 1,
                resetTime: '2026-02-12T10:00:00Z',
              },
            ],
          },
        ],
      };

      const result = formatAntigravityUsage(summary);

      expect(result).toHaveLength(4);
      expect(result[0]).toBe('  Gemini 5-hour: 50% used (resets in 4h 0m)');
      expect(result[1]).toBe('  Gemini Weekly: 20% used (resets in 120h 45m)');
      expect(result[2]).toBe('  Claude/GPT 5-hour: 56% used (resets in 4h 0m)');
      expect(result[3]).toBe(
        '  Claude/GPT Weekly: 0% used (resets in 168h 0m)',
      );
    });

    it('orders known buckets as Gemini 5-hour, Gemini Weekly, Claude/GPT 5-hour, Claude/GPT Weekly regardless of input order', () => {
      const summary = {
        groups: [
          {
            id: 'g1',
            buckets: [
              { id: '3p-weekly', remainingFraction: 0.9 },
              { id: 'gemini-weekly', remainingFraction: 0.9 },
              { id: '3p-5h', remainingFraction: 0.9 },
              { id: 'gemini-5h', remainingFraction: 0.9 },
            ],
          },
        ],
      };

      const result = formatAntigravityUsage(summary);

      expect(result.map((line) => line.split(':')[0])).toStrictEqual([
        '  Gemini 5-hour',
        '  Gemini Weekly',
        '  Claude/GPT 5-hour',
        '  Claude/GPT Weekly',
      ]);
    });

    it('omits the reset clause when resetTime is absent or unparseable', () => {
      const summary = {
        groups: [
          {
            id: 'g1',
            buckets: [
              { id: 'gemini-5h', remainingFraction: 0.5 },
              {
                id: 'gemini-weekly',
                remainingFraction: 0.5,
                resetTime: 'nope',
              },
            ],
          },
        ],
      };

      const result = formatAntigravityUsage(summary);

      expect(result).toStrictEqual([
        '  Gemini 5-hour: 50% used',
        '  Gemini Weekly: 50% used',
      ]);
    });

    it('clamps out-of-range remainingFraction values', () => {
      const summary = {
        groups: [
          {
            id: 'g1',
            buckets: [
              { id: 'gemini-5h', remainingFraction: -0.5 },
              { id: 'gemini-weekly', remainingFraction: 1.5 },
            ],
          },
        ],
      };

      const result = formatAntigravityUsage(summary);

      expect(result).toStrictEqual([
        '  Gemini 5-hour: 100% used',
        '  Gemini Weekly: 0% used',
      ]);
    });

    it('drops buckets without a usable remainingFraction', () => {
      const summary = {
        groups: [
          {
            id: 'g1',
            buckets: [
              { id: 'gemini-5h' },
              { id: 'gemini-weekly', remainingFraction: null },
              { id: '3p-5h', remainingFraction: 0.25 },
            ],
          },
        ],
      };

      const result = formatAntigravityUsage(summary);

      expect(result).toStrictEqual(['  Claude/GPT 5-hour: 75% used']);
    });

    it('renders unknown bucket ids from the raw id after known buckets', () => {
      const summary = {
        groups: [
          {
            id: 'g1',
            buckets: [
              { id: 'mystery-pool', remainingFraction: 0.75 },
              { id: 'gemini-5h', remainingFraction: 0.5 },
            ],
          },
        ],
      };

      const result = formatAntigravityUsage(summary);

      expect(result).toStrictEqual([
        '  Gemini 5-hour: 50% used',
        '  mystery-pool: 25% used',
      ]);
    });

    it('shows soon when the reset time is in the past', () => {
      const summary = {
        groups: [
          {
            id: 'g1',
            buckets: [
              {
                id: 'gemini-5h',
                remainingFraction: 0.5,
                resetTime: '2026-02-05T09:59:00Z',
              },
            ],
          },
        ],
      };

      const result = formatAntigravityUsage(summary);

      expect(result).toStrictEqual(['  Gemini 5-hour: 50% used (resets soon)']);
    });

    it('returns no lines for an empty summary', () => {
      expect(formatAntigravityUsage({ groups: [] })).toStrictEqual([]);
      expect(formatAntigravityUsage({})).toStrictEqual([]);
    });
  });
});
