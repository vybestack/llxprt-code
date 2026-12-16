import type { RequestMediaResolutionService } from '@vybestack/llxprt-code-core/storage/request-media-resolver.js';
import type { ProviderFileBindingStore } from '@vybestack/llxprt-code-core/runtime/providerRuntimeContext.js';
import type { ProviderKeyStorageLike } from '@vybestack/llxprt-code-storage';
import type { CredentialAuthority } from './auth/proxy/credential-store-factory.js';
import type { ModelRegistry } from '@vybestack/llxprt-code-core/models/registry.js';
import type { NetworkFetch } from '@vybestack/llxprt-code-core/utils/fetch.js';
import type { SessionSettingsOwner } from '@vybestack/llxprt-code-core/session/session-settings-owner.js';
/**
 * @license
 * Copyright 2025 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 * @plan PLAN-20250909-TOKTRACK.P08
 */

import { bindProviderMediaAndFiles } from '@vybestack/llxprt-code-core/runtime/bindProviderMediaAndFiles.js';
import { BaseProvider } from './BaseProvider.js';
import { LoadBalancingProvider } from './LoadBalancingProvider.js';
import { routeOAuthSelectionScopes } from './loadBalancing/memberOAuthBinding.js';
import type { OAuthManager } from './auth/oauth-manager.js';
import type { ProviderFileLifecycle } from './providerFilePolicy.js';
import { type IProvider, type GenerateChatOptions } from './IProvider.js';
import { type IProviderManager } from './IProviderManager.js';
import type { Config } from '@vybestack/llxprt-code-core/config/config.js';
import type { HydratedModel } from '@vybestack/llxprt-code-core/models/hydration.js';
import { captureProviderRequestDiagnostics } from '@vybestack/llxprt-code-core/runtime/providerRequestDiagnostics.js';
import { LoggingProviderWrapper } from './LoggingProviderWrapper.js';
import { RetryOrchestrator } from './RetryOrchestrator.js';
import {
  logProviderSwitch,
  logProviderCapability,
} from '@vybestack/llxprt-code-core/telemetry/loggers.js';
import {
  ProviderSwitchEvent,
  ProviderCapabilityEvent,
} from '@vybestack/llxprt-code-core/telemetry/types.js';
import type { ProviderCapabilities, ProviderComparison } from './types.js';
import type { SettingsService } from '@vybestack/llxprt-code-settings';
import type {
  ProviderRuntimeContext,
  RuntimeSettingsState,
} from '@vybestack/llxprt-code-core/runtime/providerRuntimeContext.js';
import type { RuntimeTokenizerFactory } from '@vybestack/llxprt-code-core/runtime/contracts/RuntimeTokenizerFactory.js';
import { MissingProviderRuntimeError } from './errors.js';
import { RoutingTraceStore } from './routingTrace.js';
import type { RuntimeProviderManager } from '@vybestack/llxprt-code-core';
import type { RoutingRequestSnapshot } from '@vybestack/llxprt-code-core/runtime/contracts/index.js';
import { DebugLogger } from '@vybestack/llxprt-code-core/debug/DebugLogger.js';
import {
  TokenUsageTracker,
  type CacheStatistics,
  type SessionTokenUsage,
} from './tokenUsageTracker.js';
import { ProviderCapabilitiesService } from './providerCapabilitiesService.js';
import { normalizeRuntimeInputs } from './runtimeNormalizer.js';
import { buildProviderSettingsSnapshot } from '@vybestack/llxprt-code-core/runtime/admit-model-parameters.js';
import {
  captureProviderInvocation,
  type ProviderInvocationData,
} from '@vybestack/llxprt-code-core/runtime/providerRequestContext.js';
import { resolveAvailableModels } from './modelResolver.js';

const logger = new DebugLogger('llxprt:provider:manager');

function asSettingsService(
  settingsService: RuntimeSettingsState,
): SettingsService {
  return settingsService as SettingsService;
}

function unwrapProvider(
  provider: IProvider | undefined,
): IProvider | undefined {
  while (
    provider instanceof LoggingProviderWrapper ||
    provider instanceof RetryOrchestrator
  )
    provider = provider.wrappedProvider;
  return provider;
}

