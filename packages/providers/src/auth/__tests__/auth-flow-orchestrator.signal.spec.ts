/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  OAuthUIBridge,
  type AuthLockLease,
  type ISecureStore,
} from '@vybestack/llxprt-code-auth';
import { KeyringTokenStore } from '@vybestack/llxprt-code-auth';
import { AuthFlowOrchestrator } from '../auth-flow-orchestrator.js';
import { ProviderRegistry } from '../provider-registry.js';
import type {
  BucketFailoverOAuthManagerLike,
  OAuthProvider,
  OAuthToken,
  TokenStore,
} from '../types.js';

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

function makeToken(accessToken: string): OAuthToken {
  return {
    access_token: accessToken,
    refresh_token: `refresh-${accessToken}`,
    token_type: 'Bearer',
    expiry: Math.floor(Date.now() / 1000) + 3600,
  };
}

interface Deferred {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

function createDeferred(): Deferred {
  let resolvePromise = (): void => {
    throw new Error('Deferred promise was not initialized');
  };
  const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve;
  });
  return { promise, resolve: resolvePromise };
}

interface Settleable extends Deferred {
  readonly reject: (error: unknown) => void;
}

function createSettleable(): Settleable {
  let resolvePromise = (): void => {
    throw new Error('Settleable promise was not initialized');
  };
  let rejectPromise = (_error: unknown): void => {
    throw new Error('Settleable promise was not initialized');
  };
  const promise = new Promise<void>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

class GatedTokenStore extends KeyringTokenStore {
  private nextSaveGate:
    | { readonly started: Deferred; readonly release: Deferred }
    | undefined;

  private nextRemoveFailure: Error | undefined;

  private readonly lockRelease = createSettleable();

  /**
   * Settles only after the auth-lock release I/O has finished. The
   * orchestrator rejects a cancelled caller before the shared flight's
   * finally block releases the lock, so teardown must wait on this event.
   */
  get lockReleased(): Promise<void> {
    return this.lockRelease.promise;
  }

  override async acquireAuthLock(
    ...args: Parameters<KeyringTokenStore['acquireAuthLock']>
  ): Promise<AuthLockLease | false> {
    const lease = await super.acquireAuthLock(...args);
    if (lease === false) return false;
    return {
      ...lease,
      release: async () => {
        try {
          await lease.release();
        } catch (error) {
          this.lockRelease.reject(error);
          throw error;
        }
        this.lockRelease.resolve();
      },
    };
  }

  failNextRemove(error: Error): void {
    this.nextRemoveFailure = error;
  }

  gateNextSave(): { readonly started: Deferred; readonly release: Deferred } {
    const gate = { started: createDeferred(), release: createDeferred() };
    this.nextSaveGate = gate;
    return gate;
  }

  override async saveToken(
    provider: string,
    token: OAuthToken,
    bucket?: string,
  ): Promise<void> {
    const gate = this.nextSaveGate;
    if (gate) {
      this.nextSaveGate = undefined;
      gate.started.resolve();
      await gate.release.promise;
    }
    await super.saveToken(provider, token, bucket);
  }
  override async removeToken(provider: string, bucket?: string): Promise<void> {
    const failure = this.nextRemoveFailure;
    if (failure) {
      this.nextRemoveFailure = undefined;
      throw failure;
    }
    await super.removeToken(provider, bucket);
  }
}

class RecordingOAuthProvider implements OAuthProvider {
  readonly name = 'recording';
  private readonly receivedSignals: Array<AbortSignal | undefined> = [];
  private attempts = 0;

  constructor(private readonly firstFailure?: unknown) {}

  async initiateAuth(signal?: AbortSignal): Promise<OAuthToken> {
    this.receivedSignals.push(signal);
    this.attempts += 1;
    if (this.attempts === 1 && this.firstFailure !== undefined) {
      throw this.firstFailure;
    }
    return makeToken(`attempt-${this.attempts}`);
  }

  async getToken(): Promise<OAuthToken | null> {
    return null;
  }

  async refreshToken(): Promise<OAuthToken | null> {
    return null;
  }

  get signals(): ReadonlyArray<AbortSignal | undefined> {
    return [...this.receivedSignals];
  }

  get initiationCount(): number {
    return this.attempts;
  }
}

class GatedOAuthProvider implements OAuthProvider {
  readonly name = 'recording';
  readonly started = createDeferred();
  readonly refreshStarted = createDeferred();
  private readonly receivedSignals: Array<AbortSignal | undefined> = [];
  private attempts = 0;
  private pendingResolve: ((token: OAuthToken) => void) | undefined = undefined;
  private abortRejections: unknown[] = [];
  private refreshResolve: ((token: OAuthToken) => void) | undefined = undefined;
  private refreshDeferred = false;
  private autoComplete = false;

  deferNextRefresh(): void {
    this.refreshDeferred = true;
  }

  autoCompleteNext(): void {
    this.autoComplete = true;
  }

  complete(accessToken: string): void {
    this.pendingResolve?.(makeToken(accessToken));
  }

  resolveRefresh(token: OAuthToken): void {
    this.refreshResolve?.(token);
  }

  async initiateAuth(signal?: AbortSignal): Promise<OAuthToken> {
    this.attempts += 1;
    this.receivedSignals.push(signal);
    if (this.autoComplete) {
      this.autoComplete = false;
      return makeToken(`attempt-${this.attempts}`);
    }
    this.started.resolve();
    return new Promise<OAuthToken>((resolve, reject) => {
      this.pendingResolve = resolve;
      const onAbort = (): void => {
        this.abortRejections.push(signal?.reason);
        reject(signal?.reason);
      };
      if (signal?.aborted === true) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  async getToken(): Promise<OAuthToken | null> {
    return null;
  }

  async refreshToken(): Promise<OAuthToken | null> {
    if (!this.refreshDeferred) {
      return null;
    }
    this.refreshDeferred = false;
    this.refreshStarted.resolve();
    return new Promise<OAuthToken>((resolve) => {
      this.refreshResolve = resolve;
    });
  }

  get signals(): ReadonlyArray<AbortSignal | undefined> {
    return [...this.receivedSignals];
  }

  get flightSignal(): AbortSignal | undefined {
    return this.receivedSignals[0];
  }

  get initiationCount(): number {
    return this.attempts;
  }

  get rejections(): readonly unknown[] {
    return [...this.abortRejections];
  }
}

/**
 * Token store whose first auth-lock acquisition is held until the test
 * releases it, so cancellation can arrive while the orchestrator waits.
 */
class LockGatedTokenStore extends KeyringTokenStore {
  private readonly gate = createDeferred();
  readonly waitingForLock = createDeferred();

  releaseLockAcquisition(): void {
    this.gate.resolve();
  }

  override async acquireAuthLock(
    ...args: Parameters<KeyringTokenStore['acquireAuthLock']>
  ): Promise<AuthLockLease | false> {
    this.waitingForLock.resolve();
    await this.gate.promise;
    return super.acquireAuthLock(...args);
  }
}

function createFacade(tokenStore: TokenStore): BucketFailoverOAuthManagerLike {
  return {
    getSessionBucket: () => undefined,
    setSessionBucket: () => {},
    getOAuthToken: async () => null,
    authenticate: async () => {},
    authenticateMultipleBuckets: async () => {},
    getTokenStore: () => tokenStore,
    forceRefreshToken: async () => null,
  };
}

/** Content identity of a lock file, so "unchanged" is judged by what it holds. */
/**
 * @plan PLAN-20260827-ISSUE2562.P02
 * @requirement REQ-2562-2
 */
describe('AuthFlowOrchestrator signal threading', () => {
  let tempDir: string;
  let tokenStore: KeyringTokenStore;
  let secureStore: ISecureStore;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(join(tmpdir(), 'auth-flow-signal-'));
    secureStore = createInMemorySecureStore();
    tokenStore = new KeyringTokenStore({
      secureStore,
      lockDir: join(tempDir, 'locks'),
    });
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  function createOrchestratorHarness(provider: OAuthProvider): {
    readonly orchestrator: AuthFlowOrchestrator;
    readonly registry: ProviderRegistry;
  } {
    const registry = new ProviderRegistry();
    registry.registerProvider(provider);
    return {
      orchestrator: new AuthFlowOrchestrator(
        tokenStore,
        registry,
        createFacade(tokenStore),
        new OAuthUIBridge(),
      ),
      registry,
    };
  }

  function createOrchestrator(provider: OAuthProvider): AuthFlowOrchestrator {
    return createOrchestratorHarness(provider).orchestrator;
  }

  /**
   * Waits until the auth lock for provider/bucket is acquirable, i.e. the
   * previous attempt's asynchronous lock release (file I/O in its finally
   * block) has completed. A human-triggered retry always lands after this
   * point; a synchronous test retry would race it.
   */
  async function waitForAuthLockRelease(
    provider: string,
    bucket: string,
  ): Promise<void> {
    const lease = await tokenStore.acquireAuthLock(provider, {
      bucket,
      waitMs: 2_000,
    });
    if (lease !== false) {
      await lease.release();
      return;
    }
    throw new Error(
      `Auth lock for ${provider}/${bucket} was never released after cancellation`,
    );
  }

  it('passes the caller signal to the provider', async () => {
    const provider = new RecordingOAuthProvider();
    const orchestrator = createOrchestrator(provider);
    const controller = new AbortController();

    await orchestrator.authenticate('recording', 'work', {
      signal: controller.signal,
    });

    expect(provider.signals).toStrictEqual([controller.signal]);
  });

  it('releases the auth lock after an abort rejection so a retry can proceed', async () => {
    const cancellation = new DOMException('host cancelled auth', 'AbortError');
    const provider = new RecordingOAuthProvider(cancellation);
    const orchestrator = createOrchestrator(provider);
    const controller = new AbortController();

    await expect(
      orchestrator.authenticate('recording', 'work', {
        signal: controller.signal,
      }),
    ).rejects.toBe(cancellation);
    await orchestrator.authenticate('recording', 'work');

    expect(provider.initiationCount).toBe(2);
    expect((await tokenStore.getToken('recording', 'work'))?.access_token).toBe(
      'attempt-2',
    );
  });

  it('does not persist a late browser result or enable OAuth after eviction (REQ-5/P06)', async () => {
    const providerName = 'recording';
    const bucket = 'work';
    const lateToken = makeToken('fixture-evicted-owner');
    const issuerStarted = createDeferred();
    const allowIssuerResult = createDeferred();
    const { orchestrator, registry } = createOrchestratorHarness({
      name: providerName,
      initiateAuth: async (): Promise<OAuthToken> => {
        issuerStarted.resolve();
        await allowIssuerResult.promise;
        return lateToken;
      },
      getToken: async (): Promise<null> => null,
      refreshToken: async (): Promise<null> => null,
    });
    const successor = new KeyringTokenStore({
      secureStore,
      lockDir: join(tempDir, 'locks'),
    });
    const successorToken = makeToken('fixture-successor');
    const authentication = orchestrator.authenticate(providerName, bucket);
    const settled = Promise.allSettled([authentication]);
    let successorLease: AuthLockLease | false = false;

    try {
      await Promise.race([issuerStarted.promise, authentication]);
      const lock = await tokenStore.inspectAuthLock(providerName, bucket);
      expect(lock).toMatchObject({ exists: true, ownerPid: process.pid });
      const originalBytes = await fs.readFile(lock.canonicalPath);

      const forced = await tokenStore.forceRecoverAuthLock(
        providerName,
        bucket,
      );
      expect(forced.recovered).toBe(true);
      successorLease = await successor.acquireAuthLock(providerName, {
        bucket,
        waitMs: 0,
      });
      if (successorLease === false) throw new Error('Expected successor lease');
      const successorBytes = await fs.readFile(lock.canonicalPath);
      expect(successorBytes).not.toStrictEqual(originalBytes);
      await successor.saveToken(providerName, successorToken, bucket);

      allowIssuerResult.resolve();
      await settled;

      expect({
        stored: await successor.getToken(providerName, bucket),
        successorLock: await fs.readFile(lock.canonicalPath),
        evictedOwnerEnabled: registry.isOAuthEnabled(providerName),
      }).toStrictEqual({
        stored: successorToken,
        successorLock: successorBytes,
        evictedOwnerEnabled: false,
      });
    } finally {
      allowIssuerResult.resolve();
      await settled;
      await orchestrator.dispose();
      if (successorLease !== false) await successorLease.release();
    }
  });

  it('does not commit an evicted login refresh over a successor in the same store', async () => {
    const expired = { ...makeToken('expired-fixture'), expiry: 1 };
    await tokenStore.saveToken('recording', expired, 'work');
    const provider = new GatedOAuthProvider();
    provider.deferNextRefresh();
    const { orchestrator, registry } = createOrchestratorHarness(provider);
    const authentication = orchestrator.authenticate('recording', 'work');
    const settled = Promise.allSettled([authentication]);
    try {
      await Promise.race([provider.refreshStarted.promise, authentication]);
      const refreshLock = join(tempDir, 'locks', 'recording-work-refresh.lock');
      const refreshBefore = await fs.readFile(refreshLock);
      expect(
        (await tokenStore.forceRecoverAuthLock('recording', 'work')).recovered,
      ).toBe(true);
      await expect(fs.readFile(refreshLock)).resolves.toStrictEqual(
        refreshBefore,
      );
      const successor = await tokenStore.acquireAuthLock('recording', {
        bucket: 'work',
        waitMs: 0,
      });
      if (successor === false) throw new Error('Expected successor lease');
      const successorToken = makeToken('same-store-successor');
      await successor.runWhileOwned(() =>
        tokenStore.saveToken('recording', successorToken, 'work'),
      );
      provider.resolveRefresh(makeToken('evicted-refresh'));
      await expect(authentication).rejects.toThrow(
        'Auth lock ownership was lost',
      );
      expect(await tokenStore.getToken('recording', 'work')).toStrictEqual(
        successorToken,
      );
      expect(registry.isOAuthEnabled('recording')).toBe(false);
      await successor.release();
    } finally {
      provider.resolveRefresh(makeToken('evicted-refresh'));
      await settled;
      await orchestrator.dispose();
    }
  });

  it('restores the prior credential when cancellation races with persistence', async () => {
    const gatedStore = new GatedTokenStore({
      secureStore: createInMemorySecureStore(),
      lockDir: join(tempDir, 'gated-locks'),
    });
    tokenStore = gatedStore;
    const priorToken: OAuthToken = {
      access_token: 'prior-token',
      token_type: 'Bearer',
      expiry: 1,
    };
    await gatedStore.saveToken('recording', priorToken, 'work');
    const gate = gatedStore.gateNextSave();
    const provider = new RecordingOAuthProvider();
    const { orchestrator, registry } = createOrchestratorHarness(provider);
    const controller = new AbortController();
    const cancellation = new DOMException('host cancelled auth', 'AbortError');

    const authentication = orchestrator.authenticate('recording', 'work', {
      signal: controller.signal,
    });
    await gate.started.promise;
    controller.abort(cancellation);
    gate.release.resolve();

    await expect(authentication).rejects.toBe(cancellation);
    await gatedStore.lockReleased;
    expect(await gatedStore.getToken('recording', 'work')).toStrictEqual(
      priorToken,
    );
    expect(registry.isOAuthEnabled('recording')).toBe(false);
  });

  it('keeps force out of an in-flight credential save and cancellation rollback', async () => {
    const lockDir = join(tempDir, 'force-during-cancel-locks');
    const gatedStore = new GatedTokenStore({ secureStore, lockDir });
    const successor = new KeyringTokenStore({ secureStore, lockDir });
    tokenStore = gatedStore;
    const priorToken = {
      ...makeToken('prior-fixture'),
      refresh_token: '',
      expiry: 1,
    };
    await gatedStore.saveToken('recording', priorToken, 'work');
    const gate = gatedStore.gateNextSave();
    const { orchestrator, registry } = createOrchestratorHarness(
      new RecordingOAuthProvider(),
    );
    const controller = new AbortController();
    const cancellation = new DOMException(
      'cancelled fixture login',
      'AbortError',
    );
    const authentication = orchestrator.authenticate('recording', 'work', {
      signal: controller.signal,
    });
    const settled = Promise.allSettled([authentication]);
    try {
      await Promise.race([gate.started.promise, authentication]);
      controller.abort(cancellation);
      const force = await successor.forceRecoverAuthLock('recording', 'work');
      expect(force.reason).toContain('holds the recovery fence');
      expect(
        await successor.acquireAuthLock('recording', {
          bucket: 'work',
          waitMs: 0,
        }),
      ).toBeFalsy();
    } finally {
      gate.release.resolve();
      await settled;
      await orchestrator.dispose();
    }
    await expect(authentication).rejects.toBe(cancellation);
    expect(await successor.getToken('recording', 'work')).toStrictEqual(
      priorToken,
    );
    expect(registry.isOAuthEnabled('recording')).toBe(false);
  });

  it('removes a newly persisted credential when cancellation races with its first save', async () => {
    const gatedStore = new GatedTokenStore({
      secureStore: createInMemorySecureStore(),
      lockDir: join(tempDir, 'gated-empty-locks'),
    });
    tokenStore = gatedStore;
    const gate = gatedStore.gateNextSave();
    const provider = new RecordingOAuthProvider();
    const { orchestrator, registry } = createOrchestratorHarness(provider);
    const controller = new AbortController();
    const cancellation = new DOMException('host cancelled auth', 'AbortError');

    const authentication = orchestrator.authenticate('recording', 'work', {
      signal: controller.signal,
    });
    await gate.started.promise;
    controller.abort(cancellation);
    gate.release.resolve();

    await expect(authentication).rejects.toBe(cancellation);
    await gatedStore.lockReleased;
    expect(await gatedStore.getToken('recording', 'work')).toBeNull();
    expect(registry.isOAuthEnabled('recording')).toBe(false);
  });

  it('preserves the cancellation reason when rollback storage fails', async () => {
    const gatedStore = new GatedTokenStore({
      secureStore: createInMemorySecureStore(),
      lockDir: join(tempDir, 'gated-failing-rollback-locks'),
    });
    tokenStore = gatedStore;
    const gate = gatedStore.gateNextSave();
    gatedStore.failNextRemove(new Error('rollback storage unavailable'));
    const provider = new RecordingOAuthProvider();
    const { orchestrator, registry } = createOrchestratorHarness(provider);
    const controller = new AbortController();
    const cancellation = new DOMException('host cancelled auth', 'AbortError');

    const authentication = orchestrator.authenticate('recording', 'work', {
      signal: controller.signal,
    });
    await gate.started.promise;
    controller.abort(cancellation);
    gate.release.resolve();

    await expect(authentication).rejects.toBe(cancellation);
    await gatedStore.lockReleased;
    expect(registry.isOAuthEnabled('recording')).toBe(false);
  });

  it('runs signal-less callers on an un-aborted flight signal', async () => {
    // @plan PLAN-20260827-ISSUE2562.P04
    // @requirement REQ-2562-2
    // Signal-less callers cannot detach, so the flight signal they run on
    // must never be aborted on their behalf — their flow completes normally.
    const provider = new RecordingOAuthProvider();
    const orchestrator = createOrchestrator(provider);

    await orchestrator.authenticate('recording', 'work');

    expect(provider.signals.length).toBe(1);
    const flightSignal = provider.signals[0];
    expect(flightSignal).toBeDefined();
    expect(flightSignal?.aborted).toBe(false);
    expect((await tokenStore.getToken('recording', 'work'))?.access_token).toBe(
      'attempt-1',
    );
  });

  it('aborts the in-flight provider flow with the caller reason and keeps the reason on retry', async () => {
    // @plan PLAN-20260827-ISSUE2562.P04
    // @requirement REQ-2562-2
    // The provider must stay pending until the flight signal aborts, then
    // reject with the caller's reason — proving the signal actually reaches
    // the flow. The auth lock must be released so a retry succeeds.
    const cancellation = new DOMException('host cancelled auth', 'AbortError');
    const provider = new GatedOAuthProvider();
    const orchestrator = createOrchestrator(provider);
    const controller = new AbortController();

    const authentication = orchestrator.authenticate('recording', 'work', {
      signal: controller.signal,
    });
    await provider.started.promise;
    controller.abort(cancellation);

    await expect(authentication).rejects.toBe(cancellation);
    expect(provider.rejections).toStrictEqual([cancellation]);
    await waitForAuthLockRelease('recording', 'work');

    provider.autoCompleteNext();
    await orchestrator.authenticate('recording', 'work');
    expect(provider.initiationCount).toBe(2);
    expect((await tokenStore.getToken('recording', 'work'))?.access_token).toBe(
      'attempt-2',
    );
  });

  it('detaching one joined caller leaves the shared flight alive for the others', async () => {
    // @plan PLAN-20260827-ISSUE2562.P04
    // @requirement REQ-2562-2
    // A signal-bearing joiner detaches with its own reason; the underlying
    // flight keeps running for the signal-less owner and commits its token.
    const joinerCancellation = new DOMException(
      'joiner cancelled auth',
      'AbortError',
    );
    const provider = new GatedOAuthProvider();
    const orchestrator = createOrchestrator(provider);

    const owner = orchestrator.authenticate('recording', 'work');
    await provider.started.promise;
    const joinerController = new AbortController();
    const joiner = orchestrator.authenticate('recording', 'work', {
      signal: joinerController.signal,
    });

    joinerController.abort(joinerCancellation);
    await expect(joiner).rejects.toBe(joinerCancellation);
    expect(provider.flightSignal?.aborted).toBe(false);
    expect(provider.initiationCount).toBe(1);

    provider.complete('shared-token');
    await owner;

    expect((await tokenStore.getToken('recording', 'work'))?.access_token).toBe(
      'shared-token',
    );
    expect(provider.initiationCount).toBe(1);
  });

  it('the last departing caller aborts the orphaned shared flight with its own reason', async () => {
    // @plan PLAN-20260827-ISSUE2562.P04
    // @requirement REQ-2562-2
    // When every participant departs while the flow is still running, the
    // last one's reason aborts the flight; no credential is persisted and a
    // fresh caller can retry immediately.
    const firstCancellation = new DOMException(
      'first caller cancelled auth',
      'AbortError',
    );
    const lastCancellation = new DOMException(
      'last caller cancelled auth',
      'AbortError',
    );
    const provider = new GatedOAuthProvider();
    const orchestrator = createOrchestrator(provider);
    const firstController = new AbortController();
    const lastController = new AbortController();

    const first = orchestrator.authenticate('recording', 'work', {
      signal: firstController.signal,
    });
    await provider.started.promise;
    const last = orchestrator.authenticate('recording', 'work', {
      signal: lastController.signal,
    });

    firstController.abort(firstCancellation);
    await expect(first).rejects.toBe(firstCancellation);
    expect(provider.flightSignal?.aborted).toBe(false);

    lastController.abort(lastCancellation);
    await expect(last).rejects.toBe(lastCancellation);
    expect(provider.rejections).toStrictEqual([lastCancellation]);
    expect(await tokenStore.getToken('recording', 'work')).toBeNull();
    await waitForAuthLockRelease('recording', 'work');

    provider.autoCompleteNext();
    await orchestrator.authenticate('recording', 'work');
    expect(provider.initiationCount).toBe(2);
  });

  it('does not commit a refreshed credential when the caller aborts during the refresh', async () => {
    // @plan PLAN-20260827-ISSUE2562.P04
    // @requirement REQ-2562-2
    // The pre-browser refresh path honors cancellation: the refresh result
    // is discarded, the stored credential stays as it was, and no browser
    // flow starts.
    const cancellation = new DOMException('host cancelled auth', 'AbortError');
    const expiredToken: OAuthToken = {
      access_token: 'expired-token',
      refresh_token: 'expired-refresh',
      token_type: 'Bearer',
      expiry: Math.floor(Date.now() / 1000) - 60,
    };
    await tokenStore.saveToken('recording', expiredToken, 'work');
    const provider = new GatedOAuthProvider();
    provider.deferNextRefresh();
    const orchestrator = createOrchestrator(provider);
    const controller = new AbortController();

    const authentication = orchestrator.authenticate('recording', 'work', {
      signal: controller.signal,
    });
    await provider.refreshStarted.promise;
    controller.abort(cancellation);
    provider.resolveRefresh(makeToken('refreshed-token'));

    await expect(authentication).rejects.toBe(cancellation);
    expect(await tokenStore.getToken('recording', 'work')).toStrictEqual(
      expiredToken,
    );
    expect(provider.initiationCount).toBe(0);
  });

  it('honors cancellation that arrives while waiting for the auth lock', async () => {
    // @plan PLAN-20260827-ISSUE2562.P04
    // @requirement REQ-2562-2
    // A caller cancelled during the (bounded, not signal-aware) lock wait
    // must not silently proceed to a successful flow once the lock opens.
    const cancellation = new DOMException('host cancelled auth', 'AbortError');
    const gatedStore = new LockGatedTokenStore({
      secureStore: createInMemorySecureStore(),
      lockDir: join(tempDir, 'lock-wait-locks'),
    });
    tokenStore = gatedStore;
    const provider = new RecordingOAuthProvider();
    const orchestrator = new AuthFlowOrchestrator(
      gatedStore,
      (() => {
        const registry = new ProviderRegistry();
        registry.registerProvider(provider);
        return registry;
      })(),
      createFacade(gatedStore),
      new OAuthUIBridge(),
    );
    const controller = new AbortController();

    const authentication = orchestrator.authenticate('recording', 'work', {
      signal: controller.signal,
    });
    await gatedStore.waitingForLock.promise;
    controller.abort(cancellation);
    gatedStore.releaseLockAcquisition();

    await expect(authentication).rejects.toBe(cancellation);
    expect(provider.initiationCount).toBe(0);
    await orchestrator.dispose();
  });
});
