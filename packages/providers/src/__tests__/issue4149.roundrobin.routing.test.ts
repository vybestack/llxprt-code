/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Issue #4149 P02/P03 (round-robin): the same real provider, OAuth owner and
 * LoadBalancingProvider path as the failover tests, with the round-robin
 * policy. Round-robin advances once per logical request, recovers inside the
 * member it selected, and returns a failure instead of silently choosing the
 * other model when that member cannot serve.
 */

import { describe, it, expect } from 'bun:test';
import {
  RoutingHarness,
  SLOT_TOKENS,
  runRequest,
  visitOrder,
  type WireScript,
} from './helpers/issue4149-routing-harness.js';

function rejectSlots(...rejecting: string[]): WireScript {
  const rejected = new Set(rejecting.map((slot) => SLOT_TOKENS[slot]));
  return (send) => (rejected.has(send.credential) ? 'quota' : 'ok');
}

describe('issue #4149 round-robin: slots are recovered inside the selected member', () => {
  it('serves the selected Opus member from slot B when slot A hits its quota', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith(rejectSlots('a'));
    const lb = harness.registerLoadBalancer('round-robin');

    const result = await runRequest(
      lb,
      harness.requestOptions('load-balancer'),
    );

    expect(visitOrder(harness.network.trace())).toStrictEqual([
      'opus/a',
      'opus/b',
    ]);
    expect(result).toStrictEqual({ text: 'opus-served' });
  });

  it('advances to GPT once for the next request, not once per slot attempt', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith(rejectSlots('a'));
    const lb = harness.registerLoadBalancer('round-robin');
    await runRequest(lb, harness.requestOptions('load-balancer'));
    const mark = harness.network.sends.length;

    const second = await runRequest(
      lb,
      harness.requestOptions('load-balancer'),
    );

    expect(second.text).toBe('gpt-served');
    expect(harness.network.trace().slice(mark)).toStrictEqual(['gpt']);
  });

  it('returns to Opus on the third request and starts at the slot that last served', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith(rejectSlots('a'));
    const lb = harness.registerLoadBalancer('round-robin');
    await runRequest(lb, harness.requestOptions('load-balancer'));
    await runRequest(lb, harness.requestOptions('load-balancer'));
    const mark = harness.network.sends.length;

    const third = await runRequest(lb, harness.requestOptions('load-balancer'));

    expect(third.text).toBe('opus-served');
    expect(harness.network.trace().slice(mark)).toStrictEqual(['opus/b']);
  });

  it('fails the request when both Opus slots reject, and does not silently send it to GPT', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith((send) =>
      send.target === 'opus' ? 'quota' : 'ok',
    );
    const lb = harness.registerLoadBalancer('round-robin');

    const result = await runRequest(
      lb,
      harness.requestOptions('load-balancer'),
    );

    expect(result.error).toBeDefined();
    expect(result.text).toBe('');
    expect(visitOrder(harness.network.trace())).toStrictEqual([
      'opus/a',
      'opus/b',
    ]);
  });

  it('spends exactly two sends on Opus when the budget is 2 and slot A rejects', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith((send) =>
      send.credential === SLOT_TOKENS.a ? 'payment' : 'ok',
    );
    const lb = harness.registerLoadBalancer('round-robin');

    const result = await runRequest(
      lb,
      harness.requestOptions('load-balancer', { retries: 2 }),
    );

    expect(result.text).toBe('opus-served');
    expect(harness.network.trace()).toStrictEqual(['opus/a', 'opus/b']);
  });

  it('does not recover in another slot or model after the caller cancels', async () => {
    const harness = await RoutingHarness.create();
    const controller = new AbortController();
    harness.network.respondWith(() => {
      controller.abort(new Error('caller cancelled'));
      return 'quota';
    });
    const lb = harness.registerLoadBalancer('round-robin');

    const result = await runRequest(
      lb,
      harness.requestOptions('load-balancer', { signal: controller.signal }),
    );

    expect(result.error).toBeDefined();
    expect(harness.network.trace()).toStrictEqual(['opus/a']);
  });

  it('does not replay on another slot after Opus streamed text and then dropped', async () => {
    const harness = await RoutingHarness.create({ streaming: true });
    harness.network.respondWith((send) =>
      send.target === 'opus' ? 'stream-then-drop' : 'ok',
    );
    const lb = harness.registerLoadBalancer('round-robin');

    const result = await runRequest(
      lb,
      harness.requestOptions('load-balancer'),
    );

    expect(result.text).toContain('partial-opus');
    expect(result.error).toBeDefined();
    expect(harness.network.trace()).toStrictEqual(['opus/a']);
  });
});

describe('issue #4149 round-robin: one selection per logical request', () => {
  it('keeps the selected member when an outer replay re-enters the load balancer', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith((send) =>
      send.target === 'gpt' ? 'server-error' : 'ok',
    );
    const lb = harness.registerLoadBalancer('round-robin', [
      harness.gptSubProfile(),
      harness.opusSubProfile(),
    ]);

    const result = await runRequest(
      lb,
      harness.requestOptions('load-balancer', { retries: 4 }),
    );

    expect(result.error).toBeDefined();
    expect(harness.network.trace()).toStrictEqual(['gpt', 'gpt', 'gpt', 'gpt']);
  });

  it('selects the next member for the next logical request after a replayed one', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith((send) =>
      send.target === 'gpt' ? 'server-error' : 'ok',
    );
    const lb = harness.registerLoadBalancer('round-robin', [
      harness.gptSubProfile(),
      harness.opusSubProfile(),
    ]);
    await runRequest(
      lb,
      harness.requestOptions('load-balancer', { retries: 3 }),
    );
    const mark = harness.network.sends.length;

    const next = await runRequest(lb, harness.requestOptions('load-balancer'));

    expect(next.text).toBe('opus-served');
    expect(harness.network.trace().slice(mark)).toStrictEqual(['opus/a']);
  });
});
