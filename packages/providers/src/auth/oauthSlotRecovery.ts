/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { OAuthTokenRequestMetadata } from '@vybestack/llxprt-code-auth';
import type { ProviderRetryOperations } from '@vybestack/llxprt-code-core/runtime/contracts/ProviderRetryOperations.js';
import { BucketFailoverHandlerImpl } from './BucketFailoverHandlerImpl.js';
import type {
  OAuthBucketManager,
  OAuthSelectionScope,
} from './OAuthBucketManager.js';
import type { BucketFailoverOAuthManagerLike, OAuthToken } from './types.js';
import type {
  BucketRequestAdmission,
  BucketRequestRecovery,
  BucketSelector,
} from './admittedOAuthBinding.js';
import { OAuthRequestSession } from './oauthRequestSession.js';
import type { CurrentProfileOAuthContext } from './token-profile-resolver.js';
import { OAuthSlotPoolError } from '../errors.js';
import { enumerateStoredSlots, listStoredSlots } from './allSlotSelection.js';
import {
  orderSlotsByCooldown,
  type SlotCooldownStore,
} from './oauthSlotCooldowns.js';

export type RetryOperations = ProviderRetryOperations & BucketRequestRecovery;

/** Outcome of a user's request to start future requests at a named slot. */
export type StartingSlotSelection =
  | { readonly status: 'selected' }
  /** More than one scope of the provider lists the slot; none was chosen. */
  | { readonly status: 'ambiguous'; readonly candidates: number }
  /** Scopes exist but none lists the slot. */
  | { readonly status: 'ineligible' }
  /** No scope of the provider has a slot list; the caller keeps its own fallback. */
  | { readonly status: 'unscoped' };

export interface OAuthSlotRecoveryDeps {
  /** The OAuth owner that issues attempt bindings and hands out slot state. */
  readonly owner: BucketFailoverOAuthManagerLike & object;
  readonly bucketManager: OAuthBucketManager;
  hasOAuthProvider(providerName: string): boolean;
  getProfileBuckets(
    providerName: string,
    metadata?: OAuthTokenRequestMetadata,
  ): Promise<string[]>;
  /** Whether the saved profile for this scope selects every stored slot. */
  readProfileBucketSelector(
    providerName: string,
    metadata?: OAuthTokenRequestMetadata,
  ): Promise<'all' | undefined>;
  /** The provider's stored slots, as the owner's discovery surface reports them. */
  listStoredBuckets(providerName: string): Promise<string[]>;
  /** Rejects when stored credentials exist where this process cannot read them. */
  assertCredentialsReadable(): Promise<void>;
  getToken(
    providerName: string,
    metadata?: OAuthTokenRequestMetadata,
  ): Promise<string | null>;
  readAttemptToken(
    providerName: string,
    slot: string,
  ): Promise<OAuthToken | null>;
  forceRefreshToken(
    providerName: string,
    failedAccessToken: string,
    bucket: string | undefined,
    reportSlotFailure: boolean,
  ): Promise<OAuthToken | null>;
  readActiveRouteScopes(
    providerName: string,
  ): readonly OAuthSelectionScope[] | undefined;
  readCurrentProfileContext(
    providerName: string,
  ): Promise<CurrentProfileOAuthContext | undefined>;
  /** Slots known to be out of quota until a reset, shared across processes. */
  readonly cooldowns: SlotCooldownStore;
}

/**
 * Per-request slot recovery for the OAuth owner. Owns the request sessions and
 * the user's starting-slot choice; the retry owner drives it through the
 * operations it composes.
 */
export class OAuthSlotRecovery {
  /**
   * Per request and scope: the session, `null` when the scope has nothing to
   * manage, or the typed failure of a `{all}` enumeration, so a replay of the
   * same request reuses the one snapshot (or its failure) instead of listing again.
   */
  private readonly sessions = new WeakMap<
    object,
    Map<string, OAuthRequestSession | OAuthSlotPoolError | null>
  >();

  constructor(private readonly deps: OAuthSlotRecoveryDeps) {}

