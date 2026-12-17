/**
 * @license
 * Copyright 2025 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Keyring-backed OAuth token storage implementing the TokenStore interface.
 *
 * Delegates credential CRUD to ISecureStore (injected via DI) and uses
 * filesystem-based advisory locks (O_EXCL) for refresh concurrency control.
 *
 * @plan PLAN-20260213-KEYRINGTOKENSTORE.P06, PLAN-20260608-ISSUE1586.P09
 * @requirement R1.1, R1.2, R1.3, REQ-AUTH-001.1
 */

import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { basename, join } from 'node:path';
import {
  OAuthTokenSchema,
  type OAuthToken,
  type BucketStats,
} from './types.js';
import {
  type TokenStore,
  type AuthLockStatus,
  type AuthLockRecoveryResult,
  type AuthLockLease,
} from './token-store.js';
import {
  type IDebugLogger,
  type ISecureStore,
  isRuntimeReplacedStoreError,
} from './interfaces/index.js';
import {
  buildCurrentProcessOwnerMetadata,
  parseOwnerMetadata,
  parseLegacyLockRecord,
  probeOwnerLiveness,
  serializeOwnerMetadata,
  type LockOwnerMetadata,
} from './lock-owner.js';
import {
  inspectAuthLock as inspectAuthLockOps,
  recoverAuthLock as recoverAuthLockOps,
  forceRecoverAuthLock as forceRecoverAuthLockOps,
  type LockInspectionDeps,
  type LockRecoveryDeps,
  type OwnerFingerprint,
} from './lock-inspection-ops.js';

const NAME_REGEX = /^[a-zA-Z0-9._@-]{1,64}$/;
const DEFAULT_BUCKET = 'default';
const DEFAULT_LOCK_WAIT_MS = 10_000;
const LOCK_BACKOFF_BASE_MS = 100;
const LOCK_BACKOFF_CAP_MS = 2_000;
const LOCK_BACKOFF_JITTER_MS = 50;

const WINDOWS_RELEASE_RETRY_ATTEMPTS = 10;
const WINDOWS_RELEASE_RETRY_DELAY_MS = 25;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function waitUntilDeadline<T>(
  promise: Promise<T>,
  deadline: number,
  fallback: T,
): Promise<T> {
  const remaining = Math.max(0, deadline - Date.now());
  return new Promise((resolve) => {
    const timeout = setTimeout(() => resolve(fallback), remaining);
    promise
      .then(resolve, () => resolve(fallback))
      .finally(() => {
        clearTimeout(timeout);
      });
  });
}

/**
 * Compute the next bounded randomized/exponential backoff delay.
 *
 * Replaces fixed synchronized polling so multiple contenders for the same
 * provider+bucket do not all hammer the lock file on the same cadence. The
 * delay grows exponentially from `base` up to `cap`, with a small uniform
 * jitter so independent contenders desynchronize over time.
 */
export function computeBackoffDelay(
  attempt: number,
  base: number,
  cap: number,
  jitter: number,
  random: () => number = Math.random,
): number {
  const exponent = Math.min(attempt, 16);
  const jitterRange = Math.min(jitter, cap);
  const exp = Math.min(cap - jitterRange, base * 2 ** exponent);
  return exp + Math.floor(random() * jitterRange);
}

export class KeyringTokenStore implements TokenStore {
  private static readonly NO_OP_LOGGER: IDebugLogger = {
    debug: () => {},
    error: () => {},
    warn: () => {},
    log: () => {},
  };

  private readonly secureStore: ISecureStore;
  private readonly logger: IDebugLogger;
  private readonly lockDir: string;
  private readonly currentProcessOwnerMetadataBuilder: () => Promise<LockOwnerMetadata>;
  private readonly heldTokens: Map<string, string> = new Map();

