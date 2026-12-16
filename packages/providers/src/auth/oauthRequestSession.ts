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
}

/**
 * Slot recovery state for one logical request on one scope. Everything the
 * request visits, retries or rotates past lives here, so a later request or a
 * concurrent one on the same scope starts from the preference alone.
 */
export class OAuthRequestSession implements BucketRequestSession {
  private dispatchedSlot: string;

  constructor(private readonly deps: OAuthRequestSessionDeps) {
    this.dispatchedSlot = deps.startSlot;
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

  recordSuccess(): void {
    this.deps.recordStartingSlot(this.dispatchedSlot, this.deps.order);
  }

  async skipUnreadableSlot(context: FailoverContext): Promise<boolean> {
    return (await this.deps.handler?.tryFailover(context)) ?? false;
  }
}
