/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  ProfileManager,
  SettingsService,
  type AuthConfig,
  type StandardProfile,
} from '@vybestack/llxprt-code-settings';
import type { IContent } from '@vybestack/llxprt-code-core/services/history/IContent.js';
import { LoadBalancingProvider } from '@vybestack/llxprt-code-providers';
import { ProviderManager } from '@vybestack/llxprt-code-providers';
import type {
  GenerateChatOptions,
  IProvider,
} from '@vybestack/llxprt-code-providers';
import { CredentialAuthority } from '@vybestack/llxprt-code-providers/auth.js';
import { resolveLoadBalancerSubProfile } from './loadBalancerProfile.js';
import { makeLoadBalancerInvocation } from '../../../../providers/src/__tests__/loadBalancerTestHelpers.js';
import { resolveMemberAuthentication } from '../../../../providers/src/loadBalancing/memberAuthentication.js';

describe('resolveLoadBalancerSubProfile — member auth handling', () => {
  const keyStorage = new CredentialAuthority().createProviderKeyStorage();
  const tempDirs: string[] = [];
  let restoreStorage: (() => void) | undefined;

  async function makeTempDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'llxprt-lb-auth-'));
    tempDirs.push(dir);
    return dir;
  }

  function silentLogger(): {
    debug: (messageFactory: () => string) => void;
    warn: (messageFactory: () => string) => void;
  } {
    return {
      debug: () => {},
      warn: () => {},
    };
  }

  function deps(
    profileManagerInstance: ProfileManager,
  ): Parameters<typeof resolveLoadBalancerSubProfile>[1] {
    return {
      lbName: 'lb-main',
      profileManagerInstance,
      lbLogger: silentLogger(),
    };
  }

  beforeEach(() => {
    if (process.env.LLXPRT_TEST_STORAGE_ISOLATED !== '1') {
      throw new Error(
        'loadBalancerProfile.memberAuth tests require isolated storage (preload guard)',
      );
    }
    const keys = new Map<string, string | Error>([
      ['invalid key name!', new Error('Invalid key name')],
    ]);
    const storage = keyStorage;
    const getKey = vi
      .spyOn(storage, 'getKey')
      .mockImplementation(async (name) => {
        const value = keys.get(name);
        if (value instanceof Error) throw value;
        return value ?? null;
      });
    const saveKey = vi
      .spyOn(storage, 'saveKey')
      .mockImplementation(async (name, value) => {
        keys.set(name, value);
      });
    const deleteKey = vi
      .spyOn(storage, 'deleteKey')
      .mockImplementation(async (name) => keys.delete(name));
    restoreStorage = () => {
      getKey.mockRestore();
      saveKey.mockRestore();
      deleteKey.mockRestore();
    };
  });

  afterEach(async () => {
    restoreStorage?.();
    restoreStorage = undefined;
    await Promise.all(
      tempDirs.map((dir) =>
        fs.rm(dir, { recursive: true, force: true }).catch(() => {}),
      ),
    );
    tempDirs.length = 0;
  });
  it('copies an OAuth auth intent and resolves NO plaintext authToken', async () => {
    const tempDir = await makeTempDir();
    const pm = new ProfileManager(path.join(tempDir, 'profiles'));
    await pm.saveProfile('member-oauth', {
      version: 1,
      type: 'standard',
      provider: 'anthropic',
      model: 'claude-sonnet',
      modelParams: {},
      ephemeralSettings: {},
      auth: { type: 'oauth', buckets: ['acct-a'] },
    });

    const resolved = await resolveLoadBalancerSubProfile(
      'member-oauth',
      deps(pm),
    );

    expect(resolved.auth).toStrictEqual({ type: 'oauth', buckets: ['acct-a'] });
    expect(resolved.authToken).toBeUndefined();
  });

  it('captures the provider-scoped all-buckets selector for an LB member', async () => {
    const tempDir = await makeTempDir();
    const pm = new ProfileManager(path.join(tempDir, 'profiles'));
    await pm.saveProfile('member-all', {
      version: 1,
      provider: 'codex',
      model: 'astra',
      modelParams: {},
      ephemeralSettings: {},
      auth: { type: 'oauth', bucketSelector: 'all' },
    });

    const resolved = await resolveLoadBalancerSubProfile(
      'member-all',
      deps(pm),
    );

    expect(resolved.auth).toMatchObject({
      type: 'oauth',
      bucketSelector: 'all',
    });
    expect(resolved.authToken).toBeUndefined();
  });

  it.each([
    { type: 'oauth', bucketSelector: 'all', buckets: ['account'] },
    { type: 'oauth', bucketSelector: 'all', buckets: [] },
    { type: 'oauth', bucketSelector: 'unknown' },
    { type: 'oauth', buckets: 'all' },
    { type: 'oauth', buckets: [42] },
    { type: 'oauth', buckets: ['{all}'] },
    { type: 'apikey', bucketSelector: 'all' },
  ])('rejects invalid member auth %j instead of falling back', async (auth) => {
    const profile = Object.defineProperty(
      {
        version: 1,
        provider: 'codex',
        model: 'astra',
        modelParams: {},
        ephemeralSettings: { 'auth-key': 'fixture-inline-key' },
      } satisfies StandardProfile,
      'auth',
      { value: auth, enumerable: true },
    );

    await expect(
      resolveLoadBalancerSubProfile('invalid-member', {
        lbName: 'lb-main',
        lbLogger: silentLogger(),
        profileManagerInstance: { loadProfile: async () => profile },
      }),
    ).rejects.toThrow(/invalid-member.*auth/i);
  });

  it.each(['auth-key', 'auth-key-name'])(
    'ignores stray %s when the member explicitly selects OAuth',
    async (key) => {
      const tempDir = await makeTempDir();
      const pm = new ProfileManager(path.join(tempDir, 'profiles'));
      await pm.saveProfile('member-oauth', {
        version: 1,
        provider: 'anthropic',
        model: 'claude-sonnet',
        modelParams: {},
        ephemeralSettings: { [key]: 'stray-credential' },
        auth: { type: 'oauth', buckets: ['acct-a'] },
      });
      const storage = keyStorage;
      await storage.saveKey('stray-credential', 'stray-secret');
      try {
        const resolved = await resolveLoadBalancerSubProfile(
          'member-oauth',
          deps(pm),
        );
        expect(resolved.authToken).toStrictEqual(undefined);
        expect(resolved.authKeyName).toStrictEqual(undefined);
        expect(resolved.auth).toStrictEqual({
          type: 'oauth',
          buckets: ['acct-a'],
        });
      } finally {
        await storage.deleteKey('stray-credential');
      }
    },
  );

  it('retains an API-key name without reading secret material at registration', async () => {
    const tempDir = await makeTempDir();
    const pm = new ProfileManager(path.join(tempDir, 'profiles'));
    await pm.saveProfile('member-keyname', {
      version: 1,
      provider: 'openai',
      model: 'gpt-4',
      modelParams: {},
      ephemeralSettings: { 'auth-key-name': 'not-yet-stored' },
      auth: { type: 'apikey' },
    });
    const resolved = await resolveLoadBalancerSubProfile(
      'member-keyname',
      deps(pm),
    );
    expect(resolved.authKeyName).toStrictEqual('not-yet-stored');
    expect(resolved.authToken).toStrictEqual(undefined);
    expect(resolved.auth).toStrictEqual({ type: 'apikey' });
  });

  const strategies: Array<'round-robin' | 'failover'> = [
    'round-robin',
    'failover',
  ];
  const rotationCases = strategies.flatMap((strategy) =>
    ['auth-key-name', 'auth-keyfile'].map((source) => ({ strategy, source })),
  );
  it.each(rotationCases)(
    '$strategy resolves and trims $source on every delegate attempt',
    async ({ strategy, source }) => {
      const tempDir = await makeTempDir();
      const pm = new ProfileManager(path.join(tempDir, 'profiles'));
      const keyName = `lb-rotation-${path.basename(tempDir)}`;
      const keyfile = path.join(tempDir, 'rotating.key');
      await fs.writeFile(keyfile, '  first-key  ');
      await pm.saveProfile('member-keyname', {
        version: 1,
        provider: 'key-probe',
        model: 'test-model',
        modelParams: {},
        ephemeralSettings: {
          [source]: source === 'auth-keyfile' ? keyfile : keyName,
          'base-url': 'https://key-probe.example.test',
        },
        auth: { type: 'apikey' },
      });
      const storage = keyStorage;
      await storage.saveKey(keyName, '  first-key  ');
      try {
        const resolved = await resolveLoadBalancerSubProfile(
          'member-keyname',
          deps(pm),
        );
        const providerManager = new ProviderManager(
          undefined,
          undefined,
          undefined,
          undefined,
          new SettingsService(),
        );
        providerManager.bindProviderKeyStorage(keyStorage);
        const delegate: IProvider = {
          name: 'key-probe',
          getModels: async () => [],
          getDefaultModel: () => 'test-model',
          async *generateChatCompletion(
            options: GenerateChatOptions | IContent[],
          ): AsyncGenerator<IContent> {
            if (Array.isArray(options))
              throw new Error('Expected delegate options');
            const token = options.resolved?.authToken;
            if (typeof token !== 'string')
              throw new Error('Expected resolved key');
            yield { speaker: 'ai', blocks: [{ type: 'text', text: token }] };
          },
        };
        providerManager.registerProvider(delegate);
        const lb = new LoadBalancingProvider(
          {
            profileName: 'lb-main',
            strategy,
            subProfiles: [resolved, { ...resolved, name: 'second-member' }],
          },
          providerManager,
        );
        providerManager.registerProvider(lb);
        providerManager.setActiveProvider(lb.name);

        const siblingManager = new ProviderManager(
          undefined,
          undefined,
          undefined,
          undefined,
          new SettingsService(),
        );
        const siblingDelegate: IProvider = {
          name: delegate.name,
          getModels: async () => [],
          getDefaultModel: () => 'test-model',
          async *generateChatCompletion(
            options: GenerateChatOptions | IContent[],
          ): AsyncGenerator<IContent> {
            if (Array.isArray(options))
              throw new Error('Expected delegate options');
            yield {
              speaker: 'ai',
              blocks: [
                {
                  type: 'text',
                  text: `sibling:${options.resolved?.authToken}`,
                },
              ],
            };
          },
        };
        siblingManager.bindProviderKeyStorage(keyStorage);
        siblingManager.registerProvider(siblingDelegate);
        const siblingMember = {
          ...resolved,
          authToken: 'sibling-key',
          authKeyName: undefined,
          authKeyfile: undefined,
        };
        const siblingLb = new LoadBalancingProvider(
          {
            profileName: 'lb-main',
            strategy,
            subProfiles: [
              siblingMember,
              { ...siblingMember, name: 'second-member' },
            ],
          },
          siblingManager,
        );
        siblingManager.registerProvider(siblingLb);
        siblingManager.setActiveProvider(siblingLb.name);

        const selected = providerManager.getActiveProvider();
        const siblingSelected = siblingManager.getActiveProvider();
        if (!selected || !siblingSelected)
          throw new Error('Expected both owners to select a load balancer');
        const observed: IContent[] = [];
        const siblingObserved: IContent[] = [];
        for (const value of ['  first-key  ', '  rotated-key  ']) {
          await storage.saveKey(keyName, value);
          await fs.writeFile(keyfile, value);
          for await (const chunk of selected.generateChatCompletion({
            contents: [],
            invocation: makeLoadBalancerInvocation(),
          })) {
            observed.push(chunk);
          }
          for await (const chunk of siblingSelected.generateChatCompletion({
            contents: [],
            invocation: makeLoadBalancerInvocation(),
          })) {
            siblingObserved.push(chunk);
          }
        }
        expect(observed).toStrictEqual([
          { speaker: 'ai', blocks: [{ type: 'text', text: 'first-key' }] },
          { speaker: 'ai', blocks: [{ type: 'text', text: 'rotated-key' }] },
        ]);
        expect(siblingObserved).toStrictEqual([
          {
            speaker: 'ai',
            blocks: [{ type: 'text', text: 'sibling:sibling-key' }],
          },
          {
            speaker: 'ai',
            blocks: [{ type: 'text', text: 'sibling:sibling-key' }],
          },
        ]);
        expect(providerManager.getActiveProvider()?.name).toBe(lb.name);
        expect(siblingManager.getActiveProvider()?.name).toBe(siblingLb.name);
        expect(resolved.authToken).toStrictEqual(undefined);
      } finally {
        await storage.deleteKey(keyName);
      }
    },
  );

  it.each(['missing-key', 'invalid key name!'])(
    'falls back to the member keyfile when the named key is unavailable (%s)',
    async (authKeyName) => {
      const tempDir = await makeTempDir();
      const authKeyfile = path.join(tempDir, 'fallback.key');
      await fs.writeFile(authKeyfile, '  fallback-token  ');
      const member = {
        name: 'member',
        providerName: 'openai',
        model: 'm1',
        authKeyName,
        authKeyfile,
        ephemeralSettings: {},
        modelParams: {},
      };
      const resolved = await resolveMemberAuthentication(
        member,
        silentLogger(),
        keyStorage,
      );
      expect(resolved.authToken).toStrictEqual('fallback-token');
      const missing = await resolveMemberAuthentication(
        { ...member, authKeyfile: undefined },
        silentLogger(),
        keyStorage,
      );
      expect(missing.authToken).toStrictEqual(undefined);
    },
  );

  it('rejects non-plain auth records during registration', async () => {
    const auth = { type: 'oauth', bucketSelector: 'all' } satisfies AuthConfig;
    Object.setPrototypeOf(auth, { inherited: true });
    await expect(
      resolveLoadBalancerSubProfile('non-plain-auth', {
        lbName: 'lb-main',
        lbLogger: silentLogger(),
        profileManagerInstance: {
          loadProfile: async () => ({
            version: 1,
            provider: 'openai',
            model: 'm1',
            modelParams: {},
            ephemeralSettings: {},
            auth,
          }),
        },
      }),
    ).rejects.toThrow(/non-plain-auth.*auth/i);
  });

  it('retains inline key precedence over a named key', async () => {
    const resolved = await resolveLoadBalancerSubProfile('inline-member', {
      lbName: 'lb-main',
      lbLogger: silentLogger(),
      profileManagerInstance: {
        loadProfile: async () => ({
          version: 1,
          provider: 'openai',
          model: 'm1',
          modelParams: {},
          ephemeralSettings: {
            'auth-key': 'inline-key',
            'auth-key-name': 'unused-name',
          },
        }),
      },
    });
    expect(resolved.authToken).toStrictEqual('inline-key');
    expect(resolved.authKeyName).toStrictEqual(undefined);
  });

  it('ignores a stray auth-keyfile when the member explicitly selects OAuth', async () => {
    const tempDir = await makeTempDir();
    const authKeyfile = path.join(tempDir, 'oauth.key');
    await fs.writeFile(authKeyfile, '  file-token  ');
    const resolved = await resolveLoadBalancerSubProfile(
      'oauth-keyfile-member',
      {
        lbName: 'lb-main',
        lbLogger: silentLogger(),
        profileManagerInstance: {
          loadProfile: async () => ({
            version: 1,
            provider: 'openai',
            model: 'm1',
            modelParams: {},
            auth: { type: 'oauth', buckets: ['account'] },
            ephemeralSettings: {
              'auth-key': 'stray-key',
              'auth-keyfile': authKeyfile,
            },
          }),
        },
      },
    );
    expect(resolved.authToken).toStrictEqual(undefined);
    expect(
      (await resolveMemberAuthentication(resolved, silentLogger(), keyStorage))
        .authToken,
    ).toStrictEqual(undefined);
    expect(resolved.auth).toStrictEqual({
      type: 'oauth',
      buckets: ['account'],
    });
  });

  it('retains keyfile intent at registration and reads rotated content at use time', async () => {
    const tempDir = await makeTempDir();
    const pm = new ProfileManager(path.join(tempDir, 'profiles'));
    const keyfilePath = path.join(tempDir, 'member.key');
    await fs.writeFile(keyfilePath, ' file-token ', 'utf8');
    await pm.saveProfile('member-keyfile', {
      version: 1,
      type: 'standard',
      provider: 'openai',
      model: 'gpt-4',
      modelParams: {},
      ephemeralSettings: { 'auth-keyfile': keyfilePath },
    });

    const resolved = await resolveLoadBalancerSubProfile(
      'member-keyfile',
      deps(pm),
    );

    expect(resolved.authToken).toStrictEqual(undefined);
    expect(resolved.authKeyfile).toStrictEqual(keyfilePath);
    const first = await resolveMemberAuthentication(resolved, silentLogger());
    await fs.writeFile(keyfilePath, '  rotated-token  ', 'utf8');
    const second = await resolveMemberAuthentication(resolved, silentLogger());
    expect([first.authToken, second.authToken]).toStrictEqual([
      'file-token',
      'rotated-token',
    ]);
    expect(resolved.authToken).toStrictEqual(undefined);
    await fs.unlink(keyfilePath);
    expect(
      (await resolveMemberAuthentication(resolved, silentLogger())).authToken,
    ).toStrictEqual(undefined);
  });

  it('leaves authToken and auth intent undefined when the member has no auth', async () => {
    const tempDir = await makeTempDir();
    const pm = new ProfileManager(path.join(tempDir, 'profiles'));
    await pm.saveProfile('member-plain', {
      version: 1,
      type: 'standard',
      provider: 'openai',
      model: 'gpt-4',
      modelParams: {},
      ephemeralSettings: {},
    });

    const resolved = await resolveLoadBalancerSubProfile(
      'member-plain',
      deps(pm),
    );

    expect(resolved.authToken).toBeUndefined();
    expect(resolved.auth).toBeUndefined();
  });
});
