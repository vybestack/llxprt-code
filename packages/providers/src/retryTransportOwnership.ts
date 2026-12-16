/**
 * @license
 * Copyright 2025 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { RetriesExhaustedError } from './errors.js';
import type { GenerateChatOptions, IProvider } from './IProvider.js';
import {
  tryConsumeTransportAttempt,
  type TransportAttemptBudget,
} from './transportAttemptBudget.js';

export function providerOwnsTransportAttempts(provider: IProvider): boolean {
  return provider.transportAttemptOwnership !== undefined;
}

export function beginProviderTransportAttempt(
  providerOwnsAttempts: boolean,
  options: GenerateChatOptions,
): void {
  if (!providerOwnsAttempts) tryConsumeTransportAttempt(options);
}

export function accountProviderAttempt(
  provider: IProvider,
  options: GenerateChatOptions,
  budget: TransportAttemptBudget,
  usedBefore: number,
): void {
  if (
    provider.transportAttemptOwnership === 'provider' &&
    budget.used === usedBefore
  ) {
    tryConsumeTransportAttempt(options);
  }
}

export function createInitialRetryState(initialDelayMs: number): {
  attempt: number;
  currentDelay: number;
  consecutive429s: number;
  consecutiveAuthErrors: number;
  consecutiveNetworkErrors: number;
  consecutiveServerErrors: number;
} {
  return {
    attempt: 0,
    currentDelay: initialDelayMs,
    consecutive429s: 0,
    consecutiveAuthErrors: 0,
    consecutiveNetworkErrors: 0,
    consecutiveServerErrors: 0,
  };
}

export function transportBudgetExhaustedError(
  cause?: unknown,
): RetriesExhaustedError {
  const message = 'Transport attempt budget exhausted';
  return new RetriesExhaustedError(message, 'server_error', {
    cause: new Error(message, { cause }),
  });
}

export function requirePhysicalTransportAttempt(
  options: Pick<GenerateChatOptions, 'metadata'>,
): void {
  if (!tryConsumeTransportAttempt(options))
    throw transportBudgetExhaustedError();
}
