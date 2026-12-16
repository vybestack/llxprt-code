/**
 * @license
 * Copyright 2025 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @plan PLAN-20251212issue488
 * @plan PLAN-20251212issue489
 * Failover settings extraction and error classification for load-balancer
 * backends. Extracted from LoadBalancingProvider.
 */

import { getErrorStatus } from '@vybestack/llxprt-code-core/utils/retry.js';
import { decodeRetryFailure } from '../retryFailureTaxonomy.js';
import type { FailoverSettings } from '../LoadBalancingProvider.js';

/**
 * Extract failover settings from ephemeral settings, applying defaults.
 */
export function extractFailoverSettings(
  ephemeral: Record<string, unknown> | undefined,
): FailoverSettings {
  const settings = ephemeral ?? {};
  return {
    retryCount: Math.min(
      typeof settings.failover_retry_count === 'number'
        ? settings.failover_retry_count
        : 2,
      100,
    ),
    retryDelayMs:
      typeof settings.failover_retry_delay_ms === 'number'
        ? settings.failover_retry_delay_ms
        : 0,
    failoverOnNetworkErrors: settings.failover_on_network_errors !== false,
    failoverStatusCodes: Array.isArray(settings.failover_status_codes)
      ? settings.failover_status_codes.filter(
          (n): n is number => typeof n === 'number',
        )
      : undefined,
    // Advanced failover settings (Phase 3, Issue #489)
    tpmThreshold:
      typeof settings.tpm_threshold === 'number'
        ? settings.tpm_threshold
        : undefined,
    timeoutMs:
      typeof settings.timeout_ms === 'number' ? settings.timeout_ms : undefined,
    circuitBreakerEnabled: settings.circuit_breaker_enabled === true,
    circuitBreakerFailureThreshold:
      typeof settings.circuit_breaker_failure_threshold === 'number'
        ? settings.circuit_breaker_failure_threshold
        : 3,
    circuitBreakerFailureWindowMs:
      typeof settings.circuit_breaker_failure_window_ms === 'number'
        ? settings.circuit_breaker_failure_window_ms
        : 60000,
    circuitBreakerRecoveryTimeoutMs:
      typeof settings.circuit_breaker_recovery_timeout_ms === 'number'
        ? settings.circuit_breaker_recovery_timeout_ms
        : 30000,
  };
}

/**
 * Determine if an error should trigger failover to the next backend.
 */
export function permitsLoadBalancerFailover(error: unknown): boolean {
  if (
    typeof error !== 'object' ||
    error === null ||
    !('reason' in error) ||
    error.reason !== 'retries_exhausted'
  ) {
    return true;
  }
  return 'isRetryable' in error && error.isRetryable === true;
}

export function shouldFailover(
  error: unknown,
  settings: FailoverSettings,
): boolean {
  if (!(error instanceof Error)) {
    return true;
  }

  const failure = decodeRetryFailure(error);

  if (settings.failoverOnNetworkErrors && failure.kind === 'network') {
    return true;
  }

  if (failure.status !== undefined) {
    if (settings.failoverStatusCodes) {
      return settings.failoverStatusCodes.includes(failure.status);
    }
    // Kind-based defaults. rate_limit deliberately includes quota-bearing
    // 429s: target rotation is the correct recovery for an exhausted quota
    // even though central same-target retry treats it as terminal (issue
    // #2849 keeps all-429 rotations from fatally dropping the request).
    // overload mirrors the central retry policy for HTTP-200 in-band
    // Anthropic overload errors.
    return (
      failure.kind === 'rate_limit' ||
      failure.kind === 'overload' ||
      failure.kind === 'server'
    );
  }

  // No transport status (in-band protocol errors, unknown failures):
  // preserve the historical same-backend retry path.
  return true;
}

/**
 * Check if an error should trigger immediate failover (no retry).
 *
 * "Immediate failover" means: skip same-backend retry and move to the NEXT
 * backend in THIS rotation. It does NOT mean the overall request is fatal or
 * non-retryable. When all backends fail in a single pass the aggregate
 * {@link LoadBalancerFailoverError} carries its own retryability metadata
 * (issue #2450), allowing the upstream backoff layer to re-attempt a whole
 * rotation rather than dropping the agent.
 *
 * These status codes indicate the backend cannot serve requests
 * and retrying the SAME backend would be futile:
 * - 401: Unauthorized (per Issue #902 spec; OAuth bucket failover has
 *        separate auto-renew logic that doesn't apply to load balancer)
 * - 402: Payment required
 * - 403: Forbidden
 *
 * Note: 429 (rate limited) is intentionally NOT an immediate-failover error
 * (issue #2849). A rate-limit is often transient — the same backend may
 * recover on a retry. Retrying 429 on the same backend (controlled by
 * failover_retry_count) before failing over gives the LB at least the same
 * retry behavior as a standalone provider profile, which retries 429s with
 * backoff. Only after exhausting per-backend retries does the LB advance to
 * the next backend.
 */
export function isImmediateFailoverError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const status = getErrorStatus(error);
  if (status === undefined) {
    return false;
  }
  return status === 401 || status === 402 || status === 403;
}

/**
 * The provider rejected the request body itself (400 or 422, or an
 * `invalid_request_error` envelope). Unlike 401/402/403 or a throttle, nothing
 * about the member is wrong, so no member should be tried with the same input.
 */
export function isInvalidRequestError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const failure = decodeRetryFailure(error);
  if (failure.kind !== 'invalid_request') return false;
  return (
    failure.status === 400 ||
    failure.status === 422 ||
    failure.providerCode === 'invalid_request_error'
  );
}
