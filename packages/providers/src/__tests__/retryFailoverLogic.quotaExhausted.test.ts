/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Issue #4149: a provider that says the account's quota is exhausted cannot be
 * helped by retrying the same slot, so bucket rotation starts at once. A plain
 * throttle is not that evidence and keeps its bounded same-slot retry.
 */

import { describe, it, expect } from 'bun:test';
import {
  shouldFailoverNow,
  type FailoverState,
} from '../retryFailoverLogic.js';

const firstFailure: FailoverState = {
  consecutive429s: 1,
  consecutiveNetworkErrors: 0,
  consecutiveAuthErrors: 0,
  consecutiveServerErrors: 0,
  attempt: 1,
  currentDelay: 0,
};

const twoSlots = {
  tryBucketFailover: async (): Promise<boolean> => true,
  readFailoverBuckets: (): string[] => ['a', 'b'],
};

function rateLimit(body: Record<string, unknown>): Error {
  return Object.assign(new Error('rate limited'), { status: 429, ...body });
}

describe('bucket rotation on explicit quota exhaustion (issue #4149)', () => {
  it('rotates on the first rejection when the provider reports an exhausted quota', () => {
    const exhausted = rateLimit({ error: { code: 'insufficient_quota' } });

    expect(shouldFailoverNow(firstFailure, 6, exhausted, twoSlots, 1)).toBe(
      true,
    );
  });

  it('recognizes the exhausted-quota code in the Codex detail envelope', () => {
    const exhausted = rateLimit({
      detail: { code: 'billing_hard_limit_reached' },
    });

    expect(shouldFailoverNow(firstFailure, 6, exhausted, twoSlots, 1)).toBe(
      true,
    );
  });

  it('keeps the same-slot retry for a plain throttle with no quota evidence', () => {
    const throttle = rateLimit({ error: { code: 'rate_limit_exceeded' } });

    expect(shouldFailoverNow(firstFailure, 6, throttle, twoSlots, 1)).toBe(
      false,
    );
  });

  it('rotates a plain throttle once the same-slot ceiling is passed', () => {
    const throttle = rateLimit({ error: { code: 'rate_limit_exceeded' } });
    const secondFailure = { ...firstFailure, consecutive429s: 2, attempt: 2 };

    expect(shouldFailoverNow(secondFailure, 6, throttle, twoSlots, 1)).toBe(
      true,
    );
  });

  it('does not rotate when there is only one slot to use', () => {
    const exhausted = rateLimit({ error: { code: 'insufficient_quota' } });
    const oneSlot = { ...twoSlots, readFailoverBuckets: (): string[] => [] };

    expect(shouldFailoverNow(firstFailure, 6, exhausted, oneSlot, 1)).toBe(
      false,
    );
  });
});
