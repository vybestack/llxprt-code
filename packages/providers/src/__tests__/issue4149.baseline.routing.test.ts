/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Issue #4149 P01: baseline and harness validity.
 *
 * These are healthy controls. They pass today and prove the harness can see
 * which credential reaches the transport, counts only wire sends, cannot reach
 * a real network, and does not let a parent credential leak into a member.
 * The red routing tests in the sibling files depend on these staying green.
 */

import { describe, it, expect } from 'bun:test';
import {
  FakeNetwork,
  FOUR_PERCENT_LEFT_HEADERS,
  GPT_API_KEY,
  RoutingHarness,
  runRequest,
} from './helpers/issue4149-routing-harness.js';

describe('issue #4149 baseline: harness validity', () => {
  it('standalone Opus reaches the wire with the first slot credential', async () => {
    const harness = await RoutingHarness.create();

    const result = await runRequest(
      harness.standaloneOpus(),
      harness.requestOptions('claudecode', {
        metadata: { profileId: harness.opusMember.name },
      }),
    );

    expect(result.error).toBeUndefined();
    expect(result.text).toBe('opus-served');
    expect(harness.network.trace()).toStrictEqual(['opus/a']);
  });

  it('sends the next standalone request to slot A after a response with 4% remaining headers', async () => {
    const harness = await RoutingHarness.create();
    harness.network.setAcceptedOpusHeaders(FOUR_PERCENT_LEFT_HEADERS);

    const options = () =>
      harness.requestOptions('claudecode', {
        metadata: { profileId: harness.opusMember.name },
      });
    const opus = harness.standaloneOpus();
    expect(await runRequest(opus, options())).toStrictEqual({
      text: 'opus-served',
    });
    expect(harness.network.trace()).toStrictEqual(['opus/a']);

    expect(await runRequest(opus, options())).toStrictEqual({
      text: 'opus-served',
    });
    expect(harness.network.trace()).toStrictEqual(['opus/a', 'opus/a']);
  });

  it('ordered failover sends the first request to Opus with its own slot credential, never GPT', async () => {
    const harness = await RoutingHarness.create();
    const lb = harness.registerLoadBalancer('failover');

    const result = await runRequest(
      lb,
      harness.requestOptions('load-balancer'),
    );

    expect(result.error).toBeUndefined();
    expect(result.text).toBe('opus-served');
    expect(harness.network.trace()).toStrictEqual(['opus/a']);
  });

  it('a GPT member sends its own API key and never an Opus slot credential', async () => {
    const harness = await RoutingHarness.create();
    harness.network.respondWith((send) =>
      send.target === 'opus' ? 'quota' : 'ok',
    );
    const lb = harness.registerLoadBalancer('failover');

    const result = await runRequest(
      lb,
      harness.requestOptions('load-balancer'),
    );

    expect(result.text).toBe('gpt-served');
    const gptSends = harness.network.sends.filter(
      (send) => send.target === 'gpt',
    );
    expect(gptSends.map((send) => send.credential)).toStrictEqual([
      GPT_API_KEY,
    ]);
  });

  it.each([
    'https://example.invalid/v1/anything',
    'https://api.anthropic.com.example.invalid/v1/messages',
    'https://api.anthropic.com@fixture.invalid/v1/messages',
    'https://api.anthropic.com:444/v1/messages',
  ])('refuses the non-fixture origin in %s', async (url) => {
    const network = new FakeNetwork();

    await expect(network.fetch(url, {})).rejects.toThrow('non-fixture URL');
    expect(network.sends).toHaveLength(0);
  });

  it('does not launch an interactive login when every stored slot is present', async () => {
    const harness = await RoutingHarness.create();
    const lb = harness.registerLoadBalancer('failover');

    await runRequest(lb, harness.requestOptions('load-balancer'));

    expect(harness.issuer.initiateAuthCalls).toBe(0);
  });
});
