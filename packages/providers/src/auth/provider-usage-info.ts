import type { NetworkFetch } from '@vybestack/llxprt-code-core/utils/fetch.js';
/**
 * @license
 * Copyright 2025 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @plan:PLAN-20260603-ISSUE1584.P12
 * @requirement:REQ-API-001
 * @pseudocode consumer-migration.md lines 10-15
 */

/**
 * Provider usage and auth-priority query functions.
 * These are pure functions that receive dependencies as parameters,
 * with no coupling to OAuthManager internals.
 */

import { DebugLogger } from '@vybestack/llxprt-code-core/debug/DebugLogger.js';
import {
  CodexOAuthTokenSchema,
  type IOAuthSettingsProvider,
} from '@vybestack/llxprt-code-auth';
import type { TokenStore } from './types.js';
import type { CodexRateLimitResetCreditsResponse } from '../openai/codexRateLimitReset.js';

const logger = new DebugLogger('llxprt:oauth:provider-usage');

/**
 * Get Anthropic usage information from OAuth endpoint for a specific bucket.
 * Returns full usage data for Claude Code/Max plans.
 * Only works with OAuth tokens (sk-ant-oat01-...), not API keys.
 *
 * @param tokenStore - Token store to read from
 * @param bucket - Bucket to fetch usage for (required; caller resolves default)
 */
export async function getAnthropicUsageInfo(
  requestFetch: NetworkFetch,
  tokenStore: TokenStore,
  bucket?: string,
): Promise<Record<string, unknown> | null> {
  const bucketToUse = bucket ?? 'default';
  const token = await tokenStore.getToken('claudecode', bucketToUse);

  if (!token) {
    return null;
  }

  try {
    const { fetchAnthropicUsage } = await import(
      '@vybestack/llxprt-code-providers'
    );
    return await fetchAnthropicUsage(requestFetch, token.access_token);
  } catch (error) {
    logger.debug(
      `Error fetching Anthropic usage info for bucket ${bucketToUse}:`,
      error,
    );
    return null;
  }
}

async function fetchAndStoreTokenUsage(
  providerLabel: string,
  bucket: string,
  accessToken: string,
  fetchFn: (
    token: string,
  ) => Promise<Record<string, unknown> | null | undefined>,
  result: Map<string, Record<string, unknown>>,
  logger: DebugLogger,
): Promise<void> {
  try {
    const usageInfo = await fetchFn(accessToken);
    if (usageInfo) {
      result.set(bucket, usageInfo);
    }
  } catch (error) {
    logger.debug(
      `Error fetching ${providerLabel} usage info for bucket ${bucket}:`,
      error,
    );
  }
}

async function fetchAndStoreCodexUsage(
  bucket: string,
  accessToken: string,
  accountId: string,
  codexBaseUrl: string | undefined,
  fetchFn: (
    token: string,
    accountId: string,
    baseUrl?: string,
  ) => Promise<Record<string, unknown> | null | undefined>,
  result: Map<string, Record<string, unknown>>,
  logger: DebugLogger,
): Promise<void> {
  try {
    const usageInfo = await fetchFn(accessToken, accountId, codexBaseUrl);
    if (usageInfo) {
      result.set(bucket, usageInfo);
    }
  } catch (error) {
    logger.debug(
      `Error fetching Codex usage info for bucket ${bucket}:`,
      error,
    );
  }
}

/**
 * Get Anthropic usage information for all authenticated buckets.
 * Returns a map of bucket name to usage info for all buckets that have
 * valid, non-expired OAuth tokens.
 *
 * @param tokenStore - Token store to read from
 */
