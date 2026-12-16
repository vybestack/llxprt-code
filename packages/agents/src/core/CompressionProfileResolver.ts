import type { ProviderFileLifecycle } from '@vybestack/llxprt-code-providers';
import type { RequestMediaResolutionService } from '@vybestack/llxprt-code-core/storage/request-media-resolver.js';
import type { ProviderFileBindingStore } from '@vybestack/llxprt-code-core/runtime/providerRuntimeContext.js';
import type { ProfileDefinitionReads } from '@vybestack/llxprt-code-core';
import {
  applyProfileSettings,
  AuthConfigSchema,
} from '@vybestack/llxprt-code-settings';
import type { PrepareProviderInvocation } from '@vybestack/llxprt-code-core/runtime/AgentRuntimeContext.js';
import type { NetworkFetch } from '@vybestack/llxprt-code-core/utils/fetch.js';
/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { SettingsService } from '@vybestack/llxprt-code-settings';
import { isLoadBalancerProfile } from '@vybestack/llxprt-code-settings';
import type {
  LoadBalancerProfile,
  StandardProfile,
} from '@vybestack/llxprt-code-settings';
import type { ProviderKeyStorageLike } from '@vybestack/llxprt-code-storage';
import { createRuntimeInvocationContext } from '@vybestack/llxprt-code-core/runtime/RuntimeInvocationContext.js';
import type { RuntimeProvider as IProvider } from '@vybestack/llxprt-code-core/runtime/contracts/RuntimeProvider.js';
import type { RuntimeGenerateChatOptions } from '@vybestack/llxprt-code-core/runtime/contracts/RuntimeProviderChat.js';
import type { ProviderRequestCollaborators } from '@vybestack/llxprt-code-core/runtime/providerRuntimeContext.js';
import type { AgentRuntimeState } from '@vybestack/llxprt-code-core/runtime/AgentRuntimeState.js';
import type { Config } from '@vybestack/llxprt-code-core/config/config.js';
import type { CompressionProviderResult } from '@vybestack/llxprt-code-core/core/compression/types.js';
import { CompressionProfileNotFoundError } from '@vybestack/llxprt-code-core/core/compression/types.js';

import { CompressionLoadBalancingProvider } from './CompressionLoadBalancingProvider.js';
import type { CompressionLoadBalancerCandidate } from './CompressionLoadBalancingProvider.js';
import { deriveCompressionInteractionMode } from '../compression/compressionSystemPrompt.js';

/**
 * What an isolated auxiliary profile is for. Compression and refusal review
 * (issue #4036) resolve a saved profile the same way: its own settings
 * service and runtime id, request-scoped fetch, the session's identity and
 * load-balancer members. Only the labels differ.
 */
export interface AuxiliaryProfilePurpose {
  /** The setting that names the profile, for actionable errors. */
  readonly setting: string;
  /** Runtime id suffix: `<runtimeId>::<runtimeSegment>:<profile>`. */
  readonly runtimeSegment: string;
  /** `metadata.source` of requests resolved for this purpose. */
  readonly source: string;
  /** Metadata keys that name the profile and its provider. */
  readonly profileKey: string;
  readonly providerKey: string;
  /** The error for a profile that cannot be used. */
  readonly notFound: (profileName: string, cause?: string) => Error;
}

export const COMPRESSION_PROFILE_PURPOSE: AuxiliaryProfilePurpose = {
  setting: 'compression.profile',
  runtimeSegment: 'compression-profile',
  source: 'ChatSession.resolveCompressionProvider',
  profileKey: 'compressionProfile',
  providerKey: 'compressionProvider',
  notFound: (profileName, cause) =>
    new CompressionProfileNotFoundError(profileName, cause),
};

function purposeOf(
  ctx: CompressionProfileResolverContext,
): AuxiliaryProfilePurpose {
  return ctx.purpose ?? COMPRESSION_PROFILE_PURPOSE;
}

