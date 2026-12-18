/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import {
  antigravityClient,
  type OAuthClientCredentials,
} from '../oauthClient.js';

export interface AntigravityToken {
  access_token: string;
  refresh_token?: string;
  expiry: number;
  token_type: 'Bearer';
}

export type Registration = OAuthClientCredentials;

const CLIENT: Registration = antigravityClient();

const SCOPES = [
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/experimentsandconfigs',
];

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const CALLBACK_PATH = '/oauth-callback';
const CALLBACK_PORT = 51121;

export function registration(): Registration {
  return CLIENT;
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
  openUrl: (url: string) => Promise<void>,
  signal?: AbortSignal,
): Promise<Grant> {
  const state = random();
  const code_verifier = random();
  const code_challenge = createHash('sha256')
    .update(code_verifier)
    .digest('base64url');
  const server = createServer();
  const close = (): void => {
    server.close();
  };
  try {
    return await new Promise<Grant>((resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), {
        once: true,
      });
      server.once('error', reject);
      server.listen(CALLBACK_PORT, '127.0.0.1', () => {
        if (signal?.aborted) {
          close();
          return;
        }
        const redirect_uri = `http://localhost:${CALLBACK_PORT}${CALLBACK_PATH}`;
        const url = new URL(AUTH_URL);
        url.search = new URLSearchParams({
          client_id,
          redirect_uri,
          response_type: 'code',
          access_type: 'offline',
          prompt: 'consent',
          scope: SCOPES.join(' '),
          state,
          code_challenge_method: 'S256',
          code_challenge,
        }).toString();
        server.on('request', (req, res) => {
          const [path, query] = (req.url ?? '').split('?');
          if (
            req.method !== 'GET' ||
            !req.headers.host?.startsWith('localhost') ||
            path !== CALLBACK_PATH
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
                  ? 'Antigravity: authorization denied'
                  : 'Antigravity: invalid OAuth state',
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

interface Tokens {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  id_token?: string;
}

async function exchange(
  client: Registration,
  grant: Record<string, string>,
  signal?: AbortSignal,
): Promise<Tokens> {
  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ ...client, ...grant }),
  });
  const data: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const reason =
      (data as Record<string, unknown>)?.error === 'invalid_grant'
        ? ': invalid_grant, sign in again'
        : '';
    throw new Error(
      `Antigravity: token exchange failed (${response.status})${reason}`,
    );
  }
  const parsed = data as Tokens;
  if (
    !parsed ||
    typeof parsed.access_token !== 'string' ||
    typeof parsed.expires_in !== 'number' ||
    parsed.expires_in <= 0
  ) {
    throw new Error('Antigravity: invalid token response');
  }
  return parsed;
}

async function rotate(
  client: Registration,
  refreshToken: string,
  signal?: AbortSignal,
): Promise<AntigravityToken> {
  const tokens = await exchange(
    client,
    { grant_type: 'refresh_token', refresh_token: refreshToken },
    signal,
  );
  return {
    access_token: tokens.access_token,
    token_type: 'Bearer',
    expiry: now() + tokens.expires_in,
    refresh_token: tokens.refresh_token ?? refreshToken,
  };
}

export async function signIn(
  openUrl: (url: string) => Promise<void>,
  signal?: AbortSignal,
): Promise<AntigravityToken> {
  const client = registration();
  const grant = await authorize(client.client_id, openUrl, signal);
  const timeout = AbortSignal.timeout(30000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const tokens = await exchange(
    client,
    { grant_type: 'authorization_code', ...grant },
    combined,
  );
  if (!tokens.refresh_token)
    throw new Error('Antigravity: missing refresh token');
  return rotate(client, tokens.refresh_token, combined);
}

export async function refresh(
  token: AntigravityToken,
  signal?: AbortSignal,
): Promise<AntigravityToken> {
  if (!token.refresh_token)
    throw new Error('Antigravity: no refresh token stored');
  const client = registration();
  const timeout = AbortSignal.timeout(30000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  return rotate(client, token.refresh_token, combined);
}

export async function revoke(token: AntigravityToken): Promise<void> {
  if (!token.refresh_token) return;
  const response = await fetch('https://oauth2.googleapis.com/revoke', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token: token.refresh_token }),
  });
  if (!response.ok)
    throw new Error(`Antigravity: revocation failed (${response.status})`);
}
