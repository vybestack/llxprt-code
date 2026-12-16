/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Issue #4149 REQ-4, end to end: the real routing layers (LoadBalancingProvider,
 * RetryOrchestrator, a real AnthropicProvider and OpenAIProvider, a real
 * OAuthManager) run against the fake wire of the issue #4149 routing harness,
 * and the real `/diagnostics` command renders what the agent snapshot reports.
 * Only the network and the credential issuer are fake. Every expectation reads
 * the rendered text and, where it matters, the sends the fake wire recorded.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { assembleProfilePersistence } from '../../../../agents/src/api/profilePersistenceAssembly.js';
import {
  GPT_API_KEY,
  GPT_MODEL,
  OPUS_MODEL,
  RoutingHarness,
  SLOT_TOKENS,
  runRequest,
  type HarnessOptions,
  type Strategy,
} from '../../../../providers/src/__tests__/helpers/issue4149-routing-harness.js';
import {
  LoadBalancingProvider,
  type ResolvedSubProfile,
} from '../../../../providers/src/LoadBalancingProvider.js';
import type { IProvider } from '../../../../providers/src/IProvider.js';
import { registerDiagnosticsCommand } from '../../__tests__/diagnostics-command-test-owner.js';
import {
  setupDiagnosticsTest,
  teardownDiagnosticsTest,
} from './__tests__/diagnosticsCommand-test-helpers.js';

interface RenderedAttempt {
  readonly member: number;
  readonly bucket: number | null;
  readonly neverSelected: boolean;
  readonly phase: string;
  readonly result: string;
  readonly failure: string | undefined;
  readonly sent: boolean;
  readonly committed: boolean;
}

interface RenderedRequest {
  readonly revision: string;
  readonly policy: string;
  readonly startReason: string;
  readonly outcome: string;
  readonly attempts: readonly RenderedAttempt[];
  readonly actualSends: number;
  readonly budgetLimit: number;
  readonly rotationVisits: number;
}

const noProfileWrites = {
  saveProfile: async (): Promise<void> => {},
  deleteProfile: async (): Promise<void> => {},
};

/** Runs the real `/diagnostics` command over one harness's agent snapshot. */
async function renderDiagnostics(harness: RoutingHarness): Promise<string> {
  const fixture = setupDiagnosticsTest();
  try {
    const persistence = assembleProfilePersistence(
      () => OPUS_MODEL,
      () => 'load-balancer',
      harness.settings,
      harness.manager,
      () => ({}),
      noProfileWrites,
    );
    const context = fixture.mockContext;
    const runtimeApi = Object.assign(context.runtimeApi, {
      getRuntimeDiagnosticsSnapshot: persistence.getRuntimeDiagnosticsSnapshot,
    });
    Object.defineProperty(context, 'runtimeApi', { get: () => runtimeApi });
    const result = await registerDiagnosticsCommand(context).action?.(
      context,
      '',
    );
    if (!result || result.type !== 'message') {
      throw new Error('Expected /diagnostics to return a message');
    }
    return result.content;
  } finally {
    teardownDiagnosticsTest(fixture);
  }
}

function routingSection(output: string): string {
  const start = output.indexOf('## Routing Diagnostics');
  if (start < 0) return '';
  const next = output.indexOf('\n## ', start + 1);
  return next < 0 ? output.slice(start) : output.slice(start, next);
}

function field(block: string, label: string): string {
  const line = block.split('\n').find((l) => l.startsWith(`- ${label}: `));
  if (line === undefined) throw new Error(`No "${label}" line in:\n${block}`);
  return line.slice(`- ${label}: `.length);
}

const ATTEMPT_LINE =
  /^ {2}- member (\d+)(?:, bucket (\d+))?(: Never selected)? \[phase: ([\w-]+), result: ([\w-]+)(?: \(([\w]+)\))?, sent: (true|false), committed: (true|false)\]$/;

/** A regex group that did not take part in the match is undefined at runtime. */
function group(value: string | undefined): string | undefined {
  return value;
}