  constructor(options?: {
    secureStore: ISecureStore;
    lockDir: string;
    logger?: IDebugLogger;
    currentProcessOwnerMetadataBuilder?: () =>
      | LockOwnerMetadata
      | Promise<LockOwnerMetadata>;
  }) {
    if (options?.secureStore === undefined) {
      throw new Error(
        'KeyringTokenStore requires an ISecureStore instance. ' +
          'Use createKeyringTokenStore() from core.',
      );
    }
    if (typeof options.lockDir !== 'string' || options.lockDir.trim() === '') {
      throw new Error(
        'KeyringTokenStore requires a lockDir (OAuth advisory lock directory). ' +
          'Use createKeyringTokenStore() from core, which injects ' +
          'Storage.getOAuthLocksDir().',
      );
    }
    this.secureStore = options.secureStore;
    this.logger = options.logger ?? KeyringTokenStore.NO_OP_LOGGER;
    this.lockDir = options.lockDir;
    this.currentProcessOwnerMetadataBuilder = async () =>
      options.currentProcessOwnerMetadataBuilder?.() ??
      buildCurrentProcessOwnerMetadata();
  }

  private validateName(name: string, label: string): void {
    if (typeof name !== 'string' || !NAME_REGEX.test(name)) {
      throw new Error(
        `Invalid ${label} name: "${name}". Allowed: letters, numbers, dashes, underscores, dots, @ (1-64 chars).`,
      );
    }
  }

  private accountKey(provider: string, bucket?: string): string {
    const resolvedBucket = bucket ?? DEFAULT_BUCKET;
    this.validateName(provider, 'provider');
    this.validateName(resolvedBucket, 'bucket');
    return `${provider}:${resolvedBucket}`;
  }

