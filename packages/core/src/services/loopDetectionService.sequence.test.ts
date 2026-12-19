/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import { Config } from '../config/config.js';
import { SessionSettingsOwner } from '../session/session-settings-owner.js';
import { SettingsService } from '@vybestack/llxprt-code-settings';
import type { ServerAgentStreamEvent } from '../core/turn.js';
import { AgentEventType } from '../core/turn.js';
import * as loggers from '../telemetry/loggers.js';
import { LoopType } from '../telemetry/types.js';
import type { LoopDetectionVerdict } from './loopDetectionService.js';
import { LoopDetectionService } from './loopDetectionService.js';

void vi.mock('../telemetry/loggers.js', () => ({
  logLoopDetected: vi.fn(),
}));

describe('LoopDetectionService sequence detection (issue #4155)', () => {
  let service: LoopDetectionService;
  let mockConfig: Config;
  let settingsOwner: SessionSettingsOwner;

  beforeEach(() => {
    mockConfig = new Config({
      sessionId: 'loop-sequence',
      targetDir: process.cwd(),
      model: 'test',
      debugMode: false,
    });
    settingsOwner = new SessionSettingsOwner(new SettingsService());
    settingsOwner.bindTelemetry(mockConfig);
    service = new LoopDetectionService(
      mockConfig,
      () => settingsOwner.readLoopDetectionPolicy(),
      () => settingsOwner.telemetry,
    );
    service.reset('test-prompt');
    vi.clearAllMocks();
  });

  afterEach(async () => {
    await settingsOwner.dispose();
    await mockConfig.dispose();
  });

  const tool = (
    name: string,
    args: Record<string, unknown>,
  ): ServerAgentStreamEvent => ({
    type: AgentEventType.ToolCallRequest,
    value: {
      name,
      args,
      callId: 'test-id',
      isClientInitiated: false,
      prompt_id: 'test-prompt-id',
    },
  });

  const lapOfEight = [
    ['read_file', { file_path: '/a' }],
    ['search_file_content', { pattern: 'alpha' }],
    ['read_file', { file_path: '/b' }],
    ['search_file_content', { pattern: 'beta' }],
    ['read_file', { file_path: '/c' }],
    ['replace', { file_path: '/a', old_string: 'x', new_string: 'y' }],
    ['run_shell_command', { command: 'bun test' }],
    ['read_file', { file_path: '/d' }],
  ] as const;

  const feedLap = (
    lap: ReadonlyArray<readonly [string, Record<string, unknown>]>,
  ): LoopDetectionVerdict[] => {
    const verdicts: LoopDetectionVerdict[] = [];
    for (const [name, args] of lap) {
      verdicts.push(service.check(tool(name, args)));
    }
    return verdicts;
  };

  it('trips a period-8 loop after two full laps and nudges first', () => {
    settingsOwner.writeUserParameter('toolCallLoopThreshold', -1);
    expect(feedLap(lapOfEight).some((v) => v.loopDetected)).toBe(false);
    const firstDetection = feedLap(lapOfEight).find((v) => v.loopDetected);
    expect(firstDetection).toBeDefined();
    expect(firstDetection?.stopRun).toBe(false);
    expect(firstDetection?.nudgeText).toContain('Loop detected');
    expect(firstDetection?.nudgeText).toContain('read_file');
    expect(firstDetection?.nudgeText).toContain('search_file_content');
    expect(firstDetection?.nudgeText).toContain('file_path=');
    // Nudged loops are observable: the first detection already logs.
    expect(loggers.logLoopDetected).toHaveBeenCalledTimes(1);
    // The orchestrator consumes the pending nudge exactly once.
    expect(service.consumePendingNudge()).toBe(firstDetection?.nudgeText);
    expect(service.consumePendingNudge()).toBeUndefined();
  });

  it('caps nudge argument rendering and renders objects compactly', () => {
    settingsOwner.writeUserParameter('toolCallLoopThreshold', -1);
    // Four 500-char argument values: each rendered value is capped at 80
    // chars, so the ellipsis proves the per-value cap even though the
    // whole summary stays under the 600-char cap.
    const longValue = 'x'.repeat(500);
    const lap = [
      ['read_file', { file_path: longValue }],
      ['run_shell_command', { command: longValue }],
      ['replace', { file_path: longValue, options: { nested: true } }],
      ['search_file_content', { pattern: longValue }],
    ] as const;
    feedLap(lap);
    const detection = feedLap(lap).find((v) => v.loopDetected);
    expect(detection?.nudgeText).toBeDefined();
    const nudgeText = detection?.nudgeText ?? '';
    expect(nudgeText).not.toContain(longValue);
    // The ellipsis comes from the 80-char per-value cap, not the
    // 600-char summary cap: the whole nudge stays under 700 chars.
    expect(nudgeText).toContain('…');
    expect(nudgeText.length).toBeLessThanOrEqual(700);
  });

  it('does not trip after a single lap', () => {
    settingsOwner.writeUserParameter('toolCallLoopThreshold', -1);
    expect(feedLap(lapOfEight).some((v) => v.loopDetected)).toBe(false);
    expect(loggers.logLoopDetected).not.toHaveBeenCalled();
  });

  it('does not trip a period-2 alternation in isolation (p=2 excluded by the floor)', () => {
    settingsOwner.writeUserParameter('toolCallLoopThreshold', -1);
    settingsOwner.writeUserParameter('toolCallCycleMaxPeriod', 2);
    // The review's false positive under p = 2: after four calls the run is
    // >= 2p, but the 4-call window is below the 6-call significance floor,
    // so the pattern never trips. (With the full period range the same
    // four calls also fit p = 4, where the two-call lap A,B is the single
    // distinct-key case; that exclusion predates the floor.)
    const lap = [
      ['read_file', { file_path: '/a' }],
      ['run_shell_command', { command: 'bun test' }],
    ] as const;
    for (let round = 0; round < 3; round++) {
      expect(feedLap(lap).every((v) => !v.loopDetected)).toBe(true);
    }
    expect(loggers.logLoopDetected).not.toHaveBeenCalled();
  });

  it('trips a period-3 pattern at six calls (window at the significance floor)', () => {
    settingsOwner.writeUserParameter('toolCallLoopThreshold', -1);
    // A,B,C twice: 2*p = 6 meets the floor exactly.
    const lap = [
      ['read_file', { file_path: '/a' }],
      ['run_shell_command', { command: 'bun test' }],
      ['replace', { file_path: '/a', old_string: 'x', new_string: 'y' }],
    ] as const;
    feedLap(lap);
    const detection = feedLap(lap).find((v) => v.loopDetected);
    expect(detection).toBeDefined();
    expect(detection?.stopRun).toBe(false);
  });

  it('trips a period-5 sequence whose 10-call window clears the significance floor', () => {
    settingsOwner.writeUserParameter('toolCallLoopThreshold', -1);
    // A,B,C,D,E twice: 2*p = 10 >= 6, so a period-5 pattern still trips
    // even though its period alone is small.
    const lap = [
      ['read_file', { file_path: '/a' }],
      ['run_shell_command', { command: 'bun test' }],
      ['replace', { file_path: '/a', old_string: 'x', new_string: 'y' }],
      ['search_file_content', { pattern: 'alpha' }],
      ['read_file', { file_path: '/b' }],
    ] as const;
    feedLap(lap);
    const detection = feedLap(lap).find((v) => v.loopDetected);
    expect(detection).toBeDefined();
    expect(detection?.stopRun).toBe(false);
  });

  it('does not trip when one argument changes in the second lap', () => {
    settingsOwner.writeUserParameter('toolCallLoopThreshold', -1);
    const mutatedLap = lapOfEight.map(([name, args], index) =>
      index === 3
        ? (['search_file_content', { pattern: 'gamma' }] as const)
        : ([name, args] as const),
    );
    feedLap(lapOfEight);
    expect(feedLap(mutatedLap).some((v) => v.loopDetected)).toBe(false);
    expect(loggers.logLoopDetected).not.toHaveBeenCalled();
  });

  it('matches keys regardless of argument key order', () => {
    settingsOwner.writeUserParameter('toolCallLoopThreshold', -1);
    // The second lap writes the same arguments with the object keys
    // reordered; only sorted-key serialization can match them. The lap
    // clears the 6-call significance floor (p=2 alone does not trip).
    const lap = [
      ['read_file', { file_path: '/a', offset: 1 }],
      ['run_shell_command', { command: 'bun test' }],
      ['replace', { file_path: '/a', old_string: 'x', new_string: 'y' }],
    ] as const;
    const reorderedLap = [
      ['read_file', { offset: 1, file_path: '/a' }],
      ['run_shell_command', { command: 'bun test' }],
      ['replace', { old_string: 'x', new_string: 'y', file_path: '/a' }],
    ] as const;
    feedLap(lap);
    const detection = feedLap(reorderedLap).find((v) => v.loopDetected);
    expect(detection).toBeDefined();
    expect(detection?.nudgeText).toContain('read_file');
  });

  it('stops the run on the second sequence detection in the same prompt', () => {
    settingsOwner.writeUserParameter('toolCallLoopThreshold', -1);
    // Detection 1 (nudge) trips at lap 2 and clears the window, so a fresh
    // two laps are needed for detection 2, which stops the run.
    feedLap(lapOfEight);
    feedLap(lapOfEight);
    feedLap(lapOfEight);
    const stopVerdict = feedLap(lapOfEight).find((v) => v.loopDetected);
    expect(stopVerdict?.stopRun).toBe(true);
    expect(stopVerdict?.nudgeText).toBeUndefined();
    expect(loggers.logLoopDetected).toHaveBeenCalledWith(
      mockConfig,
      expect.objectContaining({
        'event.name': 'loop_detected',
        loop_type: LoopType.REPEATING_TOOL_CALL_SEQUENCE,
      }),
      settingsOwner.telemetry,
    );
  });

  it('stops on first detection when toolCallCycleNudge is false', () => {
    settingsOwner.writeUserParameter('toolCallLoopThreshold', -1);
    settingsOwner.writeUserParameter('toolCallCycleNudge', false);
    feedLap(lapOfEight);
    const firstDetection = feedLap(lapOfEight).find((v) => v.loopDetected);
    expect(firstDetection).toBeDefined();
    expect(firstDetection?.stopRun).toBe(true);
    expect(firstDetection?.nudgeText).toBeUndefined();
  });

  it('disables sequence detection with toolCallCycleMaxPeriod -1', () => {
    settingsOwner.writeUserParameter('toolCallLoopThreshold', -1);
    settingsOwner.writeUserParameter('toolCallCycleMaxPeriod', -1);
    for (let lap = 0; lap < 6; lap++) {
      expect(feedLap(lapOfEight).some((v) => v.loopDetected)).toBe(false);
    }
    expect(loggers.logLoopDetected).not.toHaveBeenCalled();
  });

  it('clears everything on reset', () => {
    settingsOwner.writeUserParameter('toolCallLoopThreshold', -1);
    // Detection 1 fires at the second lap, so the reset has real state to
    // clear (window emptied mid-prompt, sequenceDetections = 1).
    feedLap(lapOfEight);
    const firstDetection = feedLap(lapOfEight).find((v) => v.loopDetected);
    expect(firstDetection).toBeDefined();
    expect(firstDetection?.stopRun).toBe(false);
    service.reset('prompt-2');
    // The reset detector owes a full two laps again: one lap stays quiet
    // and the second trips as a fresh first detection (nudge verdict),
    // because reset clears both the window and the detection count.
    expect(feedLap(lapOfEight).some((v) => v.loopDetected)).toBe(false);
    const postResetDetection = feedLap(lapOfEight).find((v) => v.loopDetected);
    expect(postResetDetection).toBeDefined();
    expect(postResetDetection?.stopRun).toBe(false);
    expect(postResetDetection?.nudgeText).toBeDefined();
  });

  it('falls back to the default window for invalid programmatic writes', () => {
    settingsOwner.writeUserParameter('toolCallLoopThreshold', -1);
    // The registry validate is not enforced on writeUserParameter. Finite
    // values clamp to a 1-2-call window, too small for any two-lap
    // detection; NaN is not finite and falls to the default 20, where
    // the period-8 lap trips on the second lap.
    const cases = [
      { window: Number.NaN, detects: true },
      { window: 0, detects: false },
      { window: -5, detects: false },
      { window: 2.7, detects: false },
    ] as const;
    for (const { window, detects } of cases) {
      settingsOwner.writeUserParameter('toolCallCycleWindow', window);
      service.reset('test-prompt');
      // First lap: never trips, whatever the window. Second lap: trips
      // only for the NaN case (default 20 window); the clamped 1-2-call
      // windows hold too little history. stopRun is false whenever a
      // verdict arrived: every case here is a first detection.
      expect(feedLap(lapOfEight).some((v) => v.loopDetected)).toBe(false);
      const secondLap = feedLap(lapOfEight).find((v) => v.loopDetected);
      expect(secondLap !== undefined).toBe(detects);
      expect(secondLap?.stopRun ?? false).toBe(false);
    }
  });

  it('truncates the window to toolCallCycleWindow calls', () => {
    settingsOwner.writeUserParameter('toolCallLoopThreshold', -1);
    // A window of 6 with a period-3 lap: a two-lap window needs 6 calls,
    // which fits exactly. Shrinking below the two-lap size never holds
    // enough history, so a legitimate repeat goes undetected.
    settingsOwner.writeUserParameter('toolCallCycleWindow', 6);
    const lapOfThree = [
      ['read_file', { file_path: '/a' }],
      ['run_shell_command', { command: 'bun test' }],
      ['search_file_content', { pattern: 'alpha' }],
    ] as const;
    expect(feedLap(lapOfThree).some((v) => v.loopDetected)).toBe(false);
    const detection = feedLap(lapOfThree).find((v) => v.loopDetected);
    expect(detection).toBeDefined();
    expect(detection?.nudgeText).toContain('3-call sequence');

    service.reset('test-prompt');
    settingsOwner.writeUserParameter('toolCallCycleWindow', 5);
    // Only one lap fits: the trailing-run measurement can never reach
    // two full laps, so the repeat goes undetected.
    expect(feedLap(lapOfThree).some((v) => v.loopDetected)).toBe(false);
    expect(feedLap(lapOfThree).some((v) => v.loopDetected)).toBe(false);
  });
  it('round-trips cycle state through checkpoint/restore', () => {
    settingsOwner.writeUserParameter('toolCallLoopThreshold', -1);
    feedLap(lapOfEight);
    const snapshot = service.checkpoint();
    const firstDetection = feedLap(lapOfEight).find((v) => v.loopDetected);
    expect(firstDetection).toBeDefined();
    expect(firstDetection?.stopRun).toBe(false);
    service.restore(snapshot);
    // The restored attempt still owes the prompt a first-nudge: re-feeding
    // the second lap after restore must trip as the first detection, not the
    // second (the abandoned attempt's detection count must not survive).
    const restoredDetection = feedLap(lapOfEight).find((v) => v.loopDetected);
    expect(restoredDetection).toBeDefined();
    expect(restoredDetection?.stopRun).toBe(false);
  });

  it('restores a post-detection snapshot so the next detection is a stop', () => {
    settingsOwner.writeUserParameter('toolCallLoopThreshold', -1);
    // Lap 1 + lap 2: detection 1 fires (nudge verdict) and clears the
    // window, leaving sequenceDetections = 1 on the live detector.
    feedLap(lapOfEight);
    const firstDetection = feedLap(lapOfEight).find((v) => v.loopDetected);
    expect(firstDetection?.stopRun).toBe(false);
    const postDetection = service.checkpoint();
    // Partially feed lap 3 so the live state diverges, then roll back to
    // the post-detection snapshot.
    feedLap(lapOfEight.slice(0, 4));
    service.restore(postDetection);
    // The restored window is empty (the detection cleared it), so two
    // fresh laps are needed. sequenceDetections survived the rollback as 1,
    // so the next detection is the second one, which stops the run instead
    // of nudging. (Dropping the sequenceDetections line from restore()
    // resets it to 0 and this assertion flips to stopRun false.)
    feedLap(lapOfEight);
    const nextDetection = feedLap(lapOfEight).find((v) => v.loopDetected);
    expect(nextDetection).toBeDefined();
    expect(nextDetection?.stopRun).toBe(true);
  });

  it('stops on the 6th identical call with a lowered period-1 threshold', () => {
    settingsOwner.writeUserParameter('toolCallLoopThreshold', 6);
    for (let i = 0; i < 5; i++) {
      const verdict = service.check(tool('testTool', { param: 'value' }));
      expect(verdict.loopDetected).toBe(false);
      expect(verdict.stopRun).toBe(false);
    }
    const verdict = service.check(tool('testTool', { param: 'value' }));
    expect(verdict.loopDetected).toBe(true);
    expect(verdict.stopRun).toBe(true);
    expect(verdict.nudgeText).toBeUndefined();
    expect(loggers.logLoopDetected).toHaveBeenCalledWith(
      mockConfig,
      expect.objectContaining({
        'event.name': 'loop_detected',
        loop_type: LoopType.CONSECUTIVE_IDENTICAL_TOOL_CALLS,
      }),
      settingsOwner.telemetry,
    );
  });
});
