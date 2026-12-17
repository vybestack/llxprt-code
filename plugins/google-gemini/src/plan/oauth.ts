/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  type KeyObject,
} from 'node:crypto';
import { createServer } from 'node:http';
import { OAuth2Client } from 'google-auth-library';
import {
  planClient,
  type OAuthClientCredentials as Registration,
} from '../oauthClient.js';

export type PlanToken = {
  access_token: string;
  refresh_token: string;
  expiry: number;
  token_type: 'Bearer';
};
const PLAN_SCOPE =
  'https://www.googleapis.com/auth/generative-language.peruserquota';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const CERTS_URL = 'https://www.googleapis.com/oauth2/v1/certs';
const CALLBACK = '/oauth2callback';
const HOST = '127.0.0.1';

// Google's desktop-app OAuth client, shared with OpenCode under Google's
// permission while LLxprt's own application registration is pending. The
// desktop client secret is not confidential (RFC 8252 section 8.5) because
// PKCE, the loopback redirect and DPoP protect the sign-in.
const SHARED_DESKTOP_CLIENT: Registration = planClient();

export function registration(): Registration {
  return SHARED_DESKTOP_CLIENT;
}

function deadline(ms: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function random(): string {
  return randomBytes(32).toString('base64url');
}

function now(): number {
  return Math.floor(Date.now() / 1000);
}

interface Grant {
  code: string;
  redirect_uri: string;
  code_verifier: string;
}

async function authorize(
  client_id: string,
  nonce: string,
  openUrl: (url: string) => Promise<void>,
  signal: AbortSignal,
): Promise<Grant> {
  signal.throwIfAborted();
  const state = random();
  const code_verifier = random();
  const server = createServer();
  const close = (): void => {
    server.close();
  };
  try {
    return await new Promise<Grant>((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), {
        once: true,
      });
      server.once('error', reject);
      server.listen(0, HOST, () => {
        if (signal.aborted) {
          close();
          return;
        }
        const address = server.address();
        if (!address || typeof address === 'string') {
          reject(new Error('Google plan: no loopback port'));
          return;
        }
        const redirect_uri = `http://${HOST}:${address.port}${CALLBACK}`;
        const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
        url.search = new URLSearchParams({
          client_id,
          redirect_uri,
          response_type: 'code',
          access_type: 'offline',
          prompt: 'consent',
          scope: `openid email profile ${PLAN_SCOPE}`,
          state,
          nonce,
          code_challenge_method: 'S256',
          code_challenge: createHash('sha256')
            .update(code_verifier)
            .digest('base64url'),
        }).toString();
        server.on('request', (req, res) => {
          const [path, query] = (req.url ?? '').split('?');
          if (
            req.method !== 'GET' ||
            req.headers.host !== `${HOST}:${address.port}` ||
            path !== CALLBACK
          ) {
            res.writeHead(404).end();
            return;
          }
          const params = new URLSearchParams(query);
          const code = params.get('code');
          const valid = params.get('state') === state;
          if (!valid || !code || params.has('error')) {
            res.writeHead(400).end('Sign-in rejected. Return to LLxprt.');
            reject(
              new Error(
                valid
                  ? 'Google plan: authorization denied'
                  : 'Google plan: invalid OAuth state',
              ),
            );
            return;
          }
          res
            .writeHead(200, {
              'content-type': 'text/plain',
              'cache-control': 'no-store',
              connection: 'close',
            })
            .end('Return to LLxprt to finish signing in.');
          resolve({ code, redirect_uri, code_verifier });
        });
        void Promise.resolve()
          .then(() => openUrl(url.href))
          .catch(reject);
      });
    });
  } finally {
    close();
  }
}

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function proof(key: KeyObject, nonce?: string): string {
  const jwk = createPublicKey(key).export({ format: 'jwk' });
  const header = encode({ typ: 'dpop+jwt', alg: 'ES256', jwk });
  const payload = encode({
    htu: TOKEN_URL,
    htm: 'POST',
    iat: now(),
    jti: randomUUID(),
    nonce,
  });
  const data = `${header}.${payload}`;
  return `${data}.${sign('sha256', Buffer.from(data), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function isCerts(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every(nonempty);
}

async function verifyIdentity(
  idToken: unknown,
  client: string,
  nonce: string,
  signal: AbortSignal,
): Promise<void> {
  const invalid = new Error('Google plan: invalid ID token');
  if (!nonempty(idToken)) throw invalid;
  const response = await fetch(CERTS_URL, { signal, redirect: 'error' });
  if (!response.ok)
    throw new Error('Google plan: signing certificates unavailable');
  const certs: unknown = await response.json();
  if (!isCerts(certs)) throw invalid;
  const ticket = await new OAuth2Client()
    .verifySignedJwtWithCertsAsync(idToken, certs, client, [
      'accounts.google.com',
      'https://accounts.google.com',
    ])
    .catch(() => {
      throw invalid;
    });
  const payload = ticket.getPayload();
  if (
    !payload ||
    !Number.isFinite(payload.exp) ||
    payload.exp <= now() ||
    !('nonce' in payload) ||
    payload.nonce !== nonce
  )
    throw invalid;
}

interface Tokens {
  access_token: string;
  refresh_token?: string;
  expiry: number;
  id_token?: unknown;
}

async function exchange(
  client: Registration,
  key: KeyObject,
  grant: Record<string, string>,
  signal: AbortSignal,
): Promise<Tokens> {
  signal.throwIfAborted();
  const post = (nonce?: string): Promise<Response> =>
    fetch(TOKEN_URL, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: {
        DPoP: proof(key, nonce),
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ ...client, ...grant }),
    });
  const initial = await post();
  const nonce = initial.headers.get('DPoP-Nonce');
  const first: unknown = await initial.json().catch(() => undefined);
  signal.throwIfAborted();
  const challenge =
    (initial.status === 400 || initial.status === 401) &&
    (!isRecord(first) || !first.error || first.error === 'use_dpop_nonce');
  const response = nonce && challenge ? await post(nonce) : initial;
  const data: unknown =
    response === initial ? first : await response.json().catch(() => undefined);
  signal.throwIfAborted();
  if (!response.ok) {
    const reason =
      isRecord(data) && data.error === 'invalid_grant'
        ? ': invalid_grant, sign in again'
        : '';
    throw new Error(
      `Google plan: token exchange failed (${response.status})${reason}`,
    );
  }
  if (
    !isRecord(data) ||
    data.token_type !== 'Bearer' ||
    !nonempty(data.access_token) ||
    typeof data.expires_in !== 'number' ||
    !Number.isSafeInteger(data.expires_in) ||
    data.expires_in <= 0 ||
    (data.refresh_token !== undefined && !nonempty(data.refresh_token))
  )
    throw new Error('Google plan: invalid token response');
  if (
    (grant.grant_type === 'authorization_code' || data.scope !== undefined) &&
    (!nonempty(data.scope) || !data.scope.split(/\s+/).includes(PLAN_SCOPE))
  )
    throw new Error('Google plan: missing plan scope');
  return {
    access_token: data.access_token,
    expiry: now() + data.expires_in,
    refresh_token: data.refresh_token,
    id_token: data.id_token,
  };
}

async function rotate(
  client: Registration,
  key: KeyObject,
  refreshToken: string,
  signal: AbortSignal,
): Promise<PlanToken> {
  const tokens = await exchange(
    client,
    key,
    { grant_type: 'refresh_token', refresh_token: refreshToken },
    signal,
  );
  const state = {
    client: client.client_id,
    refresh: tokens.refresh_token ?? refreshToken,
    key: key.export({ type: 'pkcs8', format: 'der' }).toString('base64url'),
  };
  return {
    access_token: tokens.access_token,
    token_type: 'Bearer',
    expiry: tokens.expiry,
    refresh_token: encode(state),
  };
}

export async function signIn(
  openUrl: (url: string) => Promise<void>,
  signal?: AbortSignal,
): Promise<PlanToken> {
  const client = registration();
  const nonce = random();
  const grant = await authorize(
    client.client_id,
    nonce,
    openUrl,
    deadline(300000, signal),
  );
  const { privateKey } = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const timeout = deadline(30000, signal);
  const tokens = await exchange(
    client,
    privateKey,
    { grant_type: 'authorization_code', ...grant },
    timeout,
  );
  if (!tokens.refresh_token)
    throw new Error('Google plan: missing refresh token');
  await verifyIdentity(tokens.id_token, client.client_id, nonce, timeout);
  return rotate(client, privateKey, tokens.refresh_token, timeout);
}

function restore(
  token: PlanToken,
  client: Registration,
): { key: KeyObject; refreshToken: string } {
  const invalid = new Error('Google plan: invalid stored credential');
  try {
    const state: unknown = JSON.parse(
      Buffer.from(token.refresh_token, 'base64url').toString('utf8'),
    );
    if (
      !isRecord(state) ||
      state.client !== client.client_id ||
      !nonempty(state.refresh) ||
      !nonempty(state.key)
    )
      throw invalid;
    const key = createPrivateKey({
      key: Buffer.from(state.key, 'base64url'),
      format: 'der',
      type: 'pkcs8',
    });
    if (
      key.asymmetricKeyType !== 'ec' ||
      key.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
    )
      throw invalid;
    return { key, refreshToken: state.refresh };
  } catch {
    throw invalid;
  }
}

export async function refresh(
  token: PlanToken,
  signal?: AbortSignal,
): Promise<PlanToken> {
  const client = registration();
  const { key, refreshToken } = restore(token, client);
  return rotate(client, key, refreshToken, deadline(30000, signal));
}

export async function revoke(token: PlanToken): Promise<void> {
  const { refreshToken } = restore(token, registration());
  const response = await fetch('https://oauth2.googleapis.com/revoke', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token: refreshToken }),
  });
  if (!response.ok)
    throw new Error(`Google plan: revocation failed (${response.status})`);
}