  private hashIdentifier(key: string): string {
    let h = 0x811c9dc5;
    for (let i = 0; i < key.length; i++) {
      h ^= key.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  private lockFilePath(provider: string, bucket?: string): string {
    const resolved = bucket ?? DEFAULT_BUCKET;
    if (resolved === DEFAULT_BUCKET) {
      return join(this.lockDir, `${provider}-refresh.lock`);
    }
    return join(this.lockDir, `${provider}-${resolved}-refresh.lock`);
  }

  private authLockFilePath(provider: string, bucket?: string): string {
    const resolved = bucket ?? DEFAULT_BUCKET;
    if (resolved === DEFAULT_BUCKET) {
      return join(this.lockDir, `${provider}-auth.lock`);
    }
    return join(this.lockDir, `${provider}-${resolved}-auth.lock`);
  }

  private async ensureLockDir(): Promise<void> {
    await fs.mkdir(this.lockDir, { recursive: true, mode: 0o700 });
  }

  private async acquireLock(
    lockPath: string,
    waitMs: number,
    onWait?: () => Promise<boolean>,
  ): Promise<boolean> {
    if (this.heldTokens.has(lockPath)) {
      return false;
    }

    await this.ensureLockDir();
    const owner = await this.currentProcessOwnerMetadataBuilder();
    const deadline = Date.now() + Math.max(0, waitMs);

    this.logger.debug(`[acquireLock] wait=${waitMs}`);

    let attempt = 0;
    let firstAttempt = true;
    while (firstAttempt || Date.now() < deadline) {
      firstAttempt = false;
      const acquired = await this.tryCreateLock(lockPath, owner);
      if (acquired) {
        return true;
      }
      if (Date.now() >= deadline) {
        return false;
      }
      const recovered = await this.maybeRecoverDeadOwnerLock(
        lockPath,
        owner,
        Math.max(0, deadline - Date.now()),
      );
      if (recovered) {
        return true;
      }
      if (
        onWait !== undefined &&
        (await waitUntilDeadline(onWait(), deadline, false))
      ) {
        return false;
      }

      const delay = computeBackoffDelay(
        attempt,
        LOCK_BACKOFF_BASE_MS,
        LOCK_BACKOFF_CAP_MS,
        LOCK_BACKOFF_JITTER_MS,
      );
      attempt += 1;
      await sleep(Math.min(delay, Math.max(0, deadline - Date.now())));
    }

    return false;
  }

  /**
   * Publishes a complete owner record through a same-directory temporary file.
   * The hard-link claim is atomic and never replaces an existing owner.
   */
  private async publishOwnerFile(
    targetPath: string,
    owner: LockOwnerMetadata,
  ): Promise<boolean> {
    const temporaryPath = `${targetPath}.${owner.ownerToken}.tmp`;
    let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
    try {
      handle = await fs.open(temporaryPath, 'wx', 0o600);
      await handle.writeFile(serializeOwnerMetadata(owner), 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      try {
        await fs.link(temporaryPath, targetPath);
      } catch (error) {
        if (isErrnoCode(error, 'EEXIST') || isWindowsLockContention(error)) {
          return false;
        }
        throw error;
      }
      return true;
    } finally {
      await handle?.close().catch(() => undefined);
      await fs.unlink(temporaryPath).catch(() => undefined);
    }
  }

  private async tryCreateLock(
    lockPath: string,
    owner: LockOwnerMetadata,
  ): Promise<boolean> {
    const published = await this.publishOwnerFile(lockPath, owner);
    if (published) {
      this.heldTokens.set(lockPath, owner.ownerToken);
    }
    return published;
  }

  /**
   * Coordinated/fenced takeover protocol for a lock whose owner is provably
   * dead on the current host.
   *
   * When `acquireLock` observes EEXIST, it reads the existing payload and
   * probes owner liveness. If the owner is provably dead (PID gone on this
   * host, or the PID was recycled to us with a different process-start
   * identity), this method runs a fenced takeover:
   *
   *   1. Exactly one contender wins an O_EXCL fence file
   *      (`<lockPath>.fence`). The fence carries the contender's owner
   *      metadata so a crashed fence-winner is detectable by future
   *      contenders.
   *   2. The fence winner re-reads the lock and requires exact content
   *      equality with the inspected dead-owner fingerprint. If a
   *      successor has replaced the dead owner, the claim aborts — it
   *      never deletes a successor. Only then does it unlink and atomically
   *      claim via O_EXCL. If a fresh owner appeared in the gap, the
   *      O_EXCL fails and the fence winner backs off.
   *   3. Fence losers probe the fence owner's liveness; if the fence owner
   *      is dead (crashed mid-takeover), they remove the stale fence and
   *      retry. Otherwise they defer.
   *
   * Legacy records lack hostname/start-time identity so local ESRCH cannot
   * prove a remote process dead — they are classified unverifiable and
   * never auto-reclaimed.
   *
   * Returns true if this caller won the fence and now owns the lock.
   */
  private async maybeRecoverDeadOwnerLock(
    lockPath: string,
    owner: LockOwnerMetadata,
    probeTimeoutMs: number,
  ): Promise<boolean> {
    let existingContent: string;
    try {
      existingContent = await fs.readFile(lockPath, 'utf8');
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT') || isWindowsLockContention(error)) {
        return false;
      }
      throw error;
    }

    const existingOwner = parseOwnerMetadata(existingContent);
    if (existingOwner !== null) {
      const liveness = await probeOwnerLiveness(existingOwner, {
        probeTimeoutMs,
      });

      if (liveness.status !== 'dead') {
        this.logger.debug(
          `[acquireLock] existing owner is ${liveness.status}, deferring`,
        );
        return false;
      }

      this.logger.debug(
        `[acquireLock] recovering dead-owner lock at ${lockPath}`,
      );
      return this.fencedTakeover(
        lockPath,
        { ownerToken: existingOwner.ownerToken, rawContent: existingContent },
        owner,
        probeTimeoutMs,
      );
    }

    // Legacy records lack hostname/start-time identity. A local ESRCH
    // cannot prove a remote process using shared LLXPRT_LOG_HOME/
    // LLXPRT_CONFIG_HOME is dead, so we never auto-reclaim legacy locks.
    // Refresh locks have no manual force recovery.
    const legacy = parseLegacyLockRecord(existingContent);
    if (legacy !== null) {
      this.logger.debug(
        `[acquireLock] legacy lock PID ${legacy.pid} at ${lockPath} — ` +
          'cannot verify liveness (no hostname), deferring',
      );
      return false;
    }

    this.logger.debug('[acquireLock] unparseable lock content, deferring');
    return false;
  }

  private async fencedTakeover(
    lockPath: string,
    deadOwnerFingerprint: OwnerFingerprint,
    owner: LockOwnerMetadata,
    probeTimeoutMs: number,
  ): Promise<boolean> {
    const fencePath = `${lockPath}.fence`;
    const fenceResult = await this.tryWinFence(fencePath, owner);
    if (fenceResult === 'lost') {
      await this.handleLostFence(fencePath, probeTimeoutMs);
      return false;
    }

    try {
      const cleared = await this.executeFencedClaim(
        lockPath,
        deadOwnerFingerprint,
        probeTimeoutMs,
      );
      if (!cleared) {
        return false;
      }
      // Internal recovery (during acquireLock) wants to own the cleared
      // lock. executeFencedClaim removed it; atomically claim it now.
      try {
        return await this.tryCreateLock(lockPath, owner);
      } catch (error) {
        if (isErrnoCode(error, 'EEXIST')) {
          return false;
        }
        throw error;
      }
    } finally {
      await this.removeOwnedFile(fencePath, owner.ownerToken);
    }
  }

  private async tryWinFence(
    fencePath: string,
    owner: LockOwnerMetadata,
  ): Promise<'won' | 'lost'> {
    return (await this.publishOwnerFile(fencePath, owner)) ? 'won' : 'lost';
  }

  private async handleLostFence(
    fencePath: string,
    probeTimeoutMs: number,
  ): Promise<void> {
    const fenceOwner = await this.readOwner(fencePath);
    const liveness = await probeOwnerLiveness(fenceOwner, { probeTimeoutMs });
    if (fenceOwner !== null && liveness.status === 'dead') {
      await this.removeOwnedFile(fencePath, fenceOwner.ownerToken);
    }
  }

  /**
   * Execute a fenced claim: re-read the lock content under the fence,
   * require exact content equality with the dead-owner fingerprint, then
   * re-probe the owner's liveness under the fence. Only if all checks
   * pass is the dead lock removed.
   *
   * This method does NOT register held-lock ownership — it only clears the
   * dead lock. The internal `fencedTakeover` caller creates and owns a new
   * lock after this returns true. The public recovery API leaves the lock
   * absent so callers can re-acquire with the same store.
   */
  private async executeFencedClaim(
    lockPath: string,
    deadOwnerFingerprint: OwnerFingerprint,
    probeTimeoutMs: number,
  ): Promise<boolean> {
    const postFenceContent = await this.readRawOwnerContent(lockPath);

    // Require exact content equality — proves no successor replaced the
    // dead owner between inspection and fence acquisition.
    if (postFenceContent !== deadOwnerFingerprint.rawContent) {
      return false;
    }

    const postFenceOwner = parseOwnerMetadata(postFenceContent);
    if (postFenceOwner === null) {
      return false;
    }

    // Re-probe liveness under the fence.
    const liveness = await probeOwnerLiveness(postFenceOwner, {
      probeTimeoutMs,
    });
    if (liveness.status !== 'dead') {
      return false;
    }

    await this.removeFileIfExists(lockPath);
    return true;
  }

  private async readOwner(lockPath: string): Promise<LockOwnerMetadata | null> {
    try {
      return parseOwnerMetadata(await fs.readFile(lockPath, 'utf8'));
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) {
        return null;
      }
      throw error;
    }
  }

  private async readRawOwnerContent(lockPath: string): Promise<string> {
    try {
      return await fs.readFile(lockPath, 'utf8');
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) {
        return '';
      }
      throw error;
    }
  }

