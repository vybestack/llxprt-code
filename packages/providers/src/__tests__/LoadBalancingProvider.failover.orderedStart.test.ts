import { installBorrowedConfigSettings } from './helpers/session-settings-owner-fixture.js';
const fixtureOwnersBorrowedSettings = installBorrowedConfigSettings();
/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Issue #4149: every logical request in a failover profile starts at the first
 * member and visits each member at most once, in order. The member that served
 * the previous request never becomes the next request's starting point.
 * This supersedes the sticky-index contract of issues #902 and #2492.
 */

import { describe, it, expect, beforeEach } from 'bun:test';
import { ProviderManager } from '../ProviderManager.js';
import { SettingsService } from '@vybestack/llxprt-code-settings';
import { createRuntimeConfigStub } from '@vybestack/llxprt-code-test-utils/core/runtime.js';
import type { Config } from '@vybestack/llxprt-code-core/config/config.js';
import {
  LoadBalancingProvider,
  type LoadBalancingProviderConfig,
} from '../LoadBalancingProvider.js';
import { LoadBalancerFailoverError } from '../errors.js';
import type { IProvider } from '../IProvider.js';
import type { IContent } from '@vybestack/llxprt-code-core/services/history/IContent.js';
import type { GenerateChatOptions } from '../IProvider.js';

function rateLimited(): Error {
  return Object.assign(new Error('Rate limited'), { status: 429 });
}

function text(content: string): IContent {
  return { speaker: 'ai', blocks: [{ type: 'text', text: content }] };
}

async function* generateServedByLastBackend(
  options: GenerateChatOptions,
  callLog: string[],
): AsyncGenerator<IContent> {
  const model = options.resolved?.model ?? '';
  callLog.push(model);
  if (model === 'model-a') throw new Error('backend-a error');
  if (model === 'model-b') throw new Error('backend-b error');
  yield text('success');
}

async function* generateEveryBackendHealthy(
  options: GenerateChatOptions,
  callLog: string[],
): AsyncGenerator<IContent> {
  const model = options.resolved?.model ?? '';
  callLog.push(model);
  yield text(`success from ${model}`);
}

async function* generateFullRotationFailure(
  options: GenerateChatOptions,
  callLog: string[],
): AsyncGenerator<IContent> {
  const model = options.resolved?.model ?? 'unknown';
  callLog.push(model);
  yield* [];
  throw new Error(`backend failed for ${model}`);
}

async function* generateMultiRequestResponse(
  options: GenerateChatOptions,
  phase: 1 | 2 | 3,
  callLog: string[],
): AsyncGenerator<IContent> {
  const model = options.resolved?.model ?? '';
  callLog.push(`phase${phase}:${model}`);
  if (phase === 1) {
    if (model === 'zai-model') throw new Error('zai error');
    if (model === 'makora-model') throw new Error('makora error');
    yield text('ollama success');
  } else if (phase === 2) {
    if (model === 'ollama-model') throw rateLimited();
    yield text('zai success');
  } else {
    yield text('zai success again');
  }
}

function threeBackends(
  profileName: string,
  names: readonly [string, string, string],
  models: readonly [string, string, string],
): LoadBalancingProviderConfig {
  return {
    profileName,
    strategy: 'failover',
    lbProfileEphemeralSettings: { failover_retry_count: 1 },
    subProfiles: names.map((name, index) => ({
      name,
      providerName: 'test-provider',
      modelId: models[index],
      baseURL: 'https://api.test.com',
      authToken: `test-token-${name}`,
    })),
  };
}

const requestOptions: GenerateChatOptions = {
  contents: [{ speaker: 'human', blocks: [{ type: 'text', text: 'test' }] }],
};

async function drain(provider: LoadBalancingProvider): Promise<IContent[]> {
  const chunks: IContent[] = [];
  for await (const chunk of provider.generateChatCompletion(requestOptions)) {
    chunks.push(chunk);
  }
  return chunks;
}

