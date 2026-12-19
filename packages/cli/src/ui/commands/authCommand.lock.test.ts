/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthCommandExecutor } from './authCommand.js';
import {
  OAuthManager,
  type OAuthProvider,
  type OAuthToken,
} from '@vybestack/llxprt-code-providers/auth.js';
import {
  KeyringTokenStore,
  type AuthLockStatus,
  type AuthLockRecoveryResult,
  type ISecureStore,
} from '@vybestack/llxprt-code-auth';
import type { MessageActionReturn } from './types.js';

function createMockOAuthManager(): OAuthManager & {
  inspectAuthLock: ReturnType<typeof vi.fn>;
  recoverAuthLock: ReturnType<typeof vi.fn>;
  forceRecoverAuthLock: ReturnType<typeof vi.fn>;
} {
  return {
    getSupportedProviders: vi.fn().mockReturnValue(['codex']),
    isOAuthEnabled: vi.fn().mockReturnValue(true),
    isAuthenticated: vi.fn().mockResolvedValue(true),
    authenticate: vi.fn(),
    logout: vi.fn(),
    logoutAll: vi.fn(),
    logoutAllBuckets: vi.fn(),
    getAuthStatus: vi.fn(),
    getAuthStatusWithBuckets: vi.fn(),
    peekStoredToken: vi.fn(),
    getToken: vi.fn(),
    getOAuthToken: vi.fn(),
    forceRefreshToken: vi.fn(),
    toggleOAuthEnabled: vi.fn(),
    getHigherPriorityAuth: vi.fn(),
    setSessionBucket: vi.fn(),
    getSessionBucket: vi.fn(),
    clearSessionBucket: vi.fn(),
    clearAllSessionBuckets: vi.fn(),
    listBuckets: vi.fn(),
    activateNamedLoginBucket: vi.fn(),
    authenticateMultipleBuckets: vi.fn(),
    configureProactiveRenewalsForProfile: vi.fn(),
    runProactiveRenewal: vi.fn(),
    getTokenStore: vi.fn(),
    getProvider: vi.fn(),
    registerProvider: vi.fn(),
    attachAddItemToProviders: vi.fn(),
    inspectAuthLock: vi.fn(),
    recoverAuthLock: vi.fn(),
    forceRecoverAuthLock: vi.fn(),
    setBrowserProfileAssociation: vi.fn(),
    getBrowserProfileAssociation: vi.fn(),
    clearBrowserProfileAssociation: vi.fn(),
    listBrowserProfileAssociations: vi.fn(),
    getAnthropicUsageInfo: vi.fn(),
    getAllAnthropicUsageInfo: vi.fn(),
    getAllAntigravityUsageInfo: vi.fn(),
    getAllCodexUsageInfo: vi.fn(),
    getAllCodexRateLimitResetCredits: vi.fn(),
  } as unknown as OAuthManager & {
    inspectAuthLock: ReturnType<typeof vi.fn>;
    recoverAuthLock: ReturnType<typeof vi.fn>;
    forceRecoverAuthLock: ReturnType<typeof vi.fn>;
  };
}

function asMessage(
  result: Awaited<ReturnType<AuthCommandExecutor['execute']>>,
): MessageActionReturn {
  if (result.type !== 'message') {
    throw new Error(`Expected message result, got ${result.type}`);
  }
  return result;
}

