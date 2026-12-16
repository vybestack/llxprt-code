/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ResolveAuthOptions } from '@vybestack/llxprt-code-auth/precedence.js';

export interface BoundOAuthAttempt {
  readonly owner: object;
  readonly providerName: string;
  readonly readToken: NonNullable<ResolveAuthOptions['readOAuthToken']>;
}

export function matchOAuthAttempt(
  attempt: BoundOAuthAttempt | undefined,
  owner: object | undefined,
  providerName: string | undefined,
): BoundOAuthAttempt | undefined {
  return attempt !== undefined &&
    attempt.owner === owner &&
    attempt.providerName === providerName
    ? attempt
    : undefined;
}
