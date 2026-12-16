/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Issue #4149 REQ-3 lifecycle: when the `{all}` slot snapshot is taken, what
 * happens when the store is empty, unreadable or changes under a request, how
 * a manual starting-slot switch treats the selector, and that explicit OAuth
 * still honours the trusted-host gate and the admitted revision.
 *
 * The real load balancer, provider wrappers, OAuth owner and concrete
 * providers run. The fake network records the credential each send carried,
 * and the fixture issuer counts any attempt to open an interactive login.
 */

import { describe, it, expect } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KeyringTokenStore } from '@vybestack/llxprt-code-auth';
import {
  RoutingHarness,
  SLOT_TOKENS,
  allSlotsMember,
  runRequest,
  visitOrder,
  type Strategy,
} from './helpers/issue4149-routing-harness.js';

const STRATEGIES: readonly Strategy[] = ['failover', 'round-robin'];

function opusOnly(trace: readonly string[]): string[] {
  return trace.filter((entry) => entry.startsWith('opus/'));
}

function claudeOptions(
  harness: RoutingHarness,
  name: string,
): ReturnType<RoutingHarness['requestOptions']> {
  return harness.requestOptions('claudecode', {
    metadata: { profileId: name },
  });
}

/** Whether an error, or anything it wraps, is the typed slot-pool failure. */
function findPoolError(
  error: unknown,
): { readonly name: string; readonly kind: string } | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current instanceof Error; depth += 1) {
    if (current.name === 'OAuthSlotPoolError' && 'kind' in current) {
      return { name: current.name, kind: String(current.kind) };
    }
    current = current.cause;
  }
  return undefined;
}

/**
 * What a caller sees when a member cannot enumerate slots: a failover profile
 * moves on to the next member, a round-robin profile reports the typed failure
 * because it never silently chooses another model.
 */
function memberFailureOutcome(result: {
  readonly text: string;
  readonly error?: unknown;
}): {
  readonly text: string;
  readonly poolError: ReturnType<typeof findPoolError>;
} {
  return { text: result.text, poolError: findPoolError(result.error) };
}

function expectedOutcome(
  strategy: Strategy,
  kind: string,
): ReturnType<typeof memberFailureOutcome> {
  return strategy === 'failover'
    ? { text: 'gpt-served', poolError: undefined }
    : { text: '', poolError: { name: 'OAuthSlotPoolError', kind } };
}