/**
 * Callbacks and runtime state required to resolve a compression profile
 * into a concrete provider + runtime context. ChatSession supplies these.
 */
export interface CompressionProfileResolverContext {
  /** Defaults to compression; refusal review passes its own purpose. */
  readonly purpose?: AuxiliaryProfilePurpose;
  readonly profileDefinitions?: Pick<ProfileDefinitionReads, 'loadProfile'>;
  /** The base provider-runtime snapshot (runtimeId, metadata). */
  readonly providerRuntime: ProviderRequestCollaborators;
  readonly prepareProviderInvocation: PrepareProviderInvocation;
  /**
   * The runtime state of the session being compressed. Used to derive the
   * interaction mode for load-balanced compression (issue #3176, D8).
   */
  readonly runtimeState: AgentRuntimeState;
  /**
   * Resolve an explicit provider by name for a compression sub-profile.
   * Throws CompressionProfileNotFoundError when unavailable.
   */
  resolveExplicitCompressionProvider(
    profileName: string,
    providerName: string,
  ): IProvider;
  /**
   * The key storage of the session's credential owner. Read only when a
   * compression profile names a key.
   */
  readProviderKeys(): ProviderKeyStorageLike;
  /** Map of round-robin indexes, mutated in place when strategy is round-robin. */
  readonly roundRobinIndexes: Map<string, number>;
}

/**
 * A compression profile request leaves through the root network that the
 * compressed session's own invocations carry.
 */
function readRootFetch(ctx: CompressionProfileResolverContext): NetworkFetch {
  return ctx.prepareProviderInvocation(ctx.runtimeState.provider).fetch;
}

// ---------------------------------------------------------------------------
// Pure setting helpers
// ---------------------------------------------------------------------------

/**
 * Copy aliased ephemeral keys into both global and provider-scoped settings.
 */
export function copyProfileSettingAliases(
  profileSettings: SettingsService,
  provider: string,
  ephemerals: Record<string, unknown>,
  aliases: ReadonlyArray<{
    sourceKey: string;
    globalKey?: string;
    providerKey: string;
  }>,
): void {
  for (const alias of aliases) {
    const value = ephemerals[alias.sourceKey];
    if (value === undefined) {
      continue;
    }
    if (alias.globalKey) {
      profileSettings.set(alias.globalKey, value);
    }
    profileSettings.setProviderSetting(provider, alias.providerKey, value);
  }
}

/**
 * Apply auth-related ephemeral settings (auth-key, keyfile, key-name, base-url,
 * sandbox-base-url, api-version) to the profile settings.
 */
export function applyCompressionProfileAuthSettings(
  profileSettings: SettingsService,
  provider: string,
  ephemerals: Record<string, unknown>,
): void {
  copyProfileSettingAliases(profileSettings, provider, ephemerals, [
    { sourceKey: 'auth-key', globalKey: 'auth-key', providerKey: 'auth-key' },
    {
      sourceKey: 'auth-keyfile',
      globalKey: 'auth-keyfile',
      providerKey: 'auth-keyfile',
    },
    {
      sourceKey: 'auth-key-name',
      globalKey: 'auth-key-name',
      providerKey: 'auth-key-name',
    },
  ]);

  for (const key of ['base-url', 'sandbox-base-url', 'api-version']) {
    const value = ephemerals[key];
    if (value !== undefined) {
      profileSettings.setProviderSetting(provider, key, value);
    }
  }
}

/**
 * Apply model parameters (with camelCase aliases) to provider-scoped settings.
 */
