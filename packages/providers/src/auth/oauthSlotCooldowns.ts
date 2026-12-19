/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DebugLogger } from '@vybestack/llxprt-code-core/debug/DebugLogger.js';
import { Storage } from '@vybestack/llxprt-code-storage';
import { MAX_QUOTA_WINDOW_MS } from '../utils/quotaExhaustion.js';

const logger = new DebugLogger('llxprt:oauth:slot-cooldowns');

/**
 * A slot that answered with a usage-window rejection and cannot serve again
 * before its reset. `scope` is `account` when the whole account is out, or a
 * model family (`opus`, `sonnet`) when only that family's window is.
 */
export interface SlotCooldown {
  readonly provider: string;
  readonly slot: string;
  readonly scope: string;
  readonly resetAtMs: number;
  /** When the rejection was seen; a request admitted later is not stale. */
  readonly recordedAtMs: number;
}

/** Which cooldowns a served request disproves. */
export interface SlotServedClearance {
  readonly provider: string;
  readonly slot: string;
  /** The model that was served; only cooldowns that bind it are cleared. */
  readonly model?: string;
  /**
   * When the serving request was admitted. A cooldown recorded after that,
   * by another request or process, is newer evidence and is kept.
   */
  readonly admittedAtMs: number;
}

/** Shared memory of slots that are out of quota until a known time. */
export interface SlotCooldownStore {
  /** Cooldowns for the provider whose reset is still in the future. */
  read(provider: string): Promise<SlotCooldown[]>;
  record(cooldown: SlotCooldown): Promise<void>;
  /** Forgets the cooldowns a successful request on the slot disproves. */
  clearServed(served: SlotServedClearance): Promise<void>;
  /** Forgets every cooldown of one slot, e.g. on an explicit user choice. */
  clear(provider: string, slot: string): Promise<void>;
}

export const ACCOUNT_COOLDOWN_SCOPE = 'account';

/**
 * Claims known to bind one model family. Any other claim, including ones not
 * seen yet, benches the whole account: treating a family window as
 * account-wide only reorders buckets, while the reverse sends requests back
 * to an exhausted bucket.
 */
const FAMILY_BY_CLAIM: ReadonlyMap<string, string> = new Map([
  ['seven_day_opus', 'opus'],
  ['seven_day_sonnet', 'sonnet'],
]);

/** The part of the account a usage-window claim binds. */
export function cooldownScopeForClaim(claim: string | undefined): string {
  return (
    (claim === undefined ? undefined : FAMILY_BY_CLAIM.get(claim)) ??
    ACCOUNT_COOLDOWN_SCOPE
  );
}

/**
 * Whether a cooldown keeps a slot from serving this model. A family cooldown
 * applies only when the model is known to belong to that family.
 */
export function cooldownAppliesTo(
  cooldown: Pick<SlotCooldown, 'scope'>,
  model: string | undefined,
): boolean {
  if (cooldown.scope === ACCOUNT_COOLDOWN_SCOPE) return true;
  return model?.toLowerCase().includes(cooldown.scope) === true;
}

function isSlotCooldown(value: unknown): value is SlotCooldown {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Record<string, unknown>;
  const named = ['provider', 'slot', 'scope'].every(
    (field) => typeof entry[field] === 'string',
  );
  const timed = ['resetAtMs', 'recordedAtMs'].every((field) =>
    Number.isFinite(entry[field]),
  );
  return named && timed;
}

/**
 * Cooldowns kept in one small JSON file so every llxprt process on the machine
 * skips a slot another process already found out of quota. The file is
 * advisory: the next rejection records a slot again, so a write lost to a
 * concurrent writer costs at most one more rejected send. Writes go to a
 * temporary file that is renamed over the old one, so a reader never sees a
 * half-written file. Any process may rewrite the file at any time, so an
 * unreadable or malformed file is treated as empty, and a failed write is
 * logged rather than failing the request that tried to record it.
 */
export class FileSlotCooldownStore implements SlotCooldownStore {
  private writeTail: Promise<void> = Promise.resolve();

  constructor(
    private readonly filePath: string,
    private readonly now: () => number = Date.now,
  ) {}

  async read(provider: string): Promise<SlotCooldown[]> {
    const nowMs = this.now();
    return (await this.readAll()).filter(
      (entry) => entry.provider === provider && entry.resetAtMs > nowMs,
    );
  }

