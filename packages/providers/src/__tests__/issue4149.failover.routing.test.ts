/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Issue #4149 P02/P03 (ordered failover): the real LoadBalancingProvider over
 * a real AnthropicProvider (claudecode alias), a real OAuthManager and a real
 * OpenAIProvider. Assertions are on the credential each wire request carried.
 *
 * Contract under test: each logical request starts at the first eligible
 * member (Opus), gives that member's OAuth slots their turn once and in
 * order, falls back to GPT only after the slots are exhausted, remembers only
 * a slot that completed service, and never lets a GPT success move the next
 * request's starting point off Opus.
 */

import { describe, it, expect } from 'bun:test';
import {
  FOUR_PERCENT_LEFT_HEADERS,
  RoutingHarness,
  allSlotsMember,
  SLOT_TOKENS,
  runRequest,
  visitOrder,
  type WireScript,
} from './helpers/issue4149-routing-harness.js';

/** Opus slots named in `rejecting` reject with a quota error; everything else is served. */
function rejectSlots(...rejecting: string[]): WireScript {
  const rejected = new Set(rejecting.map((slot) => SLOT_TOKENS[slot]));
  return (send) => (rejected.has(send.credential) ? 'quota' : 'ok');
}

function gptSends(harness: RoutingHarness): number {
  return harness.network.sends.filter((send) => send.target === 'gpt').length;
}

describe('issue #4149 ordered failover: Opus slots get their turn before GPT', () => {
  it('serves from slot B when slot A hits its quota, without reaching GPT', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith(rejectSlots('a'));
    const lb = harness.registerLoadBalancer('failover');

    const result = await runRequest(
      lb,
      harness.requestOptions('load-balancer'),
    );

    expect(visitOrder(harness.network.trace())).toStrictEqual([
      'opus/a',
      'opus/b',
    ]);
    expect(result).toStrictEqual({ text: 'opus-served' });
    expect(gptSends(harness)).toBe(0);
  });

  it('remembers slot B after it served, so the next request does not probe slot A first', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith(rejectSlots('a'));
    const lb = harness.registerLoadBalancer('failover');
    await runRequest(lb, harness.requestOptions('load-balancer'));
    const sentBefore = harness.network.sends.length;

    const second = await runRequest(
      lb,
      harness.requestOptions('load-balancer'),
    );

    expect(second.text).toBe('opus-served');
    expect(harness.network.trace().slice(sentBefore)).toStrictEqual(['opus/b']);
  });

  it('moves the preference to A when preferred B later rejects and A serves', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith(rejectSlots('a'));
    const lb = harness.registerLoadBalancer('failover');
    await runRequest(lb, harness.requestOptions('load-balancer'));
    harness.network.respondWith(rejectSlots('b'));
    const mark = harness.network.sends.length;
    const reversed = await runRequest(
      lb,
      harness.requestOptions('load-balancer'),
    );
    harness.network.respondWith(rejectSlots());
    const nextMark = harness.network.sends.length;

    const afterReverse = await runRequest(
      lb,
      harness.requestOptions('load-balancer'),
    );

    expect(reversed.text).toBe('opus-served');
    expect(
      visitOrder(harness.network.trace().slice(mark, nextMark)),
    ).toStrictEqual(['opus/b', 'opus/a']);
    expect(afterReverse.text).toBe('opus-served');
    expect(harness.network.trace().slice(nextMark)).toStrictEqual(['opus/a']);
  });

  it('keeps preferred B when the second candidate A also fails and GPT serves', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith(rejectSlots('a'));
    const lb = harness.registerLoadBalancer('failover');
    await runRequest(lb, harness.requestOptions('load-balancer'));
    harness.network.respondWith((send) =>
      send.target === 'opus' ? 'quota' : 'ok',
    );
    const gptRequest = await runRequest(
      lb,
      harness.requestOptions('load-balancer'),
    );
    harness.network.respondWith(rejectSlots());
    const mark = harness.network.sends.length;

    const recovered = await runRequest(
      lb,
      harness.requestOptions('load-balancer'),
    );

    expect(gptRequest.text).toBe('gpt-served');
    expect(recovered.text).toBe('opus-served');
    expect(harness.network.trace().slice(mark)).toStrictEqual(['opus/b']);
  });

  it('visits each slot at most once per request when both reject, then serves from GPT', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith((send) =>
      send.target === 'opus' ? 'quota' : 'ok',
    );
    const lb = harness.registerLoadBalancer('failover');

    const result = await runRequest(
      lb,
      harness.requestOptions('load-balancer'),
    );

    const order = visitOrder(harness.network.trace());
    expect(order).toStrictEqual(['opus/a', 'opus/b', 'gpt']);
    expect(result.text).toBe('gpt-served');
  });

  it('starts the next request at Opus again after GPT served the previous one', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith((send) =>
      send.target === 'opus' ? 'quota' : 'ok',
    );
    const lb = harness.registerLoadBalancer('failover');
    const first = await runRequest(lb, harness.requestOptions('load-balancer'));
    harness.network.respondWith(rejectSlots());
    const mark = harness.network.sends.length;

    const second = await runRequest(
      lb,
      harness.requestOptions('load-balancer'),
    );

    expect(first.text).toBe('gpt-served');
    expect(second.text).toBe('opus-served');
    expect(harness.network.trace().slice(mark)).toStrictEqual(['opus/a']);
  });

  it('starts at A after 4% remaining headers and tries B only after A rejects', async () => {
    const harness = await RoutingHarness.create();
    harness.network.setAcceptedOpusHeaders(FOUR_PERCENT_LEFT_HEADERS);
    const lb = harness.registerLoadBalancer('failover');
    const options = () =>
      harness.requestOptions('load-balancer', { retries: 2 });
    expect(await runRequest(lb, options())).toStrictEqual({
      text: 'opus-served',
    });
    expect(harness.network.trace()).toStrictEqual(['opus/a']);
    harness.network.respondWith(rejectSlots('a'));

    expect(await runRequest(lb, options())).toStrictEqual({
      text: 'opus-served',
    });
    expect(harness.network.trace()).toStrictEqual([
      'opus/a',
      'opus/a',
      'opus/b',
    ]);
  });
});

