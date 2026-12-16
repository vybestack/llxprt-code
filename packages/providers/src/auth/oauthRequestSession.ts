/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { FailoverContext } from '@vybestack/llxprt-code-core/config/config.js';
import type { IContent } from '@vybestack/llxprt-code-core/services/history/IContent.js';
import type { OAuthTokenRequestMetadata } from '@vybestack/llxprt-code-auth';
import type { BucketFailoverHandlerImpl } from './BucketFailoverHandlerImpl.js';
import type { BucketRequestSession } from './admittedOAuthBinding.js';
import {
  bindStreamToOAuthAttempt,
  runInOAuthAttempt,
  type BoundOAuthAttempt,
} from './oauthAttemptBinding.js';

export interface OAuthRequestSessionDeps {
  readonly owner: object;
  readonly providerName: string;
  readonly scopeKey: string;
  readonly metadata: OAuthTokenRequestMetadata | undefined;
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

  private attempt(): BoundOAuthAttempt {
    return {
      owner: this.deps.owner,
      providerName: this.deps.providerName,
      scopeKey: this.deps.scopeKey,
      slot: this.currentSlot(),
    };
  }

  bind(
    createStream: () => AsyncIterableIterator<IContent>,
  ): AsyncIterableIterator<IContent> {
    const attempt = this.attempt();
    this.dispatchedSlot = attempt.slot;
    return bindStreamToOAuthAttempt(attempt, createStream);
  }

  /** Runs a credential read for the slot the request is currently working on. */
  readInCurrentSlot<T>(read: () => Promise<T>): Promise<T> {
    return runInOAuthAttempt(this.attempt(), read);
  }

  recordSuccess(): void {
    this.deps.recordStartingSlot(this.dispatchedSlot, this.deps.order);
  }

  async skipUnreadableSlot(context: FailoverContext): Promise<boolean> {
    return (await this.deps.handler?.tryFailover(context)) ?? false;
  }
}
