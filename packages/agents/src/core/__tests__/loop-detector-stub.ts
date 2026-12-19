/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi } from 'bun:test';
import type { LoopDetectionService } from '@vybestack/llxprt-code-core/services/loopDetectionService.js';

/**
 * Typed accessor for the stub's consumePendingNudge so tests can drive its
 * return value without casting through the service type.
 */
export function stubConsumePendingNudge(stub: LoopDetectionService): {
  mockReturnValue(value: string | undefined): unknown;
} {
  return stub.consumePendingNudge as unknown as {
    mockReturnValue(value: string | undefined): unknown;
  };
}

/**
 * The inert loop-detector stub shared by the orchestrator tests: no
 * detection, no pending nudge, no-op checkpoint/restore. Tests that need
 * the real detector (loopNudge, checkpoint suites) construct one directly.
 */
export function createLoopDetectorStub(): LoopDetectionService {
  return {
    reset: vi.fn(),
    turnStarted: vi.fn().mockResolvedValue(false),
    check: vi.fn().mockReturnValue({
      loopDetected: false,
      stopRun: false,
      nudgeText: undefined,
    }),
    consumePendingNudge: vi.fn().mockReturnValue(undefined),
    checkpoint: vi.fn().mockReturnValue({}),
    restore: vi.fn(),
  } as unknown as LoopDetectionService;
}
