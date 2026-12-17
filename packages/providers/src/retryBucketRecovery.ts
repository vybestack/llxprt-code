/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { CredentialResolutionError } from '@vybestack/llxprt-code-auth';
import {
  AllBucketsExhaustedError,
  OAuthSlotPoolError,
  RetriesExhaustedError,
} from './errors.js';
import type { IContent } from '@vybestack/llxprt-code-core/services/history/IContent.js';
import type { GenerateChatOptions, IProvider } from './IProvider.js';
import { decodeRetryFailure } from './retryFailureTaxonomy.js';
import { readQuotaExhaustionWindow } from './utils/quotaExhaustion.js';
import type { TransportAttemptBudget } from './transportAttemptBudget.js';
import { raceWithAbort } from './utils/abortSignal.js';
import {
  bindingOwnsRecovery,
  type AdmittedOAuthBinding,
  type BucketRequestSession,
} from './auth/admittedOAuthBinding.js';
import {
  describeSlotRefreshFailure,
  openSlotAttempt,
  readRoutingTrace,
  readRoutingMemberTrace,
  stampRoutingMember,
  type RoutingRequestTrace,
  type RoutingTraceStore,
} from './routingTrace.js';
import {
  getRequestRecordKey,
  type RetryRequestContext,
} from './retryRequestContext.js';

/**
 * The stored credential for the slot a dispatch is bound to could not be read.
 * Nothing reached the wire, so the slot is skipped without a send.
 */
export function isUnreadableSlotCredential(error: unknown): boolean {
  return (
    describeSlotRefreshFailure(error) !== undefined ||
    (error instanceof CredentialResolutionError &&
      error.kind === 'credential-not-found')
  );
}

export function slotFailoverThreshold(
  error: unknown,
  budget: TransportAttemptBudget,
  session: BucketRequestSession | undefined,
  defaultThreshold: number,
): number {
  const remaining = budget.limit - budget.used;
  if (decodeRetryFailure(error).kind !== 'rate_limit') return defaultThreshold;
  return remaining > 0 &&
    remaining <= (session?.unvisitedAlternativeCount() ?? 0)
    ? 0
    : defaultThreshold;
}

export interface RecoveryLimits {
  readonly maxAttempts: number;
  readonly initialDelayMs: number;
  /** Consecutive transient failures on one slot before it rotates. */
  readonly failoverThreshold: number;
}

/**
 * A member's recovery is bounded by the one shared send budget; the member's
 * own retry setting only caps same-slot attempts before the slot rotates.
 * Standalone requests keep their configured limits.
 */
export function resolveRecoveryLimits(
  request: RetryRequestContext,
  binding: AdmittedOAuthBinding | undefined,
): RecoveryLimits {
  if (
    binding === undefined ||
    request.options.metadata?.loadBalancerDelegate !== true
  ) {
    return {
      maxAttempts: request.maxAttempts,
      initialDelayMs: request.initialDelayMs,
      failoverThreshold: 1,
    };
  }
  return {
    maxAttempts: request.budget.limit,
    initialDelayMs: binding.retryDelayMs,
    failoverThreshold: Math.max(1, binding.sameSlotAttempts) - 1,
  };
}

export interface AdmittedRecovery {
  readonly recovery: BucketRequestSession | undefined;
  readonly limits: RecoveryLimits;
  /** False for a bound member with one slot: it is dispatched once, not retried here. */
  readonly rotates: boolean;
}

/**
 * Admits the logical request to slot recovery. Without a recovery hook the
 * request is admitted synchronously, so an ordinary request keeps its
 * original first-attempt timing.
 */
