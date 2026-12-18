/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Issue #4162: telling a keychain that is locked to this session apart from
 * a credential that does not exist, and an empty keyring listing apart from
 * one a busy Secret Service failed to answer.
 */

import { SecureStoreError } from './secure-store-errors.js';

/** Why a read found nothing while the OS keychain was not reachable. */
export const KEYCHAIN_LOCKED_MESSAGE =
  'The OS keychain is locked to this session, so stored credentials cannot be read. On macOS this happens in an SSH session, or in a tmux server first started over SSH.';

export const KEYCHAIN_LOCKED_REMEDIATION =
  'Run `security unlock-keychain ~/Library/Keychains/login.keychain-db` in this session and restart llxprt, or start llxprt from the desktop session.';

export function createKeychainLockedError(): SecureStoreError {
  return new SecureStoreError(
    `${KEYCHAIN_LOCKED_MESSAGE} ${KEYCHAIN_LOCKED_REMEDIATION}`,
    'LOCKED',
    KEYCHAIN_LOCKED_REMEDIATION,
  );
}

type KeyringCredential = { account: string; password: string };

/**
 * A busy or briefly unreachable Secret Service can answer an enumeration
 * with no entries, so an empty answer is re-read up to `confirmations` times
 * before it is believed. A non-empty answer is returned from the first call.
 */
export async function findCredentialsConfirmingEmpty(
  find: (service: string) => Promise<KeyringCredential[]>,
  service: string,
  confirmations: number,
): Promise<KeyringCredential[]> {
  let creds = await find(service);
  for (
    let confirmation = 0;
    creds.length === 0 && confirmation < confirmations;
    confirmation += 1
  ) {
    creds = await find(service);
  }
  return creds;
}
