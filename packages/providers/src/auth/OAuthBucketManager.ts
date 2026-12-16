/**
 * @license
 * Copyright 2025 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { BucketFailoverHandlerImpl } from './BucketFailoverHandlerImpl.js';
import type { BucketFailoverOAuthManagerLike } from './types.js';
import type { TokenStore, OAuthTokenRequestMetadata } from './types.js';

/**
 * Bucket status information
 */
export interface BucketStatus {
  bucket: string;
  authenticated: boolean;
  expiry?: number;
  expiresIn?: number;
}

export interface OAuthSelectionScope {
  readonly metadata: OAuthTokenRequestMetadata;
  readonly slots: readonly string[];
  readonly enumerated: boolean;
}

/**
 * Manages OAuth bucket state and resolution
 * Provides session bucket overrides, bucket resolution, and failover support
 */
export class OAuthBucketManager {
  private readonly tokenStore: TokenStore;
  private readonly sessionBuckets: Map<string, string>;
  private failoverHandlers = new Map<string, BucketFailoverHandlerImpl>();
  /**
   * Slot list the router admitted for a member scope. It outranks the saved
   * profile for membership, so an edit to the saved document that was never
   * applied cannot change what a running member may use.
   */
  private readonly admittedSelectors = new Map<string, readonly string[]>();
  /** Scopes whose admitted slot list is a snapshot of the provider's stored slots. */
  private readonly enumeratedScopes = new Set<string>();
  private readonly routeMemberScopes = new Set<string>();
  /** Slot lists the most recent request on each scope used; informational only. */
  private readonly observedSlots = new Map<string, readonly string[]>();
  /** Newest manual or completed-service write per scope, for write ordering. */
  private readonly startingSlotFence = new Map<string, number>();
  private writeOrder = 0;

  ensureFailoverHandler(
    provider: string,
    buckets: string[],
    facade: BucketFailoverOAuthManagerLike,
    metadata?: OAuthTokenRequestMetadata,
  ): BucketFailoverHandlerImpl | undefined {
    const scope = this.getSessionBucketScopeKey(provider, metadata);
    if (buckets.length <= 1) {
      if (this.failoverHandlers.delete(scope))
        this.clearSessionBucket(provider, metadata);
      return undefined;
    }
    const current = this.failoverHandlers.get(scope);
    const existing = current?.getBuckets() ?? [];
    if (
      current &&
      existing.length === buckets.length &&
      existing.every((bucket, index) => bucket === buckets[index])
    )
      return current;
    const handler = new BucketFailoverHandlerImpl(
      buckets,
      provider,
      facade,
      metadata,
    );
    this.failoverHandlers.set(scope, handler);
    return handler;
  }

  readFailoverHandler(
    provider: string,
    metadata?: OAuthTokenRequestMetadata,
  ): BucketFailoverHandlerImpl | undefined {
    return this.failoverHandlers.get(
      this.getSessionBucketScopeKey(provider, metadata),
    );
  }

  clearFailoverHandlers(): void {
    this.failoverHandlers.clear();
  }

  admitSelector(
    provider: string,
    slots: readonly string[],
    metadata?: OAuthTokenRequestMetadata,
    kind: 'ordered' | 'all' = 'ordered',
    routeMember = false,
  ): void {
    const scope = this.getSessionBucketScopeKey(provider, metadata);
    this.admittedSelectors.set(scope, [...slots]);
    if (routeMember) this.routeMemberScopes.add(scope);
    else this.routeMemberScopes.delete(scope);
    if (kind === 'all') this.enumeratedScopes.add(scope);
    else this.enumeratedScopes.delete(scope);
  }

  /**
   * Drops one scope's admitted slot list, so the saved profile decides again.
   * Only that scope is touched; handlers and preferences of others stay.
   */
  clearAdmittedSelector(
    provider: string,
    metadata?: OAuthTokenRequestMetadata,
  ): void {
    const scope = this.getSessionBucketScopeKey(provider, metadata);
    this.admittedSelectors.delete(scope);
    this.enumeratedScopes.delete(scope);
  }

  observeSlots(
    provider: string,
    slots: readonly string[],
    metadata?: OAuthTokenRequestMetadata,
  ): void {
    this.observedSlots.set(this.getSessionBucketScopeKey(provider, metadata), [
      ...slots,
    ]);
  }

  readAdmittedSelector(
    provider: string,
    metadata?: OAuthTokenRequestMetadata,
  ): string[] | undefined {
    const admitted = this.admittedSelectors.get(
      this.getSessionBucketScopeKey(provider, metadata),
    );
    return admitted === undefined ? undefined : [...admitted];
  }

  /**
   * Scopes of one provider that currently have admitted or applied slot lists.
   * `enumerated` marks a scope that selected every stored slot of the provider:
   * its list is a snapshot that a later login can outgrow.
   */
  listStandaloneScopes(provider: string): OAuthSelectionScope[] {
    const scopes = new Map<string, string[]>();
    for (const [scope, slots] of this.observedSlots) {
      scopes.set(scope, [...slots]);
    }
    for (const [scope, slots] of this.admittedSelectors) {
      scopes.set(scope, [...slots]);
    }
    for (const [scope, handler] of this.failoverHandlers) {
      if (!scopes.has(scope)) scopes.set(scope, handler.getBuckets());
    }
    const prefix = `${provider}::`;
    const result: OAuthSelectionScope[] = [];
    for (const [scope, slots] of scopes) {
      if (scope.startsWith(prefix) && !this.routeMemberScopes.has(scope)) {
        result.push({
          metadata: { profileId: scope.slice(prefix.length) },
          slots,
          enumerated: this.enumeratedScopes.has(scope),
        });
      }
    }
    return result;
  }

