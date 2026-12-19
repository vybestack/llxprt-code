/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, expect, it, spyOn, mock } from 'bun:test';
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from 'node:crypto';
import {
  signIn,
  refresh,
  revoke,
  registration,
  type PlanToken,
} from './oauth.js';

const scope =
  'https://www.googleapis.com/auth/generative-language.peruserquota';
const tokenUrl = 'https://oauth2.googleapis.com/token';
const loopbackFetch = globalThis.fetch;
const idKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
const client = registration().client_id;
afterEach(() => {
  mock.restore();
});

function jwt(nonce: string, claims: Record<string, unknown> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const data = [
    { alg: 'RS256', kid: 'test' },
    {
      aud: client,
      iss: 'https://accounts.google.com',
      sub: 'account',
      iat: now,
      exp: now + 3600,
      nonce,
      ...claims,
    },
  ]
    .map((value) => Buffer.from(JSON.stringify(value)).toString('base64url'))
    .join('.');
  return `${data}.${sign('sha256', Buffer.from(data), idKey.privateKey).toString('base64url')}`;
}
async function callback(
  url: string,
  params: Record<string, string>,
): Promise<void> {
  const auth = new URL(url).searchParams;
  const redirect = new URL(auth.get('redirect_uri') ?? '');
  expect(redirect.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  expect(redirect.pathname).toBe('/oauth2callback');
  redirect.search = new URLSearchParams({
    state: auth.get('state') ?? '',
    ...params,
  }).toString();
  const response = await loopbackFetch(redirect, { redirect: 'error' });
  await response.text();
}
interface Fixture {
  login: () => Promise<PlanToken>;
  requests: Request[];
  authorization: () => URL;
}
function fixture(
  tokenReply?: (request: Request, nonce: string, index: number) => Response,
): Fixture {
  const requests: Request[] = [];
  let authorization: URL;
  spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    if (request.url === 'https://www.googleapis.com/oauth2/v1/certs')
      return Response.json({
        test: idKey.publicKey.export({ type: 'spki', format: 'pem' }),
      });
    requests.push(request);
    if (request.url === 'https://oauth2.googleapis.com/revoke')
      return new Response(null, { status: 200 });
    if (request.url !== tokenUrl) throw new Error('Unexpected request');
    const nonce = authorization.searchParams.get('nonce') ?? '';
    return (
      tokenReply?.(request, nonce, requests.length) ??
      Response.json({
        token_type: 'Bearer',
        expires_in: 3600,
        scope,
        access_token: `access-${requests.length}`,
        refresh_token: `refresh-${requests.length}`,
        ...(requests.length === 1 ? { id_token: jwt(nonce) } : {}),
      })
    );
  });
  return {
    requests,
    authorization: () => authorization,
    login: () =>
      signIn(async (url) => {
        authorization = new URL(url);
        await callback(url, { code: 'one-time-code' });
      }),
  };
}
it('carries the shared Google desktop client on every token request', async () => {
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
    signIn((url) => callback(url, { state: 'alien', code: 'unused' })),
  ).rejects.toThrow(/state/i);
});
it('rejects a declined grant', async () => {
  await expect(
    signIn((url) => callback(url, { error: 'access_denied' })),
  ).rejects.toThrow(/denied/i);
});
it('aborts the listener even if the browser never returns', async () => {
  const abort = new AbortController();
  await expect(
    signIn(() => {
      abort.abort();
      return new Promise<void>(() => undefined);
    }, abort.signal),
  ).rejects.toThrow(/abort/i);
});
it('opens a PKCE consent page, binds the code to the callback, and returns only the refreshed credential', async () => {
  const flow = fixture();
  const now = Math.floor(Date.now() / 1000);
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
  expect(auth.scope.split(' ').sort()).toEqual(
    ['openid', 'email', 'profile', scope].sort(),
  );
  expect(auth.state.length).toBeGreaterThanOrEqual(32);
  expect(auth.nonce.length).toBeGreaterThanOrEqual(32);
  expect(auth.nonce).not.toBe(auth.state);
  expect(url.href).not.toContain('fixture-secret');
  const forms = await Promise.all(
    flow.requests.map(async (request) =>
      Object.fromEntries(new URLSearchParams(await request.text())),
    ),
  );
  expect(forms).toMatchObject([
    {
      client_id: client,
      client_secret: registration().client_secret,
      code: 'one-time-code',
      grant_type: 'authorization_code',
      redirect_uri: auth.redirect_uri,
    },
    { grant_type: 'refresh_token', refresh_token: 'refresh-1' },
  ]);
  expect(
    createHash('sha256').update(forms[0].code_verifier).digest('base64url'),
  ).toBe(auth.code_challenge);
  expect(token).toEqual({
    access_token: 'access-2',
    token_type: 'Bearer',
    expiry: expect.any(Number),
    refresh_token: expect.any(String),
  });
  expect(token.expiry).toBeGreaterThanOrEqual(now + 3600);
  expect(token.expiry).toBeLessThanOrEqual(
    Math.floor(Date.now() / 1000) + 3600,
  );
  expect(token.refresh_token).not.toContain('refresh-');
});
function proof(request: Request): {
  jwk: unknown;
  jti: string;
  nonce?: string;
} {
  expect(request.method).toBe('POST');
  expect(request.redirect).toBe('error');
  const [head, body, sig] = (request.headers.get('dpop') ?? '').split('.');
  const header = JSON.parse(Buffer.from(head, 'base64url').toString());
  const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
  expect(header).toMatchObject({
    typ: 'dpop+jwt',
    alg: 'ES256',
    jwk: { kty: 'EC', crv: 'P-256' },
  });
  expect(header.jwk.d).toBeUndefined();
  expect(payload).toMatchObject({
    htu: tokenUrl,
    htm: 'POST',
    iat: expect.any(Number),
    jti: expect.any(String),
  });
  const key = createPublicKey({ format: 'jwk', key: header.jwk });
  expect(
    verify(
      'sha256',
      Buffer.from(`${head}.${body}`),
      { key, dsaEncoding: 'ieee-p1363' },
      Buffer.from(sig, 'base64url'),
    ),
  ).toBe(true);
  return { jwk: header.jwk, jti: payload.jti, nonce: payload.nonce };
}
it('signs distinct device proofs with a single private key', async () => {
  const flow = fixture();
  await flow.login();
  const [code, refreshProof] = flow.requests.map(proof);
  expect(refreshProof.jwk).toEqual(code.jwk);
  expect(refreshProof.jti).not.toBe(code.jti);
});
for (const condition of [
  'wrong issuer',
  'expired',
  'audience',
  'nonce',
  'signature',
  'scope',
  'token type',
  'refresh scope',
]) {
  it(`rejects invalid ${condition} and does not disclose the credential`, async () => {
    const flow = fixture((_request, nonce, index) => {
      const claims = {
        iss: condition === 'wrong issuer' ? 'foreign' : 'accounts.google.com',
        exp:
          Math.floor(Date.now() / 1000) + (condition === 'expired' ? -2 : 200),
        aud: condition === 'audience' ? 'wrong' : client,
        nonce: condition === 'nonce' ? 'different' : nonce,
      };
      const signed = jwt(nonce, claims);
      return Response.json({
        scope:
          condition === 'scope' ||
          (condition === 'refresh scope' && index === 2)
            ? scope + '-other'
            : scope,
        token_type: condition === 'token type' ? 'Basic' : 'Bearer',
        expires_in: 600,
        access_token: 'do-not-print',
        refresh_token: 'private',
        id_token:
          condition === 'signature' ? signed.slice(0, -8) + 'forged00' : signed,
      });
    });
    await expect(flow.login()).rejects.toThrow(
      /^Google plan: (invalid ID token|missing plan scope|invalid token response)$/i,
    );
    expect(flow.requests).toHaveLength(condition === 'refresh scope' ? 2 : 1);
  });
}
it('restores a keyring credential, rotates the grant, and revokes only the underlying grant', async () => {
  const flow = fixture();
  const stored = await flow.login();
  const next = await refresh({ ...stored });
  expect(next.access_token).toBe('access-3');
  expect(next.refresh_token).not.toBe(stored.refresh_token);
  const request = flow.requests[2];
  expect(proof(request).jwk).toEqual(proof(flow.requests[0]).jwk);
  expect(new URLSearchParams(await request.text()).get('refresh_token')).toBe(
    'refresh-2',
  );
  await revoke(next);
  const last = flow.requests[3];
  expect(last.url).toBe('https://oauth2.googleapis.com/revoke');
  expect(last.method).toBe('POST');
  expect(last.redirect).toBe('error');
  expect(await last.text()).toBe('token=refresh-3');
});
const challenge = (): Response =>
  Response.json(
    { error: 'use_dpop_nonce' },
    { status: 400, headers: { 'DPoP-Nonce': 'server-challenge' } },
  );
