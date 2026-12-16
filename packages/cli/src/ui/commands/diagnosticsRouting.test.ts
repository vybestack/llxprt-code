/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';
import { appendRoutingDiagnostics } from './diagnosticsRouting.js';

function render(routingRequests: unknown): string[] {
  const lines: string[] = [];
  appendRoutingDiagnostics(lines, routingRequests);
  return lines;
}

describe('routing diagnostics renderer treats the snapshot as untrusted data', () => {
  it('prints nothing when no request was recorded or the value is not a list', () => {
    expect(render(undefined)).toStrictEqual([]);
    expect(render([])).toStrictEqual([]);
    expect(render({ revision: 'rev-1' })).toStrictEqual([]);
  });

  it('prints values outside the routing vocabulary as unknown instead of echoing them', () => {
    const text = render([
      {
        revision: '/Users/someone/.llxprt/oauth/lock',
        policy: 'POLICY_SENTINEL',
        startReason: 'START_SENTINEL',
        outcome: 'OUTCOME_SENTINEL',
        attempts: [
          {
            memberOrdinal: 'MEMBER_SENTINEL',
            bucketOrdinal: -3,
            phase: 'PHASE_SENTINEL',
            result: 'RESULT_SENTINEL',
            failure: 'FAILURE_SENTINEL',
            sent: 'yes',
            committed: 1,
          },
        ],
        actualSends: 'SENDS_SENTINEL',
        budgetLimit: 1.5,
        rotationVisits: Number.NaN,
      },
    ]).join('\n');

    expect(text).toContain('Request revision: unknown');
    expect(text).toContain('Policy: unknown');
    expect(text).toContain('Outcome: unknown');
    expect(text).toContain('member ?');
    expect(text).toContain('phase: unknown, result: unknown');
    expect(text).toContain('sent: false, committed: false');
    expect(text).toContain('actual sends: unknown');
    expect(text).toContain('budget limit: none');
    expect(text).not.toMatch(/SENTINEL|Users|llxprt/);
  });

  it('keeps only the newest requests when given more than the history limit', () => {
    const requests = Array.from({ length: 9 }, (_, index) => ({
      revision: `rev-${index + 1}`,
      attempts: [],
    }));

    const text = render(requests).join('\n');

    expect(text).not.toContain('rev-4\n');
    expect(text).toContain('rev-5');
    expect(text).toContain('rev-9');
    expect(text.match(/Request revision:/g)).toHaveLength(5);
  });

  it('shows the number of entries a request recorded beyond its limit', () => {
    const text = render([
      { revision: 'rev-1', attempts: [], actualSends: 0, omittedAttempts: 6 },
    ]).join('\n');

    expect(text).toContain('omitted attempts: 6');
  });

  it('describes load-balancer and standalone OAuth scope and renders a standalone request', () => {
    const text = render([
      { revision: 'rev-1', policy: 'standalone', attempts: [] },
    ]).join('\n');

    expect(text).toContain(
      'load-balancer and standalone OAuth bucket requests',
    );
    expect(text).toContain('observed by this agent');
    expect(text).toContain('Policy: standalone');
  });

  it('names a lock wait failure apart from a missing or failed credential', () => {
    const text = render([
      {
        revision: 'rev-1',
        attempts: [
          {
            memberOrdinal: 1,
            bucketOrdinal: 1,
            phase: 'credential',
            result: 'lock-wait-failed',
            sent: false,
            committed: false,
          },
        ],
      },
    ]).join('\n');

    expect(text).toContain('result: lock-wait-failed');
  });

  it('only prints generated rev-N revision labels, not arbitrary identifiers', () => {
    const text = render([
      { revision: 'profile-private-identifier' },
      { revision: 'rev-private-identifier' },
      { revision: 'rev-007' },
      { revision: 'rev-42' },
    ]).join('\n');

    expect(text.match(/Request revision: unknown/g)).toHaveLength(3);
    expect(text).not.toMatch(/private-identifier|rev-007/);
    expect(text).toContain('Request revision: rev-42');
  });
});
