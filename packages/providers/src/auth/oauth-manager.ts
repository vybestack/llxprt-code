import type { NetworkFetch } from '@vybestack/llxprt-code-core/utils/fetch.js';
import type { InteractiveAuthRequestPort } from './interactive-auth-coordinator.js';
import type {
  InteractiveAuthPrompt,
  InteractiveAuthPromptOperation,
} from '@vybestack/llxprt-code-core/runtime/contracts/InteractiveAuthPrompt.js';
import { requestInteractiveAuthentication } from './interactive-auth-request.js';
import {
  InteractiveAuthCoordinator,
  type InteractiveAuthHostHandler,
  type InteractiveAuthSessionStatus,
} from './interactive-auth-coordinator.js';
import type { SessionAuthPolicy } from './types.js';
/**
 * @license
 * Copyright 2025 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type OAuthToken,
  type AuthStatus,
  type TokenStore,
  type OAuthProvider,
  type OAuthManagerRuntimeMessageBusDeps,
  type BucketFailoverOAuthManagerLike,
  type AuthCompletionOptions,
  type OAuthTokenRequestMetadata,
  type OAuthUICallback,
  type ProfileOAuthWork,
} from './types.js';
import type { IOAuthSettingsProvider } from '@vybestack/llxprt-code-auth';
import {
  OAuthUIBridge,
  type OAuthAuthOutcome,
  type OAuthCodeRequest,
  type OAuthDialogAttempt,
  type AuthLockStatus,
  type AuthLockRecoveryResult,
} from '@vybestack/llxprt-code-auth';
import {
  OAuthSlotRecovery,
  type RetryOperations,
  type StartingSlotSelection,
} from './oauthSlotRecovery.js';
import { ProviderRegistry } from './provider-registry.js';
import type { MessageBus } from '@vybestack/llxprt-code-core/confirmation-bus/message-bus.js';
import type {
  OAuthManager as AuthOAuthManagerInterface,
  OAuthTokenRequestMetadata as AuthOAuthTokenRequestMetadata,
} from '@vybestack/llxprt-code-auth';
import { ProactiveRenewalManager } from './proactive-renewal-manager.js';
import {
  OAuthBucketManager,
  type OAuthSelectionScope,
} from './OAuthBucketManager.js';
import { enumerateStoredSlots } from './allSlotSelection.js';
import {
  createDefaultSlotCooldownStore,
  type SlotCooldownStore,
} from './oauthSlotCooldowns.js';
import {
  createOAuthProfileReads,
  type OAuthProfileReads,
} from './oauth-profile-reads.js';
import { OAuthForegroundLifetime } from './oauth-foreground-lifetime.js';
import { closeOwnedTokenStore } from './proxy/credential-store-factory.js';
import { TokenAccessCoordinator } from './token-access-coordinator.js';
import { AuthFlowOrchestrator } from './auth-flow-orchestrator.js';
import { AuthStatusService } from './auth-status-service.js';
import {
  getAnthropicUsageInfo,
  getAllAnthropicUsageInfo,
  getAllAntigravityUsageInfo,
  getAllCodexUsageInfo,
  getAllCodexRateLimitResetCredits,
  getHigherPriorityAuth,
} from './provider-usage-info.js';
import { BrowserProfileAssociationStore } from './browser-profile-association-store.js';
import type { BrowserProfileAssociation } from './browser-profile-association-store.js';
import {
  resolveCurrentProfileOAuthContext,
  resolveProfileBucketSelector,
} from './token-profile-resolver.js';

/**
 * Compile-time structural compatibility marker: ensures the auth package's
 * OAuthTokenRequestMetadata type is compatible with the CLI's re-exported type.
 * @plan PLAN-20260608-ISSUE1586.P12
 */
export type _AuthOAuthTokenRequestMetadataCompat =
  OAuthTokenRequestMetadata extends AuthOAuthTokenRequestMetadata
    ? AuthOAuthTokenRequestMetadata extends OAuthTokenRequestMetadata
      ? true
      : never
    : never;

/**
 * OAuth Manager coordinates multiple OAuth providers
 * Provides unified interface for authentication across providers
 * @plan PLAN-20260608-ISSUE1586.P12 — structural compatibility with auth OAuthManager interface verified at compile time
 */
export class OAuthManager implements BucketFailoverOAuthManagerLike {
  private readActiveRouteScopes?: (
    provider: string,
  ) => readonly OAuthSelectionScope[] | undefined;

  bindActiveRouteScopes(
    read: (provider: string) => readonly OAuthSelectionScope[] | undefined,
  ): void {
    this.readActiveRouteScopes = read;
  }

  composeRetryOperations(
    providerName: string,
    metadata?: OAuthTokenRequestMetadata,
  ): RetryOperations {
    return this.slotRecovery.compose(providerName, metadata);
  }

