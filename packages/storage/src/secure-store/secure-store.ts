/**
 * @license
 * Copyright 2025 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Secure credential storage with OS keychain integration.
 *
 * Provides get/set/delete/list/has operations against the OS keyring,
 * with injectable adapter for testing via keyringLoader option.
 *
 * @plan PLAN-20260211-SECURESTORE.P06
 * @requirement R1.1, R1.3, R2.1, R3.1a, R3.1b, R3.2-R3.8, R4.1-R4.8, R5.1-R5.2, R6.1
 */

import * as crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { StorageLogger } from '../types/logger.js';
import { NullStorageLoggerImpl } from '../types/logger.js';
import { getMachineSecret } from './machine-secret.js';
import { Storage } from '../config/storage.js';
import {
  deriveV1KdfInput,
  deriveV2KdfInput,
  ENVELOPE_VERSIONS,
  isValidEnvelope,
  scryptAsync,
  SCRYPT_PARAMS,
  SALT_LEN,
  type Envelope,
} from './envelope.js';
import { verifyKeyringWrite } from './keyring-write-verification.js';
import { isKeychainGrantPersistenceBroken as isKeychainGrantPersistenceBrokenState } from './keychain-grant-persistence.js';
import { assertRuntimeNotReplaced } from './runtime-replaced-errors.js';
import { getRemediation } from './secure-store-remediation.js';
import {
  createDefaultKeyringAdapter,
  setKeyringLogger,
} from './default-keyring-adapter.js';
import {
  isOsKeyringSessionDisabled,
  noteKeyringError,
} from './keyring-session-state.js';
import { CredentialWriteLock } from './credential-write-lock.js';
import { isInteractionNotAllowedError } from './classify-error.js';
import {
  createKeychainLockedError,
  findCredentialsConfirmingEmpty,
} from './locked-keychain.js';

export { createDefaultKeyringAdapter } from './default-keyring-adapter.js';
export { resetRuntimeReplacedWarningForTesting } from './runtime-replaced-errors.js';
export { hasRuntimeReplacedWarningBeenEmitted } from './runtime-replaced-errors.js';
export {
  forceRuntimeReplacedForTesting,
  resetRuntimeIdentityForTesting,
} from './runtime-identity.js';
// Re-export the OS keyring session-state probes so tests can reach them
// alongside the runtime-replaced probes (PLAN-20260805-ISSUE2928 R2).
export { resetOsKeyringSessionForTesting } from './keyring-session-state.js';
export { hasOsKeyringWarningBeenEmitted } from './keyring-session-state.js';

// ─── Error Type (re-exported from dependency-leaf module) ────────────────────
//
// SecureStoreError and SecureStoreErrorCode are defined in
// secure-store-errors.ts (a dependency leaf) so that runtime-replaced
// detection and error helpers can import them without creating a cycle back
// into this module.

export {
  SecureStoreError,
  isSecureStoreError,
  isRuntimeReplacedError,
} from './secure-store-errors.js';
export type { SecureStoreErrorCode } from './secure-store-errors.js';

import { SecureStoreError } from './secure-store-errors.js';
import type { SecureStoreErrorCode } from './secure-store-errors.js';

// ─── Adapter Interface ───────────────────────────────────────────────────────

export interface KeyringAdapter {
  getPassword(service: string, account: string): Promise<string | null>;
  setPassword(
    service: string,
    account: string,
    password: string,
  ): Promise<void>;
  deletePassword(service: string, account: string): Promise<boolean>;
  findCredentials?(
    service: string,
  ): Promise<Array<{ account: string; password: string }>>;
}

// ─── Options ─────────────────────────────────────────────────────────────────

export interface SecureStoreOptions {
  fallbackDir?: string;
  fallbackPolicy?: 'allow' | 'deny';
  /**
   * Whether {@link SecureStore.assertKeychainReachable} probes for a keychain
   * locked to this session. Defaults to true on macOS, the only platform with
   * that state.
   */
  detectSessionLockedKeychain?: boolean;
  keyringLoader?: () => Promise<KeyringAdapter | null>;
  logger?: StorageLogger;
  machineSecretLoader?: () => Promise<Buffer | null>;
  machineSecretPath?: string;
  lockDir?: string;
}

// ─── Helper Functions ────────────────────────────────────────────────────────

