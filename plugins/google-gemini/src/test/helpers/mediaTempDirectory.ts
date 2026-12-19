/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared temp-directory lifecycle for provider media-store tests. Callers
 * invoke this once inside a describe block and use the returned accessor as
 * the store root; the directory is removed after each test.
 */
import { afterEach, beforeEach } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function useMediaTempDirectory(prefix: string): () => string {
  let directory = '';
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), prefix));
  });
  afterEach(async () => {
    if (directory === '') return;
    const target = directory;
    // Reset before removing so a failed rm never leaks the path into the
    // next test's beforeEach overwrite.
    directory = '';
    await rm(target, { recursive: true, force: true });
  });
  return () => directory;
}
