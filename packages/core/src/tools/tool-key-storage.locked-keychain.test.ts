/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Issue #4162 regression guard: telling a keychain locked to an SSH session
 * apart from a missing OAuth token must not stop tool keys from being read
 * from their own encrypted file when the OS keychain cannot be reached.
 */

import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { ToolKeyStorage, type KeyringAdapter } from './tool-key-storage.js';
import { resetOsKeyringSessionForTesting } from '@vybestack/llxprt-code-storage/testing';

function keychainLockedToSession(): KeyringAdapter {
  return {
    getPassword: async () => null,
    setPassword: async () => {
      throw new Error('Platform failure: User interaction is not allowed.');
    },
    deletePassword: async () => false,
  };
}

describe('ToolKeyStorage with a keychain locked to the session (issue #4162)', () => {
  let toolsDir: string;

  beforeEach(async () => {
    resetOsKeyringSessionForTesting();
    toolsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'llxprt-4162-tools-'));
  });

  afterEach(async () => {
    resetOsKeyringSessionForTesting();
    await fs.rm(toolsDir, { recursive: true, force: true });
  });

  it('still resolves a tool key saved to its encrypted file', async () => {
    await new ToolKeyStorage({
      toolsDir,
      keyringLoader: async () => null,
    }).saveKey('exa', 'exa-key-from-file');

    const storage = new ToolKeyStorage({
      toolsDir,
      keyringLoader: async () => keychainLockedToSession(),
    });

    expect(await storage.resolveKey('exa')).toBe('exa-key-from-file');
  });

  it('saves a tool key on the first attempt', async () => {
    const storage = new ToolKeyStorage({
      toolsDir,
      keyringLoader: async () => keychainLockedToSession(),
    });

    await storage.saveKey('exa', 'exa-key-saved-over-ssh');

    expect(await storage.resolveKey('exa')).toBe('exa-key-saved-over-ssh');
  });
});
