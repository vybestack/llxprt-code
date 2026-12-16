/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The OAuth slot one dispatch is bound to. Credential reads made while the
 * dispatch runs resolve this exact slot for this exact owner and member scope,
 * whatever any other request or the saved profile says.
 */
export interface BoundOAuthAttempt {
  /** OAuth owner that issued the binding. Another owner's reads ignore it. */
  readonly owner: object;
  readonly providerName: string;
  /** Provider and member scope key the slot belongs to. */
  readonly scopeKey: string;
  readonly slot: string;
}

const attempts = new AsyncLocalStorage<BoundOAuthAttempt>();

/** The binding in effect for this owner and provider, if a dispatch is running. */
export function readBoundOAuthAttempt(
  owner: object,
  providerName: string,
): BoundOAuthAttempt | undefined {
  const attempt = attempts.getStore();
  if (
    attempt === undefined ||
    attempt.owner !== owner ||
    attempt.providerName !== providerName
  ) {
    return undefined;
  }
  return attempt;
}

/** Runs a credential read bound to one slot. */
export function runInOAuthAttempt<T>(
  attempt: BoundOAuthAttempt,
  read: () => T,
): T {
  return attempts.run(attempt, read);
}

/**
 * Wraps a provider stream so every step of it, including the first one that
 * starts the provider, executes inside the attempt binding. Async generator
 * bodies run in the context of whoever calls `next()`, so binding only the
 * creation call would not reach the credential read.
 */
export async function* bindStreamToOAuthAttempt<T>(
  attempt: BoundOAuthAttempt,
  createStream: () => AsyncIterableIterator<T>,
): AsyncGenerator<T> {
  const iterator = attempts.run(attempt, createStream);
  let finished = false;
  try {
    for (;;) {
      const result = await attempts.run(attempt, () => iterator.next());
      if (result.done === true) {
        finished = true;
        return;
      }
      yield result.value;
    }
  } finally {
    if (!finished) await attempts.run(attempt, () => iterator.return?.());
  }
}
