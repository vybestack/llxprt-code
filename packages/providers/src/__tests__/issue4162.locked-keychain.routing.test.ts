/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Issue #4162: a session whose macOS keychain is locked to it (an SSH login)
 * reads every keychain credential as absent. An `{all}` request that finds no
 * credential at all must say the keychain is locked, not that nothing is
 * stored. A bucket that is readable (from the encrypted fallback) must still
 * serve. The real KeyringTokenStore and SecureStore are used; only the OS
 * keyring adapter is replaced.
 */

import { afterEach, beforeEach, describe, it, expect } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { KeyringTokenStore } from '@vybestack/llxprt-code-auth';
import {
  SecureStore,
  type KeyringAdapter,
} from '@vybestack/llxprt-code-storage';
import { resetOsKeyringSessionForTesting } from '@vybestack/llxprt-code-storage/testing';
import {
  RoutingHarness,
  allSlotsMember,
  runRequest,
  type MemberSpec,
} from './helpers/issue4149-routing-harness.js';

const LOCKED_REMEDIATION = /security unlock-keychain/;

function keychainLockedToSession(): KeyringAdapter {
  return {
    getPassword: async () => null,
    setPassword: async () => {
      throw new Error('Platform failure: User interaction is not allowed.');
    },
    deletePassword: async () => false,
    findCredentials: async () => [],
  };
}

let dir: string;

async function lockedHarness(
  storedSlots: readonly string[],
  opus?: MemberSpec,
): Promise<RoutingHarness> {
  const secureStore = new SecureStore('llxprt-code-oauth', {
    fallbackDir: path.join(dir, 'fallback'),
    lockDir: path.join(dir, 'credential-locks'),
    keyringLoader: async () => keychainLockedToSession(),
    fallbackPolicy: 'allow',
    machineSecretLoader: async () => Buffer.alloc(32, 3),
    detectSessionLockedKeychain: true,
  });
  return RoutingHarness.create({
    ...(opus === undefined ? {} : { opus }),
    credentialStore: new KeyringTokenStore({
      secureStore,
      lockDir: path.join(dir, 'oauth-locks'),
    }),
    storedSlots,
  });
}

function standaloneOptions(
  harness: RoutingHarness,
): ReturnType<RoutingHarness['requestOptions']> {
  return harness.requestOptions('claudecode', {
    metadata: { profileId: harness.opusMember.name },
  });
}

describe('issue #4162 OS keychain locked to the session', () => {
  beforeEach(async () => {
    resetOsKeyringSessionForTesting();
    dir = await mkdtemp(path.join(os.tmpdir(), 'llxprt-4162-locked-'));
  });

  afterEach(async () => {
    resetOsKeyringSessionForTesting();
    await rm(dir, { recursive: true, force: true });
  });

  it('fails an {all} request with the unlock remediation instead of an empty pool', async () => {
    const harness = await lockedHarness([], allSlotsMember('opus'));

    const result = await runRequest(
      harness.standaloneOpus(),
      standaloneOptions(harness),
    );

    expect(String(result.error)).toMatch(LOCKED_REMEDIATION);
    expect(String(result.error)).not.toMatch(/No OAuth credentials are stored/);
    expect(harness.network.trace()).toStrictEqual([]);
  });

  it('still serves from a bucket readable through the encrypted fallback', async () => {
    const harness = await lockedHarness(['b']);

    const result = await runRequest(
      harness.standaloneOpus(),
      standaloneOptions(harness),
    );

    expect(result.error).toBeUndefined();
    expect(harness.network.trace()).toStrictEqual(['opus/b']);
  });

  it('still serves an {all} request from a bucket in the encrypted fallback', async () => {
    const harness = await lockedHarness(['b'], allSlotsMember('opus'));

    const result = await runRequest(
      harness.standaloneOpus(),
      standaloneOptions(harness),
    );

    expect(result.error).toBeUndefined();
    expect(harness.network.trace()).toStrictEqual(['opus/b']);
  });
});
