/**
 * @license
 * Copyright 2025 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Token refresh and disk-check helpers extracted from TokenAccessCoordinator.
 *
 * These standalone functions coordinate the TOCTOU-safe token refresh path
 * and the pre-auth disk-check path, using only the token store and provider
 * registry as external dependencies.
 */

import { type OAuthTokenWithExtras } from '@vybestack/llxprt-code-auth';
import { mergeRefreshedToken } from '@vybestack/llxprt-code-auth/token-merge.js';
import { DebugLogger } from '@vybestack/llxprt-code-core/debug/DebugLogger.js';
import { setTimeout as sleep } from 'node:timers/promises';
import type { OAuthToken, TokenStore } from './types.js';
import type { ProviderRegistry } from './provider-registry.js';
import type { ProactiveRenewalManager } from './proactive-renewal-manager.js';
import { rethrowIfStoreOutage } from './token-store-outage.js';
import { OAuthSlotRefreshError } from '../errors.js';

const logger = new DebugLogger('llxprt:oauth:token');

export type RefreshErrorPolicy =
  | 'return-null'
  | 'throw'
  | 'report-slot-failure';

/**
 * Releases refresh locks for one owner and retains each release failure until
 * the owner retires. The releasing caller still sees the failure; retirement
 * reports it once, because the caller's outcome does not reach the owner.
 */
export class RefreshLockReleases {
  private readonly failures: unknown[] = [];

  constructor(private readonly tokenStore: TokenStore) {}

  async release(
    providerName: string,
    bucket: string | undefined,
  ): Promise<void> {
    try {
      await this.tokenStore.releaseRefreshLock(providerName, bucket);
    } catch (error) {
      this.failures.push(error);
      throw error;
    }
  }

  /** Throws the retained failures once, then forgets them. */
  throwRetained(): void {
    if (this.failures.length > 0) {
      throw new AggregateError(
        this.failures.splice(0),
        'Refresh lock release failed',
      );
    }
  }
}

// --------------------------------------------------------------------------
// Refresh-lock-miss handler
// --------------------------------------------------------------------------

/**
 * Handle the case where the refresh lock could not be acquired.
 * Reads disk to check if another process already refreshed.
 */
export async function handleRefreshLockMiss(
  providerName: string,
  bucketToUse: string | undefined,
  thirtySecondsFromNow: number,
  tokenStore: TokenStore,
  proactiveRenewalManager: ProactiveRenewalManager,
  releases: RefreshLockReleases,
  signal?: AbortSignal,
): Promise<OAuthToken | null> {
  logger.debug(
    () =>
      `[FLOW] Failed to acquire refresh lock for ${providerName}, waiting for refreshed token...`,
  );
  const readFreshToken = async (): Promise<OAuthToken | null> => {
    signal?.throwIfAborted();
    const token = await tokenStore.getToken(providerName, bucketToUse);
    signal?.throwIfAborted();
    if (
      !token ||
      token.expiry <=
        Math.max(thirtySecondsFromNow, Math.floor(Date.now() / 1000) + 30)
    ) {
      return null;
    }
    proactiveRenewalManager.scheduleProactiveRenewal(
      providerName,
      bucketToUse,
      token,
    );
    return token;
  };
  const deadline = performance.now() + 35_000;
  let pollDelayMs = 25;
  while (performance.now() < deadline) {
    const token = await readFreshToken();
    if (token) return token;

    signal?.throwIfAborted();
    const acquired = await tokenStore.acquireRefreshLock(providerName, {
      waitMs: 0,
      bucket: bucketToUse,
    });
    if (acquired) {
      try {
        return await readFreshToken();
      } finally {
        await releases.release(providerName, bucketToUse);
      }
    }

    const remainingMs = deadline - performance.now();
    if (remainingMs <= 0) return null;
    try {
      await sleep(Math.min(pollDelayMs, remainingMs), undefined, { signal });
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    }
    pollDelayMs = Math.min(pollDelayMs * 2, 1000);
  }
  signal?.throwIfAborted();
  return null;
}

// --------------------------------------------------------------------------
// Execute token refresh under lock
// --------------------------------------------------------------------------

/**
 * Attempt the actual token refresh under the held lock.
 * TOCTOU double-check: re-reads the token after acquiring to detect
 * concurrent refreshes by other processes.
 */
