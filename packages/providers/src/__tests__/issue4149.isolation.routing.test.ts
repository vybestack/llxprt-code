/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Issue #4149 P01/P03 (isolation and preference lifetime): which credential
 * reaches the transport when members share a provider, when the saved profile
 * changes under a running session, when a profile is reloaded, and when two
 * runtimes coexist. Preference belongs to a member identity; a manual switch
 * is only a starting slot; nothing a parent holds can override a member.
 */

import { describe, it, expect } from 'bun:test';
import {
  RoutingHarness,
  SLOT_TOKENS,
  runRequest,
  visitOrder,
  type MemberSpec,
  type WireReply,
  type WireScript,
} from './helpers/issue4149-routing-harness.js';

function rejectSlots(...rejecting: string[]): WireScript {
  const rejected = new Set(rejecting.map((slot) => SLOT_TOKENS[slot]));
  return (send) => (rejected.has(send.credential) ? 'quota' : 'ok');
}

const ALL_SLOTS = ['a', 'b', 'c'] as const;

describe('issue #4149 isolation: parent credentials never reach a member', () => {
  it('sends the member slot credential, not a token the parent request carries', async () => {
    const harness = await RoutingHarness.create();
    const lb = harness.registerLoadBalancer('failover');
    const options = harness.requestOptions('load-balancer');

    await runRequest(lb, {
      ...options,
      resolved: {
        ...options.resolved,
        authToken: 'sk-ant-oat01-parent-leak',
      },
    });

    expect(harness.network.sends.map((send) => send.credential)).not.toContain(
      'sk-ant-oat01-parent-leak',
    );
    expect(harness.network.trace()).toStrictEqual(['opus/a']);
  });
});

describe('issue #4149 isolation: credential binding follows the request', () => {
  it('keeps an independent OAuth read unbound during a slot send', async () => {
    const harness = await RoutingHarness.create({
      storedSlots: ['a', 'default'],
    });
    const expected = await harness.oauth.getOAuthToken('claudecode', 'default');
    if (expected === null)
      throw new Error('Expected a stored default fixture credential');
    let independentRead: string | undefined;
    harness.network.respondWith(async (): Promise<WireReply> => {
      independentRead = (await harness.oauth.getOAuthToken('claudecode'))
        ?.access_token;
      return 'ok';
    });

    await runRequest(
      harness.standaloneOpus(),
      harness.requestOptions('claudecode', {
        metadata: { profileId: harness.opusMember.name },
      }),
    );

    expect(harness.network.trace()).toStrictEqual(['opus/a']);
    expect(independentRead).toBe(expected.access_token);
  });
});

describe('issue #4149 isolation: two members of one provider keep separate slots', () => {
  const first: MemberSpec = { name: 'opus-one', buckets: ['a'] };
  const second: MemberSpec = { name: 'opus-two', buckets: ['b', 'c'] };

  async function twoMemberHarness(): Promise<RoutingHarness> {
    const harness = await RoutingHarness.create({
      opus: first,
      storedSlots: ALL_SLOTS,
    });
    harness.registerMemberProfile(second);
    return harness;
  }

  it('starts the second member at its own first slot, never at the first member slot', async () => {
    const harness = await twoMemberHarness();
    harness.network.respondWith(rejectSlots('a'));
    const lb = harness.registerLoadBalancer('failover', [
      harness.opusSubProfile(first),
      harness.opusSubProfile(second),
      harness.gptSubProfile(),
    ]);

    const result = await runRequest(
      lb,
      harness.requestOptions('load-balancer'),
    );

    expect(visitOrder(harness.network.trace())).toStrictEqual([
      'opus/a',
      'opus/b',
    ]);
    expect(result.text).toBe('opus-served');
  });

  it('keeps the slot that served the second member out of the first member', async () => {
    const harness = await twoMemberHarness();
    harness.network.respondWith(rejectSlots('a', 'b'));
    const lb = harness.registerLoadBalancer('failover', [
      harness.opusSubProfile(first),
      harness.opusSubProfile(second),
      harness.gptSubProfile(),
    ]);
    await runRequest(lb, harness.requestOptions('load-balancer'));
    const mark = harness.network.sends.length;

    await runRequest(lb, harness.requestOptions('load-balancer'));

    expect(visitOrder(harness.network.trace().slice(mark))).toStrictEqual([
      'opus/a',
      'opus/c',
    ]);
  });

  it('applies a manual starting slot to its own member and leaves the other member alone', async () => {
    const harness = await twoMemberHarness();
    harness.network.respondWith(rejectSlots('a'));
    harness.oauth.setSessionBucket('claudecode', 'c', {
      profileId: second.name,
    });
    const lb = harness.registerLoadBalancer('failover', [
      harness.opusSubProfile(first),
      harness.opusSubProfile(second),
      harness.gptSubProfile(),
    ]);

    await runRequest(lb, harness.requestOptions('load-balancer'));

    expect(visitOrder(harness.network.trace())).toStrictEqual([
      'opus/a',
      'opus/c',
    ]);
  });
});

