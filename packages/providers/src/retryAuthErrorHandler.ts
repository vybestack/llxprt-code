/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DebugLogger } from '@vybestack/llxprt-code-core/debug/DebugLogger.js';
import type { GenerateChatOptions } from './IProvider.js';
import { raceWithAbort } from './utils/abortSignal.js';
import { resolveAuthTokenFromOptions } from './retryAuthTokenResolver.js';

/**
 * Invoke the auth error handler to allow cache invalidation and force-refresh.
 * Resolves true only when the credential the request would now send differs
 * from the one that was rejected.
 */
export async function invokeAuthErrorHandler(
  error: unknown,
  options: GenerateChatOptions,
  errorStatus: number | undefined,
  signal: AbortSignal | undefined,
  providerId: string,
  logger: DebugLogger,
  onFailure?: (error: unknown) => void,
): Promise<boolean> {
  const handleAuthError = options.handleAuthError;
  if (!handleAuthError) return false;
  try {
    const failedAccessToken = await raceWithAbort(
      resolveAuthTokenFromOptions(options),
      signal,
    );
    await raceWithAbort(
      handleAuthError({
        failedAccessToken,
        providerId,
        errorStatus: errorStatus ?? 401,
        signal,
      }),
      signal,
    );
    const refreshedAccessToken = await raceWithAbort(
      resolveAuthTokenFromOptions(options),
      signal,
    );
    return (
      refreshedAccessToken.length > 0 &&
      refreshedAccessToken !== failedAccessToken
    );
  } catch (handlerError) {
    if (signal?.aborted === true) throw handlerError;
    onFailure?.(handlerError);
    logger.debug(
      () =>
        `Auth error handler failed, continuing with retry: ${String(handlerError)} (status ${String(errorStatus)}, ${String(error instanceof Error ? error.name : typeof error)})`,
    );
  }
  return false;
}
