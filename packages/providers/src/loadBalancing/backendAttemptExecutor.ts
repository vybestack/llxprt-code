import type { ProviderKeyStorageLike } from '@vybestack/llxprt-code-storage';
/**
 * @license
 * Copyright 2025 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IContent } from '@vybestack/llxprt-code-core/services/history/IContent.js';
import type { DebugLogger } from '@vybestack/llxprt-code-core/debug/DebugLogger.js';
import type { GenerateChatOptions, IProvider } from '../IProvider.js';
import type {
  ResolvedSubProfile,
  LoadBalancerSubProfile,
  FailoverSettings,
} from './loadBalancerTypes.js';
import type { AttemptLifecycleObserver } from '../logging/attemptLifecycle.js';
import type {
  BackendAttemptContext,
  BackendMetricsHooks,
} from './backendLifecycleNotifier.js';
import {
  notifyBackendResult,
  recordBackendSuccess,
} from './backendLifecycleNotifier.js';
import type { DelegateAttempt } from './delegateAttempt.js';
import {
  cleanupDelegateAttempt,
  createDelegateAttempt,
  requireTransportAttempt,
} from './delegateAttempt.js';
import { wrapWithTimeout } from './streamTimeout.js';
import {
  findRequestCommitState,
  findRequestRecoveryTracking,
} from '../retryRequestContext.js';
import { createHash } from 'node:crypto';
import type { CircuitBreakerManager } from './circuitBreakerManager.js';
import { resolveMemberAuthentication } from './memberAuthentication.js';
import { openUnboundMemberAttempt } from '../routingTrace.js';

export interface BackendAttemptDeps {
  readonly keyStorage?: Pick<ProviderKeyStorageLike, 'getKey'>;
  readonly logger: DebugLogger;
  readonly circuitBreaker: CircuitBreakerManager;
  assertDispatch(
    authenticated: ResolvedSubProfile | LoadBalancerSubProfile,
  ): Promise<void>;
  markActiveSelection(name: string): void;
  buildResolvedOptions(
    subProfile: ResolvedSubProfile | LoadBalancerSubProfile,
    options: GenerateChatOptions,
  ): GenerateChatOptions;
  getMetricsHooks(): BackendMetricsHooks;
  incrementStats(name: string): void;
}

export interface BackendAttemptParams {
  readonly subProfile: ResolvedSubProfile | LoadBalancerSubProfile;
  readonly options: GenerateChatOptions;
  readonly delegateProvider: IProvider;
  readonly settings: FailoverSettings;
  readonly startTime: number;
  readonly chunksYielded: { value: boolean };
  readonly lifecycleObserver: AttemptLifecycleObserver | undefined;
  /** Factory that starts the backend attempt lifecycle. Called only
   * after setup checks pass, immediately before the actual delegate
   * generateChatCompletion invocation — so exhausted transport budgets do
   * NOT emit phantom lifecycle start events. Returns the context needed for
   * the terminal record. */
  readonly startBackendAttempt: (
    resolvedOptions: GenerateChatOptions,
  ) => BackendAttemptContext | null;
  readonly deps: BackendAttemptDeps;
}

/**
 * Validate that the backend is ready for an attempt. May throw when the
 * transport budget is exhausted. Does NOT emit lifecycle events or invoke
 * the delegate — callers can safely failover when this throws without
 * leaving a phantom lifecycle record.
 *
 * Returns the resolved options and delegate provider so the caller can
 * start the lifecycle and invoke the delegate immediately after.
 */
async function resolveBackendDelegate(
  configuredSubProfile: ResolvedSubProfile | LoadBalancerSubProfile,
  options: GenerateChatOptions,
  delegateProvider: IProvider,
  deps: BackendAttemptDeps,
): Promise<{
  resolvedOptions: GenerateChatOptions;
  delegateProvider: IProvider;
  subProfile: ResolvedSubProfile | LoadBalancerSubProfile;
}> {
  const subProfile = await resolveMemberAuthentication(
    configuredSubProfile,
    deps.logger,
    deps.keyStorage,
  );
  const resolvedOptions = deps.buildResolvedOptions(subProfile, options);
  requireTransportAttempt(resolvedOptions, delegateProvider);
  return { resolvedOptions, delegateProvider, subProfile };
}

/**
 * Invoke the delegate provider and wrap the resulting iterator with
 * timeout handling. This is the point where a real transport attempt
 * begins — lifecycle start must have already been emitted.
 */
