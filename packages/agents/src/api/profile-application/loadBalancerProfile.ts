/**
 * @plan:PLAN-20260603-ISSUE1584.P12
 * @requirement:REQ-API-001
 * @pseudocode consumer-migration.md lines 10-15
 */
import {
  LoadBalancingProvider,
  type LoadBalancingProviderConfig,
  type ResolvedSubProfile,
} from '@vybestack/llxprt-code-providers';
type ProfileAuthIntent = NonNullable<ResolvedSubProfile['auth']>;
import {
  AuthConfigSchema,
  type LoadBalancerProfile,
  type Profile,
  type StandardProfile,
} from '@vybestack/llxprt-code-settings';
import {
  ProfileNotFoundError,
  type ProfileManager,
} from '@vybestack/llxprt-code-settings';
import { isLoadBalancerProfile } from '@vybestack/llxprt-code-settings/profiles/types.js';
import type { RuntimeProviderManager } from '@vybestack/llxprt-code-core';

import {
  getProfileEphemeralSettings,
  getProfileModel,
  getProfileModelParams,
  getProfileProvider,
  getStringValue,
  isPositiveContextLimit,
} from './profileAccessors.js';

interface ModelMetadataProvider {
  getModels: () => Promise<Array<{ id: string; contextWindow?: number }>>;
}

interface LoadBalancerProviderManager {
  getProviderByName: (
    providerName: string,
  ) => ModelMetadataProvider | undefined;
}

interface LoadBalancerResolutionDeps {
  lbName: string;
  profileManagerInstance: {
    loadProfile: (profileName: string) => Promise<Profile>;
  };
  providerManager?: LoadBalancerProviderManager;
  lbLogger: {
    debug: (messageFactory: () => string) => void;
    warn: (messageFactory: () => string) => void;
  };
}

async function loadReferencedSubProfile(
  profileName: string,
  deps: LoadBalancerResolutionDeps,
): Promise<Profile> {
  try {
    return await deps.profileManagerInstance.loadProfile(profileName);
  } catch (error) {
    if (error instanceof ProfileNotFoundError) {
      throw new Error(
        `Load balancer profile "${deps.lbName}" references profile "${profileName}" which does not exist`,
        { cause: error },
      );
    }
    throw new Error(
      `Load balancer profile "${deps.lbName}" could not load profile "${profileName}"`,
      { cause: error },
    );
  }
}

function ensureSubProfileIsNotLoadBalancer(
  subProfile: Profile,
  profileName: string,
  lbName: string,
): asserts subProfile is StandardProfile {
  if (isLoadBalancerProfile(subProfile)) {
    throw new Error(
      `Load balancer profile "${lbName}" cannot reference another loadbalancer profile "${profileName}"`,
    );
  }
}

/**
 * Maximum time to spend resolving a member's context window from its provider
 * during load-balancer registration. The context window is advisory — an
 * unresolved window degrades gracefully to the load-balancer's configured
 * context limit — so a slow or unreachable member endpoint must never block
 * registration or subagent launch (issue #3149: the LB orchestrator tests hung
 * ~20s per member when getModels() hit an endpoint that never responded).
 */
const SUBPROFILE_CONTEXT_WINDOW_TIMEOUT_MS = 3_000;

/**
 * Resolves to the awaited value, or `undefined` if the timeout elapses first.
 * Bounds best-effort provider lookups whose underlying fetch exposes no abort
 * hook. The losing promise keeps a handler attached via Promise.race, so a
 * late rejection is not reported as unhandled.
 */
function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });
}

async function resolveSubProfileContextWindow(
  providerName: string,
  modelId: string,
  deps: LoadBalancerResolutionDeps,
): Promise<number | undefined> {
  const provider = deps.providerManager?.getProviderByName(providerName);
  if (provider === undefined) {
    return undefined;
  }

  try {
    const models = await raceWithTimeout(
      provider.getModels(),
      SUBPROFILE_CONTEXT_WINDOW_TIMEOUT_MS,
    );
    if (models === undefined) {
      deps.lbLogger.warn(
        () =>
          `Timed out resolving context window for sub-profile model ${providerName}/${modelId} after ${SUBPROFILE_CONTEXT_WINDOW_TIMEOUT_MS}ms`,
      );
      return undefined;
    }
    const model = models.find((candidate) => candidate.id === modelId);
    return model?.contextWindow;
  } catch (error) {
    deps.lbLogger.warn(
      () =>
        `Failed to resolve context window for sub-profile model ${providerName}/${modelId}: ${error}`,
    );
    return undefined;
  }
}

