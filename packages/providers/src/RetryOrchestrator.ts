/**
 * @license
 * Copyright 2025 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 *
 * @plan PLAN-20260128issue808
 * RetryOrchestrator - Centralized retry and bucket failover management
 *
 * This wrapper implements the "external retry orchestrator" pattern,
 * moving ALL retry logic out of individual providers into a single,
 * consistent implementation that handles:
 *
 * 1. Exponential backoff with jitter
 * 2. OAuth bucket failover
 * 3. Throttle wait time tracking
 * 4. Abort signal propagation
 *
 * Architecture:
 * - Providers throw immediately on errors (fast-fail)
 * - RetryOrchestrator handles all retry/backoff/failover logic
 * - Works with BucketFailoverHandler from config
 * - Respects ephemeral settings (retries, retrywait)
 */

import type { ProviderRetryOperations } from '@vybestack/llxprt-code-core/runtime/contracts/ProviderRetryOperations.js';
import {
  type IProvider,
  type GenerateChatOptions,
  type ProviderToolset,
} from './IProvider.js';
import type { PromptEnvelopeProjection } from '@vybestack/llxprt-code-core/runtime/contracts/PromptEstimation.js';
import type { IModel } from './IModel.js';
import type { IContent } from '@vybestack/llxprt-code-core/services/history/IContent.js';

import { AllBucketsExhaustedError } from './errors.js';
import type { StructuredErrorCategory } from '@vybestack/llxprt-code-core/core/turn.js';
import {
  createAbortError,
  delay,
} from '@vybestack/llxprt-code-core/utils/delay.js';
import { guardStream } from './guardedStream.js';
import { DebugLogger } from '@vybestack/llxprt-code-core/debug/DebugLogger.js';
import {
  claimProviderErrorObservation,
  invokeProviderErrorObserver,
  toObservedProviderError,
} from './providerErrorObservation.js';
import {
  delegateGetStats,
  delegateGetLoadBalancerConfig,
} from './loadBalancing/wrappedProviderDelegation.js';
import {
  createLinkedAbortController,
  getRequestSignal,
  withRequestSignal,
} from './utils/abortSignal.js';
import {
  resolveRetryRequestContext,
  getRequestCommitState,
  type RetryRequestContext,
} from './retryRequestContext.js';
import {
  readAdmittedOAuthBinding,
  type AdmittedOAuthBinding,
  type BucketRequestSession,
} from './auth/admittedOAuthBinding.js';
import {
  admitRoutedBucketRecovery,
  dispatchBoundWithoutRecovery,
  countsUnsentFailure,
  isUnreadableSlotCredential,
  refundUnsentSlotAttempt,
  recordCurrentSlotSuccess,
  recordSlotQuotaExhaustion,
  skipUnreadableSlot,
  explainMissingCredentials,
  slotFailoverThreshold,
  type AdmittedRecovery,
  type RecoveryLimits,
} from './retryBucketRecovery.js';
import {
  accountProviderAttempt,
  beginProviderTransportAttempt,
  createInitialRetryState,
  providerOwnsTransportAttempts,
} from './retryTransportOwnership.js';
import { RetryPromptEnvelopeRefresh } from './retryPromptEnvelopeRefresh.js';
import { safeGetDefaultModel } from './utils/safeDefaultModel.js';
import {
  classifyRetryError,
  isTerminalRetryError,
  resetRetryErrorCounters,
  updateRetryErrorCounters,
} from './retryErrorClassification.js';
import { decodeRetryFailure } from './retryFailureTaxonomy.js';
import { buildFailureReport } from './retryFailureReport.js';
import { invokeAuthErrorHandler } from './retryAuthErrorHandler.js';
import type { TransportAttemptBudget } from './transportAttemptBudget.js';
import {
  attemptBucketFailover,
  bucketRejectionReason,
  isCredentialSpecificReason,
  consumeSwitchedSendDelay,
  shouldFailoverNow,
} from './retryFailoverLogic.js';
import { decideCommittedFailure } from './retryCommitGate.js';
import {
  createRetriesExhaustedError,
  throwIfEmptyStreamExhaustsBudget,
} from './retryExhaustion.js';
import { decideRetryOrThrow } from './retryDelayPolicy.js';
import { getAttemptLifecycleObserver } from './logging/attemptLifecycle.js';
import type { AttemptStatus } from './logging/attemptLifecycle.js';
import { AttemptNotificationContext } from './retryAttemptNotifier.js';
import {
  describeSlotRefreshFailure,
  openSlotAttempt,
  readRoutingMemberTrace,
  observeRoutingRequest,
  type RoutingTraceStore,
} from './routingTrace.js';

