/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'bun:test';
import type { RoutingRequestSnapshot } from '@vybestack/llxprt-code-core';
import { registerDiagnosticsCommand } from '../../__tests__/diagnostics-command-test-owner.js';
import {
  setupDiagnosticsTest,
  teardownDiagnosticsTest,
} from './__tests__/diagnosticsCommand-test-helpers.js';

interface RecordedRequest extends RoutingRequestSnapshot {
  readonly untrustedError: string;
  readonly lockPath: string;
  readonly bucketName: string;
}

const sensitiveValues = [
  'ACCESS_TOKEN_SENTINEL_4149',
  'TOKEN_FINGERPRINT_SENTINEL_4149',
  'ACCOUNT_ID_SENTINEL_4149',
  'BUCKET_NAME_SENTINEL_4149',
  'BROWSER_PATH_SENTINEL_4149',
  'LOCK_PATH_SENTINEL_4149',
  'HEADER_SENTINEL_4149',
  'PROMPT_SENTINEL_4149',
  'PROVIDER_ERROR_SENTINEL_4149',
  'OWNER_ID_SENTINEL_4149',
] as const;

function recordedRequests(): readonly RecordedRequest[] {
  return [
    {
      revision: 'rev-4',
      startReason: 'fresh-request',
      policy: 'failover',
      outcome: 'served',
      attempts: [],
      actualSends: 0,
      budgetLimit: 4,
      rotationVisits: 0,
      omittedAttempts: 0,
      untrustedError: sensitiveValues[8],
      lockPath: sensitiveValues[5],
      bucketName: sensitiveValues[3],
    },
    {
      revision: 'rev-4',
      startReason: 'fresh-request',
      policy: 'failover',
      outcome: 'served',
      attempts: [
        {
          memberOrdinal: 1,
          bucketOrdinal: null,
          phase: 'preflight',
          result: 'health-skip',
          sent: false,
          committed: false,
        },
      ],
      actualSends: 0,
      budgetLimit: 4,
      rotationVisits: 1,
      omittedAttempts: 0,
      untrustedError: sensitiveValues[8],
      lockPath: sensitiveValues[5],
      bucketName: sensitiveValues[3],
    },
    {
      revision: 'rev-4',
      startReason: 'fresh-request',
      policy: 'failover',
      outcome: 'credential-missing',
      attempts: [
        {
          memberOrdinal: 1,
          bucketOrdinal: 1,
          phase: 'credential',
          result: 'no-token',
          sent: false,
          committed: false,
        },
      ],
      actualSends: 0,
      budgetLimit: 4,
      rotationVisits: 1,
      omittedAttempts: 0,
      untrustedError: sensitiveValues[0],
      lockPath: sensitiveValues[5],
      bucketName: sensitiveValues[3],
    },
    {
      revision: 'rev-5',
      startReason: 'fresh-request',
      policy: 'failover',
      outcome: 'served',
      attempts: [
        {
          memberOrdinal: 1,
          bucketOrdinal: 1,
          phase: 'dispatch',
          result: 'provider-rejected',
          sent: true,
          committed: false,
        },
        {
          memberOrdinal: 1,
          bucketOrdinal: 2,
          phase: 'dispatch',
          result: 'served',
          sent: true,
          committed: false,
        },
      ],
      actualSends: 2,
      budgetLimit: 4,
      rotationVisits: 2,
      omittedAttempts: 0,
      untrustedError: sensitiveValues[8],
      lockPath: sensitiveValues[5],
      bucketName: sensitiveValues[3],
    },
    {
      revision: 'rev-5',
      startReason: 'fresh-request',
      policy: 'round-robin',
      outcome: 'budget-stop',
      attempts: [
        {
          memberOrdinal: 1,
          bucketOrdinal: 1,
          phase: 'dispatch',
          result: 'provider-rejected',
          sent: true,
          committed: false,
        },
        {
          memberOrdinal: 1,
          bucketOrdinal: 2,
          phase: 'budget',
          result: 'unvisited',
          sent: false,
          committed: false,
        },
      ],
      actualSends: 1,
      budgetLimit: 1,
      rotationVisits: 1,
      omittedAttempts: 0,
      untrustedError: sensitiveValues[8],
      lockPath: sensitiveValues[5],
      bucketName: sensitiveValues[3],
    },
    {
      revision: 'rev-6',
      startReason: 'fresh-request',
      policy: 'failover',
      outcome: 'provider-rejected',
      attempts: [
        {
          memberOrdinal: 1,
          bucketOrdinal: 1,
          phase: 'committed',
          result: 'provider-rejected',
          sent: true,
          committed: true,
        },
      ],
      actualSends: 1,
      budgetLimit: 4,
      rotationVisits: 1,
      omittedAttempts: 0,
      untrustedError: sensitiveValues[8],
      lockPath: sensitiveValues[5],
      bucketName: sensitiveValues[3],
    },
  ];
}