/**
 * Check whether a settings value is effectively absent (null, undefined, empty,
 * false, 0, or NaN).
 */
function isBlankValue(value: unknown): boolean {
  if (value == null || value === '' || value === false || value === 0) {
    return true;
  }

  return typeof value === 'number' && Number.isNaN(value);
}

import type { ProviderRetryOperations } from '@vybestack/llxprt-code-core/runtime/contracts/ProviderRetryOperations.js';
import {
  ADMITTED_OAUTH_BINDING_KEY,
  issueAdmittedOAuthBinding,
  readAdmittedOAuthBinding,
  type BucketRequestRecovery,
} from './auth/admittedOAuthBinding.js';

export class ProviderManager implements IProviderManager {
  private retryOperationsFactory?: (
    providerName: string,
    profileId?: string,
  ) => ProviderRetryOperations & BucketRequestRecovery;

  setRetryOperationsFactory(
    factory: (
      providerName: string,
      profileId?: string,
    ) => ProviderRetryOperations & BucketRequestRecovery,
  ): void {
    this.retryOperationsFactory = factory;
  }

  bindOAuthRetryOperations(oauth: OAuthManager): void {
    this.setRetryOperationsFactory((name, profileId) =>
      oauth.composeRetryOperations(name, profileId ? { profileId } : undefined),
    );
    oauth.bindActiveRouteScopes((providerName) => {
      const active = unwrapProvider(this.getActiveProvider());
      return active instanceof LoadBalancingProvider
        ? routeOAuthSelectionScopes(
            active.getLoadBalancerConfig().subProfiles,
            providerName,
          )
        : undefined;
    });
  }

  private providers: Map<string, IProvider>;
  private config?: Config;
  private stopSettingsLifecycle?: () => void;
  private sessionSettings?: SessionSettingsOwner;
  private injectedTokenizerFactory?: RuntimeTokenizerFactory;
  /**
   * @plan PLAN-20250218-STATELESSPROVIDER.P05
   * @requirement REQ-SP-001
   * @pseudocode provider-invocation.md lines 8-15
   */
  private settingsService: SettingsService;
  private runtime?: ProviderRuntimeContext;
  private providerCapabilities: Map<string, ProviderCapabilities> = new Map();
  private readonly routingTraces = new RoutingTraceStore();
  private tokenUsageTracker: TokenUsageTracker = new TokenUsageTracker();
  private capabilitiesService: ProviderCapabilitiesService;
  private aliasRefresher?: () => void;
  private providerKeyStorage?: ProviderKeyStorageLike;
  private closeProviderKeyStorage?: () => void;

  bindProviderKeyStorage(
    storage: ProviderKeyStorageLike,
    close?: () => void,
  ): void {
    this.providerKeyStorage = storage;
    this.closeProviderKeyStorage = close;
  }

  peekProviderKeyStorage(): ProviderKeyStorageLike | undefined {
    return this.providerKeyStorage;
  }

  getProviderKeys(): ProviderKeyStorageLike {
    if (!this.providerKeyStorage)
      throw new Error(
        'Provider key storage requires an explicit credential owner',
      );
    return this.providerKeyStorage;
  }

  registerAliasRefresher(refresh: () => void): void {
    this.aliasRefresher = refresh;
  }

  refreshAliases(): void {
    if (!this.aliasRefresher) {
      throw new Error(
        'Alias refresh requires an initialized provider manager.',
      );
    }
    this.aliasRefresher();
  }

  constructor(
    private readonly mediaResolver: RequestMediaResolutionService | undefined,
    private readonly requestMediaBudgetBytes: number | undefined,
    private readonly providerFileBindings: ProviderFileBindingStore | undefined,
    private readonly providerFileLifecycle: ProviderFileLifecycle | undefined,
    settingsService?: RuntimeSettingsState,
    config?: Config,
    runtime?: ProviderRuntimeContext,
    credentialAuthority?: Pick<CredentialAuthority, 'createProviderKeyStorage'>,
    sessionSettings?: SessionSettingsOwner,
  ) {
    this.providers = new Map<string, IProvider>();
    this.settingsService = this.resolveInit(settingsService);
    this.config = config;
    this.runtime = runtime;
    this.sessionSettings = sessionSettings;
    this.bindSettingsLifecycle();
    this.capabilitiesService = new ProviderCapabilitiesService(
      this.providerCapabilities,
    );
    if (credentialAuthority) {
      const storage = credentialAuthority.createProviderKeyStorage();
      this.bindProviderKeyStorage(storage, () => storage.close());
    }
  }

