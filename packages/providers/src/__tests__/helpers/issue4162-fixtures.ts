/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Issue #4162 fixtures for the routing harness: a Claude subscription 429
 * past its usage window, and a quota cooldown file private to one harness.
 */

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Storage } from '@vybestack/llxprt-code-storage';
import { FileSlotCooldownStore } from '../../auth/oauthSlotCooldowns.js';

/** Seconds until the fixture's subscription window resets. */
export const SUBSCRIPTION_RESET_SECONDS = 3 * 24 * 3600;

/**
 * A Claude subscription 429 for an account past a usage window: the unified
 * rate-limit headers say `rejected`, name the binding window and its reset,
 * and Retry-After asks for the 5-minute cap.
 */
export function subscriptionLimitResponse(
  claim = 'seven_day',
  nowMs = Date.now(),
): Response {
  const reset = Math.floor(nowMs / 1000) + SUBSCRIPTION_RESET_SECONDS;
  return Response.json(
    {
      type: 'error',
      error: {
        type: 'rate_limit_error',
        message:
          'This request would exceed your account’s rate limit. Please try again later.',
      },
    },
    {
      status: 429,
      headers: {
        'anthropic-ratelimit-unified-status': 'rejected',
        'anthropic-ratelimit-unified-representative-claim': claim,
        'anthropic-ratelimit-unified-reset': String(reset),
        'retry-after': '300',
      },
    },
  );
}

/**
 * The real file-backed cooldown store, in a file of its own under the test
 * process's isolated log directory, so a quota rejection in one harness never
 * reorders slots in another. Cross-process sharing is exercised by passing the
 * same store file to two harnesses.
 */
export function harnessSlotCooldowns(): FileSlotCooldownStore {
  return new FileSlotCooldownStore(
    path.join(
      Storage.getGlobalLogDir(),
      'oauth',
      `slot-cooldowns-${randomUUID()}.json`,
    ),
  );
}
