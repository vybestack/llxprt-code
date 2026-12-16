/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Redacted trace of where each routed logical request stopped (issue #4149).
 *
 * The routing layers report what they actually did: a member passed over, a
 * slot chosen, a request that reached the transport, output that reached the
 * caller, a budget that ran out. The trace stores closed vocabularies and
 * counters only. It never keeps an error message, credential, bucket name,
 * header, path, owner id or prompt, so a snapshot is safe to print.
 *
 * `sent` is set at the HTTP or WebSocket send boundary. A slot whose
 * credential could not be read never gets there.
 */

import { CredentialResolutionError } from '@vybestack/llxprt-code-auth';
import {
  ROUTING_ATTEMPT_LIMIT,
  ROUTING_REQUEST_HISTORY_LIMIT,
  type RoutingAttemptSnapshot,
  type RoutingFailure,
  type RoutingOutcome,
  type RoutingPhase,
  type RoutingPolicy,
  type RoutingRequestSnapshot,
  type RoutingResult,
  type RoutingStartReason,
} from '@vybestack/llxprt-code-core/runtime/contracts/index.js';
import type { NetworkFetch } from '@vybestack/llxprt-code-core/utils/fetch.js';
import { readAdmittedOAuthBinding } from './auth/admittedOAuthBinding.js';
import {
  AuthenticationRequiredError,
  AuthLockUnavailableError,
  OAuthSlotPoolError,
  OAuthSlotRefreshError,
} from './errors.js';
import {
  LoadBalancerCompressionCallbackError,
  LoadBalancerContextLimitError,
} from './loadBalancing/contextLimitError.js';
import type { GenerateChatOptions } from './IProvider.js';
import {
  findRequestRecordKey,
  isRequestCommitted,
} from './retryRequestContext.js';
import { decodeRetryFailure } from './retryFailureTaxonomy.js';
import {
  getTransportAttemptBudget,
  hasTransportAttemptRemaining,
} from './transportAttemptBudget.js';
import { isQuotaExhaustionError } from './utils/quotaExhaustion.js';

const ROUTING_TRACE_KEY = 'routingTrace';

/** Why a member was passed over before any send. */
export type PassedOverReason = 'health-skip' | 'tpm-skip' | 'context-skip';

interface AttemptRecord {
  readonly memberOrdinal: number;
  readonly bucketOrdinal: number | null;
  phase: RoutingPhase;
  result: RoutingResult;
  sent: boolean;
  committed: boolean;
  failure?: RoutingFailure;
}

interface FailureDescription {
  readonly phase?: RoutingPhase;
  readonly result: RoutingResult;
  readonly failure?: RoutingFailure;
}

export function describeSlotRefreshFailure(
  error: unknown,
): OAuthSlotRefreshError['reason'] | undefined {
  const cause =
    error instanceof CredentialResolutionError ? error.cause : error;
  return cause instanceof OAuthSlotRefreshError ? cause.reason : undefined;
}

function describeCredentialFailure(
  error: unknown,
): FailureDescription | undefined {
  const refreshReason = describeSlotRefreshFailure(error);
  if (refreshReason !== undefined)
    return { phase: 'refresh', result: refreshReason };
  if (error instanceof CredentialResolutionError) {
    const missing =
      error.kind === 'credential-not-found' ||
      error.kind === 'no-credential-configured';
    return {
      phase: 'credential',
      result: missing ? 'no-token' : 'credential-failed',
    };
  }
  if (error instanceof OAuthSlotPoolError) {
    return {
      phase: 'credential',
      result: error.kind === 'pool-empty' ? 'no-token' : 'credential-failed',
    };
  }
  if (error instanceof AuthLockUnavailableError) {
    return { phase: 'credential', result: 'lock-wait-failed' };
  }
  if (error instanceof AuthenticationRequiredError) {
    return { phase: 'credential', result: 'credential-failed' };
  }
  return undefined;
}

function describeFailure(error: unknown, sent: boolean): FailureDescription {
  const decoded = decodeRetryFailure(error);
  if (decoded.kind === 'cancelled') return { result: 'aborted' };
  if (!sent) return describeCredentialFailure(error) ?? { result: 'failed' };
  const failure: RoutingFailure =
    decoded.kind === 'rate_limit' && isQuotaExhaustionError(decoded.cause)
      ? 'quota'
      : decoded.kind;
  // Only a response that carried a status or a provider error code is a
  // rejection by the provider; anything else failed on the way.
  const rejected =
    decoded.status !== undefined || decoded.providerCode !== undefined;
  return { result: rejected ? 'provider-rejected' : 'failed', failure };
}

const PREFLIGHT_RESULTS: ReadonlySet<RoutingResult> = new Set([
  'health-skip',
  'tpm-skip',
  'context-skip',
  'setup-failed',
]);

function outcomeFromAttempt(
  last: AttemptRecord | undefined,
  recordedCount: number,
): RoutingOutcome {
  if (last === undefined) {
    return recordedCount === 0 ? 'failed' : 'no-member-eligible';
  }
  if (last.result === 'provider-rejected') return 'provider-rejected';
  if (last.result === 'aborted') return 'aborted';
  if (
    last.result === 'no-token' ||
    last.result === 'credential-failed' ||
    last.result === 'lock-wait-failed' ||
    last.result === 'refresh-failed'
  ) {
    return 'credential-missing';
  }
  return 'failed';
}

function isCancellation(error: unknown): boolean {
  return decodeRetryFailure(error).kind === 'cancelled';
}

function furthestPhase(record: AttemptRecord): RoutingPhase {
  if (record.committed) return 'committed';
  return record.sent ? 'dispatch' : 'selected';
}

/** One send attempt against a member, or against one of its slots. */
export class RoutingAttemptTrace {
  private ended = false;

  constructor(
    private readonly record: AttemptRecord,
    private readonly readCommitted: () => boolean,
    private readonly settle: () => void,
  ) {}

  /**
   * Closes the attempt. A second call is ignored, so a path that both fails
   * and is cleaned up later reports once.
   */
  end(status: 'success' | 'error' | 'aborted', error?: unknown): void {
    if (this.ended) return;
    this.ended = true;
    const { record } = this;
    record.committed = this.readCommitted();
    const reached = furthestPhase(record);
    if (status === 'success') {
      record.result = 'served';
      record.phase = reached;
      this.settle();
      return;
    }
    const described: FailureDescription =
      status === 'aborted' && error === undefined
        ? { result: 'aborted' }
        : describeFailure(error, record.sent);
    record.result = described.result;
    record.phase = record.committed
      ? 'committed'
      : (described.phase ?? reached);
    if (described.failure !== undefined) record.failure = described.failure;
    this.settle();
  }
}

/** The routing trace of one request, scoped to one member of the profile. */
export class RoutingMemberTrace {
  constructor(
    readonly request: RoutingRequestTrace,
    readonly ordinal: number,
  ) {}

  /**
   * Opens an attempt on this member. `bucketOrdinal` is the position of the slot
   * in the member's admitted list, or null for a member without slots;
   * `slotCount` is the size of that list.
   */
  openAttempt(
    bucketOrdinal: number | null,
    slotCount: number | null,
    options: GenerateChatOptions,
  ): RoutingAttemptTrace {
    return this.request.openAttempt(
      this.ordinal,
      bucketOrdinal,
      slotCount,
      () => isRequestCommitted(options),
    );
  }

  /** The member was passed over before any send. */
  passOver(reason: PassedOverReason): void {
    this.request.record(this.ordinal, null, 'preflight', reason);
  }

  /**
   * The member failed before any attempt could open: its context did not fit,
   * setup or credential admission failed, or the send budget was refused.
   */
  setupFailed(error: unknown, options: GenerateChatOptions): void {
    if (
      error instanceof LoadBalancerContextLimitError ||
      error instanceof LoadBalancerCompressionCallbackError
    ) {
      this.passOver('context-skip');
      return;
    }
    if (!hasTransportAttemptRemaining(options)) {
      this.request.record(this.ordinal, null, 'budget', 'unvisited');
      return;
    }
    const described = describeFailure(error, false);
    this.request.record(
      this.ordinal,
      null,
      described.phase ?? 'preflight',
      described.result === 'failed' ? 'setup-failed' : described.result,
    );
  }
}

/** One logical request as the routing layers saw it. */
export class RoutingRequestTrace {
  private readonly attempts: AttemptRecord[] = [];
  private readonly visits = new Map<number, Set<number | null>>();
  private readonly unvisited = new Map<number, Set<number | null>>();
  private visitCount = 0;
  private lastReached: AttemptRecord | undefined;
  private invalidRequest = false;
  private current: AttemptRecord | undefined;
  private sends = 0;
  private omitted = 0;
  private outcome: RoutingOutcome = 'in-flight';
  private readonly members = new Map<number, RoutingMemberTrace>();
  private readonly slotCounts = new Map<number, number>();

  constructor(
    private readonly revision: string,
    private readonly policy: RoutingPolicy,
    private readonly startReason: RoutingStartReason,
    private readonly memberCount: number,
    private readonly budgetLimit: number | null,
    private readonly budgetExhausted: () => boolean,
  ) {}

  /** The member trace for a member of the profile's configured list. */
  memberOf(members: readonly object[], member: object): RoutingMemberTrace {
    return this.member(members.indexOf(member) + 1);
  }

  member(ordinal: number): RoutingMemberTrace {
    const known = this.members.get(ordinal);
    if (known !== undefined) return known;
    const created = new RoutingMemberTrace(this, ordinal);
    this.members.set(ordinal, created);
    return created;
  }

  /**
   * The options a member sees: the request's trace rides in metadata and every
   * fetch the members make is observed, so `sent` is set at the transport.
   */
  admit(options: GenerateChatOptions): GenerateChatOptions {
    const { invocation } = options;
    const observe =
      (inner: NetworkFetch): NetworkFetch =>
      (input, init, fetchOptions) => {
        this.noteSend();
        return inner(input, init, fetchOptions);
      };
    return {
      ...options,
      ...(invocation === undefined
        ? {}
        : {
            invocation: Object.freeze({
              ...invocation,
              fetch: observe(invocation.fetch),
            }),
          }),
      metadata: { ...options.metadata, [ROUTING_TRACE_KEY]: this },
    };
  }

  openAttempt(
    memberOrdinal: number,
    bucketOrdinal: number | null,
    slotCount: number | null,
    readCommitted: () => boolean,
  ): RoutingAttemptTrace {
    if (slotCount !== null) this.slotCounts.set(memberOrdinal, slotCount);
    const record: AttemptRecord = {
      memberOrdinal,
      bucketOrdinal,
      phase: 'selected',
      result: 'pending',
      sent: false,
      committed: false,
    };
    this.keep(record);
    this.current = record;
    return new RoutingAttemptTrace(record, readCommitted, () => {
      if (this.current === record) this.current = undefined;
      if (record.failure === 'invalid_request') this.invalidRequest = true;
    });
  }

  record(
    memberOrdinal: number,
    bucketOrdinal: number | null,
    phase: RoutingPhase,
    result: RoutingResult,
  ): void {
    this.keep({
      memberOrdinal,
      bucketOrdinal,
      phase,
      result,
      sent: false,
      committed: false,
    });
  }

  /** Count of entries recorded so far, so a layer can tell if a callee recorded any. */
  recordedCount(): number {
    return this.attempts.length + this.omitted;
  }

  visited(memberOrdinal: number, bucketOrdinal: number): boolean {
    return this.visits.get(memberOrdinal)?.has(bucketOrdinal) ?? false;
  }

  /** A replay of the same request continues this trace. */
  resume(): void {
    this.outcome = 'in-flight';
  }

  /** Settles the request: served when no error is given. */
  finish(error?: unknown): void {
    this.current = undefined;
    if (error === undefined) {
      this.outcome = 'served';
    } else if (isCancellation(error)) {
      this.outcome = 'aborted';
    } else {
      this.recordBudgetStop();
      this.outcome =
        this.unvisited.size > 0
          ? 'budget-stop'
          : outcomeFromAttempt(this.lastReached, this.recordedCount());
    }
  }

  /**
   * When the shared send budget is spent, records the slots and members the
   * request never reached. They are unvisited, not failed. A request that ended
   * on a malformed request stopped for that reason, not for the budget.
   */
  private recordBudgetStop(): void {
    if (!this.budgetExhausted()) return;
    if (this.invalidRequest) return;
    for (let member = 1; member <= this.memberCount; member++) {
      const slots = this.slotCounts.get(member) ?? 0;
      for (let slot = 1; slot <= slots; slot++) {
        if (!this.visited(member, slot)) {
          this.record(member, slot, 'budget', 'unvisited');
        }
      }
      const reached = this.visits.has(member) || this.unvisited.has(member);
      if (this.policy === 'failover' && !reached) {
        this.record(member, null, 'budget', 'unvisited');
      }
    }
  }

  /** The consumer left before the request settled. */
  close(): void {
    this.current = undefined;
    if (this.outcome === 'in-flight') this.outcome = 'aborted';
  }

  noteSend(): void {
    const { current } = this;
    if (current === undefined) return;
    this.sends += 1;
    current.sent = true;
    if (current.phase === 'selected' || current.phase === 'credential') {
      current.phase = 'dispatch';
    }
  }

  private keep(record: AttemptRecord): void {
    const { memberOrdinal, bucketOrdinal, result } = record;
    const byMember = result === 'unvisited' ? this.unvisited : this.visits;
    const slots = byMember.get(memberOrdinal) ?? new Set<number | null>();
    if (!slots.has(bucketOrdinal)) {
      slots.add(bucketOrdinal);
      byMember.set(memberOrdinal, slots);
      if (result !== 'unvisited') this.visitCount += 1;
    } else if (result === 'unvisited') {
      return;
    }
    if (result !== 'unvisited' && !PREFLIGHT_RESULTS.has(result)) {
      this.lastReached = record;
    }
    if (this.attempts.length < ROUTING_ATTEMPT_LIMIT) {
      this.attempts.push(record);
    } else {
      this.omitted += 1;
    }
  }

  snapshot(): RoutingRequestSnapshot {
    return {
      revision: this.revision,
      startReason: this.startReason,
      policy: this.policy,
      outcome: this.outcome,
      attempts: this.attempts.map(snapshotAttempt),
      actualSends: this.sends,
      budgetLimit: this.budgetLimit,
      rotationVisits: this.visitCount,
      omittedAttempts: this.omitted,
    };
  }
}

function snapshotAttempt(attempt: AttemptRecord): RoutingAttemptSnapshot {
  return {
    memberOrdinal: attempt.memberOrdinal,
    bucketOrdinal: attempt.bucketOrdinal,
    phase: attempt.phase,
    result: attempt.result,
    sent: attempt.sent,
    committed: attempt.committed,
    ...(attempt.failure === undefined ? {} : { failure: attempt.failure }),
  };
}

/** Recent routed requests of one agent's provider manager, oldest first. */
export class RoutingTraceStore {
  private readonly requests: RoutingRequestTrace[] = [];
  private readonly byRequest = new WeakMap<object, RoutingRequestTrace>();
  private readonly revisions = new WeakMap<object, string>();
  private sequence = 0;

  /**
   * Starts the trace of one logical request, or continues it when the same
   * request is presented again. `revisionOwner` is the loaded routing
   * instance; a reload is a new owner and so a new opaque revision label.
   */
  begin(input: {
    readonly revisionOwner: object;
    readonly policy: RoutingPolicy;
    readonly startReason: RoutingStartReason;
    readonly memberCount: number;
    readonly options: GenerateChatOptions;
  }): RoutingRequestTrace {
    const key = findRequestRecordKey(input.options);
    const known = key === undefined ? undefined : this.byRequest.get(key);
    if (known !== undefined) {
      known.resume();
      return known;
    }
    const budget = getTransportAttemptBudget(input.options);
    const trace = new RoutingRequestTrace(
      this.revisionLabel(input.revisionOwner),
      input.policy,
      input.startReason,
      input.memberCount,
      budget?.limit ?? null,
      () => budget !== undefined && budget.used >= budget.limit,
    );
    if (key !== undefined) this.byRequest.set(key, trace);
    this.requests.push(trace);
    if (this.requests.length > ROUTING_REQUEST_HISTORY_LIMIT) {
      this.requests.shift();
    }
    return trace;
  }

  snapshot(): readonly RoutingRequestSnapshot[] {
    return this.requests.map((trace) => trace.snapshot());
  }

  private revisionLabel(owner: object): string {
    const known = this.revisions.get(owner);
    if (known !== undefined) return known;
    this.sequence += 1;
    const label = `rev-${this.sequence}`;
    this.revisions.set(owner, label);
    return label;
  }
}

const stores = new WeakMap<object, RoutingTraceStore>();

/** The store one provider manager (one agent) owns. */
export function routingTraceStoreFor(manager: object): RoutingTraceStore {
  const known = stores.get(manager);
  if (known !== undefined) return known;
  const created = new RoutingTraceStore();
  stores.set(manager, created);
  return created;
}

/** The trace a request carries, whether stamped for the request or a member. */
export function readRoutingTrace(
  metadata: Record<string, unknown> | undefined,
): RoutingRequestTrace | undefined {
  const value = metadata?.[ROUTING_TRACE_KEY];
  if (value instanceof RoutingRequestTrace) return value;
  return value instanceof RoutingMemberTrace ? value.request : undefined;
}

export function routingSendObserver(
  metadata: Record<string, unknown> | undefined,
): (() => void) | undefined {
  const trace = readRoutingTrace(metadata);
  return trace === undefined ? undefined : () => trace.noteSend();
}

/** The trace of an admitted request; a router that did not stamp one is a bug. */
export function requireRoutingTrace(
  metadata: Record<string, unknown> | undefined,
): RoutingRequestTrace {
  const trace = readRoutingTrace(metadata);
  if (trace === undefined) {
    throw new TypeError('Routed request was not admitted to a routing trace');
  }
  return trace;
}

/**
 * Opens the attempt a retry owner makes against one admitted slot of a routed
 * member. Without a slot session the member's single credential is the attempt.
 */
export function openSlotAttempt(
  options: GenerateChatOptions,
  session:
    | { currentSlotOrdinal(): number; readonly slotCount: number }
    | undefined,
): RoutingAttemptTrace | undefined {
  return readRoutingMemberTrace(options.metadata)?.openAttempt(
    session?.currentSlotOrdinal() ?? null,
    session?.slotCount ?? null,
    options,
  );
}

/**
 * Opens the attempt of a member whose credential is not recovered slot by slot:
 * its one send is the attempt. A member with an admitted OAuth binding reports
 * through its retry owner instead, one attempt per slot.
 */
export function openUnboundMemberAttempt(
  options: GenerateChatOptions,
): RoutingAttemptTrace | undefined {
  if (readAdmittedOAuthBinding(options.metadata) !== undefined) {
    return undefined;
  }
  return readRoutingMemberTrace(options.metadata)?.openAttempt(
    null,
    null,
    options,
  );
}

/**
 * Narrows the trace the options carry to one member of the profile, so that
 * member's retry owner reports against its own position. Options without a
 * trace are returned as they are.
 */
export function withRoutingMember(
  built: GenerateChatOptions,
  source: GenerateChatOptions,
  members: readonly object[],
  member: object,
): GenerateChatOptions {
  const trace = readRoutingTrace(source.metadata);
  if (trace === undefined) return built;
  return stampRoutingMember(built, trace.memberOf(members, member));
}

export function stampRoutingMember(
  options: GenerateChatOptions,
  member: RoutingMemberTrace,
): GenerateChatOptions {
  return {
    ...options,
    metadata: { ...options.metadata, [ROUTING_TRACE_KEY]: member },
  };
}

/** The member-scoped trace the retry owner of a routed member reports to. */
export function readRoutingMemberTrace(
  metadata: Record<string, unknown> | undefined,
): RoutingMemberTrace | undefined {
  const value = metadata?.[ROUTING_TRACE_KEY];
  return value instanceof RoutingMemberTrace ? value : undefined;
}

/**
 * Runs a routed request body and settles its trace: served when the body
 * completes, the failure when it throws, aborted when the consumer leaves.
 */
export async function* observeRoutingRequest<T>(
  trace: RoutingRequestTrace,
  body: AsyncGenerator<T>,
): AsyncGenerator<T> {
  try {
    yield* body;
    trace.finish();
  } catch (error) {
    trace.finish(error);
    throw error;
  } finally {
    trace.close();
  }
}