export async function getAllAnthropicUsageInfo(
  requestFetch: NetworkFetch,
  tokenStore: TokenStore,
): Promise<Map<string, Record<string, unknown>>> {
  const result = new Map<string, Record<string, unknown>>();

  const buckets = await tokenStore.listBuckets('claudecode');
  const bucketsToCheck = buckets.length > 0 ? buckets : ['default'];

  const { fetchAnthropicUsage } = await import(
    '@vybestack/llxprt-code-providers'
  );

  for (const bucket of bucketsToCheck) {
    const token = await tokenStore.getToken('claudecode', bucket);
    if (!token) {
      continue;
    }

    const nowInSeconds = Math.floor(Date.now() / 1000);
    if (
      token.expiry > nowInSeconds &&
      token.access_token.startsWith('sk-ant-oat01-')
    ) {
      await fetchAndStoreTokenUsage(
        'Anthropic',
        bucket,
        token.access_token,
        (token) => fetchAnthropicUsage(requestFetch, token),
        result,
        logger,
      );
    }
  }

  return result;
}

/**
 * Get Antigravity usage information for all authenticated buckets.
 * Returns a map of bucket name to usage info for all buckets that have
 * valid, non-expired OAuth tokens.
 *
 * @param tokenStore - Token store to read from
 */
export async function getAllAntigravityUsageInfo(
  requestFetch: NetworkFetch,
  tokenStore: TokenStore,
): Promise<Map<string, Record<string, unknown>>> {
  const result = new Map<string, Record<string, unknown>>();

  const buckets = await tokenStore.listBuckets('google-antigravity');
  const bucketsToCheck = buckets.length > 0 ? buckets : ['default'];

  const { fetchAntigravityUsage } = await import(
    '@vybestack/llxprt-code-providers'
  );

  for (const bucket of bucketsToCheck) {
    const token = await tokenStore.getToken('google-antigravity', bucket);
    if (!token) {
      continue;
    }

    const nowInSeconds = Math.floor(Date.now() / 1000);
    if (token.expiry > nowInSeconds) {
      await fetchAndStoreTokenUsage(
        'Antigravity',
        bucket,
        token.access_token,
        (token) => fetchAntigravityUsage(requestFetch, token),
        result,
        logger,
      );
    }
  }

  return result;
}

/**
 * Get Codex usage information for all authenticated buckets.
 * Returns a map of bucket name to usage info for all buckets that have
 * valid, non-expired OAuth tokens with an account_id field.
 *
 * @param tokenStore - Token store to read from
 * @param config - Optional Config for base-url resolution
 */
export async function getAllCodexUsageInfo(
  requestFetch: NetworkFetch,
  tokenStore: TokenStore,
  baseUrl?: string,
): Promise<Map<string, Record<string, unknown>>> {
  const result = new Map<string, Record<string, unknown>>();

  const buckets = await tokenStore.listBuckets('codex');
  const bucketsToCheck = buckets.length > 0 ? buckets : ['default'];

  const { fetchCodexUsage } = await import('@vybestack/llxprt-code-providers');

  for (const bucket of bucketsToCheck) {
    const token = await tokenStore.getToken('codex', bucket);
    if (!token) {
      continue;
    }

    const nowInSeconds = Math.floor(Date.now() / 1000);
    const tokenObj = token as Record<string, unknown>;
    const accountId =
      typeof tokenObj['account_id'] === 'string'
        ? tokenObj['account_id']
        : undefined;

    if (token.expiry > nowInSeconds && accountId) {
      const runtimeBaseUrl = baseUrl;
      const codexBaseUrl =
        typeof runtimeBaseUrl === 'string' && runtimeBaseUrl.trim() !== ''
          ? runtimeBaseUrl
          : undefined;
      await fetchAndStoreCodexUsage(
        bucket,
        token.access_token,
        accountId,
        codexBaseUrl,
        (token, accountId, baseUrl) =>
          fetchCodexUsage(requestFetch, token, accountId, baseUrl),
        result,
        logger,
      );
    }
  }

  return result;
}

