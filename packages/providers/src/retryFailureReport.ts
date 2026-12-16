/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DebugLogger } from '@vybestack/llxprt-code-core/debug/DebugLogger.js';
import type { AttemptStatus } from './logging/attemptLifecycle.js';
import type { AttemptFailureReport } from './retryLifecycleNotifier.js';
import { decodeRetryFailure } from './retryFailureTaxonomy.js';
import type { RetryRequestContext } from './retryRequestContext.js';

/**
 * Build the taxonomy/commitment/budget report for attempt telemetry
 * (issue #2532 AC-07). Failure kind/phase decode only applies to failed
 * attempts; commitment and budget are reported for every attempt.
 */
export function buildFailureReport(
  request: RetryRequestContext,
  _status: AttemptStatus,
  error: unknown,
  logger: DebugLogger,
): AttemptFailureReport {
  const budgetFacts = {
    committed: request.committed,
    exposure: request.exposure,
    budgetUsed: request.budget.used,
    budgetLimit: request.budget.limit,
    totalWaitMs: request.totalWaitMs,
    visitedTargetCount: request.visitedTargets.length,
    visitedCredentialCount: request.visitedCredentialCount,
    deadlineRemainingMs: request.deadlineRemainingMs,
  };
  if (error === undefined) {
    return budgetFacts;
  }
  // Telemetry must never mask the attempt error: a decoding failure
  // degrades the report to budget facts only.
  try {
    const failure = decodeRetryFailure(error);
    return {
      kind: failure.kind,
      phase: failure.phase,
      ...budgetFacts,
    };
  } catch (decodeError) {
    logger.debug(
      () => `Failure decode for telemetry threw: ${String(decodeError)}`,
    );
    return budgetFacts;
  }
}
