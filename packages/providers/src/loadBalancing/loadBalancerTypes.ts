/**
 * @license
 * Copyright 2025 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { RuntimeCompressionGuardInfo } from '@vybestack/llxprt-code-core/runtime/contracts/RuntimeProvider.js';
import type { IContent } from '@vybestack/llxprt-code-core/services/history/IContent.js';

export type CompressionCallback = (
  contents: IContent[],
  guard?: RuntimeCompressionGuardInfo,
) => Promise<IContent[]>;

export interface LoadBalancerSubProfile {
  name: string;
  providerName: string;
  modelId?: string;
  baseURL?: string;
  authToken?: string;
}

export interface LoadBalancingProviderConfig {
  profileName: string;
  strategy: 'round-robin' | 'failover';
  subProfiles: Array<ResolvedSubProfile | LoadBalancerSubProfile>;
  contextLimit?: number;
  lbProfileEphemeralSettings?: Record<string, unknown>;
  lbProfileModelParams?: Record<string, unknown>;
}

export interface BackendMetrics {
  requests: number;
  successes: number;
  failures: number;
  timeouts: number;
  tokens: number;
  totalLatencyMs: number;
  avgLatencyMs: number;
}

export interface CircuitBreakerState {
  state: 'closed' | 'open' | 'half-open';
  failures: Array<{ timestamp: number; error: Error }>;
  openedAt?: number;
  lastAttempt?: number;
}

export interface LoadBalancerStats {
  profileName: string;
  totalRequests: number;
  lastSelected: string | null;
  profileCounts: Record<string, number>;
}

export interface ExtendedLoadBalancerStats extends LoadBalancerStats {
  members: string[];
  lastSelectedModel: string | null;
  backendMetrics: Record<string, BackendMetrics>;
  circuitBreakerStates: Record<string, CircuitBreakerState>;
  currentTPM: Record<string, number>;
}

/**
 * Records a load-balancer member's declared auth intent at registration time,
 * without secret material. Request-time identity scoping uses the delegate's
 * metadata.profileId, not this field.
 */
export type ProfileAuthIntent =
  | { type: 'apikey'; buckets?: readonly string[]; bucketSelector?: never }
  | { type: 'oauth'; buckets?: readonly string[]; bucketSelector?: never }
  /** Every credential the member's own provider has stored; excludes a list. */
  | { type: 'oauth'; buckets?: never; bucketSelector: 'all' };

export interface ResolvedSubProfile {
  name: string;
  providerName: string;
  model: string;
  baseURL?: string;
  authToken?: string;
  authKeyName?: string;
  authKeyfile?: string;
  contextWindow?: number;
  auth?: ProfileAuthIntent;
  ephemeralSettings: Record<string, unknown>;
  modelParams: Record<string, unknown>;
}

export interface FailoverSettings {
  retryCount: number;
  retryDelayMs: number;
  failoverOnNetworkErrors: boolean;
  failoverStatusCodes?: number[];
  tpmThreshold?: number;
  timeoutMs?: number;
  circuitBreakerEnabled: boolean;
  circuitBreakerFailureThreshold: number;
  circuitBreakerFailureWindowMs: number;
  circuitBreakerRecoveryTimeoutMs: number;
}

export function validateLoadBalancingStrategy(strategy: unknown): void {
  if (
    typeof strategy !== 'string' ||
    (strategy !== 'round-robin' && strategy !== 'failover')
  ) {
    const received = typeof strategy === 'string' ? strategy : '<non-string>';
    const sanitized = received.slice(0, 50).replace(/[\r\n\t]/g, ' ');
    throw new Error(
      `Invalid strategy "${sanitized}". Supported: "round-robin", "failover".`,
    );
  }
}

export function isResolvedSubProfile(
  profile: unknown,
): profile is ResolvedSubProfile {
  return hasResolvedSettings(profile);
}

function hasResolvedSettings(profile: unknown): profile is ResolvedSubProfile {
  if (
    profile === null ||
    profile === undefined ||
    typeof profile !== 'object' ||
    Array.isArray(profile)
  ) {
    return false;
  }
  const candidate = profile as Record<string, unknown>;
  if (
    typeof candidate.name !== 'string' ||
    candidate.name.trim().length === 0
  ) {
    return false;
  }
  if (
    typeof candidate.model !== 'string' ||
    candidate.model.trim().length === 0
  ) {
    return false;
  }
  if (
    typeof candidate.providerName !== 'string' ||
    candidate.providerName.trim().length === 0
  ) {
    return false;
  }
  return (
    isRecord(candidate.ephemeralSettings) && isRecord(candidate.modelParams)
  );
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