export function applyCompressionProfileModelParams(
  profileSettings: SettingsService,
  provider: string,
  modelParams: StandardProfile['modelParams'],
): void {
  for (const [key, value] of Object.entries(modelParams)) {
    if (value !== undefined) {
      profileSettings.setProviderSetting(provider, key, value);
    }
  }
  const aliases: Record<string, unknown> = {
    temperature: modelParams.temperature,
    maxTokens: modelParams.max_tokens,
    topP: modelParams.top_p,
    topK: modelParams.top_k,
    presencePenalty: modelParams.presence_penalty,
    frequencyPenalty: modelParams.frequency_penalty,
  };
  for (const [key, value] of Object.entries(aliases)) {
    if (value !== undefined) {
      profileSettings.setProviderSetting(provider, key, value);
    }
  }
}

/**
 * Apply all profile settings (provider, model, ephemerals, auth, modelParams)
 * to a SettingsService instance.
 */
export function applyCompressionProfileSettings(
  profileSettings: SettingsService,
  profileName: string,
  profile: StandardProfile,
): void {
  const provider = profile.provider;
  const ephemerals = profile.ephemeralSettings as Record<string, unknown>;

  profileSettings.setCurrentProfileName(profileName);
  profileSettings.set('activeProvider', provider);
  profileSettings.set('model', profile.model);
  profileSettings.setProviderSetting(provider, 'enabled', true);
  profileSettings.setProviderSetting(provider, 'model', profile.model);

  for (const [key, value] of Object.entries(ephemerals)) {
    if (value !== undefined) {
      profileSettings.set(key, value);
      profileSettings.setProviderSetting(provider, key, value);
    }
  }

  applyCompressionProfileAuthSettings(profileSettings, provider, ephemerals);
  applyCompressionProfileModelParams(
    profileSettings,
    provider,
    profile.modelParams,
  );

  if (profile.auth) {
    profileSettings.set('auth.type', profile.auth.type);
    profileSettings.setProviderSetting(provider, 'auth', profile.auth);
    if (profile.auth.buckets) {
      profileSettings.set('auth.buckets', profile.auth.buckets);
    }
  }
}

/**
 * Inherit parent ephemerals into the sub-profile settings, only when the key
 * is not already set locally.
 */
export function applyCompressionProfileParentEphemerals(
  profileSettings: SettingsService,
  provider: string,
  parentEphemerals: Record<string, unknown>,
): void {
  for (const [key, value] of Object.entries(parentEphemerals)) {
    if (value !== undefined && profileSettings.get(key) === undefined) {
      profileSettings.set(key, value);
    }
  }
  for (const key of ['custom-headers', 'api-version', 'sandbox-base-url']) {
    const value = parentEphemerals[key];
    if (value !== undefined) {
      profileSettings.setProviderSetting(provider, key, value);
    }
  }
}

/**
 * Expand a `~/`-prefixed path to an absolute home-rooted path.
 */
export function expandProfilePath(value: string): string {
  if (value.startsWith('~/')) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

/**
 * Return the first non-empty trimmed string value from the list, or undefined.
 */
export function getStringSettingFromValues(
  values: readonly unknown[],
): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim();
    }
  }
  return undefined;
}

/**
 * Build the ephemerals snapshot for a resolved profile (global + provider-scoped).
 */
export function buildCompressionProfileEphemeralsSnapshot(
  profileSettings: SettingsService,
  provider: string,
): Record<string, unknown> {
  return {
    ...profileSettings.getAllGlobalSettings(),
    [provider]: { ...profileSettings.getProviderSettings(provider) },
  };
}

/**
 * Resolve the auth token (direct key, key-name lookup, or keyfile read)
 * for a compression profile. Returns an empty object when no auth is configured.
 */
