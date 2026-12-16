/**
 * @license
 * Copyright 2025 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  decodeRetryFailure,
  isRetryableFailure,
} from './retryFailureTaxonomy.js';

import type { DebugLogger } from '@vybestack/llxprt-code-core/debug/DebugLogger.js';
import type { StructuredErrorCategory } from '@vybestack/llxprt-code-core/core/turn.js';
import { delay } from '@vybestack/llxprt-code-core/utils/delay.js';
import type { RetryRequestContext } from './retryRequestContext.js';
import type { RetryAction } from './retryFailoverLogic.js';
import { createRetriesExhaustedError } from './retryExhaustion.js';
import { getDelayDuration, hasRetryAfterHeader } from './retryAfterHeader.js';

export {
  getDelayDuration,
  getRetryAfterDelayMs,
  hasRetryAfterHeader,
} from './retryAfterHeader.js';

/**
 * Determines if an error should trigger a retry.
 *
 * Delegates to the shared failure taxonomy: one eligibility decision
 * (isRetryableFailure over the decoded RetryFailure) governs central
 * retry, load-balancer failover, and telemetry. The historical status
 * exceptions (403 forbidden, terminal-quota 429, load-balancer-owned
 * request timeouts, aggregate isRetryable markers) are encoded there.
 */
export function shouldRetryError(error: unknown): boolean {
  return isRetryableFailure(decodeRetryFailure(error));
}

/**
 * Resolve a human-readable reason for a bucket failover attempt.
 */
export function resolveFailoverReason(
  is429: boolean,
  isNetworkError: boolean,
  is5xxServerError: boolean,
  consecutive429s: number,
  consecutiveNetworkErrors: number,
  consecutiveServerErrors: number,
  errorStatus: number | undefined,
): string {
  if (is429) {
    return `${consecutive429s} consecutive 429 errors`;
  }
  if (isNetworkError) {
    return `${consecutiveNetworkErrors} consecutive network errors`;
  }
  if (is5xxServerError) {
    return `${consecutiveServerErrors} consecutive server errors`;
  }
  return `status ${errorStatus}`;
}

export async function decideRetryOrThrow(
  error: unknown,
  state: {
    attempt: number;
    currentDelay: number;
  },
  maxAttempts: number,
  initialDelayMs: number,
  shouldAttemptRefreshRetry: boolean,
  signal: AbortSignal | undefined,
  category: StructuredErrorCategory | undefined,
  status: number | undefined,
  request: RetryRequestContext,
  config: {
    readonly maxDelayMs: number;
    trackThrottleWaitTime(ms: number): void;
  },
  logger: DebugLogger,
): Promise<RetryAction> {
  const shouldRetry = category !== 'authentication' && shouldRetryError(error);
  if (
    !shouldRetry &&
    !shouldAttemptRefreshRetry &&
    category !== 'authentication'
  ) {
    return { type: 'throw', error };
  }
  if (state.attempt >= maxAttempts) {
    return {
      type: 'throw',
      error: createRetriesExhaustedError(
        error,
        state.attempt,
        category,
        status,
      ),
    };
  }

  if (!shouldRetry && !shouldAttemptRefreshRetry) {
    return { type: 'throw', error };
  }

  const delayMs = getDelayDuration(error, state.currentDelay);
  logger.debug(
    () =>
      `Retrying after ${delayMs}ms (attempt ${state.attempt}/${maxAttempts})`,
  );

  await delay(delayMs, signal);
  request.recordWait(delayMs);
  config.trackThrottleWaitTime(delayMs);

  if (hasRetryAfterHeader(error)) {
    state.currentDelay = initialDelayMs;
  } else {
    state.currentDelay = Math.min(config.maxDelayMs, state.currentDelay * 2);
  }

  return { type: 'continue' };
}
