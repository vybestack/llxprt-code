import type { InteractiveAuthPromptOperation } from '@vybestack/llxprt-code-core/runtime/contracts/InteractiveAuthPrompt.js';
/**
 * @license
 * Copyright 2025 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { OAuthProfileReads } from './oauth-profile-reads.js';
import type { SlotCooldownStore } from './oauthSlotCooldowns.js';
import type { ProviderRuntimeContext } from '@vybestack/llxprt-code-core/runtime/providerRuntimeContext.js';
import type { Config } from '@vybestack/llxprt-code-core/config/config.js';
import type { MessageBus } from '@vybestack/llxprt-code-core/confirmation-bus/message-bus.js';

// @plan:PLAN-20260608-ISSUE1586.P15
// @requirement:REQ-API-001.2
// Re-export auth types from @vybestack/llxprt-code-auth
import type {
  OAuthToken,
  OAuthTokenRequestMetadata,
  TokenStore,
  OAuthUICallback,
  OAuthProviderUIPort,
} from '@vybestack/llxprt-code-auth';

export type {
  OAuthToken,
  AuthStatus,
  TokenStore,
  OAuthTokenRequestMetadata,
  OAuthUICallback,
} from '@vybestack/llxprt-code-auth';

export { KeyringTokenStore } from '@vybestack/llxprt-code-auth';

/**
 * Runtime dependencies for OAuthManager that include MessageBus integration.
 * These are injected at runtime from the session composition root.
 */
export interface SessionAuthPolicy {
  readonly baseUrl?: string;
  readonly profileName: string | null;
  readonly bucketPrompt: unknown;
  readonly bucketDelay: unknown;
  readonly interactiveTimeoutMs: unknown;
  readonly noBrowser: boolean;
  readonly authOnly: boolean;
}

export interface OAuthManagerRuntimeMessageBusDeps {
  readonly requestInteractiveAuth?: InteractiveAuthPromptOperation;
  readonly profileReads?: OAuthProfileReads;
  readSessionAuthPolicy?: () => SessionAuthPolicy;
  messageBus?: MessageBus;
  config?: Config;
  invalidateAuthCaches?: (providerName: string) => void;
  /** Where quota cooldowns are shared; defaults to the machine-wide file. */
  slotCooldowns?: SlotCooldownStore;
  readAuthIdentity?: () => Pick<
    ProviderRuntimeContext,
    'runtimeId' | 'runtimeKind'
  >;
}

/**
 * Interface for OAuth provider abstraction.
 * Each provider (e.g., Anthropic, Gemini, Codex) implements this interface.
 */
export interface OAuthProvider {
  /** Provider name (e.g., 'gemini', 'anthropic') */
  name: string;

  /**
   * Initiate OAuth authentication flow.
   * This starts the device flow or opens browser for auth.
   * @plan PLAN-20260827-ISSUE2562.P02
   * @requirement REQ-2562-2
   * @returns The OAuth token obtained from the authentication flow
   */
  initiateAuth(signal?: AbortSignal): Promise<OAuthToken>;

  /**
   * Get current OAuth token for this provider.
   * @returns OAuth token if available, null otherwise
   */
  getToken(): Promise<OAuthToken | null>;

  /**
   * Refresh a specific token (bucket-aware via the passed token).
   * Implementations must NOT persist; OAuthManager owns persistence.
   * @returns Refreshed token or null if refresh failed
   */
  refreshToken(
    currentToken: OAuthToken,
    signal?: AbortSignal,
  ): Promise<OAuthToken | null>;

  /**
   * Optional provider-side logout/revoke for a specific token.
   * OAuthManager always clears local storage for the selected bucket.
   */
  logout?(token?: OAuthToken): Promise<void>;