export function admitBucketRecovery(
  request: RetryRequestContext,
  binding: AdmittedOAuthBinding | undefined,
  defaultModel?: () => string,
): AdmittedRecovery | Promise<AdmittedRecovery> {
  const limits = resolveRecoveryLimits(request, binding);
  const begin = request.options.beginBucketRequest;
  if (begin === undefined) {
    // Without an OAuth owner nothing can turn `{all}` into slots to visit.
    if (binding?.selector.kind === 'all') {
      throw new OAuthSlotPoolError('discovery-failed', binding.providerName);
    }
    return {
      recovery: undefined,
      limits,
      rotates: binding === undefined || bindingOwnsRecovery(binding),
    };
  }
  // Same model the send will use, so per-model cooldowns are matched.
  const model = request.options.resolved?.model ?? defaultModel?.();
  return begin({
    requestKey: getRequestRecordKey(request.options),
    ...(binding === undefined ? {} : { binding }),
    ...(model === undefined ? {} : { model }),
  }).then((recovery) => ({
    recovery,
    limits,
    // The owner's slot snapshot decides: a bound member with one slot is not retried here.
    rotates:
      binding === undefined ||
      (recovery !== undefined && recovery.slotCount >= 2),
  }));
}

interface RoutedBucketRecovery {
  readonly admitted: AdmittedRecovery;
  readonly trace: RoutingRequestTrace | undefined;
}

export function admitRoutedBucketRecovery(
  request: RetryRequestContext,
  binding: AdmittedOAuthBinding | undefined,
  routing: RoutingTraceStore | undefined,
  revisionOwner: object,
  defaultModel?: () => string,
): RoutedBucketRecovery | Promise<RoutedBucketRecovery> {
  const { options } = request;
  const beginTrace = (): RoutingRequestTrace | undefined => {
    if (
      options.metadata?.loadBalancerDelegate === true ||
      readRoutingTrace(options.metadata)
    )
      return undefined;
    return routing?.begin({
      revisionOwner: binding?.revision ?? revisionOwner,
      policy: 'standalone',
      startReason: 'fresh-request',
      memberCount: 1,
      options,
    });
  };
  const reportAdmissionFailure = (error: unknown): never => {
    const trace = beginTrace();
    (readRoutingMemberTrace(options.metadata) ?? trace?.member(1))?.setupFailed(
      error,
      options,
    );
    trace?.finish(error);
    throw error;
  };
  try {
    const admitted = admitBucketRecovery(request, binding, defaultModel);
    if (!(admitted instanceof Promise)) return { admitted, trace: undefined };
    return admitted.then((value) => {
      const trace = value.recovery === undefined ? undefined : beginTrace();
      if (trace !== undefined)
        Object.assign(request, {
          options: stampRoutingMember(trace.admit(options), trace.member(1)),
        });
      return { admitted: value, trace };
    }, reportAdmissionFailure);
  } catch (error) {
    return reportAdmissionFailure(error);
  }
}

/**
 * A bound member that cannot rotate (one slot) is dispatched once under its
 * binding. Its own retries stay with the router that owns the member.
 */
export async function* dispatchBoundWithoutRecovery(
  provider: IProvider,
  request: RetryRequestContext,
  recovery: BucketRequestSession | undefined,
  binding: AdmittedOAuthBinding,
): AsyncIterableIterator<IContent> {
  binding.assertCurrent();
  request.options.modelParameters?.route?.assertCurrent?.();
  // The router left the send to the owner of recovery, so it is debited here.
  const usedBefore = request.budget.used;
  if (provider.transportAttemptOwnership !== 'physical')
    debitSend(request.budget);
  const routing = openSlotAttempt(request.options, recovery);
  const options =
    recovery === undefined
      ? request.options
      : { ...request.options, oauthAttempt: recovery.bindAttempt() };
  try {
    yield* provider.generateChatCompletion(options);
    await recordCurrentSlotSuccess(request.options, recovery, binding);
    routing?.end('success');
  } catch (error) {
    refundUnsentSlotAttempt(error, recovery, request.budget, usedBefore);
    routing?.end('error', error);
    if (
      recovery !== undefined &&
      error instanceof Error &&
      isUnreadableSlotCredential(error)
    ) {
      const slot = recovery.currentSlot();
      const reasons = { [slot]: unreadableSlotReason(error) };
      throw new AllBucketsExhaustedError(
        binding.providerName,
        [slot],
        await explainMissingCredentials(recovery, error, reasons),
        reasons,
        request.options.runtimeKind,
      );
    }
    throw error;
  } finally {
    routing?.end('aborted');
  }
}

