/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { promises as fs } from 'node:fs';
import { hostname as nodeHostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IDebugLogger, ISecureStore } from '../interfaces/index.js';
import { KeyringTokenStore } from '../keyring-token-store.js';
import {
  buildCurrentProcessOwnerMetadata,
  parseOwnerMetadata,
  serializeOwnerMetadata,
  type LockOwnerMetadata,
} from '../lock-owner.js';
import {
  forceRecoverAuthLock,
  recoverAuthLock,
  type LockRecoveryDeps,
} from '../lock-inspection-ops.js';

function createInMemorySecureStore(): ISecureStore {
  const entries = new Map<string, string>();
  return {
    get: async (key) => entries.get(key) ?? null,
    set: async (key, value) => void entries.set(key, value),
    delete: async (key) => entries.delete(key),
    list: async () => [...entries.keys()],
    has: async (key) => entries.has(key),
  };
}

function createNoOpLogger(): IDebugLogger {
  return {
    debug: () => {},
    error: () => {},
    warn: () => {},
    log: () => {},
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function deadOwner(): LockOwnerMetadata {
  return {
    version: 1,
    ownerToken: 'dead-owner-A-token',
    pid: 2_147_483_647,
    hostname: nodeHostname(),
    startTimeMs: Date.now() - 100_000,
    startTimeSource: 'canonical',
  };
}

async function liveSuccessor(): Promise<LockOwnerMetadata> {
  return {
    ...(await buildCurrentProcessOwnerMetadata(500)),
    ownerToken: 'live-successor-B-token',
  };
}

/** Content identity of a lock file, so "unchanged" is judged by what it holds. */
describe('auth lock recovery successor races', () => {
  let tempDir: string;
  let lockDir: string;
  let lockPath: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(join(tmpdir(), 'auth-successor-race-'));
    lockDir = join(tempDir, 'locks');
    lockPath = join(lockDir, 'codex-auth.lock');
    await fs.mkdir(lockDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  function isEnoent(error: unknown): boolean {
    return (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    );
  }

  async function ignoreEnoent(operation: () => Promise<void>): Promise<void> {
    try {
      await operation();
    } catch (error) {
      if (!isEnoent(error)) {
        throw error;
      }
    }
  }

  async function removeOwnedFile(
    filePath: string,
    ownerToken: string,
  ): Promise<void> {
    await ignoreEnoent(async () => {
      const owner = parseOwnerMetadata(await fs.readFile(filePath, 'utf8'));
      if (owner?.ownerToken === ownerToken) {
        await fs.unlink(filePath);
      }
    });
  }

  async function removeFileIfExists(filePath: string): Promise<void> {
    await ignoreEnoent(() => fs.unlink(filePath));
  }

  function recoveryDeps(
    tryWinFence: LockRecoveryDeps['tryWinFence'],
  ): LockRecoveryDeps {
    return {
      authLockFilePath: () => lockPath,
      getToken: async () => {
        throw new Error('recovery must not read the token store');
      },
      tryWinFence,
      removeOwnedFile,
      removeFileIfExists,
    };
  }

  async function writeOwner(owner: LockOwnerMetadata): Promise<void> {
    await fs.writeFile(lockPath, serializeOwnerMetadata(owner), {
      mode: 0o600,
    });
  }

  it('safe recovery preserves live successor B that replaces dead A after inspection', async () => {
    await writeOwner(deadOwner());
    const successor = await liveSuccessor();
    const deps = recoveryDeps(async () => {
      await writeOwner(successor);
      return 'won';
    });

    const result = await recoverAuthLock(deps, 'codex', 'default');

    expect(result.recovered).toBe(false);
    expect(
      parseOwnerMetadata(await fs.readFile(lockPath, 'utf8')),
    ).toStrictEqual(successor);
  });

  it('forced recovery preserves live successor B that replaces dead A after inspection', async () => {
    await writeOwner(deadOwner());
    const successor = await liveSuccessor();
    const deps = recoveryDeps(async () => {
      await writeOwner(successor);
      return 'won';
    });

    const result = await forceRecoverAuthLock(deps, 'codex', 'default');

    expect(result.recovered).toBe(false);
    expect(
      parseOwnerMetadata(await fs.readFile(lockPath, 'utf8')),
    ).toStrictEqual(successor);
  });

  it('safe recovery reports absence when the lock disappears after winning the fence', async () => {
    await writeOwner(deadOwner());
    const deps = recoveryDeps(async () => {
      await fs.unlink(lockPath);
      return 'won';
    });

    const result = await recoverAuthLock(deps, 'codex', 'default');

    expect(result).toMatchObject({
      recovered: false,
      reason: 'Lock was already absent after fenced takeover',
    });
  });

  it('forced recovery reports absence when the lock disappears after winning the fence', async () => {
    await writeOwner(deadOwner());
    const deps = recoveryDeps(async () => {
      await fs.unlink(lockPath);
      return 'won';
    });

    const result = await forceRecoverAuthLock(deps, 'codex', 'default');

    expect(result).toMatchObject({
      recovered: false,
      reason: 'Lock was already absent after fenced takeover',
    });
  });

  it('forced recovery leaves dead A untouched after losing the fence', async () => {
    const owner = deadOwner();
    await writeOwner(owner);

    const result = await forceRecoverAuthLock(
      recoveryDeps(async () => 'lost'),
      'codex',
      'default',
    );

    expect(result.recovered).toBe(false);
    expect(result.reason).toBe('Another contender holds the recovery fence');
    expect(
      parseOwnerMetadata(await fs.readFile(lockPath, 'utf8')),
    ).toStrictEqual(owner);
  });

  it('cleans an owned fence when fence acquisition throws', async () => {
    await writeOwner(deadOwner());
    const fencePath = `${lockPath}.fence`;
    const deps = recoveryDeps(async (filePath, owner) => {
      await fs.writeFile(filePath, serializeOwnerMetadata(owner), {
        mode: 0o600,
      });
      throw new Error('fence publication failed after ownership');
    });

    await expect(recoverAuthLock(deps, 'codex', 'default')).rejects.toThrow(
      'fence publication failed after ownership',
    );
    await expect(fs.stat(fencePath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('safe recovery removes stable dead A after re-probing it under the fence', async () => {
    await writeOwner(deadOwner());

    const result = await recoverAuthLock(
      recoveryDeps(async () => 'won'),
      'codex',
      'default',
    );

    expect(result.recovered).toBe(true);
    await expect(fs.stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('safe recovery reports fence cleanup failure without masking successful recovery', async () => {
    await writeOwner(deadOwner());
    const deps: LockRecoveryDeps = {
      ...recoveryDeps(async () => 'won'),
      removeOwnedFile: async () => {
        throw new Error('fence cleanup denied');
      },
    };

    const result = await recoverAuthLock(deps, 'codex', 'default');

    expect(result).toMatchObject({
      recovered: true,
      cleanupDiagnostic: 'Recovery fence cleanup failed: fence cleanup denied',
    });
  });

  it('forced recovery reports fence cleanup failure without masking its primary result', async () => {
    await writeOwner(deadOwner());
    const deps: LockRecoveryDeps = {
      ...recoveryDeps(async () => 'won'),
      removeOwnedFile: async () => {
        throw new Error('force fence cleanup denied');
      },
    };

    const result = await forceRecoverAuthLock(deps, 'codex', 'default');

    expect(result).toMatchObject({
      recovered: true,
      cleanupDiagnostic:
        'Recovery fence cleanup failed: force fence cleanup denied',
    });
  });

  it('real store can reacquire after public recovery without poisoned ownership', async () => {
    const store = new KeyringTokenStore({
      secureStore: createInMemorySecureStore(),
      lockDir,
      logger: createNoOpLogger(),
    });
    await writeOwner(deadOwner());

    const recovered = await store.recoverAuthLock('codex', 'default');
    let acquired: Awaited<ReturnType<KeyringTokenStore['acquireAuthLock']>> =
      false;
    try {
      acquired = await store.acquireAuthLock('codex', {
        bucket: 'default',
        waitMs: 2_000,
      });

      expect({
        recovered: recovered.recovered,
        acquired: Boolean(acquired),
      }).toStrictEqual({
        recovered: true,
        acquired: true,
      });
    } finally {
      if (acquired !== false) await acquired.release();
    }
  });

  it('force-removes the explicitly named live auth lock without touching refresh locks', async () => {
    const store = new KeyringTokenStore({
      secureStore: createInMemorySecureStore(),
      lockDir,
      logger: createNoOpLogger(),
    });
    const refreshPath = join(lockDir, 'codex-refresh.lock');
    await fs.writeFile(refreshPath, 'refresh-lock-sentinel', { mode: 0o600 });
    const acquired = await store.acquireAuthLock('codex', {
      bucket: 'named-fixture',
      waitMs: 0,
    });
    expect(acquired).toBeTruthy();

    const result = await store.forceRecoverAuthLock('codex', 'named-fixture');

    expect(result).toMatchObject({
      provider: 'codex',
      bucket: 'named-fixture',
      recovered: true,
    });
    await expect(
      fs.stat(join(lockDir, 'codex-named-fixture-auth.lock')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(refreshPath, 'utf8')).toBe(
      'refresh-lock-sentinel',
    );
  });

  it('only the owning store can release a real successor lock after fixture eviction (REQ-5/P06)', async () => {
    const secureStore = createInMemorySecureStore();
    const owner = new KeyringTokenStore({ secureStore, lockDir });
    const successor = new KeyringTokenStore({ secureStore, lockDir });
    const provider = 'codex';
    const options = { bucket: 'default', waitMs: 0 };
    const first = await owner.acquireAuthLock(provider, options);
    if (first === false) throw new Error('Expected initial lease');
    const ownerBytes = await fs.readFile(lockPath);
    expect(await successor.acquireAuthLock(provider, options)).toBeFalsy();

    await fs.rename(lockPath, join(tempDir, 'evicted-owner.lock'));
    const second = await successor.acquireAuthLock(provider, options);
    if (second === false) throw new Error('Expected successor lease');
    const successorBytes = await fs.readFile(lockPath);
    expect(successorBytes).not.toStrictEqual(ownerBytes);

    await first.release();

    const afterOwnerRelease = await fs.readFile(lockPath);
    expect(afterOwnerRelease).toStrictEqual(successorBytes);
    await second.release();
    await expect(fs.stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('retires only the old lease when the same store acquires a successor', async () => {
    const store = new KeyringTokenStore({
      secureStore: createInMemorySecureStore(),
      lockDir,
    });
    const options = { bucket: 'default', waitMs: 0 };
    const first = await store.acquireAuthLock('codex', options);
    await fs.rename(lockPath, join(tempDir, 'evicted.lock'));
    const second = await store.acquireAuthLock('codex', options);
    if (typeof first !== 'object' || typeof second !== 'object') {
      throw new Error('Both acquisitions must deliver their own lease');
    }
    const before = await fs.readFile(lockPath);
    await first.release();
    await expect(fs.readFile(lockPath)).resolves.toStrictEqual(before);
    await second.release();
    await expect(fs.stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not let force interrupt a release that has already verified its owner', async () => {
    const owner = new KeyringTokenStore({
      secureStore: createInMemorySecureStore(),
      lockDir,
    });
    const contender = new KeyringTokenStore({
      secureStore: createInMemorySecureStore(),
      lockDir,
    });
    const acquired = await owner.acquireAuthLock('codex', { waitMs: 0 });
    expect(acquired).toBeTruthy();
    const unlink = fs.unlink.bind(fs);
    const entered = deferred();
    const resume = deferred();
    let paused = false;
    const spy = vi.spyOn(fs, 'unlink').mockImplementation(async (path) => {
      if (path === lockPath && !paused) {
        paused = true;
        entered.resolve();
        await resume.promise;
      }
      await unlink(path);
    });
    if (acquired === false) throw new Error('Missing lease');
    const release = acquired.release();
    try {
      await Promise.race([entered.promise, release]);
      const result = await contender.forceRecoverAuthLock('codex', 'default');
      expect(result.reason).toContain('holds the recovery fence');
      expect(
        await contender.acquireAuthLock('codex', { waitMs: 0 }),
      ).toBeFalsy();
    } finally {
      resume.resolve();
      await release;
      spy.mockRestore();
    }
  });

  it('leaves a successor published while force is paused before its fence', async () => {
    const store = new KeyringTokenStore({
      secureStore: createInMemorySecureStore(),
      lockDir,
    });
    const first = await store.acquireAuthLock('codex', { waitMs: 0 });
    if (first === false) throw new Error('Expected initial lease');
    const link = fs.link.bind(fs);
    const entered = deferred();
    const resume = deferred();
    let paused = false;
    const spy = vi
      .spyOn(fs, 'link')
      .mockImplementation(async (source, target) => {
        if (target === `${lockPath}.fence` && !paused) {
          paused = true;
          entered.resolve();
          await resume.promise;
        }
        await link(source, target);
      });
    const force = store.forceRecoverAuthLock('codex', 'default');
    try {
      await Promise.race([entered.promise, force]);
      await first.release();
      const successor = await store.acquireAuthLock('codex', { waitMs: 0 });
      if (successor === false) throw new Error('Expected successor lease');
      const before = await fs.readFile(lockPath);
      resume.resolve();
      expect(await force).toMatchObject({
        recovered: false,
        reason: expect.stringContaining('changed'),
      });
      await expect(fs.readFile(lockPath)).resolves.toStrictEqual(before);
      await successor.release();
    } finally {
      resume.resolve();
      spy.mockRestore();
      await force;
    }
  });

  it('reclaims a dead mutation contender and removes its own fence on completion', async () => {
    const store = new KeyringTokenStore({
      secureStore: createInMemorySecureStore(),
      lockDir,
    });
    const lease = await store.acquireAuthLock('codex', { waitMs: 0 });
    expect(lease).toBeTruthy();
    const fencePath = `${lockPath}.fence`;
    await fs.writeFile(fencePath, serializeOwnerMetadata(deadOwner()), {
      mode: 0o600,
    });
    const result = await store.forceRecoverAuthLock('codex', 'default');
    expect(result.recovered).toBe(true);
    expect(await fs.readdir(lockDir)).toStrictEqual([]);
  });

  it('respects a live per-slot reclaim guard after the dead fence generation changes', async () => {
    const store = new KeyringTokenStore({
      secureStore: createInMemorySecureStore(),
      lockDir,
    });
    await writeOwner(deadOwner());
    const fencePath = `${lockPath}.fence`;
    const deadFence = serializeOwnerMetadata({
      ...deadOwner(),
      ownerToken: 'later-dead-fence',
    });
    await fs.writeFile(fencePath, deadFence);
    const guard = join(lockDir, '.auth-reclaim-1-codex-auth.lock.fence');
    await fs.writeFile(guard, serializeOwnerMetadata(await liveSuccessor()));

    const busy = await store.forceRecoverAuthLock('codex', 'default');

    expect(busy.recovered).toBe(false);
    expect(await fs.readFile(fencePath, 'utf8')).toBe(deadFence);

    await fs.writeFile(guard, serializeOwnerMetadata(deadOwner()));
    expect(
      (await store.forceRecoverAuthLock('codex', 'default')).recovered,
    ).toBe(true);
    expect(await fs.readdir(lockDir)).toStrictEqual([]);
  });

  it('serializes a subprocess commit with force and publication, then evicts the live subprocess', async () => {
    const child = spawn(
      process.execPath,
      [
        '--eval',
        `
      import { KeyringTokenStore } from ${JSON.stringify(new URL('../keyring-token-store.ts', import.meta.url).href)};
      const store = new KeyringTokenStore({
        lockDir: ${JSON.stringify(lockDir)},
        secureStore: { get: async () => null, set: async () => {}, delete: async () => false, list: async () => [], has: async () => false },
      });
      const lease = await store.acquireAuthLock('codex', { waitMs: 0 });
      if (lease === false) throw new Error('Subprocess did not acquire the fixture lease');
      const commit = new Promise((resolve) => process.stdin.once('data', resolve));
      const release = new Promise((resolve) => process.stdin.once('end', resolve));
      process.stdin.resume();
      const keepAlive = setInterval(() => {}, 1000);
      await lease.runWhileOwned(async () => {
        console.log('committing');
        await commit;
      });
      console.log('owned');
      await release;
      await lease.release();
      clearInterval(keepAlive);
    `,
      ],
      {
        stdio: ['pipe', 'pipe', 'inherit'],
        cwd: tempDir,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          TZ: 'America/Los_Angeles',
        },
      },
    );
    const exited = once(child, 'exit');
    const output = createInterface({ input: child.stdout });
    const lines = output[Symbol.asyncIterator]();
    const store = new KeyringTokenStore({
      secureStore: createInMemorySecureStore(),
      lockDir,
    });
    try {
      expect((await lines.next()).value).toBe('committing');
      expect(child.exitCode).toBeNull();
      const status = await store.inspectAuthLock('codex', 'default');
      expect(status.ownerPid).toBe(child.pid ?? null);
      expect(status.liveness.status).not.toBe('dead');
      const busy = await store.forceRecoverAuthLock('codex', 'default');
      expect(busy.reason).toContain('holds the recovery fence');
      expect(await store.acquireAuthLock('codex', { waitMs: 0 })).toBe(false);

      child.stdin.write('finish commit\n');
      expect((await lines.next()).value).toBe('owned');
      expect(
        (await store.forceRecoverAuthLock('codex', 'default')).recovered,
      ).toBe(true);
      const successor = await store.acquireAuthLock('codex', { waitMs: 0 });
      if (successor === false) throw new Error('Expected successor lease');
      const before = await fs.readFile(lockPath);
      child.stdin.end();
      expect(await exited).toStrictEqual([0, null]);
      await expect(fs.readFile(lockPath)).resolves.toStrictEqual(before);
      await successor.release();
    } finally {
      if (child.exitCode === null) child.kill();
      await exited;
      output.close();
    }
  });

  it('late release by an evicted owner leaves a successor lock file unchanged', async () => {
    const store = new KeyringTokenStore({
      secureStore: createInMemorySecureStore(),
      lockDir,
      logger: createNoOpLogger(),
    });
    const acquired = await store.acquireAuthLock('codex', {
      bucket: 'default',
      waitMs: 0,
    });
    expect(acquired).toBeTruthy();
    const successor = await liveSuccessor();
    await fs.writeFile(lockPath, serializeOwnerMetadata(successor), {
      mode: 0o600,
    });

    if (acquired === false) throw new Error('Expected initial lease');
    await acquired.release();

    expect(
      parseOwnerMetadata(await fs.readFile(lockPath, 'utf8')),
    ).toStrictEqual(successor);
  });
});
