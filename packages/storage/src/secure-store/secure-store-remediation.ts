/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { RUNTIME_REPLACED_REMEDIATION } from './runtime-replaced-errors.js';
import type { SecureStoreErrorCode } from './secure-store-errors.js';

/** The user-facing next step for each SecureStore failure classification. */
export function getRemediation(code: SecureStoreErrorCode): string {
  switch (code) {
    case 'UNAVAILABLE':
      return 'Use --key, install a keyring backend, use seatbelt mode, or allow encrypted fallback storage';
    case 'LOCKED':
      return 'Unlock your keyring';
    case 'DENIED':
      return 'Check permissions, run as correct user';
    case 'CORRUPT':
      return 'Re-save the key or re-authenticate';
    case 'TIMEOUT':
      return 'Retry, check system load';
    case 'NOT_FOUND':
      return 'Save the key first';
    case 'RUNTIME_REPLACED':
      return RUNTIME_REPLACED_REMEDIATION;
    case 'CONFLICT':
      return 'Retry the operation; another process wrote this credential concurrently';
    default:
      return 'An unexpected error occurred';
  }
}