describe('issue #4149 ordered failover: failures that must not rotate', () => {
  it('stops at the first Opus slot for an invalid request, without trying B or GPT', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith(() => 'bad-request');
    const lb = harness.registerLoadBalancer('failover');

    const result = await runRequest(
      lb,
      harness.requestOptions('load-balancer'),
    );

    expect(result.error).toBeDefined();
    expect(harness.network.trace()).toStrictEqual(['opus/a']);
  });

  it('does not try another slot or GPT after the caller cancels during slot A', async () => {
    const harness = await RoutingHarness.create();
    const controller = new AbortController();
    harness.network.respondWith(() => {
      controller.abort(new Error('caller cancelled'));
      return 'quota';
    });
    const lb = harness.registerLoadBalancer('failover');

    const result = await runRequest(
      lb,
      harness.requestOptions('load-balancer', { signal: controller.signal }),
    );

    expect(result.error).toBeDefined();
    expect(harness.network.trace()).toStrictEqual(['opus/a']);
  });
});

describe('issue #4149 ordered failover: no replay after output is exposed', () => {
  it('does not retry another slot or GPT after Opus streamed text and then dropped', async () => {
    const harness = await RoutingHarness.create({ streaming: true });
    harness.network.respondWith((send) =>
      send.target === 'opus' ? 'stream-then-drop' : 'ok',
    );
    const lb = harness.registerLoadBalancer('failover');

    const result = await runRequest(
      lb,
      harness.requestOptions('load-balancer'),
    );

    expect(result.text).toContain('partial-opus');
    expect(result.error).toBeDefined();
    expect(harness.network.trace()).toStrictEqual(['opus/a']);
  });
});