function parseAttempt(line: string): RenderedAttempt {
  const match = ATTEMPT_LINE.exec(line);
  if (match === null) throw new Error(`Unrecognized attempt line: ${line}`);
  return {
    member: Number(match[1]),
    bucket: group(match[2]) === undefined ? null : Number(match[2]),
    neverSelected: group(match[3]) !== undefined,
    phase: match[4],
    result: match[5],
    failure: group(match[6]),
    sent: match[7] === 'true',
    committed: match[8] === 'true',
  };
}

function counts(
  block: string,
): Pick<RenderedRequest, 'actualSends' | 'budgetLimit' | 'rotationVisits'> {
  const text = field(block, 'Counts');
  const read = (label: string): number => {
    const match = new RegExp(`${label}: (\\d+)`).exec(text);
    if (match === null) throw new Error(`No "${label}" in counts: ${text}`);
    return Number(match[1]);
  };
  return {
    actualSends: read('actual sends'),
    budgetLimit: read('budget limit'),
    rotationVisits: read('rotation visits'),
  };
}

function parseRequests(output: string): RenderedRequest[] {
  const section = routingSection(output);
  return section
    .split('\n### Request revision: ')
    .slice(1)
    .map((block) => {
      const [revision, ...rest] = block.split('\n');
      const body = rest.join('\n');
      return {
        revision,
        policy: field(body, 'Policy'),
        startReason: field(body, 'Start reason'),
        outcome: field(body, 'Outcome'),
        attempts: rest
          .filter((line) => line.startsWith('  - '))
          .map(parseAttempt),
        ...counts(body),
      };
    });
}

async function renderedRequests(
  harness: RoutingHarness,
): Promise<RenderedRequest[]> {
  return parseRequests(await renderDiagnostics(harness));
}

function lastOf<T>(items: readonly T[]): T {
  const last = items[items.length - 1];
  if (last === undefined) throw new Error('Expected at least one item');
  return last;
}

/** A compact, order-preserving view of what a request did at each target. */
function steps(request: RenderedRequest): string[] {
  return request.attempts.map((attempt) => {
    const target =
      attempt.bucket === null
        ? `m${attempt.member}`
        : `m${attempt.member}/b${attempt.bucket}`;
    const failure = attempt.failure === undefined ? '' : `:${attempt.failure}`;
    return `${target} ${attempt.phase} ${attempt.result}${failure}${attempt.sent ? ' sent' : ''}`;
  });
}

interface LoadBalancerSetup {
  readonly strategy?: Strategy;
  readonly members?: (harness: RoutingHarness) => ResolvedSubProfile[];
  readonly ephemeral?: Record<string, unknown>;
  /** Shared limit of the profile; a member's own window can only lower it. */
  readonly contextLimit?: number;
}

async function createLoadBalancer(
  harnessOptions: HarnessOptions = {},
  setup: LoadBalancerSetup = {},
): Promise<{ harness: RoutingHarness; lb: IProvider }> {
  const harness = await RoutingHarness.create(harnessOptions);
  const members = setup.members?.(harness) ?? [
    harness.opusSubProfile(),
    harness.gptSubProfile(),
  ];
  if (setup.ephemeral === undefined && setup.contextLimit === undefined) {
    return {
      harness,
      lb: harness.registerLoadBalancer(setup.strategy ?? 'failover', members),
    };
  }
  harness.manager.registerProvider(
    new LoadBalancingProvider(
      {
        profileName: 'fixture-failover',
        strategy: setup.strategy ?? 'failover',
        subProfiles: members,
        lbProfileEphemeralSettings: setup.ephemeral,
        contextLimit: setup.contextLimit,
      },
      harness.manager,
    ),
  );
  const lb = harness.manager.getProviderByName('load-balancer');
  if (lb === undefined) throw new Error('load balancer not registered');
  return { harness, lb };
}

function request(harness: RoutingHarness, retries?: number) {
  return harness.requestOptions(
    'load-balancer',
    retries === undefined ? {} : { retries },
  );
}

function opusRejects(
  reply: 'payment' | 'unauthorized' | 'quota',
): (send: { target: string }) => 'ok' | typeof reply {
  return (send) => (send.target === 'opus' ? reply : 'ok');
}

