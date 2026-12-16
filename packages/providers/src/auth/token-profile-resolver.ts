/**
 * @license
 * Copyright 2025 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Profile bucket resolution helpers extracted from TokenAccessCoordinator.
 *
 * Resolves the current profile name and its associated OAuth buckets from
 * runtime settings and the profile manager.  These are standalone async
 * functions rather than class methods so they can be unit-tested and reused
 * without instantiating the full coordinator.
 */

import type { Profile } from '@vybestack/llxprt-code-settings/profiles/types.js';
import type { OAuthTokenRequestMetadata } from '@vybestack/llxprt-code-auth';
import { DebugLogger } from '@vybestack/llxprt-code-core/debug/DebugLogger.js';
import {
  createOAuthProfileReads,
  type OAuthProfileReads,
} from './oauth-profile-reads.js';

const logger = new DebugLogger('llxprt:oauth:token');

/**
 * Resolve the current profile name from metadata or runtime settings.
 * Returns null if unavailable (not an error unless requestedProfileName is set).
 */
export function resolveCurrentProfileName(
  requestedProfileName: string | null,
  getOwnerProfileName: () => string | null,
): string | null {
  return requestedProfileName ?? getOwnerProfileName();
}

/**
 * Load the `auth` block of a resolved profile when the profile belongs to the
 * requested provider. Returns undefined for an unknown profile, another
 * provider's profile, or a profile without an auth block; re-throws on load
 * error only when the profile was explicitly requested.
 */
async function loadMatchingProfileAuth(
  providerName: string,
  currentProfileName: string,
  requestedProfileName: string | null,
  profiles?: OAuthProfileReads,
): Promise<object | undefined> {
  let profile: Profile;
  try {
    const reads = profiles ?? createOAuthProfileReads(undefined);
    profile = await reads.loadProfile(currentProfileName);
  } catch (error) {
    logger.debug(`Could not load profile buckets for ${providerName}:`, error);
    if (requestedProfileName) {
      throw error;
    }
    return undefined;
  }

  // Issue #1468: Verify the profile's provider matches the requested provider
  const profileProvider =
    'provider' in profile && typeof profile.provider === 'string'
      ? profile.provider
      : null;

  if (profileProvider !== providerName) {
    logger.debug(
      `Profile provider '${profileProvider}' does not match requested provider '${providerName}', returning empty buckets`,
    );
    return undefined;
  }

  const auth = 'auth' in profile ? profile.auth : undefined;
  return auth && typeof auth === 'object' ? auth : undefined;
}

/**
 * Load OAuth buckets for a resolved profile name.
 * Returns [] for unknown or non-OAuth profiles; re-throws on load error
 * only when the profile was explicitly requested.
 */
export async function loadProfileBuckets(
  providerName: string,
  currentProfileName: string,
  requestedProfileName: string | null,
  profiles?: OAuthProfileReads,
): Promise<string[]> {
  const auth = await loadMatchingProfileAuth(
    providerName,
    currentProfileName,
    requestedProfileName,
    profiles,
  );
  if (auth === undefined) {
    return [];
  }
  if (!('type' in auth) || auth.type !== 'oauth' || !('buckets' in auth)) {
    return [];
  }
  if (Array.isArray(auth.buckets)) {
    return auth.buckets;
  }

  return [];
}

function resolveRequestedProfileName(
  metadata: OAuthTokenRequestMetadata | undefined,
): string | null {
  return typeof metadata?.profileId === 'string' &&
    metadata.profileId.trim() !== ''
    ? metadata.profileId.trim()
    : null;
}

/**
 * Resolve the profile name from metadata or runtime settings, then load
 * the OAuth buckets for that profile.  Returns [] when no profile is active.
 */
export async function resolveProfileBuckets(
  providerName: string,
  getOwnerProfileName: () => string | null,
  metadata?: OAuthTokenRequestMetadata,
  profiles?: OAuthProfileReads,
): Promise<string[]> {
  const requestedProfileName = resolveRequestedProfileName(metadata);

  const currentProfileName = resolveCurrentProfileName(
    requestedProfileName,
    getOwnerProfileName,
  );
  if (!currentProfileName) {
    return [];
  }

  return loadProfileBuckets(
    providerName,
    currentProfileName,
    requestedProfileName,
    profiles,
  );
}

