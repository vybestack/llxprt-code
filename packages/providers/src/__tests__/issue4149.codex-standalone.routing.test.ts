/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'bun:test';
import { AllBucketsExhaustedError } from '../errors.js';
import { createCodexResponsesWebSocketTransport } from '../openai-responses/openAIResponsesWebSocketTransport.js';
import {
  complete,
  FakeSocket,
  frame,
  parsedObject,
} from '../openai-responses/__tests__/openAIResponsesWebSocketTransport.test-helpers.js';
import {
  CODEX_BASE_URL,
  CODEX_SLOTS,
  CODEX_USAGE_LIMIT,
  labelCredential,
  RoutingHarness,
  runRequest,
  type WireReply,
} from './helpers/issue4149-routing-harness.js';

const SLOTS: readonly ['x', 'y', 'z'] = ['x', 'y', 'z'];
const PROFILE = 'codex-three-slot-fixture';
const MODEL = 'gpt-5.6-sol';
const SESSION = 'routing-session-fixture';
const TRANSPORTS: ReadonlyArray<'http' | 'websocket'> = ['http', 'websocket'];
type Mode = (typeof TRANSPORTS)[number];
type ReplyScript = (
  bearer: string,
) => Extract<WireReply, 'codex-usage-limit' | 'ok'>;

function reject(...slots: ReadonlyArray<(typeof SLOTS)[number]>): ReplyScript {
  return (bearer) =>
    slots.some((slot) => CODEX_SLOTS[slot].token === bearer)
      ? 'codex-usage-limit'
      : 'ok';
}

function wireRow(
  credential: string,
  accountId: string | null | undefined,
  sessionId: string | null | undefined,
): string {
  return `${labelCredential(credential)}@${accountId}/${sessionId}`;
}

function expectedWire(
  ...slots: ReadonlyArray<(typeof SLOTS)[number]>
): string[] {
  return slots.map((slot) => `codex/${slot}@acct-slot-${slot}/${SESSION}`);
}

function socketFixture(
  mode: Mode,
  reply: ReplyScript,
): {
  transport: ReturnType<typeof createCodexResponsesWebSocketTransport>;
  sends: string[];
  handshakes: string[];
} {
  const sends: string[] = [];
  const handshakes: string[] = [];
  const transport = createCodexResponsesWebSocketTransport({
    openSocket: (url, rawHeaders) => {
      expect(url).toBe('wss://chatgpt.com/backend-api/codex/responses');
      const headers = new Headers(rawHeaders);
      const bearer =
        headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
      const row = wireRow(
        bearer,
        headers.get('chatgpt-account-id'),
        headers.get('session-id'),
      );
      const socket = new FakeSocket();
      if (mode === 'http') {
        queueMicrotask(() => socket.error());
        return socket;
      }
      handshakes.push(row);
      socket.onSend = (body) => {
        expect(parsedObject(body)).toMatchObject({
          type: 'response.create',
          model: MODEL,
        });
        expect(headers.get('thread-id')).toBe(SESSION);
        expect(headers.get('x-client-request-id')).toBe(SESSION);
        sends.push(row);
        if (reply(bearer) === 'codex-usage-limit') {
          socket.message(
            frame({ type: 'error', status: 429, error: CODEX_USAGE_LIMIT }),
          );
        } else {
          complete(socket, 'codex-served');
        }
      };
      queueMicrotask(() => socket.open());
      return socket;
    },
  });
  return { transport, sends, handshakes };
}

