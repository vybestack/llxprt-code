/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Issue #4149 REQ-4: the routing trace store, driven the way the routers drive
 * it. These cover the bounds, the replay rule, the quota-versus-throttle
 * distinction and the redaction guarantee on their own; the end-to-end facts
 * through real providers and `/diagnostics` are in the CLI integration suite.
 */

import { describe, expect, it } from 'bun:test';
import {
  ROUTING_ATTEMPT_LIMIT,
  ROUTING_REQUEST_HISTORY_LIMIT,
} from '@vybestack/llxprt-code-core/runtime/contracts/index.js';
import { createRuntimeInvocationContext } from '@vybestack/llxprt-code-core/runtime/RuntimeInvocationContext.js';
import type { NetworkFetch } from '@vybestack/llxprt-code-core/utils/fetch.js';
import type { GenerateChatOptions } from '../IProvider.js';
import { AuthLockUnavailableError } from '../errors.js';
import {
  observeRoutingRequest,
  routingTraceStoreFor,
  type RoutingRequestTrace,
} from '../routingTrace.js';
import {
  attachTransportAttemptBudget,
  RETRY_REQUEST_CONTEXT_KEY,
} from '../transportAttemptBudget.js';

function optionsWith(
  fetch: NetworkFetch = async () => new Response('ok'),
  metadata?: Record<string, unknown>,
): GenerateChatOptions {
  return {
    contents: [],
    metadata,
    invocation: createRuntimeInvocationContext({
      runtimeId: 'routing-trace-test',
      fetch,
      providerName: 'load-balancer',
      ephemeralsSnapshot: {},
    }),
  };
}

function beginRequest(
  owner: object,
  options: GenerateChatOptions = optionsWith(),
): RoutingRequestTrace {
  return routingTraceStoreFor(owner).begin({
    revisionOwner: owner,
    policy: 'failover',
    startReason: 'fresh-request',
    memberCount: 2,
    options,
  });
}

function rejection(status: number, body: Record<string, unknown>): Error {
  return Object.assign(new Error('provider said no'), { status, ...body });
}

/** Opens an attempt, sends through the observed fetch, and fails it with `error`. */
async function failSentAttempt(
  trace: RoutingRequestTrace,
  error: unknown,
): Promise<void> {
  const admitted = trace.admit(optionsWith());
  const attempt = trace.member(1).openAttempt(1, 2, admitted);
  await admitted.invocation?.fetch('https://wire.test/send');
  attempt.end('error', error);
}

describe('routing trace classification of a sent attempt', () => {
  it('reports quota only when the provider says the quota is exhausted', async () => {
    const owner = {};
    const trace = beginRequest(owner);
    await failSentAttempt(
      trace,
      rejection(429, { error: { code: 'insufficient_quota' } }),
    );
    await failSentAttempt(
      trace,
      rejection(429, { error: { code: 'rate_limit_exceeded' } }),
    );

    const [first, second] = routingTraceStoreFor(owner).snapshot()[0].attempts;

    expect(first).toMatchObject({
      result: 'provider-rejected',
      failure: 'quota',
    });
    expect(second).toMatchObject({
      result: 'provider-rejected',
      failure: 'rate_limit',
    });
  });

  it('keeps provider text, credentials and other error fields out of the snapshot', async () => {
    const owner = {};
    await failSentAttempt(
      beginRequest(owner),
      Object.assign(
        new Error(
          'Bearer sk-ant-oat01-LEAK in /Users/someone/.llxprt/oauth/lock',
        ),
        {
          status: 402,
          headers: { authorization: 'Bearer sk-ant-oat01-LEAK' },
          accountId: 'acct-LEAK',
        },
      ),
    );

    const text = JSON.stringify(routingTraceStoreFor(owner).snapshot());

    expect(text).toContain('payment');
    for (const leaked of [
      'LEAK',
      'Bearer',
      '/Users',
      'acct',
      'authorization',
    ]) {
      expect(text).not.toContain(leaked);
    }
  });
});

describe('routing trace transport boundary', () => {
  it('counts a request only when it reaches the fetch of an open attempt', async () => {
    const reached: string[] = [];
    const owner = {};
    const base = optionsWith(async (input) => {
      reached.push(String(input));
      return new Response('ok');
    });
    const trace = beginRequest(owner, base);
    const admitted = trace.admit(base);
    const fetch = admitted.invocation?.fetch;
    if (fetch === undefined) throw new Error('admitted options lost the fetch');

    await fetch('https://wire.test/outside-an-attempt');
    const attempt = trace.member(1).openAttempt(null, null, admitted);
    await fetch('https://wire.test/inside');
    attempt.end('success');
    await fetch('https://wire.test/after-the-attempt');

    const [request] = routingTraceStoreFor(owner).snapshot();
    expect(reached).toHaveLength(3);
    expect(request.actualSends).toBe(1);
    expect(request.attempts[0]).toMatchObject({ sent: true, result: 'served' });
  });

  it('records an attempt that never reached the fetch as not sent', () => {
    const owner = {};
    const trace = beginRequest(owner);
    const attempt = trace.member(1).openAttempt(1, 2, optionsWith());

    attempt.end('error', new Error('no credential'));

    const [request] = routingTraceStoreFor(owner).snapshot();
    expect(request.actualSends).toBe(0);
    expect(request.attempts[0]).toMatchObject({
      sent: false,
      result: 'failed',
    });
  });
});