  private async removeFileIfExists(lockPath: string): Promise<void> {
    try {
      await fs.unlink(lockPath);
    } catch (error) {
      if (!isErrnoCode(error, 'ENOENT')) {
        throw error;
      }
    }
  }

  private async removeOwnedFile(
    lockPath: string,
    ownerToken: string,
  ): Promise<void> {
    const observedOwner = await this.readOwner(lockPath);
    if (observedOwner?.ownerToken !== ownerToken) {
      return;
    }
    try {
      await fs.unlink(lockPath);
    } catch (error) {
      if (!isErrnoCode(error, 'ENOENT')) {
        throw error;
      }
    }
  }

  private async releaseLock(lockPath: string): Promise<void> {
    const token = this.heldTokens.get(lockPath);
    if (token === undefined) {
      return;
    }
    // Always clear heldTokens so a release error never causes a permanent
    // self-deadlock on future acquisitions. Surface unexpected I/O errors
    // to the caller via the throw below.
    try {
      const content = await retryWhileWindowsLockContended(() =>
        fs.readFile(lockPath, 'utf8'),
      );
      const owner = parseOwnerMetadata(content);
      if (owner !== null && owner.ownerToken === token) {
        await retryWhileWindowsLockContended(() => fs.unlink(lockPath));
      }
    } catch (error) {
      if (!isErrnoCode(error, 'ENOENT')) {
        throw error;
      }
    } finally {
      this.heldTokens.delete(lockPath);
    }
  }

