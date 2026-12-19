/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { getErrorStatus } from '@vybestack/llxprt-code-core/utils/retry.js';
import { readErrorResponseHeader } from '../errorResponseHeaders.js';

/**
 * A Claude subscription request rejected because the account is past one of
 * its usage windows (5-hour, weekly, per-model weekly or usage credit).
 */
export interface AnthropicSubscriptionRejection {
  /** The binding window, e.g. `five_hour`, `seven_day`, `seven_day_opus`. */
  readonly claim?: string;
  /** When the binding window resets, in epoch milliseconds. */
  readonly resetAtMs?: number;
}

const STATUS_HEADER = 'anthropic-ratelimit-unified-status';
const CLAIM_HEADER = 'anthropic-ratelimit-unified-representative-claim';
const RESET_HEADER = 'anthropic-ratelimit-unified-reset';

/**
 * Reads the Claude subscription ("unified") rate-limit rejection from a 429.
 *
 * The `anthropic-ratelimit-unified-*` headers are not publicly documented, so
 * every value is parsed defensively: a malformed claim or reset is dropped,
 * not trusted. Only a 429 whose unified status is `rejected` qualifies; an
 * `allowed_warning` response or a plain throttle without these headers is not
 * a subscription limit.
 */
export function readAnthropicSubscriptionRejection(
  error: unknown,
): AnthropicSubscriptionRejection | undefined {
  if (getErrorStatus(error) !== 429) return undefined;
  const status = readErrorResponseHeader(error, STATUS_HEADER);
  if (status?.trim().toLowerCase() !== 'rejected') return undefined;
  const claim = parseClaim(readErrorResponseHeader(error, CLAIM_HEADER));
  const resetAtMs = parseEpochSeconds(
    readErrorResponseHeader(error, RESET_HEADER),
  );
  return {
    ...(claim === undefined ? {} : { claim }),
    ...(resetAtMs === undefined ? {} : { resetAtMs }),
  };
}

function parseClaim(raw: string | undefined): string | undefined {
  const claim = raw?.trim().toLowerCase();
  return claim !== undefined && /^[a-z0-9_]+$/.test(claim) ? claim : undefined;
}

function parseEpochSeconds(raw: string | undefined): number | undefined {
  const value = raw?.trim();
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  const ms = Number(value) * 1000;
  return Number.isSafeInteger(ms) ? ms : undefined;
}