describe('issue #4149 isolation: the saved profile does not steer an admitted request', () => {
  it('keeps the original slot list when the saved profile is edited mid-request', async () => {
    const harness = await RoutingHarness.create({ storedSlots: ALL_SLOTS });
    const lb = harness.registerLoadBalancer('failover');
    harness.network.respondWith((send, sequence) => {
      if (sequence === 1) {
        harness.editSavedProfile({ name: 'opus', buckets: ['c'] });
      }
      return send.credential === SLOT_TOKENS.a ? 'quota' : 'ok';
    });

    const result = await runRequest(
      lb,
      harness.requestOptions('load-balancer'),
    );

    expect(visitOrder(harness.network.trace())).toStrictEqual([
      'opus/a',
      'opus/b',
    ]);
    expect(result.text).toBe('opus-served');
  });
});

describe('issue #4149 preference lifetime across profile reloads', () => {
  async function preferB(): Promise<RoutingHarness> {
    const harness = await RoutingHarness.create({ storedSlots: ALL_SLOTS });
    harness.network.respondWith(rejectSlots('a'));
    const lb = harness.registerLoadBalancer('failover');
    await runRequest(lb, harness.requestOptions('load-balancer'));
    // Precondition: slot B actually served, so B is the remembered slot.
    expect(visitOrder(harness.network.trace())).toStrictEqual([
      'opus/a',
      'opus/b',
    ]);
    return harness;
  }

  it('keeps a completed response without letting its stale route set the next starting slot', async () => {
    const harness = await RoutingHarness.create();
    const old = harness.registerLoadBalancer('failover');
    const options = harness.admittedLoadBalancerOptions();
    const reordered = { name: 'opus', buckets: ['b', 'a'] };
    let replacement:
      | ReturnType<RoutingHarness['registerLoadBalancer']>
      | undefined;
    harness.network.respondWith((_send, sequence) => {
      if (sequence === 1) {
        harness.registerMemberProfile(reordered);
        replacement = harness.registerLoadBalancer('failover', [
          harness.opusSubProfile(reordered),
          harness.gptSubProfile(),
        ]);
      }
      return 'ok';
    });

    expect(await runRequest(old, options)).toStrictEqual({
      text: 'opus-served',
    });
    if (replacement === undefined)
      throw new Error('Expected the route to be replaced');
    expect(
      await runRequest(replacement, harness.admittedLoadBalancerOptions()),
    ).toStrictEqual({ text: 'opus-served' });
    expect(harness.network.trace()).toStrictEqual(['opus/a', 'opus/b']);
  });

  it('keeps the preferred slot across an unchanged reload', async () => {
    const harness = await preferB();
    const lb = harness.registerLoadBalancer('failover');
    const mark = harness.network.sends.length;

    await runRequest(lb, harness.requestOptions('load-balancer'));

    expect(harness.network.trace().slice(mark)).toStrictEqual(['opus/b']);
  });

  it('keeps the preferred slot when the same member is reordered and gains a slot', async () => {
    const harness = await preferB();
    const reloaded: MemberSpec = { name: 'opus', buckets: ['c', 'b'] };
    harness.registerMemberProfile(reloaded);
    const lb = harness.registerLoadBalancer('failover', [
      harness.opusSubProfile(reloaded),
      harness.gptSubProfile(),
    ]);
    const mark = harness.network.sends.length;

    await runRequest(lb, harness.requestOptions('load-balancer'));

    expect(harness.network.trace().slice(mark)).toStrictEqual(['opus/b']);
  });

  it('falls back to the first eligible slot when the preferred slot is removed', async () => {
    const harness = await preferB();
    const reloaded: MemberSpec = { name: 'opus', buckets: ['a', 'c'] };
    harness.registerMemberProfile(reloaded);
    harness.network.respondWith(rejectSlots());
    const lb = harness.registerLoadBalancer('failover', [
      harness.opusSubProfile(reloaded),
      harness.gptSubProfile(),
    ]);
    const mark = harness.network.sends.length;

    await runRequest(lb, harness.requestOptions('load-balancer'));

    expect(harness.network.trace().slice(mark)).toStrictEqual(['opus/a']);
  });

  it('starts a renamed member at its first slot, with no inherited preference', async () => {
    const harness = await preferB();
    const renamed: MemberSpec = { name: 'opus-renamed', buckets: ['a', 'b'] };
    harness.registerMemberProfile(renamed);
    harness.network.respondWith(rejectSlots());
    const lb = harness.registerLoadBalancer('failover', [
      harness.opusSubProfile(renamed),
      harness.gptSubProfile(),
    ]);
    const mark = harness.network.sends.length;

    await runRequest(lb, harness.requestOptions('load-balancer'));

    expect(harness.network.trace().slice(mark)).toStrictEqual(['opus/a']);
  });
});

describe('issue #4149 isolation: separate runtimes do not share a preference', () => {
  it('starts a second runtime at its first slot after the first runtime preferred B', async () => {
    const first = await RoutingHarness.create();
    first.network.respondWith(rejectSlots('a'));
    await runRequest(
      first.registerLoadBalancer('failover'),
      first.requestOptions('load-balancer'),
    );
    const second = await RoutingHarness.create();
    second.network.respondWith(rejectSlots());

    await runRequest(
      second.registerLoadBalancer('failover'),
      second.requestOptions('load-balancer'),
    );

    expect(second.network.trace()).toStrictEqual(['opus/a']);
  });
});
