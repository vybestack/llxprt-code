/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, expect, it, spyOn, mock } from 'bun:test';
import {
  signIn,
  refresh,
  revoke,
  registration,
  type AntigravityToken,
} from './oauth.js';

const tokenUrl = 'https://oauth2.googleapis.com/token';
const loopbackFetch = globalThis.fetch;
const client = registration().client_id;
afterEach(() => {
  mock.restore();
});

interface Fixture {
  login: () => Promise<AntigravityToken>;
  requests: Request[];
  authorization: () => URL;
}

function fixture(
  tokenReply?: (request: Request, index: number) => Response,
): Fixture {
  const requests: Request[] = [];
  let authorization: URL;
  spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    requests.push(request);
    if (request.url === 'https://oauth2.googleapis.com/revoke')
      return new Response(null, { status: 200 });
    if (request.url !== tokenUrl) throw new Error('Unexpected request');
    return (
      tokenReply?.(request, requests.length) ??
      Response.json({
        token_type: 'Bearer',
        expires_in: 3600,
        access_token: `access-${requests.length}`,
        refresh_token: `refresh-${requests.length}`,
      })
    );
  });
  return {
    requests,
    authorization: () => authorization,
    login: () =>
      signIn(async (url) => {
        authorization = new URL(url);
        const auth = authorization.searchParams;
        const redirect = new URL(auth.get('redirect_uri') ?? '');
        redirect.search = new URLSearchParams({
          state: auth.get('state') ?? '',
          code: 'one-time-code',
        }).toString();
        const response = await loopbackFetch(redirect, { redirect: 'error' });
        await response.text();
      }),
  };
}

it('carries the Antigravity consumer client on every token request', async () => {
  const flow = fixture();
  await flow.login();
  for (const request of flow.requests) {
    const body = await request.clone().text();
    expect(body).toContain(`client_id=${registration().client_id}`);
    expect(body).toContain(`client_secret=${registration().client_secret}`);
  }
});

it('rejects an unrelated callback state', async () => {
  await expect(
    signIn(async (url) => {
      const auth = new URL(url).searchParams;
      const redirect = new URL(auth.get('redirect_uri') ?? '');
      redirect.search = new URLSearchParams({
        state: 'alien',
        code: 'unused',
      }).toString();
      const response = await loopbackFetch(redirect, { redirect: 'error' });
      await response.text();
    }),
  ).rejects.toThrow(/state/i);
});

it('rejects a declined grant', async () => {
  await expect(
    signIn(async (url) => {
      const auth = new URL(url).searchParams;
      const redirect = new URL(auth.get('redirect_uri') ?? '');
      redirect.search = new URLSearchParams({
        state: auth.get('state') ?? '',
        error: 'access_denied',
      }).toString();
      const response = await loopbackFetch(redirect, { redirect: 'error' });
      await response.text();
    }),
  ).rejects.toThrow(/denied/i);
});

it('opens a PKCE consent page with Antigravity scopes', async () => {
  const flow = fixture();
  const token = await flow.login();
  const url = flow.authorization();
  expect(url.origin + url.pathname).toBe(
    'https://accounts.google.com/o/oauth2/v2/auth',
  );
  const auth = Object.fromEntries(url.searchParams);
  expect(auth).toMatchObject({
    response_type: 'code',
    client_id: client,
    access_type: 'offline',
    code_challenge_method: 'S256',
  });
  expect(auth.scope).toContain('cloud-platform');
  expect(auth.scope).toContain('userinfo.email');
  expect(auth.scope).toContain('cclog');
  expect(auth.state.length).toBeGreaterThanOrEqual(32);
  expect(token).toEqual({
    access_token: 'access-2',
    token_type: 'Bearer',
    expiry: expect.any(Number),
    refresh_token: expect.any(String),
  });
});

it('refreshes and revokes tokens', async () => {
  const flow = fixture();
  const stored = await flow.login();
  const next = await refresh({ ...stored });
  expect(next.access_token).toBe('access-3');
  await revoke(next);
  const last = flow.requests[3];
  expect(last.url).toBe('https://oauth2.googleapis.com/revoke');
  expect(last.method).toBe('POST');
});

it('requires an offline refresh grant before returning any credential', async () => {
  const flow = fixture(() =>
    Response.json({
      access_token: 'unused',
      token_type: 'Bearer',
      expires_in: 60,
    }),
  );
  await expect(flow.login()).rejects.toThrow(/missing refresh token/);
});
