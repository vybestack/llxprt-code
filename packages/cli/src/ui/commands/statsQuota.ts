/**
 * @license
 * Copyright 2025 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  type DetectProviderQuotaOperation,
  type GetActiveProviderNameOperation,
  type GetEphemeralSettingOperation,
} from '../contexts/RuntimeContext.js';

import type { NetworkFetch } from '@vybestack/llxprt-code-core';

import type { OAuthControl } from '../contexts/OAuthControlContext.js';
import { DebugLogger } from '@vybestack/llxprt-code-telemetry';
import {
  AntigravityQuotaSummarySchema,
  CodexUsageInfoSchema,
  detectApiKeyProvider,
  detectApiKeyProviderFromName,
  fetchApiKeyQuota,
  formatAllUsagePeriods,
  formatAntigravityUsage,
  formatCodexUsage,
} from '@vybestack/llxprt-code-providers';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

const logger = new DebugLogger('llxprt:cli:stats');

/**
 * The single user-facing "no quota" sentence shared by /quota and
 * /stats quota so the two commands cannot drift as providers are added.
 */
export const NO_QUOTA_SUPPORTED_PROVIDERS =
  'No quota information available. Supported providers: Claude Code (OAuth), Codex (OAuth), Google Antigravity (OAuth), Z.ai, Synthetic, Chutes, Kimi.';

export type UsageMap = Map<string, Record<string, unknown>>;

/** Sort bucket names with 'default' first, then lexicographic. */
export function defaultFirstSort(a: string, b: string): number {
  if (a === 'default') {
    return -1;
  }
  if (b === 'default') {
    return 1;
  }
  return a.localeCompare(b);
}

/**
 * Read API key from a keyfile path, handling tilde expansion
 */
async function readKeyFile(filePath: string): Promise<string | null> {
  try {
    const expandedPath = filePath.startsWith('~')
      ? path.join(os.homedir(), filePath.slice(1))
      : filePath;

    const resolvedPath = path.isAbsolute(expandedPath)
      ? expandedPath
      : path.resolve(process.cwd(), expandedPath);

    const content = await fs.readFile(resolvedPath, 'utf-8');
    const key = content.trim();
    return key === '' ? null : key;
  } catch {
    return null;
  }
}

/**
 * Resolve the API key for the current profile.
 * Checks ephemeral settings for auth-keyfile first, then falls back to auth-key.
 */
async function resolveApiKey(
  readSetting: GetEphemeralSettingOperation,
): Promise<string | null> {
  const keyfilePath = readSetting('auth-keyfile');
  if (typeof keyfilePath === 'string' && keyfilePath.trim() !== '') {
    const key = await readKeyFile(keyfilePath.trim());
    if (key) {
      return key;
    }
  }

  const authKey = readSetting('auth-key');
  if (typeof authKey === 'string' && authKey.trim() !== '') {
    return authKey.trim();
  }

  return null;
}

/**
 * Attempt to fetch quota for the current profile's API-key-based provider.
 * Returns null if the profile doesn't use a supported API-key provider.
 */