describe('AuthCommandExecutor lock status/unlock commands (issue #2819)', () => {
  let manager: ReturnType<typeof createMockOAuthManager>;

  beforeEach(() => {
    manager = createMockOAuthManager();
  });

  it('lock status reports absent lock', async () => {
    manager.inspectAuthLock.mockResolvedValue({
      provider: 'codex',
      bucket: 'default',
      exists: false,
      canonicalPath: '/tmp/codex-auth.lock',
      classification: 'absent',
      ownerPid: null,
      ownerHostname: null,
      ownerStartTimeMs: null,
      ownerStartTimeSource: 'unavailable',
      liveness: { status: 'unverifiable' },
      ageMs: null,
      tokenVisibility: { status: 'invalid' },
    } satisfies AuthLockStatus);

    const executor = new AuthCommandExecutor(manager, () => {});
    const result = asMessage(await executor.execute('codex lock status'));

    expect(result.messageType).toBe('info');
    expect(result.content).toContain('No auth lock');
    expect(result.content).not.toContain('--force');
  });

  it('lock status suggests explicit force for unverifiable legacy residue', async () => {
    manager.inspectAuthLock.mockResolvedValue({
      provider: 'codex',
      bucket: 'default',
      exists: true,
      canonicalPath: '/tmp/codex-auth.lock',
      classification: 'legacy',
      ownerPid: 999999,
      ownerHostname: null,
      ownerStartTimeMs: null,
      ownerStartTimeSource: 'unavailable',
      liveness: { status: 'unverifiable' },
      ageMs: 60000,
      tokenVisibility: { status: 'invalid' },
    } satisfies AuthLockStatus);

    const executor = new AuthCommandExecutor(manager, () => {});
    const result = asMessage(await executor.execute('codex lock status'));

    expect(result.messageType).toBe('info');
    expect(result.content).toContain('legacy');
    expect(result.content).toContain('unverifiable');
    expect(result.content).toContain('unlock default --force');
    expect(result.content).not.toContain('--i-have-stopped-all-processes');
  });

  it('lock status preserves an unknown token visibility diagnostic', async () => {
    manager.inspectAuthLock.mockResolvedValue({
      provider: 'codex',
      bucket: 'default',
      exists: true,
      canonicalPath: '/tmp/codex-auth.lock',
      classification: 'versioned',
      ownerPid: 12345,
      ownerHostname: 'myhost',
      ownerStartTimeMs: Date.now(),
      ownerStartTimeSource: 'canonical',
      liveness: { status: 'live' },
      ageMs: 5000,
      tokenVisibility: {
        status: 'unknown',
        diagnostic: 'keychain is locked',
      },
    } satisfies AuthLockStatus);

    const executor = new AuthCommandExecutor(manager, () => {});
    const result = asMessage(await executor.execute('codex lock status'));

    expect(result.content).toContain('unknown (keychain is locked)');
  });

  it('lock status reports a verified-live owner without recovery guidance', async () => {
    manager.inspectAuthLock.mockResolvedValue({
      provider: 'codex',
      bucket: 'default',
      exists: true,
      canonicalPath: '/tmp/codex-auth.lock',
      classification: 'versioned',
      ownerPid: 12345,
      ownerHostname: 'myhost',
      ownerStartTimeMs: Date.now(),
      ownerStartTimeSource: 'canonical',
      liveness: { status: 'live' },
      ageMs: 5000,
      tokenVisibility: { status: 'valid' },
    } satisfies AuthLockStatus);

    const executor = new AuthCommandExecutor(manager, () => {});
    const result = asMessage(await executor.execute('codex lock status'));

    expect(result.messageType).toBe('info');
    expect(result.content).toContain('live');
    expect(result.content).toContain('12345');
    expect(result.content).not.toContain('Recover with');
    expect(result.content).not.toContain('Force-remove with');
  });

  it('unlock recovers a proven-dead lock', async () => {
    manager.recoverAuthLock.mockResolvedValue({
      provider: 'codex',
      bucket: 'default',
      recovered: true,
      reason: 'Lock recovered via fenced takeover',
      canonicalPath: '/tmp/codex-auth.lock',
    } satisfies AuthLockRecoveryResult);

    const executor = new AuthCommandExecutor(manager, () => {});
    const result = asMessage(await executor.execute('codex unlock'));

    expect(manager.recoverAuthLock).toHaveBeenCalledWith('codex', 'default');
    expect(result.messageType).toBe('info');
    expect(result.content).toContain('recovered');
  });

  it('unlock reports failure when owner is live', async () => {
    manager.recoverAuthLock.mockResolvedValue({
      provider: 'codex',
      bucket: 'default',
      recovered: false,
      reason: 'Owner is live, not provably dead',
      canonicalPath: '/tmp/codex-auth.lock',
    } satisfies AuthLockRecoveryResult);

    const executor = new AuthCommandExecutor(manager, () => {});
    const result = asMessage(await executor.execute('codex unlock'));

    expect(result.messageType).toBe('info');
    expect(result.content).toContain('not recovered');
    expect(result.content).toContain('live');
  });

  it('unlock with bucket targets the correct bucket', async () => {
    manager.recoverAuthLock.mockResolvedValue({
      provider: 'codex',
      bucket: 'work',
      recovered: true,
      reason: 'Lock recovered',
      canonicalPath: '/tmp/codex-work-auth.lock',
    } satisfies AuthLockRecoveryResult);

    const executor = new AuthCommandExecutor(manager, () => {});
    const result = asMessage(await executor.execute('codex unlock work'));

    expect(manager.recoverAuthLock).toHaveBeenCalledWith('codex', 'work');
    expect(result.content).toContain('work');
  });

  it('rejects the acknowledgment flag without --force', async () => {
    const executor = new AuthCommandExecutor(manager, () => {});
    const result = asMessage(
      await executor.execute('codex unlock --i-have-stopped-all-processes'),
    );

    expect(result).toMatchObject({
      messageType: 'error',
      content: '--i-have-stopped-all-processes is valid only with --force',
    });
    expect(manager.recoverAuthLock).not.toHaveBeenCalled();
    expect(manager.forceRecoverAuthLock).not.toHaveBeenCalled();
  });

  it('lock status ignores flag-like arguments instead of treating them as a bucket', async () => {
    manager.inspectAuthLock.mockResolvedValue({
      provider: 'codex',
      bucket: 'default',
      exists: false,
      canonicalPath: '/tmp/codex-auth.lock',
      classification: 'absent',
      ownerPid: null,
      ownerHostname: null,
      ownerStartTimeMs: null,
      ownerStartTimeSource: 'unavailable',
      liveness: { status: 'unverifiable' },
      ageMs: null,
      tokenVisibility: { status: 'invalid' },
    } satisfies AuthLockStatus);

    const executor = new AuthCommandExecutor(manager, () => {});
    await executor.execute('codex lock status --verbose');

    expect(manager.inspectAuthLock).toHaveBeenCalledWith('codex', 'default');
  });

  it('lock status surfaces inspection errors as command output', async () => {
    manager.inspectAuthLock.mockRejectedValue(new Error('disk I/O error'));

    const executor = new AuthCommandExecutor(manager, () => {});
    const result = asMessage(await executor.execute('codex lock status'));

    expect(result).toMatchObject({
      messageType: 'error',
      content: 'Failed to inspect lock for codex: disk I/O error',
    });
  });

  it('unlock surfaces recovery errors as command output', async () => {
    manager.recoverAuthLock.mockRejectedValue(
      new Error('lock directory denied'),
    );

    const executor = new AuthCommandExecutor(manager, () => {});
    const result = asMessage(await executor.execute('codex unlock'));

    expect(result).toMatchObject({
      messageType: 'error',
      content: 'Failed to unlock codex: lock directory denied',
    });
  });

  it('unlock surfaces fence cleanup diagnostics after successful recovery', async () => {
    manager.recoverAuthLock.mockResolvedValue({
      provider: 'codex',
      bucket: 'default',
      recovered: true,
      reason: 'Lock recovered via fenced takeover',
      canonicalPath: '/tmp/codex-auth.lock',
      cleanupDiagnostic: 'Recovery fence cleanup failed: permission denied',
    } satisfies AuthLockRecoveryResult);

    const executor = new AuthCommandExecutor(manager, () => {});
    const result = asMessage(await executor.execute('codex unlock'));

    expect(result.content).toContain(
      'Warning: Recovery fence cleanup failed: permission denied',
    );
  });
});

