/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';
import { createAgentRuntimeState } from '@vybestack/llxprt-code-core/runtime/AgentRuntimeState.js';
import {
  type LoadBalancerProfile,
  type StandardProfile,
} from '@vybestack/llxprt-code-settings';
import {
  allSlotsMember,
  ANTHROPIC_ORIGIN,
  OPUS_MODEL,
  RoutingHarness,
} from '../../../providers/src/__tests__/helpers/issue4149-routing-harness.js';
import { buildCompressionChatOptions } from '../compression/compressionSystemPrompt.js';
import { resolveCompressionProvider } from './CompressionProfileResolver.js';

const member: StandardProfile = {
  version: 1,
  provider: 'claudecode',
  model: OPUS_MODEL,
  modelParams: {},
  ephemeralSettings: {
    'base-url': ANTHROPIC_ORIGIN,
    'auth-key': 'stray-compression-key',
    streaming: 'disabled',
    retrywait: 0,
  },
  auth: { type: 'oauth', bucketSelector: 'all' },
};

const router: LoadBalancerProfile = {
  version: 1,
  type: 'loadbalancer',
  policy: 'failover',
  provider: '',
  model: '',
  profiles: ['summary'],
  modelParams: {},
  ephemeralSettings: {},
};

async function prepareCompression(
  harness: RoutingHarness,
  name: string,
  profile: StandardProfile = member,
): ReturnType<typeof resolveCompressionProvider> {
  const foreground = harness.requestOptions('claudecode');
  const state = createAgentRuntimeState({
    runtimeId: 'compression-test',
    provider: 'claudecode',
    model: OPUS_MODEL,
    sessionId: 'compression-test',
  });
  return resolveCompressionProvider(
    {
      profileDefinitions: {
        loadProfile: async (requested) =>
          requested === 'summary-router' ? router : profile,
      },
      providerRuntime: { runtimeId: state.runtimeId },
      runtimeState: state,
      prepareProviderInvocation: () => {
        if (foreground.invocation === undefined)
          throw new Error('Missing fixture invocation');
        return foreground.invocation;
      },
      resolveExplicitCompressionProvider: () => harness.standaloneOpus(),
      readProviderKeys: () => {
        throw new Error('No key is available in this test');
      },
      roundRobinIndexes: new Map(),
    },
    name,
    () => harness.standaloneOpus(),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
  );
}

describe('compression profile OAuth scope', () => {
  it.each(['summary', 'summary-router'])(
    'sends only the selected profile’s OAuth slots for %s',
    async (name) => {
      const harness = await RoutingHarness.create({ storedSlots: ['a', 'b'] });
      harness.registerMemberProfile({ name: 'foreground', buckets: ['b'] });
      harness.registerMemberProfile(allSlotsMember('summary'));
      harness.network.respondWith(({ credential }) =>
        credential.endsWith('slot-a') ? 'payment' : 'ok',
      );
      const compression = await prepareCompression(harness, name);
      const foreground = harness.requestOptions('claudecode');
      const runtimeState = createAgentRuntimeState({
        runtimeId: 'compression-test',
        provider: 'claudecode',
        model: OPUS_MODEL,
        sessionId: 'compression-test',
      });
      const options = await buildCompressionChatOptions({
        contents: foreground.contents,
        providerRuntime: compression.runtime,
        resolvedConfig: compression.config,
        fallbackConfig: undefined,
        resolvedOptions: compression.resolved,
        invocation: compression.invocation,
        fallbackModel: OPUS_MODEL,
        runtimeState,
        provider: compression.provider,
        modelParameters: {
          providerName: 'claudecode',
          modelParams: {},
          route: {
            provider: harness.standaloneOpus(),
            model: OPUS_MODEL,
            profileName: 'foreground',
            hasInlineKey: false,
            assertCurrent: () => {},
          },
        },
        source: 'compression-test',
      });

      let text = '';
      for await (const chunk of compression.provider.generateChatCompletion(
        options,
      )) {
        text += chunk.blocks
          .filter((block) => block.type === 'text')
          .map((block) => block.text)
          .join('');
      }
      expect(text).toBe('opus-served');
      expect(harness.network.trace()).toStrictEqual(['opus/a', 'opus/b']);
      expect(harness.issuer.initiateAuthCalls).toBe(0);
    },
  );

  it('rejects an invalid compression member before asking the transport to send', async () => {
    const harness = await RoutingHarness.create();
    const invalid = Object.defineProperty({ ...member }, 'auth', {
      value: { type: 'oauth', bucketSelector: 'all', buckets: ['a'] },
      enumerable: true,
    });

    await expect(
      prepareCompression(harness, 'summary-router', invalid),
    ).rejects.toThrow(
      'OAuth auth cannot specify both buckets and bucketSelector',
    );
    expect(harness.network.trace()).toStrictEqual([]);
  });
});