// classifyError lives in classify-error.ts (a dependency leaf) so the adapter
// boundary (default-keyring-adapter.ts → createGuardedAdapter → noteKeyringError)
// can classify and latch on keyring errors without importing from this module
// (which would create a cycle). The shared noteKeyringError in
// keyring-session-state.ts is imported below.

/**
 * Keyring read classifications that may be safely degraded to the encrypted
 * fallback file by both `get()` and `has()`. Centralizing this set keeps the
 * two read paths from diverging on which errors are fallbackable.
 */
function isFallbackableKeyringReadError(code: SecureStoreErrorCode): boolean {
  return code === 'UNAVAILABLE' || code === 'NOT_FOUND' || code === 'TIMEOUT';
}

// ─── SecureStore Class ───────────────────────────────────────────────────────

/**
 * Stores and retrieves secrets via the OS keychain or encrypted file fallback.
 *
 * @plan PLAN-20260211-SECURESTORE.P06
 * @requirement R1.1, R1.3
 */
export class SecureStore {
  private readonly serviceName: string;
  private readonly fallbackPolicy: 'allow' | 'deny';
  private readonly keyringLoaderFn: () => Promise<KeyringAdapter | null>;
  private readonly fallbackDir: string;
  private readonly logger: StorageLogger;
  private readonly machineSecretLoaderFn: () => Promise<Buffer | null>;
  private readonly machineSecretLoaderInjected: boolean;
  private readonly machineSecretFilePath: string | undefined;
  private readonly lock: CredentialWriteLock;

  private keyringInstance: KeyringAdapter | null | undefined = undefined;
  private keyringLoadAttempted = false;
  private probeCache: { available: boolean; timestamp: number } | null = null;
  private sessionLockProbe: Promise<void> | undefined;
  /** Set when a probe write was refused because the keychain is locked to this session. */
  private keychainLockedToSession = false;
  private readonly detectSessionLockedKeychain: boolean;
  private readonly PROBE_TTL_MS = 60000;
  private consecutiveKeyringFailures = 0;
  private readonly KEYRING_FAILURE_THRESHOLD = 3;
  private readonly KEYRING_NULL_CONFIRMATION_READS = 2;

  constructor(serviceName: string, options?: SecureStoreOptions) {
    this.serviceName = serviceName;
    this.fallbackDir =
      options?.fallbackDir ??
      path.join(
        // Resolve through the central path authority so LLXPRT_DATA_HOME and
        // the compatibility LLXPRT_CONFIG_HOME fallback are honored. Resolution
        // happens at construction time; later env changes do not move an
        // existing instance's fallback dir.
        Storage.getGlobalDataDir(),
        'secure-store',
        serviceName,
      );
    this.fallbackPolicy = options?.fallbackPolicy ?? 'allow';
    this.detectSessionLockedKeychain =
      options?.detectSessionLockedKeychain ?? process.platform === 'darwin';
    this.keyringLoaderFn =
      options?.keyringLoader ?? createDefaultKeyringAdapter;
    this.logger = options?.logger ?? new NullStorageLoggerImpl();
    this.machineSecretLoaderFn =
      options?.machineSecretLoader ?? this.defaultMachineSecretLoader;
    this.machineSecretLoaderInjected =
      options?.machineSecretLoader !== undefined;
    this.machineSecretFilePath = options?.machineSecretPath;
    this.lock = new CredentialWriteLock({
      lockDir: options?.lockDir ?? Storage.getCredentialLocksDir(),
      logger: this.logger,
    });
    setKeyringLogger(this.logger);
  }

  private defaultMachineSecretLoader = async (): Promise<Buffer | null> =>
    getMachineSecret({
      filePath: this.machineSecretFilePath,
    });

  /**
   * Machine-secret resolution for the fallback WRITE path.
   *
   * While the OS keyring is disabled (latched or opted out) a keychain-resident
   * machine secret may exist but be unreachable. Generating a replacement would
   * silently orphan every existing v:2 envelope sealed under the real one, and
   * the newly written envelopes would in turn become unreadable on the next
   * healthy start when the keychain secret comes back. So while disabled we
   * resolve read-only, and only permit minting a fresh secret when no v:2
   * envelope exists to orphan.
   *
   * @plan PLAN-20260805-ISSUE2928
   * @requirement R3.4
   */
  private async loadMachineSecretForWrite(): Promise<Buffer | null> {
    if (this.machineSecretLoaderInjected || !isOsKeyringSessionDisabled()) {
      return this.machineSecretLoaderFn();
    }
    const existing = await this.loadMachineSecretForRead();
    if (existing !== null) {
      return existing;
    }
    if (await this.hasAnyV2FallbackFile()) {
      throw new SecureStoreError(
        'Refusing to generate a replacement machine secret while the OS keyring is disabled and v:2 fallback files exist: doing so would permanently orphan them.',
        'UNAVAILABLE',
        'Re-enable the OS keyring (unset LLXPRT_DISABLE_OS_KEYRING / security.disableOsKeyring) and re-save this key so the existing machine secret is used, or delete the orphaned .enc files and re-authenticate.',
      );
    }
    return this.machineSecretLoaderFn();
  }

