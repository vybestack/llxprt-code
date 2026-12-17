/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Issue #4162: a Claude subscription bucket past its usage window must be
 * left at once, without waiting out its Retry-After, and a live bucket that
 * failed only transiently must get another chance before the request is
 * reported as exhausted. Only the network is faked; the providers, retry
 * owner and OAuth owner are the real ones the session uses.
 */

import { describe, it, expect } from 'bun:test';
import { AllBucketsExhaustedError } from '../errors.js';
import {
  RoutingHarness,
  SLOT_TOKENS,
  runRequest,
  visitOrder,
  type WireReply,
  type WireSend,
} from './helpers/issue4149-routing-harness.js';

/** Long enough for a real send, far shorter than a 300 s Retry-After. */
const NO_RETRY_AFTER_WAIT_MS = 15_000;

function standaloneOptions(
  harness: RoutingHarness,
  overrides: { retries?: number } = {},
): ReturnType<RoutingHarness['requestOptions']> {
  return harness.requestOptions('claudecode', {
    ...overrides,
    metadata: { profileId: harness.opusMember.name },
  });
}

/** Answers slot A from `aReplies` in order (repeating the last), slot B with `b`. */
function scriptSlots(
  aReplies: readonly WireReply[],
  b: WireReply,
): (send: WireSend) => WireReply {
  let aSends = 0;
  return (send) => {
    if (send.credential !== SLOT_TOKENS.a) return b;
    const reply = aReplies[Math.min(aSends, aReplies.length - 1)];
    aSends += 1;
    return reply;
  };
}

describe('issue #4162 Claude subscription limit on one bucket', () => {
  it(
    'moves from the exhausted bucket to the live one on the first rejection without waiting',
    async () => {
      const harness = await RoutingHarness.create();
      harness.network.respondWith((send) =>
        send.credential === SLOT_TOKENS.a ? 'subscription-limit' : 'ok',
      );
      const startedAt = Date.now();

      const result = await runRequest(
        harness.standaloneOpus(),
        standaloneOptions(harness),
      );

      // The rejection asks for a 300 s Retry-After; none of it is waited.
      expect(Date.now() - startedAt).toBeLessThan(5_000);
      expect(result).toStrictEqual({ text: 'opus-served' });
      expect(harness.network.trace()).toStrictEqual(['opus/a', 'opus/b']);
      expect(harness.manager.readRoutingRequests()[0]).toMatchObject({
        outcome: 'served',
        actualSends: 2,
        attempts: [
          {
            bucketOrdinal: 1,
            result: 'provider-rejected',
            failure: 'quota',
            sent: true,
          },
          { bucketOrdinal: 2, result: 'served', sent: true },
        ],
      });
    },
    NO_RETRY_AFTER_WAIT_MS,
  );

  it(
    'fails a single-bucket profile after one send instead of retrying the exhausted bucket',
    async () => {
      const harness = await RoutingHarness.create({
        opus: { name: 'opus', buckets: ['a'] },
      });
      harness.network.respondWith(() => 'subscription-limit');

      const result = await runRequest(
        harness.standaloneOpus(),
        standaloneOptions(harness),
      );

      expect(result.error).toMatchObject({ status: 429 });
      expect(String(result.error)).toMatch(/exceed your account/);
      expect(harness.network.trace()).toStrictEqual(['opus/a']);
    },
    NO_RETRY_AFTER_WAIT_MS,
  );

  it(
    'reports both buckets as quota-exhausted when both are past their window',
    async () => {
      const harness = await RoutingHarness.create();
      harness.network.respondWith(() => 'subscription-limit');

      const result = await runRequest(
        harness.standaloneOpus(),
        standaloneOptions(harness),
      );

      expect(result.error).toBeInstanceOf(AllBucketsExhaustedError);
      expect(
        result.error instanceof AllBucketsExhaustedError
          ? result.error.bucketFailureReasons
          : undefined,
      ).toStrictEqual({ a: 'quota-exhausted', b: 'quota-exhausted' });
      expect(harness.network.trace()).toStrictEqual(['opus/a', 'opus/b']);
    },
    NO_RETRY_AFTER_WAIT_MS,
  );
});

describe('issue #4162 transient failure on the live bucket', () => {
  it(
    'returns to the live bucket after the other one is out of quota',
    async () => {
      const harness = await RoutingHarness.create();
      harness.network.respondWith(
        scriptSlots(
          ['connection-error', 'connection-error', 'ok'],
          'subscription-limit',
        ),
      );

      const result = await runRequest(
        harness.standaloneOpus(),
        standaloneOptions(harness),
      );

      expect(result).toStrictEqual({ text: 'opus-served' });
      expect(harness.network.trace()).toStrictEqual([
        'opus/a',
        'opus/a',
        'opus/b',
        'opus/a',
      ]);
    },
    NO_RETRY_AFTER_WAIT_MS,
  );

  it(
    'starts the next request on the live bucket after it recovered',
    async () => {
      const harness = await RoutingHarness.create();
      harness.network.respondWith(
        scriptSlots(
          ['connection-error', 'connection-error', 'ok'],
          'subscription-limit',
        ),
      );
      await runRequest(harness.standaloneOpus(), standaloneOptions(harness));
      const mark = harness.network.sends.length;

      await runRequest(harness.standaloneOpus(), standaloneOptions(harness));

      expect(harness.network.trace().slice(mark)).toStrictEqual(['opus/a']);
    },
    NO_RETRY_AFTER_WAIT_MS,
  );

  it(
    'revisits the transiently failed bucket once, then reports each bucket by its own reason',
    async () => {
      const harness = await RoutingHarness.create();
      harness.network.respondWith(
        scriptSlots(['connection-error'], 'subscription-limit'),
      );

      const result = await runRequest(
        harness.standaloneOpus(),
        standaloneOptions(harness),
      );

      expect(result.error).toBeInstanceOf(AllBucketsExhaustedError);
      expect(
        result.error instanceof AllBucketsExhaustedError
          ? result.error.bucketFailureReasons
          : undefined,
      ).toStrictEqual({ a: 'provider-failed', b: 'quota-exhausted' });
      expect(visitOrder(harness.network.trace())).toStrictEqual([
        'opus/a',
        'opus/b',
        'opus/a',
      ]);
      expect(harness.network.sends.length).toBeLessThanOrEqual(6);
    },
    NO_RETRY_AFTER_WAIT_MS,
  );

  it(
    'does not revisit a bucket whose only failure was a quota rejection',
    async () => {
      const harness = await RoutingHarness.create();
      harness.network.respondWith((send) =>
        send.credential === SLOT_TOKENS.a ? 'subscription-limit' : 'payment',
      );

      const result = await runRequest(
        harness.standaloneOpus(),
        standaloneOptions(harness),
      );

      expect(result.error).toBeInstanceOf(AllBucketsExhaustedError);
      expect(harness.network.trace()).toStrictEqual(['opus/a', 'opus/b']);
    },
    NO_RETRY_AFTER_WAIT_MS,
  );
});