describe.each(TRANSPORTS)(
  'issue #4149 standalone Codex three-slot profile over %s',
  (mode) => {
    let close: (() => void) | undefined;
    afterEach(() => {
      close?.();
      close = undefined;
    });

    async function setup(reply: ReplyScript): Promise<{
      harness: RoutingHarness;
      prompt: (
        retries?: number,
        signal?: AbortSignal,
      ) => ReturnType<typeof runRequest>;
      trace: () => string[];
      handshakes: readonly string[];
    }> {
      const socket = socketFixture(mode, reply);
      close = () => socket.transport.close();
      const harness = await RoutingHarness.create({ streaming: true });
      await harness.addCodexMember(SLOTS, socket.transport);
      harness.manager.setActiveProvider('codex');
      harness.settings.setCurrentProfileName(PROFILE);
      harness.manager.setAppliedOAuthProfile({
        profileName: PROFILE,
        providerName: 'codex',
        selector: SLOTS,
      });
      const provider = harness.standaloneCodex();
      harness.network.respondWith((send) => reply(send.credential));

      return {
        harness,
        handshakes: socket.handshakes,
        prompt: (retries, signal) =>
          runRequest(
            provider,
            harness.requestOptions('codex', {
              retries,
              signal,
              resolved: { model: MODEL, baseURL: CODEX_BASE_URL },
              metadata: { profileId: PROFILE },
              promptCaching: '24h',
              sessionId: SESSION,
            }),
          ),
        trace: () => {
          if (mode === 'websocket') {
            expect(harness.network.sends).toHaveLength(0);
            return [...socket.sends];
          }
          expect(socket.sends).toHaveLength(0);
          return harness.network.sends.map((send) =>
            wireRow(send.credential, send.accountId, send.sessionId),
          );
        },
      };
    }

    it.each([
      { rejected: ['x'], serving: 'y' },
      { rejected: ['x', 'y'], serving: 'z' },
    ] satisfies ReadonlyArray<{
      rejected: ReadonlyArray<(typeof SLOTS)[number]>;
      serving: (typeof SLOTS)[number];
    }>)(
      'moves past $rejected to $serving and retains the serving slot',
      async ({ rejected, serving }) => {
        let upstream = reject(...rejected);
        const { harness, prompt, trace, handshakes } = await setup((bearer) =>
          upstream(bearer),
        );

        const first = await prompt();
        expect(trace()).toStrictEqual(expectedWire(...rejected, serving));
        expect(first).toStrictEqual({ text: 'codex-served' });
        expect(harness.manager.readRoutingRequests()[0]).toMatchObject({
          actualSends: rejected.length + 1,
          attempts: [
            ...rejected.map(() => ({
              sent: true,
              result: 'provider-rejected',
              failure: 'quota',
            })),
            { sent: true, result: 'served' },
          ],
        });

        upstream = () => 'ok';
        expect(await prompt()).toStrictEqual({ text: 'codex-served' });
        expect(await prompt()).toStrictEqual({ text: 'codex-served' });
        expect(trace()).toStrictEqual(
          expectedWire(...rejected, serving, serving, serving),
        );
        expect(handshakes).toStrictEqual(
          mode === 'websocket' ? expectedWire(...rejected, serving) : [],
        );
      },
    );

    it.each(['missing', 'expired'])(
      'skips a %s middle slot without a send and keeps the third slot after recovery',
      async (state) => {
        let upstream = reject('x');
        const { harness, prompt, trace } = await setup((bearer) =>
          upstream(bearer),
        );
        if (state === 'missing') await harness.removeStoredSlot('codex', 'y');
        else await harness.storeCodexSlot('y', 1);

        expect(await prompt(2)).toStrictEqual({ text: 'codex-served' });
        expect(trace()).toStrictEqual(expectedWire('x', 'z'));
        expect(harness.manager.readRoutingRequests()[0]).toMatchObject({
          actualSends: 2,
          attempts: [
            { bucketOrdinal: 1, sent: true, failure: 'quota' },
            { bucketOrdinal: 2, sent: false },
            { bucketOrdinal: 3, sent: true, result: 'served' },
          ],
        });

        await harness.storeCodexSlot('y');
        upstream = () => 'ok';
        expect(await prompt()).toStrictEqual({ text: 'codex-served' });
        expect(trace()).toStrictEqual(expectedWire('x', 'z', 'z'));
      },
    );

    it('visits each rejecting slot once without bouncing or learning a preference from failure', async () => {
      let upstream = reject(...SLOTS);
      const { prompt, trace } = await setup((bearer) => upstream(bearer));

      const result = await prompt();
      expect(trace()).toStrictEqual(expectedWire(...SLOTS));
      expect(result.text).toBe('');
      const reasons =
        result.error instanceof AllBucketsExhaustedError
          ? result.error.bucketFailureReasons
          : undefined;
      expect(reasons).toStrictEqual({
        x: 'quota-exhausted',
        y: 'quota-exhausted',
        z: 'quota-exhausted',
      });

      upstream = () => 'ok';
      expect(await prompt()).toStrictEqual({ text: 'codex-served' });
      expect(trace()).toStrictEqual(expectedWire(...SLOTS, 'x'));
    });

    it('does not spend a third send when only two are available', async () => {
      const { harness, prompt, trace } = await setup(reject('x', 'y'));

      const result = await prompt(2);
      expect(trace()).toStrictEqual(expectedWire('x', 'y'));
      expect(result.text).toBe('');
      expect(result.error).toBeDefined();
      expect(harness.manager.readRoutingRequests()[0]).toMatchObject({
        outcome: 'budget-stop',
        budgetLimit: 2,
        actualSends: 2,
        attempts: [
          { bucketOrdinal: 1, sent: true, failure: 'quota' },
          { bucketOrdinal: 2, sent: true, failure: 'quota' },
          { bucketOrdinal: 3, sent: false, result: 'unvisited' },
        ],
      });
    });

    it('does not send to a candidate after the caller cancels during a rejected request', async () => {
      const controller = new AbortController();
      const { prompt, trace } = await setup(() => {
        controller.abort();
        return 'codex-usage-limit';
      });

      const result = await prompt(6, controller.signal);
      expect(trace()).toStrictEqual(expectedWire('x'));
      expect(result).toMatchObject({ text: '', error: { name: 'AbortError' } });
    });
  },
);
