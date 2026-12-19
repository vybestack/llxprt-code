/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// Deep subpath, not the root barrel. The barrel re-exports every core module,
// so importing `Config` from it drags the whole public surface into anything
// that implements this contract, including a third-party plugin. IProvider.ts
// and BaseProvider.ts already import Config this way.
import type { Config } from '@vybestack/llxprt-code-core/config/config.js';
import type { McpAuthProviderFactory } from '@vybestack/llxprt-code-mcp';
import type { OAuthManager } from '../../auth/index.js';
import type { SessionAuthPolicy } from '../../auth/types.js';
import type { IProvider } from '../../IProvider.js';
import type { IProviderConfig } from '../../types/IProviderConfig.js';
import type {
  ProviderAliasConfig,
  ProviderAliasEntry,
} from '../providerAliases.js';

/**
 * Inputs a provider alias factory receives when the CLI asks it to construct a
 * provider for a resolved alias entry. Carries exactly what the built-in alias
 * factories consume.
 */
export interface ProviderFactoryContext {
  readonly openaiApiKey: string | undefined;
  readonly openaiBaseUrl: string | undefined;
  readonly openaiProviderConfig: IProviderConfig;
  readonly oauthManager: OAuthManager;
  readonly config: Config | undefined;
  readonly authOnlyEnabled: boolean;
  /**
   * Reads the owner's session auth policy (e.g. `auth.noBrowser`). Providers
   * that gate interactive flows need this because the manager's own
   * `isBrowserDisabled()` only covers the session policy it was constructed
   * with, which may differ from the owner's live settings.
   */
  readonly readSessionAuthPolicy?: () => SessionAuthPolicy;
}

/**
 * A factory that constructs a provider for an alias whose base provider is
 * either a built-in id or a provider id contributed by a runtime plugin.
 *
 * A factory that cannot build a provider MUST throw with an actionable message.
 * Returning nothing is not an option: silently dropping a provider the user
 * configured leaves them with a missing provider and no explanation.
 */
export type ProviderAliasFactory = (
  entry: ProviderAliasEntry,
  context: ProviderFactoryContext,
) => IProvider;

/**
 * An alias entry a plugin contributes for one of its own provider ids. The config is
 * a plugin-declared subset of the file-based {@link ProviderAliasConfig}.
 */
export interface RuntimeContributedAlias {
  readonly alias: string;
  readonly config: ProviderAliasConfig;
}

/**
 * A contributed alias as the registry reports it: the manifest-declared alias
 * plus the id of the plugin that contributed it. Alias construction needs the
 * owning plugin id so a plugin-sourced {@link ProviderAliasEntry} can record an
 * honest origin instead of a fabricated on-disk path.
 */
export interface ContributedAliasRegistration {
  readonly alias: string;
  readonly config: ProviderAliasConfig;
  readonly pluginId: string;
}

/**
 * A provider contribution declared by a runtime plugin manifest.
 */
export interface RuntimeProviderContribution {
  readonly providerId: string;
  readonly createProvider: ProviderAliasFactory;
  readonly builtinAliases?: readonly RuntimeContributedAlias[];
}

/**
 * An MCP auth provider factory contribution declared by a runtime plugin
 * manifest (#2764). The shape mirrors the MCP-owned
 * {@link McpAuthFactoryContribution}; the factory type is single-sourced from
 * `@vybestack/llxprt-code-mcp` via a type-only import, so this package never
 * value-imports `mcp` (it already reaches it transitively through `core`).
 */
export interface RuntimeMcpAuthFactoryContribution {
  readonly authProviderType: string;
  readonly createAuthProvider: McpAuthProviderFactory;
}

/**
 * A validated runtime plugin manifest (manifest v1).
 */
export interface RuntimePluginManifest {
  readonly apiVersion: 1;
  readonly id: string;
  readonly providers: readonly RuntimeProviderContribution[];
  readonly mcpAuthFactories?: readonly RuntimeMcpAuthFactoryContribution[];
}

/**
 * Where a provider factory in the registry came from: a built-in contribution or a
 * loaded runtime plugin (with its plugin id and the specifier it was imported from).
 */
export type ProviderContributionOrigin =
  | { readonly kind: 'builtin' }
  | {
      readonly kind: 'plugin';
      readonly pluginId: string;
      readonly specifier: string;
    };

/**
 * A runtime plugin after a successful import and manifest validation.
 */
export interface LoadedRuntimePlugin {
  readonly specifier: string;
  readonly manifest: RuntimePluginManifest;
}

/**
 * An MCP auth factory contribution as the registry reports it: the
 * manifest-declared contribution plus the origin of the plugin that
 * contributed it.
 */
export interface RegisteredMcpAuthFactory {
  readonly contribution: RuntimeMcpAuthFactoryContribution;
  readonly origin: ProviderContributionOrigin;
}

/**
 * The local, immutable provider contribution registry handed down the composition chain.
 * It carries built-in provider factories followed by plugin-contributed factories,
 * keyed case-insensitively by provider id, plus the ordered contributed aliases and
 * the plugin-contributed MCP auth provider factories (#2764).
 */
export interface ProviderContributionRegistry {
  getProviderFactory(providerId: string): ProviderAliasFactory | undefined;
  getProviderOrigin(providerId: string): ProviderContributionOrigin | undefined;
  listProviderIds(): readonly string[];
  getContributedAliases(): readonly ContributedAliasRegistration[];
  getMcpAuthFactories(): readonly RegisteredMcpAuthFactory[];
}
