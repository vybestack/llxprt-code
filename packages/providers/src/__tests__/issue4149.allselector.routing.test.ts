/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Issue #4149 REQ-3: a `{all}` member or profile uses every credential its own
 * provider has stored. The real load balancer, provider wrappers, OAuth owner
 * and concrete providers run; only the network and credential issuer are
 * fixtures. Each assertion reads the credential the transport received.
 *
 * Covered here: which slots are visited and in what order, that a provider's
 * slots never mix with another provider's slots of the same names, that a
 * Codex bearer travels with its own account id, that the standalone path
 * agrees with both load-balancer policies, and that members without the
 * selector keep their existing meaning.
 */

import { describe, it, expect } from 'bun:test';
import {
  CODEX_BASE_URL,
  RoutingHarness,
  allSlotsMember,
  runRequest,
  visitOrder,
  type Strategy,
} from './helpers/issue4149-routing-harness.js';

const STRATEGIES: readonly Strategy[] = ['failover', 'round-robin'];

function opusOnly(trace: readonly string[]): string[] {
  return trace.filter((entry) => entry.startsWith('opus/'));
}

describe.each(STRATEGIES)(
  'issue #4149 {all} Claude Code member under %s routing',
  (strategy) => {
    it('visits default first, then the other stored slots in ordinal order, each once', async () => {
      const harness = await RoutingHarness.create({
        opus: allSlotsMember('opus'),
        storedSlots: ['b', 'a', 'default', 'Z'],
      });
      harness.network.respondWith((send) =>
        send.target === 'opus' ? 'payment' : 'ok',
      );
      const lb = harness.registerLoadBalancer(strategy, [
        harness.opusSubProfile(),
        harness.gptSubProfile(),
      ]);

      await runRequest(lb, harness.requestOptions('load-balancer'));

      expect(opusOnly(visitOrder(harness.network.trace()))).toStrictEqual([
        'opus/default',
        'opus/Z',
        'opus/a',
        'opus/b',
      ]);
    });

    it('lists a slot that the store reports twice only once, default still first', async () => {
      const harness = await RoutingHarness.create({
        opus: allSlotsMember('opus'),
        storedSlots: ['a', 'b', 'default'],
      });
      harness.tokenStore.overrideListing('claudecode', [
        'b',
        'a',
        'b',
        'default',
        'a',
      ]);
      harness.network.respondWith((send) =>
        send.target === 'opus' ? 'payment' : 'ok',
      );
      const lb = harness.registerLoadBalancer(strategy, [
        harness.opusSubProfile(),
        harness.gptSubProfile(),
      ]);

      await runRequest(lb, harness.requestOptions('load-balancer'));

      expect(opusOnly(harness.network.trace())).toStrictEqual([
        'opus/default',
        'opus/a',
        'opus/b',
      ]);
    });

    it('does not invent a default slot when none is stored', async () => {
      const harness = await RoutingHarness.create({
        opus: allSlotsMember('opus'),
        storedSlots: ['c', 'b'],
      });
      harness.network.respondWith((send) =>
        send.target === 'opus' ? 'payment' : 'ok',
      );
      const lb = harness.registerLoadBalancer(strategy, [
        harness.opusSubProfile(),
        harness.gptSubProfile(),
      ]);

      await runRequest(lb, harness.requestOptions('load-balancer'));

      expect(opusOnly(harness.network.trace())).toStrictEqual([
        'opus/b',
        'opus/c',
      ]);
      expect(harness.issuer.initiateAuthCalls).toBe(0);
    });

    it('serves from the second stored slot when the first reports its quota', async () => {
      const harness = await RoutingHarness.create({
        opus: allSlotsMember('opus'),
        storedSlots: ['b', 'a'],
      });
      harness.network.respondWith((send) =>
        send.credential.endsWith('slot-a') ? 'quota' : 'ok',
      );
      const lb = harness.registerLoadBalancer(strategy, [
        harness.opusSubProfile(),
        harness.gptSubProfile(),
      ]);

      const result = await runRequest(
        lb,
        harness.requestOptions('load-balancer'),
      );

      expect(result.text).toBe('opus-served');
      expect(visitOrder(harness.network.trace())).toStrictEqual([
        'opus/a',
        'opus/b',
      ]);
    });

    it('starts the next request at the slot that served', async () => {
      const harness = await RoutingHarness.create({
        opus: allSlotsMember('opus'),
        storedSlots: ['a', 'b', 'c'],
      });
      harness.network.respondWith((send) =>
        send.credential.endsWith('slot-a') ? 'quota' : 'ok',
      );
      const lb = harness.registerLoadBalancer(strategy, [
        harness.opusSubProfile(),
        harness.gptSubProfile(),
      ]);
      await runRequest(lb, harness.requestOptions('load-balancer'));
      if (strategy === 'round-robin') {
        await runRequest(lb, harness.requestOptions('load-balancer'));
      }
      const mark = harness.network.sends.length;

      await runRequest(lb, harness.requestOptions('load-balancer'));

      expect(harness.network.trace().slice(mark)).toStrictEqual(['opus/b']);
    });

    it('treats a bucket literally named all in an ordered list as that one slot', async () => {
      const harness = await RoutingHarness.create({
        opus: { name: 'opus', buckets: ['all'] },
        storedSlots: ['all', 'a'],
      });
      harness.network.respondWith((send) =>
        send.target === 'opus' ? 'payment' : 'ok',
      );
      const lb = harness.registerLoadBalancer(strategy, [
        harness.opusSubProfile(),
        harness.gptSubProfile(),
      ]);

      await runRequest(lb, harness.requestOptions('load-balancer'));

      expect(opusOnly(harness.network.trace())).toStrictEqual(['opus/all']);
    });

    it('keeps the implicit single slot for a member that declares neither a list nor the selector', async () => {
      const harness = await RoutingHarness.create({
        opus: { name: 'opus', buckets: [] },
        storedSlots: ['default', 'a', 'b'],
      });
      harness.network.respondWith((send) =>
        send.target === 'opus' ? 'payment' : 'ok',
      );
      const lb = harness.registerLoadBalancer(strategy, [
        harness.opusSubProfile(),
        harness.gptSubProfile(),
      ]);

      await runRequest(lb, harness.requestOptions('load-balancer'));

      expect(opusOnly(harness.network.trace())).toStrictEqual(['opus/default']);
    });
  },
);

