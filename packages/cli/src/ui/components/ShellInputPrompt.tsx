/**
 * @license
 * Copyright 2025 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, useCallback, useContext } from 'react';
import type React from 'react';
import { useKeypress } from '../hooks/useKeypress.js';
import { ShellExecutionService } from '@vybestack/llxprt-code-core';
import { keyToAnsi, type Key } from '../hooks/keyToAnsi.js';
import { Command, keyMatchers } from '../keyMatchers.js';

export const ShellTranscriptInputContext = createContext(false);

export interface ShellInputPromptProps {
  activeShellPtyId: number | null;
  focus?: boolean;
}

export const ShellInputPrompt: React.FC<ShellInputPromptProps> = ({
  activeShellPtyId,
  focus = true,
}) => {
  const reserveTranscriptToggle = useContext(ShellTranscriptInputContext);
  const handleInput = useCallback(
    (key: Key) => {
      if (
        !focus ||
        keyMatchers[Command.TOGGLE_TODO_DIALOG](key) ||
        (reserveTranscriptToggle &&
          keyMatchers[Command.TOGGLE_TRANSCRIPT_VIEW](key))
      ) {
        return;
      }
      const targetPtyId =
        activeShellPtyId ?? ShellExecutionService.getLastActivePtyId();
      if (
        targetPtyId == null ||
        targetPtyId === 0 ||
        Number.isNaN(targetPtyId)
      ) {
        return;
      }
      const ptyId = targetPtyId;
      if (key.ctrl && key.shift && key.name === 'up') {
        ShellExecutionService.scrollPty(ptyId, -1);
        return;
      }

      if (key.ctrl && key.shift && key.name === 'down') {
        ShellExecutionService.scrollPty(ptyId, 1);
        return;
      }

      const ansiSequence = keyToAnsi(key);
      if (ansiSequence) {
        ShellExecutionService.writeToPty(ptyId, ansiSequence);
      }
    },
    [focus, activeShellPtyId, reserveTranscriptToggle],
  );

  useKeypress(handleInput, { isActive: focus });

  return null;
};