describe('issue #4149 {all} discovery timing', () => {
  it.each(STRATEGIES)(
    'a slot logged in after the first request is used by the next request under %s',
    async (strategy) => {
      const harness = await RoutingHarness.create({
        opus: allSlotsMember('opus'),
        storedSlots: ['a'],
      });
      harness.network.respondWith((send) =>
        send.target === 'opus' ? 'payment' : 'ok',
      );
      const lb = harness.registerLoadBalancer(strategy, [
        harness.opusSubProfile(),
        harness.gptSubProfile(),
      ]);
      await runRequest(lb, harness.requestOptions('load-balancer'));
      if (strategy === 'round-robin') {
        await runRequest(lb, harness.requestOptions('load-balancer'));
      }
      await harness.storeOpusSlot('b');
      const mark = harness.network.sends.length;

      await runRequest(lb, harness.requestOptions('load-balancer'));

      expect(opusOnly(harness.network.trace().slice(mark))).toStrictEqual([
        'opus/a',
        'opus/b',
      ]);
    },
  );

  it('a standalone profile sees a slot logged in after its first request', async () => {
    const harness = await RoutingHarness.create({
      opus: allSlotsMember('standalone-all'),
      storedSlots: ['a', 'b'],
    });
    harness.network.respondWith(() => 'payment');
    await runRequest(
      harness.standaloneOpus(),
      claudeOptions(harness, 'standalone-all'),
    );
    await harness.storeOpusSlot('c');
    const mark = harness.network.sends.length;

    await runRequest(
      harness.standaloneOpus(),
      claudeOptions(harness, 'standalone-all'),
    );

    expect(harness.network.trace().slice(mark)).toStrictEqual([
      'opus/a',
      'opus/b',
      'opus/c',
    ]);
  });

  it('a slot logged in during a request joins the next request, not the running one', async () => {
    const harness = await RoutingHarness.create({
      opus: allSlotsMember('opus'),
      storedSlots: ['a', 'b'],
    });
    harness.network.respondWith(async (send, sequence) => {
      if (sequence === 1) await harness.storeOpusSlot('c');
      return send.target === 'opus' ? 'payment' : 'ok';
    });
    const lb = harness.registerLoadBalancer('failover', [
      harness.opusSubProfile(),
      harness.gptSubProfile(),
    ]);

    await runRequest(lb, harness.requestOptions('load-balancer'));
    const afterFirst = harness.network.sends.length;
    await runRequest(lb, harness.requestOptions('load-balancer'));

    expect(
      opusOnly(harness.network.trace().slice(0, afterFirst)),
    ).toStrictEqual(['opus/a', 'opus/b']);
    expect(opusOnly(harness.network.trace().slice(afterFirst))).toStrictEqual([
      'opus/a',
      'opus/b',
      'opus/c',
    ]);
  });

  it('a credential removed during a request stays a missing slot of that request without a send or a login', async () => {
    const harness = await RoutingHarness.create({
      opus: allSlotsMember('opus'),
      storedSlots: ['a', 'b'],
    });
    harness.network.respondWith(async (send, sequence) => {
      if (sequence === 1) await harness.removeStoredSlot('claudecode', 'b');
      return send.target === 'opus' ? 'payment' : 'ok';
    });
    const lb = harness.registerLoadBalancer('failover', [
      harness.opusSubProfile(),
      harness.gptSubProfile(),
    ]);

    const result = await runRequest(
      lb,
      harness.requestOptions('load-balancer'),
    );

    expect(result.text).toBe('gpt-served');
    expect(harness.network.trace()).toStrictEqual(['opus/a', 'gpt']);
    expect(harness.issuer.initiateAuthCalls).toBe(0);
  });

  it('lists the provider once for a request that rotates through every slot', async () => {
    const harness = await RoutingHarness.create({
      opus: allSlotsMember('opus'),
      storedSlots: ['a', 'b', 'c'],
    });
    harness.network.respondWith((send) =>
      send.target === 'opus' ? 'payment' : 'ok',
    );
    const lb = harness.registerLoadBalancer('failover', [
      harness.opusSubProfile(),
      harness.gptSubProfile(),
    ]);

    await runRequest(lb, harness.requestOptions('load-balancer'));

    expect(
      harness.tokenStore.listCalls.filter((name) => name === 'claudecode'),
    ).toStrictEqual(['claudecode']);
  });
});

