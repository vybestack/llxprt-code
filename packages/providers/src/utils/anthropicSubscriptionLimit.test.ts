/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'bun:test';
import { readAnthropicSubscriptionRejection } from './anthropicSubscriptionLimit.js';
import {
  isQuotaExhaustionError,
  readQuotaExhaustionWindow,
} from './quotaExhaustion.js';

const RESET_SECONDS = 1_900_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;

function rejection(
  headers: unknown,
  status = 429,
  position: 'headers' | 'response' = 'headers',
): Error {
  const error = new Error('rate limit') as Error & {
    status: number;
    headers?: unknown;
    response?: { headers: unknown };
  };
  error.status = status;
  if (position === 'headers') error.headers = headers;
  else error.response = { headers };
  return error;
}

const REJECTED = {
  'anthropic-ratelimit-unified-status': 'rejected',
  'anthropic-ratelimit-unified-representative-claim': 'seven_day',
  'anthropic-ratelimit-unified-reset': String(RESET_SECONDS),
};

describe('readAnthropicSubscriptionRejection', () => {
  it('reads the claim and reset from a Fetch Headers instance', () => {
    expect(
      readAnthropicSubscriptionRejection(rejection(new Headers(REJECTED))),
    ).toStrictEqual({ claim: 'seven_day', resetAtMs: RESET_SECONDS * 1000 });
  });

  it('reads a plain header record case-insensitively', () => {
    const mixedCase = {
      'Anthropic-RateLimit-Unified-Status': 'Rejected',
      'ANTHROPIC-RATELIMIT-UNIFIED-REPRESENTATIVE-CLAIM': 'five_hour',
      'anthropic-ratelimit-unified-reset': RESET_SECONDS,
    };

    expect(
      readAnthropicSubscriptionRejection(rejection(mixedCase)),
    ).toStrictEqual({ claim: 'five_hour', resetAtMs: RESET_SECONDS * 1000 });
  });

  it('reads headers carried on error.response', () => {
    expect(
      readAnthropicSubscriptionRejection(rejection(REJECTED, 429, 'response')),
    ).toStrictEqual({ claim: 'seven_day', resetAtMs: RESET_SECONDS * 1000 });
  });

  it('ignores the headers on a status other than 429', () => {
    expect(
      readAnthropicSubscriptionRejection(rejection(REJECTED, 500)),
    ).toBeUndefined();
  });

  it.each(['allowed', 'allowed_warning'])(
    'does not treat a %s status as a rejection',
    (status) => {
      const headers = {
        ...REJECTED,
        'anthropic-ratelimit-unified-status': status,
      };

      expect(
        readAnthropicSubscriptionRejection(rejection(headers)),
      ).toBeUndefined();
    },
  );

  it('keeps the rejection but drops a missing or malformed reset and claim', () => {
    const headers = {
      'anthropic-ratelimit-unified-status': 'rejected',
      'anthropic-ratelimit-unified-representative-claim': 'seven day; drop',
      'anthropic-ratelimit-unified-reset': 'tomorrow',
    };

    expect(
      readAnthropicSubscriptionRejection(rejection(headers)),
    ).toStrictEqual({});
  });

  it('does not treat a plain throttle without the unified headers as a rejection', () => {
    expect(
      readAnthropicSubscriptionRejection(rejection({ 'retry-after': '30' })),
    ).toBeUndefined();
    expect(isQuotaExhaustionError(rejection({ 'retry-after': '30' }))).toBe(
      false,
    );
  });
});

describe('readQuotaExhaustionWindow', () => {
  const nowMs = Date.UTC(2026, 11, 17);

  it('uses the subscription reset when the provider names one', () => {
    const headers = {
      ...REJECTED,
      'anthropic-ratelimit-unified-reset': String((nowMs + DAY_MS) / 1000),
    };

    expect(readQuotaExhaustionWindow(rejection(headers), nowMs)).toStrictEqual({
      claim: 'seven_day',
      resetAtMs: nowMs + DAY_MS,
    });
  });

  it('records a long Retry-After in full rather than the five-minute sleep cap', () => {
    const headers = {
      'anthropic-ratelimit-unified-status': 'rejected',
      'retry-after': '86400',
    };

    expect(readQuotaExhaustionWindow(rejection(headers), nowMs)).toStrictEqual({
      resetAtMs: nowMs + DAY_MS,
    });
  });

  it('falls back to Retry-After when there is no subscription reset', () => {
    const headers = {
      'anthropic-ratelimit-unified-status': 'rejected',
      'retry-after': '120',
    };

    expect(readQuotaExhaustionWindow(rejection(headers), nowMs)).toStrictEqual({
      resetAtMs: nowMs + 120_000,
    });
  });

  it('caps a reset further out than the longest usage window', () => {
    const headers = {
      ...REJECTED,
      'anthropic-ratelimit-unified-reset': String((nowMs + 60 * DAY_MS) / 1000),
    };

    expect(
      readQuotaExhaustionWindow(rejection(headers), nowMs)?.resetAtMs,
    ).toBe(nowMs + 8 * DAY_MS);
  });

  it('is undefined for an error that is not a quota rejection', () => {
    expect(
      readQuotaExhaustionWindow(rejection({ 'retry-after': '30' }), nowMs),
    ).toBeUndefined();
  });
});
