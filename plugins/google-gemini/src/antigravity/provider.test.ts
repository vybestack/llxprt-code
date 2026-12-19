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

const name = 'google-antigravity';
const model = 'gemini-4-neon';
const token = {
  access_token: 'ag-fixture',
  expiry: Math.floor(Date.now() / 1000) + 3600,
  token_type: 'Bearer' as const,
};

function setup() {
  const store = new InMemoryTokenStore();
  const manager = new OAuthManager(store);
  const ag = llxprtRuntimePlugin.providers.find((p) => p.providerId === name);
  const entry = ag?.builtinAliases.find((a) => a.alias === name);
  if (!ag || !entry) throw new Error('Antigravity provider missing');
  const provider = ag.createProvider(
    {
      ...entry,
      source: 'plugin',
      filePath: 'plugin-builtin:google-antigravity',
    },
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
    ephemeralsSnapshot: {},
    fetch: async (url, init) => {
      requests.push(new Request(url, init));
      const urlString =
        typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      if (urlString.includes('loadCodeAssist'))
        return Response.json({ cloudaicompanionProject: 'test-project' });
      return new Response(
        'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"Hi"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":2,"totalTokenCount":7}}}\n\n',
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

it('contributes Neon models and registers a disabled, session-local OAuth provider', async () => {
  const { manager, provider } = setup();
  expect(manager.getSupportedProviders()).toEqual([name]);
  expect(manager.isOAuthEnabled(name)).toBe(false);
  expect(provider.name).toBe(name);
  expect(provider.getDefaultModel?.()).toBe(model);
  const models = await provider.getModels();
  expect(models).toContainEqual(
    expect.objectContaining({ id: model, provider: name }),
  );
  expect(models).toContainEqual(
    expect.objectContaining({ id: 'gemini-4-neon-xhigh', provider: name }),
  );
  expect(await manager.isAuthenticated(name)).toBe(false);
});

it('refuses keys and Vertex when subscription OAuth is disabled', async () => {
  const { send, requests } = setup();
  await expect(send()).rejects.toThrow('/auth google-antigravity enable');
  expect(requests).toHaveLength(0);
});

it('signs in and uses stored Antigravity tokens', async () => {
  const { manager, store, send, requests } = setup();
  await manager.toggleOAuthEnabled(name);
  await store.saveToken(name, token, 'default');
  expect(await manager.getProvider(name)?.getToken()).toMatchObject(token);
  const result = await send();
  expect(result.value).toBeDefined();
  expect(requests).toHaveLength(2);
  expect(requests[0].url).toContain('loadCodeAssist');
  expect(requests[1].url).toContain('streamGenerateContent');
  expect(requests[1].headers.get('authorization')).toBe('Bearer ag-fixture');
});

it('uses only stored OAuth for Neon and never bills on model errors', async () => {
  const { manager, store, send, requests } = setup();
  await manager.toggleOAuthEnabled(name);
  await store.saveToken(name, token);
  await store.saveToken(name, token, 'default');
  expect(await manager.getProvider(name)?.getToken()).toMatchObject(token);
  const result = await send();
  expect(result.value).toBeDefined();
  await expect(send('other')).rejects.toThrow('unsupported');
  expect(requests).toHaveLength(2);
  expect(requests[1].headers.get('authorization')).toBe('Bearer ag-fixture');
  expect(requests[1].url).toContain('streamGenerateContent');
});

it('explains how to log in headlessly when no browser is available', async () => {
  const store = new InMemoryTokenStore();
  const manager = new OAuthManager(store);
  const ag = llxprtRuntimePlugin.providers.find((p) => p.providerId === name);
  const entry = ag?.builtinAliases.find((a) => a.alias === name);
  if (!ag || !entry) throw new Error('Antigravity provider missing');
  ag.createProvider(
    {
      ...entry,
      source: 'plugin',
      filePath: 'plugin-builtin:google-antigravity',
    },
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
  await expect(manager.authenticate(name, 'default')).rejects.toThrow(
    /ssh -R 51121:localhost:51121/,
  );
});

describe('AntigravityProvider media reference resolution', () => {
  const mediaDirectory = useMediaTempDirectory('llxprt-ag-media-');
  const imageBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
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
    const ag = llxprtRuntimePlugin.providers.find((p) => p.providerId === name);
    const entry = ag?.builtinAliases.find((a) => a.alias === name);
    if (!ag || !entry) throw new Error('Antigravity provider missing');
    const unbound = ag.createProvider(
      {
        ...entry,
        source: 'plugin',
        filePath: 'plugin-builtin:google-antigravity',
      },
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
      runtimeId: 'media-test',
      providerName: name,
      ephemeralsSnapshot: {},
      fetch: async (url, init) => {
        const request = new Request(url, init);
        requests.push(request);
        if (request.url.includes('loadCodeAssist'))
          return Response.json({ cloudaicompanionProject: 'test-project' });
        if (streamFails)
          return new Response(
            'data: {"error":{"message":"capacity lost"}}\n\n',
            {
              headers: { 'content-type': 'text/event-stream' },
            },
          );
        const sse = (message: Record<string, unknown>): Response =>
          new Response(`data: ${JSON.stringify(message)}\n\n`, {
            headers: { 'content-type': 'text/event-stream' },
          });
        return sse({
          response: {
            candidates: [
              {
                content: { role: 'model', parts: [{ text: 'Hi' }] },
                finishReason: 'STOP',
              },
            ],
          },
        });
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

  /** Admit real image bytes and return the history reference plus base64. */
  async function admittedReference(
    mediaStore: LocalMediaStore,
  ): Promise<MediaReferenceBlock> {
    return mediaStore.admit({
      bytes: imageBytes,
      mimeType: 'image/png',
      semanticMetadata: { source: 'tool' },
    });
  }

  function inlineDataOf(
    body: Record<string, unknown>,
  ): Array<Record<string, unknown>> {
    const envelope = body['request'];
    if (!isRecord(envelope)) throw new Error('Missing request envelope');
    const contents = envelope['contents'];
    if (!Array.isArray(contents)) throw new Error('Missing contents');
    const found: Array<Record<string, unknown>> = [];
    for (const turn of contents) {
      if (!isRecord(turn)) continue;
      const parts = turn['parts'];
      if (!Array.isArray(parts)) continue;
      for (const part of parts) {
        if (!isRecord(part)) continue;
        const inlineData = part['inlineData'];
        if (isRecord(inlineData)) found.push(inlineData);
      }
    }
    return found;
  }

  it('resolves stored references into inlineData bytes on the wire and releases the reservation after the stream', async () => {
    const fixture = mediaFixture(true);
    await signIn(fixture);
    const reference = await admittedReference(fixture.mediaStore);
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

    const streamRequest = fixture.requests.find((request) =>
      request.url.includes('streamGenerateContent'),
    );
    expect(streamRequest).toBeDefined();
    const body: unknown = await streamRequest?.json();
    if (!isRecord(body)) throw new Error('Invalid stream body');
    expect(inlineDataOf(body)).toStrictEqual([
      { mimeType: 'image/png', data: expectedBase64 },
    ]);
    expect(chunks).toContainEqual({
      speaker: 'ai',
      blocks: [{ type: 'text', text: 'Hi' }],
    });
    expect(fixture.resolver.accounting().activeRequestCount).toBe(0);
    expect(await fixture.mediaStore.hasReservations(reference.contentId)).toBe(
      false,
    );
  });

  it('resolves a media reference carried on a tool turn next to its tool response', async () => {
    const fixture = mediaFixture(true);
    await signIn(fixture);
    const reference = await admittedReference(fixture.mediaStore);

    for await (const _chunk of fixture.send([
      {
        speaker: 'tool',
        metadata: { turnId: 'turn-tool-image' },
        blocks: [
          {
            type: 'tool_response',
            callId: 'call_media',
            toolName: 'read_file',
            result: 'captured',
          },
          reference,
        ],
      },
    ])) {
      /* drain */
    }

    const streamRequest = fixture.requests.find((request) =>
      request.url.includes('streamGenerateContent'),
    );
    const body: unknown = await streamRequest?.json();
    if (!isRecord(body)) throw new Error('Invalid stream body');
    expect(inlineDataOf(body)).toStrictEqual([
      { mimeType: 'image/png', data: expectedBase64 },
    ]);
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
    // Fail-fast happened before any transport call (including the
    // loadCodeAssist project bootstrap).
    expect(fixture.requests).toHaveLength(0);
  });
});
