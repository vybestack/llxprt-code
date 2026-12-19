/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'bun:test';

// ---------------------------------------------------------------------------
// Hoisted mock factories
// ---------------------------------------------------------------------------
const realLlxprtCodeProvidersModule = {
  ...(await import('@vybestack/llxprt-code-providers')),
};

const { mockFetchAntigravityUsage } = {
  mockFetchAntigravityUsage: vi.fn(),
};

void vi.mock('@vybestack/llxprt-code-providers', () => {
  const actual = realLlxprtCodeProvidersModule;
  return {
    ...actual,
    fetchAntigravityUsage: mockFetchAntigravityUsage,
  };
});

import { getAllAntigravityUsageInfo } from '../provider-usage-info.js';
import type { TokenStore, OAuthToken } from '@vybestack/llxprt-code-core';

// ---------------------------------------------------------------------------
// Helpers (mirror provider-usage-info.spec.ts)
// ---------------------------------------------------------------------------

function makeTokenStore(
  overrides: Partial<TokenStore> = {},
): TokenStore & { [k: string]: ReturnType<typeof vi.fn> } {
  return {
    saveToken: vi.fn(),
    getToken: vi.fn().mockResolvedValue(null),
    removeToken: vi.fn().mockResolvedValue(undefined),
    listProviders: vi.fn().mockResolvedValue([]),
    listBuckets: vi.fn().mockResolvedValue([]),
    getBucketStats: vi.fn().mockResolvedValue(null),
    acquireRefreshLock: vi.fn().mockResolvedValue(true),
    releaseRefreshLock: vi.fn().mockResolvedValue(undefined),
    acquireAuthLock: vi.fn().mockResolvedValue(true),
    releaseAuthLock: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as unknown as TokenStore & { [k: string]: ReturnType<typeof vi.fn> };
}

function getBucketToken(
  tokens: ReadonlyMap<string, OAuthToken>,
  _provider: string,
  bucket: string,
): Promise<OAuthToken | null> {
  return Promise.resolve(tokens.get(bucket) ?? null);
}

function futureExpiry(secondsFromNow = 3600): number {
  return Math.floor(Date.now() / 1000) + secondsFromNow;
}

function pastExpiry(secondsAgo = 3600): number {
  return Math.floor(Date.now() / 1000) - secondsAgo;
}

// ---------------------------------------------------------------------------
// getAllAntigravityUsageInfo
// ---------------------------------------------------------------------------

describe('getAllAntigravityUsageInfo', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns an empty map when no tokens exist', async () => {
    const store = makeTokenStore({
      listBuckets: vi.fn().mockResolvedValue(['default']),
      getToken: vi.fn().mockResolvedValue(null),
    });

    const result = await getAllAntigravityUsageInfo(globalThis.fetch, store);
    expect(result.size).toBe(0);
  });

  it('falls back to ["default"] when listBuckets returns empty', async () => {
    const store = makeTokenStore({
      listBuckets: vi.fn().mockResolvedValue([]),
      getToken: vi.fn().mockResolvedValue(null),
    });

    await getAllAntigravityUsageInfo(globalThis.fetch, store);

    expect(store.listBuckets).toHaveBeenCalledWith('google-antigravity');
    expect(store.getToken).toHaveBeenCalledWith(
      'google-antigravity',
      'default',
    );
  });

  it('skips expired tokens', async () => {
    const expiredToken: OAuthToken = {
      access_token: 'antigravity-token',
      token_type: 'Bearer',
      expiry: pastExpiry(),
    };
    const store = makeTokenStore({
      listBuckets: vi.fn().mockResolvedValue(['default']),
      getToken: vi.fn().mockResolvedValue(expiredToken),
    });

    const result = await getAllAntigravityUsageInfo(globalThis.fetch, store);
    expect(result.size).toBe(0);
    expect(mockFetchAntigravityUsage).not.toHaveBeenCalled();
  });

  it('maps each bucket to its fetched usage summary', async () => {
    const tokenA: OAuthToken = {
      access_token: 'antigravity-token-a',
      token_type: 'Bearer',
      expiry: futureExpiry(),
    };
    const tokenB: OAuthToken = {
      access_token: 'antigravity-token-b',
      token_type: 'Bearer',
      expiry: futureExpiry(),
    };
    const store = makeTokenStore({
      listBuckets: vi.fn().mockResolvedValue(['bucket-a', 'bucket-b']),
      getToken: vi.fn().mockImplementation(
        getBucketToken.bind(
          undefined,
          new Map<string, OAuthToken>([
            ['bucket-a', tokenA],
            ['bucket-b', tokenB],
          ]),
        ),
      ),
    });
    mockFetchAntigravityUsage
      .mockResolvedValueOnce({ groups: [] })
      .mockResolvedValueOnce({ groups: [{ id: 'g', buckets: [] }] });

    const result = await getAllAntigravityUsageInfo(globalThis.fetch, store);

    expect(mockFetchAntigravityUsage).toHaveBeenCalledWith(
      globalThis.fetch,
      'antigravity-token-a',
    );
    expect(mockFetchAntigravityUsage).toHaveBeenCalledWith(
      globalThis.fetch,
      'antigravity-token-b',
    );
    expect(result.size).toBe(2);
    expect(result.get('bucket-a')).toStrictEqual({ groups: [] });
    expect(result.get('bucket-b')).toStrictEqual({
      groups: [{ id: 'g', buckets: [] }],
    });
  });

  it('continues processing remaining buckets when one fetch fails', async () => {
    const tokenA: OAuthToken = {
      access_token: 'antigravity-token-a',
      token_type: 'Bearer',
      expiry: futureExpiry(),
    };
    const tokenB: OAuthToken = {
      access_token: 'antigravity-token-b',
      token_type: 'Bearer',
      expiry: futureExpiry(),
    };
    const store = makeTokenStore({
      listBuckets: vi.fn().mockResolvedValue(['bucket-a', 'bucket-b']),
      getToken: vi.fn().mockImplementation(
        getBucketToken.bind(
          undefined,
          new Map<string, OAuthToken>([
            ['bucket-a', tokenA],
            ['bucket-b', tokenB],
          ]),
        ),
      ),
    });
    mockFetchAntigravityUsage
      .mockRejectedValueOnce(new Error('network error'))
      .mockResolvedValueOnce({ groups: [] });

    const result = await getAllAntigravityUsageInfo(globalThis.fetch, store);
    expect(result.size).toBe(1);
    expect(result.get('bucket-b')).toStrictEqual({ groups: [] });
  });

  it('skips null usage results', async () => {
    const token: OAuthToken = {
      access_token: 'antigravity-token',
      token_type: 'Bearer',
      expiry: futureExpiry(),
    };
    const store = makeTokenStore({
      listBuckets: vi.fn().mockResolvedValue(['default']),
      getToken: vi.fn().mockResolvedValue(token),
    });
    mockFetchAntigravityUsage.mockResolvedValue(null);

    const result = await getAllAntigravityUsageInfo(globalThis.fetch, store);
    expect(result.size).toBe(0);
  });
});
