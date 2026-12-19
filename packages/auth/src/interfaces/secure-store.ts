/**
 * @plan:PLAN-20260608-ISSUE1586.P06
 * @requirement:REQ-INTF-001.1
 */

/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Error codes for secure store operations.
 * Derived from core SecureStore error handling evidence (P01 dependency-audit).
 *
 * `RUNTIME_REPLACED` is a terminal error identity: downstream swallow/fallback
 * layers must rethrow it rather than absorb it (issue #2926).
 */
export type SecureStoreErrorCode =
  | 'UNAVAILABLE'
  | 'LOCKED'
  | 'DENIED'
  | 'CORRUPT'
  | 'TIMEOUT'
  | 'NOT_FOUND'
  | 'RUNTIME_REPLACED'
  | 'CONFLICT';

/**
 * Error shape thrown/rejected by ISecureStore operations.
 * Matches core's SecureStoreError structure used in keyring-token-store.ts
 * catch blocks (error.code, error.remediation).
 */
export interface ISecureStoreError extends Error {
  code: SecureStoreErrorCode;
  remediation: string;
}

/**
 * Interface for persistent secure token storage.
 *
 * KeyringTokenStore delegates storage operations to an ISecureStore instance
 * injected via DI. Core provides the concrete SecureStore implementation
 * backed by @napi-rs/keyring.
 *
 * Method signatures match core SecureStore's public API:
 * - get (L347 usage in keyring-token-store.ts)
 * - set (L330 usage)
 * - delete (L395 usage)
 * - list (L414, L437 usage)
 * - has (L657 in core SecureStore)
 *
 * @plan:PLAN-20260608-ISSUE1586.P06
 * @requirement:REQ-INTF-001.1
 */
export interface ISecureStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<boolean>;
  list(options?: { readonly strict?: boolean }): Promise<string[]>;
  has(key: string): Promise<boolean>;
  /**
   * Rejects with a LOCKED store error when the OS keychain is locked to this
   * session, so an absent credential is not mistaken for "never logged in"
   * (issue #4162). Resolves when the keychain is reachable or not in use.
   */
  assertKeychainReachable?(): Promise<void>;
}

/**
 * Type guard: narrows to an ISecureStoreError whose code is RUNTIME_REPLACED.
 * Downstream swallow/fallback layers must rethrow this terminal error rather
 * than absorb it (issue #2926).
 *
 * @plan PLAN-20260801-ISSUE2926
 * @requirement R3
 */
export function isRuntimeReplacedStoreError(
  error: unknown,
): error is ISecureStoreError {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'RUNTIME_REPLACED'
  );
}

const CREDENTIAL_STORE_OUTAGE_CODES: ReadonlySet<string> = new Set([
  'UNAVAILABLE',
  'LOCKED',
  'DENIED',
  'TIMEOUT',
  'RUNTIME_REPLACED',
]);

/**
 * Structural guard for a credential-store infrastructure failure: the secure
 * store reported that it could not be used (locked, denied, timed out,
 * unavailable, or its runtime was replaced). Like `isRuntimeReplacedStoreError`
 * it is duck-typed on `code`, so it survives duplicated package copies.
 *
 * A missing or corrupt credential is deliberately NOT an outage: those mean
 * there is nothing usable to read and login is the correct remediation.
 * Errors without a recognized structural code are never classified here.
 */
export function isCredentialStoreOutageError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }
  return (
    typeof error.code === 'string' &&
    CREDENTIAL_STORE_OUTAGE_CODES.has(error.code)
  );
}