describe('/auth unlock explicit target and ownership (REQ-5/P06)', () => {
  const provider = 'codex';
  const bucket = 'work';
  let lockDir: string;
  let owner: KeyringTokenStore;
  let oauthManager: OAuthManager;
  let executor: AuthCommandExecutor;
  let secureStore: ISecureStore;

  beforeEach(async () => {
    lockDir = await fs.mkdtemp(join(tmpdir(), 'auth-unlock-command-'));
    const credentials = new Map<string, string>();
    secureStore = {
      get: async (key): Promise<string | null> => credentials.get(key) ?? null,
      set: async (key, value): Promise<void> =>
        void credentials.set(key, value),
      delete: async (key): Promise<boolean> => credentials.delete(key),
      list: async (): Promise<string[]> => [...credentials.keys()],
      has: async (key): Promise<boolean> => credentials.has(key),
    };
    owner = new KeyringTokenStore({ secureStore, lockDir });
    oauthManager = new OAuthManager(owner);
    const fixtureProvider: OAuthProvider = {
      name: provider,
      initiateAuth: async (): Promise<never> => {
        throw new Error('unlock must not initiate authentication');
      },
      getToken: async (): Promise<null> => null,
      refreshToken: async (): Promise<never> => {
        throw new Error('unlock must not refresh credentials');
      },
    };
    oauthManager.registerProvider(fixtureProvider);
    executor = new AuthCommandExecutor(oauthManager, () => {});
  });

  afterEach(async () => {
    try {
      await oauthManager.dispose();
    } finally {
      await fs.rm(lockDir, { recursive: true, force: true });
    }
  });

  async function readFixtureLocks(): Promise<
    ReadonlyArray<readonly [string, Buffer]>
  > {
    const files = await fs.readdir(lockDir);
    return Promise.all(
      [...files]
        .sort()
        .map(
          async (file): Promise<readonly [string, Buffer]> => [
            file,
            await fs.readFile(join(lockDir, file)),
          ],
        ),
    );
  }

  const invalidUnlocks: ReadonlyArray<readonly [string, string, RegExp]> = [
    ['missing bucket', 'codex unlock --force', /bucket|usage/i],
    [
      'missing bucket with old flag',
      'codex unlock --force --i-have-stopped-all-processes',
      /bucket|usage/i,
    ],
    ['missing provider', 'unlock work --force', /provider|usage/i],
    [
      'unknown provider',
      'no-such-provider unlock work --force',
      /provider|usage/i,
    ],
    ['invalid bucket', 'codex unlock {all} --force', /bucket|usage/i],
    ['unknown flag', 'codex unlock work --force --typo', /--typo|flag|usage/i],
    [
      'duplicate force',
      'codex unlock work --force --force',
      /--force|flag|usage/i,
    ],
    [
      'duplicate old flag',
      'codex unlock work --force --i-have-stopped-all-processes --i-have-stopped-all-processes',
      /flag|usage|duplicate/i,
    ],
    [
      'extra positional',
      'codex unlock work default --force',
      /argument|bucket|usage/i,
    ],
  ];

  it.each(invalidUnlocks)(
    'rejects %s without changing lock files',
    async (_case, args, diagnostic) => {
      // Use recoverable residue so backend refusal cannot mask an invalid command.
      for (const file of ['codex-auth.lock', 'codex-work-auth.lock']) {
        await fs.writeFile(
          join(lockDir, file),
          JSON.stringify({
            version: 1,
            ownerToken: randomUUID(),
            pid: 2_147_483_647,
            hostname: hostname(),
            startTimeMs: 1,
            startTimeSource: 'canonical',
          }),
        );
      }
      const before = await readFixtureLocks();

      const result = asMessage(await executor.execute(args));
      const after = await readFixtureLocks();

      expect(after).toStrictEqual(before);
      expect(result.messageType).toBe('error');
      expect(result.content).toMatch(diagnostic);
    },
  );

  it.each(['--force', '--force --i-have-stopped-all-processes'])(
    'removes only the explicitly named live auth lock with %s and preserves the successor',
    async (flags) => {
      const successor = new KeyringTokenStore({ secureStore, lockDir });
      const targetPath = join(lockDir, 'codex-work-auth.lock');
      const credential: OAuthToken = {
        access_token: 'fixture-stored-credential',
        token_type: 'Bearer',
        expiry: Math.floor(Date.now() / 1000) + 3600,
      };
      await owner.saveToken(provider, credential, bucket);
      const originalLease = await owner.acquireAuthLock(provider, {
        bucket,
        waitMs: 0,
      });
      if (originalLease === false) throw new Error('Expected first auth lease');
      expect(await owner.acquireAuthLock(provider, { waitMs: 0 })).toBeTruthy();
      expect(
        await owner.acquireRefreshLock(provider, { bucket, waitMs: 0 }),
      ).toBeTruthy();
      expect(await owner.inspectAuthLock(provider, bucket)).toMatchObject({
        ownerPid: process.pid,
        liveness: { status: 'live' },
      });
      const before = await readFixtureLocks();
      const original = await fs.readFile(targetPath);

      const plain = asMessage(await executor.execute('codex unlock work'));
      const afterPlain = await readFixtureLocks();
      expect(plain.content).toMatch(/live/i);
      expect(afterPlain).toStrictEqual(before);

      const forced = asMessage(
        await executor.execute(`codex unlock work ${flags}`),
      );
      expect(forced.content).toMatch(/succeeded|removed/i);
      expect(await readFixtureLocks()).toStrictEqual(
        before.filter(([file]) => file !== 'codex-work-auth.lock'),
      );
      expect(await owner.getToken(provider, bucket)).toStrictEqual(credential);

      const successorLease = await successor.acquireAuthLock(provider, {
        bucket,
        waitMs: 0,
      });
      if (successorLease === false)
        throw new Error('Expected successor auth lease');
      const successorBytes = await fs.readFile(targetPath);
      expect(successorBytes).not.toStrictEqual(original);

      await originalLease.release();

      const afterOwnerRelease = await fs.readFile(targetPath);
      expect(afterOwnerRelease).toStrictEqual(successorBytes);
      await successorLease.release();
      await expect(fs.stat(targetPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    },
  );
});
