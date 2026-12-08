/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Stale-running watchdog tests for {@link AsyncTaskManager}.
 * Split from asyncTaskManager.test.ts to stay under file-level max-lines.
 *
 * A task whose terminal transition never arrives must still reach a terminal
 * state, bounded by its resolved timeout plus a grace margin (Class 2, #4151).
 * The grace is 60s; these tests use a tiny configured timeout so the deadline
 * is cheap to advance past under fake timers.
 */

import { describe, it, expect, vi } from 'bun:test';
import { AsyncTaskManager } from './asyncTaskManager.js';

const tinyPolicy = () => ({
  'task-default-timeout-seconds': 1,
  'task-max-timeout-seconds': 1,
});

function makeManager(policy: () => Record<string, unknown> = tinyPolicy) {
  return new AsyncTaskManager(5, policy);
}

describe('AsyncTaskManager stale-running watchdog', () => {
  it('fails a running task that never reaches a terminal state', () => {
    vi.useFakeTimers();
    const manager = makeManager();
    manager.registerTask({
      id: 'stale-1',
      subagentName: 'test',
      goalPrompt: 'goal',
      abortController: new AbortController(),
    });
    // 1s timeout + 60s grace = 61s. Before the deadline it stays running.
    vi.advanceTimersByTime(60_000);
    expect(manager.getTask('stale-1')?.status).toBe('running');
    vi.advanceTimersByTime(2_000);
    const task = manager.getTask('stale-1');
    expect(task?.status).toBe('failed');
    expect(task?.error).toContain('TIMEOUT');
    expect(manager.getRunningTasks().some((t) => t.id === 'stale-1')).toBe(
      false,
    );
    vi.useRealTimers();
  });

  it('does not fail a task that completes before the deadline', () => {
    vi.useFakeTimers();
    const manager = makeManager();
    manager.registerTask({
      id: 'fast-1',
      subagentName: 'test',
      goalPrompt: 'goal',
      abortController: new AbortController(),
    });
    manager.completeTask('fast-1', {
      emitted_vars: {},
      terminate_reason: 'GOAL',
    });
    vi.advanceTimersByTime(120_000);
    expect(manager.getTask('fast-1')?.status).toBe('completed');
    vi.useRealTimers();
  });

  it('is idempotent: a watchdog fail after an explicit terminal transition is a no-op', () => {
    vi.useFakeTimers();
    const manager = makeManager();
    manager.registerTask({
      id: 'double-1',
      subagentName: 'test',
      goalPrompt: 'goal',
      abortController: new AbortController(),
    });
    manager.cancelTask('double-1');
    vi.advanceTimersByTime(120_000);
    // cancelTask cleared the watchdog, so the status is still cancelled.
    expect(manager.getTask('double-1')?.status).toBe('cancelled');
    vi.useRealTimers();
  });

  it('arms no watchdog when the resolved timeout is unbounded', () => {
    vi.useFakeTimers();
    const manager = makeManager(() => ({
      'task-default-timeout-seconds': -1,
      'task-max-timeout-seconds': -1,
    }));
    manager.registerTask({
      id: 'unbounded-1',
      subagentName: 'test',
      goalPrompt: 'goal',
      abortController: new AbortController(),
    });
    vi.advanceTimersByTime(10 * 60 * 1000);
    expect(manager.getTask('unbounded-1')?.status).toBe('running');
    vi.useRealTimers();
  });

  it('bounds the deadline to the configured ceiling', () => {
    vi.useFakeTimers();
    // default 3600s clamped to max 2s, plus 60s grace = 62s.
    const manager = makeManager(() => ({
      'task-default-timeout-seconds': 3600,
      'task-max-timeout-seconds': 2,
    }));
    manager.registerTask({
      id: 'clamped-1',
      subagentName: 'test',
      goalPrompt: 'goal',
      abortController: new AbortController(),
    });
    vi.advanceTimersByTime(61_000);
    expect(manager.getTask('clamped-1')?.status).toBe('running');
    vi.advanceTimersByTime(2_000);
    expect(manager.getTask('clamped-1')?.status).toBe('failed');
    vi.useRealTimers();
  });

  it('bounds the deadline by an explicit per-task timeout above the default', () => {
    vi.useFakeTimers();
    // The launch path resolved 120s for this task (above the 1s policy default),
    // so the watchdog must not cut it short at the default+grace.
    const manager = makeManager();
    manager.registerTask({
      id: 'explicit-1',
      subagentName: 'test',
      goalPrompt: 'goal',
      abortController: new AbortController(),
      timeoutSeconds: 120,
    });
    vi.advanceTimersByTime(61_000);
    expect(manager.getTask('explicit-1')?.status).toBe('running');
    vi.advanceTimersByTime(58_000);
    expect(manager.getTask('explicit-1')?.status).toBe('running');
    vi.advanceTimersByTime(60_000);
    expect(manager.getTask('explicit-1')?.status).toBe('running');
    vi.advanceTimersByTime(1_000);
    expect(manager.getTask('explicit-1')?.status).toBe('failed');
    vi.useRealTimers();
  });

  it('captures the resolved timeout at arm time so a later settings change cannot break the callback', () => {
    vi.useFakeTimers();
    let policy: Record<string, unknown> = {
      'task-default-timeout-seconds': 1,
      'task-max-timeout-seconds': 1,
    };
    const manager = new AsyncTaskManager(5, () => policy);
    manager.registerTask({
      id: 'midrun-1',
      subagentName: 'test',
      goalPrompt: 'goal',
      abortController: new AbortController(),
    });
    // A mid-run settings change to an invalid value (0) would make a re-reading
    // watchdog throw; the captured 1s value must still fire cleanly.
    policy = { 'task-default-timeout-seconds': 0 };
    vi.advanceTimersByTime(61_000);
    expect(manager.getTask('midrun-1')?.status).toBe('failed');
    vi.useRealTimers();
  });
});