describe('issue #4149 {all} with nothing to enumerate', () => {
  it.each(STRATEGIES)(
    'an empty pool sends nothing for the member, invents no default and opens no login under %s',
    async (strategy) => {
      const harness = await RoutingHarness.create({
        opus: allSlotsMember('opus'),
        storedSlots: [],
      });
      harness.settings.setProviderSetting(
        'claudecode',
        'auth-key',
        'sk-ambient',
      );
      const lb = harness.registerLoadBalancer(strategy, [
        harness.opusSubProfile(),
        harness.gptSubProfile(),
      ]);

      const result = await runRequest(
        lb,
        harness.requestOptions('load-balancer'),
      );

      expect(harness.network.sends.map((send) => send.target)).not.toContain(
        'opus',
      );
      expect(
        harness.network.sends.map((send) => send.credential),
      ).not.toContain('sk-ambient');
      expect(harness.issuer.initiateAuthCalls).toBe(0);
      expect(memberFailureOutcome(result)).toStrictEqual(
        expectedOutcome(strategy, 'pool-empty'),
      );
    },
  );

  it.each(['pool-empty', 'discovery-failed'])(
    'traces a selected round-robin member with no send on %s',
    async (result) => {
      const harness = await RoutingHarness.create({
        opus: allSlotsMember('opus'),
        storedSlots: [],
      });
      if (result === 'discovery-failed') {
        harness.tokenStore.failListing(
          'claudecode',
          new Error('credential store unavailable'),
        );
      }
      const lb = harness.registerLoadBalancer('round-robin');

      const failed = await runRequest(
        lb,
        harness.requestOptions('load-balancer'),
      );

      expect(failed.error).toBeDefined();
      expect(harness.network.trace()).toStrictEqual([]);
      expect(harness.manager.readRoutingRequests()[0]).toMatchObject({
        outcome: 'credential-missing',
        actualSends: 0,
        attempts: [
          {
            memberOrdinal: 1,
            bucketOrdinal: null,
            phase: 'credential',
            sent: false,
            result: result === 'pool-empty' ? 'no-token' : 'credential-failed',
          },
        ],
      });
      expect(
        await runRequest(lb, harness.requestOptions('load-balancer')),
      ).toStrictEqual({ text: 'gpt-served' });
      expect(harness.network.trace()).toStrictEqual(['gpt']);
    },
  );

  it('an empty pool fails a standalone profile before any send', async () => {
    const harness = await RoutingHarness.create({
      opus: allSlotsMember('standalone-all'),
      storedSlots: [],
    });

    const result = await runRequest(
      harness.standaloneOpus(),
      claudeOptions(harness, 'standalone-all'),
    );

    expect(findPoolError(result.error)).toStrictEqual({
      name: 'OAuthSlotPoolError',
      kind: 'pool-empty',
    });
    expect(harness.network.sends).toHaveLength(0);
    expect(harness.issuer.initiateAuthCalls).toBe(0);
  });

  it.each(STRATEGIES)(
    'a failing credential listing is reported apart from an empty pool and sends nothing under %s',
    async (strategy) => {
      const harness = await RoutingHarness.create({
        opus: allSlotsMember('opus'),
        storedSlots: ['a', 'b'],
      });
      harness.tokenStore.failListing(
        'claudecode',
        new Error('credential store unavailable'),
      );
      const lb = harness.registerLoadBalancer(strategy, [
        harness.opusSubProfile(),
        harness.gptSubProfile(),
      ]);

      const result = await runRequest(
        lb,
        harness.requestOptions('load-balancer'),
      );

      expect(harness.network.sends.map((send) => send.target)).not.toContain(
        'opus',
      );
      expect(harness.issuer.initiateAuthCalls).toBe(0);
      expect(memberFailureOutcome(result)).toStrictEqual(
        expectedOutcome(strategy, 'discovery-failed'),
      );
    },
  );

  it('a failing credential listing fails a standalone profile before any send', async () => {
    const harness = await RoutingHarness.create({
      opus: allSlotsMember('standalone-all'),
      storedSlots: ['a', 'b'],
    });
    harness.tokenStore.failListing(
      'claudecode',
      new Error('credential store unavailable'),
    );

    const result = await runRequest(
      harness.standaloneOpus(),
      claudeOptions(harness, 'standalone-all'),
    );

    expect(findPoolError(result.error)).toStrictEqual({
      name: 'OAuthSlotPoolError',
      kind: 'discovery-failed',
    });
    expect(harness.network.sends).toHaveLength(0);
    expect(harness.issuer.initiateAuthCalls).toBe(0);
  });

  it('recovers on the next request once the store lists slots again', async () => {
    const harness = await RoutingHarness.create({
      opus: allSlotsMember('standalone-all'),
      storedSlots: [],
    });
    const failed = await runRequest(
      harness.standaloneOpus(),
      claudeOptions(harness, 'standalone-all'),
    );
    await harness.storeOpusSlot('b');

    const next = await runRequest(
      harness.standaloneOpus(),
      claudeOptions(harness, 'standalone-all'),
    );

    expect(failed.error).toBeDefined();
    expect(next.text).toBe('opus-served');
    expect(harness.network.trace()).toStrictEqual(['opus/b']);
  });
});

describe('issue #4149 {all} before the request is admitted', () => {
  it('projects the prompt of a standalone profile from its first stored slot, then sends the projected request from that slot', async () => {
    const harness = await RoutingHarness.create({
      opus: allSlotsMember('standalone-all'),
      storedSlots: ['a', 'b'],
    });
    harness.settings.setCurrentProfileName('standalone-all');
    const provider = harness.standaloneOpus();
    const options = claudeOptions(harness, 'standalone-all');

    const projection = await provider.projectPromptEnvelope?.(options);
    const result = await runRequest(provider, {
      ...options,
      promptEnvelopeTransportToken: projection?.transportToken,
    });

    expect(projection).toBeDefined();
    expect(result.text).toBe('opus-served');
    expect(harness.network.trace()).toStrictEqual(['opus/a']);
  });

  it('still reports an empty pool as the typed pool failure, not as a missing credential, when the prompt was projected first', async () => {
    const harness = await RoutingHarness.create({
      opus: allSlotsMember('standalone-all'),
      storedSlots: [],
    });
    harness.settings.setCurrentProfileName('standalone-all');
    const provider = harness.standaloneOpus();
    const options = claudeOptions(harness, 'standalone-all');
    const projection = await provider.projectPromptEnvelope?.(options);

    const result = await runRequest(provider, {
      ...options,
      promptEnvelopeTransportToken: projection?.transportToken,
    });

    expect(findPoolError(result.error)).toStrictEqual({
      name: 'OAuthSlotPoolError',
      kind: 'pool-empty',
    });
    expect(harness.network.sends).toHaveLength(0);
    expect(harness.issuer.initiateAuthCalls).toBe(0);
  });
});

