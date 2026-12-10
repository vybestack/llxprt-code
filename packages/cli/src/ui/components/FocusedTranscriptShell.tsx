/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactElement } from 'react';
import { Box } from 'ink';
import { ShellExecutionService } from '@vybestack/llxprt-code-core';
import { SHELL_COMMAND_NAME, SHELL_NAME } from '../constants.js';
import {
  ToolCallStatus,
  type HistoryItemWithoutId,
  type IndividualToolCallDisplay,
} from '../types.js';
import { ShellTranscriptInputContext } from './ShellInputPrompt.js';
import {
  ToolMessage,
  type ShellSessionRuntime,
} from './messages/ToolMessage.js';

export function findFocusedTranscriptShell(
  items: readonly HistoryItemWithoutId[],
  activeShellPtyId: number | null,
  embeddedShellFocused: boolean,
): IndividualToolCallDisplay | undefined {
  if (!embeddedShellFocused) return undefined;
  const ptyId = activeShellPtyId ?? ShellExecutionService.getLastActivePtyId();
  if (ptyId === null || !ShellExecutionService.isActivePty(ptyId)) {
    return undefined;
  }
  for (const item of items) {
    if (item.type !== 'tool_group') continue;
    const shell = item.tools.find(
      (tool) =>
        tool.ptyId === ptyId &&
        (tool.name === SHELL_COMMAND_NAME || tool.name === SHELL_NAME) &&
        tool.status !== ToolCallStatus.Confirming,
    );
    if (shell) return shell;
  }
  return undefined;
}

export function withoutFocusedPendingShell(
  items: HistoryItemWithoutId[],
  shell: IndividualToolCallDisplay | undefined,
): HistoryItemWithoutId[] {
  if (!shell) return items;
  return items.flatMap((item): HistoryItemWithoutId[] => {
    if (item.type !== 'tool_group' || !item.tools.includes(shell))
      return [item];
    const tools = item.tools.filter((tool) => tool !== shell);
    return tools.length > 0 ? [{ ...item, tools }] : [];
  });
}

export function FocusedTranscriptShell({
  tool,
  runtime,
  width,
  height,
}: {
  tool: IndividualToolCallDisplay;
  runtime: ShellSessionRuntime;
  width: number;
  height: number;
}): ReactElement {
  return (
    <ShellTranscriptInputContext.Provider value={true}>
      <Box flexDirection="column" flexShrink={0} marginLeft={1}>
        <ToolMessage
          {...tool}
          shell={runtime}
          terminalWidth={width}
          availableTerminalHeight={Math.max(1, Math.floor(height / 2))}
          activeShellPtyId={tool.ptyId}
          embeddedShellFocused={true}
          isFirst={true}
        />
      </Box>
    </ShellTranscriptInputContext.Provider>
  );
}