export async function resolveCompressionProfileAuthToken(
  profileSettings: SettingsService,
  provider: string,
  readStorage: () => Pick<ProviderKeyStorageLike, 'getKey'>,
): Promise<{ authToken: string } | Record<string, never>> {
  const providerSettings = profileSettings.getProviderSettings(provider);
  const directAuth = getStringSettingFromValues([
    providerSettings['auth-key'],
    profileSettings.get('auth-key'),
  ]);
  if (directAuth) {
    return { authToken: directAuth };
  }

  const keyName = getStringSettingFromValues([
    providerSettings['auth-key-name'],
    profileSettings.get('auth-key-name'),
  ]);
  if (keyName) {
    const token = await readStorage().getKey(keyName);
    if (token) {
      return { authToken: token };
    }
  }

  const keyFile = getStringSettingFromValues([
    providerSettings['auth-keyfile'],
    profileSettings.get('auth-keyfile'),
  ]);
  if (keyFile) {
    const token = (
      await fs.readFile(expandProfilePath(keyFile), 'utf8')
    ).trim();
    if (token) {
      return { authToken: token };
    }
  }

  return {};
}

/**
 * Build the resolved options (model, baseURL, authToken, temperature, maxTokens)
 * for a standard compression profile.
 */
export async function buildCompressionProfileResolvedOptions(
  profileSettings: SettingsService,
  profile: StandardProfile,
  readStorage: () => Pick<ProviderKeyStorageLike, 'getKey'>,
): Promise<RuntimeGenerateChatOptions['resolved']> {
  const providerSettings = profileSettings.getProviderSettings(
    profile.provider,
  );
  const baseURL =
    typeof providerSettings['base-url'] === 'string'
      ? providerSettings['base-url']
      : undefined;
  const temperature =
    typeof providerSettings.temperature === 'number'
      ? providerSettings.temperature
      : undefined;
  const maxTokens =
    typeof providerSettings.maxTokens === 'number'
      ? providerSettings.maxTokens
      : undefined;
  return {
    model: profile.model,
    ...(baseURL ? { baseURL } : {}),
    ...(await resolveCompressionProfileAuthToken(
      profileSettings,
      profile.provider,
      readStorage,
    )),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
  };
}

// ---------------------------------------------------------------------------
// Orchestrating resolvers
// ---------------------------------------------------------------------------

function withoutCompressionKeys(
  ephemerals: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(ephemerals).filter(
      ([key]) => !['auth-key', 'auth-key-name', 'auth-keyfile'].includes(key),
    ),
  );
}

/**
 * Resolve a single standard compression profile into a provider + runtime +
 * resolved options + invocation context.
 */
export async function resolveStandardCompressionProvider(
  ctx: CompressionProfileResolverContext,
  profileName: string,
  profile: StandardProfile,
  profileManager: Pick<ProfileDefinitionReads, 'loadProfile'>,
  config: Config | undefined,
  parentEphemerals: Record<string, unknown> = {},
): Promise<CompressionProviderResult> {
  const auth = AuthConfigSchema.optional().parse(profile.auth);
  const explicitOAuth =
    auth?.type === 'oauth' &&
    (auth.bucketSelector === 'all' || (auth.buckets?.length ?? 0) > 0);
  const effectiveProfile: StandardProfile = explicitOAuth
    ? {
        ...profile,
        ephemeralSettings: withoutCompressionKeys({
          ...profile.ephemeralSettings,
        }),
      }
    : profile;
  const provider = ctx.resolveExplicitCompressionProvider(
    profileName,
    profile.provider,
  );
  const profileSettings = new SettingsService();
  await applyProfileSettings(profileName, effectiveProfile, profileSettings);
  applyCompressionProfileParentEphemerals(
    profileSettings,
    profile.provider,
    explicitOAuth ? withoutCompressionKeys(parentEphemerals) : parentEphemerals,
  );

  applyCompressionProfileSettings(
    profileSettings,
    profileName,
    effectiveProfile,
  );

  const purpose = purposeOf(ctx);
  const runtimeId = `${ctx.providerRuntime.runtimeId}::${purpose.runtimeSegment}:${profileName}`;
  const metadata = {
    ...(ctx.providerRuntime.metadata ?? {}),
    ...(explicitOAuth ? { profileId: profileName, authIntent: 'oauth' } : {}),
    source: purpose.source,
    [purpose.profileKey]: profileName,
    [purpose.providerKey]: profile.provider,
    runtimeId,
    provider: profile.provider,
    model: profile.model,
  };
  const runtime: ProviderRequestCollaborators = {
    runtimeId,
    metadata,
  };
  const resolved = await buildCompressionProfileResolvedOptions(
    profileSettings,
    profile,
    () => ctx.readProviderKeys(),
  );
  const invocation = createRuntimeInvocationContext({
    runtimeId: runtime.runtimeId,
    fetch: readRootFetch(ctx),
    sessionId: ctx.runtimeState.sessionId,
    runtimeMetadata: runtime.metadata,

    providerName: profile.provider,
    ephemeralsSnapshot: buildCompressionProfileEphemeralsSnapshot(
      profileSettings,
      profile.provider,
    ),
    metadata,
    fallbackRuntimeId: runtimeId,
  });

  return {
    provider,
    runtime,
    config,
    resolved,
    invocation,
  };
}

