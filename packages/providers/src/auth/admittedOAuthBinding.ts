/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { FailoverContext } from '@vybestack/llxprt-code-core/config/config.js';
import type { IContent } from '@vybestack/llxprt-code-core/services/history/IContent.js';

/**
 * What a member declared it may use: an ordered list of slot names, or every
 * slot its own provider has stored. The OAuth owner turns `all` into a concrete
 * slot snapshot when the request is admitted to it.
 */
export type BucketSelector =
  | { readonly kind: 'ordered'; readonly slots: readonly string[] }
  | { readonly kind: 'all' };

/**
 * The explicit OAuth selection a router admitted for one member of one
 * request: which slots the member may use, and the limits that bound recovery
 * inside the member.
 *
 * Bindings are issued only by trusted routing code. A binding found in request
 * metadata is honored only when this module issued it, so user-supplied
 * metadata can neither forge a selector nor widen one.
 */
export interface AdmittedOAuthBinding {
  /** Provider that owns the member's credentials, for example `claudecode`. */
  readonly providerName: string;
  /** Member identity; the OAuth owner scopes slot state by provider and member. */
  readonly memberName: string;
  readonly revision?: object;
  /** Selection frozen at admission. Never re-read from a saved profile. */
  readonly selector: BucketSelector;
  /** Sends allowed on one slot for a transient failure before rotating. */
  readonly sameSlotAttempts: number;
  /** Delay before a same-slot transient retry when the provider gives no Retry-After. */
  readonly retryDelayMs: number;
  /** Throws when the admitted member's credential-affecting revision is stale. */
  readonly assertCurrent: () => void;
}

export const ADMITTED_OAUTH_BINDING_KEY = 'admittedOAuthBinding';

const issued = new WeakMap<object, AdmittedOAuthBinding>();

export function issueAdmittedOAuthBinding(
  binding: AdmittedOAuthBinding,
): AdmittedOAuthBinding {
  const selector: BucketSelector =
    binding.selector.kind === 'all'
      ? Object.freeze({ kind: 'all' })
      : Object.freeze({
          kind: 'ordered',
          slots: Object.freeze([...binding.selector.slots]),
        });
  const frozen = Object.freeze({ ...binding, selector });
  issued.set(frozen, frozen);
  return frozen;
}

export function readAdmittedOAuthBinding(
  metadata: Record<string, unknown> | undefined,
): AdmittedOAuthBinding | undefined {
  const candidate = metadata?.[ADMITTED_OAUTH_BINDING_KEY];
  if (typeof candidate !== 'object' || candidate === null) return undefined;
  return issued.get(candidate);
}

/**
 * A binding with at least two slots, or one whose slots are only known once the
 * owner enumerates them, makes the provider own recovery and send accounting.
 */
export function bindingOwnsRecovery(
  binding: AdmittedOAuthBinding | undefined,
): boolean {
  if (binding === undefined) return false;
  return binding.selector.kind === 'all' || binding.selector.slots.length >= 2;
}

export interface BucketRequestAdmission {
  /** Shared per-request record. Replays and nested layers present the same key. */
  readonly requestKey: object;
  readonly binding?: AdmittedOAuthBinding;
}

/** Slot recovery for one logical request against one member or standalone scope. */
export interface BucketRequestSession {
  /** Number of slots this request may visit. A single slot cannot rotate. */
  readonly slotCount: number;
  /** 1-based position of the slot the next send is bound to in the admitted list. */
  currentSlotOrdinal(): number;
  currentSlot(): string;
  unvisitedAlternativeCount(): number;
  /** Runs one dispatch with its credential reads bound to the current slot. */
  bind(
    createStream: () => AsyncIterableIterator<IContent>,
  ): AsyncIterableIterator<IContent>;
  /**
   * Runs a credential read, such as a prompt re-projection, against the slot
   * the next send is bound to rather than the owner's implicit choice.
   */
  readInCurrentSlot<T>(read: () => Promise<T>): Promise<T>;
  /** Records the slot that completed service. Older requests cannot replace newer ones. */
  recordSuccess(): void;
  /**
   * Moves past a slot whose credential could not be read, without a send.
   * Resolves false when no unvisited slot remains.
   */
  skipUnreadableSlot(context: FailoverContext): Promise<boolean>;
}

export interface BucketRequestRecovery {
  /**
   * Admits one logical request to slot recovery. The retry owner calls this once
   * per layer before the first send; layers sharing a request record share the
   * returned session. Resolves undefined when the scope has no slots to manage.
   */
  beginBucketRequest?: (
    admission: BucketRequestAdmission,
  ) => Promise<BucketRequestSession | undefined>;
}
