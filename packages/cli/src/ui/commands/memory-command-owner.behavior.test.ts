/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it, vi } from 'bun:test';
import { createDeferred } from '../../__tests__/async.js';
import { createMockCommandContext } from '../../__tests__/mockCommandContext.js';
import { createUnconfiguredBuiltinOwners } from '../../__tests__/unconfigured-model-command.js';
import { BuiltinCommandLoader } from '../../__tests__/builtin-loader-fixture.js';
import { CommandService } from '../../services/CommandService.js';
import { createDeps } from '../hooks/slash-command-handler-deps-test-helpers.js';
import { processSlashCommand } from '../hooks/slashCommandHandlers.js';
import { isModelVisible } from '../layouts/transcriptFilter.js';
import {
  createTerminalStore,
  type TranscriptViewMode,
} from '../stores/terminal/terminalStore.js';
import { createTurnStore } from '../stores/turn/turnStore.js';
import { MessageType } from '../types.js';
import { createMemoryCommand } from './memoryCommand.js';
import { bindMemoryCommand } from './memoryCommandHost.js';
import type { SlashCommand } from './types.js';

async function registerMemoryCommand(
  memoryCommand: SlashCommand,
): Promise<readonly SlashCommand[]> {
  const registry = await CommandService.create(
    [
      new BuiltinCommandLoader(
        { ...createUnconfiguredBuiltinOwners(), memoryCommand },
        null,
      ),
    ],
    new AbortController().signal,
  );
  return registry.getCommands();
}

describe('registered memory command owner', () => {
  it('shows memory from its bound runtime, not the invocation context', async () => {
    const history: Array<{ text: string }> = [];
    const command = createMemoryCommand({
      isConfigured: true,
      getUserMemory: () => 'registered memory',
      getLlxprtMdFileCount: () => 3,
      getLlxprtMdFilePaths: () => [],
      refreshMemory: async () => ({
        memoryContent: 'registered memory',
        fileCount: 3,
        filePaths: [],
      }),
      updateSystemInstruction: async () => {},
      addItem: (item) => history.push({ text: item.text ?? '' }),
      setMemoryFileCount: () => {},
      saveCoreMemory: async () => {},
    });
    const commands = await registerMemoryCommand(command);
    const memory = commands.find((candidate) => candidate.name === 'memory');
    const show = memory?.subCommands?.find(
      (candidate) => candidate.name === 'show',
    );
    if (!show?.action) throw new Error('Memory show command is unavailable');

    await show.action(
      createMockCommandContext({
        services: {
          config: {
            getUserMemory: () => 'invocation memory',
            getLlxprtMdFileCount: () => 99,
          },
        },
      }),
      '',
    );

    expect(history).toStrictEqual([
      {
        text: 'Current memory content from 3 file(s):\n\n---\nregistered memory\n---',
      },
    ]);
  });
});

interface RefreshNoticeScenario {
  readonly name: string;
  readonly useAlternateBuffer: boolean;
  readonly initialTab: TranscriptViewMode;
  readonly completionTab: TranscriptViewMode;
  readonly noticeAtStart: boolean;
  readonly noticeAtCompletion: boolean;
  readonly fail?: boolean;
}

const refreshNoticeScenarios: readonly RefreshNoticeScenario[] = [
  {
    name: 'notices progress in Model but not completion after switching to All',
    useAlternateBuffer: true,
    initialTab: 'model',
    completionTab: 'all',
    noticeAtStart: true,
    noticeAtCompletion: false,
  },
  {
    name: 'notices completion after switching from All to Model',
    useAlternateBuffer: true,
    initialTab: 'all',
    completionTab: 'model',
    noticeAtStart: false,
    noticeAtCompletion: true,
  },
  {
    name: 'notices a refresh error after switching from All to Model',
    useAlternateBuffer: true,
    initialTab: 'all',
    completionTab: 'model',
    noticeAtStart: false,
    noticeAtCompletion: true,
    fail: true,
  },
  {
    name: 'does not show a notice in the standard buffer',
    useAlternateBuffer: false,
    initialTab: 'model',
    completionTab: 'model',
    noticeAtStart: false,
    noticeAtCompletion: false,
  },
];

describe('/memory refresh transcript notice', () => {
  it.each(refreshNoticeScenarios)('$name', async (scenario) => {
    const terminal = createTerminalStore({
      useAlternateBuffer: scenario.useAlternateBuffer,
      transcriptViewMode: scenario.initialTab,
    });
    const turn = createTurnStore();
    const refresh = createDeferred<{
      memoryContent: string;
      fileCount: number;
    }>();
    const command = createMemoryCommand(
      bindMemoryCommand(
        {
          getUserMemory: () => '',
          getLlxprtMdFileCount: () => 0,
          getLlxprtMdFilePaths: () => [],
          getWorkingDir: () => process.cwd(),
          refreshMemory: () => refresh.promise,
          updateSystemInstructionIfInitialized: () => {},
        },
        turn.commands.addItem,
        () => {},
      ),
    );
    const commands = await registerMemoryCommand(command);
    const deps = createDeps(vi.fn(turn.commands.addItem), { commands });
    const pending = processSlashCommand(
      deps,
      '/memory refresh',
      undefined,
      undefined,
      true,
      (type) => {
        if (!isModelVisible({ type }))
          terminal.commands.setCommandOutputHidden(true);
      },
    );
    const noticeAtStart = terminal.store.getState().commandOutputHidden;
    const historyAtStart = turn.store.getState().history;
    terminal.commands.setTranscriptViewMode(scenario.completionTab);
    const noticeAfterSwitch = terminal.store.getState().commandOutputHidden;
    const failed = scenario.fail === true;
    if (failed) refresh.reject(new Error('refresh source unavailable'));
    else refresh.resolve({ memoryContent: 'test memory', fileCount: 2 });
    await pending;

    expect(
      historyAtStart.map(({ type, text }) => ({ type, text })),
    ).toStrictEqual([
      { type: MessageType.USER, text: '/memory refresh' },
      {
        type: MessageType.INFO,
        text: 'Refreshing memory from source files...',
      },
    ]);
    expect(turn.store.getState().history.at(-1)).toMatchObject(
      failed
        ? {
            type: MessageType.ERROR,
            text: 'Error refreshing memory: refresh source unavailable',
          }
        : {
            type: MessageType.INFO,
            text: 'Memory refreshed successfully. Loaded 11 characters from 2 file(s).',
          },
    );
    expect(noticeAtStart).toBe(scenario.noticeAtStart);
    expect(noticeAfterSwitch).toBe(false);
    expect(terminal.store.getState().commandOutputHidden).toBe(
      scenario.noticeAtCompletion,
    );
  });
});
