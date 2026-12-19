import type { NetworkFetch } from '@vybestack/llxprt-code-core/utils/fetch.js';
/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod';
import { DebugLogger } from '@vybestack/llxprt-code-core/debug/index.js';

const logger = new DebugLogger('llxprt:antigravity:usage');

/**
 * Schema for one quota bucket in the Antigravity quota summary.
 * Only id / remainingFraction / resetTime are relied on; other fields from
 * the endpoint vary and pass through untouched.
 */
export const AntigravityQuotaBucketSchema = z
  .object({
    id: z.string().describe('Bucket id (e.g. gemini-5h, gemini-weekly)'),
    remainingFraction: z
      .number()
      .nullable()
      .optional()
      .describe('Remaining quota as a 0..1 fraction, absent when unknown'),
    resetTime: z
      .string()
      .nullable()
      .optional()
      .describe('ISO 8601 reset timestamp, absent when unknown'),
  })
  .passthrough();

/**
 * Schema for one group in the Antigravity quota summary.
 */
export const AntigravityQuotaGroupSchema = z
  .object({
    buckets: z.array(AntigravityQuotaBucketSchema).default([]),
  })
  .passthrough();

/**
 * Schema for the Antigravity quota summary response from
 * v1internal:retrieveUserQuotaSummary. Uses passthrough() to tolerate the
 * extra fields the endpoint returns.
 */
export const AntigravityQuotaSummarySchema = z
  .object({
    groups: z.array(AntigravityQuotaGroupSchema).optional(),
  })
  .passthrough();

/**
 * Antigravity quota information from the quota summary endpoint.
 */
export type AntigravityQuotaSummary = z.infer<
  typeof AntigravityQuotaSummarySchema
>;

const DAILY_HOST = 'https://daily-cloudcode-pa.googleapis.com';
const LOAD_CODE_ASSIST_ENDPOINT = `${DAILY_HOST}/v1internal:loadCodeAssist`;
const RETRIEVE_QUOTA_SUMMARY_ENDPOINT = `${DAILY_HOST}/v1internal:retrieveUserQuotaSummary`;

/**
 * The Antigravity CLI user agent. The quota endpoints reject generic
 * user agents with 403, so both calls must present this exact value.
 */
export const ANTIGRAVITY_USER_AGENT =
  'antigravity/cli/1.5.8 (aidev_client; os_type=darwin; arch=arm64; cl=1020628950; auth_method=consumer)';

/**
 * Known bucket ids and their display labels, in display order.
 */
const KNOWN_BUCKET_LABELS: ReadonlyArray<readonly [string, string]> = [
  ['gemini-5h', 'Gemini 5-hour'],
  ['gemini-weekly', 'Gemini Weekly'],
  ['3p-5h', 'Claude/GPT 5-hour'],
  ['3p-weekly', 'Claude/GPT Weekly'],
];

function antigravityHeaders(accessToken: string): Record<string, string> {
  return {
    authorization: `Bearer ${accessToken}`,
    'content-type': 'application/json',
    'user-agent': ANTIGRAVITY_USER_AGENT,
    accept: 'application/json',
  };
}

