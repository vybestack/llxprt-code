/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { FailoverContext } from '@vybestack/llxprt-code-core/config/config.js';
import type { OAuthToken } from './types.js';
import type { BucketFailoverHandlerImpl } from './BucketFailoverHandlerImpl.js';
import type { BucketRequestSession } from './admittedOAuthBinding.js';
import type { BoundOAuthAttempt } from './oauthAttemptBinding.js';
import {
  cooldownScopeForClaim,
  type SlotCooldownStore,
} from './oauthSlotCooldowns.js';

export interface OAuthRequestSessionDeps {
  readonly owner: object;
  readonly providerName: string;
  readonly readToken: (slot: string) => Promise<OAuthToken | null>;
  readonly matchesScope: (
    metadata: Parameters<BoundOAuthAttempt['readToken']>[0],
  ) => boolean;
  readonly slots: readonly string[];
  readonly startSlot: string;
  /** Present only when more than one slot can rotate. */
  readonly handler: BucketFailoverHandlerImpl | undefined;
  /** Orders this request's completion write against newer writes. */
  readonly order: number;
  readonly recordStartingSlot: (slot: string, order: number) => boolean;
  /** Shared memory of slots that are out of quota until a known time. */
  readonly cooldowns: SlotCooldownStore;
  /** The model this request targets, which scopes per-model cooldowns. */
  readonly model: string | undefined;
  readonly now: () => number;
  readonly assertCredentialsReadable: () => Promise<void>;
}

/**
 * Slot recovery state for one logical request on one scope. Everything the
 * request visits, retries or rotates past lives here, so a later request or a
 * concurrent one on the same scope starts from the preference alone.
 */
export class OAuthRequestSession implements BucketRequestSession {
  private dispatchedSlot: string;
  private readonly admittedAtMs: number;

  constructor(private readonly deps: OAuthRequestSessionDeps) {
    this.dispatchedSlot = deps.startSlot;
    this.admittedAtMs = deps.now();
  }

  get slotCount(): number {
    return this.deps.slots.length;
  }

  /** Request-local rotation, used by the retry operations of this request. */
  get handler(): BucketFailoverHandlerImpl | undefined {
    return this.deps.handler;
  }

  /** The slot the next send is bound to. */
  currentSlot(): string {
    return this.deps.handler?.getCurrentBucket() ?? this.deps.startSlot;
  }

  currentSlotOrdinal(): number {
    return this.deps.slots.indexOf(this.currentSlot()) + 1;
  }

  unvisitedAlternativeCount(): number {
    return this.deps.handler?.unvisitedAlternativeCount() ?? 0;
  }

  bindAttempt(): BoundOAuthAttempt {
    const slot = this.currentSlot();
    this.dispatchedSlot = slot;
    return {
      owner: this.deps.owner,
      providerName: this.deps.providerName,
      readToken: async (metadata) =>
        this.deps.matchesScope(metadata)
          ? this.deps.readToken(slot)
          : undefined,
    };
  }

  readCurrentToken(): Promise<OAuthToken | null> {
    return this.deps.readToken(this.currentSlot());
  }

  async recordSuccess(): Promise<void> {
    this.deps.recordStartingSlot(this.dispatchedSlot, this.deps.order);
    await this.deps.cooldowns.clearServed({
      provider: this.deps.providerName,
      slot: this.dispatchedSlot,
      model: this.deps.model,
      admittedAtMs: this.admittedAtMs,
    });
  }

  async recordQuotaExhaustion(window: {
    readonly claim?: string;
    readonly resetAtMs: number;
  }): Promise<void> {
    await this.deps.cooldowns.record({
      provider: this.deps.providerName,
      slot: this.dispatchedSlot,
      scope: cooldownScopeForClaim(window.claim),
      resetAtMs: window.resetAtMs,
      recordedAtMs: this.deps.now(),
    });
  }

  async skipUnreadableSlot(context: FailoverContext): Promise<boolean> {
    return (await this.deps.handler?.tryFailover(context)) ?? false;
  }

  confirmCredentialsReadable(): Promise<void> {
    return this.deps.assertCredentialsReadable();
  }
}