export function countsUnsentFailure(
  ownership: IProvider['transportAttemptOwnership'],
  error: unknown,
  recovery: BucketRequestSession | undefined,
): boolean {
  return (
    ownership === 'physical' &&
    error !== undefined &&
    !(recovery !== undefined && isUnreadableSlotCredential(error))
  );
}

export async function recordCurrentSlotSuccess(
  options: GenerateChatOptions,
  recovery: BucketRequestSession | undefined,
  binding: AdmittedOAuthBinding | undefined,
): Promise<void> {
  if (recovery === undefined) return;
  try {
    options.modelParameters?.route?.assertCurrent?.();
    binding?.assertCurrent();
  } catch {
    return;
  }
  await recovery.recordSuccess();
}

/**
 * A slot that answered with a usage-window rejection is remembered until the
 * window resets, so later requests, in this process or another, try it last.
 */
export async function recordSlotQuotaExhaustion(
  error: unknown,
  recovery: BucketRequestSession | undefined,
): Promise<void> {
  if (recovery === undefined) return;
  const window = readQuotaExhaustionWindow(error);
  if (window?.resetAtMs === undefined) return;
  await recovery.recordQuotaExhaustion({
    claim: window.claim,
    resetAtMs: window.resetAtMs,
  });
}

function debitSend(budget: TransportAttemptBudget): void {
  if (budget.used >= budget.limit) {
    const message = 'Transport attempt budget exhausted';
    throw new RetriesExhaustedError(message, 'server_error', {
      cause: new Error(message),
    });
  }
  budget.used += 1;
}

function unreadableSlotReason(
  error: unknown,
): 'expired-refresh-failed' | 'lock-wait-failed' | 'no-token' {
  const failure = describeSlotRefreshFailure(error);
  return failure === 'refresh-failed'
    ? 'expired-refresh-failed'
    : (failure ?? 'no-token');
}

/**
 * The request found no credential in any slot it tried. When the store
 * cannot be read from this process (a macOS keychain locked to an SSH
 * session), that is the error to report instead of "log in".
 */
export async function explainMissingCredentials(
  recovery: BucketRequestSession,
  error: Error,
  reasons: Readonly<Record<string, string>>,
): Promise<Error> {
  const everySlotMissing =
    unreadableSlotReason(error) === 'no-token' &&
    Object.values(reasons).every((reason) => reason === 'no-token');
  if (!everySlotMissing) return error;
  try {
    await recovery.confirmCredentialsReadable();
    return error;
  } catch (storeError) {
    return storeError instanceof Error ? storeError : error;
  }
}

/** Moves past a slot whose credential cannot be read; false when none remain. */
export function skipUnreadableSlot(
  recovery: BucketRequestSession,
  error: unknown,
  authRetryTimeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  return raceWithAbort(
    recovery.skipUnreadableSlot({
      triggeringReason: unreadableSlotReason(error),
      authRetryTimeoutMs,
      signal,
    }),
    signal,
  );
}

/**
 * An unreadable slot credential never reached the wire, so the attempt that
 * discovered it spends none of the shared send budget.
 */
export function refundUnsentSlotAttempt(
  error: unknown,
  recovery: BucketRequestSession | undefined,
  budget: TransportAttemptBudget,
  usedBeforeAttempt: number,
): void {
  if (recovery !== undefined && isUnreadableSlotCredential(error)) {
    budget.used = usedBeforeAttempt;
  }
}
