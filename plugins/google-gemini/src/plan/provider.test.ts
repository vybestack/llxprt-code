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