describe('LoadBalancingProvider - failover starts every request at the first member (Issue #4149)', () => {
  let settingsService: SettingsService;
  let config: Config;
  let providerManager: ProviderManager;

  beforeEach(() => {
    settingsService = new SettingsService();
    config = createRuntimeConfigStub(settingsService);
    providerManager = new ProviderManager(
      undefined,
      undefined,
      undefined,
      undefined,
      settingsService,
      config,
      undefined,
      undefined,
      fixtureOwnersBorrowedSettings(config, settingsService),
    );
  });

  /** Registers a provider whose behavior can be swapped between requests. */
  function register(
    initial: (options: GenerateChatOptions) => AsyncGenerator<IContent>,
  ): { switchTo: (next: typeof initial) => void } {
    let behavior = initial;
    const provider: IProvider = {
      name: 'test-provider',
      generateChatCompletion: (input: GenerateChatOptions | IContent[]) =>
        behavior(Array.isArray(input) ? { contents: input } : input),
      getModels: async () => [],
      getDefaultModel: () => 'test-model',
    };
    providerManager.registerProvider(provider);
    return {
      switchTo: (next) => {
        behavior = next;
      },
    };
  }

  const abc = ['backend-a', 'backend-b', 'backend-c'] as const;
  const models = ['model-a', 'model-b', 'model-c'] as const;

  it('starts the next request at backend a even though backend c served the previous one', async () => {
    const callLog: string[] = [];
    const mock = register((options) =>
      generateServedByLastBackend(options, callLog),
    );
    const provider = new LoadBalancingProvider(
      threeBackends('test-ordered-restart', abc, models),
      providerManager,
    );
    await drain(provider);
    expect(callLog).toStrictEqual(['model-a', 'model-b', 'model-c']);

    callLog.length = 0;
    mock.switchTo((options) => generateEveryBackendHealthy(options, callLog));
    const results = await drain(provider);

    expect(results[0]).toStrictEqual(text('success from model-a'));
    expect(callLog).toStrictEqual(['model-a']);
  });

  it('attempts every backend once in order and starts over at backend a after a total failure', async () => {
    const callLog: string[] = [];
    register((options) => generateFullRotationFailure(options, callLog));
    const provider = new LoadBalancingProvider(
      threeBackends('test-full-rotation', abc, models),
      providerManager,
    );

    for (let request = 0; request < 2; request++) {
      const start = callLog.length;
      await expect(drain(provider)).rejects.toThrow(LoadBalancerFailoverError);
      expect(callLog.slice(start)).toStrictEqual([
        'model-a',
        'model-b',
        'model-c',
      ]);
    }
  });

  it('does not peg later requests to a backend that served or was exhausted earlier', async () => {
    const callLog: string[] = [];
    let phase: 1 | 2 | 3 = 1;
    register((options) =>
      generateMultiRequestResponse(options, phase, callLog),
    );
    const provider = new LoadBalancingProvider(
      threeBackends(
        'test-not-pegged',
        ['zai', 'makora', 'ollama'],
        ['zai-model', 'makora-model', 'ollama-model'],
      ),
      providerManager,
    );

    await drain(provider);
    expect(callLog.splice(0)).toStrictEqual([
      'phase1:zai-model',
      'phase1:makora-model',
      'phase1:ollama-model',
    ]);

    phase = 2;
    await drain(provider);
    expect(callLog.splice(0)).toStrictEqual(['phase2:zai-model']);

    phase = 3;
    await drain(provider);
    expect(callLog.splice(0)).toStrictEqual(['phase3:zai-model']);
  });

  it('skips a member that is rate limited and serves from the next one without moving the starting point', async () => {
    const callLog: string[] = [];
    let aRejects = true;
    register(async function* (options) {
      const model = options.resolved?.model ?? '';
      callLog.push(model);
      if (model === 'model-a' && aRejects) throw rateLimited();
      yield text(`served by ${model}`);
    });
    const provider = new LoadBalancingProvider(
      threeBackends('test-skip-then-recover', abc, models),
      providerManager,
    );

    const first = await drain(provider);
    aRejects = false;
    const second = await drain(provider);

    expect(first[0]).toStrictEqual(text('served by model-b'));
    expect(second[0]).toStrictEqual(text('served by model-a'));
    expect(callLog).toStrictEqual(['model-a', 'model-b', 'model-a']);
  });
});