  /** A monotonically increasing number that orders requests and starting-slot writes. */
  nextWriteOrder(): number {
    this.writeOrder += 1;
    return this.writeOrder;
  }

  /**
   * Records the slot a request should start from next time. The write is
   * dropped when a newer manual selection or completed request already
   * wrote this scope, so a slow older completion cannot move the preference
   * backwards.
   */
  recordStartingSlot(
    provider: string,
    slot: string,
    order: number,
    metadata?: OAuthTokenRequestMetadata,
  ): boolean {
    const scope = this.getSessionBucketScopeKey(provider, metadata);
    if (order < (this.startingSlotFence.get(scope) ?? 0)) return false;
    this.startingSlotFence.set(scope, order);
    this.sessionBuckets.set(scope, slot);
    return true;
  }

  checkpointFailoverHandlers(): () => void {
    const handlers = new Map(this.failoverHandlers);
    const sessionBuckets = new Map(this.sessionBuckets);
    return () => {
      this.failoverHandlers = new Map(handlers);
      this.sessionBuckets.clear();
      for (const [scope, bucket] of sessionBuckets)
        this.sessionBuckets.set(scope, bucket);
    };
  }

  constructor(tokenStore: TokenStore) {
    this.tokenStore = tokenStore;
    this.sessionBuckets = new Map();
  }

  /**
   * Set session bucket override for a provider
   * Session state is in-memory only and not persisted
   */
  getSessionBucketScopeKey(
    provider: string,
    metadata?: OAuthTokenRequestMetadata,
  ): string {
    const profileId =
      typeof metadata?.profileId === 'string' &&
      metadata.profileId.trim() !== ''
        ? metadata.profileId.trim()
        : undefined;

    return profileId ? `${provider}::${profileId}` : provider;
  }

  /**
   * Set session bucket override for a provider
   * Session state is in-memory only and not persisted
   */
  setSessionBucket(
    provider: string,
    bucket: string,
    metadata?: OAuthTokenRequestMetadata,
  ): void {
    this.sessionBuckets.set(
      this.getSessionBucketScopeKey(provider, metadata),
      bucket,
    );
  }

  /**
   * Get session bucket override for a provider
   * Returns undefined if no session override set
   */
  getSessionBucket(
    provider: string,
    metadata?: OAuthTokenRequestMetadata,
  ): string | undefined {
    return this.sessionBuckets.get(
      this.getSessionBucketScopeKey(provider, metadata),
    );
  }

  /**
   * Clear session bucket override for a provider
   */
  clearSessionBucket(
    provider: string,
    metadata?: OAuthTokenRequestMetadata,
  ): void {
    this.sessionBuckets.delete(
      this.getSessionBucketScopeKey(provider, metadata),
    );
  }

  /**
   * Clear all session bucket overrides for a provider
   */
  clearAllSessionBuckets(provider: string): void {
    for (const key of Array.from(this.sessionBuckets.keys())) {
      if (key === provider || key.startsWith(`${provider}::`)) {
        this.sessionBuckets.delete(key);
      }
    }
  }

  /**
   * Get bucket status including authentication and expiry information
   */
  async getBucketStatus(
    provider: string,
    bucket: string,
  ): Promise<BucketStatus> {
    const token = await this.tokenStore.getToken(provider, bucket);

    if (!token) {
      return {
        bucket,
        authenticated: false,
      };
    }

    const nowSeconds = Math.floor(Date.now() / 1000);
    const expiresIn = token.expiry - nowSeconds;

    return {
      bucket,
      authenticated: true,
      expiry: token.expiry,
      expiresIn,
    };
  }

  /**
   * Get status for all buckets of a provider
   */
  async getAllBucketStatus(provider: string): Promise<BucketStatus[]> {
    const buckets = await this.tokenStore.listBuckets(provider);
    const statuses: BucketStatus[] = [];

    for (const bucket of buckets) {
      const status = await this.getBucketStatus(provider, bucket);
      statuses.push(status);
    }

    return statuses;
  }

  /**
   * Validate that a bucket exists for a provider
   * Throws error if bucket not found
   */
  async validateBucketExists(provider: string, bucket: string): Promise<void> {
    const token = await this.tokenStore.getToken(provider, bucket);

    if (!token) {
      throw new Error(
        `OAuth bucket '${bucket}' for provider '${provider}' not found. ` +
          `Use /auth ${provider} login ${bucket} to authenticate.`,
      );
    }
  }

  /**
   * Get next bucket in failover chain
   * Returns undefined if no more buckets available
   */
  getNextBucket(
    provider: string,
    currentBucket: string,
    profileBuckets: string[],
  ): string | undefined {
    const currentIndex = profileBuckets.indexOf(currentBucket);

    if (currentIndex === -1) {
      return undefined;
    }

    const nextIndex = currentIndex + 1;
    if (nextIndex >= profileBuckets.length) {
      return undefined;
    }

    return profileBuckets[nextIndex];
  }
}
