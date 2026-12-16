/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Core-owned contract for the redacted routing trace of recent logical model
 * requests (issue #4149).
 *
 * The snapshot is a whitelist of closed vocabularies and counters. It never
 * carries provider error text, credentials, account or bucket names, headers,
 * paths, owner ids or prompts: a producer that has such data must reduce it to
 * one of the values below or drop it. Ordinals are 1-based positions in the
 * admitted member and slot lists, never the names behind them.
 */

/** Recent requests kept per agent and shown by `/diagnostics`. */
export const ROUTING_REQUEST_HISTORY_LIMIT = 5;

/** Entries one request records before further ones are only counted. */
export const ROUTING_ATTEMPT_LIMIT = 64;

export const ROUTING_POLICIES = [
  'failover',
  'round-robin',
  'standalone',
] as const;
export type RoutingPolicy = (typeof ROUTING_POLICIES)[number];

export const ROUTING_START_REASONS = [
  /** Ordered failover always starts at the first member. */
  'fresh-request',
  /** Round-robin started at the member its cursor selected. */
  'round-robin-cursor',
] as const;
export type RoutingStartReason = (typeof ROUTING_START_REASONS)[number];

export const ROUTING_OUTCOMES = [
  'in-flight',
  'served',
  'credential-missing',
  'provider-rejected',
  'no-member-eligible',
  'budget-stop',
  'aborted',
  'failed',
] as const;
export type RoutingOutcome = (typeof ROUTING_OUTCOMES)[number];

/** The furthest stage an attempt reached. */
export const ROUTING_PHASES = [
  /** The member was passed over before it was selected for a send. */
  'preflight',
  /** The member or slot was chosen and nothing further happened. */
  'selected',
  /** The credential for the chosen slot was being read. */
  'credential',
  'refresh',
  /** A request reached the transport. */
  'dispatch',
  /** Output reached the caller, so the request can no longer be replayed. */
  'committed',
  /** The shared send budget stopped the request before this slot or member. */
  'budget',
] as const;
export type RoutingPhase = (typeof ROUTING_PHASES)[number];

export const ROUTING_RESULTS = [
  'pending',
  'served',
  'health-skip',
  'tpm-skip',
  'context-skip',
  'setup-failed',
  'no-token',
  'lock-wait-failed',
  'refresh-failed',
  'credential-failed',
  'provider-rejected',
  'failed',
  'aborted',
  'unvisited',
] as const;
export type RoutingResult = (typeof ROUTING_RESULTS)[number];

/**
 * Normalized failure category of a sent request. `quota` is reported only when
 * the provider's own error says the quota is exhausted; a plain throttle stays
 * `rate_limit`.
 */
export const ROUTING_FAILURES = [
  'quota',
  'rate_limit',
  'overload',
  'server',
  'auth',
  'payment',
  'network',
  'timeout',
  'malformed',
  'truncated',
  'invalid_request',
  'unknown',
] as const;
export type RoutingFailure = (typeof ROUTING_FAILURES)[number];

export interface RoutingAttemptSnapshot {
  /** 1-based position of the member in the profile's configured order. */
  readonly memberOrdinal: number;
  /** 1-based position in the member's admitted slot list, or null when none applies. */
  readonly bucketOrdinal: number | null;
  readonly phase: RoutingPhase;
  readonly result: RoutingResult;
  /** A request reached the transport during this attempt. */
  readonly sent: boolean;
  /** Output had reached the caller when the attempt ended. */
  readonly committed: boolean;
  readonly failure?: RoutingFailure;
}

export interface RoutingRequestSnapshot {
  /** Opaque label of the loaded routing revision that served the request. */
  readonly revision: string;
  readonly startReason: RoutingStartReason;
  readonly policy: RoutingPolicy;
  readonly outcome: RoutingOutcome;
  /** Entries in the order they happened. */
  readonly attempts: readonly RoutingAttemptSnapshot[];
  /** Requests that reached the transport, counted at the transport. */
  readonly actualSends: number;
  /** Shared send budget of the request, or null when none was attached. */
  readonly budgetLimit: number | null;
  /** Distinct member and slot targets the request visited. */
  readonly rotationVisits: number;
  /** Entries beyond {@link ROUTING_ATTEMPT_LIMIT} that were counted, not kept. */
  readonly omittedAttempts: number;
}