/**
 * Build the ordered candidate list for a load-balanced compression profile
 * by resolving each sub-profile as a standard profile.
 */
export async function buildCompressionLoadBalancerCandidates(
  ctx: CompressionProfileResolverContext,
  profileName: string,
  profile: LoadBalancerProfile,
  config: Config | undefined,
  profileManager: Pick<ProfileDefinitionReads, 'loadProfile'>,
): Promise<CompressionLoadBalancerCandidate[]> {
  const candidates: CompressionLoadBalancerCandidate[] = [];
  for (const subProfileName of profile.profiles) {
    const subProfile = await profileManager.loadProfile(subProfileName);
    if (isLoadBalancerProfile(subProfile)) {
      throw purposeOf(ctx).notFound(
        profileName,
        `load-balanced compression profile references nested load-balanced profile '${subProfileName}'`,
      );
    }
    const candidate = await resolveStandardCompressionProvider(
      ctx,
      subProfileName,
      subProfile,
      profileManager,
      config,
      profile.ephemeralSettings as Record<string, unknown>,
    );
    if (!candidate.invocation) {
      throw purposeOf(ctx).notFound(
        profileName,
        `failed to build invocation context for subprofile '${subProfileName}'`,
      );
    }
    candidates.push({
      profileName: subProfileName,
      provider: candidate.provider,
      runtime: candidate.runtime,
      config: candidate.config,
      resolved: candidate.resolved,
      invocation: candidate.invocation,
    });
  }
  return candidates;
}

/**
 * Resolve a load-balanced compression profile into a provider + runtime +
 * invocation context, advancing the round-robin index when applicable.
 */