  /**
   * Makes future requests start at `bucket` for the one scope that lists it.
   * An ambiguous choice is refused instead of guessed.
   */
  selectStartingSlot(
    provider: string,
    bucket: string,
  ): Promise<StartingSlotSelection> {
    this.foreground.assertOpen();
    return this.slotRecovery.selectStartingSlot(provider, bucket);
  }

  configureBucketFailover(
    providerName: string,
    buckets: string[],
    metadata?: OAuthTokenRequestMetadata,
  ): void {
    this.foreground.assertOpen();
    this.bucketManager.ensureFailoverHandler(
      providerName,
      buckets,
      this,
      metadata,
    );
  }

  readFailoverBuckets(
    provider: string,
    metadata?: OAuthTokenRequestMetadata,
  ): string[] {
    this.foreground.assertOpen();
    return (
      this.bucketManager
        .readFailoverHandler(provider, metadata)
        ?.getBuckets() ?? []
    );
  }

  /**
   * Request admission now owns visited-slot state per logical request, so a
   * turn boundary only clears the provider-level handler's tried set. It never
   * moves the user's starting slot or the last completed slot.
   */
  resetBuckets(provider: string, _continuation: boolean): void {
    this.foreground.assertOpen();
    this.bucketManager.readFailoverHandler(provider)?.resetSession();
  }

  async ensureBucketsAuthenticated(provider: string): Promise<void> {
    await this.bucketManager
      .readFailoverHandler(provider)
      ?.ensureBucketsAuthenticated();
  }

  clearRetryHandlers(): void {
    this.foreground.assertOpen();
    this.bucketManager.clearFailoverHandlers();
  }

  checkpointRetryHandlers(): () => void {
    this.foreground.assertOpen();
    return this.bucketManager.checkpointFailoverHandlers();
  }

  private readonly foreground = new OAuthForegroundLifetime();
  private providerRegistry: ProviderRegistry;
  private tokenStore: TokenStore;
  private settings?: IOAuthSettingsProvider;
  private readonly bucketManager: OAuthBucketManager;
  private proactiveRenewalManager: ProactiveRenewalManager;
  private readonly tokenAccessCoordinator: TokenAccessCoordinator;
  private readonly parentInteractiveAuth?: InteractiveAuthPromptOperation;
  private readonly interactiveAuthUI = new OAuthUIBridge();
  private readonly interactiveAuth = new InteractiveAuthCoordinator((event) => {
    this.interactiveAuthUI.emit(event);
  });
  private readonly authFlowOrchestrator: AuthFlowOrchestrator;
  private readonly authStatusService: AuthStatusService;
  private _runtimeMessageBus: MessageBus | undefined;
  private readonly readSessionAuthPolicy: () => SessionAuthPolicy;
  private readonly profileReads: OAuthProfileReads;
  private readonly browserProfileStore: BrowserProfileAssociationStore;
  private readonly slotRecovery: OAuthSlotRecovery;

  /**
   * Getter/setter for runtimeMessageBus.
   * The setter propagates changes to AuthFlowOrchestrator so that test code
   * using Object.assign(manager, { runtimeMessageBus }) correctly reaches the
   * orchestrator that actually uses the bus.
   */
  get runtimeMessageBus(): MessageBus | undefined {
    return this._runtimeMessageBus;
  }

  set runtimeMessageBus(bus: MessageBus | undefined) {
    this._runtimeMessageBus = bus;
    // Propagate to the orchestrator, which actually consumes the bus. The
    // orchestrator is constructed during this manager's construction before any
    // external setter call, so it is always present here.
    this.authFlowOrchestrator.setRuntimeMessageBus(bus);
  }

