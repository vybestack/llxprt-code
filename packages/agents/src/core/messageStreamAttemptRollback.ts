/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { LoopDetectionSnapshot } from '@vybestack/llxprt-code-core/services/loopDetectionService.js';
import type { LoopDetectionService } from '@vybestack/llxprt-code-core/services/loopDetectionService.js';
import type { ServerAgentStreamEvent } from './turn.js';
import type { StreamContext } from './MessageStreamOrchestrator.js';
import type { TodoContinuationSnapshot } from './TodoContinuationService.js';
import type { TodoContinuationService } from './TodoContinuationService.js';
import type { AttemptState } from './attemptActivity.js';

/**
 * Snapshot of every attempt-mutable accumulator captured at stream-iteration
 * entry and restored as one coherent operation on a transport Retry
 * (issue #3048 review findings 2, 3, 4). Prompt-scoped state (prompt identity,
 * turn counts) is deliberately excluded.
 */
export interface AttemptCheckpoint {
  /**
   * Length of `ctx.responseChunks` at iteration entry. A Retry truncates back
   * to this baseline so text contributed by earlier successful internal-loop
   * iterations survives (finding 3).
   */
  readonly responseChunksBaseline: number;
  readonly loopDetection: LoopDetectionSnapshot;
  readonly todoContinuation: TodoContinuationSnapshot;
}

export interface AttemptRollbackContext {
  readonly ctx: StreamContext;
  readonly state: AttemptState;
  readonly hadToolCallsPrior: boolean;
  readonly deferredEvents: ServerAgentStreamEvent[];
  readonly checkpoint: AttemptCheckpoint;
  readonly loopDetector: LoopDetectionService;
  readonly todoContinuationService: TodoContinuationService;
}

export function createAttemptRollbackContext(
  ctx: StreamContext,
  hadToolCallsPrior: boolean,
  loopDetector: LoopDetectionService,
  todoContinuationService: TodoContinuationService,
): AttemptRollbackContext {
  const state: AttemptState = {
    hadThinking: false,
    hadContent: false,
    hadToolCallsThisTurn: hadToolCallsPrior,
    refused: false,
    userCancelled: false,
  };
  const deferredEvents: ServerAgentStreamEvent[] = [];
  return {
    ctx,
    state,
    hadToolCallsPrior,
    deferredEvents,
    checkpoint: {
      responseChunksBaseline: ctx.responseChunks.length,
      loopDetection: loopDetector.checkpoint(),
      todoContinuation: todoContinuationService.checkpoint(),
    },
    loopDetector,
    todoContinuationService,
  };
}

/**
 * Discards every per-attempt accumulator when a transport retry restarts the
 * turn mid-stream, so AfterAgent, post-turn flags, deferred events, loop
 * detection and task-list continuation reflect only the successful attempt.
 *
 * `ctx.responseChunks` is truncated in place to the entry baseline (not zero)
 * because the array is shared across internal-loop iterations with the
 * AfterAgent hook; text from earlier successful iterations must survive
 * (finding 3). `hadToolCallsThisTurn` resets to the value carried in (not
 * `false`) so tool calls from an earlier loop iteration survive. The loop
 * detector and task-list continuation service are restored to their entry
 * snapshots so abandoned Content/ToolCallRequest cannot contaminate them
 * (findings 2, 4). `finishedOutcome` is deliberately untouched — an abandoned
 * attempt never reaches Finished.
 *
 * @plan PLAN-20260806-ISSUE3048.P08
 * @requirement REQ-3048-007
 * @pseudocode 004 lines 400-409
 */
export function discardAbandonedAttempt(
  rollback: AttemptRollbackContext,
): void {
  rollback.ctx.responseChunks.length =
    rollback.checkpoint.responseChunksBaseline;
  rollback.state.hadThinking = false;
  rollback.state.hadContent = false;
  rollback.state.hadToolCallsThisTurn = rollback.hadToolCallsPrior;
  rollback.state.refused = false;
  rollback.state.userCancelled = false;
  rollback.deferredEvents.length = 0;
  rollback.loopDetector.restore(rollback.checkpoint.loopDetection);
  rollback.todoContinuationService.restore(
    rollback.checkpoint.todoContinuation,
  );
}
