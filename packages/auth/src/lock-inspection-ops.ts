/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import {
  buildCurrentProcessOwnerMetadata,
  parseLegacyLockRecord,
  parseOwnerMetadata,
  probeOwnerLiveness,
  type LockOwnerMetadata,
  type OwnerLiveness,
} from './lock-owner.js';
import type {
  AuthLockRecoveryResult,
  AuthLockStatus,
  LockSchemaClassification,
  LockStartTimeSource,
  TokenVisibility,
} from './token-store.js';
import type { OAuthToken } from './types.js';

const TOKEN_VISIBILITY_TIMEOUT_MS = 500;

export interface LockInspectionDeps {
  readonly authLockFilePath: (provider: string, bucket?: string) => string;
  readonly getToken: (
    provider: string,
    bucket?: string,
  ) => Promise<OAuthToken | null>;
}

export interface LockRecoveryDeps extends LockInspectionDeps {
  readonly tryWinFence: (
    fencePath: string,
    owner: LockOwnerMetadata,
  ) => Promise<'won' | 'lost'>;
  readonly removeOwnedFile: (
    lockPath: string,
    ownerToken: string,
  ) => Promise<void>;
  readonly removeFileIfExists: (lockPath: string) => Promise<void>;
}

export interface OwnerFingerprint {
  readonly ownerToken: string | null;
  readonly rawContent: string;
}

interface LockFileRead {
  readonly bytes: Buffer;
  readonly mtimeMs: number;
  readonly fileIdentity: string;
}

interface OwnerClassification {
  readonly classification: LockSchemaClassification;
  readonly ownerPid: number | null;
  readonly ownerHostname: string | null;
  readonly ownerStartTimeMs: number | null;
  readonly ownerStartTimeSource: LockStartTimeSource;
  readonly liveness: OwnerLiveness;
}

type FilesystemLockStatus = Omit<AuthLockStatus, 'tokenVisibility'>;

function errnoCodeOf(error: unknown): string | undefined {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
  ) {
    return error.code;
  }
  return undefined;
}

function isErrnoCode(error: unknown, expected: string): boolean {
  return errnoCodeOf(error) === expected;
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function runWithFenceCleanup(
  operation: () => Promise<AuthLockRecoveryResult>,
  cleanup: () => Promise<void>,
): Promise<AuthLockRecoveryResult> {
  let result: AuthLockRecoveryResult;
  try {
    result = await operation();
  } catch (operationError) {
    try {
      await cleanup();
    } catch (cleanupError) {
      throw new AggregateError(
        [operationError, cleanupError],
        `Lock recovery failed and recovery fence cleanup also failed: ${errorMessageOf(cleanupError)}`,
      );
    }
    throw operationError;
  }

  try {
    await cleanup();
    return result;
  } catch (cleanupError) {
    return {
      ...result,
      cleanupDiagnostic: `Recovery fence cleanup failed: ${errorMessageOf(cleanupError)}`,
    };
  }
}

function tokenVisibilityFor(token: OAuthToken | null): TokenVisibility {
  if (token === null) {
    return { status: 'invalid' };
  }
  const nowInSeconds = Math.floor(Date.now() / 1000);
  return token.expiry > nowInSeconds + 30
    ? { status: 'valid' }
    : { status: 'invalid' };
}

function resolveTokenVisibility(
  deps: LockInspectionDeps,
  provider: string,
  bucket: string,
): Promise<TokenVisibility> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (visibility: TokenVisibility): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      resolve(visibility);
    };
    const timeout = setTimeout(
      () =>
        finish({
          status: 'unknown',
          diagnostic: `Token store did not respond within ${TOKEN_VISIBILITY_TIMEOUT_MS}ms`,
        }),
      TOKEN_VISIBILITY_TIMEOUT_MS,
    );
    deps.getToken(provider, bucket).then(
      (token) => finish(tokenVisibilityFor(token)),
      (error: unknown) =>
        finish({
          status: 'unknown',
          diagnostic: error instanceof Error ? error.message : String(error),
        }),
    );
  });
}

async function closeHandle(
  handle: fs.FileHandle,
  operationError: unknown,
): Promise<void> {
  try {
    await handle.close();
  } catch (closeError) {
    if (operationError === undefined) {
      throw closeError;
    }
  }
}

