/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';
import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { FatalSandboxError } from '@vybestack/llxprt-code-core';
import {
  DEFAULT_SANDBOX_PROXY_URL,
  awaitSandboxProxyReady,
  resolveSandboxProxyPort,
  resolveSandboxProxyUrl,
} from './sandbox-network-proxy.js';

describe('resolveSandboxProxyUrl', () => {
  it('falls back to the documented default when nothing configures a proxy', () => {
    expect(resolveSandboxProxyUrl({})).toBe('http://localhost:8877');
  });

  it.each([
    ['HTTPS_PROXY', 'http://localhost:1111'],
    ['https_proxy', 'http://localhost:2222'],
    ['HTTP_PROXY', 'http://localhost:3333'],
    ['http_proxy', 'http://localhost:4444'],
  ])('reads the proxy endpoint from %s', (key, url) => {
    expect(resolveSandboxProxyUrl({ [key]: url })).toBe(url);
  });

  it('prefers HTTPS_PROXY over every later candidate', () => {
    expect(
      resolveSandboxProxyUrl({
        HTTPS_PROXY: 'http://localhost:1111',
        https_proxy: 'http://localhost:2222',
        HTTP_PROXY: 'http://localhost:3333',
        http_proxy: 'http://localhost:4444',
      }),
    ).toBe('http://localhost:1111');
  });

  it('skips an empty candidate and reads the next one', () => {
    expect(
      resolveSandboxProxyUrl({
        HTTPS_PROXY: '',
        https_proxy: '',
        HTTP_PROXY: 'http://localhost:4444',
      }),
    ).toBe('http://localhost:4444');
  });
});

describe('resolveSandboxProxyPort', () => {
  it('resolves the default endpoint to the documented sandbox proxy port', () => {
    expect(resolveSandboxProxyPort(DEFAULT_SANDBOX_PROXY_URL)).toBe(8877);
  });

  it('reads the explicit port of a configured endpoint', () => {
    expect(resolveSandboxProxyPort('http://127.0.0.1:49213')).toBe(49213);
  });

  it.each([
    ['http://localhost', 80],
    ['https://localhost', 443],
  ])('derives the scheme default port for %s', (url, port) => {
    expect(resolveSandboxProxyPort(url)).toBe(port);
  });

  it('rejects an endpoint that is not a URL', () => {
    expect(() => resolveSandboxProxyPort('localhost:8877')).toThrow(
      FatalSandboxError,
    );
  });

  it.each([
    'http://proxy-user:proxy-secret@localhost:invalid',
    'socks5://proxy-user:proxy-secret@localhost',
  ])(
    'reports invalid configuration without exposing credentials (%#)',
    (url) => {
      expect(() => resolveSandboxProxyPort(url)).toThrow(
        /^(?!.*(?:proxy-user|proxy-secret)).*Set HTTPS_PROXY or HTTP_PROXY/,
      );
    },
  );

  it('rejects a scheme that carries no default port', () => {
    expect(() => resolveSandboxProxyPort('socks5://localhost')).toThrow(
      FatalSandboxError,
    );
  });
});

async function withHttpServer(
  listener: RequestListener,
  run: (url: URL) => Promise<void>,
): Promise<void> {
  const server = createServer(listener).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('Expected an HTTP server listening on a TCP port');
    }
    await run(new URL(`http://127.0.0.1:${address.port}`));
  } finally {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
}

describe('awaitSandboxProxyReady', () => {
  it('counts a valid HTTP error response as ready', async () => {
    await withHttpServer(
      (_request, response) => {
        response.writeHead(404);
        response.end('not found');
      },
      async (url) => {
        await expect(
          awaitSandboxProxyReady(url.href, 3000),
        ).resolves.toBeUndefined();
      },
    );
  });

  it('backs off after a dropped connection and succeeds on the next response', async () => {
    let firstRequestAt: number | undefined;
    await withHttpServer(
      (request, response) => {
        if (firstRequestAt === undefined) {
          firstRequestAt = performance.now();
          request.socket.destroy();
        } else {
          response.end('ready');
        }
      },
      async (url) => {
        await expect(
          awaitSandboxProxyReady(url.href, 3000),
        ).resolves.toBeUndefined();
        expect(
          performance.now() - (firstRequestAt ?? Infinity),
        ).toBeGreaterThanOrEqual(200);
      },
    );
  });

  it('rejects within a subsecond budget when the endpoint accepts but never responds', async () => {
    let receivedRequest = false;
    await withHttpServer(
      () => {
        receivedRequest = true;
      },
      async (url) => {
        url.username = 'proxy-user';
        url.password = 'proxy-secret';
        await expect(
          Promise.race([
            awaitSandboxProxyReady(url.href, 200),
            delay(700, 'Readiness exceeded the 700ms test bound', {
              ref: false,
            }),
          ]),
        ).rejects.toThrow(
          /^(?!.*(?:proxy-user|proxy-secret)).*did not become ready within 200ms/,
        );
        expect(receivedRequest).toBe(true);
      },
    );
  });

  it.skipIf(process.platform === 'win32')(
    'reports unavailable curl promptly without exposing credentials',
    async () => {
      const originalPath = process.env.PATH;
      process.env.PATH = '/llxprt-test-no-executables';
      try {
        await expect(
          Promise.race([
            awaitSandboxProxyReady(
              'http://proxy-user:proxy-secret@127.0.0.1:1',
              3000,
            ),
            delay(700, 'Missing curl was not reported promptly', {
              ref: false,
            }),
          ]),
        ).rejects.toThrow(
          /^(?!.*(?:proxy-user|proxy-secret)).*could not run curl/i,
        );
      } finally {
        if (originalPath === undefined) {
          delete process.env.PATH;
        } else {
          process.env.PATH = originalPath;
        }
      }
    },
  );
});
