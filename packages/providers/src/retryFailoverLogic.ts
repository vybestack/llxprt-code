import type { ProviderRetryOperations } from '@vybestack/llxprt-code-core/runtime/contracts/ProviderRetryOperations.js';
/**
 * @license
 * Copyright 2025 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { FailoverContext } from '@vybestack/llxprt-code-core/config/config.js';
import type { GenerateChatOptions } from './IProvider.js';
import { raceWithAbort } from './utils/abortSignal.js';
import { resetRetryErrorCounters } from './retryErrorClassification.js';
import { resolveFailoverReason } from './retryDelayPolicy.js';
import { getDelayDuration } from './retryAfterHeader.js';
import { permitsBucketFailover } from './errors.js';
import { isQuotaExhaustionError } from './utils/quotaExhaustion.js';
import {
  decodeRetryFailure,
  type RetryFailure,
} from './retryFailureTaxonomy.js';
import type { DebugLogger } from '@vybestack/llxprt-code-core/debug/DebugLogger.js';

export type RetryAction =
  | { type: 'throw'; error: unknown }
  | { type: 'continue' };

export function bucketRejectionReason(
  error: unknown,
): NonNullable<FailoverContext['triggeringReason']> {
  const failure = decodeRetryFailure(error);
  switch (failure.kind) {
    case 'rate_limit':
      return isQuotaExhaustionError(failure.cause)
        ? 'quota-exhausted'
        : 'rate-limited';
    case 'auth':
      return 'auth-rejected';
    case 'payment':
      return 'payment';
    default:
      return 'provider-failed';
  }
}

/**
 * The rejection is about this credential (its quota, billing or
 * authorization), not about the provider, so another credential is not
 * expected to hit it too.
 */
export function isCredentialSpecificReason(
  reason: FailoverContext['triggeringReason'],
): boolean {
  return (
    reason === 'quota-exhausted' ||
    reason === 'payment' ||
    reason === 'auth-rejected'
  );
}

/**
 * Backoff before the first send on the slot a failover moved to. A
 * credential's own rejection (quota, payment, auth) says nothing about the
 * next credential, so a fresh slot is tried at once (0). A provider-wide error
 * keeps the #1564 backoff, Retry-After included. Going back to a slot this
 * request already sent on backs off like a same-slot retry, ignoring the other
 * slot's Retry-After, and grows the delay for the next revisit.
 */
export function consumeSwitchedSendDelay(
  operations: Pick<ProviderRetryOperations, 'readLastSwitchRevisited'>,
  state: { currentDelay: number },
  rejection: { readonly error: unknown; readonly credentialSpecific: boolean },
  maxDelayMs: number,
): number {
  const revisit = operations.readLastSwitchRevisited?.() === true;
  if (!revisit && rejection.credentialSpecific) return 0;
  const ms = getDelayDuration(
    revisit ? undefined : rejection.error,
    state.currentDelay,
  );
  if (revisit)
    state.currentDelay = Math.min(maxDelayMs, state.currentDelay * 2);
  return ms;
}

export interface FailoverState {
  consecutive429s: number;
  consecutiveNetworkErrors: number;
  consecutiveAuthErrors: number;
  consecutiveServerErrors: number;
  attempt: number;
  currentDelay: number;
}

export interface FailoverFlags {
  is429: boolean;
  /**
   * The provider's own error body says this account's quota is exhausted
   * (not merely that it is throttled). A same-slot retry cannot succeed.
   */
  isQuotaExhausted: boolean;
  is402: boolean;
  isAuthError: boolean;
  isNetworkError: boolean;
  is5xxServerError: boolean;
}

/**
 * Gate a bucket-failover attempt on the aggregate attempt budget, the
 * error's eligibility, and the consecutive-failure thresholds. Committed
 * requests never reach this: post-exposure errors are terminal upstream.
 *
 * Eligibility flags are derived from the shared failure taxonomy (one decode
 * per decision) rather than re-implemented status matching here.
 */
export function shouldFailoverNow(
  state: FailoverState,
  maxAttempts: number,
  error: unknown,
  bucketFailoverHandler:
    | Pick<GenerateChatOptions, 'tryBucketFailover' | 'readFailoverBuckets'>
    | undefined,
  failoverThreshold: number,
): boolean {
  if (state.attempt >= maxAttempts) return false;
  if (!permitsBucketFailover(error)) return false;
  return shouldAttemptFailover(
    bucketFailoverHandler,
    flagsFromFailure(decodeRetryFailure(error)),
    state,
    failoverThreshold,
  );
}

