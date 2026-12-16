/**
 * @license
 * Copyright 2025 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DebugLogger } from '@vybestack/llxprt-code-core/debug/DebugLogger.js';
import { getErrorStatus } from '@vybestack/llxprt-code-core/utils/retry.js';
import {
  shouldFailover as shouldFailoverOnError,
  isImmediateFailoverError as isImmediateFailover,
  isInvalidRequestError,
  permitsLoadBalancerFailover,
} from './failoverSettings.js';
import { AllBucketsExhaustedError, OAuthSlotPoolError } from '../errors.js';
import type { CircuitBreakerManager } from './circuitBreakerManager.js';
import type {
  FailoverSettings,
  LoadBalancerSubProfile,
  ResolvedSubProfile,
} from './loadBalancerTypes.js';

export type FailoverErrorAction = 'immediate-throw' | 'break' | 'retry';

export interface FailoverErrorContext {
  readonly logger: DebugLogger;
  readonly circuitBreaker: CircuitBreakerManager;
  readonly recordFail: (name: string, startTime: number, error: Error) => void;
}

/**
 * Classify how the failover loop should respond to a backend error.
 *
 * Extracted from LoadBalancingProvider to keep the main class under the
 * max-lines limit while preserving identical behavior.
 */
export function handleFailoverError(
  error: unknown,
  subProfile: ResolvedSubProfile | LoadBalancerSubProfile,
  startTime: number,
  attempts: number,
  maxAttempts: number,
  settings: FailoverSettings,
  errors: Array<{ profile: string; error: Error }>,
  requestCommitted: boolean,
  transportAttemptRemaining: boolean,
  ctx: FailoverErrorContext,
): FailoverErrorAction {
  // Normalize non-Error throws (null, string, plain object) so downstream
  // logging and recording never throws while reading .message.
  const normalizedError =
    error instanceof Error ? error : new Error(String(error));

  if (requestCommitted) {
    ctx.logger.debug(
      () =>
        `[LB:failover] ${subProfile.name} failed after yielding chunks, aborting stream`,
    );
    ctx.recordFail(subProfile.name, startTime, normalizedError);
    ctx.circuitBreaker.recordBackendFailure(subProfile.name, normalizedError);
    return 'immediate-throw';
  }
  if (!permitsLoadBalancerFailover(error)) return 'immediate-throw';
  if (
    error instanceof AllBucketsExhaustedError ||
    error instanceof OAuthSlotPoolError
  ) {
    // The member's own recovery already visited every slot it may use, or it
    // has none to visit; retrying the same member cannot change that.
    ctx.logger.debug(
      () =>
        `[LB:failover] ${subProfile.name} exhausted its OAuth slots, moving to the next member`,
    );
    ctx.recordFail(subProfile.name, startTime, normalizedError);
    ctx.circuitBreaker.recordBackendFailure(subProfile.name, normalizedError);
    errors.push({ profile: subProfile.name, error: normalizedError });
    return 'break';
  }
  // Input the provider rejected as malformed is not a member failure: another
  // member would be sent the same input, so the request fails here.
  if (isInvalidRequestError(error)) return 'immediate-throw';
  if (isImmediateFailover(error)) {
    ctx.logger.debug(
      () =>
        `[LB:failover] ${subProfile.name} returned immediate failover error (${getErrorStatus(error)}), skipping retries`,
    );
    ctx.recordFail(subProfile.name, startTime, normalizedError);
    ctx.circuitBreaker.recordBackendFailure(subProfile.name, normalizedError);
    errors.push({ profile: subProfile.name, error: normalizedError });
    return 'break';
  }

  const isLastAttempt = attempts >= maxAttempts;
  const shouldRetry =
    !isLastAttempt &&
    transportAttemptRemaining &&
    shouldFailoverOnError(error, settings);

  if (shouldRetry) {
    if (settings.retryDelayMs > 0) {
      ctx.logger.debug(
        () =>
          `[LB:failover] ${subProfile.name} attempt ${attempts} failed, retrying after ${settings.retryDelayMs}ms: ${normalizedError.message}`,
      );
    }
    return 'retry';
  }

  ctx.logger.debug(
    () =>
      `[LB:failover] ${subProfile.name} failed after ${attempts} attempts: ${normalizedError.message}`,
  );
  ctx.recordFail(subProfile.name, startTime, normalizedError);
  ctx.circuitBreaker.recordBackendFailure(subProfile.name, normalizedError);
  errors.push({ profile: subProfile.name, error: normalizedError });
  return 'break';
}
