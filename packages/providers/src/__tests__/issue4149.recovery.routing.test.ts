/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Issue #4149 P02/P03 (recovery policy): behaviors the first routing suites do
 * not pin down. Each test drives the real LoadBalancingProvider (or the
 * standalone provider) over the real OAuth owner and asserts the credential the
 * fake transport received, in order.
 *
 * Covered here: a new request does not inherit the previous request's visited
 * slots, only completed service moves the preferred slot, a manual starting
 * slot is scoped and only used while eligible, an older completion cannot
 * replace a newer preference, 401 refresh and rotation, the bounded number of
 * sends per slot, and that a missing credential costs no send.
 */

import { describe, it, expect } from 'bun:test';
import {
  RoutingHarness,
  SLOT_TOKENS,
  runRequest,
  visitOrder,
  type MemberSpec,
  type WireScript,
} from './helpers/issue4149-routing-harness.js';

function rejectSlots(
  reply: 'quota' | 'payment' | 'unauthorized',
  ...rejecting: string[]
): WireScript {
  const rejected = new Set(rejecting.map((slot) => SLOT_TOKENS[slot]));
  return (send) => (rejected.has(send.credential) ? reply : 'ok');
}

const ALL_SLOTS = ['a', 'b', 'c'] as const;

describe('issue #4149 recovery: a new request does not inherit visited slots', () => {
  it('standalone starts at the first slot after a request in which every slot rejected', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith(() => 'payment');
    const failed = await runRequest(
      harness.standaloneOpus(),
      harness.requestOptions('claudecode', {
        metadata: { profileId: harness.opusMember.name },
      }),
    );
    harness.network.respondWith(() => 'ok');
    const mark = harness.network.sends.length;

    const next = await runRequest(
      harness.standaloneOpus(),
      harness.requestOptions('claudecode', {
        metadata: { profileId: harness.opusMember.name },
      }),
    );

    expect(failed.error).toBeDefined();
    expect(next.text).toBe('opus-served');
    expect(harness.network.trace().slice(mark)).toStrictEqual(['opus/a']);
  });

  it('round-robin starts Opus at slot A again after a request in which both slots rejected', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith((send) =>
      send.target === 'opus' ? 'payment' : 'ok',
    );
    const lb = harness.registerLoadBalancer('round-robin');
    const failed = await runRequest(
      lb,
      harness.requestOptions('load-balancer'),
    );
    const gpt = await runRequest(lb, harness.requestOptions('load-balancer'));
    harness.network.respondWith(() => 'ok');
    const mark = harness.network.sends.length;

    const third = await runRequest(lb, harness.requestOptions('load-balancer'));

    expect(failed.error).toBeDefined();
    expect(gpt.text).toBe('gpt-served');
    expect(third.text).toBe('opus-served');
    expect(harness.network.trace().slice(mark)).toStrictEqual(['opus/a']);
  });

  it('failover retries a slot that rejected in an earlier request once it recovers', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith(rejectSlots('payment', 'a'));
    const lb = harness.registerLoadBalancer('failover');
    await runRequest(lb, harness.requestOptions('load-balancer'));
    harness.network.respondWith(rejectSlots('payment', 'b'));
    const mark = harness.network.sends.length;

    const second = await runRequest(
      lb,
      harness.requestOptions('load-balancer'),
    );

    expect(second.text).toBe('opus-served');
    expect(harness.network.trace().slice(mark)).toStrictEqual([
      'opus/b',
      'opus/a',
    ]);
  });
});