describe('routing trace credential failures that sent nothing', () => {
  function unsentResult(error: unknown): string | undefined {
    const owner = {};
    const trace = beginRequest(owner);
    trace.member(1).openAttempt(1, 2, optionsWith()).end('error', error);
    return routingTraceStoreFor(owner).snapshot()[0]?.attempts[0]?.result;
  }

  it('reports a login lock that could not be acquired apart from a missing credential', () => {
    expect(
      unsentResult(new AuthLockUnavailableError('lock held by another login')),
    ).toBe('lock-wait-failed');
  });

  it('settles the request as a credential outcome when the lock wait ended it', () => {
    const owner = {};
    const trace = beginRequest(owner);
    trace
      .member(1)
      .openAttempt(1, 2, optionsWith())
      .end('error', new AuthLockUnavailableError('lock held'));
    trace.finish(new AuthLockUnavailableError('lock held'));

    expect(routingTraceStoreFor(owner).snapshot()[0]?.outcome).toBe(
      'credential-missing',
    );
  });
});

describe('routing trace bounds', () => {
  it('keeps only the newest requests', () => {
    const owner = {};
    for (let index = 0; index <= ROUTING_REQUEST_HISTORY_LIMIT + 2; index++) {
      beginRequest(owner)
        .member(index + 1)
        .passOver('health-skip');
    }

    const snapshot = routingTraceStoreFor(owner).snapshot();

    expect(snapshot).toHaveLength(ROUTING_REQUEST_HISTORY_LIMIT);
    expect(
      snapshot.map((request) => request.attempts[0].memberOrdinal),
    ).toStrictEqual([4, 5, 6, 7, 8]);
  });

  it('counts entries beyond the per-request limit instead of keeping them', () => {
    const owner = {};
    const trace = beginRequest(owner);
    for (let index = 0; index < ROUTING_ATTEMPT_LIMIT + 6; index++) {
      trace.member(1).passOver('health-skip');
    }

    const [request] = routingTraceStoreFor(owner).snapshot();

    expect(request.attempts).toHaveLength(ROUTING_ATTEMPT_LIMIT);
    expect(request.omittedAttempts).toBe(6);
  });

  it('keeps one agent owner from seeing another owner requests', () => {
    const first = {};
    const second = {};
    beginRequest(first);

    expect(routingTraceStoreFor(first).snapshot()).toHaveLength(1);
    expect(routingTraceStoreFor(second).snapshot()).toHaveLength(0);
  });
});

describe('routing trace request lifecycle', () => {
  it('continues one trace when the same request record is presented again', () => {
    const owner = {};
    const options = optionsWith(undefined, { [RETRY_REQUEST_CONTEXT_KEY]: {} });

    const first = beginRequest(owner, options);
    const replay = beginRequest(owner, options);
    const fresh = beginRequest(
      owner,
      optionsWith(undefined, { [RETRY_REQUEST_CONTEXT_KEY]: {} }),
    );

    expect(replay).toBe(first);
    expect(fresh).not.toBe(first);
    expect(routingTraceStoreFor(owner).snapshot()).toHaveLength(2);
  });

  it('settles as served on completion, as the failure when it throws, and as aborted when the consumer leaves', async () => {
    const owner = {};
    async function* completes(): AsyncGenerator<number> {
      yield 1;
    }
    async function* fails(): AsyncGenerator<number> {
      yield* [];
      throw new Error('boom');
    }
    async function* endless(): AsyncGenerator<number> {
      yield 1;
      yield 2;
    }

    for await (const _ of observeRoutingRequest(
      beginRequest(owner),
      completes(),
    ))
      void _;
    await expect(
      (async () => {
        for await (const _ of observeRoutingRequest(
          beginRequest(owner),
          fails(),
        ))
          void _;
      })(),
    ).rejects.toThrow('boom');
    for await (const _ of observeRoutingRequest(
      beginRequest(owner),
      endless(),
    )) {
      void _;
      break;
    }

    expect(
      routingTraceStoreFor(owner)
        .snapshot()
        .map((request) => request.outcome),
    ).toStrictEqual(['served', 'failed', 'aborted']);
  });

  it('passes a member over for a TPM reading as a skip with no send', () => {
    const owner = {};
    const trace = beginRequest(owner);

    trace.member(1).passOver('tpm-skip');

    const [request] = routingTraceStoreFor(owner).snapshot();
    expect(request.attempts).toStrictEqual([
      {
        memberOrdinal: 1,
        bucketOrdinal: null,
        phase: 'preflight',
        result: 'tpm-skip',
        sent: false,
        committed: false,
      },
    ]);
  });
});

describe('routing diagnostics beyond the retained attempt list', () => {
  it('counts distinct visits after truncation and reports even an omitted budget stop', async () => {
    const owner = {};
    const sent = ROUTING_ATTEMPT_LIMIT + 1;
    const { options, budget, release } = attachTransportAttemptBudget(
      optionsWith(),
      sent,
    );
    const trace = beginRequest(owner, options);
    const admitted = trace.admit(options);
    const error = rejection(429, { error: { code: 'rate_limit_exceeded' } });
    for (let slot = 1; slot <= sent; slot++) {
      const attempt = trace.member(1).openAttempt(slot, sent + 1, admitted);
      await admitted.invocation?.fetch('https://wire.test/send');
      budget.used++;
      attempt.end('error', error);
    }
    trace.finish(error);
    release();

    expect(routingTraceStoreFor(owner).snapshot()[0]).toMatchObject({
      outcome: 'budget-stop',
      actualSends: sent,
      rotationVisits: sent,
      omittedAttempts: 3,
    });
    expect(routingTraceStoreFor(owner).snapshot()[0].attempts).toHaveLength(
      ROUTING_ATTEMPT_LIMIT,
    );
  });
});
