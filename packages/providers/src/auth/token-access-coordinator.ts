/**
 * @license
 * Copyright 2025 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * TokenAccessCoordinator – Phase 5 extraction from OAuthManager.
 *
 * Owns token retrieval, TOCTOU locking, refresh coordination, and
 * profile-aware bucket resolution. Authentication flows are triggered
 * via the injected AuthenticatorInterface to avoid a circular import cycle.
 */

import type { InteractiveAuthRequestPort } from './interactive-auth-coordinator.js';
import type { OAuthProfileReads } from './oauth-profile-reads.js';
import type { OAuthTokenRequestMetadata } from '@vybestack/llxprt-code-auth';
import { DebugLogger } from '@vybestack/llxprt-code-core/debug/DebugLogger.js';
import type {
  OAuthToken,
  TokenStore,
  AuthenticatorInterface,
  BucketFailoverOAuthManagerLike,
  ProfileOAuthRequest,
} from './types.js';

import {
  refreshTokenUnderLock,
  RefreshLockReleases,
  performDiskCheck,
  type RefreshErrorPolicy,
} from './token-refresh-helper.js';
import {
  resolveForceRefreshBaseline,
  loadTokenForForceRefresh,
  refreshStoredToken,
} from './token-force-refresh-helper.js';
import {
  resolveProfileBuckets,
  resolveCurrentProfileSessionMetadata,
  resolveCurrentProfileSessionBucket,
} from './token-profile-resolver.js';
import type { ProviderRegistry } from './provider-registry.js';
import type { ProactiveRenewalManager } from './proactive-renewal-manager.js';
import type { OAuthBucketManager } from './OAuthBucketManager.js';
import type { IOAuthSettingsProvider } from '@vybestack/llxprt-code-auth';
import { rethrowIfStoreOutage } from './token-store-outage.js';
import {
  classifyInteractiveAuthReason,
  requestInteractiveAuthentication,
  requiresInteractiveAuthentication,
} from './interactive-auth-request.js';
import {
  resolveTokenRequestBucket,
  resolveImplicitBucketToCheck,
} from './token-request-args.js';
import type { OAuthManagerRuntimeMessageBusDeps } from './types.js';
import { readBoundOAuthAttempt } from './oauthAttemptBinding.js';
import { OAuthSlotRefreshError } from '../errors.js';

const logger = new DebugLogger('llxprt:oauth:token');

/**
 * Coordinates token retrieval for all registered OAuth providers.
 *
 * Responsibilities:
 * - getToken / getOAuthToken / peekStoredToken
 * - Bucket resolution lock (withBucketResolutionLock)
 * - Profile-aware bucket/session resolution
 * - TOCTOU double-check pattern around refresh
 * - Delegates auth flows to injected AuthenticatorInterface
 */

export class TokenAccessCoordinator {
  private bucketResolutionLocks: Map<string, Promise<void>> = new Map();
  private authenticator?: AuthenticatorInterface;

  /**
   * Optional override for getProfileBuckets resolution.
   * Set by OAuthManager so that test spies on manager.getProfileBuckets
   * correctly intercept all internal calls made by this coordinator.
   */
  private _getProfileBucketsDelegate?: (
    providerName: string,
    metadata?: OAuthTokenRequestMetadata,
  ) => Promise<string[]>;

  constructor(
    private readonly tokenStore: TokenStore,
    private readonly providerRegistry: ProviderRegistry,
    private readonly proactiveRenewalManager: ProactiveRenewalManager,
    private readonly bucketManager: OAuthBucketManager,
    private readonly facadeRef: BucketFailoverOAuthManagerLike,
    private readonly interactiveAuth: InteractiveAuthRequestPort,
    private readonly settings?: IOAuthSettingsProvider,
    private readonly readCurrentProfileName: () => string | null = () => null,
    private readonly readBucketPrompt: () => boolean = () => false,
    private readonly readAuthIdentity?: OAuthManagerRuntimeMessageBusDeps['readAuthIdentity'],
    private readonly readInteractiveAuthTimeout: () => unknown = () =>
      undefined,
    private readonly profiles?: OAuthProfileReads,
  ) {
    this.refreshLockReleases = new RefreshLockReleases(tokenStore);
  }