describe('issue #4149 {all} keeps explicit OAuth host and revision rules', () => {
  it('never sends a slot credential to an endpoint that is not an eligible OAuth host', async () => {
    const harness = await RoutingHarness.create({
      opus: allSlotsMember('opus'),
      storedSlots: ['a', 'b'],
    });
    const lb = harness.registerLoadBalancer('failover', [
      harness.opusSubProfile(allSlotsMember('opus'), {
        baseURL: 'https://proxy.example.test/anthropic',
      }),
      harness.gptSubProfile(),
    ]);

    const result = await runRequest(
      lb,
      harness.requestOptions('load-balancer'),
    );

    expect(result.text).toBe('gpt-served');
    const slotTokens = Object.values(SLOT_TOKENS);
    const carried = [
      ...harness.network.sends.map((send) => send.credential),
      ...harness.network.refused.map((refusal) => refusal.credential),
    ];
    expect(carried.filter((value) => slotTokens.includes(value))).toStrictEqual(
      [],
    );
    expect(harness.issuer.initiateAuthCalls).toBe(0);
  });

  it('stops before the next slot when the member is replaced by one without the selector mid-request', async () => {
    const harness = await RoutingHarness.create({
      opus: allSlotsMember('opus'),
      storedSlots: ['a', 'b'],
    });
    const lb = harness.registerLoadBalancer('failover', [
      harness.opusSubProfile(),
      harness.gptSubProfile(),
    ]);
    const options = harness.admittedLoadBalancerOptions();
    harness.network.respondWith((send, sequence) => {
      if (sequence === 1) {
        harness.registerLoadBalancer('failover', [
          { ...harness.opusSubProfile(), auth: { type: 'oauth' } },
          harness.gptSubProfile(),
        ]);
      }
      return send.target === 'opus' ? 'payment' : 'ok';
    });

    await runRequest(lb, options);

    expect(opusOnly(harness.network.trace())).toStrictEqual(['opus/a']);
  });

  it('keeps rotating when the same member is reloaded unchanged mid-request', async () => {
    const harness = await RoutingHarness.create({
      opus: allSlotsMember('opus'),
      storedSlots: ['a', 'b'],
    });
    const lb = harness.registerLoadBalancer('failover', [
      harness.opusSubProfile(),
      harness.gptSubProfile(),
    ]);
    const options = harness.admittedLoadBalancerOptions();
    harness.network.respondWith((send, sequence) => {
      if (sequence === 1) {
        harness.registerLoadBalancer('failover', [
          harness.opusSubProfile(),
          harness.gptSubProfile(),
        ]);
      }
      return send.credential.endsWith('slot-a') ? 'payment' : 'ok';
    });

    const result = await runRequest(lb, options);

    expect(result.text).toBe('opus-served');
    expect(harness.network.trace()).toStrictEqual(['opus/a', 'opus/b']);
  });
});

