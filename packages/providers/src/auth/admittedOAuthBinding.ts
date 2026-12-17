/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { FailoverContext } from '@vybestack/llxprt-code-core/config/config.js';
import type { BoundOAuthAttempt } from './oauthAttemptBinding.js';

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

class IssuedOAuthBinding {
  readonly #binding: AdmittedOAuthBinding;

  constructor(binding: AdmittedOAuthBinding) {
    const selector: BucketSelector =
      binding.selector.kind === 'all'
        ? Object.freeze({ kind: 'all' })
        : Object.freeze({
            kind: 'ordered',
            slots: Object.freeze([...binding.selector.slots]),
          });
    this.#binding = Object.freeze({ ...binding, selector });
  }

  static read(candidate: unknown): AdmittedOAuthBinding | undefined {
    return typeof candidate === 'object' &&
      candidate !== null &&
      #binding in candidate
      ? candidate.#binding
      : undefined;
  }
}

export function issueAdmittedOAuthBinding(
  binding: AdmittedOAuthBinding,
): object {
  return Object.freeze(new IssuedOAuthBinding(binding));
}

export function readAdmittedOAuthBinding(
  metadata: Record<string, unknown> | undefined,
): AdmittedOAuthBinding | undefined {
  return IssuedOAuthBinding.read(metadata?.[ADMITTED_OAUTH_BINDING_KEY]);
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
  /** The model the request targets; a per-model quota window only binds that family. */
  readonly model?: string;
}

/** Slot recovery for one logical request against one member or standalone scope. */
export interface BucketRequestSession {
  /** Number of slots this request may visit. A single slot cannot rotate. */
  readonly slotCount: number;
  /** 1-based position of the slot the next send is bound to in the admitted list. */
  currentSlotOrdinal(): number;
  currentSlot(): string;
  unvisitedAlternativeCount(): number;
  bindAttempt(): BoundOAuthAttempt;
  /**
   * Records the slot that completed service. Older requests cannot replace
   * newer ones. A slot that serves is no longer treated as out of quota.
   */
  recordSuccess(): Promise<void>;
  /**
   * Remembers that the slot of the last dispatch is out of quota until the
   * named window resets, for this and every later request on the machine.
   */
  recordQuotaExhaustion(window: {
    readonly claim?: string;
    readonly resetAtMs: number;
  }): Promise<void>;
  /**
   * Moves past a slot whose credential could not be read, without a send.
   * The next slot may be one this request already sent on that failed only
   * transiently. Resolves false when no slot is left to try.
   */
  skipUnreadableSlot(context: FailoverContext): Promise<boolean>;
  /**
   * Rejects when stored credentials exist where this process cannot read
   * them, e.g. a macOS keychain locked to an SSH session.
   */
  confirmCredentialsReadable(): Promise<void>;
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
