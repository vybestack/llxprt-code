/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Issue #4162: once a bucket answers with a usage-window rejection, every
 * llxprt process on the machine should start on another bucket until that
 * window resets, instead of spending a request (and a Retry-After wait) on
 * the exhausted one first. Two harnesses that share only the cooldown file
 * stand in for two llxprt processes.
 */

import { afterEach, describe, it, expect } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ANTHROPIC_ORIGIN,
  OPUS_MODEL,
  RoutingHarness,
  SLOT_TOKENS,
  runRequest,
} from './helpers/issue4149-routing-harness.js';
import { SUBSCRIPTION_RESET_SECONDS } from './helpers/issue4162-fixtures.js';
import {
  FileSlotCooldownStore,
  cooldownScopeForClaim,
} from '../auth/oauthSlotCooldowns.js';

const SONNET_MODEL = 'claude-sonnet-4-20250514';

const tempDirs: string[] = [];

async function removeTempDirs(): Promise<void> {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
}

async function cooldownFile(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'llxprt-4162-cooldowns-'));
  tempDirs.push(dir);
  return path.join(dir, 'slot-cooldowns.json');
}

function options(
  harness: RoutingHarness,
  model: string = OPUS_MODEL,
): ReturnType<RoutingHarness['requestOptions']> {
  return harness.requestOptions('claudecode', {
    metadata: { profileId: harness.opusMember.name },
    resolved: { model, baseURL: ANTHROPIC_ORIGIN },
  });
}

/** A first process finds slot A past its window and is served by B. */
async function exhaustSlotA(
  store: FileSlotCooldownStore,
  reply: 'subscription-limit' | 'opus-limit' = 'subscription-limit',
): Promise<void> {
  const first = await RoutingHarness.create({ slotCooldowns: store });
  first.network.respondWith((send) =>
    send.credential === SLOT_TOKENS.a ? reply : 'ok',
  );
  const result = await runRequest(first.standaloneOpus(), options(first));
  expect(result).toStrictEqual({ text: 'opus-served' });
  expect(first.network.trace()).toStrictEqual(['opus/a', 'opus/b']);
}

describe('issue #4162 quota cooldowns shared between processes', () => {
  afterEach(removeTempDirs);

  it('starts a new process on the live bucket while the other is out of quota', async () => {
    const file = await cooldownFile();
    await exhaustSlotA(new FileSlotCooldownStore(file));

    const second = await RoutingHarness.create({
      slotCooldowns: new FileSlotCooldownStore(file),
    });
    const result = await runRequest(second.standaloneOpus(), options(second));

    expect(result).toStrictEqual({ text: 'opus-served' });
    expect(second.network.trace()).toStrictEqual(['opus/b']);
  });

  it('starts on the first bucket again once its window has reset', async () => {
    const file = await cooldownFile();
    await exhaustSlotA(new FileSlotCooldownStore(file));

    const afterReset = Date.now() + (SUBSCRIPTION_RESET_SECONDS + 60) * 1000;
    const later = await RoutingHarness.create({
      slotCooldowns: new FileSlotCooldownStore(file, () => afterReset),
    });
    await runRequest(later.standaloneOpus(), options(later));

    expect(later.network.trace()).toStrictEqual(['opus/a']);
  });

  it('still uses a bucket for Sonnet when only its Opus window is exhausted', async () => {
    const file = await cooldownFile();
    await exhaustSlotA(new FileSlotCooldownStore(file), 'opus-limit');

    const opus = await RoutingHarness.create({
      slotCooldowns: new FileSlotCooldownStore(file),
    });
    await runRequest(opus.standaloneOpus(), options(opus));
    const sonnet = await RoutingHarness.create({
      slotCooldowns: new FileSlotCooldownStore(file),
    });
    await runRequest(sonnet.standaloneOpus(), options(sonnet, SONNET_MODEL));

    expect(opus.network.trace()).toStrictEqual(['opus/b']);
    expect(sonnet.network.trace()).toStrictEqual(['opus/a']);
  });

  it('admits a request by the model the session policy sends, not the provider default', async () => {
    const file = await cooldownFile();
    await exhaustSlotA(new FileSlotCooldownStore(file), 'opus-limit');
    const sonnet = await RoutingHarness.create({
      slotCooldowns: new FileSlotCooldownStore(file),
    });

    await runRequest(
      sonnet.standaloneOpus(),
      sonnet.requestOptions('claudecode', {
        metadata: { profileId: sonnet.opusMember.name },
        sendModel: SONNET_MODEL,
      }),
    );

    expect(sonnet.network.trace()).toStrictEqual(['opus/a']);
    expect(sonnet.network.opusBodies[0]).toMatchObject({
      model: SONNET_MODEL,
    });
  });

  it('keeps an Opus cooldown when the bucket serves a Sonnet request', async () => {
    const file = await cooldownFile();
    await exhaustSlotA(new FileSlotCooldownStore(file), 'opus-limit');
    const sonnet = await RoutingHarness.create({
      slotCooldowns: new FileSlotCooldownStore(file),
    });
    await runRequest(sonnet.standaloneOpus(), options(sonnet, SONNET_MODEL));

    const opus = await RoutingHarness.create({
      slotCooldowns: new FileSlotCooldownStore(file),
    });
    await runRequest(opus.standaloneOpus(), options(opus));

    expect(sonnet.network.trace()).toStrictEqual(['opus/a']);
    expect(opus.network.trace()).toStrictEqual(['opus/b']);
  });

  it('forgets the cooldown when the bucket serves after all', async () => {
    const file = await cooldownFile();
    await exhaustSlotA(new FileSlotCooldownStore(file));

    const recovered = await RoutingHarness.create({
      slotCooldowns: new FileSlotCooldownStore(file),
    });
    recovered.network.respondWith((send) =>
      send.credential === SLOT_TOKENS.b ? 'payment' : 'ok',
    );
    const result = await runRequest(
      recovered.standaloneOpus(),
      options(recovered),
    );

    expect(result).toStrictEqual({ text: 'opus-served' });
    expect(recovered.network.trace()).toStrictEqual(['opus/b', 'opus/a']);
    expect(
      await new FileSlotCooldownStore(file).read('claudecode'),
    ).toStrictEqual([]);
  });

  it('serves normally when the cooldown file holds garbage', async () => {
    const file = await cooldownFile();
    await writeFile(file, '{ not json');

    const harness = await RoutingHarness.create({
      slotCooldowns: new FileSlotCooldownStore(file),
    });
    const result = await runRequest(harness.standaloneOpus(), options(harness));

    expect(result).toStrictEqual({ text: 'opus-served' });
    expect(harness.network.trace()).toStrictEqual(['opus/a']);
  });

  it('writes nothing but the slot name, scope and reset time', async () => {
    const file = await cooldownFile();
    await exhaustSlotA(new FileSlotCooldownStore(file));

    const saved: unknown = JSON.parse(await readFile(file, 'utf8'));

    expect(saved).toStrictEqual([
      {
        provider: 'claudecode',
        slot: 'a',
        scope: 'account',
        resetAtMs: expect.any(Number),
        recordedAtMs: expect.any(Number),
      },
    ]);
    expect(JSON.stringify(saved)).not.toContain(SLOT_TOKENS.a ?? '');
  });
});