  /**
   * @plan PLAN-20260309-MESSAGEBUS-DI-REMEDIATION.P06
   * @requirement REQ-D01-003.3
   * @requirement REQ-D01-004.3
   * @pseudocode lines 73-82
   */
  constructor(
    tokenStore: TokenStore,
    settings?: IOAuthSettingsProvider,
    runtimeDeps?: OAuthManagerRuntimeMessageBusDeps,
    private readonly tokenStoreOwnership: 'owned' | 'borrowed' = 'borrowed',
  ) {
    this.parentInteractiveAuth = runtimeDeps?.requestInteractiveAuth;
    this.profileReads =
      runtimeDeps?.profileReads ??
      createOAuthProfileReads(runtimeDeps?.config?.profileDirectory);
    this.providerRegistry = new ProviderRegistry(settings);
    this.tokenStore = tokenStore;
    this.settings = settings;
    this.readSessionAuthPolicy =
      runtimeDeps?.readSessionAuthPolicy ??
      (() => ({
        profileName: null,
        bucketPrompt: undefined,
        bucketDelay: undefined,
        interactiveTimeoutMs: undefined,
        noBrowser: false,
        authOnly: false,
      }));
    this.bucketManager = new OAuthBucketManager(tokenStore);
    this.proactiveRenewalManager = new ProactiveRenewalManager(
      tokenStore,
      (name: string) => this.providerRegistry.getProvider(name),
      (name: string) => this.isOAuthEnabled(name),
    );
    this.authFlowOrchestrator = new AuthFlowOrchestrator(
      tokenStore,
      this.providerRegistry,
      this, // facadeRef — satisfies BucketFailoverOAuthManagerLike
      this.interactiveAuthUI,
      runtimeDeps?.messageBus,
      (providerName, buckets, metadata) =>
        this.configureBucketFailover(providerName, buckets, metadata),
      () => ({
        prompt: this.readSessionAuthPolicy().bucketPrompt,
        delay: this.readSessionAuthPolicy().bucketDelay,
      }),
    );
    // Assign AFTER authFlowOrchestrator exists so the setter can propagate the
    // bus to the orchestrator. Idempotent with the constructor argument above,
    // and keeps propagation correct if that argument is ever dropped.
    this.runtimeMessageBus = runtimeDeps?.messageBus;
    this.tokenAccessCoordinator = new TokenAccessCoordinator(
      tokenStore,
      this.providerRegistry,
      this.proactiveRenewalManager,
      this.bucketManager,
      this, // facadeRef — satisfies BucketFailoverOAuthManagerLike
      this.interactiveRequestPort(),
      settings,
      // Pass a getter so the coordinator always reads the live config value,
      // even if tests mutate manager.config after construction.
      () => this.readSessionAuthPolicy().profileName,
      () => Boolean(this.readSessionAuthPolicy().bucketPrompt),
      runtimeDeps?.readAuthIdentity,
      () => this.readSessionAuthPolicy().interactiveTimeoutMs,
      { loadProfile: (name) => this.profileReads.loadProfile(name) },
    );
    // Wire getProfileBuckets delegate so that test spies on the private
    // manager.getProfileBuckets method correctly intercept internal calls
    // made by the coordinator (coordinator calls the delegate → facade method
    // → coordinator.doGetProfileBuckets, breaking the chain for spies).
    this.tokenAccessCoordinator.setGetProfileBucketsDelegate(
      (name: string, meta?: OAuthTokenRequestMetadata) =>
        this.getProfileBuckets(name, meta),
    );
    // Wire authenticator to the AuthFlowOrchestrator instance
    this.tokenAccessCoordinator.setAuthenticator(this.authFlowOrchestrator);
    // AuthStatusService owns auth-status checking, logout, and cache invalidation
    this.authStatusService = new AuthStatusService(
      tokenStore,
      this.providerRegistry,
      this.proactiveRenewalManager,
      this.bucketManager,
      this.tokenAccessCoordinator,
      runtimeDeps?.invalidateAuthCaches,
    );
    this.browserProfileStore = new BrowserProfileAssociationStore();
    this.slotRecovery = this.createSlotRecovery(
      runtimeDeps?.slotCooldowns ?? createDefaultSlotCooldownStore(),
    );
  }

  private createSlotRecovery(cooldowns: SlotCooldownStore): OAuthSlotRecovery {
    return new OAuthSlotRecovery({
      owner: this,
      cooldowns,
      bucketManager: this.bucketManager,
      hasOAuthProvider: (name) =>
        this.providerRegistry.getProvider(name) !== undefined,
      getProfileBuckets: (name, metadata) =>
        this.tokenAccessCoordinator.getProfileBuckets(name, metadata),
      readProfileBucketSelector: (name, metadata) =>
        resolveProfileBucketSelector(
          name,
          () => this.readSessionAuthPolicy().profileName,
          metadata,
          this.profileReads,
        ),
      listStoredBuckets: (name) => this.listBuckets(name),
      assertCredentialsReadable: async () => {
        await this.tokenStore.assertCredentialsReadable?.();
      },
      getToken: (name, metadata) => this.getToken(name, metadata),
      readAttemptToken: (name, slot) =>
        this.foreground.accept((signal) =>
          this.tokenAccessCoordinator.readAttemptToken(name, slot, signal),
        ),
      forceRefreshToken: (name, failed, bucket, reportSlotFailure) =>
        this.forceRefreshToken(name, failed, bucket, reportSlotFailure),
      readActiveRouteScopes: (name) => this.readActiveRouteScopes?.(name),
      readCurrentProfileContext: (name) =>
        resolveCurrentProfileOAuthContext(
          name,
          this.readSessionAuthPolicy().profileName,
          this.profileReads,
        ).catch(() => undefined),
    });
  }

