/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import type { SettingsService } from '@vybestack/llxprt-code-settings';
import {
  AsyncTaskManager,
  type AsyncTaskTimeoutPolicy,
} from '@vybestack/llxprt-code-core/services/asyncTaskManager.js';
import { TaskLaunchOwner } from '../session/task-launch-owner.js';
import type { ShellJobOwner } from '../session/shell-job-owner.js';
import { resolveMaxAsyncTasks } from '@vybestack/llxprt-code-core/config/asyncTaskServices.js';

export async function cleanupFailedShellBootstrap(
  primaryError: unknown,
  taskLaunchOwner: TaskLaunchOwner,
  shellOwner: ShellJobOwner,
): Promise<never> {
  shellOwner.closeAdmission();
  taskLaunchOwner.closeAdmissionAndAbort();
  const cleanup = await Promise.allSettled([
    shellOwner.dispose(),
    taskLaunchOwner.join(),
  ]);
  const failures = cleanup.flatMap((result) =>
    result.status === 'rejected' ? [result.reason] : [],
  );
  if (failures.length > 0) {
    throw new AggregateError(
      [primaryError, ...failures],
      'Agent bootstrap cleanup failed',
    );
  }
  throw primaryError;
}

export function assembleTaskOwner(
  settings: SettingsService,
  borrowed?: AsyncTaskManager,
): TaskLaunchOwner {
  const readMaxTasks = (): number => resolveMaxAsyncTasks(settings);
  // The manager's stale-running watchdog reads the same task-timeout settings
  // the launch path resolves, so a task whose terminal transition never arrives
  // is still failed at the configured bound (Class 2, #4151).
  const readTimeoutPolicy = (): AsyncTaskTimeoutPolicy => ({
    'task-default-timeout-seconds': settings.get(
      'task-default-timeout-seconds',
    ),
    'task-max-timeout-seconds': settings.get('task-max-timeout-seconds'),
  });
  return new TaskLaunchOwner(
    borrowed ?? new AsyncTaskManager(readMaxTasks(), readTimeoutPolicy),
    readMaxTasks,
  );
}
