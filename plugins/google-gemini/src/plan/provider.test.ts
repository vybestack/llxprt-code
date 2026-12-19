/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'bun:test';
import { bindProviderMedia } from '@vybestack/llxprt-code-core/runtime/bindProviderMedia.js';
import type {
  IContent,
  MediaReferenceBlock,
} from '@vybestack/llxprt-code-core/services/history/IContent.js';
import { LocalMediaStore } from '@vybestack/llxprt-code-core';
import { RequestMediaResolver } from '@vybestack/llxprt-code-core/storage/request-media-resolver.js';
import { createRuntimeInvocationContext } from '@vybestack/llxprt-code-core/runtime/RuntimeInvocationContext.js';
import { OAuthManager } from '@vybestack/llxprt-code-providers/auth.js';
import { InMemoryTokenStore } from '@vybestack/llxprt-code-providers/auth/proxy/__tests__/credential-proxy-server-helpers.js';
import { llxprtRuntimePlugin } from '../index.js';
import { useMediaTempDirectory } from '../test/helpers/mediaTempDirectory.js';

const name = 'google-ai-plan';
const model = 'gemini-4-neon';
const token = {
  access_token: 'plan-fixture',
  expiry: Math.floor(Date.now() / 1000) + 3600,
  token_type: 'Bearer' as const,
};
function setup() {
  const store = new InMemoryTokenStore();
  const manager = new OAuthManager(store);
  const plan = llxprtRuntimePlugin.providers.find((p) => p.providerId === name);
  const entry = plan?.builtinAliases.find((a) => a.alias === name);
  if (!plan || !entry) throw new Error('Plan provider missing');
  const provider = plan.createProvider(
    { ...entry, source: 'plugin', filePath: 'plugin-builtin:google-ai-plan' },
    {
      oauthManager: manager,
      openaiApiKey: undefined,
      openaiBaseUrl: undefined,
      openaiProviderConfig: {},
      config: undefined,
      authOnlyEnabled: false,
    },
  );
  const requests: Request[] = [];
  const invocation = createRuntimeInvocationContext({
    runtimeId: 'test',
    providerName: name,
    ephemeralsSnapshot: {
      'auth-key': 'unrelated',
      GOOGLE_GENAI_USE_VERTEXAI: true,
    },
    fetch: async (url, init) => {
      requests.push(new Request(url, init));
      return new Response(
        'data: {"event_type":"interaction.completed","interaction":{"status":"completed","usage":{"total_tokens":9}}}\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      );
    },
  });
  const send = (selected = model) =>
    provider
      .generateChatCompletion({
        contents: [
          { speaker: 'human', blocks: [{ type: 'text', text: 'Hello' }] },
        ],
        invocation,
        systemInstruction: 'Agent prompt',
        resolved: { model: selected, authToken: 'not-oauth' },
      })
      .next();
  return { provider, manager, store, send, requests };
}
it('contributes Neon and registers a disabled, session-local OAuth provider', async () => {
  const { manager, provider } = setup();
  expect(manager.getSupportedProviders()).toEqual([name]);
  expect(manager.isOAuthEnabled(name)).toBe(false);
  expect(provider.name).toBe(name);
  expect(provider.getDefaultModel?.()).toBe(model);
  expect(await provider.getModels()).toContainEqual(
    expect.objectContaining({ id: model, provider: name }),
  );
  expect(await manager.isAuthenticated(name)).toBe(false);
});
it('refuses keys and Vertex when subscription OAuth is disabled', async () => {
  const { send, requests } = setup();
  await expect(send()).rejects.toThrow('/auth google-ai-plan enable');
  expect(requests).toHaveLength(0);
});
it('signs in and uses stored plan tokens without any registration variables', async () => {
  const { manager, store, send, requests } = setup();
  await manager.toggleOAuthEnabled(name);
  await store.saveToken(name, token, 'default');
  expect(await manager.getProvider(name)?.getToken()).toMatchObject(token);
  expect(await send()).toMatchObject({
    value: { metadata: { usage: { totalTokens: 9 } } },
  });
  expect(requests).toHaveLength(1);
  expect(requests[0].headers.get('authorization')).toBe('Bearer plan-fixture');
});
it('uses only stored OAuth for Neon and never bills on model errors', async () => {
  const { manager, store, send, requests } = setup();
  await manager.toggleOAuthEnabled(name);
  await store.saveToken(name, token);
  await store.saveToken(name, token, 'default');
  expect(await manager.getProvider(name)?.getToken()).toMatchObject(token);
  expect(await send()).toMatchObject({
    value: { metadata: { usage: { totalTokens: 9 } } },
  });
  await expect(send('other')).rejects.toThrow('unsupported');
  expect(requests).toHaveLength(1);
  expect(requests[0].headers.get('authorization')).toBe('Bearer plan-fixture');
  expect(requests[0].url).toEndWith('interactions:createPerUserQuota');
});

it('explains how to log in headlessly when no browser is available', async () => {
  const store = new InMemoryTokenStore();
  const manager = new OAuthManager(store);
  const plan = llxprtRuntimePlugin.providers.find((p) => p.providerId === name);
  const entry = plan?.builtinAliases.find((a) => a.alias === name);
  if (!plan || !entry) throw new Error('Plan provider missing');
  plan.createProvider(
    { ...entry, source: 'plugin', filePath: 'plugin-builtin:google-ai-plan' },
    {
      oauthManager: manager,
      openaiApiKey: undefined,
      openaiBaseUrl: undefined,
      openaiProviderConfig: {},
      config: undefined,
      authOnlyEnabled: false,
      readSessionAuthPolicy: () => ({
        profileName: null,
        bucketPrompt: undefined,
        bucketDelay: undefined,
        interactiveTimeoutMs: undefined,
        noBrowser: true,
        authOnly: false,
      }),
    },
  );
  // The browser-launch fail-closed test guard already suppresses browser
  // launches under `bun test`, so the headless branch is exercised directly.
  await expect(manager.authenticate(name, 'default')).rejects.toThrow(
    /requires a browser on this machine/,
  );
});

describe('GooglePlanProvider media reference resolution', () => {
  const mediaDirectory = useMediaTempDirectory('llxprt-plan-media-');
  const imageBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 4, 5, 6]);
  const expectedBase64 = Buffer.from(imageBytes).toString('base64');

  function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  /**
   * Real provider built through the plugin factory. Only the HTTP boundary
   * is stubbed, and the stub records each request. `bindMedia` controls
   * whether a real RequestMediaResolver is bound (unbound providers exercise
   * the explicit missing-resolver guard).
   */
  function mediaFixture(bindMedia: boolean) {
    const tokenStore = new InMemoryTokenStore();
    const manager = new OAuthManager(tokenStore);
    const mediaStore = new LocalMediaStore({
      rootDirectory: mediaDirectory(),
      quotaBytes: 1024 * 1024,
    });
    const resolver = new RequestMediaResolver(mediaStore);
    const plan = llxprtRuntimePlugin.providers.find(
      (p) => p.providerId === name,
    );
    const entry = plan?.builtinAliases.find((a) => a.alias === name);
    if (!plan || !entry) throw new Error('Plan provider missing');
    const unbound = plan.createProvider(
      { ...entry, source: 'plugin', filePath: 'plugin-builtin:google-ai-plan' },
      {
        oauthManager: manager,
        openaiApiKey: undefined,
        openaiBaseUrl: undefined,
        openaiProviderConfig: {},
        config: undefined,
        authOnlyEnabled: false,
      },
    );
    const provider = bindMedia
      ? bindProviderMedia(unbound, resolver, undefined)
      : unbound;
    const requests: Request[] = [];
    let streamFails = false;
    const invocation = createRuntimeInvocationContext({
      runtimeId: 'plan-media-test',
      providerName: name,
      ephemeralsSnapshot: {},
      fetch: async (url, init) => {
        const request = new Request(url, init);
        requests.push(request);
        if (streamFails)
          return new Response(
            'data: {"event_type":"error","error":{"message":"capacity lost"}}\n\n',
            { headers: { 'content-type': 'text/event-stream' } },
          );
        return new Response(
          'data: {"event_type":"interaction.completed","interaction":{"status":"completed","usage":{"total_tokens":9}}}\n\n',
          { headers: { 'content-type': 'text/event-stream' } },
        );
      },
    });
    const send = (contents: IContent[]): AsyncIterableIterator<IContent> =>
      provider.generateChatCompletion({
        contents,
        invocation,
        systemInstruction: 'Agent prompt',
        resolved: { model, authToken: 'not-oauth' },
      });
    return {
      provider,
      manager,
      tokenStore,
      mediaStore,
      resolver,
      requests,
      send,
      failStream: () => {
        streamFails = true;
      },
    };
  }

  async function signIn(fixture: {
    readonly manager: OAuthManager;
    readonly tokenStore: InMemoryTokenStore;
  }): Promise<void> {
    await fixture.manager.toggleOAuthEnabled(name);
    await fixture.tokenStore.saveToken(name, token, 'default');
  }

  /** Admit real image bytes and return the history reference. */
  async function admittedReference(
    mediaStore: LocalMediaStore,
  ): Promise<MediaReferenceBlock> {
    return mediaStore.admit({
      bytes: imageBytes,
      mimeType: 'image/png',
      semanticMetadata: { source: 'tool' },
    });
  }

  function imagePartsOf(
    body: Record<string, unknown>,
  ): Array<Record<string, unknown>> {
    const input = body['input'];
    if (!Array.isArray(input)) throw new Error('Missing input');
    const found: Array<Record<string, unknown>> = [];
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) {
        for (const entry of value) walk(entry);
        return;
      }
      if (!isRecord(value)) return;
      if (value['type'] === 'image') found.push(value);
      for (const nested of Object.values(value)) {
        if (nested !== null && typeof nested === 'object') walk(nested);
      }
    };
    walk(input);
    return found;
  }

  it('resolves stored references into image payload on the wire and releases the reservation after the stream', async () => {
    const fixture = mediaFixture(true);
    await signIn(fixture);
    const reference = await admittedReference(fixture.mediaStore);
    // Pre-request baseline: admitting bytes must NOT leave an active
    // reservation, so the post-stream release check below can only pass if
    // the resolution lifecycle itself released what it reserved.
    expect(await fixture.mediaStore.hasReservations(reference.contentId)).toBe(
      false,
    );

    const chunks = [];
    for await (const chunk of fixture.send([
      {
        speaker: 'human',
        metadata: { turnId: 'turn-image' },
        blocks: [{ type: 'text', text: 'What is in this image?' }, reference],
      },
    ])) {
      chunks.push(chunk);
    }

    expect(fixture.requests).toHaveLength(1);
    const body: unknown = await fixture.requests[0]?.json();
    if (!isRecord(body)) throw new Error('Invalid interactions body');
    expect(imagePartsOf(body)).toStrictEqual([
      { type: 'image', data: expectedBase64, mime_type: 'image/png' },
    ]);
    expect(chunks).toMatchObject([{ metadata: { usage: { totalTokens: 9 } } }]);
    expect(fixture.resolver.accounting().activeRequestCount).toBe(0);
    expect(await fixture.mediaStore.hasReservations(reference.contentId)).toBe(
      false,
    );
  });

  it('preserves the stream failure and releases the reservation when the stream fails', async () => {
    const fixture = mediaFixture(true);
    await signIn(fixture);
    fixture.failStream();
    const reference = await admittedReference(fixture.mediaStore);

    let error: unknown;
    try {
      for await (const _chunk of fixture.send([
        {
          speaker: 'human',
          metadata: { turnId: 'turn-fail' },
          blocks: [reference],
        },
      ])) {
        /* drain */
      }
    } catch (reason) {
      error = reason;
    }

    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain('capacity lost');
    expect(fixture.resolver.accounting().activeRequestCount).toBe(0);
    expect(await fixture.mediaStore.hasReservations(reference.contentId)).toBe(
      false,
    );
  });

  it('fails fast with the explicit missing-resolver error before any HTTP request', async () => {
    // A provider whose runtime context has NO resolver bound must refuse a
    // reference turn before reaching the transport.
    const fixture = mediaFixture(false);
    await signIn(fixture);
    const reference = await admittedReference(fixture.mediaStore);

    let error: unknown;
    try {
      for await (const _chunk of fixture.send([
        {
          speaker: 'human',
          metadata: { turnId: 'turn-unbound' },
          blocks: [reference],
        },
      ])) {
        /* drain */
      }
    } catch (reason) {
      error = reason;
    }

    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain('no media resolver');
    expect(String(error)).toContain('turn-unbound');
    // Fail-fast happened before any transport call.
    expect(fixture.requests).toHaveLength(0);
  });
});