describe('issue #4149 {all} and a manual starting slot', () => {
  it('refuses an ambiguous switch across two members and selects a slot only the {all} member lists', async () => {
    const first = { name: 'opus-one', buckets: ['a', 'b'] };
    const second = allSlotsMember('opus-two');
    const harness = await RoutingHarness.create({
      opus: first,
      storedSlots: ['a', 'b', 'c'],
    });
    harness.registerMemberProfile(second);
    const lb = harness.registerLoadBalancer('failover', [
      harness.opusSubProfile(first),
      harness.opusSubProfile(second),
      harness.gptSubProfile(),
    ]);
    harness.network.respondWith(() => 'payment');
    await runRequest(lb, harness.requestOptions('load-balancer'));

    const ambiguous = await harness.oauth.selectStartingSlot('claudecode', 'b');
    const unique = await harness.oauth.selectStartingSlot('claudecode', 'c');
    const missing = await harness.oauth.selectStartingSlot('claudecode', 'zz');
    harness.network.respondWith((send) =>
      send.credential.endsWith('slot-c') || send.target === 'gpt'
        ? 'ok'
        : 'payment',
    );
    const mark = harness.network.sends.length;
    await runRequest(lb, harness.requestOptions('load-balancer'));

    expect(ambiguous.status).toBe('ambiguous');
    expect(unique.status).toBe('selected');
    expect(missing.status).toBe('ineligible');
    expect(harness.network.trace().slice(mark)).toStrictEqual([
      'opus/a',
      'opus/b',
      'opus/c',
    ]);
  });

  it('refuses a switch that two {all} members of one provider both list', async () => {
    const first = allSlotsMember('opus-one');
    const second = allSlotsMember('opus-two');
    const harness = await RoutingHarness.create({
      opus: first,
      storedSlots: ['a', 'b'],
    });
    harness.registerMemberProfile(second);
    const lb = harness.registerLoadBalancer('failover', [
      harness.opusSubProfile(first),
      harness.opusSubProfile(second),
      harness.gptSubProfile(),
    ]);
    harness.network.respondWith(() => 'payment');
    await runRequest(lb, harness.requestOptions('load-balancer'));

    const selection = await harness.oauth.selectStartingSlot('claudecode', 'b');

    expect(selection.status).toBe('ambiguous');
  });

  it('selects a slot logged in after the profile last ran and starts the next request there', async () => {
    const harness = await RoutingHarness.create({
      opus: allSlotsMember('standalone-all'),
      storedSlots: ['a', 'b'],
    });
    await runRequest(
      harness.standaloneOpus(),
      claudeOptions(harness, 'standalone-all'),
    );
    await harness.storeOpusSlot('c');
    const selection = await harness.oauth.selectStartingSlot('claudecode', 'c');
    harness.oauth.resetBuckets('claudecode', false);
    const mark = harness.network.sends.length;

    await runRequest(
      harness.standaloneOpus(),
      claudeOptions(harness, 'standalone-all'),
    );

    expect(selection.status).toBe('selected');
    expect(harness.network.trace().slice(mark)).toStrictEqual(['opus/c']);
  });

  it('applies a switch to its own provider and leaves another provider with the same slot name alone', async () => {
    const harness = await RoutingHarness.create({
      opus: allSlotsMember('opus-all'),
      storedSlots: ['a', 'b', 'c'],
    });
    const codexIssuer = await harness.addCodexMember(['a', 'b']);
    const lb = harness.registerLoadBalancer('failover', [
      harness.opusSubProfile(allSlotsMember('opus-all')),
      harness.codexSubProfile('codex-all', [], { bucketSelector: 'all' }),
      harness.gptSubProfile(),
    ]);
    harness.network.respondWith((send) =>
      send.target === 'gpt' ? 'ok' : 'payment',
    );
    await runRequest(lb, harness.requestOptions('load-balancer'));

    const selection = await harness.oauth.selectStartingSlot('claudecode', 'b');
    const mark = harness.network.sends.length;
    await runRequest(lb, harness.requestOptions('load-balancer'));

    const trace = harness.network.accountTrace().slice(mark);
    expect(selection.status).toBe('selected');
    expect(trace.find((entry) => entry.startsWith('opus/'))).toBe('opus/b@-');
    expect(visitOrder(trace).find((entry) => entry.startsWith('codex/'))).toBe(
      'codex/a@acct-slot-a',
    );
    expect(codexIssuer.initiateAuthCalls).toBe(0);
  });
});

