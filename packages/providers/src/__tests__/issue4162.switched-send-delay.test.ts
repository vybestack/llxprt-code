/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Issue #4162: how long the retry owner waits before the first send on the
 * slot a failover moved to.
 */

import { describe, it, expect } from 'bun:test';
import { consumeSwitchedSendDelay } from '../retryFailoverLogic.js';

const MAX_DELAY_MS = 30_000;

function rejectionWithRetryAfter(seconds: number): Error {
  const error = new Error('rejected') as Error & {
    status: number;
    headers: Record<string, string>;
  };
  error.status = 429;
  error.headers = { 'retry-after': String(seconds) };
  return error;
}

function switchedTo(revisit: boolean) {
  return { readLastSwitchRevisited: () => revisit };
}

describe('issue #4162 delay before the first send on a switched slot', () => {
  it('sends at once on a fresh slot after a credential-specific rejection', () => {
    const state = { currentDelay: 1_000 };

    const ms = consumeSwitchedSendDelay(
      switchedTo(false),
      state,
      { error: rejectionWithRetryAfter(300), credentialSpecific: true },
      MAX_DELAY_MS,
    );

    expect(ms).toBe(0);
    expect(state.currentDelay).toBe(1_000);
  });

  it('keeps the provider Retry-After on a fresh slot after a provider-wide error', () => {
    const ms = consumeSwitchedSendDelay(
      switchedTo(false),
      { currentDelay: 1_000 },
      { error: rejectionWithRetryAfter(7), credentialSpecific: false },
      MAX_DELAY_MS,
    );

    expect(ms).toBe(7_000);
  });

  it('backs off on a revisit without the other slot’s Retry-After, and grows the delay', () => {
    const state = { currentDelay: 1_000 };

    const ms = consumeSwitchedSendDelay(
      switchedTo(true),
      state,
      { error: rejectionWithRetryAfter(300), credentialSpecific: true },
      MAX_DELAY_MS,
    );

    expect(ms).toBeGreaterThanOrEqual(700);
    expect(ms).toBeLessThanOrEqual(1_300);
    expect(state.currentDelay).toBe(2_000);
  });

  it('caps the grown revisit delay at the configured maximum', () => {
    const state = { currentDelay: 20_000 };

    consumeSwitchedSendDelay(
      switchedTo(true),
      state,
      { error: new Error('connect ECONNRESET'), credentialSpecific: false },
      MAX_DELAY_MS,
    );

    expect(state.currentDelay).toBe(MAX_DELAY_MS);
  });
});