describe('issue #4162 cooldown file', () => {
  afterEach(removeTempDirs);

  const HOUR_MS = 60 * 60 * 1000;

  function cooldown(slot: string, resetAtMs: number) {
    return {
      provider: 'claudecode',
      slot,
      scope: 'account',
      resetAtMs,
      recordedAtMs: Date.now(),
    };
  }

  it('keeps both entries when two requests record through one store at once', async () => {
    const store = new FileSlotCooldownStore(await cooldownFile());

    await Promise.all([
      store.record(cooldown('a', Date.now() + HOUR_MS)),
      store.record(cooldown('b', Date.now() + HOUR_MS)),
    ]);

    const slots = (await store.read('claudecode')).map((entry) => entry.slot);
    expect(slots.sort()).toStrictEqual(['a', 'b']);
  });

  it('keeps the later reset when a shorter window rejects the same bucket', async () => {
    const store = new FileSlotCooldownStore(await cooldownFile());
    const weekly = Date.now() + 72 * HOUR_MS;

    await store.record(cooldown('a', weekly));
    await store.record(cooldown('a', Date.now() + HOUR_MS));

    expect(await store.read('claudecode')).toMatchObject([
      { slot: 'a', resetAtMs: weekly },
    ]);
  });

  it('keeps a newer rejection from being cleared by a request admitted before it', async () => {
    const store = new FileSlotCooldownStore(await cooldownFile());
    const nowMs = Date.now();
    const weekly = nowMs + 72 * HOUR_MS;
    await store.record({ ...cooldown('a', weekly), recordedAtMs: nowMs - 20 });
    const admittedAtMs = nowMs - 10;
    await store.record({
      ...cooldown('a', nowMs + HOUR_MS),
      recordedAtMs: nowMs,
    });

    await store.clearServed({
      provider: 'claudecode',
      slot: 'a',
      admittedAtMs,
    });

    expect(await store.read('claudecode')).toMatchObject([
      { slot: 'a', resetAtMs: weekly, recordedAtMs: nowMs },
    ]);
  });

  it('does not write a cooldown whose window has already reset', async () => {
    const file = await cooldownFile();

    await new FileSlotCooldownStore(file).record(
      cooldown('a', Date.now() - 1_000),
    );

    await expect(readFile(file, 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('caps a reset in the shared file that no usage window could reach', async () => {
    const file = await cooldownFile();
    const nowMs = Date.now();
    await writeFile(
      file,
      JSON.stringify([cooldown('a', nowMs + 365 * 24 * HOUR_MS)]),
    );

    const [entry] = await new FileSlotCooldownStore(file, () => nowMs).read(
      'claudecode',
    );

    expect(entry.resetAtMs).toBe(nowMs + 8 * 24 * HOUR_MS);
  });

  it.each([
    ['seven_day_opus', 'opus'],
    ['seven_day_sonnet', 'sonnet'],
    ['seven_day', 'account'],
    ['five_hour', 'account'],
    ['seven_day_overage_included', 'account'],
    ['constructor', 'account'],
    ['__proto__', 'account'],
    [undefined, 'account'],
  ])('scopes the %s claim to %s', (claim, scope) => {
    expect(cooldownScopeForClaim(claim)).toBe(scope);
  });
});