export async function resolveLoadBalancedCompressionProvider(
  ctx: CompressionProfileResolverContext,
  profileName: string,
  profile: LoadBalancerProfile,
  config: Config | undefined,
  profileManager: Pick<ProfileDefinitionReads, 'loadProfile'>,
  mediaResolver: RequestMediaResolutionService | undefined,
  requestMediaBudgetBytes: number | undefined,
  providerFileBindings: ProviderFileBindingStore | undefined,
  providerFileLifecycle: ProviderFileLifecycle | undefined,
): Promise<CompressionProviderResult> {
  const candidates = await buildCompressionLoadBalancerCandidates(
    ctx,
    profileName,
    profile,
    config,
    profileManager,
  );

  const strategy = profile.policy === 'failover' ? 'failover' : 'round-robin';
  const initialIndex = ctx.roundRobinIndexes.get(profileName) ?? 0;
  if (strategy === 'round-robin') {
    ctx.roundRobinIndexes.set(
      profileName,
      (initialIndex + 1) % candidates.length,
    );
  }
  // Derive the interaction mode ONCE from the compressed session so every
  // candidate gets the same mode (issue #3176, D8).
  const interactionMode = deriveCompressionInteractionMode(
    config,
    ctx.runtimeState,
  );
  const provider = new CompressionLoadBalancingProvider(
    strategy,
    candidates,
    initialIndex,
    interactionMode,
    mediaResolver,
    requestMediaBudgetBytes,
    providerFileBindings,
    providerFileLifecycle,
  );
  const purpose = purposeOf(ctx);
  const runtimeId = `${ctx.providerRuntime.runtimeId}::${purpose.runtimeSegment}:${profileName}`;
  const settings = compressionLoadBalancerSettings(
    profileName,
    profile,
    profile.model || provider.getDefaultModel(),
  );
  const metadata = {
    ...(ctx.providerRuntime.metadata ?? {}),
    source: purpose.source,
    [purpose.profileKey]: profileName,
    [purpose.providerKey]: 'load-balancer',
    runtimeId,
    provider: 'load-balancer',
    model: settings.get('model'),
  };
  const runtime: ProviderRequestCollaborators = {
    runtimeId,
    metadata,
  };
  const invocation = createRuntimeInvocationContext({
    runtimeId: runtime.runtimeId,
    fetch: readRootFetch(ctx),
    sessionId: ctx.runtimeState.sessionId,
    runtimeMetadata: runtime.metadata,

    providerName: 'load-balancer',
    ephemeralsSnapshot: buildCompressionProfileEphemeralsSnapshot(
      settings,
      'load-balancer',
    ),
    metadata,
    fallbackRuntimeId: runtimeId,
  });
  return {
    provider,
    runtime,
    config,
    invocation,
  };
}

/**
 * Resolve a compression profile by name into a provider + runtime + config.
 * When no profile name is given, the default provider is resolved lazily via
 * `resolveDefaultProvider` so its throw/side-effect semantics only apply on the
 * no-profile path (matching the pre-extraction control flow).
 */
export async function resolveCompressionProvider(
  ctx: CompressionProfileResolverContext,
  profileName: string | undefined,
  resolveDefaultProvider: () => IProvider,
  mediaResolver: RequestMediaResolutionService | undefined,
  requestMediaBudgetBytes: number | undefined,
  providerFileBindings: ProviderFileBindingStore | undefined,
  providerFileLifecycle: ProviderFileLifecycle | undefined,
  config: Config | undefined,
): Promise<CompressionProviderResult> {
  if (!profileName) {
    const runtime = ctx.providerRuntime;
    const provider = resolveDefaultProvider();
    return {
      provider,
      runtime,
      config,
      invocation: ctx.prepareProviderInvocation(provider.name),
    };
  }

  const profileManager = ctx.profileDefinitions;
  if (!profileManager) {
    throw purposeOf(ctx).notFound(
      profileName,
      'profile manager is unavailable',
    );
  }

  let profile: Awaited<ReturnType<typeof profileManager.loadProfile>>;
  try {
    profile = await profileManager.loadProfile(profileName);
  } catch (error) {
    throw purposeOf(ctx).notFound(
      profileName,
      error instanceof Error ? error.message : String(error),
    );
  }

  if (isLoadBalancerProfile(profile)) {
    return resolveLoadBalancedCompressionProvider(
      ctx,
      profileName,
      profile,
      config,
      profileManager,
      mediaResolver,
      requestMediaBudgetBytes,
      providerFileBindings,
      providerFileLifecycle,
    );
  }

  return resolveStandardCompressionProvider(
    ctx,
    profileName,
    profile,
    profileManager,
    config,
  );
}

function compressionLoadBalancerSettings(
  profileName: string,
  profile: LoadBalancerProfile,
  model: string,
): SettingsService {
  const settings = new SettingsService();
  settings.setCurrentProfileName(profileName);
  settings.set('activeProvider', 'load-balancer');
  settings.set('model', model);
  for (const [key, value] of Object.entries(profile.ephemeralSettings)) {
    if (value !== undefined) {
      settings.set(key, value);
    }
  }
  return settings;
}