async function readOpenLockFile(handle: fs.FileHandle): Promise<LockFileRead> {
  let operationError: unknown;
  try {
    const stat = await handle.stat({ bigint: true });
    const bytes = await handle.readFile();
    return {
      bytes,
      mtimeMs: Number(stat.mtimeMs),
      fileIdentity: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${stat.ctimeNs}`,
    };
  } catch (error) {
    operationError = error;
    throw error;
  } finally {
    await closeHandle(handle, operationError);
  }
}

async function readLockFile(lockPath: string): Promise<LockFileRead | null> {
  try {
    const handle = await fs.open(lockPath, 'r');
    return await readOpenLockFile(handle);
  } catch (error) {
    if (!isErrnoCode(error, 'ENOENT')) {
      throw error;
    }
    return null;
  }
}

async function classifyOwner(content: string): Promise<OwnerClassification> {
  const versionedOwner = parseOwnerMetadata(content);
  if (versionedOwner !== null) {
    return {
      classification: 'versioned',
      ownerPid: versionedOwner.pid,
      ownerHostname: versionedOwner.hostname,
      ownerStartTimeMs: versionedOwner.startTimeMs,
      ownerStartTimeSource: versionedOwner.startTimeSource,
      liveness: await probeOwnerLiveness(versionedOwner, {
        probeTimeoutMs: 500,
      }),
    };
  }

  const legacyOwner = parseLegacyLockRecord(content);
  if (legacyOwner !== null) {
    return {
      classification: 'legacy',
      ownerPid: legacyOwner.pid,
      ownerHostname: null,
      ownerStartTimeMs: null,
      ownerStartTimeSource: 'unavailable',
      liveness: { status: 'unverifiable' },
    };
  }

  return {
    classification: 'malformed',
    ownerPid: null,
    ownerHostname: null,
    ownerStartTimeMs: null,
    ownerStartTimeSource: 'unavailable',
    liveness: { status: 'unverifiable' },
  };
}

async function inspectFilesystemLock(
  deps: LockInspectionDeps,
  provider: string,
  bucket: string | undefined,
  resolvedBucket: string,
): Promise<FilesystemLockStatus> {
  const lockPath = deps.authLockFilePath(provider, bucket);
  const lockFile = await readLockFile(lockPath);
  if (lockFile === null) {
    return {
      provider,
      bucket: resolvedBucket,
      exists: false,
      canonicalPath: lockPath,
      classification: 'absent',
      ownerPid: null,
      ownerHostname: null,
      ownerStartTimeMs: null,
      ownerStartTimeSource: 'unavailable',
      liveness: { status: 'unverifiable' },
      ageMs: null,
    };
  }

  const owner = await classifyOwner(lockFile.bytes.toString('utf8'));
  return {
    provider,
    bucket: resolvedBucket,
    exists: true,
    canonicalPath: lockPath,
    classification: owner.classification,
    ownerPid: owner.ownerPid,
    ownerHostname: owner.ownerHostname,
    ownerStartTimeMs: owner.ownerStartTimeMs,
    ownerStartTimeSource: owner.ownerStartTimeSource,
    liveness: owner.liveness,
    ageMs: lockFile.mtimeMs > 0 ? Date.now() - Number(lockFile.mtimeMs) : null,
  };
}

export async function inspectAuthLock(
  deps: LockInspectionDeps,
  provider: string,
  bucket: string | undefined,
  resolvedBucket: string,
): Promise<AuthLockStatus> {
  const [snapshot, tokenVisibility] = await Promise.all([
    inspectFilesystemLock(deps, provider, bucket, resolvedBucket),
    resolveTokenVisibility(deps, provider, resolvedBucket),
  ]);
  return { ...snapshot, tokenVisibility };
}

async function recoverLock(
  deps: LockRecoveryDeps,
  provider: string,
  bucket: string,
  force: boolean,
): Promise<AuthLockRecoveryResult> {
  const canonicalPath = deps.authLockFilePath(provider, bucket);
  const result = (
    recovered: boolean,
    reason: string,
  ): AuthLockRecoveryResult => ({
    provider,
    bucket,
    canonicalPath,
    recovered,
    reason,
  });
  const observed = await readLockFile(canonicalPath);
  if (observed === null) {
    return result(false, 'No lock file present');
  }
  if (!force) {
    const owner = await classifyOwner(observed.bytes.toString('utf8'));
    if (owner.classification !== 'versioned') {
      return result(
        false,
        `Lock is ${owner.classification}; use force recovery to remove it`,
      );
    }
    if (owner.liveness.status !== 'dead') {
      return result(
        false,
        `Owner is ${owner.liveness.status}, not provably dead`,
      );
    }
  }

  const contender = await buildCurrentProcessOwnerMetadata(500);
  const fencePath = `${canonicalPath}.fence`;
  return runWithFenceCleanup(
    async () => {
      if ((await deps.tryWinFence(fencePath, contender)) === 'lost') {
        return result(false, 'Another contender holds the recovery fence');
      }
      const current = await readLockFile(canonicalPath);
      if (current === null) {
        return result(false, 'Lock was already absent after fenced takeover');
      }
      if (
        current.fileIdentity !== observed.fileIdentity ||
        !current.bytes.equals(observed.bytes)
      ) {
        return result(
          false,
          'Lock file changed since inspection; refusing to remove a potential successor',
        );
      }
      if (!force) {
        const owner = await classifyOwner(current.bytes.toString('utf8'));
        if (owner.liveness.status !== 'dead') {
          return result(
            false,
            'Owner is no longer provably dead during fenced recovery',
          );
        }
      }
      await deps.removeFileIfExists(canonicalPath);
      return result(
        true,
        force
          ? 'Auth lock force-removed'
          : 'Lock recovered via fenced takeover',
      );
    },
    () => deps.removeOwnedFile(fencePath, contender.ownerToken),
  );
}

export function recoverAuthLock(
  deps: LockRecoveryDeps,
  provider: string,
  bucket: string,
): Promise<AuthLockRecoveryResult> {
  return recoverLock(deps, provider, bucket, false);
}

export function forceRecoverAuthLock(
  deps: LockRecoveryDeps,
  provider: string,
  bucket: string,
): Promise<AuthLockRecoveryResult> {
  return recoverLock(deps, provider, bucket, true);
}