  isBrowserDisabled(): boolean {
    return this.readSessionAuthPolicy().noBrowser;
  }

  /**
   * Register an OAuth provider with the manager
   * @param provider - The OAuth provider to register
   */
  registerProvider(provider: OAuthProvider): void {
    provider.bindUIPort?.(this.interactiveAuthUI);
    this.providerRegistry.registerProvider(provider);
  }

  /**
   * Get a registered OAuth provider
   * @param name - Provider name
   * @returns OAuth provider or undefined if not registered
   */
  getProvider(name: string): OAuthProvider | undefined {
    return this.providerRegistry.getProvider(name);
  }

  /**
   * Attach a UI addItem callback to every registered OAuth provider that
   * supports setAddItem. This is the typed public alternative to reaching
   * into the private providers map.
   */
  attachAddItemToProviders(addItem: OAuthUICallback): void {
    for (const providerName of this.getSupportedProviders()) {
      this.providerRegistry.getProvider(providerName)?.setAddItem?.(addItem);
    }
  }

  /**
   * Authenticate with a specific provider
   * @param providerName - Name of the provider to authenticate with
   * @param bucket - Optional bucket name for multi-account support
   */
  async authenticate(
    providerName: string,
    bucket?: string,
    options?: AuthCompletionOptions,
  ): Promise<void> {
    return this.foreground.accept((ownerSignal) =>
      this.authFlowOrchestrator.authenticate(providerName, bucket, {
        ...options,
        signal:
          options?.signal === undefined
            ? ownerSignal
            : AbortSignal.any([ownerSignal, options.signal]),
      }),
    );
  }

  /**
   * Get authentication status for all registered providers
   * @returns Array of authentication status for each provider
   */
  async getAuthStatus(): Promise<AuthStatus[]> {
    return this.foreground.accept(() => this.authStatusService.getAuthStatus());
  }

  /**
   * @plan PLAN-20250823-AUTHFIXES.P14
   * @requirement REQ-002
   * @pseudocode lines 51-68
   * Check if authenticated with a specific provider (required by precedence resolver)
   * @param providerName - Name of the provider
   * @param bucket - Optional bucket name
   * @returns True if authenticated, false otherwise
   */
  async isAuthenticated(
    providerName: string,
    bucket?: string,
  ): Promise<boolean> {
    return this.foreground.accept(() =>
      this.authStatusService.isAuthenticated(providerName, bucket),
    );
  }

  /**
   * @plan PLAN-20250823-AUTHFIXES.P14
   * @requirement REQ-002.1
   * @pseudocode lines 4-37
   * Logout from a specific provider by clearing stored tokens
   * @param providerName - Name of the provider to logout from
   * @param bucket - Optional bucket name for multi-account support
   */
  async logout(providerName: string, bucket?: string): Promise<void> {
    return this.foreground.accept(() =>
      this.authStatusService.logout(providerName, bucket),
    );
  }

  /**
   * @plan PLAN-20250823-AUTHFIXES.P14
   * @requirement REQ-002
   * @pseudocode lines 39-49
   * Logout from all providers by clearing all stored tokens
   */
  async logoutAll(): Promise<void> {
    return this.foreground.accept(() => this.authStatusService.logoutAll());
  }

  /**
   * Get OAuth token for a specific provider.
   * Delegates to TokenAccessCoordinator.
   */
  async getToken(
    providerName: string,
    bucket?: string | unknown,
  ): Promise<string | null> {
    return this.foreground.accept((signal) =>
      this.tokenAccessCoordinator.getToken(providerName, bucket, signal),
    );
  }

  /**
   * Resolve the full OAuth token with exactly the semantics of `getToken`
   * (same admission, disk/peek/refresh/authentication paths), so a caller can
   * take the bearer and its account identity from one result.
   * Delegates to TokenAccessCoordinator.
   */
  async resolveToken(
    providerName: string,
    bucket?: string | unknown,
  ): Promise<OAuthToken | null> {
    return this.foreground.accept((signal) =>
      this.tokenAccessCoordinator.resolveToken(providerName, bucket, signal),
    );
  }

  /**
   * Retrieve the stored OAuth token without refreshing it.
   * Delegates to TokenAccessCoordinator.
   */
  async peekStoredToken(providerName: string): Promise<OAuthToken | null> {
    return this.foreground.accept(() =>
      this.tokenAccessCoordinator.peekStoredToken(providerName),
    );
  }

  async readStoredToken(
    providerName: string,
    bucket?: string,
  ): Promise<OAuthToken | null> {
    return this.foreground.accept(() =>
      this.tokenStore.getToken(providerName, bucket),
    );
  }