describe('issue #4149 recovery: only completed service moves the preferred slot', () => {
  it('keeps the preferred slot when a later request is cancelled before anything is served', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith(rejectSlots('payment', 'a'));
    const lb = harness.registerLoadBalancer('failover');
    await runRequest(lb, harness.requestOptions('load-balancer'));
    const controller = new AbortController();
    harness.network.respondWith(() => {
      controller.abort(new Error('caller cancelled'));
      return 'payment';
    });
    const cancelled = await runRequest(
      lb,
      harness.requestOptions('load-balancer', { signal: controller.signal }),
    );
    harness.network.respondWith(() => 'ok');
    const mark = harness.network.sends.length;

    const next = await runRequest(lb, harness.requestOptions('load-balancer'));

    expect(cancelled.error).toBeDefined();
    expect(next.text).toBe('opus-served');
    expect(harness.network.trace().slice(mark)).toStrictEqual(['opus/b']);
  });

  it('keeps the preferred slot when the response fails after text was streamed', async () => {
    const harness = await RoutingHarness.create({ streaming: true });
    harness.network.respondWith((send) =>
      send.credential === SLOT_TOKENS.a ? 'payment' : 'stream-ok',
    );
    const lb = harness.registerLoadBalancer('failover');
    await runRequest(lb, harness.requestOptions('load-balancer'));
    harness.network.respondWith(() => 'stream-then-drop');
    const dropped = await runRequest(
      lb,
      harness.requestOptions('load-balancer'),
    );
    harness.network.respondWith(() => 'stream-ok');
    const mark = harness.network.sends.length;

    await runRequest(lb, harness.requestOptions('load-balancer'));

    expect(dropped.text).toContain('partial-opus');
    expect(dropped.error).toBeDefined();
    expect(harness.network.trace().slice(mark)).toStrictEqual(['opus/b']);
  });

  it('standalone keeps the preferred slot when a later request fails on every slot', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith(rejectSlots('payment', 'a'));
    const metadata = { profileId: harness.opusMember.name };
    await runRequest(
      harness.standaloneOpus(),
      harness.requestOptions('claudecode', { metadata }),
    );
    harness.network.respondWith(() => 'payment');
    await runRequest(
      harness.standaloneOpus(),
      harness.requestOptions('claudecode', { metadata }),
    );
    harness.network.respondWith(() => 'ok');
    const mark = harness.network.sends.length;

    await runRequest(
      harness.standaloneOpus(),
      harness.requestOptions('claudecode', { metadata }),
    );

    expect(harness.network.trace().slice(mark)).toStrictEqual(['opus/b']);
  });

  it('an older request that completes after a newer one does not replace the newer preference', async () => {
    const harness = await RoutingHarness.create();
    const lb = harness.registerLoadBalancer('failover');
    let release: () => void = () => undefined;
    let olderSent: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const olderIsOnTheWire = new Promise<void>((resolve) => {
      olderSent = resolve;
    });
    harness.network.respondWith(async (send, sequence) => {
      if (sequence === 1) {
        olderSent();
        await gate;
        return 'ok';
      }
      return send.credential === SLOT_TOKENS.a ? 'payment' : 'ok';
    });
    const older = runRequest(lb, harness.requestOptions('load-balancer'));
    await olderIsOnTheWire;
    const newer = await runRequest(lb, harness.requestOptions('load-balancer'));
    release();
    await older;
    harness.network.respondWith(() => 'ok');
    const mark = harness.network.sends.length;

    await runRequest(lb, harness.requestOptions('load-balancer'));

    expect(newer.text).toBe('opus-served');
    expect(harness.network.trace().slice(mark)).toStrictEqual(['opus/b']);
  });
});