describe('issue #4149 {all} never crosses providers', () => {
  async function twoProviderHarness(): Promise<RoutingHarness> {
    const harness = await RoutingHarness.create({
      opus: allSlotsMember('opus-all'),
      storedSlots: ['a', 'b', 'c'],
    });
    await harness.addCodexMember(['a', 'b']);
    return harness;
  }

  it('failover gives each provider only its own slots even though the names overlap', async () => {
    const harness = await twoProviderHarness();
    harness.network.respondWith((send) =>
      send.target === 'gpt' ? 'ok' : 'payment',
    );
    const lb = harness.registerLoadBalancer('failover', [
      harness.opusSubProfile(allSlotsMember('opus-all')),
      harness.codexSubProfile('codex-all', [], { bucketSelector: 'all' }),
      harness.gptSubProfile(),
    ]);

    await runRequest(lb, harness.requestOptions('load-balancer'));

    expect(visitOrder(harness.network.accountTrace())).toStrictEqual([
      'opus/a@-',
      'opus/b@-',
      'opus/c@-',
      'codex/a@acct-slot-a',
      'codex/b@acct-slot-b',
      'gpt@-',
    ]);
  });

  it('round-robin recovers inside each provider member without borrowing the other pool', async () => {
    const harness = await twoProviderHarness();
    harness.network.respondWith((send) =>
      send.credential.endsWith('slot-a') ? 'payment' : 'ok',
    );
    const lb = harness.registerLoadBalancer('round-robin', [
      harness.opusSubProfile(allSlotsMember('opus-all')),
      harness.codexSubProfile('codex-all', [], { bucketSelector: 'all' }),
    ]);

    await runRequest(lb, harness.requestOptions('load-balancer'));
    const markCodex = harness.network.sends.length;
    await runRequest(lb, harness.requestOptions('load-balancer'));

    expect(harness.network.accountTrace().slice(0, markCodex)).toStrictEqual([
      'opus/a@-',
      'opus/b@-',
    ]);
    expect(harness.network.accountTrace().slice(markCodex)).toStrictEqual([
      'codex/a@acct-slot-a',
      'codex/b@acct-slot-b',
    ]);
  });

  it.each(STRATEGIES)(
    'a Codex member whose model name does not name its provider enumerates Codex only under %s',
    async (strategy) => {
      const harness = await twoProviderHarness();
      await harness.storeCodexSlot('x');
      harness.network.respondWith((send) =>
        send.credential === 'codex-bearer-slot-a' ? 'payment' : 'ok',
      );
      const lb = harness.registerLoadBalancer(strategy, [
        harness.codexSubProfile('astra-member', [], {
          bucketSelector: 'all',
          model: 'astra-1',
        }),
        harness.gptSubProfile(),
      ]);

      const result = await runRequest(
        lb,
        harness.requestOptions('load-balancer'),
      );

      expect(result.error).toBeUndefined();
      expect(harness.network.accountTrace()).toStrictEqual([
        'codex/a@acct-slot-a',
        'codex/b@acct-slot-b',
      ]);
    },
  );
});

describe.each(STRATEGIES)(
  'issue #4149 {all} Codex member under %s routing',
  (strategy) => {
    it('rotates the bearer and its account id together across the discovered slots', async () => {
      const harness = await RoutingHarness.create();
      await harness.addCodexMember(['y', 'x']);
      harness.network.respondWith((send) =>
        send.credential === 'codex-bearer-slot-x' ? 'payment' : 'ok',
      );
      const lb = harness.registerLoadBalancer(strategy, [
        harness.codexSubProfile('codex-all', [], { bucketSelector: 'all' }),
        harness.gptSubProfile(),
      ]);

      await runRequest(lb, harness.requestOptions('load-balancer'));

      expect(visitOrder(harness.network.accountTrace())).toStrictEqual([
        'codex/x@acct-slot-x',
        'codex/y@acct-slot-y',
      ]);
    });
  },
);