/**
 * Extracts the member's on-disk `auth` block (issue #2643). Load-balancer
 * members with their own OAuth buckets must keep that intent so request-time
 * resolution uses the member identity, not one shared default. Only the intent is
 * copied; token material continues to flow via authToken/authKeyfile.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function resolveSubProfileAuthIntent(
  candidate: unknown,
  profileName: string,
  lbName: string,
): ProfileAuthIntent | undefined {
  if (candidate === undefined) return undefined;
  const parsed = AuthConfigSchema.safeParse(candidate);
  if (!isRecord(candidate) || !parsed.success) {
    throw new Error(
      `Load balancer profile "${lbName}" references profile "${profileName}" with invalid auth configuration`,
      { cause: parsed.success ? undefined : parsed.error },
    );
  }
  return parsed.data;
}

export async function resolveLoadBalancerSubProfile(
  profileName: string,
  deps: LoadBalancerResolutionDeps,
): Promise<ResolvedSubProfile> {
  const subProfile = await loadReferencedSubProfile(profileName, deps);
  ensureSubProfileIsNotLoadBalancer(subProfile, profileName, deps.lbName);
  const subProfileEphemeralSettings = getProfileEphemeralSettings(subProfile);
  const authKeyfile = getStringValue(
    subProfileEphemeralSettings,
    'auth-keyfile',
  );
  const auth = resolveSubProfileAuthIntent(
    subProfile.auth,
    profileName,
    deps.lbName,
  );
  const inlineToken =
    auth?.type === 'oauth'
      ? undefined
      : getStringValue(subProfileEphemeralSettings, 'auth-key');
  const authKeyName =
    auth?.type === 'oauth' || inlineToken !== undefined
      ? undefined
      : getStringValue(subProfileEphemeralSettings, 'auth-key-name');
  const authToken = inlineToken;
  const providerName = getProfileProvider(subProfile);
  const model = getProfileModel(subProfile);
  const contextWindow = await resolveSubProfileContextWindow(
    providerName,
    model,
    deps,
  );

  return {
    name: profileName,
    providerName,
    model,
    baseURL: getStringValue(subProfileEphemeralSettings, 'base-url'),
    authToken,
    authKeyName,
    authKeyfile,
    contextWindow,
    auth,
    ephemeralSettings: subProfileEphemeralSettings,
    modelParams: getProfileModelParams(subProfile),
  };
}

function getLoadBalancerContextLimit(
  profileInput: LoadBalancerProfile,
): number | undefined {
  if (isPositiveContextLimit(profileInput.contextLimit)) {
    return profileInput.contextLimit;
  }

  const ephemeralContextLimit =
    getProfileEphemeralSettings(profileInput)['context-limit'];
  return isPositiveContextLimit(ephemeralContextLimit)
    ? ephemeralContextLimit
    : undefined;
}

function createLoadBalancerConfig(
  profileInput: LoadBalancerProfile,
  lbName: string,
  resolvedSubProfiles: ResolvedSubProfile[],
): LoadBalancingProviderConfig {
  return {
    profileName: lbName,
    strategy: profileInput.policy === 'failover' ? 'failover' : 'round-robin',
    subProfiles: resolvedSubProfiles,
    contextLimit: getLoadBalancerContextLimit(profileInput),
    lbProfileEphemeralSettings: getProfileEphemeralSettings(profileInput),
    lbProfileModelParams: getProfileModelParams(profileInput),
  };
}

async function resolveLoadBalancerSubProfiles(
  profileInput: LoadBalancerProfile,
  deps: LoadBalancerResolutionDeps,
): Promise<ResolvedSubProfile[]> {
  // Members are independent of each other, so resolve them concurrently. This
  // keeps registration latency bounded by the slowest member (each bounded by
  // SUBPROFILE_CONTEXT_WINDOW_TIMEOUT_MS) rather than the sum of all of them,
  // and preserves the input order in the resolved array (Promise.all).
  return Promise.all(
    profileInput.profiles.map(async (profileName) => {
      deps.lbLogger.debug(() => `Loading sub-profile: ${profileName}`);
      const resolved = await resolveLoadBalancerSubProfile(profileName, deps);
      deps.lbLogger.debug(
        () =>
          `Resolved sub-profile ${profileName}: provider=${resolved.providerName}, model=${resolved.model}`,
      );
      return resolved;
    }),
  );
}

export async function maybeRegisterLoadBalancerProfile(
  profileInput: Profile,
  options: { profileName?: string },
  providerManager: RuntimeProviderManager,
  profileManagerInstance: Pick<ProfileManager, 'loadProfile'>,
  lbLogger: LoadBalancerResolutionDeps['lbLogger'],
): Promise<void> {
  if (!isLoadBalancerProfile(profileInput)) {
    return;
  }
  const lbName = options.profileName ?? 'load-balancer';
  lbLogger.debug(
    () =>
      `Detected type: loadbalancer profile with ${profileInput.profiles.length} profile references`,
  );
  const resolvedSubProfiles = await resolveLoadBalancerSubProfiles(
    profileInput,
    {
      lbName,
      profileManagerInstance,
      providerManager,
      lbLogger,
    },
  );
  const lbConfig = createLoadBalancerConfig(
    profileInput,
    lbName,
    resolvedSubProfiles,
  );
  lbLogger.debug(
    () =>
      `Created LoadBalancingProvider config with ${lbConfig.subProfiles.length} sub-profiles`,
  );
  providerManager.registerProvider(
    new LoadBalancingProvider(lbConfig, providerManager as never),
  );
  lbLogger.debug(() => `Registered LoadBalancingProvider as "load-balancer"`);
}