describe('issue #4149 recovery: manual starting slot', () => {
  async function standaloneOne(): Promise<RoutingHarness> {
    const harness = await RoutingHarness.create({ storedSlots: ALL_SLOTS });
    await runRequest(
      harness.standaloneOpus(),
      harness.requestOptions('claudecode', {
        metadata: { profileId: harness.opusMember.name },
      }),
    );
    return harness;
  }

  it('starts the next request at the slot the user switched to, and a new-turn reset does not undo it', async () => {
    const harness = await standaloneOne();
    const selection = await harness.oauth.selectStartingSlot('claudecode', 'b');
    harness.oauth.resetBuckets('claudecode', false);
    const mark = harness.network.sends.length;

    const result = await runRequest(
      harness.standaloneOpus(),
      harness.requestOptions('claudecode', {
        metadata: { profileId: harness.opusMember.name },
      }),
    );

    expect(selection.status).toBe('selected');
    expect(result.text).toBe('opus-served');
    expect(harness.network.trace().slice(mark)).toStrictEqual(['opus/b']);
  });

  it('still fails over from the switched-to slot', async () => {
    const harness = await standaloneOne();
    await harness.oauth.selectStartingSlot('claudecode', 'b');
    harness.network.respondWith(rejectSlots('payment', 'b'));
    const mark = harness.network.sends.length;

    const result = await runRequest(
      harness.standaloneOpus(),
      harness.requestOptions('claudecode', {
        metadata: { profileId: harness.opusMember.name },
      }),
    );

    expect(result.text).toBe('opus-served');
    expect(visitOrder(harness.network.trace().slice(mark))).toStrictEqual([
      'opus/b',
      'opus/a',
    ]);
  });

  it('ignores a scoped manual slot that is not a member of the saved slot list', async () => {
    const harness = await RoutingHarness.create({ storedSlots: ALL_SLOTS });
    harness.oauth.setSessionBucket('claudecode', 'c', {
      profileId: harness.opusMember.name,
    });

    await runRequest(
      harness.standaloneOpus(),
      harness.requestOptions('claudecode', {
        metadata: { profileId: harness.opusMember.name },
      }),
    );

    expect(harness.network.trace()).toStrictEqual(['opus/a']);
  });

  it('reports a slot outside every known slot list as ineligible', async () => {
    const harness = await standaloneOne();

    const selection = await harness.oauth.selectStartingSlot('claudecode', 'c');

    expect(selection.status).toBe('ineligible');
  });

  it('refuses an ambiguous switch when two members of one provider both list the slot', async () => {
    const first: MemberSpec = { name: 'opus-one', buckets: ['a', 'b'] };
    const second: MemberSpec = { name: 'opus-two', buckets: ['b', 'c'] };
    const harness = await RoutingHarness.create({
      opus: first,
      storedSlots: ALL_SLOTS,
    });
    harness.registerMemberProfile(second);
    const lb = harness.registerLoadBalancer('failover', [
      harness.opusSubProfile(first),
      harness.opusSubProfile(second),
      harness.gptSubProfile(),
    ]);
    harness.network.respondWith(() => 'payment');
    await runRequest(lb, harness.requestOptions('load-balancer'));
    harness.network.respondWith(() => 'ok');

    const ambiguous = await harness.oauth.selectStartingSlot('claudecode', 'b');
    const unique = await harness.oauth.selectStartingSlot('claudecode', 'c');
    const mark = harness.network.sends.length;
    await runRequest(lb, harness.requestOptions('load-balancer'));

    expect(ambiguous.status).toBe('ambiguous');
    expect(unique.status).toBe('selected');
    expect(harness.network.trace().slice(mark)).toStrictEqual(['opus/a']);
  });
});

describe('issue #4149 recovery: 401 handling', () => {
  it('retries the same slot with its renewed credential when refresh succeeds', async () => {
    const harness = await RoutingHarness.create({ renewOnRefresh: true });
    harness.network.respondWith((send) =>
      send.credential === SLOT_TOKENS.a ? 'unauthorized' : 'ok',
    );
    const lb = harness.registerLoadBalancer('failover');

    const result = await runRequest(
      lb,
      harness.requestOptions('load-balancer'),
    );

    expect(result.text).toBe('opus-served');
    expect(harness.network.trace()).toStrictEqual(['opus/a', 'opus/a+renewed']);
  });

  it.each(['failover', 'round-robin'] as const)(
    '%s rotates to slot B when slot A is rejected and cannot be refreshed',
    async (strategy) => {
      const harness = await RoutingHarness.create();
      harness.network.respondWith(rejectSlots('unauthorized', 'a'));
      const lb = harness.registerLoadBalancer(strategy);

      const result = await runRequest(
        lb,
        harness.requestOptions('load-balancer'),
      );

      expect(visitOrder(harness.network.trace())).toStrictEqual([
        'opus/a',
        'opus/b',
      ]);
      expect(result.text).toBe('opus-served');
    },
  );

  it('standalone rotates to slot B when slot A is rejected and cannot be refreshed', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith(rejectSlots('unauthorized', 'a'));

    const result = await runRequest(
      harness.standaloneOpus(),
      harness.requestOptions('claudecode', {
        metadata: { profileId: harness.opusMember.name },
      }),
    );

    expect(visitOrder(harness.network.trace())).toStrictEqual([
      'opus/a',
      'opus/b',
    ]);
    expect(result.text).toBe('opus-served');
  });

  it('does not open an interactive login when slot A is rejected with 401 and slot B serves', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith(rejectSlots('unauthorized', 'a'));
    const lb = harness.registerLoadBalancer('failover');

    await runRequest(lb, harness.requestOptions('load-balancer'));

    expect(harness.issuer.initiateAuthCalls).toBe(0);
  });
});

