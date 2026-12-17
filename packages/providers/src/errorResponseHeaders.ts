/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Reads one response header from the shapes real SDK errors expose. Checks,
 * in order:
 *
 * 1. top-level `error.headers` — Anthropic SDK APIError (Fetch `Headers`)
 * 2. `error.response.headers` — OpenAI SDK APIError (Fetch `Headers` or plain)
 * 3. plain header objects at either position
 *
 * `Headers` instances are read via `get()` (case-insensitive); plain objects
 * are probed case-insensitively. Provider errors are external input, so a
 * missing or oddly shaped header container reads as absent.
 */
export function readErrorResponseHeader(
  error: unknown,
  name: string,
): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const candidate = error as {
    headers?: unknown;
    response?: { headers?: unknown };
  };
  const headerObjects = [candidate.headers, candidate.response?.headers];
  for (const headers of headerObjects) {
    const value = readHeader(headers, name);
    if (value !== undefined) return value;
  }
  return undefined;
}

function readHeader(headers: unknown, name: string): string | undefined {
  if (typeof headers !== 'object' || headers === null) return undefined;
  if (typeof (headers as Headers).get === 'function') {
    return (headers as Headers).get(name) ?? undefined;
  }
  const lowerName = name.toLowerCase();
  const entry = Object.entries(headers as Record<string, unknown>).find(
    ([key]) => key.toLowerCase() === lowerName,
  );
  if (entry === undefined) return undefined;
  const value = entry[1];
  return typeof value === 'string' || typeof value === 'number'
    ? String(value)
    : undefined;
}