  compose(
    providerName: string,
    metadata: OAuthTokenRequestMetadata | undefined,
  ): RetryOperations {
    let active: OAuthRequestSession | undefined;
    const readHandler = () =>
      active === undefined
        ? this.deps.bucketManager.readFailoverHandler(providerName, metadata)
        : active.handler;
    return {
      readRetryAuthToken: async () =>
        (active === undefined
          ? await this.deps.getToken(providerName, metadata)
          : (await active.readCurrentToken())?.access_token) ?? '',
      handleAuthError: async (context) => {
        await this.deps.forceRefreshToken(
          providerName,
          context.failedAccessToken,
          active?.currentSlot() ??
            this.deps.bucketManager.getSessionBucket(providerName, metadata),
          active !== undefined,
        );
      },
      tryBucketFailover: async (context) =>
        (await readHandler()?.tryFailover(context)) ?? false,
      readLastSwitchRevisited: () =>
        readHandler()?.lastSwitchRevisited() ?? false,
      readFailoverBuckets: () => readHandler()?.getBuckets() ?? [],
      readCurrentBucket: () => readHandler()?.getCurrentBucket(),
      readFailoverReasons: () => readHandler()?.getLastFailoverReasons() ?? {},
      resetBucketSession: () => readHandler()?.resetSession(),
      beginBucketRequest: async (admission) => {
        active = await this.begin(providerName, metadata, admission);
        return active;
      },
    };
  }

  private async begin(
    providerName: string,
    composedMetadata: OAuthTokenRequestMetadata | undefined,
    admission: BucketRequestAdmission,
  ): Promise<OAuthRequestSession | undefined> {
    const { binding } = admission;
    const metadata =
      binding === undefined
        ? composedMetadata
        : { ...composedMetadata, profileId: binding.memberName };
    const scopeKey = this.deps.bucketManager.getSessionBucketScopeKey(
      providerName,
      metadata,
    );
    const known = this.sessions.get(admission.requestKey);
    if (known?.has(scopeKey) === true) {
      const entry = known.get(scopeKey) ?? undefined;
      if (entry instanceof OAuthSlotPoolError) throw entry;
      return entry;
    }
    let session: OAuthRequestSession | undefined;
    let failure: OAuthSlotPoolError | undefined;
    try {
      session = await this.createSession(
        providerName,
        scopeKey,
        metadata,
        binding?.selector,
        admission.model,
      );
    } catch (error) {
      if (!(error instanceof OAuthSlotPoolError)) throw error;
      failure = error;
    }
    const perRequest =
      known ??
      new Map<string, OAuthRequestSession | OAuthSlotPoolError | null>();
    perRequest.set(scopeKey, failure ?? session ?? null);
    this.sessions.set(admission.requestKey, perRequest);
    if (failure !== undefined) throw failure;
    return session;
  }

  /**
   * The slots this request may visit, and how they were chosen. An admitted
   * selector comes from the router; without one the saved profile for the
   * scope decides, read once here for the whole request.
   */
  private async admitSlots(
    providerName: string,
    metadata: OAuthTokenRequestMetadata | undefined,
    selector: BucketSelector | undefined,
  ): Promise<
    | { readonly kind: 'ordered'; readonly slots: readonly string[] }
    | { readonly kind: 'all'; readonly slots: readonly string[] }
    | { readonly kind: 'profile'; readonly slots: readonly string[] }
    | undefined
  > {
    const { bucketManager } = this.deps;
    if (selector?.kind === 'ordered') {
      return { kind: 'ordered', slots: selector.slots };
    }
    if (selector?.kind === 'all') {
      return { kind: 'all', slots: await this.enumerate(providerName) };
    }
    if (!this.deps.hasOAuthProvider(providerName)) return undefined;
    // A scope that used to be admitted now answers to its saved profile again.
    bucketManager.clearAdmittedSelector(providerName, metadata);
    const profileSelector = await this.deps.readProfileBucketSelector(
      providerName,
      metadata,
    );
    if (profileSelector === 'all') {
      return { kind: 'all', slots: await this.enumerate(providerName) };
    }
    return {
      kind: 'profile',
      slots: await this.deps.getProfileBuckets(providerName, metadata),
    };
  }

  /**
   * An empty pool on a store this process cannot read (a macOS keychain
   * locked to an SSH session) is reported as that, not as "nothing stored".
   */
  private async enumerate(providerName: string): Promise<string[]> {
    try {
      return await enumerateStoredSlots(providerName, (name) =>
        this.deps.listStoredBuckets(name),
      );
    } catch (error) {
      if (error instanceof OAuthSlotPoolError && error.kind === 'pool-empty')
        await this.deps.assertCredentialsReadable().catch((cause: unknown) => {
          throw new OAuthSlotPoolError('discovery-failed', providerName, {
            cause,
          });
        });
      throw error;
    }
  }