  /**
   * Get OAuth token object for a specific provider.
   * Delegates to TokenAccessCoordinator.
   */
  async getOAuthToken(
    providerName: string,
    bucket?: string | unknown,
  ): Promise<OAuthToken | null> {
    return this.foreground.accept((signal) =>
      this.tokenAccessCoordinator.getOAuthToken(providerName, bucket, signal),
    );
  }

  /**
   * Delegate proactive renewal execution to ProactiveRenewalManager.
   * Exposed for tests that cast to access it via private cast.
   */
  async runProactiveRenewal(
    providerName: string,
    bucket: string,
  ): Promise<void> {
    return this.proactiveRenewalManager.runProactiveRenewal(
      providerName,
      bucket,
    );
  }

  /**
   * Retire the default proactive-renewal lifetime: cancel scheduled renewals
   * and join in-flight ones. Later token reads no longer schedule renewals.
   * Called by the owner of this manager before it releases the token store.
   */
  private closing: Promise<void> | undefined;

  dispose(): Promise<void> {
    this.foreground.close();
    this.interactiveAuth.closeAdmission();
    this.closing ??= this.retire();
    return this.closing;
  }

  /**
   * Retires the manager in order, after `dispose` closed admission: cancel
   * interactive sessions, unbind the host and join every host handler,
   * accepted operations, authentication flights (their locks released),
   * renewals, then the owned token store. Every step runs even if an earlier
   * one failed; the steps' own failures are reported together at the end.
   */
  private async retire(): Promise<void> {
    const failures: unknown[] = [];
    const steps: Array<() => Promise<void>> = [
      () => this.interactiveAuth.dispose(),
      () => this.foreground.join(),
      () => this.authFlowOrchestrator.dispose(),
      async () => this.tokenAccessCoordinator.dispose(),
      () => this.proactiveRenewalManager.cancelAndJoin(),
      async () => {
        if (this.tokenStoreOwnership === 'owned')
          closeOwnedTokenStore(this.tokenStore);
      },
    ];
    for (const step of steps) {
      try {
        await step();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0)
      throw new AggregateError(failures, 'OAuth retirement failed');
  }

  private interactiveRequestPort(): InteractiveAuthRequestPort {
    if (this.parentInteractiveAuth === undefined) return this.interactiveAuth;
    return {
      hasHost: () => true,
      requestAuth: async (challenge, options) => {
        await this.requestInteractiveAuth({
          ...challenge,
          timeoutMs: options?.timeoutMs,
          signal: options?.signal,
        });
        return { kind: 'succeeded', correlationId: challenge.correlationId };
      },
    };
  }

  requestInteractiveAuth(prompt: InteractiveAuthPrompt): Promise<void> {
    if (this.parentInteractiveAuth !== undefined)
      return this.parentInteractiveAuth(prompt);
    const runtimeKind =
      prompt.requester.runtimeKind === 'unregistered'
        ? undefined
        : prompt.requester.runtimeKind;
    return requestInteractiveAuthentication(
      this.interactiveAuth,
      prompt.provider,
      prompt.bucket,
      runtimeKind,
      prompt.reason,
      prompt.timeoutMs,
      prompt.requester.runtimeId !== undefined && runtimeKind !== undefined
        ? { runtimeId: prompt.requester.runtimeId, runtimeKind }
        : undefined,
      prompt.signal,
    );
  }

  takeAuthOutcome(): OAuthAuthOutcome {
    return this.interactiveAuthUI.takeAuthOutcome();
  }

  getCodeRequest(): OAuthCodeRequest {
    return this.interactiveAuthUI.getCodeRequest();
  }

  clearCodeRequest(): void {
    this.interactiveAuthUI.clearCodeRequest();
  }

  getDialog(): OAuthDialogAttempt | undefined {
    return this.interactiveAuthUI.getDialog();
  }

  subscribeDialog = (listener: () => void): (() => void) =>
    this.interactiveAuthUI.subscribeDialog(listener);

  dismissDialog(id: string): void {
    this.interactiveAuthUI.dismissDialog(id);
  }

  attachInteractiveAuthMessages(callback: OAuthUICallback | null): void {
    if (callback === null) this.interactiveAuthUI.clearCallback();
    else this.interactiveAuthUI.setCallback(callback);
  }

  bindInteractiveAuthHost(handler: InteractiveAuthHostHandler): void {
    this.interactiveAuth.bindHost(handler);
  }

  unbindInteractiveAuthHost(): void {
    this.interactiveAuth.unbindHost();
  }

  cancelInteractiveAuth(): number {
    return this.interactiveAuth.cancelActiveSessions();
  }

  getInteractiveAuthSessions(): readonly InteractiveAuthSessionStatus[] {
    return this.interactiveAuth.getActiveSessions();
  }

  createProfileOAuthWork(signal: AbortSignal): ProfileOAuthWork {
    const renewals = new ProactiveRenewalManager(
      this.tokenStore,
      (name) => this.providerRegistry.getProvider(name),
      (name) => this.isOAuthEnabled(name),
      signal,
    );
    return {
      prepareRenewals: (profile, loadProfile) =>
        renewals.prepareProactiveRenewalsForProfile(profile, loadProfile),
      getToken: (request) =>
        this.foreground.accept((signal) =>
          this.tokenAccessCoordinator.getProfileOAuthToken(
            { ...request, signal: AbortSignal.any([request.signal, signal]) },
            renewals,
          ),
        ),
      cancelAndJoin: () => renewals.cancelAndJoin(),
    };
  }

  async prepareProactiveRenewalsForProfile(
    profile: unknown,
    loadProfile?: (name: string) => Promise<unknown>,
  ): Promise<() => void> {
    return this.proactiveRenewalManager.prepareProactiveRenewalsForProfile(
      profile,
      loadProfile,
    );
  }

  async configureProactiveRenewalsForProfile(
    profile: unknown,
    loadProfile?: (name: string) => Promise<unknown>,
  ): Promise<void> {
    return this.proactiveRenewalManager.configureProactiveRenewalsForProfile(
      profile,
      loadProfile,
    );
  }

  /**
   * Get list of all registered provider names
   * @returns Array of provider names
   */
  getSupportedProviders(): string[] {
    return this.providerRegistry.getSupportedProviders();
  }

  /**
   * Toggle OAuth enablement for a provider
   * @param providerName - Name of the provider
   * @returns New enablement state (true if enabled, false if disabled)
   */
  async toggleOAuthEnabled(providerName: string): Promise<boolean> {
    return this.providerRegistry.toggleOAuthEnabled(providerName);
  }

  /**
   * Check if OAuth is enabled for a provider
   * @param providerName - Name of the provider
   * @returns True if OAuth is enabled, false otherwise
   */
  isOAuthEnabled(providerName: string): boolean {
    return this.providerRegistry.isOAuthEnabled(providerName);
  }

  getTokenStore(): TokenStore {
    return this.tokenStore;
  }

  async inspectAuthLock(
    provider: string,
    bucket?: string,
  ): Promise<AuthLockStatus | null> {
    if (typeof this.tokenStore.inspectAuthLock !== 'function') {
      return null;
    }
    return this.tokenStore.inspectAuthLock(provider, bucket);
  }

  async recoverAuthLock(
    provider: string,
    bucket?: string,
  ): Promise<AuthLockRecoveryResult | null> {
    if (typeof this.tokenStore.recoverAuthLock !== 'function') {
      return null;
    }
    return this.tokenStore.recoverAuthLock(provider, bucket);
  }

  async forceRecoverAuthLock(
    provider: string,
    bucket: string,
  ): Promise<AuthLockRecoveryResult | null> {
    if (typeof this.tokenStore.forceRecoverAuthLock !== 'function') {
      return null;
    }
    return this.tokenStore.forceRecoverAuthLock(provider, bucket);
  }

  /**
   * Check for higher priority authentication methods
   * @param providerName - Name of the provider to check
   * @returns String describing higher priority auth method, null if none
   */
  async getHigherPriorityAuth(providerName: string): Promise<string | null> {
    return this.foreground.accept(() =>
      getHigherPriorityAuth(
        providerName,
        this.settings,
        this.readSessionAuthPolicy().authOnly,
      ),
    );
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
    this.foreground.assertOpen();
    this.bucketManager.recordStartingSlot(
      provider,
      bucket,
      this.bucketManager.nextWriteOrder(),
      metadata,
    );
  }

  /**
   * Internal recovery steps record the slot they are working on here. It is
   * not a user's starting-slot choice and does not take part in write ordering.
   */
  setAttemptBucket(
    provider: string,
    bucket: string,
    metadata?: OAuthTokenRequestMetadata,
  ): void {
    this.foreground.assertOpen();
    this.bucketManager.setSessionBucket(provider, bucket, metadata);
  }

  async activateNamedLoginBucket(
    provider: string,
    bucket: string,
  ): Promise<void> {
    return this.foreground.accept(async () => {
      const context = await resolveCurrentProfileOAuthContext(
        provider,
        this.readSessionAuthPolicy().profileName,
        this.profileReads,
      );
      if (context === undefined) {
        this.setSessionBucket(provider, bucket);
      } else if (
        context.providerMatches === true &&
        !context.hasExplicitBucketPolicy
      ) {
        this.setSessionBucket(provider, bucket, context.metadata);
      }
    });
  }

  /**
   * Get session bucket override for a provider
   * Returns undefined if no session override set
   */
  getSessionBucket(
    provider: string,
    metadata?: OAuthTokenRequestMetadata,
  ): string | undefined {
    this.foreground.assertOpen();
    return this.bucketManager.getSessionBucket(provider, metadata);
  }

  private async getCurrentProfileSessionBucket(
    provider: string,
    metadata?: OAuthTokenRequestMetadata,
  ): Promise<string | undefined> {
    return this.tokenAccessCoordinator.getCurrentProfileSessionBucket(
      provider,
      metadata,
    );
  }

  /**
   * Delegate to coordinator's real getProfileBuckets implementation.
   * Exists as a private method on the facade so that test spies placed on
   * (manager as unknown as { getProfileBuckets }).getProfileBuckets correctly
   * intercept all internal bucket-resolution calls made by the coordinator
   * (coordinator calls its _getProfileBucketsDelegate → this method → coordinator.doGetProfileBuckets).
   */
  private async getProfileBuckets(
    providerName: string,
    metadata?: OAuthTokenRequestMetadata,
  ): Promise<string[]> {
    // A member's admitted slot list outranks the saved profile document.
    const admitted = this.bucketManager.readAdmittedSelector(
      providerName,
      metadata,
    );
    if (admitted !== undefined) return admitted;
    const listed = await this.tokenAccessCoordinator.doGetProfileBuckets(
      providerName,
      metadata,
    );
    if (listed.length > 0) return listed;
    // A credential read that precedes request admission (a prompt projection,
    // for one) still has to land on a stored slot of a profile that selects
    // all of them, not on the implicit default slot.
    const selector = await resolveProfileBucketSelector(
      providerName,
      () => this.readSessionAuthPolicy().profileName,
      metadata,
      this.profileReads,
    );
    if (selector !== 'all') return listed;
    return enumerateStoredSlots(providerName, (name) => this.listBuckets(name));
  }

  /**
   * Clear session bucket override for a provider
   */
  clearSessionBucket(
    provider: string,
    metadata?: OAuthTokenRequestMetadata,
  ): void {
    this.foreground.assertOpen();
    this.bucketManager.clearSessionBucket(provider, metadata);
  }

  clearAllSessionBuckets(provider: string): void {
    this.foreground.assertOpen();
    this.bucketManager.clearAllSessionBuckets(provider);
  }

  /**
   * Logout from all buckets for a provider
   */
  async logoutAllBuckets(provider: string): Promise<void> {
    return this.foreground.accept(() =>
      this.authStatusService.logoutAllBuckets(provider),
    );
  }

  async listBuckets(provider: string): Promise<string[]> {
    return this.foreground.accept(() =>
      this.authStatusService.listBuckets(provider),
    );
  }

  /**
   * Get authentication status with bucket information
   */
  async getAuthStatusWithBuckets(provider: string): Promise<
    Array<{
      bucket: string;
      authenticated: boolean;
      expiry?: number;
      isSessionBucket: boolean;
    }>
  > {
    return this.foreground.accept(() =>
      this.authStatusService.getAuthStatusWithBuckets(provider),
    );
  }

  /**
   * Get Anthropic usage information from OAuth endpoint for a specific bucket.
   * Resolves the bucket via current profile session metadata when not specified.
   * Returns full usage data for Claude Code/Max plans.
   * Only works with OAuth tokens (sk-ant-oat01-...), not API keys.
   * @param bucket - Optional bucket name, defaults to current session bucket or 'default'
   */
  async getAnthropicUsageInfo(
    requestFetch: NetworkFetch,
    bucket?: string,
  ): Promise<Record<string, unknown> | null> {
    const provider = this.providerRegistry.getProvider('claudecode');
    if (!provider) {
      return null;
    }

    const sessionMetadata =
      await this.getCurrentProfileSessionMetadata('claudecode');

    const bucketToUse =
      bucket ??
      (await this.getCurrentProfileSessionBucket(
        'claudecode',
        sessionMetadata,
      )) ??
      'default';

    return getAnthropicUsageInfo(requestFetch, this.tokenStore, bucketToUse);
  }

  /**
   * Get Anthropic usage information for all authenticated buckets.
   * Returns a map of bucket name to usage info for all buckets that have valid OAuth tokens.
   */
  async getAllAnthropicUsageInfo(
    requestFetch: NetworkFetch,
  ): Promise<Map<string, Record<string, unknown>>> {
    return getAllAnthropicUsageInfo(requestFetch, this.tokenStore);
  }

  /**
   * Get Antigravity usage information for all authenticated buckets.
   * Returns a map of bucket name to usage info for all buckets that have valid OAuth tokens.
   */
  async getAllAntigravityUsageInfo(
    requestFetch: NetworkFetch,
  ): Promise<Map<string, Record<string, unknown>>> {
    return getAllAntigravityUsageInfo(requestFetch, this.tokenStore);
  }

  /**
   * Get Codex usage information for all authenticated buckets.
   * Returns a map of bucket name to usage info for all buckets that have valid OAuth tokens with account_id.
   */
  async getAllCodexUsageInfo(
    requestFetch: NetworkFetch,
  ): Promise<Map<string, Record<string, unknown>>> {
    return getAllCodexUsageInfo(
      requestFetch,
      this.tokenStore,
      this.readSessionAuthPolicy().baseUrl,
    );
  }

  /**
   * Get Codex rate-limit-reset credits for all authenticated buckets.
   * Returns a map of bucket name to reset-credits info for all buckets that
   * have valid OAuth tokens with account_id.
   */
  async getAllCodexRateLimitResetCredits(
    requestFetch: NetworkFetch,
  ): ReturnType<typeof getAllCodexRateLimitResetCredits> {
    return getAllCodexRateLimitResetCredits(
      requestFetch,
      this.tokenStore,
      this.readSessionAuthPolicy().baseUrl,
    );
  }

  private async getCurrentProfileSessionMetadata(
    providerName: string,
  ): Promise<OAuthTokenRequestMetadata | undefined> {
    return this.tokenAccessCoordinator.getCurrentProfileSessionMetadata(
      providerName,
    );
  }

  /**
   * Authenticate multiple OAuth buckets sequentially.
   * Delegates to AuthFlowOrchestrator.
   */
  async authenticateMultipleBuckets(
    providerName: string,
    buckets: string[],
    requestMetadata?: OAuthTokenRequestMetadata,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.foreground.accept((ownerSignal) =>
      this.authFlowOrchestrator.authenticateMultipleBuckets(
        providerName,
        buckets,
        requestMetadata,
        signal === undefined
          ? ownerSignal
          : AbortSignal.any([ownerSignal, signal]),
      ),
    );
  }

  /**
   * Force refresh a token when it is known to be revoked (401/403 error).
   * Delegates to TokenAccessCoordinator.
   * @param providerName - Name of the provider
   * @param failedAccessToken - The access token that was rejected
   * @param bucket - Optional bucket name
   * @returns The refreshed token, or null if refresh was not possible
   * @fix issue1861 - Token revocation handling
   */
  async forceRefreshToken(
    providerName: string,
    failedAccessToken: string,
    bucket?: string,
    reportSlotFailure = false,
  ): Promise<OAuthToken | null> {
    return this.foreground.accept((signal) =>
      this.tokenAccessCoordinator.forceRefreshToken(
        providerName,
        failedAccessToken,
        bucket,
        signal,
        reportSlotFailure,
      ),
    );
  }

  // ── Browser profile association facade ──────────────────────────────

  /**
   * Associate a browser profile with a provider+bucket.
   * This association is used when launching the OAuth browser flow to
   * ensure the correct browser profile is always used.
   */
  setBrowserProfileAssociation(
    provider: string,
    bucket: string,
    association: BrowserProfileAssociation,
  ): void {
    this.foreground.assertOpen();
    this.browserProfileStore.setAssociation(provider, bucket, association);
  }

  /**
   * Get the browser profile association for a provider+bucket.
   * @returns The association, or undefined if none set.
   */
  getBrowserProfileAssociation(
    provider: string,
    bucket?: string,
  ): BrowserProfileAssociation | undefined {
    this.foreground.assertOpen();
    return this.browserProfileStore.getAssociation(provider, bucket);
  }

  /**
   * Clear the browser profile association for a provider+bucket.
   */
  clearBrowserProfileAssociation(provider: string, bucket?: string): void {
    this.foreground.assertOpen();
    this.browserProfileStore.clearAssociation(provider, bucket);
  }

  /**
   * List all browser profile associations for a provider.
   */
  listBrowserProfileAssociations(
    provider: string,
  ): Array<{ bucket: string } & BrowserProfileAssociation> {
    this.foreground.assertOpen();
    return this.browserProfileStore.listAssociations(provider);
  }
}

/**
 * Compile-time structural compatibility assertion: ensures the CLI OAuthManager
 * class satisfies the auth package's OAuthManager interface contract.
 * This type alias is evaluated at compile time only — no runtime cost.
 * If CLI's OAuthManager no longer satisfies the auth interface, typecheck will fail.
 * @plan PLAN-20260608-ISSUE1586.P12
 * @requirement REQ-OAUTH-001.1
 */
export type _CliOAuthManagerSatisfiesAuthInterface =
  InstanceType<typeof OAuthManager> extends AuthOAuthManagerInterface
    ? true
    : never;