  /**
   * Optional method to check authentication status independently of the token store.
   * This is intended for providers that manage authentication externally
   * (e.g., Gemini's LOGIN_WITH_GOOGLE) where the manager's token-store/expiry
   * check is not the source of truth.
   *
   * Contract constraint: This method is ONLY consulted when isOAuthEnabled(providerName)
   * is true. Providers that use the standard token-store flow should NOT implement
   * this method — their auth status is correctly determined by the default
   * token-store + expiry check.
   *
   * @returns true if the provider can confirm authentication status, false otherwise
   */
  isAuthenticated?(): Promise<boolean>;

  /**
   * Optional UI callback for emitting OAuth events (e.g. history item creation).
   * Concrete providers (gemini, anthropic, codex) implement this so the
   * composition root can attach the CLI's history callback without reaching
   * into the manager's private provider registry.
   */
  setAddItem?(callback: OAuthUICallback): void;

  /**
   * Optional. The registering manager hands the provider the dialog state it
   * owns, so a login only ever touches the dialog of the manager it runs in.
   */
  bindUIPort?(port: OAuthProviderUIPort): void;

  /**
   * Optional method to set the authentication context (e.g. the bucket name)
   * before {@link initiateAuth} is called. This allows providers to know
   * which bucket they are authenticating for, so they can look up the
   * correct browser profile association for the OAuth browser launch.
   */
  setAuthContext?(ctx: { bucket?: string; attemptId?: string }): void;
}

/**
 * Interface for triggering authentication flows from the token access layer.
 * Implemented by AuthFlowOrchestrator (Phase 6); injected into TokenAccessCoordinator
 * via setAuthenticator() to avoid a module import cycle.
 */
export interface ProfileOAuthWork {
  prepareRenewals(
    profile: unknown,
    loadProfile: (name: string) => Promise<unknown>,
  ): Promise<() => void>;
  getToken(request: ProfileOAuthRequest): Promise<OAuthToken | null>;
  cancelAndJoin(): Promise<void>;
}

export interface ProfileOAuthRequest {
  readonly providerName: string;
  readonly profileName?: string;
  readonly buckets: readonly string[];
  readonly signal: AbortSignal;
}

export interface AuthCompletionOptions {
  signalAuthCompletion?: boolean;
  signal?: AbortSignal;
}

export interface AuthenticatorInterface {
  authenticate(
    providerName: string,
    bucket?: string,
    options?: AuthCompletionOptions,
  ): Promise<void>;
  authenticateMultipleBuckets(
    providerName: string,
    buckets: string[],
    requestMetadata?: OAuthTokenRequestMetadata,
  ): Promise<void>;
}

/**
 * Narrow interface for the subset of OAuthManager that BucketFailoverHandlerImpl
 * needs. Both TokenAccessCoordinator and AuthFlowOrchestrator receive a reference
 * satisfying this interface (the OAuthManager facade itself).
 */
export interface BucketFailoverOAuthManagerLike {
  getSessionBucket(
    provider: string,
    metadata?: OAuthTokenRequestMetadata,
  ): string | undefined;
  setSessionBucket(
    provider: string,
    bucket: string,
    metadata?: OAuthTokenRequestMetadata,
  ): void;
  /**
   * Records the slot an internal recovery step is working on. Unlike
   * setSessionBucket it is not a user's starting-slot choice and is not
   * ordered against one; owners without it treat every write as a session set.
   */
  setAttemptBucket?(
    provider: string,
    bucket: string,
    metadata?: OAuthTokenRequestMetadata,
  ): void;
  getOAuthToken(
    providerName: string,
    bucket?: string,
  ): Promise<OAuthToken | null>;
  authenticate(
    providerName: string,
    bucket?: string,
    options?: AuthCompletionOptions,
  ): Promise<void>;
  authenticateMultipleBuckets(
    providerName: string,
    buckets: string[],
    requestMetadata?: OAuthTokenRequestMetadata,
    signal?: AbortSignal,
  ): Promise<void>;
  getTokenStore(): TokenStore;
  /**
   * Force refresh a token when it is known to be revoked (401/403 error).
   * @fix issue1861 - Token revocation handling
   */
  forceRefreshToken(
    providerName: string,
    failedAccessToken: string,
    bucket?: string,
  ): Promise<OAuthToken | null>;
}