  /**
   * Records that the slot is out for this scope. When the scope is already
   * out, the later reset and the later rejection both win: a shorter window
   * rejecting later (a 5-hour limit inside a weekly one) does not shorten the
   * bench, and a request admitted before the newer rejection cannot clear it.
   * Only a served request or an explicit switch clears it early.
   */
  async record(cooldown: SlotCooldown): Promise<void> {
    if (cooldown.resetAtMs <= this.now()) return;
    await this.serialized(async () => {
      const live = await this.readLive();
      const existing = live.find((entry) => sameSlotScope(entry, cooldown));
      const merged: SlotCooldown =
        existing === undefined
          ? cooldown
          : {
              ...cooldown,
              resetAtMs: Math.max(existing.resetAtMs, cooldown.resetAtMs),
              recordedAtMs: Math.max(
                existing.recordedAtMs,
                cooldown.recordedAtMs,
              ),
            };
      const kept = live.filter((entry) => !sameSlotScope(entry, cooldown));
      await this.write([...kept, merged]);
    });
  }

  async clearServed(served: SlotServedClearance): Promise<void> {
    await this.removeWhere(
      (entry) =>
        entry.provider === served.provider &&
        entry.slot === served.slot &&
        entry.recordedAtMs <= served.admittedAtMs &&
        cooldownAppliesTo(entry, served.model),
    );
  }

  async clear(provider: string, slot: string): Promise<void> {
    await this.removeWhere(
      (entry) => entry.provider === provider && entry.slot === slot,
    );
  }

  private async removeWhere(
    matches: (entry: SlotCooldown) => boolean,
  ): Promise<void> {
    await this.serialized(async () => {
      const entries = await this.readLive();
      const kept = entries.filter((entry) => !matches(entry));
      if (kept.length !== entries.length) await this.write(kept);
    });
  }

  /**
   * Chains this store's read-modify-writes so concurrent requests cannot drop
   * each other's entry. Other stores and processes may still interleave; the
   * file is advisory and a lost entry costs one rejected send.
   */
  private serialized(update: () => Promise<void>): Promise<void> {
    const next = this.writeTail.then(update);
    this.writeTail = next.catch(() => undefined);
    return next;
  }

  private async readLive(): Promise<SlotCooldown[]> {
    const nowMs = this.now();
    return (await this.readAll()).filter((entry) => entry.resetAtMs > nowMs);
  }

  private async readAll(): Promise<SlotCooldown[]> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        logger.warn(`Cannot read slot cooldowns ${this.filePath}: ${error}`);
      return [];
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      // The file is shared input: a reset no window could reach is capped.
      const latestReset = this.now() + MAX_QUOTA_WINDOW_MS;
      return parsed.filter(isSlotCooldown).map((entry) => ({
        ...entry,
        resetAtMs: Math.min(entry.resetAtMs, latestReset),
      }));
    } catch (error) {
      logger.debug(() => `Ignoring unreadable slot cooldown file: ${error}`);
      return [];
    }
  }

  private async write(entries: readonly SlotCooldown[]): Promise<void> {
    const dir = path.dirname(this.filePath);
    const temp = path.join(
      dir,
      `.${path.basename(this.filePath)}.${process.pid}.${randomUUID()}.tmp`,
    );
    try {
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      await fs.writeFile(temp, JSON.stringify(entries), { mode: 0o600 });
      await fs.rename(temp, this.filePath);
    } catch (error) {
      logger.warn(`Cannot write slot cooldowns ${this.filePath}: ${error}`);
      await fs.rm(temp, { force: true }).catch((cleanupError: unknown) => {
        logger.debug(() => `Cannot remove ${temp}: ${cleanupError}`);
      });
    }
  }
}

/**
 * The machine-wide cooldown file, next to the OAuth locks in the log/state
 * directory so every process that shares those locks shares the cooldowns.
 */
export function createDefaultSlotCooldownStore(): FileSlotCooldownStore {
  return new FileSlotCooldownStore(
    path.join(Storage.getGlobalLogDir(), 'oauth', 'slot-cooldowns.json'),
  );
}

function sameSlotScope(left: SlotCooldown, right: SlotCooldown): boolean {
  return (
    left.provider === right.provider &&
    left.slot === right.slot &&
    left.scope === right.scope
  );
}

/** Puts slots that are cooling down for this model behind the others, soonest reset first. */
export function orderSlotsByCooldown(
  slots: readonly string[],
  cooldowns: readonly SlotCooldown[],
  model: string | undefined,
): { readonly ready: string[]; readonly cooling: string[] } {
  const resetBySlot = new Map<string, number>();
  for (const cooldown of cooldowns) {
    if (!cooldownAppliesTo(cooldown, model)) continue;
    const known = resetBySlot.get(cooldown.slot);
    resetBySlot.set(
      cooldown.slot,
      Math.max(known ?? cooldown.resetAtMs, cooldown.resetAtMs),
    );
  }
  const ready = slots.filter((slot) => !resetBySlot.has(slot));
  const cooling = slots
    .filter((slot) => resetBySlot.has(slot))
    .sort((a, b) => resetBySlot.get(a)! - resetBySlot.get(b)!);
  return { ready, cooling };
}