describe('issue #4149 recovery: bounded sends and visits', () => {
  it.each(['failover', 'round-robin'] as const)(
    '%s sends once per rejecting slot even when the budget is larger than the slot ring',
    async (strategy) => {
      const harness = await RoutingHarness.create();
      harness.network.respondWith((send) =>
        send.target === 'opus' ? 'payment' : 'ok',
      );
      const lb = harness.registerLoadBalancer(strategy);

      const result = await runRequest(
        lb,
        harness.requestOptions('load-balancer', { retries: 12 }),
      );

      const opusSends = harness.network
        .trace()
        .filter((label) => label.startsWith('opus/'));
      expect(opusSends).toStrictEqual(['opus/a', 'opus/b']);
      expect({
        served: result.text,
        failed: result.error !== undefined,
      }).toStrictEqual(
        strategy === 'failover'
          ? { served: 'gpt-served', failed: false }
          : { served: '', failed: true },
      );
    },
  );

  it('standalone sends once per rejecting slot even when the budget is larger than the slot ring', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith(() => 'payment');

    const result = await runRequest(
      harness.standaloneOpus(),
      harness.requestOptions('claudecode', {
        retries: 12,
        metadata: { profileId: harness.opusMember.name },
      }),
    );

    expect(result.error).toBeDefined();
    expect(harness.network.trace()).toStrictEqual(['opus/a', 'opus/b']);
  });

  it.each(['failover', 'round-robin'] as const)(
    '%s spends the same number of sends per slot as the standalone path for a transient throttle',
    async (strategy) => {
      const standalone = await RoutingHarness.create();
      standalone.network.respondWith((send) =>
        send.target === 'opus' ? 'quota' : 'ok',
      );
      await runRequest(
        standalone.standaloneOpus(),
        standalone.requestOptions('claudecode', {
          metadata: { profileId: standalone.opusMember.name },
        }),
      );
      const harness = await RoutingHarness.create();
      harness.network.respondWith((send) =>
        send.target === 'opus' ? 'quota' : 'ok',
      );
      const lb = harness.registerLoadBalancer(strategy);

      await runRequest(lb, harness.requestOptions('load-balancer'));

      const opusSends = (trace: string[]): number =>
        trace.filter((label) => label.startsWith('opus/')).length;
      expect(opusSends(harness.network.trace())).toBe(
        opusSends(standalone.network.trace()),
      );
    },
  );

  it('does not spend a send or open a login on a slot whose credential is missing', async () => {
    const harness = await RoutingHarness.create({ storedSlots: ['b'] });
    harness.network.respondWith(() => 'ok');
    const lb = harness.registerLoadBalancer('round-robin');

    const result = await runRequest(
      lb,
      harness.requestOptions('load-balancer', { retries: 1 }),
    );

    expect(result.text).toBe('opus-served');
    expect(harness.network.trace()).toStrictEqual(['opus/b']);
    expect(harness.issuer.initiateAuthCalls).toBe(0);
  });
});

describe('issue #4149 recovery: the admitted selector is the only membership authority', () => {
  it('does not resolve a credential for a slot outside the admitted list when the saved profile now lists it', async () => {
    const harness = await RoutingHarness.create({ storedSlots: ALL_SLOTS });
    harness.network.respondWith((send) =>
      send.target === 'opus' ? 'payment' : 'ok',
    );
    const lb = harness.registerLoadBalancer('round-robin');
    harness.editSavedProfile({ name: 'opus', buckets: ['a', 'b', 'c'] });

    const result = await runRequest(
      lb,
      harness.requestOptions('load-balancer'),
    );

    expect(result.error).toBeDefined();
    expect(harness.network.trace()).toStrictEqual(['opus/a', 'opus/b']);
  });

  it('never lets an ambient API key reach the wire in place of an admitted slot credential', async () => {
    const harness = await RoutingHarness.create();
    harness.settings.setProviderSetting('claudecode', 'auth-key', 'sk-ambient');
    harness.network.respondWith(rejectSlots('payment', 'a'));
    const lb = harness.registerLoadBalancer('failover');

    await runRequest(lb, harness.requestOptions('load-balancer'));

    const credentials = harness.network.sends.map((send) => send.credential);
    expect(credentials).not.toContain('sk-ambient');
    expect(visitOrder(harness.network.trace())).toStrictEqual([
      'opus/a',
      'opus/b',
    ]);
  });
});