async function renderDiagnostics(
  requests: readonly RecordedRequest[],
): Promise<string> {
  const fixture = setupDiagnosticsTest();
  try {
    const context = fixture.mockContext;
    const runtimeApi = Object.assign(context.runtimeApi, {
      getRuntimeDiagnosticsSnapshot: () =>
        Object.assign(
          {
            providerName: 'fixture-provider',
            modelName: 'fixture-model',
            profileName: 'fixture-profile',
            modelParams: {},
            ephemeralSettings: {},
          },
          { routingRequests: requests },
        ),
    });
    Object.defineProperty(context, 'runtimeApi', { get: () => runtimeApi });
    const command = registerDiagnosticsCommand(context);
    const result = await command.action?.(context, '');
    if (!result || result.type !== 'message') {
      throw new Error('Expected /diagnostics to return a message');
    }
    return result.content;
  } finally {
    teardownDiagnosticsTest(fixture);
  }
}

describe('/diagnostics routing request section', () => {
  it('renders stop phases, result, actual send counts, budget, and completion in request order', async () => {
    const output = await renderDiagnostics(recordedRequests());

    expect(output).toContain('Routing Diagnostics');
    expect(output).toContain('fresh-request');
    expect(output).toContain('Never selected');
    expect(output).toContain('health-skip');
    expect(output).toContain('no-token');
    expect(output).toContain('provider-rejected');
    expect(output).toContain('actual sends: 2');
    expect(output).toContain('budget-stop');
    expect(output).toContain('budget limit: 1');
    expect(output).toContain('unvisited');
    expect(output).toContain('committed: true');
    expect(output.indexOf('Never selected')).toBeLessThan(
      output.indexOf('health-skip'),
    );
    expect(output.indexOf('health-skip')).toBeLessThan(
      output.indexOf('no-token'),
    );
    expect(output.indexOf('no-token')).toBeLessThan(
      output.indexOf('actual sends: 2'),
    );
  });

  it('redacts untrusted errors and private identity, credential, bucket, header, prompt, and lock data', async () => {
    const output = await renderDiagnostics(recordedRequests());

    expect(output).toContain('Routing Diagnostics');
    for (const value of sensitiveValues) {
      expect(output).not.toContain(value);
    }
  });

  it('bounds history and keeps request snapshots isolated between agent owners', async () => {
    const output = await renderDiagnostics(recordedRequests());
    expect(output).toContain('Routing Diagnostics');
    const count = output.match(/Request revision:/g)?.length ?? 0;
    expect(count).toBeLessThanOrEqual(5);

    const firstOwner = await renderDiagnostics([recordedRequests()[0]]);
    const siblingOwner = await renderDiagnostics([
      {
        ...recordedRequests()[0],
        revision: 'rev-7',
      },
    ]);
    expect(firstOwner).toContain('Request revision: rev-4');
    expect(firstOwner).not.toContain('Request revision: rev-7');
    expect(siblingOwner).toContain('Request revision: rev-7');
    expect(siblingOwner).not.toContain('Request revision: rev-4');
  });
});