async function fetchApiKeyProviderQuota(
  readSetting: GetEphemeralSettingOperation,
  readProvider: GetActiveProviderNameOperation,
  detectQuota: DetectProviderQuotaOperation,
  requestFetch: NetworkFetch,
): Promise<{ provider: string; lines: string[] } | null> {
  let provider: 'zai' | 'synthetic' | 'chutes' | 'kimi' | null = null;
  let baseUrlForFetch: string | undefined;
  const activeProviderName = readProvider();

  // Strategy 1: Check ephemeral base-url setting (highest priority)
  const ephemeralBaseUrl = readSetting('base-url');
  if (typeof ephemeralBaseUrl === 'string') {
    provider = detectApiKeyProvider(ephemeralBaseUrl);
    if (provider) {
      baseUrlForFetch = ephemeralBaseUrl;
      logger.debug(() => `Detected ${provider} from ephemeral base-url`);
    }
  }

  // Strategy 2 & 3: If not found, try provider config base URLs
  if (!provider && activeProviderName) {
    const result = detectQuota(activeProviderName);
    if (result) {
      provider = result.provider as
        | 'zai'
        | 'synthetic'
        | 'chutes'
        | 'kimi'
        | null;
      baseUrlForFetch = result.baseUrl;
    }
  }

  // Strategy 4: If still not found, try active provider name (fallback only)
  if (!provider && activeProviderName) {
    provider = detectApiKeyProviderFromName(activeProviderName);
    if (provider) {
      logger.debug(() => `Detected ${provider} from active provider name`);
    }
  }

  if (!provider) {
    return null;
  }

  const apiKey = await resolveApiKey(readSetting);
  if (!apiKey) {
    logger.debug(
      () => `Detected ${provider} provider but no API key available`,
    );
    return null;
  }

  return fetchApiKeyQuota(requestFetch, provider, apiKey, baseUrlForFetch);
}

function appendBucketLines(
  bucket: string,
  lines: string[],
  usageMap: UsageMap,
  target: string[],
): void {
  if (lines.length === 0) {
    return;
  }
  if (usageMap.size > 1) {
    target.push(`### Bucket: ${bucket}\n`);
  }
  target.push(...lines);
  target.push('');
}

function formatAnthropicLines(anthropicUsageInfo: UsageMap): string[] {
  if (anthropicUsageInfo.size === 0) {
    return [];
  }
  const anthropicLines: string[] = [];
  const sortedBuckets = Array.from(anthropicUsageInfo.keys()).sort(
    defaultFirstSort,
  );
  for (const bucket of sortedBuckets) {
    const usageInfo = anthropicUsageInfo.get(bucket);
    if (usageInfo === undefined) {
      continue;
    }
    const lines = formatAllUsagePeriods(usageInfo);
    appendBucketLines(bucket, lines, anthropicUsageInfo, anthropicLines);
  }
  if (anthropicLines[anthropicLines.length - 1] === '') {
    anthropicLines.pop();
  }
  return anthropicLines;
}

/**
 * Format one provider's bucket map into display lines, parameterized by the
 * provider's usage schema parse and line formatter so every OAuth provider
 * shares one bucket-sorting / bucket-header / trailing-blank implementation.
 */
function formatProviderUsageLines<T>(
  providerLabel: string,
  usageInfo: UsageMap,
  parse: (
    value: Record<string, unknown>,
  ) => { success: true; data: T } | { success: false; error: unknown },
  format: (data: T) => string[],
): string[] {
  if (usageInfo.size === 0) {
    return [];
  }
  const appendBucket = (
    bucket: string,
    bucketInfo: Record<string, unknown>,
  ) => {
    const parsed = parse(bucketInfo);
    if (!parsed.success) {
      logger.warn(
        `Invalid ${providerLabel} usage info for bucket ${bucket}:`,
        parsed.error,
      );
      return;
    }
    const lines = format(parsed.data);
    if (lines.length > 0) {
      appendBucketLines(bucket, lines, usageInfo, providerLines);
    }
  };
  const providerLines: string[] = [];
  const sortedBuckets = Array.from(usageInfo.keys()).sort(defaultFirstSort);
  for (const bucket of sortedBuckets) {
    const bucketInfo = usageInfo.get(bucket);
    if (bucketInfo !== undefined) {
      appendBucket(bucket, bucketInfo);
    }
  }
  if (providerLines[providerLines.length - 1] === '') {
    providerLines.pop();
  }
  return providerLines;
}