describe('issue #4149 {all} on a standalone profile', () => {
  function claudeOptions(
    harness: RoutingHarness,
    name: string,
  ): ReturnType<RoutingHarness['requestOptions']> {
    return harness.requestOptions('claudecode', {
      metadata: { profileId: name },
    });
  }

  it('visits the stored slots in order and serves from the first that accepts', async () => {
    const harness = await RoutingHarness.create({
      opus: allSlotsMember('standalone-all'),
      storedSlots: ['b', 'a'],
    });
    harness.network.respondWith((send) =>
      send.credential.endsWith('slot-a') ? 'quota' : 'ok',
    );

    const result = await runRequest(
      harness.standaloneOpus(),
      claudeOptions(harness, 'standalone-all'),
    );

    expect(result.text).toBe('opus-served');
    expect(visitOrder(harness.network.trace())).toStrictEqual([
      'opus/a',
      'opus/b',
    ]);
  });

  it('starts the next request at the slot that served', async () => {
    const harness = await RoutingHarness.create({
      opus: allSlotsMember('standalone-all'),
      storedSlots: ['a', 'b'],
    });
    harness.network.respondWith((send) =>
      send.credential.endsWith('slot-a') ? 'quota' : 'ok',
    );
    await runRequest(
      harness.standaloneOpus(),
      claudeOptions(harness, 'standalone-all'),
    );
    const mark = harness.network.sends.length;

    await runRequest(
      harness.standaloneOpus(),
      claudeOptions(harness, 'standalone-all'),
    );

    expect(harness.network.trace().slice(mark)).toStrictEqual(['opus/b']);
  });

  it('does not borrow Codex slots that share its names', async () => {
    const harness = await RoutingHarness.create({
      opus: allSlotsMember('standalone-all'),
      storedSlots: ['a', 'b'],
    });
    await harness.addCodexMember(['a', 'b', 'x']);
    harness.network.respondWith(() => 'payment');

    await runRequest(
      harness.standaloneOpus(),
      claudeOptions(harness, 'standalone-all'),
    );

    expect(harness.network.trace()).toStrictEqual(['opus/a', 'opus/b']);
  });

  it('a standalone Codex profile rotates its own bearer and account id', async () => {
    const harness = await RoutingHarness.create({
      opus: allSlotsMember('unused'),
      storedSlots: ['a', 'b', 'c'],
    });
    await harness.addCodexMember(['a', 'b']);
    harness.registerCodexProfile(allSlotsMember('codex-standalone'), 'astra-1');
    harness.network.respondWith((send) =>
      send.credential === 'codex-bearer-slot-a' ? 'payment' : 'ok',
    );

    const result = await runRequest(
      harness.standaloneCodex(),
      harness.requestOptions('codex', {
        metadata: { profileId: 'codex-standalone' },
        resolved: { model: 'astra-1', baseURL: CODEX_BASE_URL },
      }),
    );

    expect(result.error).toBeUndefined();
    expect(harness.network.accountTrace()).toStrictEqual([
      'codex/a@acct-slot-a',
      'codex/b@acct-slot-b',
    ]);
  });

  it('keeps the implicit single slot when the saved profile has neither a list nor the selector', async () => {
    const harness = await RoutingHarness.create({
      opus: { name: 'implicit', buckets: [] },
      storedSlots: ['default', 'a', 'b'],
    });
    harness.network.respondWith(() => 'payment');

    await runRequest(
      harness.standaloneOpus(),
      claudeOptions(harness, 'implicit'),
    );

    expect(harness.network.trace()).toStrictEqual(['opus/default']);
  });

  it('applies an edited saved profile on the next request, not in the middle of one', async () => {
    const harness = await RoutingHarness.create({
      opus: allSlotsMember('edited'),
      storedSlots: ['a', 'b', 'c'],
    });
    harness.network.respondWith((send, sequence) => {
      if (sequence === 1) {
        harness.editSavedProfile({ name: 'edited', buckets: ['c'] });
      }
      return 'payment';
    });
    await runRequest(
      harness.standaloneOpus(),
      claudeOptions(harness, 'edited'),
    );
    const afterFirst = harness.network.sends.length;

    await runRequest(
      harness.standaloneOpus(),
      claudeOptions(harness, 'edited'),
    );

    expect(harness.network.trace().slice(0, afterFirst)).toStrictEqual([
      'opus/a',
      'opus/b',
      'opus/c',
    ]);
    expect(harness.network.trace().slice(afterFirst)).toStrictEqual(['opus/c']);
  });
});