export async function executeTokenRefresh(
  providerName: string,
  bucketToUse: string | undefined,
  token: OAuthToken,
  thirtySecondsFromNow: number,
  tokenStore: TokenStore,
  providerRegistry: ProviderRegistry,
  proactiveRenewalManager: ProactiveRenewalManager,
  signal?: AbortSignal,
  errorPolicy: RefreshErrorPolicy = signal ? 'throw' : 'return-null',
): Promise<OAuthToken | null> {
  try {
    const recheckToken = await tokenStore.getToken(providerName, bucketToUse);
    signal?.throwIfAborted();
    if (recheckToken && recheckToken.expiry > thirtySecondsFromNow) {
      logger.debug(
        () =>
          `[FLOW] Token was refreshed by another process while waiting for lock for ${providerName}`,
      );
      proactiveRenewalManager.scheduleProactiveRenewal(
        providerName,
        bucketToUse,
        recheckToken,
      );
      return recheckToken;
    }

    // Guard: if the refresh_token on disk differs from what we originally read,
    // another process already consumed the single-use refresh token. Skip refresh
    // to avoid replaying a consumed token (which can trigger revocation).
    if (
      recheckToken &&
      token.refresh_token &&
      recheckToken.refresh_token !== token.refresh_token
    ) {
      logger.debug(
        () =>
          `[FLOW] Refresh token changed for ${providerName} — another process refreshed, skipping`,
      );
      return null;
    }

    const provider = providerRegistry.getProvider(providerName);
    if (!provider) return null;

    const refreshedToken = await provider.refreshToken(
      recheckToken ?? token,
      signal,
    );
    if (!refreshedToken) {
      signal?.throwIfAborted();
      logger.debug(
        () => `[FLOW] Token refresh returned null for ${providerName}`,
      );
      return null;
    }

    // Upstream may have consumed a single-use refresh token. Persist its
    // replacement before cancellation can release the refresh lock.
    const mergedToken = mergeRefreshedToken(
      (recheckToken ?? token) as OAuthTokenWithExtras,
      refreshedToken as OAuthTokenWithExtras,
    );
    logger.debug(
      () => `[FLOW] Token refreshed for ${providerName}, saving to store...`,
    );
    await tokenStore.saveToken(providerName, mergedToken, bucketToUse);
    signal?.throwIfAborted();
    proactiveRenewalManager.scheduleProactiveRenewal(
      providerName,
      bucketToUse,
      mergedToken,
    );
    return mergedToken;
  } catch (refreshError) {
    if (signal?.aborted === true || errorPolicy === 'throw') throw refreshError;
    logger.debug(
      () =>
        `[FLOW] Token refresh FAILED for ${providerName}: ${refreshError instanceof Error ? refreshError.message : refreshError}`,
    );
    return null;
  }
}

// --------------------------------------------------------------------------
// Disk-check helpers
// --------------------------------------------------------------------------

/**
 * Try to refresh an expired disk token. Returns the refreshed (merged) token on
 * success, or undefined when refresh is not possible or fails.
 */
export async function tryRefreshDiskToken(
  providerName: string,
  bucketToCheck: string | undefined,
  diskToken: OAuthToken,
  tokenStore: TokenStore,
  providerRegistry: ProviderRegistry,
  signal?: AbortSignal,
): Promise<OAuthToken | undefined> {
  const provider = providerRegistry.getProvider(providerName);
  if (!provider) return undefined;
  try {
    signal?.throwIfAborted();
    const refreshedToken = await provider.refreshToken(diskToken, signal);
    signal?.throwIfAborted();
    if (refreshedToken) {
      const mergedToken = mergeRefreshedToken(
        diskToken as OAuthTokenWithExtras,
        refreshedToken as OAuthTokenWithExtras,
      );
      await tokenStore.saveToken(providerName, mergedToken, bucketToCheck);
      logger.debug(
        () =>
          `[issue1317] Refreshed expired disk token for ${providerName}, skipping OAuth`,
      );
      return mergedToken;
    }
  } catch (refreshError) {
    if (signal?.aborted === true) throw refreshError;
    logger.debug(
      () =>
        `[issue1317] Disk token refresh failed for ${providerName}: ${refreshError instanceof Error ? refreshError.message : refreshError}`,
    );
  }
  return undefined;
}

/**
 * Perform disk check while holding the refresh lock.
 * Returns the token if a usable one exists (valid or refreshable),
 * or undefined to continue to full auth.
 */
