/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Resolution of the sandbox network proxy endpoint (#3501).
 *
 * The network proxy (`LLXPRT_SANDBOX_PROXY_COMMAND`, unrelated to the
 * credential proxy) is configured through the standard proxy environment
 * variables. Every consumer of that endpoint — the host readiness probe, the
 * published sidecar port, and the proxy variables handed to the sandboxed
 * child — must agree on one URL and one port, so they all read it from here
 * instead of repeating a hard-coded default.
 */

import { execFile } from 'node:child_process';
import { devNull } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { FatalSandboxError } from '@vybestack/llxprt-code-core';

const execFileAsync = promisify(execFile);

/** Endpoint used when no proxy environment variable configures one. */
export const DEFAULT_SANDBOX_PROXY_URL = 'http://localhost:8877';

const PROXY_URL_ENV_KEYS = [
  'HTTPS_PROXY',
  'https_proxy',
  'HTTP_PROXY',
  'http_proxy',
] as const;

export function resolveSandboxProxyUrl(env: NodeJS.ProcessEnv): string {
  const configured = PROXY_URL_ENV_KEYS.map((key) => env[key]).find(
    (value): value is string => value !== undefined && value !== '',
  );
  return configured ?? DEFAULT_SANDBOX_PROXY_URL;
}

function schemeDefaultPort(protocol: string): number | undefined {
  if (protocol === 'http:') return 80;
  if (protocol === 'https:') return 443;
  return undefined;
}

/**
 * The port the sandbox proxy is reachable on. The host publishes it for the
 * sidecar container and probes it for readiness, so an endpoint whose port
 * cannot be determined is a fatal misconfiguration rather than a value to
 * guess at.
 */
export function resolveSandboxProxyPort(proxyUrl: string): number {
  let parsed: URL;
  try {
    parsed = new URL(proxyUrl);
  } catch {
    throw new FatalSandboxError(
      `Sandbox proxy endpoint is not a valid URL. Set ` +
        `HTTPS_PROXY or HTTP_PROXY to an absolute URL such as ` +
        `${DEFAULT_SANDBOX_PROXY_URL}.`,
    );
  }
  if (parsed.port !== '') return Number(parsed.port);
  const schemePort = schemeDefaultPort(parsed.protocol);
  if (schemePort === undefined) {
    throw new FatalSandboxError(
      `Sandbox proxy endpoint has no port and its scheme ` +
        `'${parsed.protocol}' has no default port. Set HTTPS_PROXY or ` +
        `HTTP_PROXY to an absolute URL such as ${DEFAULT_SANDBOX_PROXY_URL}.`,
    );
  }
  return schemePort;
}

const PROXY_READY_POLL_INTERVAL_MS = 250;

async function probeProxyEndpoint(
  proxyUrl: string,
  timeoutMs: number,
): Promise<boolean> {
  try {
    await execFileAsync('curl', ['-s', '--output', devNull, '--', proxyUrl], {
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
    });
    return true;
  } catch (error) {
    if (error instanceof Error) {
      const curlFailed = 'code' in error && typeof error.code === 'number';
      const probeExpired = 'killed' in error && error.killed === true;
      if (curlFailed || probeExpired) {
        return false;
      }
    }
    throw new Error('Sandbox proxy readiness probe could not run curl');
  }
}

export async function awaitSandboxProxyReady(
  proxyUrl: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const remainingMs = Math.floor(deadline - performance.now());
    if (!(remainingMs > 0)) break;
    if (
      (await probeProxyEndpoint(proxyUrl, remainingMs)) &&
      performance.now() < deadline
    ) {
      return;
    }
    const retryDelayMs = Math.min(
      PROXY_READY_POLL_INTERVAL_MS,
      Math.floor(deadline - performance.now()),
    );
    if (retryDelayMs > 0) await delay(retryDelayMs);
  }
  throw new Error(
    `Sandbox proxy endpoint did not become ready within ${timeoutMs}ms`,
  );
}
