/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Issue #4162: a session whose macOS keychain is locked to it (an SSH login)
 * reads every keychain credential as absent. A request that finds no
 * credential in any bucket must say the keychain is locked, not that nothing
 * is stored or that the user should log in. A bucket that is readable (from
 * the encrypted fallback) must still serve, and listing buckets stays a plain
 * listing. The real KeyringTokenStore and SecureStore are used; only the OS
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
  return harnessWithKeychain(storedSlots, keychainLockedToSession(), opus);
}

async function harnessWithKeychain(
  storedSlots: readonly string[],
  keychain: KeyringAdapter,
  opus?: MemberSpec,
): Promise<RoutingHarness> {
  const secureStore = new SecureStore('llxprt-code-oauth', {
    fallbackDir: path.join(dir, 'fallback'),
    lockDir: path.join(dir, 'credential-locks'),
    keyringLoader: async () => keychain,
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

  it('fails an ordered-bucket request with no readable credential with the unlock remediation', async () => {
    const harness = await lockedHarness([]);

    const result = await runRequest(
      harness.standaloneOpus(),
      standaloneOptions(harness),
    );

    expect(String(result.error)).toMatch(LOCKED_REMEDIATION);
    expect(harness.network.trace()).toStrictEqual([]);
    expect(harness.issuer.initiateAuthCalls).toBe(0);
  });

  it('fails a single-bucket load-balancer member with no readable credential with the unlock remediation', async () => {
    const harness = await lockedHarness([], { name: 'opus', buckets: ['a'] });
    const lb = harness.registerLoadBalancer('failover', [
      harness.opusSubProfile(),
      harness.opusSubProfile({ name: 'opus-b', buckets: ['b'] }),
    ]);

    const result = await runRequest(
      lb,
      harness.requestOptions('load-balancer'),
    );

    expect(String(result.error)).toMatch(LOCKED_REMEDIATION);
    expect(harness.network.trace()).toStrictEqual([]);
  });

  it('keeps the login advice when the keychain is reachable and simply empty', async () => {
    const reachableEmpty: KeyringAdapter = {
      getPassword: async () => null,
      setPassword: async () => undefined,
      deletePassword: async () => false,
      findCredentials: async () => [],
    };
    const harness = await harnessWithKeychain([], reachableEmpty);

    const result = await runRequest(
      harness.standaloneOpus(),
      standaloneOptions(harness),
    );

    expect(String(result.error)).not.toMatch(LOCKED_REMEDIATION);
    expect(String(result.error)).toMatch(/\/auth claudecode login/);
  });

  it('lists no buckets for a provider without credentials instead of failing', async () => {
    const harness = await lockedHarness([]);

    expect(await harness.oauth.listBuckets('codex')).toStrictEqual([]);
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