import { randomUUID } from 'node:crypto';

function selectBucketRetryOperations(
  operations: ProviderRetryOperations,
): ProviderRetryOperations {
  return {
    tryBucketFailover: operations.tryBucketFailover,
    readLastSwitchRevisited: operations.readLastSwitchRevisited,
    readFailoverBuckets: operations.readFailoverBuckets,
    readFailoverReasons: operations.readFailoverReasons,
    resetBucketSession: operations.resetBucketSession,
  };
}

function extractSignal(options: GenerateChatOptions): AbortSignal | undefined {
  return getRequestSignal(options);
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

export interface RetryOrchestratorConfig {
  /** Maximum retry attempts (default: 6) */
  maxAttempts?: number;
  /** Initial delay in ms before first retry (default: 5000) */
  initialDelayMs?: number;
  /** Maximum delay in ms between retries (default: 30000) */
  maxDelayMs?: number;
  /** Timeout for first chunk in streaming mode in ms (optional) */
  streamingTimeoutMs?: number;
  /** Timeout for blocking OAuth reauthentication during bucket failover in ms (default: 30000) */
  authRetryTimeoutMs?: number;
  /** Callback to track throttle wait time for metrics */
  trackThrottleWaitTime?: (waitTimeMs: number) => void;
}

/**
 * RetryOrchestrator wraps a provider to add centralized retry, backoff,
 * and bucket failover logic. This enables the "fast-fail" pattern where
 * providers throw immediately on errors and the orchestrator handles retries.
 */
export class RetryOrchestrator implements IProvider {
  readonly name: string;
  readonly wrappedProvider: IProvider;
  private readonly logger = new DebugLogger('llxprt:retry:orchestrator');
  private readonly config: Required<RetryOrchestratorConfig>;

  get transportAttemptOwnership(): IProvider['transportAttemptOwnership'] {
    return this.wrappedProvider.transportAttemptOwnership;
  }

  constructor(
    provider: IProvider,
    config?: RetryOrchestratorConfig,
    private readonly routing?: RoutingTraceStore,
  ) {
    this.wrappedProvider = provider;
    this.name = provider.name;

    // Apply defaults
    this.config = {
      maxAttempts: config?.maxAttempts ?? 6,
      initialDelayMs: config?.initialDelayMs ?? 5000,
      maxDelayMs: config?.maxDelayMs ?? 30000,
      streamingTimeoutMs: config?.streamingTimeoutMs ?? 0,
      authRetryTimeoutMs: config?.authRetryTimeoutMs ?? 30000,
      trackThrottleWaitTime: config?.trackThrottleWaitTime ?? (() => {}),
    };
  }

  // Delegate all IProvider methods to wrapped provider

  async getModels(): Promise<IModel[]> {
    return this.wrappedProvider.getModels();
  }

  getDefaultModel(): string {
    return safeGetDefaultModel(this.wrappedProvider);
  }

  getCurrentModel?(): string {
    return this.wrappedProvider.getCurrentModel?.() ?? '';
  }

  getToolFormat?(): string {
    return this.wrappedProvider.getToolFormat?.() ?? '';
  }

  isPaidMode?(): boolean {
    return this.wrappedProvider.isPaidMode?.() ?? false;
  }

  getModelParams?(): Record<string, unknown> | undefined {
    return this.wrappedProvider.getModelParams?.();
  }

  getContextLimit?(): number | undefined {
    return this.wrappedProvider.getContextLimit?.();
  }

  clearAuthCache?(): void {
    this.wrappedProvider.clearAuthCache?.();
  }

  // Forward clearState so ProviderManager.setActiveProvider's uniform
  // switch-away state clear (#2626) reaches the underlying provider through
  // the standard wrapping chain instead of stopping at this wrapper.
  // clearState is an optional member outside IProvider, so it is detected
  // structurally (same pattern as LoggingProviderWrapper.clearState).
  clearState?(): void {
    if ('clearState' in this.wrappedProvider) {
      const candidate = (this.wrappedProvider as { clearState?: () => void })
        .clearState;
      candidate?.call(this.wrappedProvider);
    }
  }

  clearAuth?(): void {
    this.wrappedProvider.clearAuth?.();
  }

  /**
   * Delegate projectPromptEnvelope to the wrapped provider so the
   * prompt-envelope estimation capability is visible through the wrapper chain
   * (issue #2817, finding #1). Without this delegation, ProviderManager
   * returns a wrapped provider that hides the capability from the agent layer.
   *
   * Resolves to `undefined` when the wrapped provider does not implement the
   * seam. Because ProviderManager wraps EVERY provider, throwing here would
   * break sends for every out-of-scope protocol (Gemini, OpenAI-Vercel,
   * load-balanced providers); absence of the capability is a normal state,
   * not an error.
   */
  async projectPromptEnvelope(
    options: GenerateChatOptions,
  ): Promise<PromptEnvelopeProjection | undefined> {
    return this.wrappedProvider.projectPromptEnvelope?.(options);
  }

  /**
   * Delegate getStats() to the wrapped provider when supported (e.g.
   * LoadBalancingProvider). Without this passthrough the footer and
   * diagnostics read stats through the wrapper chain and receive undefined,
   * because this orchestrator sits between LoggingProviderWrapper and the
   * underlying provider.
   */
  getStats(): unknown {
    return delegateGetStats(this.wrappedProvider);
  }

  /**
   * Delegate getLoadBalancerConfig() to the wrapped provider when supported
   * (LoadBalancingProvider), so profile persistence can serialize the active
   * load balancer through the wrapper chain (issue #2479).
   */
  getLoadBalancerConfig(): unknown {
    return delegateGetLoadBalancerConfig(this.wrappedProvider);
  }

  /**
   * Main method with retry orchestration logic
   * Supports both overloaded signatures accepted by the provider contract
   */
  generateChatCompletion(
    optionsOrContents: GenerateChatOptions | IContent[],
    tools?: ProviderToolset,
    signal?: AbortSignal,
  ): AsyncIterableIterator<IContent> {
    // Normalize arguments to GenerateChatOptions
    let options: GenerateChatOptions;

    if (Array.isArray(optionsOrContents)) {
      const legacyOptions: GenerateChatOptions = {
        contents: optionsOrContents,
        tools,
      };
      options =
        signal === undefined
          ? legacyOptions
          : withRequestSignal(legacyOptions, signal);
    } else {
      options =
        signal === undefined
          ? optionsOrContents
          : withRequestSignal(optionsOrContents, signal);
    }

    return this.generateChatCompletionWithRetry(options);
  }

  /**
   * Core retry orchestration logic
   */
  private async *generateChatCompletionWithRetry(
    options: GenerateChatOptions,
  ): AsyncIterableIterator<IContent> {
    // A router member without an admitted OAuth selection keeps the router's
    // own recovery; a member with one is recovered here, in one place.
    const binding = readAdmittedOAuthBinding(options.metadata);
    if (
      options.metadata?.loadBalancerDelegate === true &&
      binding === undefined
    ) {
      yield* this.wrappedProvider.generateChatCompletion(options);
      return;
    }
    const signal = extractSignal(options);
    if (isSignalAborted(signal)) throw createAbortError(signal?.reason);
    const request = resolveRetryRequestContext(options, this.config);
    try {
      yield* this.runRetryRequest(request, signal, binding);
    } finally {
      request.releaseBudget();
    }
  }

  private createRetriesExhaustedError(
    lastError: unknown,
    budget: { used: number },
  ): Error {
    const finalError =
      lastError ?? new Error('Shared transport attempt budget exhausted');
    const { category, status } = classifyRetryError(finalError);
    return createRetriesExhaustedError(
      finalError,
      budget.used,
      category,
      status,
    );
  }

  private async *runRetryRequest(
    request: RetryRequestContext,
    signal: AbortSignal | undefined,
    binding: AdmittedOAuthBinding | undefined,
  ): AsyncIterableIterator<IContent> {
    const pending = admitRoutedBucketRecovery(
      request,
      binding,
      this.routing,
      this,
      () => this.getDefaultModel(),
    );
    const { admitted, trace } =
      pending instanceof Promise ? await pending : pending;
    if (
      binding !== undefined &&
      request.options.metadata?.loadBalancerDelegate === true &&
      !admitted.rotates
    ) {
      yield* dispatchBoundWithoutRecovery(
        this.wrappedProvider,
        request,
        admitted.recovery,
        binding,
      );
      return;
    }
    const attempts = this.runAttemptLoop(request, signal, binding, admitted);
    yield* trace === undefined
      ? attempts
      : observeRoutingRequest(trace, attempts);
  }

  private async *runAttemptLoop(
    request: RetryRequestContext,
    signal: AbortSignal | undefined,
    binding: AdmittedOAuthBinding | undefined,
    admitted: AdmittedRecovery,
  ): AsyncGenerator<IContent> {
    const { budget, options: requestOptions } = request;
    const { recovery, limits } = admitted;
    const ownership = this.transportAttemptOwnership;
    const bucketFailoverHandler = selectBucketRetryOperations(requestOptions);
    let lastError: unknown;
    const retryState = createInitialRetryState(limits.initialDelayMs);
    const envelopeRefresh = new RetryPromptEnvelopeRefresh(budget.used);
    while (envelopeRefresh.canRetry(budget)) {
      if (isSignalAborted(signal)) throw createAbortError(signal?.reason);
      requestOptions.modelParameters?.route?.assertCurrent?.();
      request.recordTarget(this.name);
      const routing = openSlotAttempt(requestOptions, recovery);
      const usedBefore = budget.used;
      const linked = createLinkedAbortController(signal);
      const notification = this.createAttemptNotification(
        requestOptions,
        budget.used,
      );
      notification.maybeNotifyStart();
      let attemptError: unknown;
      let terminalStatus: AttemptStatus = 'aborted';
      try {
        yield* this.executeRawAttempt(
          request,
          envelopeRefresh,
          linked,
          retryState,
          bucketFailoverHandler,
          recovery,
          binding,
        );
        terminalStatus = 'success';
        return;
      } catch (error) {
        attemptError = error;
        terminalStatus = this.resolveTerminalStatus(error);
        refundUnsentSlotAttempt(error, recovery, budget, usedBefore);
      } finally {
        routing?.end(terminalStatus, attemptError);
        this.finalizeAttempt(
          linked,
          envelopeRefresh.options,
          budget,
          usedBefore,
          notification,
          terminalStatus,
          attemptError,
          request,
        );
        await envelopeRefresh.settle(
          budget.used - usedBefore,
          countsUnsentFailure(ownership, attemptError, recovery),
          terminalStatus === 'success',
          attemptError,
        );
      }
      lastError = attemptError;
      if (attemptError === undefined) continue;
      const action = await this.recoverFromAttemptError(
        attemptError,
        request,
        signal,
        retryState,
        limits,
        bucketFailoverHandler,
        envelopeRefresh.recoveryConsumption,
        recovery,
      );
      if (action.type === 'throw') throw action.error;
    }

    throw this.createRetriesExhaustedError(lastError, budget);
  }

  private async *executeRawAttempt(
    request: RetryRequestContext,
    envelopeRefresh: RetryPromptEnvelopeRefresh,
    linked: { controller: AbortController },
    retryState: {
      attempt: number;
      currentDelay: number;
      consecutive429s: number;
      consecutiveAuthErrors: number;
      consecutiveNetworkErrors: number;
      consecutiveServerErrors: number;
    },
    bucketFailoverHandler: ProviderRetryOperations,
    recovery: BucketRequestSession | undefined,
    binding: AdmittedOAuthBinding | undefined,
  ): AsyncIterableIterator<IContent> {
    const { budget } = request;
    const attemptOptions = await envelopeRefresh.prepare(
      this,
      request.options,
      linked.controller.signal,
      recovery,
    );
    if (linked.controller.signal.aborted) {
      throw createAbortError(linked.controller.signal.reason);
    }
    attemptOptions.modelParameters?.route?.assertCurrent?.();
    binding?.assertCurrent();
    beginProviderTransportAttempt(
      providerOwnsTransportAttempts(this.wrappedProvider),
      attemptOptions,
    );
    const stream = this.wrappedProvider.generateChatCompletion(attemptOptions);
    const producedContent =
      this.config.streamingTimeoutMs > 0
        ? yield* guardStream(stream, {
            timeoutMs: this.config.streamingTimeoutMs,
            attemptController: linked.controller,
            context: request,
          })
        : yield* guardStream(stream, {
            attemptController: linked.controller,
            context: request,
          });
    throwIfEmptyStreamExhaustsBudget(
      producedContent,
      budget.used,
      budget.limit,
    );
    resetRetryErrorCounters(retryState);
    bucketFailoverHandler.resetBucketSession?.();
    await recordCurrentSlotSuccess(attemptOptions, recovery, binding);
  }

  /**
   * Only genuine abort/cancellation is recorded as 'aborted'. Errors after
   * partial stream output (marked by isTerminalRetryError) are transport
   * failures and must remain 'error' so error-vs-cancellation metrics are
   * not corrupted.
   */
  private resolveTerminalStatus(error: unknown): AttemptStatus {
    return isAbortError(error) ? 'aborted' : 'error';
  }

  private finalizeAttempt(
    linked: { controller: AbortController; dispose(): void },
    attemptOptions: GenerateChatOptions | undefined,
    budget: TransportAttemptBudget,
    usedBefore: number,
    notification: AttemptNotificationContext,
    terminalStatus: AttemptStatus,
    attemptError: unknown,
    request: RetryRequestContext,
  ): void {
    linked.controller.abort();
    linked.dispose();
    // A failed prompt-envelope refresh (#3444) aborts the attempt before any
    // options reach the provider, so there is no provider attempt to account.
    if (attemptOptions === undefined) {
      notification.notifyEnd(
        terminalStatus,
        resolveAttemptErrorMessage(terminalStatus, attemptError),
        buildFailureReport(request, terminalStatus, attemptError, this.logger),
      );
      return;
    }
    accountProviderAttempt(
      this.wrappedProvider,
      attemptOptions,
      budget,
      usedBefore,
    );
    notification.notifyEnd(
      terminalStatus,
      resolveAttemptErrorMessage(terminalStatus, attemptError),
      buildFailureReport(request, terminalStatus, attemptError, this.logger),
    );
  }

  private createAttemptNotification(
    options: GenerateChatOptions,
    attemptIndex: number,
  ): AttemptNotificationContext {
    const observer = getAttemptLifecycleObserver(options.metadata);
    return new AttemptNotificationContext(
      observer,
      observer !== undefined,
      attemptIndex,
      randomUUID(),
      options.resolved?.model ?? safeGetDefaultModel(this.wrappedProvider),
      performance.now(),
      this.name,
      this.logger,
    );
  }

  /**
   * Classifies the error, updates consecutive counters, runs auth/failover
   * handlers, and returns either a throw action or continue action.
   */
  private observeProviderError(
    options: GenerateChatOptions,
    error: unknown,
    status: number | undefined,
    category: StructuredErrorCategory | undefined,
  ): void {
    if (!claimProviderErrorObservation(options, error)) return;
    invokeProviderErrorObserver(
      options.onProviderError,
      toObservedProviderError(error, status, category),
      (observerError) => {
        this.logger.debug(
          () => `Provider error observer failed: ${String(observerError)}`,
        );
      },
    );
  }

  /**
   * Post-exposure failures are terminal: the guarded stream commits before
   * every outward yield, and its post-yield errors also carry the WeakSet
   * terminal mark. A committed request may still repair auth for FUTURE
   * requests (one-shot, no replay), then the error surfaces.
   */
  private async resolveCommittedFailureAction(
    error: unknown,
    request: RetryRequestContext,
  ): Promise<
    { type: 'throw'; error: unknown } | { type: 'continue' } | undefined
  > {
    const failure =
      isTerminalRetryError(error) || getRequestCommitState(request).committed
        ? decodeRetryFailure(error)
        : undefined;
    if (failure === undefined) return undefined;
    return decideCommittedFailure(
      error,
      request,
      failure,
      (authError, authOptions, errorStatus, authSignal) =>
        // The gate swallows repair failures by design (the committed
        // error surfaces either way); log them so the silent catch is
        // observable in debug output.
        invokeAuthErrorHandler(
          authError,
          authOptions,
          errorStatus,
          authSignal,
          this.name,
          this.logger,
        ).catch((repairError: unknown) => {
          this.logger.debug(
            () => `Post-commitment auth repair failed: ${String(repairError)}`,
          );
          throw repairError;
        }),
    );
  }

  private async handleRetryError(
    error: unknown,
    request: RetryRequestContext,
    signal: AbortSignal | undefined,
    state: ReturnType<typeof createInitialRetryState>,
    limits: RecoveryLimits,
    bucketFailoverHandler: ProviderRetryOperations,
    recoveryAttempt: number,
    recovery: BucketRequestSession | undefined,
  ): Promise<{ type: 'throw'; error: unknown } | { type: 'continue' }> {
    const { maxAttempts, initialDelayMs, failoverThreshold } = limits;
    const { options, authRetryTimeoutMs, budget } = request;
    state.attempt = recoveryAttempt;
    const committedFailure = await this.resolveCommittedFailureAction(
      error,
      request,
    );
    if (committedFailure !== undefined) return committedFailure;

    const classification = classifyRetryError(error);
    const { status: errorStatus, category, ...f } = classification;
    this.observeProviderError(options, error, errorStatus, category);
    this.recordRetryClassification(classification, state, maxAttempts);
    await recordSlotQuotaExhaustion(error, recovery);

    const shouldAttemptRefreshRetry = await this.maybeRefreshAuth(
      f.isAuthError,
      state.consecutiveAuthErrors,
      state.attempt,
      maxAttempts,
      error,
      options,
      errorStatus,
      signal,
      recovery,
    );

    this.advanceUnrecoveredAuth(
      state,
      f.isAuthError,
      shouldAttemptRefreshRetry,
      options,
    );
    if (
      shouldFailoverNow(
        state,
        maxAttempts,
        error,
        bucketFailoverHandler,
        slotFailoverThreshold(error, budget, recovery, failoverThreshold),
      )
    ) {
      return this.handleFailoverDecision(
        errorStatus,
        f.is429,
        f.isNetworkError,
        f.is5xxServerError,
        state,
        initialDelayMs,
        bucketFailoverHandler,
        error,
        authRetryTimeoutMs,
        signal,
        request,
      );
    }

    return decideRetryOrThrow(
      error,
      state,
      maxAttempts,
      initialDelayMs,
      shouldAttemptRefreshRetry,
      signal,
      category,
      errorStatus,
      request,
      this.config,
      this.logger,
    );
  }

  /** A bound slot with no readable credential is skipped; any other failure is recovered normally. */
  private recoverFromAttemptError(
    error: unknown,
    request: RetryRequestContext,
    signal: AbortSignal | undefined,
    state: ReturnType<typeof createInitialRetryState>,
    limits: RecoveryLimits,
    bucketFailoverHandler: ProviderRetryOperations,
    recoveryAttempt: number,
    recovery: BucketRequestSession | undefined,
  ): Promise<{ type: 'throw'; error: unknown } | { type: 'continue' }> {
    if (
      recovery !== undefined &&
      !request.committed &&
      isUnreadableSlotCredential(error)
    ) {
      resetRetryErrorCounters(state);
      return this.moveOffUnreadableSlot(
        error,
        recovery,
        request,
        signal,
        bucketFailoverHandler,
        request.authRetryTimeoutMs,
      );
    }
    return this.handleRetryError(
      error,
      request,
      signal,
      state,
      limits,
      bucketFailoverHandler,
      recoveryAttempt,
      recovery,
    );
  }

  /** The bound slot has no readable credential: skip it without a send. */
  private async moveOffUnreadableSlot(
    error: unknown,
    recovery: BucketRequestSession,
    request: RetryRequestContext,
    signal: AbortSignal | undefined,
    bucketFailoverHandler: ProviderRetryOperations,
    authRetryTimeoutMs: number,
  ): Promise<{ type: 'throw'; error: unknown } | { type: 'continue' }> {
    if (await skipUnreadableSlot(recovery, error, authRetryTimeoutMs, signal)) {
      return { type: 'continue' };
    }
    const lastError = await explainMissingCredentials(
      recovery,
      error as Error,
      bucketFailoverHandler.readFailoverReasons?.() ?? {},
    );
    return {
      type: 'throw',
      error: this.createAllBucketsExhaustedError(
        bucketFailoverHandler,
        lastError,
        request.options.runtimeKind,
      ),
    };
  }

  private async handleFailoverDecision(
    errorStatus: number | undefined,
    is429: boolean,
    isNetworkError: boolean,
    is5xxServerError: boolean,
    state: {
      consecutive429s: number;
      consecutiveNetworkErrors: number;
      consecutiveAuthErrors: number;
      consecutiveServerErrors: number;
      attempt: number;
      currentDelay: number;
    },
    initialDelayMs: number,
    bucketFailoverHandler: ProviderRetryOperations,
    error: unknown,
    authRetryTimeoutMs: number,
    signal: AbortSignal | undefined,
    request: RetryRequestContext,
  ): Promise<{ type: 'throw'; error: unknown } | { type: 'continue' }> {
    const reason = bucketRejectionReason(error);
    const failoverResult = await attemptBucketFailover(
      errorStatus,
      is429,
      isNetworkError,
      is5xxServerError,
      state,
      bucketFailoverHandler,
      authRetryTimeoutMs,
      signal,
      this.logger,
      reason,
    );
    if (failoverResult === 'continue') {
      const ms = consumeSwitchedSendDelay(
        bucketFailoverHandler,
        state,
        { error, credentialSpecific: isCredentialSpecificReason(reason) },
        this.config.maxDelayMs,
      );
      if (ms > 0) {
        await delay(ms, signal);
        request.recordWait(ms);
        this.config.trackThrottleWaitTime(ms);
      }
      return { type: 'continue' };
    }
    return {
      type: 'throw',
      error: this.createAllBucketsExhaustedError(
        bucketFailoverHandler,
        error as Error,
        request.options.runtimeKind,
      ),
    };
  }

  private recordRetryClassification(
    classification: ReturnType<typeof classifyRetryError>,
    state: ReturnType<typeof createInitialRetryState>,
    maxAttempts: number,
  ): void {
    const { status: errorStatus, ...f } = classification;
    this.logger.debug(
      () =>
        `[attempt ${state.attempt}/${maxAttempts}] Error: status=${errorStatus}, is429=${f.is429}, is402=${f.is402}, isAuth=${f.isAuthError}, isNetwork=${f.isNetworkError}, is5xx=${f.is5xxServerError}`,
    );
    updateRetryErrorCounters(state, classification);
  }

  private advanceUnrecoveredAuth(
    state: { consecutiveAuthErrors: number },
    isAuthError: boolean,
    recovered: boolean,
    options: GenerateChatOptions,
  ): void {
    if (isAuthError && !recovered && options.tryBucketFailover) {
      state.consecutiveAuthErrors = Math.max(2, state.consecutiveAuthErrors);
    }
  }

  /**
   * Invoke the auth error handler on the first consecutive auth failure (if
   * retries remain), returning whether a refresh attempt was made. Only grant
   * the retry when a recovery mechanism that can change the outcome is
   * configured (an onAuthError or bucket-failover handler) — otherwise it only
   * burns an attempt + backoff on a terminal 403 (issue #2917).
   */
  private async maybeRefreshAuth(
    isAuthError: boolean,
    consecutiveAuthErrors: number,
    attempt: number,
    maxAttempts: number,
    error: unknown,
    options: GenerateChatOptions,
    errorStatus: number | undefined,
    signal: AbortSignal | undefined,
    recovery: BucketRequestSession | undefined,
  ): Promise<boolean> {
    if (!(isAuthError && consecutiveAuthErrors === 1 && attempt < maxAttempts))
      return false;
    if (!options.handleAuthError) return false;
    return invokeAuthErrorHandler(
      error,
      options,
      errorStatus,
      signal,
      this.name,
      this.logger,
      (error) => {
        const result = describeSlotRefreshFailure(error);
        const trace = readRoutingMemberTrace(options.metadata);
        if (result !== undefined && trace !== undefined) {
          trace.request.record(
            trace.ordinal,
            recovery?.currentSlotOrdinal() ?? null,
            'refresh',
            result,
          );
        }
      },
    );
  }

  /**
   * Creates an AllBucketsExhaustedError with failure reasons
   * @plan PLAN-20260223-ISSUE1598.P16
   * @requirement REQ-1598-IC09
   */
  private createAllBucketsExhaustedError(
    handler: ProviderRetryOperations,
    lastError: Error,
    runtimeKind: GenerateChatOptions['runtimeKind'],
  ): AllBucketsExhaustedError {
    const buckets = handler.readFailoverBuckets?.() ?? [];

    // Get failure reasons if available
    const reasons = handler.readFailoverReasons?.() ?? {};

    return new AllBucketsExhaustedError(
      this.name,
      buckets,
      lastError,
      reasons,
      runtimeKind,
    );
  }
}
function resolveAttemptErrorMessage(
  status: AttemptStatus,
  error: unknown,
): string | undefined {
  if (status === 'success' || error === undefined) return undefined;
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * Returns true only for genuine abort/cancellation errors. Partial-output
 * transport failures (marked by isTerminalRetryError) are NOT aborts.
 */
function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === 'AbortError' ||
    (error as NodeJS.ErrnoException).code === 'ABORT_ERR'
  );
}