// The OpenAI SDK refuses to run beside a DOM `window`, which the CLI test
// preload installs. A real session has none, so the GPT member is exercised
// without it and the preload's window is put back afterwards.
describe('/diagnostics routing', () => {
  let preloadedWindow: PropertyDescriptor | undefined;

  beforeEach(() => {
    preloadedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Reflect.deleteProperty(globalThis, 'window');
  });

  afterEach(() => {
    if (preloadedWindow !== undefined) {
      Object.defineProperty(globalThis, 'window', preloadedWindow);
    }
  });

  describe('/diagnostics routing: where each request stopped, from a real routed request', () => {
    it('shows a slot whose credential could not be read as a credential stop with no send, then B serving', async () => {
      const { harness, lb } = await createLoadBalancer({ storedSlots: ['b'] });

      const result = await runRequest(lb, request(harness));

      const [rendered] = await renderedRequests(harness);
      expect(result.text).toBe('opus-served');
      expect(harness.network.trace()).toStrictEqual(['opus/b']);
      expect(steps(rendered)).toStrictEqual([
        'm1/b1 credential no-token',
        'm1/b2 committed served sent',
      ]);
      expect(rendered.outcome).toBe('served');
      expect(rendered.actualSends).toBe(1);
      expect(rendered.rotationVisits).toBe(2);
      expect(rendered.attempts[0]).toMatchObject({ sent: false });
    });

    it('shows no send and a credential-missing outcome when no slot of the selected member has a credential', async () => {
      const { harness, lb } = await createLoadBalancer(
        { storedSlots: [] },
        { strategy: 'round-robin' },
      );

      const result = await runRequest(lb, request(harness));

      const [rendered] = await renderedRequests(harness);
      expect(result.error).toBeDefined();
      expect(harness.network.sends).toHaveLength(0);
      expect(rendered.outcome).toBe('credential-missing');
      expect(rendered.actualSends).toBe(0);
      expect(steps(rendered)[0]).toBe('m1/b1 credential no-token');
      expect(rendered.attempts.every((attempt) => !attempt.sent)).toBe(true);
    });

    it('shows provider rejection of A and B serving, with the rejection kind and one send per slot', async () => {
      const { harness, lb } = await createLoadBalancer();
      harness.network.respondWith((send) =>
        send.credential === SLOT_TOKENS.a ? 'payment' : 'ok',
      );

      await runRequest(lb, request(harness));

      const [rendered] = await renderedRequests(harness);
      expect(harness.network.trace()).toStrictEqual(['opus/a', 'opus/b']);
      expect(steps(rendered)).toStrictEqual([
        'm1/b1 dispatch provider-rejected:payment sent',
        'm1/b2 committed served sent',
      ]);
      expect(rendered).toMatchObject({
        policy: 'failover',
        startReason: 'fresh-request',
        outcome: 'served',
        actualSends: 2,
        rotationVisits: 2,
      });
    });

    it('reports an authentication rejection as auth, not as an exhausted quota', async () => {
      const { harness, lb } = await createLoadBalancer();
      harness.network.respondWith((send) =>
        send.credential === SLOT_TOKENS.a ? 'unauthorized' : 'ok',
      );

      await runRequest(lb, request(harness));

      const [rendered] = await renderedRequests(harness);
      expect(rendered.attempts[0]).toMatchObject({
        result: 'provider-rejected',
        failure: 'auth',
        sent: true,
      });
      expect(rendered.attempts.map((attempt) => attempt.failure)).not.toContain(
        'quota',
      );
    });

    it('keeps a plain throttle a throttle: every send of the same slot is counted and none is called quota', async () => {
      const { harness, lb } = await createLoadBalancer();
      harness.network.respondWith((send) =>
        send.credential === SLOT_TOKENS.a ? 'quota' : 'ok',
      );

      await runRequest(lb, request(harness));

      const [rendered] = await renderedRequests(harness);
      const sentOnA = harness.network.trace().filter((t) => t === 'opus/a');
      const rejectedOnA = rendered.attempts.filter(
        (attempt) =>
          attempt.bucket === 1 && attempt.result === 'provider-rejected',
      );
      expect(sentOnA.length).toBeGreaterThan(0);
      expect(rejectedOnA).toHaveLength(sentOnA.length);
      expect(rejectedOnA.every((a) => a.failure === 'rate_limit')).toBe(true);
      expect(rendered.actualSends).toBe(harness.network.sends.length);
    });

    it('shows GPT serving after both slots reject, and the next request starting at Opus again', async () => {
      const { harness, lb } = await createLoadBalancer();
      harness.network.respondWith(opusRejects('payment'));
      await runRequest(lb, request(harness));
      harness.network.respondWith(() => 'ok');
      await runRequest(lb, request(harness));

      const [first, second] = await renderedRequests(harness);
      expect(steps(first)).toStrictEqual([
        'm1/b1 dispatch provider-rejected:payment sent',
        'm1/b2 dispatch provider-rejected:payment sent',
        'm2 committed served sent',
      ]);
      expect(first.actualSends).toBe(3);
      expect(steps(second)).toStrictEqual(['m1/b1 committed served sent']);
      expect(second.actualSends).toBe(1);
      expect(second.revision).toBe(first.revision);
      expect(harness.network.trace()).toStrictEqual([
        'opus/a',
        'opus/b',
        'gpt',
        'opus/a',
      ]);
    });

    it('shows a member passed over because its circuit is open as never selected, with no send to it', async () => {
      const { harness, lb } = await createLoadBalancer(
        {},
        {
          ephemeral: {
            circuit_breaker_enabled: true,
            circuit_breaker_failure_threshold: 1,
          },
        },
      );
      harness.network.respondWith(opusRejects('payment'));
      await runRequest(lb, request(harness));
      const sendsBefore = harness.network.sends.length;
      harness.network.respondWith(() => 'ok');

      await runRequest(lb, request(harness));

      const second = lastOf(await renderedRequests(harness));
      expect(steps(second)).toStrictEqual([
        'm1 preflight health-skip',
        'm2 committed served sent',
      ]);
      expect(second.attempts[0]).toMatchObject({
        neverSelected: true,
        sent: false,
      });
      expect(harness.network.trace().slice(sendsBefore)).toStrictEqual(['gpt']);
      expect(second.actualSends).toBe(1);
    });

    it('shows a member whose context did not fit as a context skip with no send to it', async () => {
      const { harness, lb } = await createLoadBalancer(
        {},
        {
          contextLimit: 1_000_000,
          members: (h) => [
            { ...h.opusSubProfile(), contextWindow: 20 },
            h.gptSubProfile(),
          ],
        },
      );
      const oversized = {
        ...request(harness),
        contents: [
          {
            speaker: 'human' as const,
            blocks: [{ type: 'text' as const, text: 'x'.repeat(400) }],
          },
        ],
      };

      await runRequest(lb, oversized);

      const [rendered] = await renderedRequests(harness);
      expect(steps(rendered)).toStrictEqual([
        'm1 preflight context-skip',
        'm2 committed served sent',
      ]);
      expect(harness.network.trace()).toStrictEqual(['gpt']);
    });

    it('shows a budget stop with the slot and member it kept the request from reaching', async () => {
      const { harness, lb } = await createLoadBalancer();
      harness.network.respondWith(opusRejects('payment'));

      const result = await runRequest(lb, request(harness, 1));

      const [rendered] = await renderedRequests(harness);
      expect(result.error).toBeDefined();
      expect(harness.network.trace()).toStrictEqual(['opus/a']);
      expect(rendered.outcome).toBe('budget-stop');
      expect(rendered.budgetLimit).toBe(1);
      expect(rendered.actualSends).toBe(1);
      expect(steps(rendered)).toStrictEqual([
        'm1/b1 dispatch provider-rejected:payment sent',
        'm1/b2 budget unvisited',
        'm2 budget unvisited',
      ]);
      expect(rendered.rotationVisits).toBe(1);
    });

    it('shows a caller cancellation during slot A as aborted, with the one send that left', async () => {
      const { harness, lb } = await createLoadBalancer();
      const controller = new AbortController();
      harness.network.respondWith(() => {
        controller.abort(new Error('caller cancelled'));
        return 'payment';
      });

      await runRequest(
        lb,
        harness.requestOptions('load-balancer', { signal: controller.signal }),
      );

      const [rendered] = await renderedRequests(harness);
      expect(rendered.outcome).toBe('aborted');
      expect(rendered.actualSends).toBe(1);
      expect(harness.network.trace()).toStrictEqual(['opus/a']);
      expect(rendered.attempts[0]).toMatchObject({
        result: 'aborted',
        sent: true,
      });
      expect(rendered.attempts.map((attempt) => attempt.member)).not.toContain(
        2,
      );
    });

    it('shows a failure after output reached the caller as committed', async () => {
      const { harness, lb } = await createLoadBalancer({ streaming: true });
      harness.network.respondWith(() => 'stream-then-drop');

      const result = await runRequest(lb, request(harness));

      const [rendered] = await renderedRequests(harness);
      expect(result.text).toContain('partial-opus');
      expect(result.error).toBeDefined();
      expect(rendered.outcome).toBe('failed');
      expect(harness.network.sends).toHaveLength(1);
      expect(rendered.attempts).toHaveLength(1);
      expect(rendered.attempts[0]).toMatchObject({
        member: 1,
        phase: 'committed',
        result: 'failed',
        sent: true,
        committed: true,
      });
    });

    it('shows the round-robin policy and the member the cursor picked', async () => {
      const { harness, lb } = await createLoadBalancer(
        {},
        { strategy: 'round-robin' },
      );

      await runRequest(lb, request(harness));
      await runRequest(lb, request(harness));

      const [first, second] = await renderedRequests(harness);
      expect(first).toMatchObject({
        policy: 'round-robin',
        startReason: 'round-robin-cursor',
        outcome: 'served',
      });
      expect(steps(first)).toStrictEqual(['m1/b1 committed served sent']);
      expect(steps(second)).toStrictEqual(['m2 committed served sent']);
      expect(harness.network.trace()).toStrictEqual(['opus/a', 'gpt']);
    });
  });

  describe('/diagnostics routing: redaction, bounds and ownership', () => {
    it('prints no credential, member or profile name, bucket name, or provider error text', async () => {
      const { harness, lb } = await createLoadBalancer();
      harness.network.respondWith(opusRejects('payment'));
      await runRequest(lb, request(harness));

      const section = routingSection(await renderDiagnostics(harness));

      expect(section).toContain('Routing Diagnostics');
      const forbidden = [
        ...Object.values(SLOT_TOKENS).filter(
          (token): token is string => token !== undefined,
        ),
        GPT_API_KEY,
        'fixture-failover',
        OPUS_MODEL,
        GPT_MODEL,
        'Payment required',
        'billing_error',
        'authorization',
        'x-api-key',
      ];
      for (const value of forbidden) {
        expect(section).not.toContain(value);
      }
      expect(section).not.toMatch(/opus|gpt|claudecode|openai/i);
    });

    it('keeps only the newest requests and shows them oldest first', async () => {
      const { harness, lb } = await createLoadBalancer();
      for (let index = 0; index < 7; index++) {
        harness.network.respondWith(
          index === 6 ? opusRejects('payment') : () => 'ok',
        );
        await runRequest(lb, request(harness));
      }

      const rendered = await renderedRequests(harness);

      expect(rendered).toHaveLength(5);
      expect(harness.manager.readRoutingRequests()).toHaveLength(5);
      expect(lastOf(rendered).actualSends).toBe(3);
      expect(rendered.slice(0, 4).map((r) => r.actualSends)).toStrictEqual([
        1, 1, 1, 1,
      ]);
    });

    it('gives each agent its own history', async () => {
      const first = await createLoadBalancer();
      const second = await createLoadBalancer();

      await runRequest(first.lb, request(first.harness));

      expect(await renderedRequests(first.harness)).toHaveLength(1);
      expect(await renderedRequests(second.harness)).toHaveLength(0);
      expect(routingSection(await renderDiagnostics(second.harness))).toBe('');
    });

    it('labels a reloaded route as a new revision while earlier requests keep theirs', async () => {
      const { harness, lb } = await createLoadBalancer();
      await runRequest(lb, request(harness));
      const reloaded = harness.registerLoadBalancer('failover');

      await runRequest(reloaded, request(harness));

      const [before, after] = await renderedRequests(harness);
      expect(before.revision).not.toBe(after.revision);
      expect(
        harness.manager.readRoutingRequests().map((r) => r.revision),
      ).toStrictEqual([before.revision, after.revision]);
    });
  });
});