async function fetchAndStoreCodexResetCredits(
  bucket: string,
  accessToken: string,
  accountId: string,
  codexBaseUrl: string | undefined,
  fetchFn: (
    token: string,
    accountId: string,
    baseUrl?: string,
  ) => Promise<CodexRateLimitResetCreditsResponse | null>,
  result: Map<string, CodexRateLimitResetCreditsResponse>,
  logger: DebugLogger,
): Promise<void> {
  try {
    const creditsInfo = await fetchFn(accessToken, accountId, codexBaseUrl);
    if (creditsInfo) {
      result.set(bucket, creditsInfo);
    }
  } catch (error) {
    logger.debug(
      `Error fetching Codex reset credits for bucket ${bucket}:`,
      error,
    );
  }
}

/**
 * Get Codex rate-limit-reset credits for all authenticated buckets.
 * Returns a map of bucket name to reset-credits info for all buckets that
 * have valid, non-expired OAuth tokens with an account_id field.
 *
 * @param tokenStore - Token store to read from
 * @param config - Optional Config for base-url resolution
 */
export async function getAllCodexRateLimitResetCredits(
  requestFetch: NetworkFetch,
  tokenStore: TokenStore,
  baseUrl?: string,
): Promise<Map<string, CodexRateLimitResetCreditsResponse>> {
  const result = new Map<string, CodexRateLimitResetCreditsResponse>();

  const buckets = await tokenStore.listBuckets('codex');
  const bucketsToCheck = buckets.length > 0 ? buckets : ['default'];

  const { fetchCodexRateLimitResetCredits } = await import(
    '@vybestack/llxprt-code-providers'
  );

  // The base-url does not depend on the bucket, so resolve it once before the
  // loop instead of recomputing it per iteration.
  const runtimeBaseUrl = baseUrl;
  const codexBaseUrl =
    typeof runtimeBaseUrl === 'string' && runtimeBaseUrl.trim() !== ''
      ? runtimeBaseUrl
      : undefined;

  // Neither the base-url nor the current time depends on the bucket, so both
  // are resolved once before the loop instead of recomputing them per bucket.
  const nowInSeconds = Math.floor(Date.now() / 1000);

  for (const bucket of bucketsToCheck) {
    const token = await tokenStore.getToken('codex', bucket);
    const parsedToken = token
      ? CodexOAuthTokenSchema.safeParse(token)
      : undefined;

    if (
      parsedToken?.success === true &&
      parsedToken.data.expiry > nowInSeconds
    ) {
      await fetchAndStoreCodexResetCredits(
        bucket,
        parsedToken.data.access_token,
        parsedToken.data.account_id,
        codexBaseUrl,
        (token, accountId, baseUrl) =>
          fetchCodexRateLimitResetCredits(
            requestFetch,
            token,
            accountId,
            baseUrl,
          ),
        result,
        logger,
      );
    }
  }

  return result;
}

/**
 * Check for higher priority authentication methods for a provider.
 * Returns a string describing the higher-priority auth if one exists,
 * null if OAuth is the appropriate auth method to use.
 *
 * The settings reader (typically the caller's SettingsService) is received
 * explicitly (issue #2616): when it is supplied the `authOnly` global is
 * consulted through it, and when it is absent the authOnly check is
 * skipped — the same behavior today's catch branch produced.
 *
 * @param providerName - Name of the provider to check
 * @param settings - Loaded settings to inspect for API keys / keyfiles / base URLs
 * @param settingsReader - Explicit reader for the `authOnly` global; optional
 */
export async function getHigherPriorityAuth(
  providerName: string,
  settings: IOAuthSettingsProvider | undefined,
  authOnly: boolean = false,
): Promise<string | null> {
  if (!settings) {
    return null;
  }

  if (authOnly) return null;

  if (settings.getProviderApiKey(providerName)) {
    return 'API Key';
  }

  if (settings.getProviderKeyfile(providerName)) {
    return 'Keyfile';
  }

  const envKeyName = `${providerName.toUpperCase()}_API_KEY`;
  if (process.env[envKeyName]) {
    return 'Environment Variable';
  }

  return null;
}