  private readonly refreshLockReleases: RefreshLockReleases;

  /**
   * Reports refresh-lock release failures that happened while callers were
   * refreshing. Called once, after the owner joined its accepted operations.
   */
  dispose(): void {
    this.refreshLockReleases.throwRetained();
  }

  // --------------------------------------------------------------------------
  // Authenticator injection (set after construction to avoid cycles)
  // --------------------------------------------------------------------------

  setAuthenticator(auth: AuthenticatorInterface): void {
    this.authenticator = auth;
  }

  private requireAuthenticator(): AuthenticatorInterface {
    if (!this.authenticator) {
      throw new Error(
        'TokenAccessCoordinator: authenticator not wired — call setAuthenticator() first',
      );
    }
    return this.authenticator;
  }

  /**
   * Register an optional delegate for getProfileBuckets resolution.
   * When set, the coordinator calls this instead of its own implementation.
   * Used by OAuthManager so that test spies on the facade method intercept
   * internal bucket-resolution calls made by this coordinator.
   */
  setGetProfileBucketsDelegate(
    fn: (
      providerName: string,
      metadata?: OAuthTokenRequestMetadata,
    ) => Promise<string[]>,
  ): void {
    this._getProfileBucketsDelegate = fn;
  }

  // --------------------------------------------------------------------------
  // Bucket resolution lock — serialises concurrent getOAuthToken calls
  // --------------------------------------------------------------------------

