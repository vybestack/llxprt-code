/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'bun:test';
import { OAuthManager } from '@vybestack/llxprt-code-providers/auth.js';
import {
  SettingsService,
  type Profile,
  type StandardProfile,
} from '@vybestack/llxprt-code-settings';
import { finishProfileApplication } from './profileSnapshot.js';
import {
  MemoryTokenStore,
  makeToken,
} from './__tests__/helpers/provider-auth-fixtures.js';

/**
 * Profile load must not decide which slot a later request uses. An all-buckets
 * profile has no slot list to compare at load time, so loading it must leave the
 * session's slot choice alone and must not start a login.
 */

type OAuthProvider = Parameters<OAuthManager['registerProvider']>[0];

interface LoadFixture {
  readonly oauth: OAuthManager;
  readonly loginAttempts: () => number;
}

async function loadFixture(): Promise<LoadFixture> {
  const store = new MemoryTokenStore();
  for (const bucket of ['a', 'b'])
    await store.saveToken('claudecode', makeToken(`token-${bucket}`), bucket);
  let attempts = 0;
  const issuer: OAuthProvider = {
    name: 'claudecode',
    initiateAuth: async () => {
      attempts += 1;
      throw new Error('interactive login is not available in this fixture');
    },
    getToken: async () => null,
    refreshToken: async () => null,
  };
  const oauth = new OAuthManager(store);
  oauth.registerProvider(issuer);
  await oauth.toggleOAuthEnabled('claudecode');
  return { oauth, loginAttempts: () => attempts };
}

function profileWith(
  auth: NonNullable<StandardProfile['auth']>,
): StandardProfile {
  return {
    version: 1,
    provider: 'claudecode',
    model: 'claude-opus-4',
    modelParams: {},
    ephemeralSettings: {},
    auth,
  };
}

async function loadProfile(
  oauth: OAuthManager,
  profile: Profile,
  readProfile: (name: string) => Promise<Profile> = async () => profile,
): Promise<void> {
  const applied = await finishProfileApplication(
    profile,
    { profileName: 'work' },
    {
      providerName: profile.provider,
      modelName: profile.model,
      infoMessages: [],
      warnings: [],
      providerChanged: false,
      didFallback: false,
      requestedProvider: profile.provider,
    },
    new SettingsService(),
    oauth,
    { loadProfile: readProfile },
    () => {},
  );
  await applied.commit();
}

describe('loading an all-buckets profile', () => {
  it('keeps the session slot the user chose and the live failover handler, and starts no login', async () => {
    const { oauth, loginAttempts } = await loadFixture();
    oauth.configureBucketFailover('claudecode', ['a', 'b']);
    oauth.setSessionBucket('claudecode', 'b');

    await loadProfile(
      oauth,
      profileWith({ type: 'oauth', bucketSelector: 'all' }),
    );

    expect(oauth.getSessionBucket('claudecode')).toBe('b');
    expect(oauth.readFailoverBuckets('claudecode')).toStrictEqual(['a', 'b']);
    expect(loginAttempts()).toBe(0);
  });

  it('still lets an ordered list that differs from the live one reset the session slot and handler', async () => {
    const { oauth } = await loadFixture();
    oauth.configureBucketFailover('claudecode', ['a', 'b']);
    oauth.setSessionBucket('claudecode', 'b');

    await loadProfile(
      oauth,
      profileWith({ type: 'oauth', buckets: ['a', 'c'] }),
    );

    expect(oauth.getSessionBucket('claudecode')).toBeUndefined();
    expect(oauth.readFailoverBuckets('claudecode')).toStrictEqual([]);
  });
});

describe('loading a load-balancer profile', () => {
  it.each(['load-balancer', 'claudecode'])(
    'preserves slot choices and retry handlers when warming an LB with provider %s',
    async (provider) => {
      const { oauth, loginAttempts } = await loadFixture();
      const member = profileWith({ type: 'oauth', buckets: ['a', 'b'] });
      const memberScope = { profileId: 'member' };
      const siblingScope = { profileId: 'sibling' };
      oauth.configureBucketFailover('claudecode', ['a', 'b']);
      oauth.configureBucketFailover('claudecode', ['a', 'b'], memberScope);
      oauth.configureBucketFailover('claudecode', ['a', 'b'], siblingScope);
      oauth.setSessionBucket('claudecode', 'b', memberScope);
      oauth.setSessionBucket('claudecode', 'b');

      await loadProfile(
        oauth,
        {
          version: 1,
          type: 'loadbalancer',
          policy: 'failover',
          profiles: ['member'],
          provider,
          model: 'load-balancer',
          modelParams: {},
          ephemeralSettings: {},
        },
        async () => member,
      );

      expect(oauth.readFailoverBuckets('claudecode')).toStrictEqual(['a', 'b']);
      expect(
        oauth.readFailoverBuckets('claudecode', memberScope),
      ).toStrictEqual(['a', 'b']);
      expect(
        oauth.readFailoverBuckets('claudecode', siblingScope),
      ).toStrictEqual(['a', 'b']);
      expect(oauth.getSessionBucket('claudecode', memberScope)).toBe('b');
      expect(oauth.getSessionBucket('claudecode')).toBe('b');
      expect(loginAttempts()).toBe(0);
    },
  );
});