/**
 * Project a decoded failure onto the historical classification flags the
 * consecutive-threshold policy consumes. quota-bearing rate limits keep the
 * is429 flag: credential-bucket rotation is the intended recovery for an
 * exhausted quota even though same-target retry treats it as terminal.
 *
 * In-band provider-coded failures (overloaded_error, rate_limit_error, and
 * the status-less api_error body) ride the is429/overload counter path:
 * classifyRetryError counts them as the 429 class (its is5xx excludes them
 * by design, see retryErrorClassification.ts), so the flags must match the
 * counters they are compared against.
 */
export function flagsFromFailure(failure: RetryFailure): FailoverFlags {
  const inBandServer = failure.kind === 'server' && failure.phase === 'stream';
  return {
    is429:
      failure.kind === 'rate_limit' ||
      failure.kind === 'overload' ||
      inBandServer,
    isQuotaExhausted:
      failure.kind === 'rate_limit' && isQuotaExhaustionError(failure.cause),
    is402: failure.kind === 'payment',
    isAuthError: failure.kind === 'auth',
    isNetworkError: failure.kind === 'network',
    is5xxServerError: failure.kind === 'server' && !inBandServer,
  };
}

/**
 * Determines whether a bucket failover should be attempted based on
 * consecutive error counts and the failover threshold.
 */
export function shouldAttemptFailover(
  bucketFailoverHandler:
    | Pick<GenerateChatOptions, 'tryBucketFailover' | 'readFailoverBuckets'>
    | undefined,
  flags: FailoverFlags,
  state: FailoverState,
  failoverThreshold: number,
): boolean {
  if (bucketFailoverHandler?.tryBucketFailover === undefined) {
    return false;
  }
  if (bucketFailoverHandler.readFailoverBuckets?.().length === 0) return false;
  if (flags.is429 && state.consecutive429s > failoverThreshold) {
    return true;
  }
  if (flags.isQuotaExhausted || flags.is402) {
    return true;
  }
  if (flags.isAuthError && state.consecutiveAuthErrors > 1) {
    return true;
  }
  if (
    flags.isNetworkError &&
    state.consecutiveNetworkErrors > failoverThreshold
  ) {
    return true;
  }
  return (
    flags.is5xxServerError && state.consecutiveServerErrors > failoverThreshold
  );
}

/**
 * Attempt bucket failover; returns 'continue' if failover succeeded
 * (counters reset, retry immediately), or 'exhausted' if no buckets remain.
 */
export async function attemptBucketFailover(
  errorStatus: number | undefined,
  is429: boolean,
  isNetworkError: boolean,
  is5xxServerError: boolean,
  state: FailoverState,
  bucketFailoverHandler: ProviderRetryOperations,
  authRetryTimeoutMs: number,
  signal: AbortSignal | undefined,
  logger: DebugLogger,
  triggeringReason?: FailoverContext['triggeringReason'],
): Promise<'continue' | 'exhausted'> {
  const failoverReason = resolveFailoverReason(
    is429,
    isNetworkError,
    is5xxServerError,
    state.consecutive429s,
    state.consecutiveNetworkErrors,
    state.consecutiveServerErrors,
    errorStatus,
  );
  logger.debug(() => `Attempting bucket failover after ${failoverReason}`);

  const failoverContext: FailoverContext = {
    triggeringStatus: errorStatus,
    triggeringReason,
    authRetryTimeoutMs,
    signal,
  };

  let failoverResult: boolean;
  try {
    failoverResult = await raceWithAbort(
      bucketFailoverHandler.tryBucketFailover!(failoverContext),
      signal,
    );
  } catch (failoverError) {
    if (signal?.aborted === true) throw failoverError;
    logger.debug(
      () =>
        `Bucket failover handler rejected, treating as exhausted: ${failoverError}`,
    );
    return 'exhausted';
  }

  if (failoverResult) {
    logger.debug(() => `Bucket failover successful, resetting retry state`);
    resetRetryErrorCounters(state);
    return 'continue';
  }

  logger.debug(() => `No more buckets available for failover, stopping retry`);
  return 'exhausted';
}
