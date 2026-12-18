/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import { expect, it } from 'bun:test';
import { createRuntimeInvocationContext } from '@vybestack/llxprt-code-core/runtime/RuntimeInvocationContext.js';
import { OAuthManager } from '@vybestack/llxprt-code-providers/auth.js';
import { InMemoryTokenStore } from '@vybestack/llxprt-code-providers/auth/proxy/__tests__/credential-proxy-server-helpers.js';
import { llxprtRuntimePlugin } from '../index.js';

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
