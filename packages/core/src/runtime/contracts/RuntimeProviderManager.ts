import type { SessionSettingsOwner } from '../../session/session-settings-owner.js';
import type { ProviderKeyStorageLike } from '@vybestack/llxprt-code-storage';
import type { ModelRegistry } from '../../models/registry.js';
/**
 * @license
 * Copyright 2025 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Core-owned structural contract for what core needs from a provider manager.
 *
 * This contract describes only the methods that core runtime and config consume.
 * Provider package's ProviderManager satisfies this structurally without importing it.
 *
 * @plan:PLAN-20260603-ISSUE1584.P03
 * @requirement:REQ-DEP-001
 * @pseudocode component-boundaries.md C-CB-05, lines 50-54
 */

import type { ProviderRetryOperations } from './ProviderRetryOperations.js';
import type { RuntimeTokenizerFactory } from './RuntimeTokenizerFactory.js';
import type { RuntimeProvider } from './RuntimeProvider.js';
import type { RoutingRequestSnapshot } from './RoutingRequestDiagnostics.js';
import type { RuntimeModel } from './RuntimeModel.js';
import type { Config } from '../../config/config.js';
import type { NetworkFetch } from '../../utils/fetch.js';
import type {
  ProviderRuntimeContext,
  RuntimeSettingsState,
} from '../providerRuntimeContext.js';

export interface RuntimeProviderMetrics {
  [key: string]: unknown;
}

export interface RuntimeSessionTokenUsage {
  input: number;
  output: number;
  cache: number;
  tool: number;
  thought: number;
  total: number;
}

/**
 * Core-owned structural provider manager contract.
 *
 * Covers only methods that core config and runtime consume:
 * - getActiveProvider / getActiveProviderName / setActiveProvider
 * - getAvailableModels
 * - listProviders
 *
 * CLI constructs the concrete ProviderManager from the providers package
 * and passes it into core through this contract.
 *
 * @plan:PLAN-20260603-ISSUE1584.P03
 * @requirement:REQ-DEP-001
 * @pseudocode component-boundaries.md C-CB-05, lines 50-54
 */
export interface RuntimeProviderManager {
  getProviderKeys(): ProviderKeyStorageLike;
  getTokenizerFactory?(): RuntimeTokenizerFactory | undefined;
  setTokenizerFactory?(factory: RuntimeTokenizerFactory | undefined): void;
  dispose?(): void;
  setRetryOperationsFactory?: (
    factory: (
      providerName: string,
      profileId?: string,
    ) => ProviderRetryOperations,
  ) => void;
  setAppliedOAuthProfile?(
    profile:
      | {
          readonly providerName: string;
          readonly profileName: string | null;
          readonly selector: 'all' | readonly string[];
        }
      | undefined,
  ): void;
  getActiveProvider(): RuntimeProvider | undefined;
  getActiveProviderName(): string | undefined;
  setActiveProvider(name: string): void | Promise<void>;
  getAvailableModels(providerName?: string): Promise<RuntimeModel[]>;
  getProviderNames?(): string[];
  listProviders(): string[];
  getProviderByName(name: string): RuntimeProvider | undefined;
  registerProvider(provider: RuntimeProvider): void;
  checkpointProviderRegistry(): () => void;
  prepareStatelessProviderInvocation?(): unknown;
  getProviderMetrics(): RuntimeProviderMetrics;
  getSessionTokenUsage(): RuntimeSessionTokenUsage;
  setConfig(config: Config): void;
  setRuntimeContext(
    runtimeContext: ProviderRuntimeContext,
    sessionSettings: SessionSettingsOwner | undefined,
    settingsService: RuntimeSettingsState,
    config: Config | undefined,
  ): void;
  readonly fetchNetwork: NetworkFetch;
  bindModelRegistry(registry: ModelRegistry): void;
  hasActiveProvider(): boolean;
  accumulateSessionTokens(providerName: string, usage: unknown): void;
  /** Redacted trace of this manager's recent routed requests, oldest first. */
  readRoutingRequests?(): readonly RoutingRequestSnapshot[];
}
