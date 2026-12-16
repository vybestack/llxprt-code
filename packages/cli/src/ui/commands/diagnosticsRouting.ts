/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The shareable "Routing Diagnostics" section of `/diagnostics` (issue #4149).
 *
 * The snapshot crosses a package boundary, so the renderer treats it as data it
 * does not control: every value is checked against the closed vocabularies of
 * the routing contract and anything else is printed as `unknown` or dropped.
 * Provider error text, credentials, bucket and account names, headers, paths,
 * owner ids and prompts have no field here and cannot reach the output.
 */

import {
  ROUTING_ATTEMPT_LIMIT,
  ROUTING_FAILURES,
  ROUTING_OUTCOMES,
  ROUTING_PHASES,
  ROUTING_POLICIES,
  ROUTING_REQUEST_HISTORY_LIMIT,
  ROUTING_RESULTS,
  ROUTING_START_REASONS,
} from '@vybestack/llxprt-code-core';

const OPAQUE_REVISION = /^rev-[1-9][0-9]{0,15}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function oneOf<T extends string>(
  allowed: readonly T[],
  value: unknown,
): T | undefined {
  return allowed.find((candidate) => candidate === value);
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function vocabulary<T extends string>(
  allowed: readonly T[],
  value: unknown,
): string {
  return oneOf(allowed, value) ?? 'unknown';
}

function describeTarget(
  attempt: Record<string, unknown>,
  selected: boolean,
): string {
  const member = count(attempt['memberOrdinal']);
  const bucket = count(attempt['bucketOrdinal']);
  const memberLabel = member === undefined ? 'member ?' : `member ${member}`;
  const base =
    bucket === undefined ? memberLabel : `${memberLabel}, bucket ${bucket}`;
  return selected ? base : `${base}: Never selected`;
}

function describeAttempt(raw: unknown): string {
  const attempt = isRecord(raw) ? raw : {};
  const phase = vocabulary(ROUTING_PHASES, attempt['phase']);
  const result = vocabulary(ROUTING_RESULTS, attempt['result']);
  const failure = oneOf(ROUTING_FAILURES, attempt['failure']);
  const resultText = failure === undefined ? result : `${result} (${failure})`;
  const sent = attempt['sent'] === true;
  const committed = attempt['committed'] === true;
  return (
    `${describeTarget(attempt, phase !== 'preflight')} ` +
    `[phase: ${phase}, result: ${resultText}, sent: ${sent}, committed: ${committed}]`
  );
}

function describeCounts(request: Record<string, unknown>): string {
  const budget = count(request['budgetLimit']);
  const parts = [
    `actual sends: ${count(request['actualSends']) ?? 'unknown'}`,
    `budget limit: ${budget ?? 'none'}`,
    `rotation visits: ${count(request['rotationVisits']) ?? 'unknown'}`,
  ];
  const omitted = count(request['omittedAttempts']);
  if (omitted !== undefined && omitted > 0) {
    parts.push(`omitted attempts: ${omitted}`);
  }
  return parts.join(', ');
}

function revisionLabel(value: unknown): string {
  return typeof value === 'string' && OPAQUE_REVISION.test(value)
    ? value
    : 'unknown';
}

function appendRequest(lines: string[], raw: unknown): void {
  const request = isRecord(raw) ? raw : {};
  lines.push(`\n### Request revision: ${revisionLabel(request['revision'])}`);
  lines.push(`- Policy: ${vocabulary(ROUTING_POLICIES, request['policy'])}`);
  lines.push(
    `- Start reason: ${vocabulary(ROUTING_START_REASONS, request['startReason'])}`,
  );
  lines.push(`- Outcome: ${vocabulary(ROUTING_OUTCOMES, request['outcome'])}`);
  const attempts = Array.isArray(request['attempts'])
    ? request['attempts'].slice(0, ROUTING_ATTEMPT_LIMIT)
    : [];
  if (attempts.length === 0) {
    lines.push('- Attempts: Never selected, no member attempt was recorded');
  } else {
    lines.push('- Attempts:');
    for (const attempt of attempts) {
      lines.push(`  - ${describeAttempt(attempt)}`);
    }
  }
  lines.push(`- Counts: ${describeCounts(request)}`);
}

/**
 * Appends the routing section when the agent has recorded routed requests. The
 * newest requests are kept, shown oldest first so the text reads in the order
 * things happened.
 */
export function appendRoutingDiagnostics(
  lines: string[],
  routingRequests: unknown,
): void {
  if (!Array.isArray(routingRequests) || routingRequests.length === 0) return;
  const recent = routingRequests.slice(-ROUTING_REQUEST_HISTORY_LIMIT);
  lines.push('\n## Routing Diagnostics');
  lines.push(
    '_Recent load-balancer and standalone OAuth bucket requests, as observed by this agent. A request counts as sent only when it reached the transport; bucket and member numbers are positions in the configured order, not names._',
  );
  for (const request of recent) appendRequest(lines, request);
}