  async saveToken(
    provider: string,
    token: OAuthToken,
    bucket?: string,
  ): Promise<void> {
    const key = this.accountKey(provider, bucket);
    this.logger.debug(
      `[saveToken] [${this.hashIdentifier(key)}] type=${token.token_type}`,
    );
    const validatedToken = OAuthTokenSchema.passthrough().parse(token);
    const serialized = JSON.stringify(validatedToken);
    await this.secureStore.set(key, serialized);
  }

  async getToken(
    provider: string,
    bucket?: string,
  ): Promise<OAuthToken | null> {
    const key = this.accountKey(provider, bucket);
    this.logger.debug(`[getToken] [${this.hashIdentifier(key)}]`);

    let raw: string | null;
    try {
      raw = await this.secureStore.get(key);
    } catch (error) {
      if (isRuntimeReplacedStoreError(error)) {
        throw error;
      }
      if (isSecureStoreCorruptError(error)) {
        const msg = errorMessageOf(error);
        this.logger.warn(
          `Corrupt token envelope for [${this.hashIdentifier(key)}]: ${msg}`,
        );
        return null;
      }
      throw error;
    }

    if (raw === null) {
      return null;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (parseError) {
      const msg =
        parseError instanceof Error ? parseError.message : String(parseError);
      this.logger.warn(
        `Corrupt token JSON for [${this.hashIdentifier(key)}]: ${msg}`,
      );
      return null;
    }

    try {
      return OAuthTokenSchema.passthrough().parse(parsed);
    } catch (zodError) {
      const msg =
        zodError instanceof Error ? zodError.message : String(zodError);
      this.logger.warn(
        `Invalid token schema for [${this.hashIdentifier(key)}]: ${msg}`,
      );
      return null;
    }
  }

  async removeToken(provider: string, bucket?: string): Promise<void> {
    const key = this.accountKey(provider, bucket);
    this.logger.debug(`[removeToken] [${this.hashIdentifier(key)}]`);
    try {
      await this.secureStore.delete(key);
    } catch (error) {
      if (isRuntimeReplacedStoreError(error)) {
        throw error;
      }
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `Failed to remove token for [${this.hashIdentifier(key)}]: ${msg}`,
      );
    }
  }

