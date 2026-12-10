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
  const containerRef = useRef<DOMElement | null>(null);

  const transcriptViewMode = useStoreSelector(
    store,
    (s) => s.transcriptViewMode,
  );
  const commandOutputHidden = useStoreSelector(
    store,
    (s) => s.commandOutputHidden,
  );

  useMouseClick(
    containerRef,
    (event, relativeX) => {
      if (!isMouseEventsActive()) return;

      // Measure the rendered text to determine click regions.
      // Layout: [leading pad 2][model indicator 1][space 1][Model 5][gap 3][sep 1][gap 3][all indicator 1][space 1][All 3]
      // Offsets (0-based, relative to container):
      // Model label: columns 4..8 (inclusive), i.e. x in [4, 9)
      // All label:   columns 18..20 (inclusive), i.e. x in [18, 21)
      const modelStart = 4;
      const modelEnd = 9;
      const allStart = 18;
      const allEnd = 21;

      if (relativeX >= modelStart && relativeX < modelEnd) {
        commands.setTranscriptViewMode('model');
      } else if (relativeX >= allStart && relativeX < allEnd) {
        commands.setTranscriptViewMode('all');
      }
    },
    { button: 'left' },
  );

  const isModelActive = transcriptViewMode === 'model';
  const modelIndicator = isModelActive ? ACTIVE_INDICATOR : INACTIVE_INDICATOR;
  const allIndicator = isModelActive ? INACTIVE_INDICATOR : ACTIVE_INDICATOR;

  return (
    <Box ref={containerRef} flexDirection="row">
      <Text color={SemanticColors.text.secondary}>{LEADING_PAD}</Text>

      <Text
        color={
          isModelActive
            ? SemanticColors.text.accent
            : SemanticColors.text.secondary
        }
        bold={isModelActive}
      >
        {modelIndicator} Model
      </Text>

      <Text color={SemanticColors.text.secondary}>{TAB_GAP}</Text>
      <Text color={SemanticColors.text.secondary}>{TAB_SEPARATOR}</Text>
      <Text color={SemanticColors.text.secondary}>{TAB_GAP}</Text>

      <Text
        color={
          isModelActive
            ? SemanticColors.text.secondary
            : SemanticColors.text.accent
        }
        bold={!isModelActive}
      >
        {allIndicator} All
      </Text>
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