  /**
   * @plan PLAN-20250218-STATELESSPROVIDER.P05
   * @requirement REQ-SP-001
   * @pseudocode provider-invocation.md lines 8-15
   * @plan:PLAN-20251018-STATELESSPROVIDER2.P03
   * @requirement:REQ-SP2-002
   * @pseudocode multi-runtime-baseline.md lines 3-4
   */
  private resolveInit(settingsService?: RuntimeSettingsState): SettingsService {
    if (!settingsService) {
      throw new MissingProviderRuntimeError({
        providerKey: 'ProviderManager',
        missingFields: ['settings'],
        requirement: 'REQ-SP2-002',
        stage: 'ProviderManager.constructor',
        message:
          'ProviderManager requires separately selected settings; ' +
          'it does not read ambient global runtime state (issue #2300).',
      });
    }

    return asSettingsService(settingsService);
  }

  buildEphemeralsSnapshot(
    settingsService: SettingsService,
    providerName: string,
  ): Record<string, unknown> {
    return buildProviderSettingsSnapshot(
      settingsService.getAllGlobalSettings(),
      settingsService.getProviderSettings(providerName),
      providerName,
    );
  }

  private requireSessionSettings(): SessionSettingsOwner {
    const owner = this.sessionSettings;
    if (owner === undefined)
      throw new Error('Provider diagnostics require selected session settings');
    return owner;
  }