  private async createSession(
    providerName: string,
    scopeKey: string,
    metadata: OAuthTokenRequestMetadata | undefined,
    selector: BucketSelector | undefined,
    model: string | undefined,
  ): Promise<OAuthRequestSession | undefined> {
    const { bucketManager } = this.deps;
    const admitted = await this.admitSlots(providerName, metadata, selector);
    if (admitted === undefined) return undefined;
    const { slots } = admitted;
    if (admitted.kind === 'profile') {
      if (slots.length === 0) return undefined;
      bucketManager.observeSlots(providerName, slots, metadata);
    } else {
      bucketManager.admitSelector(
        providerName,
        slots,
        metadata,
        admitted.kind,
        selector !== undefined,
      );
    }
    const { ready, cooling } = orderSlotsByCooldown(
      slots,
      await this.deps.cooldowns.read(providerName),
      model,
    );
    const preferred = bucketManager.getSessionBucket(providerName, metadata);
    const startSlot =
      preferred !== undefined && ready.includes(preferred)
        ? preferred
        : (ready[0] ?? cooling[0]);
    const handler =
      slots.length >= 2
        ? new BucketFailoverHandlerImpl(
            [...slots],
            providerName,
            this.deps.owner,
            metadata,
            { requestLocalStart: startSlot, coolingSlots: cooling },
          )
        : undefined;
    const order = bucketManager.nextWriteOrder();
    return new OAuthRequestSession({
      owner: this.deps.owner,
      providerName,
      readToken: (slot) => this.deps.readAttemptToken(providerName, slot),
      matchesScope: (requested) =>
        requested.profileId === undefined ||
        bucketManager.getSessionBucketScopeKey(providerName, requested) ===
          scopeKey,
      slots,
      startSlot,
      handler,
      order,
      recordStartingSlot: (slot, writeOrder) =>
        bucketManager.recordStartingSlot(
          providerName,
          slot,
          writeOrder,
          metadata,
        ),
      cooldowns: this.deps.cooldowns,
      model,
      now: Date.now,
      assertCredentialsReadable: () => this.deps.assertCredentialsReadable(),
    });
  }

  private async selectionScopes(
    providerName: string,
  ): Promise<readonly OAuthSelectionScope[]> {
    const active = this.deps.readActiveRouteScopes(providerName);
    if (active !== undefined) return active;
    const context = await this.deps.readCurrentProfileContext(providerName);
    if (context === undefined) {
      return this.deps.bucketManager.listStandaloneScopes(providerName);
    }
    if (!context.providerMatches) return [];
    const { metadata } = context;
    const enumerated =
      (await this.deps.readProfileBucketSelector(providerName, metadata)) ===
      'all';
    return [
      {
        metadata,
        slots: enumerated
          ? []
          : await this.deps.getProfileBuckets(providerName, metadata),
        enumerated,
      },
    ];
  }

  /**
   * Makes future requests of the one scope that lists `slot` start there.
   * It never disables failover and never reaches another member's scope.
   */
  async selectStartingSlot(
    providerName: string,
    slot: string,
  ): Promise<StartingSlotSelection> {
    const { bucketManager } = this.deps;
    const scopes = await this.selectionScopes(providerName);
    if (scopes.length === 0) return { status: 'unscoped' };
    // A scope that selects every stored slot is judged by what is stored now,
    // so a credential added since its last request is eligible.
    const stored = scopes.some((scope) => scope.enumerated)
      ? await listStoredSlots(providerName, (name) =>
          this.deps.listStoredBuckets(name),
        )
      : [];
    const candidates = scopes.filter((scope) =>
      (scope.enumerated ? stored : scope.slots).includes(slot),
    );
    if (candidates.length === 0) return { status: 'ineligible' };
    if (candidates.length > 1) {
      return { status: 'ambiguous', candidates: candidates.length };
    }
    bucketManager.recordStartingSlot(
      providerName,
      slot,
      bucketManager.nextWriteOrder(),
      candidates[0].metadata,
    );
    // The user's explicit choice outranks a remembered quota rejection.
    await this.deps.cooldowns.clear(providerName, slot);
    return { status: 'selected' };
  }
}