/**
 * Whether the resolved profile selects every stored slot of the requested
 * provider (`auth: { type: 'oauth', bucketSelector: 'all' }`). A profile of
 * another provider or without the selector answers undefined.
 */
export async function resolveProfileBucketSelector(
  providerName: string,
  getOwnerProfileName: () => string | null,
  metadata?: OAuthTokenRequestMetadata,
  profiles?: OAuthProfileReads,
): Promise<'all' | undefined> {
  const requestedProfileName = resolveRequestedProfileName(metadata);
  const currentProfileName = resolveCurrentProfileName(
    requestedProfileName,
    getOwnerProfileName,
  );
  if (!currentProfileName) {
    return undefined;
  }
  const auth = await loadMatchingProfileAuth(
    providerName,
    currentProfileName,
    requestedProfileName,
    profiles,
  );
  return auth !== undefined && isAllSelectorAuth(auth) ? 'all' : undefined;
}

function isAllSelectorAuth(auth: object): boolean {
  if (!('type' in auth) || auth.type !== 'oauth') return false;
  return 'bucketSelector' in auth && auth.bucketSelector === 'all';
}

/**
 * Resolve current profile session metadata for a provider.
 * Returns undefined if no current profile is active.
 */
export async function resolveCurrentProfileSessionMetadata(
  providerName: string,
  currentProfileName: string | null,
): Promise<OAuthTokenRequestMetadata | undefined> {
  if (!currentProfileName || currentProfileName.trim() === '') {
    return undefined;
  }

  return {
    providerId: providerName,
    profileId: currentProfileName.trim(),
  };
}

export interface CurrentProfileOAuthContext {
  readonly metadata: OAuthTokenRequestMetadata;
  readonly providerMatches: boolean;
  readonly hasExplicitBucketPolicy: boolean;
}

export async function resolveCurrentProfileOAuthContext(
  providerName: string,
  currentProfileName: string | null,
  profiles?: OAuthProfileReads,
): Promise<CurrentProfileOAuthContext | undefined> {
  const metadata = await resolveCurrentProfileSessionMetadata(
    providerName,
    currentProfileName,
  );
  if (metadata?.profileId === undefined) {
    return undefined;
  }

  const reads = profiles ?? createOAuthProfileReads(undefined);
  const profile = await reads.loadProfile(metadata.profileId);
  const profileProvider =
    'provider' in profile && typeof profile.provider === 'string'
      ? profile.provider
      : null;
  const providerMatches = profileProvider === providerName;
  const hasExplicitBucketPolicy = hasNonEmptyOAuthBuckets(profile);

  return { metadata, providerMatches, hasExplicitBucketPolicy };
}

function hasNonEmptyOAuthBuckets(profile: object): boolean {
  const auth = (profile as Record<string, unknown>).auth;
  if (auth === null || auth === undefined || typeof auth !== 'object') {
    return false;
  }
  const authRecord = auth as Record<string, unknown>;
  if (authRecord.type !== 'oauth') {
    return false;
  }
  return (
    authRecord.bucketSelector === 'all' ||
    (Array.isArray(authRecord.buckets) && authRecord.buckets.length > 0)
  );
}

export async function resolveCurrentProfileSessionBucket(
  provider: string,
  metadata: OAuthTokenRequestMetadata | undefined,
  readSessionBucket: (
    provider: string,
    metadata?: OAuthTokenRequestMetadata,
  ) => string | undefined,
  readProfileBuckets: (
    provider: string,
    metadata?: OAuthTokenRequestMetadata,
  ) => Promise<string[]>,
): Promise<string | undefined> {
  const scopedSessionBucket = readSessionBucket(provider, metadata);
  if (scopedSessionBucket) {
    return scopedSessionBucket;
  }

  const profileBuckets = await readProfileBuckets(provider, metadata);
  if (profileBuckets.length === 1) {
    return profileBuckets[0];
  }

  const unscopedSessionBucket = readSessionBucket(provider);
  if (
    unscopedSessionBucket &&
    (profileBuckets.length === 0 ||
      profileBuckets.includes(unscopedSessionBucket))
  ) {
    return unscopedSessionBucket;
  }

  return undefined;
}