  async listProviders(): Promise<string[]> {
    this.logger.debug(`[listProviders]`);
    try {
      const allKeys = await this.secureStore.list();
      const providerSet = new Set<string>();
      for (const key of allKeys) {
        if (key.includes(':')) {
          const provider = key.split(':')[0];
          providerSet.add(provider);
        }
      }
      return Array.from(providerSet).sort();
    } catch (error) {
      if (isRuntimeReplacedStoreError(error)) {
        throw error;
      }
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Failed to list providers: ${msg}`);
      return [];
    }
  }

  async listBuckets(provider: string): Promise<string[]> {
    this.validateName(provider, 'provider');
    const allKeys = await this.secureStore.list({ strict: true });
    const prefix = `${provider}:`;
    const buckets = allKeys
      .filter((key) => key.startsWith(prefix))
      .map((key) => key.slice(prefix.length))
      .sort();
    if (buckets.length === 0)
      await this.secureStore.assertKeychainReachable?.();
    return buckets;
  }

  async getBucketStats(
    provider: string,
    bucket: string,
  ): Promise<BucketStats | null> {
    const token = await this.getToken(provider, bucket);
    if (token === null) {
      return null;
    }
    // Credential storage does not track per-bucket request counts or last-used
    // timestamps. That attribution lives in session telemetry, not in the token
    // store. Returning null here signals "usage data unavailable" so callers can
    // distinguish a discovered bucket (token present) from fabricated zeros.
    return null;
  }

  async acquireRefreshLock(
    provider: string,
    options?: { waitMs?: number; bucket?: string },
  ): Promise<boolean> {
    this.validateName(provider, 'provider');
    if (options?.bucket) this.validateName(options.bucket, 'bucket');

    const lockPath = this.lockFilePath(provider, options?.bucket);
    const waitMs = options?.waitMs ?? DEFAULT_LOCK_WAIT_MS;

    return this.acquireLock(lockPath, waitMs);
  }

  async releaseRefreshLock(provider: string, bucket?: string): Promise<void> {
    this.validateName(provider, 'provider');
    if (bucket) this.validateName(bucket, 'bucket');
    const lockPath = this.lockFilePath(provider, bucket);
    return this.releaseLock(lockPath);
  }

  async acquireAuthLock(
    provider: string,
    options?: {
      waitMs?: number;
      bucket?: string;
      onWait?: () => Promise<boolean>;
    },
  ): Promise<AuthLockLease | false> {
    this.accountKey(provider, options?.bucket);
    await this.ensureLockDir();
    const path = this.authLockFilePath(provider, options?.bucket);
    const owner = {
      ...(await this.currentProcessOwnerMetadataBuilder()),
      ownerToken: randomUUID(),
    };
    const deadline = Date.now() + Math.max(0, options?.waitMs ?? 60_000);
    for (let attempt = 0; attempt === 0 || Date.now() < deadline; attempt++) {
      const acquired = await this.withAuthFence(path, owner, async () => {
        if (await this.publishOwnerFile(path, owner)) return true;
        const remaining = deadline - Date.now();
        if (remaining <= 0) return false;
        const previous = await this.readOwner(path);
        const liveness = await probeOwnerLiveness(previous, {
          probeTimeoutMs: Math.min(500, remaining),
        });
        if (liveness.status !== 'dead') return false;
        await this.removeFileIfExists(path);
        return this.publishOwnerFile(path, owner);
      });
      if (acquired === true) return this.createAuthLease(path, owner);
      if (Date.now() >= deadline) return false;
      if (
        options?.onWait !== undefined &&
        (await waitUntilDeadline(options.onWait(), deadline, false))
      )
        break;
      await sleep(
        Math.min(
          Math.max(0, deadline - Date.now()),
          computeBackoffDelay(
            attempt,
            LOCK_BACKOFF_BASE_MS,
            LOCK_BACKOFF_CAP_MS,
            LOCK_BACKOFF_JITTER_MS,
          ),
        ),
      );
    }
    return false;
  }

  private createAuthLease(
    path: string,
    owner: LockOwnerMetadata,
  ): AuthLockLease {
    const withLeaseFence = async <T>(
      operation: () => Promise<T>,
    ): Promise<T> => {
      const deadline = Date.now() + DEFAULT_LOCK_WAIT_MS;
      do {
        const result = await this.withAuthFence(path, owner, async () => ({
          value: await operation(),
        }));
        if (result !== undefined) return result.value;
        await sleep(25);
      } while (Date.now() < deadline);
      throw new Error('Timed out waiting for the auth lock mutation fence');
    };
    return {
      release: () =>
        withLeaseFence(() =>
          retryWhileWindowsLockContended(() =>
            this.removeOwnedFile(path, owner.ownerToken),
          ),
        ),
      runWhileOwned: <T>(operation: () => Promise<T>) =>
        withLeaseFence(async () => {
          if ((await this.readOwner(path))?.ownerToken !== owner.ownerToken) {
            throw new Error(
              'Auth lock ownership was lost; retry authentication',
            );
          }
          return operation();
        }),
    };
  }

  private async withAuthFence<T>(
    lockPath: string,
    processIdentity: LockOwnerMetadata,
    operation: () => Promise<T>,
  ): Promise<T | undefined> {
    const fence = `${lockPath}.fence`;
    const owner = { ...processIdentity, ownerToken: randomUUID() };
    if ((await this.tryWinAuthFence(fence, owner)) === 'lost') return undefined;
    try {
      return await operation();
    } finally {
      await this.removeOwnedFile(fence, owner.ownerToken);
    }
  }

  private async tryWinAuthFence(
    fence: string,
    owner: LockOwnerMetadata,
    slotFence = basename(fence),
    depth = 0,
  ): Promise<'won' | 'lost'> {
    if (await this.publishOwnerFile(fence, owner)) return 'won';
    const occupied = await this.readOwner(fence);
    if (occupied === null) return 'lost';
    if (
      (await probeOwnerLiveness(occupied, { probeTimeoutMs: 500 })).status !==
      'dead'
    ) {
      return 'lost';
    }

    // Each level shares one guard for the physical provider/bucket lock.
    // Recheck the observed generation under that guard before unlinking.
    const nextDepth = depth + 1;
    const guard = join(this.lockDir, `.auth-reclaim-${nextDepth}-${slotFence}`);
    const reclaimer = { ...owner, ownerToken: randomUUID() };
    if (
      (await this.tryWinAuthFence(guard, reclaimer, slotFence, nextDepth)) ===
      'lost'
    )
      return 'lost';
    try {
      await this.removeOwnedFile(fence, occupied.ownerToken);
    } finally {
      await this.removeOwnedFile(guard, reclaimer.ownerToken);
    }
    return this.tryWinFence(fence, owner);
  }

  async inspectAuthLock(
    provider: string,
    bucket?: string,
  ): Promise<AuthLockStatus> {
    this.validateName(provider, 'provider');
    if (bucket) this.validateName(bucket, 'bucket');
    return inspectAuthLockOps(
      this.lockInspectionDeps,
      provider,
      bucket,
      bucket ?? DEFAULT_BUCKET,
    );
  }

  async recoverAuthLock(
    provider: string,
    bucket?: string,
  ): Promise<AuthLockRecoveryResult> {
    this.validateName(provider, 'provider');
    if (bucket) this.validateName(bucket, 'bucket');
    return recoverAuthLockOps(
      this.lockRecoveryDeps,
      provider,
      bucket ?? DEFAULT_BUCKET,
    );
  }

  async forceRecoverAuthLock(
    provider: string,
    bucket: string,
  ): Promise<AuthLockRecoveryResult> {
    this.validateName(provider, 'provider');
    this.validateName(bucket, 'bucket');
    return forceRecoverAuthLockOps(this.lockRecoveryDeps, provider, bucket);
  }

  private get lockInspectionDeps(): LockInspectionDeps {
    return {
      authLockFilePath: (p, b) => this.authLockFilePath(p, b),
      getToken: (p, b) => this.getToken(p, b),
    };
  }

  private get lockRecoveryDeps(): LockRecoveryDeps {
    return {
      ...this.lockInspectionDeps,
      tryWinFence: (fp, o) => this.tryWinAuthFence(fp, o),
      removeOwnedFile: (lp, t) => this.removeOwnedFile(lp, t),
      removeFileIfExists: (lp) => this.removeFileIfExists(lp),
    };
  }
}

function isSecureStoreCorruptError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as Record<string, unknown>).code === 'CORRUPT'
  );
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function isErrnoCode(error: unknown, expected: string): boolean {
  return errnoCodeOf(error) === expected;
}

/**
 * On Windows a lock file that another process just unlinked stays in a
 * delete-pending state: opening or hard-linking it fails with EPERM/EBUSY/
 * EACCES instead of ENOENT/EEXIST. For a contender that means "the owner is
 * releasing right now", so the acquire loop must poll again, not throw.
 */
function isWindowsLockContention(error: unknown): boolean {
  const code = errnoCodeOf(error);
  return (
    process.platform === 'win32' &&
    (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')
  );
}

/**
 * Retries a release-side file operation while Windows reports the lock file as
 * delete-pending or briefly held open by a contender. Delete-pending files
 * disappear once the last handle closes, so the retry settles into ENOENT,
 * which the caller treats as "already released". Persistent contention is
 * rethrown rather than hidden.
 */
async function retryWhileWindowsLockContended<T>(
  operation: () => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (
        !isWindowsLockContention(error) ||
        attempt >= WINDOWS_RELEASE_RETRY_ATTEMPTS
      ) {
        throw error;
      }
      await sleep(WINDOWS_RELEASE_RETRY_DELAY_MS);
    }
  }
}

function errnoCodeOf(error: unknown): string | undefined {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof (error as { code: unknown }).code === 'string'
  ) {
    return (error as { code: string }).code;
  }
  return undefined;
}
