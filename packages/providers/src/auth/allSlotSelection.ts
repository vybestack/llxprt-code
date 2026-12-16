/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { OAuthSlotPoolError } from '../errors.js';

const DEFAULT_SLOT = 'default';

function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

/**
 * Turns a provider's stored slot listing into the one list an `{all}` request
 * visits: each name once, `default` first when the store has it, the rest by
 * code-unit order so the result does not depend on locale or store ordering.
 * `default` is never added when absent.
 */
export function orderStoredSlots(listing: readonly string[]): string[] {
  const unique = [...new Set(listing)];
  const rest = unique
    .filter((slot) => slot !== DEFAULT_SLOT)
    .sort(compareCodeUnits);
  return unique.includes(DEFAULT_SLOT) ? [DEFAULT_SLOT, ...rest] : rest;
}

/** Lists the provider's stored slots; a store failure is typed, never an empty pool. */
export async function listStoredSlots(
  providerName: string,
  listBuckets: (provider: string) => Promise<string[]>,
): Promise<string[]> {
  let listing: string[];
  try {
    listing = await listBuckets(providerName);
  } catch (cause) {
    throw new OAuthSlotPoolError('discovery-failed', providerName, { cause });
  }
  return orderStoredSlots(listing);
}

/** The slots an `{all}` request may visit; an empty pool is typed, not a default. */
export async function enumerateStoredSlots(
  providerName: string,
  listBuckets: (provider: string) => Promise<string[]>,
): Promise<string[]> {
  const slots = await listStoredSlots(providerName, listBuckets);
  if (slots.length === 0)
    throw new OAuthSlotPoolError('pool-empty', providerName);
  return slots;
}