export async function performDiskCheckUnderLock(
  providerName: string,
  bucketToCheck: string | undefined,
  tokenStore: TokenStore,
  providerRegistry: ProviderRegistry,
  signal?: AbortSignal,
): Promise<OAuthToken | undefined> {
  signal?.throwIfAborted();
  const diskToken = await tokenStore.getToken(providerName, bucketToCheck);
  signal?.throwIfAborted();
  const thirtySecondsFromNow = Math.floor(Date.now() / 1000) + 30;

  if (diskToken && diskToken.expiry > thirtySecondsFromNow) {
    logger.debug(
      () =>
        `[issue1262/1195] Found valid token on disk for ${providerName}, skipping OAuth`,
    );
    return diskToken;
  }

  // @fix issue1317: expired disk token with refresh_token — try refresh
  if (
    diskToken &&
    typeof diskToken.refresh_token === 'string' &&
    diskToken.refresh_token !== ''
  ) {
    const result = await tryRefreshDiskToken(
      providerName,
      bucketToCheck,
      diskToken,
      tokenStore,
      providerRegistry,
      signal,
    );
    if (result !== undefined) {
      return result;
    }
  }

  return undefined;
}
export async function performDiskCheck(
  providerName: string,
  bucketToCheck: string | undefined,
  tokenStore: TokenStore,
  providerRegistry: ProviderRegistry,
  renewals: ProactiveRenewalManager,
  releases: RefreshLockReleases,
  signal?: AbortSignal,
): Promise<OAuthToken | null | undefined> {
  signal?.throwIfAborted();
  const lockAcquired = await tokenStore.acquireRefreshLock(providerName, {
    waitMs: 5000,
    bucket: bucketToCheck,
  });

  if (lockAcquired) {
    try {
      return await performDiskCheckUnderLock(
        providerName,
        bucketToCheck,
        tokenStore,
        providerRegistry,
        signal,
      );
    } finally {
      await releases.release(providerName, bucketToCheck);
    }
  }

  let diskToken: OAuthToken | null = null;
  try {
    signal?.throwIfAborted();
    diskToken = await tokenStore.getToken(providerName, bucketToCheck);
    signal?.throwIfAborted();
  } catch (error) {
    if (signal?.aborted === true) throw error;
    rethrowIfStoreOutage(error);
    logger.debug(
      `[issue1262/1195] Disk fallback read failed for ${providerName}:`,
      error,
    );
    return undefined;
  }
  const thirtySecondsFromNow = Math.floor(Date.now() / 1000) + 30;
  if (diskToken && diskToken.expiry > thirtySecondsFromNow) {
    logger.debug(
      () =>
        `[issue1262/1195] Found valid token on disk after lock timeout for ${providerName}`,
    );
    renewals.scheduleProactiveRenewal(providerName, bucketToCheck, diskToken);
    return diskToken;
  }
  return undefined;
}

export async function refreshTokenUnderLock(
  providerName: string,
  bucketToUse: string | undefined,
  token: OAuthToken,
  thirtySecondsFromNow: number,
  tokenStore: TokenStore,
  providerRegistry: ProviderRegistry,
  renewals: ProactiveRenewalManager,
  releases: RefreshLockReleases,
  signal?: AbortSignal,
  errorPolicy: RefreshErrorPolicy = signal ? 'throw' : 'return-null',
): Promise<OAuthToken | null> {
  logger.debug(
    () =>
      `[FLOW] Token expired or expiring soon for ${providerName}, attempting refresh with lock...`,
  );

  const lockAcquired = await tokenStore.acquireRefreshLock(providerName, {
    waitMs: 10000,
    bucket: bucketToUse,
  });

  if (!lockAcquired) {
    signal?.throwIfAborted();
    const refreshed = await handleRefreshLockMiss(
      providerName,
      bucketToUse,
      thirtySecondsFromNow,
      tokenStore,
      renewals,
      releases,
      signal,
    );
    if (refreshed === null && errorPolicy === 'report-slot-failure') {
      throw new OAuthSlotRefreshError('lock-wait-failed');
    }
    return refreshed;
  }

  try {
    signal?.throwIfAborted();
    const refreshed = await executeTokenRefresh(
      providerName,
      bucketToUse,
      token,
      thirtySecondsFromNow,
      tokenStore,
      providerRegistry,
      renewals,
      signal,
      errorPolicy,
    );
    if (refreshed === null && errorPolicy === 'report-slot-failure') {
      throw new OAuthSlotRefreshError('refresh-failed');
    }
    return refreshed;
  } finally {
    await releases.release(providerName, bucketToUse);
  }
}
