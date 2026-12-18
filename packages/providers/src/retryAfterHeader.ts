/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Retry-After header extraction and normalization.
 *
 * Lives apart from retryDelayPolicy so the failure taxonomy (which needs the
 * normalized delay for RetryFailure.retryAfterMs) and the retry policy
 * (which needs the taxonomy for eligibility) can depend on the header
 * helpers without forming an import cycle.
 */

import { readErrorResponseHeader } from './errorResponseHeaders.js';

/** Maximum allowable Retry-After delay (5 minutes) to prevent stalling. */
export const MAX_RETRY_AFTER_MS = 300_000;

/**
 * Gets the delay duration for a retry, respecting Retry-After header.
 * The Retry-After value is capped at MAX_RETRY_AFTER_MS to prevent an
 * unbounded sleep from a misbehaving server. An explicit `Retry-After: 0`
 * (or a past date) is honored as an immediate retry; only a missing or
 * unparseable header falls back to the jittered default.
 */
export function getDelayDuration(error: unknown, defaultDelay: number): number {
  const retryAfterMs = getRetryAfterDelayMs(error);
  if (retryAfterMs !== undefined) {
    return Math.min(retryAfterMs, MAX_RETRY_AFTER_MS);
  }
  const jitter = defaultDelay * 0.3 * (Math.random() * 2 - 1);
  return Math.max(0, defaultDelay + jitter);
}

/**
 * Extracts Retry-After delay from error headers.
 *
 * @returns The normalized delay in ms (>= 0; `0` for an explicit
 * `Retry-After: 0` or a past date), or `undefined` when no parseable
 * Retry-After header is present. Callers must distinguish `undefined`
 * (absent — use default backoff) from `0` (server said retry now).
 */
export function getRetryAfterDelayMs(error: unknown): number | undefined {
  const reported = parseRetryAfter(error);
  if (reported === undefined) return undefined;
  return reported.form === 'delta-seconds'
    ? Math.min(reported.ms, MAX_RETRY_AFTER_MS)
    : reported.ms;
}

/**
 * The Retry-After interval exactly as the provider sent it, without the
 * sleep cap. For recording how long a credential is out, not for sleeping.
 */
export function getReportedRetryAfterMs(error: unknown): number | undefined {
  return parseRetryAfter(error)?.ms;
}

function parseRetryAfter(
  error: unknown,
): { form: 'delta-seconds' | 'http-date'; ms: number } | undefined {
  const retryAfter = readErrorResponseHeader(error, 'retry-after');
  if (retryAfter === undefined || retryAfter === '') return undefined;
  const trimmed = retryAfter.trim();
  // RFC 9110 delta-seconds is 1*DIGIT: the whole value must be digits.
  // Partial prefixes ('5seconds'), fractions ('1.5'), and signed values
  // ('-1') are not delta-seconds. Lenient date parsers would accept such
  // junk as ancient dates, so only attempt the HTTP-date form when the
  // value contains letters (every HTTP-date has alphabetic month/day
  // tokens).
  if (/^\d+$/.test(trimmed)) {
    return { form: 'delta-seconds', ms: Number(trimmed) * 1000 };
  }
  if (/[a-zA-Z]/.test(trimmed)) {
    const date = new Date(trimmed);
    if (!isNaN(date.getTime())) {
      return {
        form: 'http-date',
        ms: Math.max(0, date.getTime() - Date.now()),
      };
    }
  }
  return undefined;
}

/**
 * Checks if error has a Retry-After header (including `Retry-After: 0`).
 */
export function hasRetryAfterHeader(error: unknown): boolean {
  return getRetryAfterDelayMs(error) !== undefined;
}