describe('issue #4149 slot admission after projection', () => {
  it.each(['remove', 'switch'] as const)(
    'sends and credits B when the starting slot changes by %s after projection',
    async (change) => {
      const profile = 'standalone-all';
      const harness = await RoutingHarness.create({
        opus: allSlotsMember(profile),
        storedSlots: ['a', 'b'],
      });
      harness.settings.setCurrentProfileName(profile);
      const provider = harness.standaloneOpus();
      const options = claudeOptions(harness, profile);
      const projection = await provider.projectPromptEnvelope?.(options);
      if (projection === undefined) throw new Error('No fixture projection');
      const changeStartingSlot = {
        remove: async () => {
          await harness.removeStoredSlot('claudecode', 'a');
          return harness.tokenStore.listBuckets('claudecode');
        },
        switch: () => harness.oauth.selectStartingSlot('claudecode', 'b'),
      };
      expect(await changeStartingSlot[change]()).toStrictEqual(
        change === 'remove' ? ['b'] : { status: 'selected' },
      );

      try {
        expect(
          await runRequest(provider, {
            ...options,
            promptEnvelopeTransportToken: projection.transportToken,
          }),
        ).toStrictEqual({ text: 'opus-served' });
      } finally {
        await projection.releaseIfUnsent?.();
      }
      if (change === 'remove') await harness.storeOpusSlot('a');
      expect(
        await runRequest(provider, claudeOptions(harness, profile)),
      ).toStrictEqual({
        text: 'opus-served',
      });

      expect(harness.network.trace()).toStrictEqual(['opus/b', 'opus/b']);
      expect(harness.network.opusBodies[0]).toMatchObject({
        system: "You are Claude Code, Anthropic's official CLI for Claude.",
        messages: [
          {
            role: 'user',
            content: expect.stringContaining('test system prompt'),
          },
          { role: 'user', content: 'hello' },
        ],
      });
      const requests = harness.manager.readRoutingRequests();
      expect(requests).toHaveLength(2);
      expect(requests[0]).toMatchObject({
        outcome: 'served',
        actualSends: 1,
        attempts: [
          {
            bucketOrdinal: change === 'remove' ? 1 : 2,
            sent: true,
            result: 'served',
          },
        ],
      });
      expect(requests[1]).toMatchObject({
        outcome: 'served',
        actualSends: 1,
        attempts: [{ bucketOrdinal: 2, sent: true, result: 'served' }],
      });
    },
  );
});

describe('issue #4149 active OAuth scopes and discovery', () => {
  it.each([false, true])(
    'switches only among current route members after replacement (already served: %s)',
    async (served) => {
      const first = allSlotsMember('old-opus');
      const replacement = allSlotsMember('new-opus');
      const harness = await RoutingHarness.create({
        opus: first,
        storedSlots: ['a', 'b'],
      });
      const oldRoute = harness.registerLoadBalancer('failover');
      await runRequest(oldRoute, harness.admittedLoadBalancerOptions());
      const newRoute = harness.registerLoadBalancer('failover', [
        harness.opusSubProfile(replacement),
        harness.gptSubProfile(),
      ]);
      if (served)
        await runRequest(newRoute, harness.admittedLoadBalancerOptions());
      const options = harness.admittedLoadBalancerOptions();
      const mark = harness.network.sends.length;

      const selection = await harness.oauth.selectStartingSlot(
        'claudecode',
        'b',
      );
      expect(selection).toStrictEqual({ status: 'selected' });
      expect(await runRequest(newRoute, options)).toStrictEqual({
        text: 'opus-served',
      });
      expect(harness.network.trace().slice(mark)).toStrictEqual(['opus/b']);
    },
  );

  it('reports discovery failure through the real keyring store when listing is unavailable', async () => {
    const lockDir = await mkdtemp(join(tmpdir(), 'issue4149-keyring-'));
    const entries = new Map<string, string>();
    let listingDown = false;
    const credentialStore = new KeyringTokenStore({
      lockDir,
      secureStore: {
        get: async (key) => entries.get(key) ?? null,
        set: async (key, value) => {
          entries.set(key, value);
        },
        delete: async (key) => entries.delete(key),
        has: async (key) => entries.has(key),
        list: async () => {
          if (listingDown) throw new Error('fixture listing outage');
          return [...entries.keys()];
        },
      },
    });
    try {
      const profile = 'keyring-all';
      const harness = await RoutingHarness.create({
        opus: allSlotsMember(profile),
        storedSlots: ['a'],
        credentialStore,
      });
      harness.settings.setCurrentProfileName(profile);
      listingDown = true;
      const result = await runRequest(
        harness.standaloneOpus(),
        claudeOptions(harness, profile),
      );

      expect(findPoolError(result.error)).toStrictEqual({
        name: 'OAuthSlotPoolError',
        kind: 'discovery-failed',
      });
      expect(harness.network.trace()).toStrictEqual([]);
      expect(harness.manager.readRoutingRequests()[0]).toMatchObject({
        outcome: 'credential-missing',
        actualSends: 0,
        attempts: [{ result: 'credential-failed', sent: false }],
      });
      listingDown = false;
      expect(
        await runRequest(
          harness.standaloneOpus(),
          claudeOptions(harness, profile),
        ),
      ).toStrictEqual({ text: 'opus-served' });
      expect(harness.network.trace()).toStrictEqual(['opus/a']);
    } finally {
      await rm(lockDir, { recursive: true, force: true });
    }
  });
});