it('re-signs a challenged exchange once and retains the grant when rotation is omitted', async () => {
  const flow = fixture((_, nonce, index) =>
    index === 1
      ? challenge()
      : Response.json({
          token_type: 'Bearer',
          expires_in: 600,
          access_token: `value${index}`,
          ...(index === 2
            ? { refresh_token: 'kept', id_token: jwt(nonce), scope }
            : {}),
        }),
  );
  const token = await flow.login();
  const [initial, retry] = flow.requests.map(proof);
  expect(retry.nonce).toBe('server-challenge');
  expect(retry.jti).not.toBe(initial.jti);
  expect(retry.jwk).toEqual(initial.jwk);
  expect(await flow.requests[0].text()).toBe(await flow.requests[1].text());
  await refresh(token);
  expect(
    new URLSearchParams(await flow.requests[3].text()).get('refresh_token'),
  ).toBe('kept');
});
it('stops on a repeated challenge', async () => {
  const flow = fixture(challenge);
  await expect(flow.login()).rejects.toThrow(/400/);
  expect(flow.requests).toHaveLength(2);
});
it('rejects a foreign or damaged refresh state before sending anything', async () => {
  const flow = fixture();
  const token = await flow.login();
  await expect(refresh({ ...token, refresh_token: 'plain' })).rejects.toThrow(
    /credential/i,
  );
  expect(flow.requests).toHaveLength(2);
});
it('honors cancellation on persisted tokens', async () => {
  const flow = fixture();
  const token = await flow.login();
  await expect(refresh(token, AbortSignal.abort())).rejects.toThrow(/abort/i);
  expect(flow.requests).toHaveLength(2);
});
it('does not expose malformed token bodies through parser errors', async () => {
  const flow = fixture(() => new Response('private-response-data'));
  await expect(flow.login()).rejects.toThrow(
    /^Google plan: invalid token response$/,
  );
});
it('does not replay an invalid grant on a non-challenge nonce header', async () => {
  const flow = fixture(() =>
    Response.json(
      { error: 'invalid_grant' },
      { status: 400, headers: { 'DPoP-Nonce': 'advertised' } },
    ),
  );
  await expect(flow.login()).rejects.toThrow(/invalid_grant/);
  expect(flow.requests).toHaveLength(1);
});
it('requires an offline refresh grant before returning any credential', async () => {
  const flow = fixture((_, nonce) =>
    Response.json({
      access_token: 'unused',
      id_token: jwt(nonce),
      token_type: 'Bearer',
      expires_in: 60,
      scope,
    }),
  );
  await expect(flow.login()).rejects.toThrow(/missing refresh token/);
});
