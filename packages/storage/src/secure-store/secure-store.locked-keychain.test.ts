/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Issue #4162: from an SSH session (or a tmux server first started over SSH)
 * the macOS login keychain is locked to the session. The native binding then
 * reports every stored credential as absent, and writes fail with
 * "User interaction is not allowed". A caller that found no credential at all
 * can ask the store whether the keychain is reachable and report the lock
 * instead of "nothing is stored". Ordinary reads and writes keep their
 * behaviour: they degrade to the encrypted fallback without latching the
 * keyring off, as before.
 */

import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  setSystemTime,
} from 'bun:test';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import {
  SecureStore,
  SecureStoreError,
  resetOsKeyringSessionForTesting,
  type KeyringAdapter,
} from './secure-store.js';
import { classifyError } from './classify-error.js';
import { isOsKeyringSessionDisabled } from './keyring-session-state.js';

const SERVICE = 'issue4162-locked-keychain';
const KEY = 'claudecode:default';
const INTERACTION_NOT_ALLOWED =
  'Platform failure: User interaction is not allowed.\n\nCaused by:\n    User interaction is not allowed.';
const LINUX_COLLECTION_LOCKED =
  "Couldn't access platform secure storage: SS error: object locked";
const FIXED_MACHINE_SECRET = async (): Promise<Buffer | null> =>
  Buffer.alloc(32, 7);

/** A keyring that reads every entry as absent and rejects writes with `message`. */
function refusingKeychain(
  message: string,
): KeyringAdapter & { writes: () => number } {
  let writes = 0;
  return {
    writes: () => writes,
    getPassword: async () => null,
    setPassword: async () => {
      writes += 1;
      throw new Error(message);
    },
    deletePassword: async () => false,
    findCredentials: async () => [],
  };
}

function createStore(
  dir: string,
  keyring: KeyringAdapter | null,
  detectSessionLockedKeychain = true,
): SecureStore {
  return new SecureStore(SERVICE, {
    fallbackDir: dir,
    lockDir: path.join(dir, 'locks'),
    keyringLoader: async () => keyring,
    fallbackPolicy: 'allow',
    machineSecretLoader: FIXED_MACHINE_SECRET,
    detectSessionLockedKeychain,
  });
}

describe('issue #4162 keychain locked to the session', () => {
  let dir: string;

  beforeEach(async () => {
    resetOsKeyringSessionForTesting();
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'llxprt-4162-keychain-'));
  });

  afterEach(async () => {
    resetOsKeyringSessionForTesting();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('keeps classifying "User interaction is not allowed" as unavailable', () => {
    expect(classifyError(new Error(INTERACTION_NOT_ALLOWED))).toBe(
      'UNAVAILABLE',
    );
  });

  it('reports the keychain as locked to this session with the unlock remediation', async () => {
    const store = createStore(dir, refusingKeychain(INTERACTION_NOT_ALLOWED));

    const check = store.assertKeychainReachable();

    await expect(check).rejects.toBeInstanceOf(SecureStoreError);
    await expect(check).rejects.toMatchObject({ code: 'LOCKED' });
    await expect(check).rejects.toThrow(/security unlock-keychain/);
  });

  it('notices a keychain that became locked after an earlier check passed', async () => {
    let locked = false;
    const keychain: KeyringAdapter = {
      getPassword: async () => null,
      setPassword: async () => {
        if (locked) throw new Error(INTERACTION_NOT_ALLOWED);
      },
      deletePassword: async () => true,
      findCredentials: async () => [],
    };
    const store = createStore(dir, keychain);
    await store.assertKeychainReachable();

    locked = true;
    setSystemTime(new Date(Date.now() + 2 * 60_000));
    try {
      await expect(store.assertKeychainReachable()).rejects.toMatchObject({
        code: 'LOCKED',
      });
    } finally {
      setSystemTime();
    }
  });

  it('reuses a recent probe instead of writing to the keychain again', async () => {
    const keychain = refusingKeychain(INTERACTION_NOT_ALLOWED);
    const store = createStore(dir, keychain);
    await store.assertKeychainReachable().catch(() => undefined);

    await expect(store.assertKeychainReachable()).rejects.toMatchObject({
      code: 'LOCKED',
    });
    expect(keychain.writes()).toBe(1);
  });

  it('keeps ordinary reads and writes on the encrypted fallback without latching', async () => {
    const store = createStore(dir, refusingKeychain(INTERACTION_NOT_ALLOWED));
    await store.assertKeychainReachable().catch(() => undefined);

    expect(await store.get(KEY)).toBeNull();
    expect(await store.list({ strict: true })).toStrictEqual([]);
    await store.set(KEY, 'saved-over-ssh');
    expect(await store.get(KEY)).toBe('saved-over-ssh');
    expect(isOsKeyringSessionDisabled()).toBe(false);
  });

  it('does not probe where a session-locked keychain cannot exist', async () => {
    const keychain = refusingKeychain(INTERACTION_NOT_ALLOWED);
    const store = createStore(dir, keychain, false);

    await expect(store.assertKeychainReachable()).resolves.toBeUndefined();
    expect(keychain.writes()).toBe(0);
  });

  it('treats a locked Linux collection as reachable, keeping the encrypted fallback', async () => {
    const store = createStore(dir, refusingKeychain(LINUX_COLLECTION_LOCKED));

    await expect(store.assertKeychainReachable()).resolves.toBeUndefined();
    expect(await store.get(KEY)).toBeNull();
  });

  it('treats a machine without any keyring backend as reachable', async () => {
    const store = createStore(dir, null);

    await expect(store.assertKeychainReachable()).resolves.toBeUndefined();
    expect(await store.get(KEY)).toBeNull();
  });
});

describe('issue #4162 empty keyring listings', () => {
  let dir: string;

  beforeEach(async () => {
    resetOsKeyringSessionForTesting();
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'llxprt-4162-listing-'));
  });

  afterEach(async () => {
    resetOsKeyringSessionForTesting();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('re-reads a listing that comes back empty once before believing it', async () => {
    let calls = 0;
    const keyring: KeyringAdapter = {
      getPassword: async () => 'stored',
      setPassword: async () => undefined,
      deletePassword: async () => true,
      findCredentials: async () => {
        calls += 1;
        return calls === 1
          ? []
          : [
              { account: 'claudecode:default', password: 'x' },
              { account: 'claudecode:claudius', password: 'y' },
            ];
      },
    };

    expect(
      await createStore(dir, keyring).list({ strict: true }),
    ).toStrictEqual(['claudecode:claudius', 'claudecode:default']);
  });
});