describe('issue #4149 ordered failover: shared send budget', () => {
  it('sends once and reports a budget stop when the budget is 1 and slot A rejects', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith(() => 'payment');
    const lb = harness.registerLoadBalancer('failover');

    const result = await runRequest(
      lb,
      harness.requestOptions('load-balancer', { retries: 1 }),
    );

    expect(result.error).toBeDefined();
    expect(harness.network.trace()).toStrictEqual(['opus/a']);
  });

  it('spends exactly two sends to reach slot B when the budget is 2', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith((send) =>
      send.credential === SLOT_TOKENS.a ? 'payment' : 'ok',
    );
    const lb = harness.registerLoadBalancer('failover');

    const result = await runRequest(
      lb,
      harness.requestOptions('load-balancer', { retries: 2 }),
    );

    expect(result.text).toBe('opus-served');
    expect(harness.network.trace()).toStrictEqual(['opus/a', 'opus/b']);
  });

  it('reaches GPT with exactly three sends when both slots reject and the budget is 3', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith((send) =>
      send.target === 'opus' ? 'payment' : 'ok',
    );
    const lb = harness.registerLoadBalancer('failover');

    const result = await runRequest(
      lb,
      harness.requestOptions('load-balancer', { retries: 3 }),
    );

    expect(result.text).toBe('gpt-served');
    expect(harness.network.trace()).toStrictEqual(['opus/a', 'opus/b', 'gpt']);
  });

  it('spends no send on a slot whose credential is missing and serves from B without a login', async () => {
    const harness = await RoutingHarness.create({ storedSlots: ['b'] });
    const lb = harness.registerLoadBalancer('failover');

    const result = await runRequest(
      lb,
      harness.requestOptions('load-balancer', { retries: 1 }),
    );

    expect(result.text).toBe('opus-served');
    expect(harness.network.trace()).toStrictEqual(['opus/b']);
    expect(harness.issuer.initiateAuthCalls).toBe(0);
  });
});

describe('issue #4149 tight send budgets', () => {
  it('uses two sends to reach B on the reported Anthropic 429 without labeling it quota', async () => {
    const harness = await RoutingHarness.create();
    const lb = harness.registerLoadBalancer('failover');
    harness.network.respondWith((send) =>
      send.credential.endsWith('slot-a') ? 'throttle' : 'ok',
    );

    const result = await runRequest(
      lb,
      harness.requestOptions('load-balancer', { retries: 2 }),
    );

    expect(harness.network.trace()).toStrictEqual(['opus/a', 'opus/b']);
    expect(result).toStrictEqual({ text: 'opus-served' });
    expect(harness.manager.readRoutingRequests()[0]).toMatchObject({
      outcome: 'served',
      actualSends: 2,
      attempts: [
        {
          bucketOrdinal: 1,
          result: 'provider-rejected',
          failure: 'rate_limit',
          sent: true,
        },
        { bucketOrdinal: 2, result: 'served', sent: true },
      ],
    });
  });

  it.each(['explicit', 'all'] as const)(
    'preserves the only send for GPT when the single %s slot cannot be read',
    async (selector) => {
      const harness = await RoutingHarness.create({
        opus:
          selector === 'explicit'
            ? { name: 'opus', buckets: ['a'] }
            : allSlotsMember('opus'),
        storedSlots: [],
      });
      if (selector === 'all')
        harness.tokenStore.overrideListing('claudecode', ['a']);
      const lb = harness.registerLoadBalancer('failover');

      const result = await runRequest(
        lb,
        harness.requestOptions('load-balancer', { retries: 1 }),
      );

      expect(result).toStrictEqual({ text: 'gpt-served' });
      expect(harness.network.trace()).toStrictEqual(['gpt']);
      expect(harness.issuer.initiateAuthCalls).toBe(0);
      expect(harness.manager.readRoutingRequests()[0]).toMatchObject({
        outcome: 'served',
        actualSends: 1,
        attempts: [
          {
            memberOrdinal: 1,
            bucketOrdinal: 1,
            result: 'no-token',
            sent: false,
          },
          { memberOrdinal: 2, result: 'served', sent: true },
        ],
      });
    },
  );
});
