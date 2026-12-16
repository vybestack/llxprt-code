/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Issue #4149 P02 (Codex binding): a Codex request carries a bearer and the
 * account id that belongs to it. Rotating OAuth slots inside a load-balancer
 * member must rotate both together, so one request never pairs one slot's
 * bearer with another slot's account. The real Codex provider, OAuth owner and
 * load balancer run; only the network and credential issuer are fixtures.
 */

import { describe, it, expect } from 'bun:test';
import {
  CODEX_SLOTS,
  CODEX_SLOT_NAMES,
  RoutingHarness,
  runRequest,
  visitOrder,
  type Strategy,
} from './helpers/issue4149-routing-harness.js';

import { createCodexResponsesWebSocketTransport } from '../openai-responses/openAIResponsesWebSocketTransport.js';
import {
  completingScript,
  connectionLimitScript,
  SocketHarness,
  type FakeSocket,
} from '../openai-responses/__tests__/openAIResponsesWebSocketTransport.test-helpers.js';

const STRATEGIES: readonly Strategy[] = ['failover', 'round-robin'];

async function codexHarness(strategy: Strategy): Promise<{
  harness: RoutingHarness;
  lbOptions: ReturnType<RoutingHarness['requestOptions']>;
  lb: ReturnType<RoutingHarness['registerLoadBalancer']>;
}> {
  const harness = await RoutingHarness.create();
  await harness.addCodexMember();
  const lb = harness.registerLoadBalancer(strategy, [
    harness.codexSubProfile('codex-member'),
    harness.gptSubProfile(),
  ]);
  return { harness, lb, lbOptions: harness.requestOptions('load-balancer') };
}

describe.each(STRATEGIES)(
  'issue #4149 Codex member under %s routing',
  (strategy) => {
    it('sends the first slot bearer with that slot account id', async () => {
      const { harness, lb } = await codexHarness(strategy);

      const result = await runRequest(
        lb,
        harness.requestOptions('load-balancer'),
      );

      expect(result.error).toBeUndefined();
      expect(harness.network.accountTrace()).toStrictEqual([
        'codex/x@acct-slot-x',
      ]);
    });

    it('rotates the bearer and the account id together when the first slot is rejected', async () => {
      const { harness, lb } = await codexHarness(strategy);
      harness.network.respondWith((send) =>
        send.credential === CODEX_SLOTS.x.token ? 'payment' : 'ok',
      );

      const result = await runRequest(
        lb,
        harness.requestOptions('load-balancer'),
      );

      expect(result.error).toBeUndefined();
      expect(visitOrder(harness.network.accountTrace())).toStrictEqual([
        'codex/x@acct-slot-x',
        'codex/y@acct-slot-y',
      ]);
    });

    it('starts the next request at the slot that served, with its own account id', async () => {
      const { harness, lb } = await codexHarness(strategy);
      harness.network.respondWith((send) =>
        send.credential === CODEX_SLOTS.x.token ? 'payment' : 'ok',
      );
      await runRequest(lb, harness.requestOptions('load-balancer'));
      harness.network.respondWith(() => 'ok');
      const mark = harness.network.sends.length;

      if (strategy === 'round-robin') {
        // The second round-robin request belongs to the other member.
        await runRequest(lb, harness.requestOptions('load-balancer'));
      }
      const markCodex = harness.network.sends.length;
      await runRequest(lb, harness.requestOptions('load-balancer'));

      expect(
        harness.network
          .accountTrace()
          .slice(strategy === 'failover' ? mark : markCodex),
      ).toStrictEqual(['codex/y@acct-slot-y']);
    });
  },
);

describe('issue #4149 Codex send diagnostics', () => {
  it.each([
    { mode: 'socket', limit: 1, frames: 1, http: [], text: 'socket-served' },
    {
      mode: 'handshake-failure',
      limit: 1,
      frames: 0,
      http: ['codex/x'],
      text: 'codex-served',
    },
    { mode: 'fallback', limit: 1, frames: 1, http: [], text: '' },
    {
      mode: 'fallback',
      limit: 2,
      frames: 1,
      http: ['codex/x'],
      text: 'codex-served',
    },
    { mode: 'reconnect', limit: 1, frames: 1, http: [], text: '' },
    { mode: 'reconnect', limit: 2, frames: 2, http: [], text: 'socket-served' },
  ])(
    'shares a $limit-send budget on the Codex $mode path',
    async ({ mode, limit, frames, http, text }) => {
      const complete = completingScript('socket-served');
      const scripts: Record<string, (conn: FakeSocket) => void> = {
        socket: complete,
        reconnect: connectionLimitScript(),
        'handshake-failure': (conn) => conn.error(),
        fallback: (conn) => {
          conn.open();
          conn.onSend = () => conn.error();
        },
      };
      const socket = new SocketHarness([scripts[mode], complete]);
      const transport = createCodexResponsesWebSocketTransport({
        openSocket: socket.openSocket,
      });
      try {
        const harness = await RoutingHarness.create();
        await harness.addCodexMember(CODEX_SLOT_NAMES, transport);
        const lb = harness.registerLoadBalancer('failover', [
          harness.codexSubProfile('codex-member'),
          harness.gptSubProfile(),
        ]);

        const result = await runRequest(
          lb,
          harness.requestOptions('load-balancer', { retries: limit }),
        );

        const sentFrames = socket.sockets.flatMap((conn) => conn.sent);
        expect(sentFrames).toHaveLength(frames);
        expect(
          sentFrames.every((body) => body.includes('response.create')),
        ).toBe(true);
        expect(harness.network.trace()).toStrictEqual([...http]);
        expect(result.error !== undefined).toBe(text === '');
        expect(result.text).toBe(text);
        expect(harness.manager.readRoutingRequests()[0]).toMatchObject({
          outcome: text === '' ? 'budget-stop' : 'served',
          actualSends: frames + http.length,
          budgetLimit: limit,
        });
        const attempts = harness.manager.readRoutingRequests()[0].attempts;
        expect(attempts[0]).toMatchObject({
          memberOrdinal: 1,
          bucketOrdinal: 1,
          sent: true,
        });
        expect(
          attempts
            .slice(1)
            .map(({ memberOrdinal, bucketOrdinal, sent, result }) => [
              memberOrdinal,
              bucketOrdinal,
              sent,
              result,
            ]),
        ).toStrictEqual(
          text === ''
            ? [
                [1, 2, false, 'unvisited'],
                [2, null, false, 'unvisited'],
              ]
            : [],
        );
        expect(attempts[0].result === 'served').toBe(text !== '');
      } finally {
        transport.close();
      }
    },
  );
});
