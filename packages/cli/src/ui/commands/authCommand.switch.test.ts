/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Issue #4149: `/auth <provider> switch <bucket>` chooses where later requests
 * start. The owner decides which scope the choice applies to; the command
 * reports the owner's decision and never reports success for a switch that
 * changed nothing. The OAuth owner is the boundary double here; its own
 * selection rules are tested against the real owner in the providers package.
 */

import { describe, it, expect } from 'bun:test';
import type { OAuthManager } from '@vybestack/llxprt-code-providers/auth.js';
import { AuthCommandExecutor } from './authCommand.js';

type Selection = Awaited<ReturnType<OAuthManager['selectStartingSlot']>>;

function executorWith(selection: Selection): {
  executor: AuthCommandExecutor;
  legacyWrites: Array<{ provider: string; bucket: string }>;
} {
  const legacyWrites: Array<{ provider: string; bucket: string }> = [];
  const oauth = {
    getSupportedProviders: () => ['claudecode'],
    listBuckets: async () => ['default', 'work', 'spare'],
    selectStartingSlot: async () => selection,
    setSessionBucket: (provider: string, bucket: string) => {
      legacyWrites.push({ provider, bucket });
    },
  } as unknown as OAuthManager;
  return { executor: new AuthCommandExecutor(oauth, () => {}), legacyWrites };
}

describe('/auth <provider> switch (issue #4149)', () => {
  it('reports a selected starting bucket and says failover still applies', async () => {
    const { executor, legacyWrites } = executorWith({ status: 'selected' });

    const result = await executor.execute('claudecode switch work');

    expect(result).toMatchObject({ type: 'message', messageType: 'info' });
    expect(JSON.stringify(result)).toContain('failover');
    expect(legacyWrites).toStrictEqual([]);
  });

  it('refuses an ambiguous switch and says nothing was changed', async () => {
    const { executor, legacyWrites } = executorWith({
      status: 'ambiguous',
      candidates: 2,
    });

    const result = await executor.execute('claudecode switch work');

    expect(result).toMatchObject({ type: 'message', messageType: 'error' });
    expect(JSON.stringify(result)).toContain('Nothing was changed');
    expect(legacyWrites).toStrictEqual([]);
  });

  it('refuses a bucket that no active profile of the provider lists', async () => {
    const { executor, legacyWrites } = executorWith({ status: 'ineligible' });

    const result = await executor.execute('claudecode switch spare');

    expect(result).toMatchObject({ type: 'message', messageType: 'error' });
    expect(JSON.stringify(result)).toContain('not in the bucket list');
    expect(legacyWrites).toStrictEqual([]);
  });

  it('keeps the provider-level switch when no profile scope exists', async () => {
    const { executor, legacyWrites } = executorWith({ status: 'unscoped' });

    const result = await executor.execute('claudecode switch work');

    expect(result).toMatchObject({ type: 'message', messageType: 'info' });
    expect(legacyWrites).toStrictEqual([
      { provider: 'claudecode', bucket: 'work' },
    ]);
  });
});