function startDelegateIterator(
  delegateProvider: IProvider,
  resolvedOptions: GenerateChatOptions,
  settings: FailoverSettings,
  subProfile: ResolvedSubProfile | LoadBalancerSubProfile,
  deps: BackendAttemptDeps,
): { attempt: DelegateAttempt; iterator: AsyncGenerator<IContent> } {
  const tracking = findRequestRecoveryTracking(resolvedOptions);
  tracking?.recordTarget(subProfile.name);
  if (tracking && subProfile.authToken !== undefined) {
    // Only an opaque digest is stored; the token itself never enters the
    // request budget record (issue #2532 telemetry-no-secrets rule).
    tracking.recordCredentialId(
      createHash('sha256')
        .update(subProfile.authToken)
        .digest('hex')
        .slice(0, 12),
    );
  }
  const attempt = createDelegateAttempt(resolvedOptions);
  const rawIterator = delegateProvider.generateChatCompletion(attempt.options);
  const iterator = wrapWithTimeout(
    rawIterator,
    settings.timeoutMs,
    subProfile.name,
    deps.logger,
    attempt.linked.controller,
    findRequestCommitState(resolvedOptions),
  );
  return { attempt, iterator };
}

function notifyIncompleteAttempt(
  terminalEmitted: boolean,
  lifecycleObserver: AttemptLifecycleObserver | undefined,
  attemptCtx: BackendAttemptContext | null,
  subProfile: ResolvedSubProfile | LoadBalancerSubProfile,
): void {
  if (!terminalEmitted) {
    notifyBackendResult(
      lifecycleObserver,
      attemptCtx,
      subProfile,
      'aborted',
      'consumer early close',
    );
  }
}

/**
 * Validates the backend and opens its attempt records immediately before the
 * delegate is invoked: the lifecycle start and the routing trace attempt.
 */
async function beginBackendAttempt(params: BackendAttemptParams) {
  const prepared = await resolveBackendDelegate(
    params.subProfile,
    params.options,
    params.delegateProvider,
    params.deps,
  );
  await params.deps.assertDispatch(prepared.subProfile);
  // Facts snapshot must read the resolved options: the retry context
  // record is attached (and shared) through the delegate metadata chain.
  const attemptCtx = params.startBackendAttempt(prepared.resolvedOptions);
  const routing = openUnboundMemberAttempt(prepared.resolvedOptions);
  return { prepared, attemptCtx, routing };
}

/**
 * Execute a single backend attempt within the failover loop, collecting
 * chunks, recording success/failure metrics, and emitting terminal
 * lifecycle notifications.
 *
 * Extracted from LoadBalancingProvider to keep the main class under the
 * max-lines limit while preserving identical behavior.
 */
export async function* executeBackendAttempt(
  params: BackendAttemptParams,
): AsyncGenerator<IContent> {
  const {
    subProfile,
    settings,
    startTime,
    chunksYielded,
    lifecycleObserver,
    deps,
  } = params;

  deps.markActiveSelection(subProfile.name);
  const chunks: IContent[] = [];
  let terminalEmitted = false;
  const { prepared, attemptCtx, routing } = await beginBackendAttempt(params);

  try {
    const delegate = startDelegateIterator(
      prepared.delegateProvider,
      prepared.resolvedOptions,
      settings,
      prepared.subProfile,
      deps,
    );
    for await (const chunk of cleanupDelegateAttempt(
      delegate.attempt,
      delegate.iterator,
    )) {
      chunksYielded.value = true;
      chunks.push(chunk);
      yield chunk;
    }
    recordBackendSuccess(
      subProfile,
      startTime,
      chunks,
      deps.getMetricsHooks(),
      lifecycleObserver,
      attemptCtx,
    );
    routing?.end('success');
    terminalEmitted = true;
    deps.incrementStats(subProfile.name);
    deps.circuitBreaker.recordBackendSuccess(subProfile.name);
    deps.logger.debug(
      () => `[LB:failover] Success on backend: ${subProfile.name}`,
    );
  } catch (error) {
    const isAbort =
      error instanceof Error &&
      (error.name === 'AbortError' ||
        (error as NodeJS.ErrnoException).code === 'ABORT_ERR');
    notifyBackendResult(
      lifecycleObserver,
      attemptCtx,
      subProfile,
      isAbort ? 'aborted' : 'error',
      error instanceof Error ? error.message : String(error),
      error,
    );
    routing?.end(isAbort ? 'aborted' : 'error', error);
    terminalEmitted = true;
    throw error;
  } finally {
    routing?.end('aborted');
    notifyIncompleteAttempt(
      terminalEmitted,
      lifecycleObserver,
      attemptCtx,
      subProfile,
    );
  }
}
