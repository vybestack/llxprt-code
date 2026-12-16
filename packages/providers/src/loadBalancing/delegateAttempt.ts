/**
 * @license
 * Copyright 2025 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { GenerateChatOptions, IProvider } from '../IProvider.js';
import { RetriesExhaustedError } from '../errors.js';
import {
  hasTransportAttemptRemaining,
  tryConsumeTransportAttempt,
} from '../transportAttemptBudget.js';
import { readAdmittedOAuthBinding } from '../auth/admittedOAuthBinding.js';
import {
  createLinkedAbortController,
  getRequestSignal,
  withRequestSignal,
  type LinkedAbortController,
} from '../utils/abortSignal.js';

/**
 * Admits one dispatch to a member. A member whose OAuth slots are admitted by
 * its own retry owner debits the shared budget once per actual send there, so
 * the router only checks that a send remains; it must not debit twice.
 */
export function requireTransportAttempt(
  options: GenerateChatOptions,
  delegate?: IProvider,
): void {
  const memberDebitsSends =
    delegate?.transportAttemptOwnership === 'physical' ||
    readAdmittedOAuthBinding(options.metadata) !== undefined;
  const admitted = memberDebitsSends
    ? hasTransportAttemptRemaining(options)
    : tryConsumeTransportAttempt(options);
  if (!admitted) {
    const message = 'Transport attempt budget exhausted';
    throw new RetriesExhaustedError(message, 'server_error', {
      cause: new Error(message),
    });
  }
}

export interface DelegateAttempt {
  readonly linked: LinkedAbortController;
  readonly options: GenerateChatOptions;
}

export function createDelegateAttempt(
  options: GenerateChatOptions,
): DelegateAttempt {
  const linked = createLinkedAbortController(getRequestSignal(options));
  return {
    linked,
    options: withRequestSignal(options, linked.controller.signal),
  };
}

export async function* cleanupDelegateAttempt<T>(
  attempt: DelegateAttempt,
  stream: AsyncIterable<T>,
): AsyncGenerator<T> {
  let requestFailed = false;
  let requestFailure: unknown;
  let cleanupFailure: unknown;
  try {
    yield* stream;
  } catch (error) {
    requestFailed = true;
    requestFailure = error;
  } finally {
    attempt.linked.controller.abort();
    try {
      attempt.linked.dispose();
    } catch (error) {
      cleanupFailure = error;
    }
  }
  if (requestFailed) throw requestFailure;
  if (cleanupFailure !== undefined) throw cleanupFailure;
}