  /** Whether any v:2 envelope exists in this store's fallback directory. */
  private async hasAnyV2FallbackFile(): Promise<boolean> {
    let files: string[];
    try {
      files = await fs.readdir(this.fallbackDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
    for (const file of files) {
      if (!file.endsWith('.enc')) continue;
      const version = await this.readExistingEnvelopeVersion(
        path.join(this.fallbackDir, file),
      );
      if (version === 2) return true;
    }
    return false;
  }

  /**
   * Read-only machine-secret resolution for the decrypt path (R3.5). Never
   * mints a new secret as a side effect of a read: when the default loader is
   * in use, resolve via getMachineSecret with generateIfMissing:false so a
   * missing secret fails closed instead of orphaning existing v:2 envelopes.
   * An injected loader is honored as-is (the injection contract governs it).
   *
   * @plan PLAN-20260805-ISSUE2928
   * @requirement R3.5
   */
  private async loadMachineSecretForRead(): Promise<Buffer | null> {
    if (this.machineSecretLoaderInjected) {
      return this.machineSecretLoaderFn();
    }
    return getMachineSecret({
      filePath: this.machineSecretFilePath,
      generateIfMissing: false,
    });
  }

  // ─── Keyring Loading ──────────────────────────────────────────────────────

  private async getKeyring(): Promise<KeyringAdapter | null> {
    // R2.3: once the OS keyring is latched unusable (or opted out) for this
    // process, return null IMMEDIATELY — before touching keyringLoadAttempted
    // and before invoking the loader. This holds even for an instance that
    // had already cached an adapter, so zero keyring operations occur after
    // the transition.
    if (isOsKeyringSessionDisabled()) {
      return null;
    }
    if (this.keyringLoadAttempted) return this.keyringInstance ?? null;
    this.keyringLoadAttempted = true;
    try {
      this.keyringInstance = await this.keyringLoaderFn();
      this.logger.debug(
        () =>
          `[keyring] @napi-rs/keyring loaded=${this.keyringInstance !== null}`,
      );
      return this.keyringInstance;
    } catch (error) {
      this.keyringInstance = null;
      this.logger.debug(
        () =>
          `[keyring] @napi-rs/keyring load failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  // ─── Keyring Reads ────────────────────────────────────────────────────────

  /**
   * Reads one keyring entry, re-reading a bounded number of times while the
   * keyring reports null. The native binding converts backend read errors into
   * null (issue #3067), so a null does not prove the entry is absent (issue
   * #3965). A non-null value is returned from the first read with no extra
   * work, and thrown errors propagate untouched. Confirming here, before the
   * caller consults the fallback file, also keeps one or two consecutive
   * transient nulls (within this read budget) from selecting an obsolete
   * fallback over the authoritative keyring value. A longer run of nulls still
   * falls through to the fallback file.
   */
  private async readKeyringConfirmingNull(
    adapter: KeyringAdapter,
    key: string,
  ): Promise<string | null> {
    let value = await adapter.getPassword(this.serviceName, key);
    for (
      let confirmation = 0;
      value === null && confirmation < this.KEYRING_NULL_CONFIRMATION_READS;
      confirmation += 1
    ) {
      value = await adapter.getPassword(this.serviceName, key);
    }
    return value;
  }

  // ─── Key Validation ──────────────────────────────────────────────────────

  private validateKey(key: string): void {
    if (key.length === 0) {
      throw new SecureStoreError(
        'Key must not be empty',
        'CORRUPT',
        'Provide a non-empty key name',
      );
    }
    if (key.includes('/') || key.includes('\\') || key.includes('\0')) {
      throw new SecureStoreError(
        `Key contains path separator or null byte: ${key}`,
        'CORRUPT',
        'Key names must not contain path separators or null bytes',
      );
    }
    if (
      key === '.' ||
      key === '..' ||
      key.startsWith('./') ||
      key.startsWith('../')
    ) {
      throw new SecureStoreError(
        `Key contains relative-path component: ${key}`,
        'CORRUPT',
        'Key names must not be "." or ".." or start with "./" or "../"',
      );
    }
  }

  private getFallbackFilePath(key: string): string {
    this.validateKey(key);
    // Sanitize key for filesystem (especially Windows compatibility)
    // Escapes Windows-reserved characters: * < > : " / \ | ?
    const safeKey = key.replace(
      /[*<>:"/\\|?]/g,
      (char) => '%' + char.charCodeAt(0).toString(16).toUpperCase(),
    );
    return path.join(this.fallbackDir, safeKey + '.enc');
  }

  private getLegacyFallbackFilePath(key: string): string {
    this.validateKey(key);
    // Support legacy unencoded paths for backward compatibility
    return path.join(this.fallbackDir, key + '.enc');
  }

  // ─── Consecutive Failure Tracking ────────────────────────────────────────

  private recordKeyringSuccess(): void {
    this.consecutiveKeyringFailures = 0;
  }

  private recordKeyringFailure(): void {
    this.consecutiveKeyringFailures += 1;
    if (this.consecutiveKeyringFailures >= this.KEYRING_FAILURE_THRESHOLD) {
      this.probeCache = null;
    }
  }

  // ─── Availability Probe ──────────────────────────────────────────────────

  async isKeychainAvailable(): Promise<boolean> {
    assertRuntimeNotReplaced();
    // FIX 5 (issue #2928): a latched/opted-out session must report unavailable
    // BEFORE the TTL-cached probe result, so a cached `true` cannot survive the
    // latch. Without this, a probe taken while the keyring was healthy would
    // keep returning true for up to PROBE_TTL_MS after the keyring was latched
    // off.
    if (isOsKeyringSessionDisabled()) {
      this.probeCache = null;
      return false;
    }
    if (this.probeCache !== null) {
      const elapsed = Date.now() - this.probeCache.timestamp;
      if (elapsed < this.PROBE_TTL_MS) {
        this.logger.debug(
          () => `[probe] cached=${this.probeCache!.available} (within TTL)`,
        );
        return this.probeCache.available;
      }
    }
    const adapter = await this.getKeyring();
    if (adapter === null) {
      this.probeCache = { available: false, timestamp: Date.now() };
      this.logger.debug(
        () => '[probe] @napi-rs/keyring not loaded — unavailable',
      );
      return false;
    }
    const testAccount =
      '__securestore_probe__' + crypto.randomUUID().substring(0, 8);
    const testValue = 'probe-' + Date.now();
    try {
      await adapter.setPassword(this.serviceName, testAccount, testValue);
      const retrieved = await adapter.getPassword(
        this.serviceName,
        testAccount,
      );
      await adapter.deletePassword(this.serviceName, testAccount);
      const probeOk = retrieved === testValue;
      this.probeCache = { available: probeOk, timestamp: Date.now() };
      this.logger.debug(() =>
        probeOk
          ? '[probe] keyring available — OS keychain active'
          : '[probe] keyring probe value mismatch — marking unavailable',
      );
      return probeOk;
    } catch (error) {
      const code = noteKeyringError(error);
      this.keychainLockedToSession ||= isInteractionNotAllowedError(error);
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.debug(() => `[probe] keyring probe failed: ${msg}`);
      if (code === 'TIMEOUT') {
        this.probeCache = null;
      } else {
        this.probeCache = { available: false, timestamp: Date.now() };
      }
      return false;
    }
  }

  /**
   * Reports whether the discarded macOS Keychain "Always Allow" grant has been
   * detected this process (issue #3020). Terminal: once true, always true.
   *
   * This proxies **process-wide** state shared across every SecureStore
   * instance and every service/account — it is NOT scoped to this store
   * instance or to this service. The detector correlates by credential, but
   * the resulting predicate is global: once any credential triggers it, every
   * store's accessor reports true for the rest of the process.
   *
   * @plan PLAN-20260805-ISSUE3020
   */
  isKeychainGrantPersistenceBroken(): boolean {
    return isKeychainGrantPersistenceBrokenState();
  }

  private async deleteFallbackFiles(key: string): Promise<boolean> {
    const currentPath = this.getFallbackFilePath(key);
    const legacyPath = this.getLegacyFallbackFilePath(key);
    const paths =
      legacyPath === currentPath ? [currentPath] : [currentPath, legacyPath];
    let deleted = false;
    for (const filePath of paths) {
      try {
        await fs.unlink(filePath);
        deleted = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          const msg = error instanceof Error ? error.message : String(error);
          this.logger.debug(
            () => `[secure-store] key='${key}' fallback cleanup failed: ${msg}`,
          );
        }
      }
    }
    return deleted;
  }

  private unavailableError(message: string): SecureStoreError {
    return new SecureStoreError(
      message,
      'UNAVAILABLE',
      getRemediation('UNAVAILABLE'),
    );
  }

  // ─── CRUD: set() ─────────────────────────────────────────────────────────

  async set(key: string, value: string): Promise<void> {
    this.validateKey(key);
    assertRuntimeNotReplaced();
    await this.lock.withLock(this.serviceName, key, () =>
      this.setLocked(key, value),
    );
  }

  private async setLocked(key: string, value: string): Promise<void> {
    const adapter = await this.getKeyring();
    let keyringWriteSucceeded = false;
    let keyringWriteError: unknown = null;
    let keyringWriteCode: SecureStoreErrorCode | null = null;
    if (adapter !== null) {
      try {
        await adapter.setPassword(this.serviceName, key, value);
        keyringWriteSucceeded = true;
      } catch (error) {
        keyringWriteError = error;
        keyringWriteCode = noteKeyringError(error);
        this.recordKeyringFailure();
        this.logger.debug(
          () =>
            `[set] key='${key}' keyring write failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (keyringWriteSucceeded && adapter !== null) {
      const result = await verifyKeyringWrite(
        adapter,
        this.serviceName,
        key,
        value,
      );
      if (result.outcome === 'verified') {
        this.recordKeyringSuccess();
        this.logger.debug(() => `[set] key='${key}' → verified keyring`);
        await this.deleteFallbackFiles(key);
        return;
      }

      this.recordKeyringFailure();

      if (result.outcome === 'conflict') {
        throw new SecureStoreError(
          'Keyring write verification detected a conflicting value from another process',
          'CONFLICT',
          getRemediation('CONFLICT'),
        );
      }

      // outcome === 'unverified': preserve existing fallback behavior.
      if (this.fallbackPolicy === 'deny') {
        throw this.unavailableError(
          'Keyring write could not be verified and fallback is denied',
        );
      }
      this.logger.debug(
        () =>
          `[set] key='${key}' → encrypted fallback file (unverified keyring write)`,
      );
      await this.writeFallbackFile(key, value);
      return;
    }

    // Keyring unavailable or write failed.
    if (this.fallbackPolicy === 'deny') {
      if (keyringWriteCode !== null) {
        const classified = keyringWriteCode;
        const msg =
          keyringWriteError instanceof Error
            ? keyringWriteError.message
            : String(keyringWriteError);
        throw new SecureStoreError(msg, classified, getRemediation(classified));
      }
      throw this.unavailableError(
        'Keyring is unavailable and fallback is denied',
      );
    }

    this.logger.debug(() => `[set] key='${key}' → fallback file`);
    await this.writeFallbackFile(key, value);
  }

  // ─── CRUD: get() ─────────────────────────────────────────────────────────

  async get(key: string): Promise<string | null> {
    this.validateKey(key);
    assertRuntimeNotReplaced();
    const adapter = await this.getKeyring();
    if (adapter !== null) {
      try {
        const value = await this.readKeyringConfirmingNull(adapter, key);
        if (value !== null) {
          this.recordKeyringSuccess();
          this.logger.debug(
            () => `[get] key='${key}' → found in keyring (OS keychain)`,
          );
          return value;
        }
        this.logger.debug(() => `[get] key='${key}' → not found in keyring`);
      } catch (error) {
        this.recordKeyringFailure();
        const classified = noteKeyringError(error);
        const msg = error instanceof Error ? error.message : String(error);
        this.logger.debug(
          () =>
            `[get] key='${key}' keyring read failed (${classified}): ${msg}`,
        );
        if (!isFallbackableKeyringReadError(classified)) {
          throw new SecureStoreError(
            msg,
            classified,
            getRemediation(classified),
          );
        }
      }
    } else {
      this.logger.debug(
        () => `[get] key='${key}' keyring adapter not available`,
      );
    }

    // Try fallback file (current path, then legacy)
    let fallbackValue = await this.readFallbackFile(key);
    if (fallbackValue === null) {
      const legacyPath = this.getLegacyFallbackFilePath(key);
      if (legacyPath !== this.getFallbackFilePath(key)) {
        fallbackValue = await this.readFallbackFileAtPath(legacyPath);
      }
    }
    if (fallbackValue !== null) {
      this.logger.debug(
        () => `[get] key='${key}' → found in encrypted fallback file`,
      );
      return fallbackValue;
    }
    this.logger.debug(() => `[get] key='${key}' → not found anywhere`);
    return null;
  }

  /**
   * Throws LOCKED when the macOS keychain is locked to this session (an SSH
   * login), for a caller that found no credential at all and would otherwise
   * report that none is stored (#4162). The binding reports such a keychain
   * as empty (#3067), so an availability probe settles it. Only a probe in
   * flight is shared, since the keychain can be locked or unlocked later; the
   * availability cache limits keychain writes. Only macOS has this state.
   */
  async assertKeychainReachable(): Promise<void> {
    if (!this.detectSessionLockedKeychain) return;
    this.sessionLockProbe ??= this.probeForSessionLock().finally(() => {
      this.sessionLockProbe = undefined;
    });
    await this.sessionLockProbe;
    if (this.keychainLockedToSession) throw createKeychainLockedError();
  }

  /** Without a keyring backend the probe reports unavailable without a write. */
  private async probeForSessionLock(): Promise<void> {
    if (await this.isKeychainAvailable()) this.keychainLockedToSession = false;
  }

  // ─── CRUD: delete() ──────────────────────────────────────────────────────

  async delete(key: string): Promise<boolean> {
    this.validateKey(key);
    assertRuntimeNotReplaced();
    return this.lock.withLock(this.serviceName, key, () =>
      this.deleteLocked(key),
    );
  }

  private async deleteLocked(key: string): Promise<boolean> {
    let deletedFromKeyring = false;
    let deletedFromFile = false;
    let keyringFailure: { code: SecureStoreErrorCode; message: string } | null =
      null;

    const adapter = await this.getKeyring();
    if (adapter !== null) {
      try {
        deletedFromKeyring = await adapter.deletePassword(
          this.serviceName,
          key,
        );
        this.recordKeyringSuccess();
      } catch (error) {
        keyringFailure = {
          code: noteKeyringError(error),
          message: error instanceof Error ? error.message : String(error),
        };
        // A thrown NOT_FOUND means the keyring responded correctly but had
        // nothing to delete — the delete-path analogue of get() returning
        // null, which records neither success nor failure. Treating it as a
        // keyring failure would wrongly erode the probe cache for a healthy
        // keyring.
        if (keyringFailure.code !== 'NOT_FOUND') {
          this.recordKeyringFailure();
        }
        this.logger.debug(
          () =>
            `[delete] key='${key}' keyring delete failed (${keyringFailure!.code}): ${keyringFailure!.message}`,
        );
      }
    }

    // Always attempt fallback cleanup regardless of the keyring outcome, so a
    // failed keyring delete does not *additionally* leave the encrypted local
    // copy behind. This is best-effort: deleteFallbackFiles swallows every
    // non-ENOENT unlink failure, so a copy can survive an unlink error — it
    // only guarantees the keyring failure itself does not skip cleanup.
    deletedFromFile = await this.deleteFallbackFiles(key);

    // NOT_FOUND means the keyring simply had nothing to delete, so the result
    // is driven by the fallback cleanup. Any other failure must surface: the
    // secret may still be in the keyring and reporting success would mask that.
    if (keyringFailure !== null && keyringFailure.code !== 'NOT_FOUND') {
      throw new SecureStoreError(
        keyringFailure.message,
        keyringFailure.code,
        getRemediation(keyringFailure.code),
      );
    }

    this.logger.debug(
      () =>
        `[delete] key='${key}' keyring=${deletedFromKeyring} fallback=${deletedFromFile}`,
    );
    return deletedFromKeyring || deletedFromFile;
  }

  // ─── CRUD: list() ────────────────────────────────────────────────────────

  async list(options?: { readonly strict?: boolean }): Promise<string[]> {
    assertRuntimeNotReplaced();
    const keys = new Set<string>();

    const adapter = await this.getKeyring();
    const findCredentials = adapter?.findCredentials;
    if (adapter !== null && typeof findCredentials === 'function') {
      try {
        const creds = await findCredentialsConfirmingEmpty(
          (service) => findCredentials.call(adapter, service),
          this.serviceName,
          options?.strict === true ? this.KEYRING_NULL_CONFIRMATION_READS : 0,
        );
        this.addKeyringAccounts(keys, creds);
      } catch (error) {
        if (options?.strict === true) throw error;
      }
    }

    try {
      const files = await fs.readdir(this.fallbackDir);
      this.addFallbackFileKeys(keys, files);
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (options?.strict === true && err.code !== 'ENOENT') throw error;
    }

    const sorted = Array.from(keys).sort();
    this.logger.debug(() => `[list] found ${sorted.length} key(s)`);
    return sorted;
  }

  private addKeyringAccounts(
    keys: Set<string>,
    creds: Array<{ account: string; password: string }>,
  ): void {
    for (const cred of creds) {
      if (!cred.account.startsWith('__securestore_probe__'))
        keys.add(cred.account);
    }
  }

  private addFallbackFileKeys(keys: Set<string>, files: string[]): void {
    for (const file of files) {
      if (file.endsWith('.enc'))
        this.addDecodedFallbackKey(keys, file.slice(0, -4));
    }
  }

  private addDecodedFallbackKey(keys: Set<string>, keyInFile: string): void {
    try {
      const decodedKey = decodeURIComponent(keyInFile);
      this.validateKey(decodedKey);
      keys.add(decodedKey);
    } catch {
      try {
        this.validateKey(keyInFile);
        keys.add(keyInFile);
      } catch {
        // Malformed filename — skip
      }
    }
  }

  // ─── CRUD: has() ─────────────────────────────────────────────────────────

  async has(key: string): Promise<boolean> {
    this.validateKey(key);
    assertRuntimeNotReplaced();

    const adapter = await this.getKeyring();
    if (adapter !== null) {
      try {
        const value = await this.readKeyringConfirmingNull(adapter, key);
        if (value !== null) {
          this.recordKeyringSuccess();
          return true;
        }
      } catch (error) {
        this.recordKeyringFailure();
        const classified = noteKeyringError(error);
        const msg = error instanceof Error ? error.message : String(error);
        this.logger.debug(
          () =>
            `[has] key='${key}' keyring read failed (${classified}): ${msg}`,
        );
        if (!isFallbackableKeyringReadError(classified)) {
          throw new SecureStoreError(
            msg,
            classified,
            getRemediation(classified),
          );
        }
      }
    }

    const filePath = this.getFallbackFilePath(key);
    try {
      await fs.access(filePath);
      return true;
    } catch {
      const legacyPath = this.getLegacyFallbackFilePath(key);
      if (legacyPath !== filePath) {
        try {
          await fs.access(legacyPath);
          return true;
        } catch {
          return false;
        }
      }
      return false;
    }
  }

  // ─── Encrypted File Fallback: Write ──────────────────────────────────────

  private async writeFallbackFile(key: string, value: string): Promise<void> {
    await fs.mkdir(this.fallbackDir, { recursive: true, mode: 0o700 });

    const salt = crypto.randomBytes(SALT_LEN);

    const machineSecret = await this.loadMachineSecretForWrite();
    const useV2 = machineSecret !== null;

    // Never downgrade an existing v:2 file to v:1 when the machine secret is
    // unavailable — refuse rather than destroying the stronger root of trust.
    if (!useV2) {
      const existingVersion = await this.readExistingEnvelopeVersion(
        this.getFallbackFilePath(key),
      );
      if (existingVersion === 2) {
        throw new SecureStoreError(
          'Refusing to overwrite v:2 fallback file with a weaker v:1 envelope while the machine secret is unavailable',
          'UNAVAILABLE',
          'Restore the machine secret and re-save the key, or remove the existing file if intentional.',
        );
      }
    }

    const kdfInput = useV2
      ? deriveV2KdfInput(this.serviceName, machineSecret)
      : deriveV1KdfInput(this.serviceName);
    const encKey = await scryptAsync(kdfInput, salt, 32, SCRYPT_PARAMS);

    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', encKey, iv);
    const encrypted = Buffer.concat([
      cipher.update(value, 'utf8'),
      cipher.final(),
    ]);
    const authTag = cipher.getAuthTag();
    const ciphertext = Buffer.concat([salt, iv, authTag, encrypted]);
    const envelope: Envelope = {
      v: useV2 ? 2 : 1,
      crypto: {
        alg: 'aes-256-gcm',
        kdf: 'scrypt',
        N: SCRYPT_PARAMS.N,
        r: SCRYPT_PARAMS.r,
        p: SCRYPT_PARAMS.p,
        saltLen: SALT_LEN,
      },
      data: ciphertext.toString('base64'),
    };

    const finalPath = this.getFallbackFilePath(key);
    const tempPath = finalPath + '.tmp.' + crypto.randomUUID().substring(0, 8);
    const fd = await fs.open(tempPath, 'w', 0o600);
    try {
      await fd.writeFile(JSON.stringify(envelope));
      await fd.sync();
      await fd.close();
      await this.renameWithRetry(tempPath, finalPath);
      await fs.chmod(finalPath, 0o600);
    } catch (error) {
      await fd.close().catch(() => {});
      await fs.unlink(tempPath).catch(() => {});
      throw error;
    }
  }

  private async readExistingEnvelopeVersion(
    filePath: string,
  ): Promise<number | null> {
    let content: string;
    try {
      content = await fs.readFile(filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    try {
      const parsed = JSON.parse(content);
      return isValidEnvelope(parsed) ? parsed.v : null;
    } catch {
      return null;
    }
  }

  private async renameWithRetry(
    tempPath: string,
    finalPath: string,
  ): Promise<void> {
    // Retry rename for Windows concurrent write EPERM issues
    let renameAttempts = 0;
    while (renameAttempts < 3) {
      try {
        await fs.rename(tempPath, finalPath);
        break;
      } catch (error) {
        renameAttempts++;
        if (
          renameAttempts >= 3 ||
          (error as NodeJS.ErrnoException).code !== 'EPERM'
        ) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
  }

  // ─── Encrypted File Fallback: Read ───────────────────────────────────────

  private async readFallbackFile(key: string): Promise<string | null> {
    const filePath = this.getFallbackFilePath(key);
    return this.readFallbackFileAtPath(filePath);
  }

  private async readFallbackFileAtPath(
    filePath: string,
  ): Promise<string | null> {
    let content: string;
    try {
      content = await fs.readFile(filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    let envelope: unknown;
    try {
      envelope = JSON.parse(content);
    } catch {
      throw new SecureStoreError(
        'Fallback file is corrupt or uses an unrecognized format',
        'CORRUPT',
        'Re-save the key or re-authenticate',
      );
    }
    const env = envelope as Record<string, unknown>;
    if (typeof env.v !== 'number' || !ENVELOPE_VERSIONS.has(env.v)) {
      throw new SecureStoreError(
        'Unrecognized envelope version: ' +
          String(env.v) +
          '. This file may require a newer version.',
        'CORRUPT',
        'upgrade to the latest version or re-save the key',
      );
    }
    if (!isValidEnvelope(envelope)) {
      throw new SecureStoreError(
        'Fallback file envelope is malformed',
        'CORRUPT',
        'Re-save the key or re-authenticate',
      );
    }
    const ciphertext = Buffer.from(envelope.data, 'base64');
    const salt = ciphertext.subarray(0, SALT_LEN);
    const iv = ciphertext.subarray(SALT_LEN, SALT_LEN + 12);
    const authTag = ciphertext.subarray(28, 44);
    const encryptedData = ciphertext.subarray(44);
    let kdfInput: string;
    if (envelope.v === 2) {
      const machineSecret = await this.loadMachineSecretForRead();
      if (machineSecret === null) {
        throw new SecureStoreError(
          'v:2 fallback file cannot be decrypted: no machine secret is available. ' +
            'The OS keyring may be disabled or unavailable and no machine-secret file exists on disk.',
          'CORRUPT',
          'Re-enable the OS keyring (security.disableOsKeyring=false) and re-save the key, or ' +
            'restore the machine-secret file on this machine. See the issue #2928 migration notes.',
        );
      }
      kdfInput = deriveV2KdfInput(this.serviceName, machineSecret);
    } else {
      kdfInput = deriveV1KdfInput(this.serviceName);
    }
    const decKey = await scryptAsync(kdfInput, salt, 32, SCRYPT_PARAMS);
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', decKey, iv);
      decipher.setAuthTag(authTag);
      return Buffer.concat([
        decipher.update(encryptedData),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      throw new SecureStoreError(
        'Failed to decrypt fallback file',
        'CORRUPT',
        'Re-save the key or re-authenticate. The file may have been created on a different machine.',
      );
    }
  }
}
