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
 * state, bounded by the timeout the launch path resolved for it plus a grace
 * margin (Class 2, #4151). An explicitly unbounded launch resolves to
 * `timeoutSeconds: undefined` and must never be failed by the watchdog. The
 * grace is 60s; these tests use tiny per-task timeouts so the deadline is
 * cheap to advance past under fake timers.
 */

import { describe, it, expect, vi } from 'bun:test';
import { AsyncTaskManager } from './asyncTaskManager.js';

function makeManager() {
  return new AsyncTaskManager(5);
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
      timeoutSeconds: 1,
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
      timeoutSeconds: 1,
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
      timeoutSeconds: 1,
    });
    manager.cancelTask('double-1');
    vi.advanceTimersByTime(120_000);
    // cancelTask cleared the watchdog, so the status is still cancelled.
    expect(manager.getTask('double-1')?.status).toBe('cancelled');
    vi.useRealTimers();
  });

  it('arms no watchdog for an explicitly unbounded task, even far past the shipped bound', () => {
    vi.useFakeTimers();
    const manager = makeManager();
    manager.registerTask({
      id: 'unbounded-1',
      subagentName: 'test',
      goalPrompt: 'goal',
      abortController: new AbortController(),
      timeoutSeconds: undefined,
    });
    // 16 minutes: past the shipped 900s default + 60s grace that a bounded
    // task would hit. The task must still be running, and its eventual result
    // must be deliverable (regression: the watchdog used to fail unbounded
    // tasks at the policy default and discard their output).
    vi.advanceTimersByTime(16 * 60 * 1000);
    expect(manager.getTask('unbounded-1')?.status).toBe('running');
    manager.completeTask('unbounded-1', {
      emitted_vars: { result: 'late but real' },
      terminate_reason: 'GOAL',
    });
    expect(manager.getTask('unbounded-1')?.status).toBe('completed');
    expect(manager.getTask('unbounded-1')?.output).toStrictEqual({
      emitted_vars: { result: 'late but real' },
      terminate_reason: 'GOAL',
    });
    vi.useRealTimers();
  });

  it('bounds the deadline by the per-task resolved timeout above the shipped default', () => {
    vi.useFakeTimers();
    // The launch path resolved 120s for this task (above the shipped 900s
    // default fallback), so the watchdog must use the resolved value.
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

  it('falls back to the shipped bound when the registration omits timeoutSeconds entirely', () => {
    vi.useFakeTimers();
    const manager = makeManager();
    manager.registerTask({
      id: 'legacy-1',
      subagentName: 'test',
      goalPrompt: 'goal',
      abortController: new AbortController(),
    });
    // Legacy callers never resolved a timeout; the shipped 900s default +
    // 60s grace still bounds them so they reach a terminal state.
    vi.advanceTimersByTime(900_000 + 59_000);
    expect(manager.getTask('legacy-1')?.status).toBe('running');
    vi.advanceTimersByTime(2_000);
    expect(manager.getTask('legacy-1')?.status).toBe('failed');
    vi.useRealTimers();
  });
});