  private async withBucketResolutionLock<T>(
    providerName: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const currentTail = this.bucketResolutionLocks.get(providerName);
    const safeTail = currentTail?.catch(() => undefined) ?? Promise.resolve();

    let release: (() => void) | undefined;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });

    const nextTail = safeTail.then(() => next);
    this.bucketResolutionLocks.set(providerName, nextTail);

    await safeTail;
    try {
      return await fn();
    } finally {
      release?.();
      if (this.bucketResolutionLocks.get(providerName) === nextTail) {
        this.bucketResolutionLocks.delete(providerName);
      }
    }
  }

  // --------------------------------------------------------------------------
  // peekStoredToken
  // --------------------------------------------------------------------------

  /**
   * Retrieve the stored OAuth token without refreshing it.
   * Throws if the provider name is invalid or unknown.
   * Returns null if no token exists or the token store read fails.
   */
  async peekStoredToken(providerName: string): Promise<OAuthToken | null> {
    if (!providerName || typeof providerName !== 'string') {
      throw new Error('Provider name must be a non-empty string');
    }

    if (!this.providerRegistry.getProvider(providerName)) {
      throw new Error(`Unknown provider: ${providerName}`);
    }

    const metadata = await this.getCurrentProfileSessionMetadata(providerName);
    const bucket = await this.getCurrentProfileSessionBucket(
      providerName,
      metadata,
    );
    try {
      return await this.tokenStore.getToken(providerName, bucket);
    } catch (error) {
      rethrowIfStoreOutage(error);
      logger.debug(`Failed to load stored token for ${providerName}:`, error);
      return null;
    }
  }

  // --------------------------------------------------------------------------
  // getOAuthToken — full token retrieval with refresh and TOCTOU lock
  // --------------------------------------------------------------------------

  /**
   * Get OAuth token object for a specific provider.
   * @param providerName - Name of the provider
   * @param bucket - Optional bucket name (string) or OAuthTokenRequestMetadata object
   */
  async getOAuthToken(
    providerName: string,
    bucket?: string | unknown,
    signal?: AbortSignal,
  ): Promise<OAuthToken | null> {
    logger.debug(
      () => `[FLOW] getOAuthToken() called for provider: ${providerName}`,
    );
    if (!providerName || typeof providerName !== 'string') {
      throw new Error('Provider name must be a non-empty string');
    }

    if (!this.providerRegistry.getProvider(providerName)) {
      throw new Error(`Unknown provider: ${providerName}`);
    }

    const target = await this.resolveRequestTarget(providerName, bucket);
    return this.getOAuthTokenForRequest(
      providerName,
      target.explicitBucket,
      target.bucket,
      target.effectiveMetadata,
      signal,
    );
  }

  /** Which bucket and request scope a token read targets, after any slot binding. */
  private async resolveRequestTarget(
    providerName: string,
    bucket: string | unknown,
  ): Promise<{
    explicitBucket: boolean;
    boundSlot?: true;
    bucket: string | unknown;
    effectiveMetadata: OAuthTokenRequestMetadata | undefined;
  }> {
    const requested = resolveTokenRequestBucket(bucket);
    const bound = readBoundOAuthAttempt(this.facadeRef, providerName);
    if (
      !requested.explicitBucket &&
      bound !== undefined &&
      (requested.requestMetadata?.profileId === undefined ||
        bound.scopeKey ===
          this.bucketManager.getSessionBucketScopeKey(
            providerName,
            requested.requestMetadata,
          ))
    ) {
      return {
        explicitBucket: true,
        boundSlot: true,
        bucket: bound.slot,
        effectiveMetadata: requested.requestMetadata,
      };
    }
    const effectiveMetadata = await this.resolveEffectiveMetadata(
      providerName,
      requested.explicitBucket,
      requested.requestMetadata,
    );
    return {
      explicitBucket: requested.explicitBucket,
      bucket,
      effectiveMetadata,
    };
  }

  /**
   * Read a token from the store and either return it (if valid), refresh it
   * (if expired), or return null (if absent).
   */
  async getProfileOAuthToken(
    request: ProfileOAuthRequest,
    renewals: ProactiveRenewalManager,
  ): Promise<OAuthToken | null> {
    const { providerName, profileName, signal } = request;
    signal.throwIfAborted();
    if (!this.providerRegistry.getProvider(providerName))
      throw new Error(`Unknown provider: ${providerName}`);
    const metadata = { providerId: providerName, profileId: profileName };
    const bucket = await this.withBucketResolutionLock(providerName, () =>
      this.resolveBucketWithFailover(providerName, metadata, request),
    );
    return this.readAndValidateToken(providerName, bucket, signal, renewals);
  }

  private async readAndValidateToken(
    providerName: string,
    bucketToUse: string | undefined,
    signal?: AbortSignal,
    renewals: ProactiveRenewalManager = this.proactiveRenewalManager,
    errorPolicy: RefreshErrorPolicy = signal ? 'throw' : 'return-null',
  ): Promise<OAuthToken | null> {
    logger.debug(
      () => `[FLOW] Reading token from tokenStore for ${providerName}...`,
    );
    signal?.throwIfAborted();
    const token = await this.tokenStore.getToken(providerName, bucketToUse);
    signal?.throwIfAborted();
    if (!token) {
      logger.debug(() => `[FLOW] No token in tokenStore for ${providerName}`);
      return null;
    }
    logger.debug(
      () =>
        `[FLOW] Token found in tokenStore for ${providerName}: expiry=${token.expiry}, keys=${Object.keys(token).join(',')}`,
    );

    const nowInSeconds = Math.floor(Date.now() / 1000);
    const thirtySecondsFromNow = nowInSeconds + 30;
    logger.debug(
      () =>
        `[FLOW] Token expiry check: now=${nowInSeconds}, expiry=${token.expiry}, isExpired=${token.expiry <= thirtySecondsFromNow}`,
    );

    if (token.expiry <= thirtySecondsFromNow) {
      /**
       * Handle token refresh when token is expired or expiring soon.
       * Acquires refresh lock with TOCTOU double-check.
       * Lock parameters: waitMs:10000 (hot path, not on user-facing single-bucket flow).
       */
      return refreshTokenUnderLock(
        providerName,
        bucketToUse,
        token,
        thirtySecondsFromNow,
        this.tokenStore,
        this.providerRegistry,
        renewals,
        this.refreshLockReleases,
        signal,
        errorPolicy,
      );
    }

    logger.debug(() => `[FLOW] Returning valid token for ${providerName}`);
    renewals.scheduleProactiveRenewal(providerName, bucketToUse, token);
    return token;
  }

  /**
   * Resolve the bucket to use when no explicit bucket string is provided.
   * Runs inside a bucket-resolution lock to serialise concurrent lookups.
   */
  private async resolveImplicitBucket(
    providerName: string,
    requestMetadata: OAuthTokenRequestMetadata | undefined,
  ): Promise<string | undefined> {
    return this.withBucketResolutionLock(providerName, () =>
      this.resolveBucketWithFailover(providerName, requestMetadata),
    );
  }

  /**
   * Inner bucket resolution — must be called inside withBucketResolutionLock.
   * Reads the session bucket, builds/reuses the failover handler, and returns
   * the resolved bucket string (or undefined).
   */
  private async resolveBucketWithFailover(
    providerName: string,
    requestMetadata: OAuthTokenRequestMetadata | undefined,
    request?: ProfileOAuthRequest,
  ): Promise<string | undefined> {
    request?.signal.throwIfAborted();
    let bucketToUse: string | undefined;

    const profileBuckets = request
      ? [...request.buckets]
      : await this.getProfileBuckets(providerName, requestMetadata);
    request?.signal.throwIfAborted();

    // A selection that is no longer a member of the slot list does not pick
    // the credential: membership is decided by the list, not by leftover state.
    const recordedBucket = this.facadeRef.getSessionBucket(
      providerName,
      requestMetadata,
    );
    const sessionBucket =
      recordedBucket &&
      (profileBuckets.length === 0 || profileBuckets.includes(recordedBucket))
        ? recordedBucket
        : undefined;
    if (sessionBucket) {
      bucketToUse = sessionBucket;
    }

    const failoverHandler =
      profileBuckets.length === 0
        ? this.bucketManager.readFailoverHandler(providerName, requestMetadata)
        : this.bucketManager.ensureFailoverHandler(
            providerName,
            profileBuckets,
            this.facadeRef,
            requestMetadata,
          );

    if (!bucketToUse) {
      const handlerBucket = failoverHandler?.getCurrentBucket();
      if (typeof handlerBucket === 'string' && handlerBucket.trim() !== '') {
        bucketToUse = handlerBucket;
      } else if (profileBuckets.length > 0) {
        bucketToUse = profileBuckets[0];
      }

      if (!sessionBucket && bucketToUse) {
        this.recordAttemptBucket(providerName, bucketToUse, requestMetadata);
      }
    }

    return bucketToUse;
  }

  private async resolveEffectiveMetadata(
    providerName: string,
    explicitBucket: boolean,
    requestMetadata: OAuthTokenRequestMetadata | undefined,
  ): Promise<OAuthTokenRequestMetadata | undefined> {
    return !explicitBucket && requestMetadata === undefined
      ? this.getCurrentProfileSessionMetadata(providerName)
      : requestMetadata;
  }

  private async getOAuthTokenForRequest(
    providerName: string,
    explicitBucket: boolean,
    bucket: string | unknown,
    effectiveMetadata: OAuthTokenRequestMetadata | undefined,
    signal?: AbortSignal,
  ): Promise<OAuthToken | null> {
    const bucketToUse = explicitBucket
      ? (bucket as string)
      : await this.resolveImplicitBucket(providerName, effectiveMetadata);
    try {
      return await this.readAndValidateToken(
        providerName,
        bucketToUse,
        signal,
        this.proactiveRenewalManager,
        readBoundOAuthAttempt(this.facadeRef, providerName) === undefined
          ? 'return-null'
          : 'report-slot-failure',
      );
    } catch (error) {
      if (signal || error instanceof OAuthSlotRefreshError) throw error;
      if (
        error instanceof Error &&
        error.message.includes('Unknown provider')
      ) {
        throw error;
      }
      rethrowIfStoreOutage(error);
      return null;
    }
  }

  private async peekImplicitTokenRequest(
    providerName: string,
    explicitBucket: boolean,
    requestMetadata: OAuthTokenRequestMetadata | undefined,
    signal?: AbortSignal,
  ): Promise<OAuthToken | null> {
    if (explicitBucket) {
      return null;
    }
    return this.peekOtherProfileBuckets(providerName, requestMetadata, signal);
  }

  // --------------------------------------------------------------------------
  // getToken — main public entry point used by consumers
  // --------------------------------------------------------------------------

  /**
   * Get access token string for a specific provider.
   * Triggers OAuth flows when necessary (via injected authenticator).
   * Delegates to {@link resolveToken}, so both share one set of semantics.
   */
  async getToken(
    providerName: string,
    bucket?: string | unknown,
    signal?: AbortSignal,
  ): Promise<string | null> {
    const token = await this.resolveToken(providerName, bucket, signal);
    return token === null ? null : token.access_token;
  }

  /**
   * Resolve the full token for a provider with exactly the semantics of
   * {@link getToken}: unknown provider and disabled OAuth yield null, then the
   * stored token (refreshing under lock when expiring), the other profile
   * buckets, the locked disk check, and finally authentication. The returned
   * token is the credential the access token belongs to, so callers that need
   * an identity (e.g. the Codex account id) take it from this same result
   * instead of reading the store a second time.
   */
  async resolveToken(
    providerName: string,
    bucket?: string | unknown,
    signal?: AbortSignal,
  ): Promise<OAuthToken | null> {
    logger.debug(
      () => `[FLOW] resolveToken() called for provider: ${providerName}`,
    );

    if (!this.providerRegistry.getProvider(providerName)) {
      logger.debug(
        () => `[FLOW] Unknown provider for getToken(): ${providerName}`,
      );
      return null;
    }

    const hasExplicitInMemoryOAuthState =
      this.providerRegistry.hasExplicitInMemoryOAuthState(providerName);

    if (
      this.isOAuthDisabledForProvider(
        providerName,
        hasExplicitInMemoryOAuthState,
      )
    ) {
      return null;
    }

    logger.debug(
      () => `[FLOW] Attempting to get existing token for ${providerName}...`,
    );
    const {
      explicitBucket,
      bucket: pinnedBucket,
      boundSlot,
      effectiveMetadata,
    } = await this.resolveRequestTarget(providerName, bucket);
    const authRequestContext = explicitBucket
      ? pinnedBucket
      : effectiveMetadata;
    const token = await this.getOAuthTokenForRequest(
      providerName,
      explicitBucket,
      pinnedBucket,
      effectiveMetadata,
      signal,
    );

    if (token) {
      logger.debug(
        () =>
          `[FLOW] Returning existing token for ${providerName} (expiry=${token.expiry})`,
      );
      return token;
    }
    if (boundSlot === true) return null;

    // @fix issue1616: Peek other profile buckets before triggering full re-auth.
    // Only for implicit (session-resolved) requests — explicit bucket requests
    // must stay pinned to the requested bucket.
    const peekResult = await this.peekImplicitTokenRequest(
      providerName,
      explicitBucket,
      effectiveMetadata,
      signal,
    );
    if (peekResult !== null) {
      return peekResult;
    }

    // Check if we should require OAuth to be enabled for new auth
    const shouldRequireOAuthEnabled =
      this.settings !== undefined || hasExplicitInMemoryOAuthState;
    if (
      shouldRequireOAuthEnabled &&
      !this.providerRegistry.isOAuthEnabled(providerName)
    ) {
      logger.debug(
        () =>
          `[FLOW] OAuth is NOT enabled for ${providerName}, cannot trigger new auth`,
      );
      return null;
    }

    return this.getTokenTriggerAuthIfNeeded(
      providerName,
      authRequestContext,
      explicitBucket,
      effectiveMetadata,
      signal,
    );
  }

  /**
   * Returns true if OAuth is currently disabled for a provider,
   * based on settings or explicit in-memory state.
   */
  private isOAuthDisabledForProvider(
    providerName: string,
    hasExplicitInMemoryOAuthState: boolean,
  ): boolean {
    // Respect explicit user settings when available.
    if (this.settings && !this.providerRegistry.isOAuthEnabled(providerName)) {
      logger.debug(
        () =>
          `[FLOW] OAuth is disabled by settings for ${providerName}, returning null`,
      );
      return true;
    }

    // In runtimes without LoadedSettings, only block when explicit in-memory state says disabled.
    if (
      !this.settings &&
      hasExplicitInMemoryOAuthState &&
      !this.providerRegistry.isOAuthEnabled(providerName)
    ) {
      logger.debug(
        () =>
          `[FLOW] OAuth is disabled in-memory for ${providerName}, returning null`,
      );
      return true;
    }

    return false;
  }

  /**
   * After all fast-path checks, resolve bucket parameters and either perform
   * a disk-check or trigger a full auth flow.
   */
  private async getTokenTriggerAuthIfNeeded(
    providerName: string,
    bucket: string | unknown,
    explicitBucket: boolean,
    requestMetadata: OAuthTokenRequestMetadata | undefined,
    signal?: AbortSignal,
  ): Promise<OAuthToken | null> {
    logger.debug(
      () =>
        `[FLOW] No existing token for ${providerName}, triggering OAuth flow...`,
    );

    const resolvedProfileBuckets = await this.getProfileBuckets(
      providerName,
      requestMetadata,
    );
    const scopedSessionBucket = explicitBucket
      ? undefined
      : this.facadeRef.getSessionBucket(providerName, requestMetadata);
    const bucketToCheck = explicitBucket
      ? (bucket as string)
      : resolveImplicitBucketToCheck(
          scopedSessionBucket,
          resolvedProfileBuckets,
        );

    const challengeReason = await classifyInteractiveAuthReason(
      this.tokenStore,
      providerName,
      bucketToCheck,
    );

    // @fix issue1262 & issue1195: Before triggering OAuth, check disk with lock
    const diskCheckResult = await performDiskCheck(
      providerName,
      bucketToCheck,
      this.tokenStore,
      this.providerRegistry,
      this.proactiveRenewalManager,
      this.refreshLockReleases,
      signal,
    );
    if (diskCheckResult !== undefined) {
      return diskCheckResult;
    }

    // @fix issue1616: For multi-bucket profiles, getToken() is a pure lookup.
    if (resolvedProfileBuckets.length > 1) {
      return null;
    }

    // Single-bucket or no-bucket: trigger auth
    return this.triggerAuthFlow(
      providerName,
      bucketToCheck,
      requestMetadata,
      explicitBucket,
      challengeReason,
      signal,
    );
  }

  /**
   * Peek other profile buckets for a valid token (issue1616 path).
   * Returns the token if found, null if none found.
   */
  private async peekOtherProfileBuckets(
    providerName: string,
    requestMetadata: OAuthTokenRequestMetadata | undefined,
    signal?: AbortSignal,
  ): Promise<OAuthToken | null> {
    const profileBuckets = await this.getProfileBuckets(
      providerName,
      requestMetadata,
    );
    if (profileBuckets.length <= 1) {
      return null;
    }

    const nowInSeconds = Math.floor(Date.now() / 1000);
    const thirtySecondsFromNow = nowInSeconds + 30;
    const alreadyTriedBucket = this.facadeRef.getSessionBucket(
      providerName,
      requestMetadata,
    );

    for (const peekBucket of profileBuckets) {
      signal?.throwIfAborted();
      if (peekBucket === alreadyTriedBucket) continue;
      try {
        const peekToken = await this.tokenStore.getToken(
          providerName,
          peekBucket,
        );
        signal?.throwIfAborted();
        if (peekToken && peekToken.expiry > thirtySecondsFromNow) {
          logger.debug(
            () =>
              `[issue1616] Found valid token in bucket '${peekBucket}' for ${providerName}, switching session`,
          );
          this.recordAttemptBucket(providerName, peekBucket, requestMetadata);
          this.proactiveRenewalManager.scheduleProactiveRenewal(
            providerName,
            peekBucket,
            peekToken,
          );
          return peekToken;
        }
      } catch (peekError) {
        if (signal?.aborted === true) throw peekError;
        // Unusable for every bucket, not just this one: continuing the loop
        // would swallow it once per bucket and end in a false "no token".
        rethrowIfStoreOutage(peekError);
        logger.debug(
          `[issue1616] Token peek failed for ${providerName}/${peekBucket}:`,
          peekError,
        );
      }
    }
    logger.debug(
      () =>
        `[issue1616] No valid token found in any bucket for ${providerName}, falling through to OAuth`,
    );
    return null;
  }

  private async triggerAuthFlow(
    providerName: string,
    bucketToCheck: string | undefined,
    requestMetadata: OAuthTokenRequestMetadata | undefined,
    explicitBucket: boolean,
    reason: 'authentication-required' | 'reauthentication-required',
    signal?: AbortSignal,
  ): Promise<OAuthToken | null> {
    signal?.throwIfAborted();
    // @plan PLAN-20260827-ISSUE2562.P04
    // @requirement REQ-2562-3
    const identity = this.readAuthIdentity?.();
    const runtimeKind = identity?.runtimeKind;
    if (requiresInteractiveAuthentication(this.interactiveAuth, runtimeKind)) {
      const authenticatedBucket = bucketToCheck ?? 'default';
      await requestInteractiveAuthentication(
        this.interactiveAuth,
        providerName,
        authenticatedBucket,
        runtimeKind,
        reason,
        this.readInteractiveAuthTimeout(),
        identity,
        signal,
      );
      this.recordAttemptBucket(
        providerName,
        authenticatedBucket,
        requestMetadata,
      );
    } else {
      // The calls go through facadeRef so the manager's admission and owner
      // signal apply; requireAuthenticator only validates the wiring.
      this.requireAuthenticator();

      const prompt = this.readBucketPrompt();
      if (prompt) {
        const effectiveBuckets = bucketToCheck ? [bucketToCheck] : ['default'];
        logger.debug(
          `Single-bucket auth with prompt mode for ${providerName}, bucket: ${effectiveBuckets[0]}`,
        );
        await this.facadeRef.authenticateMultipleBuckets(
          providerName,
          effectiveBuckets,
          requestMetadata,
          signal,
        );
        const authenticatedBucket = effectiveBuckets[0];
        if (authenticatedBucket) {
          this.recordAttemptBucket(
            providerName,
            authenticatedBucket,
            requestMetadata,
          );
        }
      } else {
        const authenticatedBucket = bucketToCheck ?? 'default';
        await this.facadeRef.authenticate(providerName, authenticatedBucket, {
          signal,
        });
        if (authenticatedBucket) {
          this.recordAttemptBucket(
            providerName,
            authenticatedBucket,
            requestMetadata,
          );
        }
      }
    }

    const newToken = await this.getOAuthToken(
      providerName,
      explicitBucket ? bucketToCheck : requestMetadata,
      signal,
    );
    return newToken ?? null;
  }

  // --------------------------------------------------------------------------
  // Profile resolution helpers
  // --------------------------------------------------------------------------

  private readonly readProfileName = (): string | null =>
    this.readCurrentProfileName();

  async getCurrentProfileSessionMetadata(
    providerName: string,
  ): Promise<OAuthTokenRequestMetadata | undefined> {
    return resolveCurrentProfileSessionMetadata(
      providerName,
      this.readProfileName(),
    );
  }

  async getCurrentProfileSessionBucket(
    provider: string,
    metadata?: OAuthTokenRequestMetadata,
  ): Promise<string | undefined> {
    return resolveCurrentProfileSessionBucket(
      provider,
      metadata,
      (name, scope) => this.facadeRef.getSessionBucket(name, scope),
      (name, scope) => this.getProfileBuckets(name, scope),
    );
  }

  /** Records the slot an internal step is working on; never a user's choice. */
  private recordAttemptBucket(
    providerName: string,
    bucket: string,
    metadata: OAuthTokenRequestMetadata | undefined,
  ): void {
    const owner = this.facadeRef;
    const write = owner.setAttemptBucket ?? owner.setSessionBucket;
    write.call(owner, providerName, bucket, metadata);
  }

  async getProfileBuckets(
    providerName: string,
    metadata?: OAuthTokenRequestMetadata,
  ): Promise<string[]> {
    if (this._getProfileBucketsDelegate) {
      return this._getProfileBucketsDelegate(providerName, metadata);
    }
    return this.doGetProfileBuckets(providerName, metadata);
  }

  async doGetProfileBuckets(
    providerName: string,
    metadata?: OAuthTokenRequestMetadata,
  ): Promise<string[]> {
    return resolveProfileBuckets(
      providerName,
      this.readProfileName,
      metadata,
      this.profiles,
    );
  }

  // --------------------------------------------------------------------------
  // forceRefreshToken - Force refresh when token is known to be revoked
  // --------------------------------------------------------------------------

  /**
   * Resolve the bucket a forced refresh must target. The auth-error path carries
   * no bucket/profile context, so when the caller supplies no explicit bucket we
   * resolve the active profile's session metadata and use the same
   * scoped->profile->unscoped resolution as the normal token-resolution path,
   * ensuring a 401 refreshes the bucket the request actually used (including
   * profile/metadata-scoped session buckets) instead of defaulting to the global
   * default bucket.
   *
   * @fix issue2131
   */
  private async resolveForceRefreshEffectiveBucket(
    providerName: string,
    bucket: string | undefined,
  ): Promise<string | undefined> {
    if (typeof bucket === 'string' && bucket.trim() !== '') {
      return bucket;
    }
    const metadata = await this.getCurrentProfileSessionMetadata(providerName);
    return this.getCurrentProfileSessionBucket(providerName, metadata);
  }

  /**
   * Force refresh a token when we know it has been revoked (401/403 error).
   * Uses TOCTOU pattern with refresh lock to prevent race conditions.
   *
   * @param providerName - Name of the provider
   * @param failedAccessToken - The access token that was rejected (for
   *   comparison). May be an empty string when the caller resolves OAuth tokens
   *   below the retry layer and cannot supply the concrete token; in that case
   *   the current stored token is used as the refresh baseline (issue2035).
   * @param bucket - Optional bucket name
   * @returns The new OAuth token, or null if refresh was not possible
   * @fix issue1861 - Token revocation handling
   * @fix issue2035 - Refresh on empty failed token (OAuth resolved below retry layer)
   * @fix issue2131 - Resolve the active session/profile bucket so a 401 refreshes
   *   the bucket the request actually used instead of always defaulting to the
   *   global default bucket.
   */
  async forceRefreshToken(
    providerName: string,
    failedAccessToken: string,
    bucket?: string,
    signal?: AbortSignal,
  ): Promise<OAuthToken | null> {
    if (!this.providerRegistry.getProvider(providerName)) {
      logger.debug(
        () =>
          `[FLOW] Unknown provider for forceRefreshToken(): ${providerName}`,
      );
      return null;
    }

    // @fix issue2131: refresh the bucket the active request used, not the
    // global default bucket. When the caller supplies an explicit bucket, honor
    // it; otherwise resolve the session/profile bucket so a 401 refreshes the
    // token that actually failed.
    const effectiveBucket = await this.resolveForceRefreshEffectiveBucket(
      providerName,
      bucket,
    );

    // @fix issue2035: capture the baseline BEFORE acquiring the lock so the
    // TOCTOU comparison stays meaningful even when no failed token was supplied.
    const effectiveFailedToken = await resolveForceRefreshBaseline(
      providerName,
      failedAccessToken,
      effectiveBucket,
      this.tokenStore,
    );
    if (effectiveFailedToken === '') return null;

    const lockAcquired = await this.tokenStore.acquireRefreshLock(
      providerName,
      {
        waitMs: 10000,
        bucket: effectiveBucket,
      },
    );
    const isBound =
      readBoundOAuthAttempt(this.facadeRef, providerName) !== undefined;
    if (!lockAcquired) {
      if (isBound) throw new OAuthSlotRefreshError('lock-wait-failed');
      return null;
    }

    try {
      const storedToken = await loadTokenForForceRefresh(
        providerName,
        effectiveFailedToken,
        effectiveBucket,
        this.tokenStore,
      );
      if (!storedToken) {
        return null;
      }
      if (storedToken.access_token !== effectiveFailedToken) {
        return storedToken;
      }
      const refreshed = await refreshStoredToken(
        providerName,
        storedToken,
        effectiveBucket,
        this.tokenStore,
        this.providerRegistry,
        this.proactiveRenewalManager,
        signal,
      );
      if (isBound && refreshed === null)
        throw new OAuthSlotRefreshError('refresh-failed');
      return refreshed;
    } catch (refreshError) {
      if (signal?.aborted === true) throw refreshError;
      if (isBound) throw new OAuthSlotRefreshError('refresh-failed');
      rethrowIfStoreOutage(refreshError);
      logger.debug(
        () =>
          `[FLOW] Force refresh FAILED for ${providerName}: ${refreshError instanceof Error ? refreshError.message : refreshError}`,
      );
      return null;
    } finally {
      await this.refreshLockReleases.release(providerName, effectiveBucket);
    }
  }
}