  private bindSettingsLifecycle(): void {
    this.stopSettingsLifecycle?.();
    const invalidate = (key: string): void => {
      if (
        ![
          'auth-key',
          'auth-keyfile',
          'base-url',
          'socket-timeout',
          'socket-keepalive',
          'socket-nodelay',
          'streaming',
        ].includes(key)
      )
        return;
      const provider = unwrapProvider(this.getActiveProvider());
      if (provider === undefined) return;
      if (
        'clearClientCache' in provider &&
        typeof provider.clearClientCache === 'function'
      )
        provider.clearClientCache();
      provider.clearAuthCache?.();
    };
    const owner = this.sessionSettings;
    if (owner !== undefined) {
      const releaseSettings = owner.subscribeProviderSettings(invalidate);
      const releaseTelemetry = owner.onTelemetrySettingsChange(() =>
        this.updateProviderWrapping(),
      );
      this.stopSettingsLifecycle = () => {
        const failures: unknown[] = [];
        for (const release of [releaseSettings, releaseTelemetry]) {
          try {
            release();
          } catch (error) {
            failures.push(error);
          }
        }
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1)
          throw new AggregateError(
            failures,
            'Provider settings release failed',
          );
      };
    }
  }

  dispose(): void {
    const release = this.stopSettingsLifecycle;
    this.stopSettingsLifecycle = undefined;
    release?.();
    const close = this.closeProviderKeyStorage;
    this.closeProviderKeyStorage = undefined;
    close?.();
  }

  setConfig(config: Config): void {
    this.config = config;
    this.updateProviderWrapping();
  }

  /**
   * Replaces the active provider runtime context. Used by the isolated-runtime
   * activation flow to install a scoped settings-backed runtime onto the
   * manager without reaching into private state.
   *
   * @plan PLAN-20250218-STATELESSPROVIDER.P05
   * @requirement REQ-SP4-004
   */
  setRuntimeContext(
    runtime: ProviderRuntimeContext,
    sessionSettings: SessionSettingsOwner | undefined,
    settingsService: RuntimeSettingsState,
    config: Config | undefined,
  ): void {
    const currentActiveProvider = this.getActiveProviderName();
    this.runtime = runtime;
    this.sessionSettings = sessionSettings;
    this.stopSettingsLifecycle?.();
    this.settingsService = asSettingsService(settingsService);
    this.bindSettingsLifecycle();
    this.config = config;
    if (
      currentActiveProvider &&
      this.providers.has(currentActiveProvider) &&
      isBlankValue(this.settingsService.get('activeProvider'))
    ) {
      this.settingsService.set('activeProvider', currentActiveProvider);
    }
    this.updateProviderWrapping();
  }

  /**
   * @plan PLAN-20251018-STATELESSPROVIDER2.P06
   * @plan PLAN-20260128issue808
   * @requirement REQ-SP2-001
   * @pseudocode base-provider-call-contract.md lines 3-5
   */
  private updateProviderWrapping(): void {
    logger.debug(
      () =>
        `[provider-manager] updateProviderWrapping invoked (providerCount=${this.providers.size}, hasConfig=${Boolean(this.config)})`,
    );
    // Re-wrap all providers (ALWAYS wrap for token tracking)
    const providers = new Map(this.providers);

    for (const [name, provider] of providers) {
      // Fully unwrap to get the base provider
      let baseProvider = provider;
      while (
        'wrappedProvider' in baseProvider &&
        baseProvider.wrappedProvider !== undefined &&
        baseProvider.wrappedProvider !== null
      ) {
        baseProvider = baseProvider.wrappedProvider as IProvider;
      }

      if (baseProvider instanceof BaseProvider)
        baseProvider = baseProvider.bindOwnerAuthentication(
          this.settingsService,
          () => this.fetchNetwork,
          this.providerKeyStorage,
        );
      this.syncProviderRuntime(baseProvider);

      // Apply wrapping order (inner to outer):
      // 1. RetryOrchestrator (retry, backoff, bucket failover)
      // 2. LoggingProviderWrapper (token tracking, telemetry)
      let finalProvider: IProvider = baseProvider;

      // First wrap with RetryOrchestrator
      finalProvider = new RetryOrchestrator(
        finalProvider,
        undefined,
        this.routingTraces,
      );

      // Then wrap with LoggingProviderWrapper if config is available
      if (this.config) {
        const ownerConfig = this.config;
        finalProvider = new LoggingProviderWrapper(
          finalProvider,
          ownerConfig,
          undefined,
          () =>
            captureProviderRequestDiagnostics(
              ownerConfig,
              this.requireSessionSettings(),
              (name, usage) => this.accumulateSessionTokens(name, usage),
            ),
        );
      }

      this.syncProviderRuntime(finalProvider);
      this.providers.set(name, this.bindRequestProvider(finalProvider));
    }
  }

  /**
   * @plan PLAN-20250218-STATELESSPROVIDER.P05
   * @requirement REQ-SP-001
   * @pseudocode provider-invocation.md lines 8-15
   * @plan:PLAN-20251023-STATELESS-HARDENING.P05
   * @requirement:REQ-SP4-001
   * @pseudocode provider-runtime-handling.md lines 10-15
   */
  private syncProviderRuntime(provider: IProvider): void {
    const runtimeAware = provider as IProvider & {
      setRuntimeSettingsService?: (settingsService: SettingsService) => void;
      setConfig?: (config: Config) => void;
      setInvocationDataReader?: (
        reader: (providerName: string) => ProviderInvocationData,
      ) => void;
      setRuntimeKindReader?: (
        reader: () => ProviderRuntimeContext['runtimeKind'],
      ) => void;
      setOptionsNormalizer?: (
        normalizer: (
          options: GenerateChatOptions,
          providerName: string,
        ) => GenerateChatOptions,
      ) => void;
    };
    runtimeAware.setRuntimeSettingsService?.(this.settingsService);
    if (this.config && runtimeAware.setConfig) {
      runtimeAware.setConfig(this.config);
    }
    runtimeAware.setInvocationDataReader?.((providerName) =>
      this.snapshotInvocationData(
        'ProviderManager.syncProviderRuntime',
        providerName,
      ),
    );
    runtimeAware.setRuntimeKindReader?.(() => this.runtime?.runtimeKind);
    if (
      runtimeAware.setOptionsNormalizer &&
      typeof runtimeAware.setOptionsNormalizer === 'function'
    ) {
      runtimeAware.setOptionsNormalizer((options, providerName) =>
        this.normalizeRuntimeInputs(options, providerName),
      );
    }
  }

  getAuthIdentity(): Pick<ProviderRuntimeContext, 'runtimeId' | 'runtimeKind'> {
    return {
      runtimeId: this.runtime?.runtimeId,
      runtimeKind: this.runtime?.runtimeKind,
    };
  }

  /**
   * @plan:PLAN-20251023-STATELESS-HARDENING.P05
   * @requirement:REQ-SP4-001
   * @pseudocode provider-runtime-handling.md lines 10-15
   */
  private snapshotInvocationData(
    source: string,
    providerName: string,
  ): ProviderInvocationData {
    const baseRuntime = this.runtime;
    const baseMetadata = baseRuntime?.metadata ?? {};
    const callMetadata: Record<string, unknown> = {
      ...baseMetadata,
      source,
      requirement: 'REQ-SP4-001',
      generatedAt: new Date().toISOString(),
    };

    const baseId = baseRuntime?.runtimeId;
    const callRuntimeId =
      typeof baseId === 'string' && baseId.trim() !== ''
        ? `${baseId}:${Math.random().toString(36).slice(2, 10)}`
        : `provider-manager:${source}:${Date.now().toString(36)}`;

    return {
      runtimeId: callRuntimeId,
      metadata: callMetadata,
      globalSettings: this.settingsService.getAllGlobalSettings(),
      providerSettings: this.settingsService.getProviderSettings(providerName),
      fetch: this.fetchNetwork,
    };
  }

  /**
   * @plan:PLAN-20251023-STATELESS-HARDENING.P08
   * @requirement:REQ-SP4-002
   * @requirement:REQ-SP4-003
   * @requirement:REQ-SP4-004
   * @requirement:REQ-SP4-005
   * @pseudocode provider-runtime-handling.md lines 10-16
   *
   * Normalize runtime inputs per call - no stored settings/config fallbacks.
   */
  private appliedOAuthProfile?: NonNullable<
    Parameters<NonNullable<RuntimeProviderManager['setAppliedOAuthProfile']>>[0]
  >;

  setAppliedOAuthProfile(profile: typeof this.appliedOAuthProfile): void {
    this.appliedOAuthProfile =
      profile === undefined
        ? undefined
        : {
            ...profile,
            selector:
              profile.selector === 'all'
                ? 'all'
                : Object.freeze([...profile.selector]),
          };
  }

  private bindAppliedOAuth(
    options: GenerateChatOptions,
    providerName: string,
  ): GenerateChatOptions {
    const profile = this.appliedOAuthProfile;
    if (
      profile === undefined ||
      profile.providerName !== providerName ||
      profile.profileName !== this.settingsService.getCurrentProfileName()
    )
      return options;
    if (
      options.metadata?.loadBalancerDelegate === true ||
      readAdmittedOAuthBinding(options.metadata) !== undefined
    )
      return options;
    const memberName = profile.profileName ?? '';
    const binding = issueAdmittedOAuthBinding({
      providerName,
      memberName,
      revision: profile,
      selector:
        profile.selector === 'all'
          ? { kind: 'all' }
          : { kind: 'ordered', slots: profile.selector },
      sameSlotAttempts: 2,
      retryDelayMs: 0,
      assertCurrent: () => {
        if (this.appliedOAuthProfile !== profile)
          throw new Error('Applied OAuth profile changed during request');
      },
    });
    return {
      ...options,
      metadata: {
        ...options.metadata,
        [ADMITTED_OAUTH_BINDING_KEY]: binding,
        authIntent: 'oauth',
        profileId: memberName,
      },
    };
  }

  normalizeRuntimeInputs(
    rawOptions: GenerateChatOptions,
    providerName?: string,
  ): GenerateChatOptions {
    return normalizeRuntimeInputs(
      rawOptions,
      {
        getActiveProviderName: () => this.getActiveProviderName(),
        getProvider: (name) => this.providers.get(name),
        composeRetryOperations: this.retryOperationsFactory,
        admitRequest: (options, name) => {
          const owner = this.runtime;
          return {
            ...this.bindAppliedOAuth(options, name),
            runtimeKind: options.runtimeKind ?? owner?.runtimeKind,
            userMemory: options.userMemory,
            invocation:
              options.invocation ??
              captureProviderInvocation(
                {
                  runtimeId: owner?.runtimeId,
                  metadata: owner?.metadata,
                  globalSettings: this.settingsService.getAllGlobalSettings(),
                  providerSettings:
                    this.settingsService.getProviderSettings(name),
                  fetch: this.fetchNetwork,
                },
                name,
                options.modelParameters,
              ),
          };
        },
      },
      providerName,
    );
  }

  /**
   * @plan PLAN-20251018-STATELESSPROVIDER2.P06
   * @plan PLAN-20260128issue808
   * @requirement REQ-SP2-001
   * @pseudocode base-provider-call-contract.md lines 3-5
   */
  private requestFetch: NetworkFetch | undefined;

  readonly fetchNetwork: NetworkFetch = (input, init, options) => {
    if (this.requestFetch === undefined) {
      throw new Error('Provider request requires the owner transport');
    }
    return this.requestFetch(input, init, options);
  };

  private modelRegistry?: ModelRegistry;

  bindModelRegistry(registry: ModelRegistry): void {
    this.modelRegistry = registry;
  }

  bindNetworkFetch(requestFetch: NetworkFetch): void {
    this.requestFetch = requestFetch;
  }

  registerProvider(provider: IProvider): void {
    if (provider instanceof BaseProvider)
      provider = provider.bindOwnerAuthentication(
        this.settingsService,
        () => this.fetchNetwork,
        this.providerKeyStorage,
      );
    this.syncProviderRuntime(provider);

    // Wrapping order (inner to outer):
    // 1. Raw provider (fast-fail on errors)
    // 2. RetryOrchestrator (retry, backoff, bucket failover)
    // 3. LoggingProviderWrapper (token tracking, telemetry)

    let finalProvider: IProvider = provider;

    // First wrap with RetryOrchestrator for centralized retry/failover
    finalProvider = new RetryOrchestrator(
      finalProvider,
      undefined,
      this.routingTraces,
    );

    // Then wrap with LoggingProviderWrapper for token tracking
    if (this.config) {
      const ownerConfig = this.config;
      finalProvider = new LoggingProviderWrapper(
        finalProvider,
        ownerConfig,
        undefined,
        () =>
          captureProviderRequestDiagnostics(
            ownerConfig,
            this.requireSessionSettings(),
            (name, usage) => this.accumulateSessionTokens(name, usage),
          ),
      );
    }

    this.syncProviderRuntime(finalProvider);

    this.providers.set(provider.name, this.bindRequestProvider(finalProvider));

    // Capture provider capabilities
    const capabilities = this.capabilitiesService.captureProviderCapabilities(
      provider,
      this.settingsService,
      this.config,
    );
    this.providerCapabilities.set(provider.name, capabilities);

    // Log provider capability information if logging enabled
    if (
      this.sessionSettings?.readConversationLoggingEnabled() === true &&
      this.config !== undefined
    ) {
      const context = this.capabilitiesService.createProviderContext(
        provider,
        capabilities,
        this.settingsService,
        this.config,
      );
      logProviderCapability(
        this.config,
        new ProviderCapabilityEvent(provider.name, capabilities, context),
        this.requireSessionSettings().telemetry,
      );
    }
  }

  /**
   * @plan PLAN-20251018-STATELESSPROVIDER2.P06
   * @requirement REQ-SP2-001
   * @pseudocode base-provider-call-contract.md lines 3-5
   */
  setActiveProvider(name: string): void {
    if (!this.providers.has(name)) {
      throw new Error(`Provider '${name}' not found`);
    }

    // Store reference to the current active provider before switching
    const previousProviderName =
      (this.settingsService.get('activeProvider') as string) || '';

    // Only clear state from the provider we're switching FROM
    if (previousProviderName && previousProviderName !== name) {
      const previousProvider = this.providers.get(previousProviderName);
      if (previousProvider && 'clearState' in previousProvider) {
        const candidate = previousProvider as { clearState?: () => void };
        candidate.clearState?.();
      }
    }

    // Log provider switch if conversation logging enabled
    if (
      this.config !== undefined &&
      this.sessionSettings?.readConversationLoggingEnabled() === true &&
      previousProviderName &&
      previousProviderName !== name
    ) {
      logProviderSwitch(
        this.config,
        new ProviderSwitchEvent(
          previousProviderName,
          name,
          this.generateConversationId(),
          this.capabilitiesService.isContextPreserved(
            previousProviderName,
            name,
          ),
        ),
        this.requireSessionSettings().telemetry,
      );
    }

    // Update SettingsService as the single source of truth
    this.settingsService.set('activeProvider', name);
  }

  checkpointProviderRegistry(): () => void {
    const providers = new Map(this.providers);
    return () => {
      this.providers = new Map(providers);
    };
  }

  clearActiveProvider(): void {
    this.settingsService.set('activeProvider', '');
  }

  getActiveProvider(): IProvider | undefined {
    const activeProviderName = this.resolveActiveProviderName();

    if (activeProviderName === undefined) {
      return undefined;
    }

    return this.providers.get(activeProviderName);
  }

  async getAvailableModels(providerName?: string): Promise<HydratedModel[]> {
    let provider: IProvider | undefined;

    if (providerName) {
      provider = this.providers.get(providerName);
      if (!provider) {
        throw new Error(`Provider '${providerName}' not found`);
      }
    } else {
      provider = this.getActiveProvider();
      if (!provider) {
        throw new Error('No active provider set');
      }
    }

    if (this.modelRegistry === undefined)
      throw new Error('Model listing requires an owning root registry');
    return resolveAvailableModels(this.modelRegistry, provider);
  }

  listProviders(): string[] {
    const names = Array.from(this.providers.keys());
    const priorityOrder = ['anthropic', 'gemini', 'openai', 'openai-responses'];
    const prioritized = priorityOrder.filter((name) => names.includes(name));
    const remaining = names
      .filter((name) => !priorityOrder.includes(name))
      .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
    return [...prioritized, ...remaining];
  }

  /**
   * Get a provider by name (for OAuth manager)
   */
  getProviderByName(name: string): IProvider | undefined {
    return this.providers.get(name);
  }

  readonly beginRoutingTrace: RoutingTraceStore['begin'] = (input) =>
    this.routingTraces.begin(input);

  /** Redacted trace of this manager's recent routed requests, oldest first. */
  readRoutingRequests(): readonly RoutingRequestSnapshot[] {
    return this.routingTraces.snapshot();
  }

  private bindRequestProvider(provider: IProvider): IProvider {
    return bindProviderMediaAndFiles(
      provider,
      this.mediaResolver,
      this.requestMediaBudgetBytes,
      this.providerFileBindings,
      this.providerFileLifecycle,
      this.config?.getTargetDir(),
    );
  }

  setTokenizerFactory(factory: RuntimeTokenizerFactory | undefined): void {
    this.injectedTokenizerFactory = factory;
  }

  getTokenizerFactory(): RuntimeTokenizerFactory | undefined {
    return this.injectedTokenizerFactory;
  }

  getActiveProviderName(): string | undefined {
    return this.resolveActiveProviderName();
  }

  /**
   * Reads the stored activeProvider name, trims it, and returns undefined
   * when it is blank. Whitespace-only stored values are treated as absent so
   * callers always see a clean name or nothing.
   */
  private resolveActiveProviderName(): string | undefined {
    const raw = (this.settingsService.get('activeProvider') as string) || '';
    const trimmed = raw.trim();
    return trimmed === '' ? undefined : trimmed;
  }

  hasActiveProvider(): boolean {
    const activeProviderName = this.resolveActiveProviderName();
    return (
      activeProviderName !== undefined && this.providers.has(activeProviderName)
    );
  }

  private generateConversationId(): string {
    return `conv_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }

  /**
   * Accumulate token usage for the current session
   */
  accumulateSessionTokens(
    providerName: string,
    usage: {
      input: number;
      output: number;
      cache: number;
      tool: number;
      thought: number;
      cacheReads?: number;
      cacheWrites?: number | null;
    },
  ): void {
    this.tokenUsageTracker.accumulateSessionTokens(providerName, usage);
  }

  /**
   * Reset session token usage counters
   */
  resetSessionTokenUsage(): void {
    this.tokenUsageTracker.resetSessionTokenUsage();
  }

  /**
   * Get current session token usage
   */
  getSessionTokenUsage(): SessionTokenUsage {
    return this.tokenUsageTracker.getSessionTokenUsage();
  }

  /**
   * Track cache read/write statistics from a request
   * @param cacheReads - Number of tokens read from cache
   * @param cacheWrites - Number of tokens written to cache, or null if provider doesn't report this
   */
  trackCacheUsage(cacheReads: number, cacheWrites: number | null): void {
    this.tokenUsageTracker.trackCacheUsage(cacheReads, cacheWrites);
  }

  /**
   * Get cache statistics
   */
  getCacheStatistics(): CacheStatistics {
    return this.tokenUsageTracker.getCacheStatistics();
  }

  /**
   * Get performance metrics for the active provider
   * @plan PLAN-20250909-TOKTRACK
   */
  getProviderMetrics(providerName?: string) {
    const name = providerName ?? this.getActiveProviderName();
    if (!name) return null;

    const provider = this.providers.get(name);
    if (!provider) return null;

    // Check if provider has getPerformanceMetrics method (LoggingProviderWrapper)
    if (
      'getPerformanceMetrics' in provider &&
      typeof provider.getPerformanceMetrics === 'function'
    ) {
      return provider.getPerformanceMetrics();
    }

    // Return default metrics if provider doesn't support performance tracking
    return {
      tokensPerMinute: 0,
      throttleWaitTimeMs: 0,
      totalTokens: 0,
      totalRequests: 0,
    };
  }

  resetConversationContext(): void {
    // Conversation ID is now managed by the logging system
  }

  getProviderCapabilities(
    providerName?: string,
  ): ProviderCapabilities | undefined {
    const name =
      providerName ?? (this.settingsService.get('activeProvider') as string);
    return this.providerCapabilities.get(name);
  }

  /* @plan:PLAN-20251023-STATELESS-HARDENING.P06 */
  /* @requirement:REQ-SP4-004 */
  prepareStatelessProviderInvocation(): void {
    const stage = 'ProviderManager.prepareStatelessProviderInvocation';
    const runtimeContext = this.runtime;

    if (!runtimeContext) {
      throw new MissingProviderRuntimeError({
        providerKey: 'ProviderManager',
        missingFields: ['runtime'],
        requirement: 'REQ-SP4-004',
        stage,
        metadata: {
          hint: 'Register CLI runtime context before invoking providers.',
        },
      });
    }

    if (!this.config) {
      throw new MissingProviderRuntimeError({
        providerKey: 'ProviderManager',
        missingFields: ['config'],
        requirement: 'REQ-SP4-004',
        stage,
        metadata: {
          runtimeId: runtimeContext.runtimeId,
          hint: 'ProviderManager requires Config before stateless invocation.',
        },
      });
    }

    const statelessMetadata: Record<string, unknown> = {
      ...(runtimeContext.metadata ?? {}),
      statelessHardening: 'strict',
      statelessProviderMode: 'strict',
      statelessGuards: true,
      statelessMode: 'strict',
      requirement: 'REQ-SP4-004',
      source: stage,
      preparedAt: new Date().toISOString(),
    };

    this.runtime = {
      ...runtimeContext,
      metadata: statelessMetadata,
    };

    for (const provider of this.providers.values()) {
      this.attachStatelessRuntimeMetadata(provider, statelessMetadata);
    }
  }

  private attachStatelessRuntimeMetadata(
    provider: IProvider,
    metadata: Record<string, unknown>,
  ): void {
    const statelessAware = provider as IProvider & {
      attachStatelessRuntimeMetadata?: (
        metadata: Record<string, unknown>,
      ) => void;
      wrappedProvider?: IProvider;
    };

    statelessAware.attachStatelessRuntimeMetadata?.(metadata);

    if (statelessAware.wrappedProvider) {
      this.attachStatelessRuntimeMetadata(
        statelessAware.wrappedProvider,
        metadata,
      );
    }
  }

  compareProviders(provider1: string, provider2: string): ProviderComparison {
    return this.capabilitiesService.compareProviders(provider1, provider2);
  }
}
