/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useRef } from 'react';
import type { DOMElement } from 'ink';
import { Box, Text } from 'ink';
import { useTerminalStore } from '../stores/terminal/TerminalContext.js';
import { useStoreSelector } from '../stores/useStoreSelector.js';
import { SemanticColors } from '../colors.js';
import { useMouseClick } from '../hooks/useMouseClick.js';
import { isMouseEventsActive } from '../utils/mouse.js';
import { Command, getDefaultKeyBindingHint } from '../../config/keyBindings.js';

const ACTIVE_INDICATOR = '◉';
const INACTIVE_INDICATOR = ' ';
const TAB_SEPARATOR = '│';
const LEADING_PAD = '  ';
const TAB_GAP = '   ';

function TranscriptTab({
  label,
  active,
  onClick,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
}): React.ReactElement {
  const labelRef = useRef<DOMElement>(null);
  const indicator = active ? ACTIVE_INDICATOR : INACTIVE_INDICATOR;
  const color = active
    ? SemanticColors.text.accent
    : SemanticColors.text.secondary;

  useMouseClick(labelRef, () => {
    if (isMouseEventsActive()) onClick();
  });

  return (
    <Box alignItems="flex-start">
      <Text color={color} bold={active}>
        {indicator}{' '}
      </Text>
      <Box ref={labelRef}>
        <Text color={color} bold={active}>
          {label}
        </Text>
      </Box>
    </Box>
  );
}

/**
 * Renders the tab strip above the transcript region.
 * Two tabs: Model (default) and All.
 * The active tab is shown with a radio indicator (◉) and bold accent color;
 * inactive tabs use secondary text color.
 *
 * Mouse clicks on each tab label switch the view mode. The component renders
 * even when mouse events are disabled; only the click handler is gated.
 */
export function TranscriptTabs(): React.ReactElement {
  const { store, commands } = useTerminalStore();

  const transcriptViewMode = useStoreSelector(
    store,
    (s) => s.transcriptViewMode,
  );
  const commandOutputHidden = useStoreSelector(
    store,
    (s) => s.commandOutputHidden,
  );

  const isModelActive = transcriptViewMode === 'model';

  return (
    <Box flexDirection="row">
      <Text color={SemanticColors.text.secondary}>{LEADING_PAD}</Text>
      <TranscriptTab
        label="Model"
        active={isModelActive}
        onClick={() => commands.setTranscriptViewMode('model')}
      />

      <Text color={SemanticColors.text.secondary}>{TAB_GAP}</Text>
      <Text color={SemanticColors.text.secondary}>{TAB_SEPARATOR}</Text>
      <Text color={SemanticColors.text.secondary}>{TAB_GAP}</Text>

      <TranscriptTab
        label="All"
        active={!isModelActive}
        onClick={() => commands.setTranscriptViewMode('all')}
      />
      {isModelActive && commandOutputHidden && (
        <Box marginLeft={3}>
          <Text color={SemanticColors.text.accent}>
            Command output is in All (
            {getDefaultKeyBindingHint(
              Command.TOGGLE_TRANSCRIPT_VIEW,
            ).toUpperCase()}
            ).
          </Text>
        </Box>
      )}
    </Box>
  );
}