async function fetchOAuthQuotaLines(
  readAnthropic: OAuthControl['getAllAnthropicUsageInfo'],
  readCodex: OAuthControl['getAllCodexUsageInfo'],
  readAntigravity: OAuthControl['getAllAntigravityUsageInfo'],
  requestFetch: NetworkFetch,
): Promise<string[]> {
  const output: string[] = [];

  // Each reader is invoked inside its own async boundary so a reader that
  // throws synchronously is captured as a rejected result instead of
  // aborting the array literal before Promise.allSettled can isolate it.
  const [anthropicResult, codexResult, antigravityResult] =
    await Promise.allSettled([
      (async () => readAnthropic(requestFetch))(),
      (async () => readCodex(requestFetch))(),
      (async () => readAntigravity(requestFetch))(),
    ]);

  if (anthropicResult.status === 'rejected') {
    logger.warn(
      'Failed to fetch Anthropic usage info:',
      anthropicResult.reason,
    );
  }
  if (codexResult.status === 'rejected') {
    logger.warn('Failed to fetch Codex usage info:', codexResult.reason);
  }
  if (antigravityResult.status === 'rejected') {
    logger.warn(
      'Failed to fetch Antigravity usage info:',
      antigravityResult.reason,
    );
  }

  const anthropicUsageInfo: UsageMap =
    anthropicResult.status === 'fulfilled'
      ? anthropicResult.value
      : new Map<string, Record<string, unknown>>();
  const codexUsageInfo: UsageMap =
    codexResult.status === 'fulfilled'
      ? codexResult.value
      : new Map<string, Record<string, unknown>>();
  const antigravityUsageInfo: UsageMap =
    antigravityResult.status === 'fulfilled'
      ? antigravityResult.value
      : new Map<string, Record<string, unknown>>();

  const anthropicLines = formatAnthropicLines(anthropicUsageInfo);
  if (anthropicLines.length > 0) {
    output.push('## Claude Code Quota Information\n');
    output.push(...anthropicLines);
  }

  const codexLines = formatProviderUsageLines(
    'Codex',
    codexUsageInfo,
    (value) => CodexUsageInfoSchema.safeParse(value),
    formatCodexUsage,
  );
  if (codexLines.length > 0) {
    if (output.length > 0) {
      output.push('');
    }
    output.push('## Codex Quota Information\n');
    output.push(...codexLines);
  }

  const antigravityLines = formatProviderUsageLines(
    'Antigravity',
    antigravityUsageInfo,
    (value) => AntigravityQuotaSummarySchema.safeParse(value),
    formatAntigravityUsage,
  );
  if (antigravityLines.length > 0) {
    if (output.length > 0) {
      output.push('');
    }
    output.push('## Google Antigravity Quota Information\n');
    output.push(...antigravityLines);
  }

  return output;
}

/**
 * Fetch all available quota information for the default stats view.
 * Returns formatted lines ready for display, or empty array if no quota available.
 */
export async function fetchAllQuotaInfo(
  readSetting: GetEphemeralSettingOperation,
  readProvider: GetActiveProviderNameOperation,
  detectQuota: DetectProviderQuotaOperation,
  requestFetch: NetworkFetch,
  isOAuthAvailable: OAuthControl['isAvailable'],
  readAnthropic: OAuthControl['getAllAnthropicUsageInfo'],
  readCodex: OAuthControl['getAllCodexUsageInfo'],
  readAntigravity: OAuthControl['getAllAntigravityUsageInfo'],
): Promise<string[]> {
  const output: string[] = [];

  try {
    if (isOAuthAvailable()) {
      const oauthLines = await fetchOAuthQuotaLines(
        readAnthropic,
        readCodex,
        readAntigravity,
        requestFetch,
      );
      output.push(...oauthLines);
    }

    const apiKeyQuotaResult = await fetchApiKeyProviderQuota(
      readSetting,
      readProvider,
      detectQuota,
      requestFetch,
    );
    if (apiKeyQuotaResult) {
      if (output.length > 0) {
        output.push('');
      }
      output.push(`## ${apiKeyQuotaResult.provider} Quota Information\n`);
      output.push(...apiKeyQuotaResult.lines);
    }
  } catch (error) {
    logger.warn(
      'Error fetching quota info for default stats view:',
      error instanceof Error ? error.message : String(error),
    );
  }

  return output;
}