async function postJson(
  requestFetch: NetworkFetch,
  endpoint: string,
  accessToken: string,
  body: unknown,
): Promise<unknown> {
  const response = await requestFetch(endpoint, {
    method: 'POST',
    redirect: 'error',
    headers: antigravityHeaders(accessToken),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    logger.debug(
      () => `Antigravity endpoint ${endpoint} returned ${response.status}`,
    );
    return null;
  }
  return response.json();
}

/**
 * Fetch Antigravity quota information for an authenticated account.
 * Resolves the companion project via loadCodeAssist (never onboards), then
 * fetches the quota summary for that project.
 *
 * @param requestFetch - Fetch implementation to use
 * @param accessToken - OAuth access token from google-antigravity auth
 * @returns Quota summary if available, null on any failure
 */
export async function fetchAntigravityUsage(
  requestFetch: NetworkFetch,
  accessToken: string,
): Promise<AntigravityQuotaSummary | null> {
  if (!accessToken || typeof accessToken !== 'string') {
    logger.debug(() => 'Invalid access token provided');
    return null;
  }

  try {
    const projectData: unknown = await postJson(
      requestFetch,
      LOAD_CODE_ASSIST_ENDPOINT,
      accessToken,
      {
        metadata: { ideType: 'ANTIGRAVITY' },
      },
    );
    const project =
      typeof projectData === 'object' &&
      projectData !== null &&
      typeof (projectData as Record<string, unknown>)[
        'cloudaicompanionProject'
      ] === 'string'
        ? (projectData as Record<string, unknown>)['cloudaicompanionProject']
        : undefined;
    if (typeof project !== 'string' || project === '') {
      logger.debug(() => 'No cloudaicompanionProject available; quota unknown');
      return null;
    }

    const summaryData: unknown = await postJson(
      requestFetch,
      RETRIEVE_QUOTA_SUMMARY_ENDPOINT,
      accessToken,
      { project },
    );
    if (summaryData === null) {
      return null;
    }

    const parsed = AntigravityQuotaSummarySchema.safeParse(summaryData);
    if (!parsed.success) {
      logger.debug(
        () => `Failed to parse quota summary: ${JSON.stringify(parsed.error)}`,
      );
      return null;
    }

    logger.debug(
      () => `Fetched Antigravity quota summary: ${JSON.stringify(parsed.data)}`,
    );
    return parsed.data;
  } catch (error) {
    logger.debug(
      () =>
        `Error fetching Antigravity usage info: ${
          error instanceof Error ? error.message : String(error)
        }`,
    );
    return null;
  }
}

function relativeResetTime(resetTime: string | null | undefined): string {
  const resetDate = resetTime ? new Date(resetTime) : null;
  if (!resetDate || Number.isNaN(resetDate.getTime())) {
    return '';
  }
  const diffMs = resetDate.getTime() - new Date().getTime();
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMins / 60);
  if (diffHours > 0) {
    return ` (resets in ${diffHours}h ${diffMins % 60}m)`;
  }
  if (diffMins > 0) {
    return ` (resets in ${diffMins}m)`;
  }
  return ' (resets soon)';
}

function formatBucket(
  label: string,
  remainingFraction: number,
  resetTime: string | null | undefined,
): string {
  const usedPercent = Math.round(
    (1 - Math.min(1, Math.max(0, remainingFraction))) * 100,
  );
  return `  ${label}: ${usedPercent}% used${relativeResetTime(resetTime)}`;
}

/**
 * Format Antigravity quota information for display.
 * Buckets without a usable remainingFraction are dropped (never shown as
 * 0% or 100% for missing data). Known buckets render in the fixed order
 * above; unknown bucket ids render from the raw id afterwards.
 */
export function formatAntigravityUsage(
  summary: AntigravityQuotaSummary,
): string[] {
  const remaining = new Map<
    string,
    { remainingFraction: number; resetTime: string | null | undefined }
  >();
  for (const group of summary.groups ?? []) {
    for (const bucket of group.buckets) {
      if (
        typeof bucket.remainingFraction === 'number' &&
        !Number.isNaN(bucket.remainingFraction) &&
        !remaining.has(bucket.id)
      ) {
        remaining.set(bucket.id, {
          remainingFraction: bucket.remainingFraction,
          resetTime: bucket.resetTime,
        });
      }
    }
  }

  const lines: string[] = [];
  for (const [id, label] of KNOWN_BUCKET_LABELS) {
    const bucket = remaining.get(id);
    if (bucket) {
      lines.push(
        formatBucket(label, bucket.remainingFraction, bucket.resetTime),
      );
    }
  }
  for (const [id, bucket] of remaining) {
    if (!KNOWN_BUCKET_LABELS.some(([knownId]) => knownId === id)) {
      lines.push(formatBucket(id, bucket.remainingFraction, bucket.resetTime));
    }
  }
  return lines;
}
