/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Issue #4149 P02 (standalone parity): a standalone claudecode profile with
 * two OAuth slots, through the same wrapper chain and OAuth owner the load
 * balancer uses. The standalone path already rotates slots today, so these
 * tests are the healthy control the composed paths must match. They also pin
 * that a request-scoped retry budget bounds the real wire sends.
 */

import { describe, it, expect } from 'bun:test';
import { AllBucketsExhaustedError } from '../errors.js';
import {
  RoutingHarness,
  SLOT_TOKENS,
  runRequest,
  visitOrder,
} from './helpers/issue4149-routing-harness.js';

function standaloneOptions(
  harness: RoutingHarness,
  overrides: { retries?: number; signal?: AbortSignal } = {},
): ReturnType<RoutingHarness['requestOptions']> {
  return harness.requestOptions('claudecode', {
    ...overrides,
    metadata: { profileId: harness.opusMember.name },
  });
}

describe('issue #4149 standalone claudecode profile with two slots', () => {
  it('serves from slot B when slot A hits its quota', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith((send) =>
      send.credential === SLOT_TOKENS.a ? 'quota' : 'ok',
    );

    const result = await runRequest(
      harness.standaloneOpus(),
      standaloneOptions(harness),
    );

    expect(visitOrder(harness.network.trace())).toStrictEqual([
      'opus/a',
      'opus/b',
    ]);
    expect(result).toStrictEqual({ text: 'opus-served' });
  });

  it('sends slot B credentials, not the projected slot A ones, after A is rejected for payment on a projected prompt', async () => {
    const harness = await RoutingHarness.create();
    harness.settings.setCurrentProfileName(harness.opusMember.name);
    harness.network.respondWith((send) =>
      send.credential === SLOT_TOKENS.a ? 'payment' : 'ok',
    );
    const provider = harness.standaloneOpus();
    const options = standaloneOptions(harness);
    const projection = await provider.projectPromptEnvelope?.(options);

    const result = await runRequest(provider, {
      ...options,
      promptEnvelopeTransportToken: projection?.transportToken,
    });

    expect(harness.network.trace()).toStrictEqual(['opus/a', 'opus/b']);
    expect(result).toStrictEqual({ text: 'opus-served' });
  });

  it('records standalone OAuth sends and a budget-unvisited bucket on its own manager', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith(() => 'payment');

    await runRequest(
      harness.standaloneOpus(),
      standaloneOptions(harness, { retries: 1 }),
    );

    expect(harness.manager.readRoutingRequests()).toMatchObject([
      {
        policy: 'standalone',
        outcome: 'budget-stop',
        actualSends: 1,
        attempts: [
          {
            bucketOrdinal: 1,
            result: 'provider-rejected',
            failure: 'payment',
            sent: true,
          },
          { bucketOrdinal: 2, result: 'unvisited', sent: false },
        ],
      },
    ]);
  });

  it('records a removed slot as an unsent credential failure during rotation', async () => {
    const harness = await RoutingHarness.create({
      opus: { name: 'opus', buckets: ['a', 'b', 'c'] },
      storedSlots: ['a', 'c'],
    });
    harness.network.respondWith((send) =>
      send.credential === SLOT_TOKENS.a ? 'payment' : 'ok',
    );

    expect(
      await runRequest(
        harness.standaloneOpus(),
        standaloneOptions(harness, { retries: 2 }),
      ),
    ).toStrictEqual({ text: 'opus-served' });
    expect(harness.manager.readRoutingRequests()).toMatchObject([
      {
        actualSends: 2,
        attempts: [
          { bucketOrdinal: 1, sent: true },
          { bucketOrdinal: 2, result: 'no-token', sent: false },
          { bucketOrdinal: 3, result: 'served', sent: true },
        ],
      },
    ]);
  });

  it.each([
    { blocked: false, result: 'refresh-failed' },
    { blocked: true, result: 'lock-wait-failed' },
  ])(
    'records $result separately from the 401 and the next slot send',
    async ({ blocked, result }) => {
      const harness = await RoutingHarness.create();
      if (blocked) harness.tokenStore.blockRefresh();
      harness.network.respondWith((send) =>
        send.credential === SLOT_TOKENS.a ? 'unauthorized' : 'ok',
      );

      expect(
        await runRequest(harness.standaloneOpus(), standaloneOptions(harness)),
      ).toStrictEqual({ text: 'opus-served' });
      expect(harness.manager.readRoutingRequests()).toMatchObject([
        {
          actualSends: 2,
          attempts: [
            { bucketOrdinal: 1, result: 'provider-rejected', sent: true },
            { bucketOrdinal: 1, result, phase: 'refresh', sent: false },
            { bucketOrdinal: 2, result: 'served', sent: true },
          ],
        },
      ]);
    },
  );

  it('starts the next request at slot B after B served', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith((send) =>
      send.credential === SLOT_TOKENS.a ? 'quota' : 'ok',
    );
    await runRequest(harness.standaloneOpus(), standaloneOptions(harness));
    const mark = harness.network.sends.length;

    await runRequest(harness.standaloneOpus(), standaloneOptions(harness));

    expect(harness.network.trace().slice(mark)).toStrictEqual(['opus/b']);
  });

  it('visits each slot at most once and fails when both reject', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith(() => 'quota');

    const result = await runRequest(
      harness.standaloneOpus(),
      standaloneOptions(harness),
    );

    const order = visitOrder(harness.network.trace());
    expect(result.error).toBeDefined();
    expect(order).toStrictEqual(['opus/a', 'opus/b']);
  });

  it('reports each slot that rejected the request by its own reason, never as skipped', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith(() => 'payment');

    const result = await runRequest(
      harness.standaloneOpus(),
      standaloneOptions(harness),
    );

    expect(result.error).toBeInstanceOf(AllBucketsExhaustedError);
    expect(
      result.error instanceof AllBucketsExhaustedError
        ? result.error.bucketFailureReasons
        : undefined,
    ).toStrictEqual({ a: 'payment', b: 'payment' });
  });

  it('does not describe a slot the budget never reached as failed', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith(() => 'payment');

    const result = await runRequest(
      harness.standaloneOpus(),
      standaloneOptions(harness, { retries: 1 }),
    );

    expect(result.error).not.toBeInstanceOf(AllBucketsExhaustedError);
    expect(harness.network.trace()).toStrictEqual(['opus/a']);
  });

  it('spends exactly two wire sends to reach slot B when the budget is 2', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith((send) =>
      send.credential === SLOT_TOKENS.a ? 'payment' : 'ok',
    );

    const result = await runRequest(
      harness.standaloneOpus(),
      standaloneOptions(harness, { retries: 2 }),
    );

    expect(result.text).toBe('opus-served');
    expect(harness.network.trace()).toStrictEqual(['opus/a', 'opus/b']);
  });

  it('stops after one wire send when the budget is 1', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith(() => 'payment');

    const result = await runRequest(
      harness.standaloneOpus(),
      standaloneOptions(harness, { retries: 1 }),
    );

    expect(result.error).toBeDefined();
    expect(harness.network.trace()).toStrictEqual(['opus/a']);
  });

  it('does not try slot B after the caller cancels during slot A', async () => {
    const harness = await RoutingHarness.create();
    const controller = new AbortController();
    harness.network.respondWith(() => {
      controller.abort(new Error('caller cancelled'));
      return 'quota';
    });

    const result = await runRequest(
      harness.standaloneOpus(),
      standaloneOptions(harness, { signal: controller.signal }),
    );

    expect(result.error).toBeDefined();
    expect(harness.network.trace()).toStrictEqual(['opus/a']);
  });

  it('fails an invalid request at the first slot without trying slot B', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith(() => 'bad-request');

    const result = await runRequest(
      harness.standaloneOpus(),
      standaloneOptions(harness),
    );

    expect(result.error).toBeDefined();
    expect(harness.network.trace()).toStrictEqual(['opus/a']);
  });

  it('does not replay on slot B after the response streamed text and then dropped', async () => {
    const harness = await RoutingHarness.create({ streaming: true });
    harness.network.respondWith(() => 'stream-then-drop');

    const result = await runRequest(
      harness.standaloneOpus(),
      standaloneOptions(harness),
    );

    expect(result.text).toContain('partial-opus');
    expect(result.error).toBeDefined();
    expect(harness.network.trace()).toStrictEqual(['opus/a']);
  });
});
