/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useRef } from 'react';
import type { ReactElement } from 'react';
import { ScrollableList } from '../components/shared/ScrollableList.js';
import type { VirtualizedListScrollPosition } from '../components/shared/VirtualizedList.js';
import type { TranscriptViewMode } from '../stores/terminal/terminalStore.js';
import { useHasActiveDialog } from './DefaultAppLayoutHelpers.js';
import {
  estimateScrollableMainContentItemHeight,
  keyExtractorScrollableMainContentItem,
  renderScrollableMainContentItem,
  type ScrollableMainContentItem,
} from './scrollableMainContent.js';

const START_AT_BOTTOM: VirtualizedListScrollPosition = {
  isStickingToBottom: true,
};

export function TranscriptScroll({
  data,
  mode,
}: {
  data: ScrollableMainContentItem[];
  mode: TranscriptViewMode;
}): ReactElement {
  const dialogsVisible = useHasActiveDialog();
  const positions = useRef<
    Partial<Record<TranscriptViewMode, VirtualizedListScrollPosition>>
  >({});
  const savePosition = useCallback(
    (position: VirtualizedListScrollPosition): void => {
      positions.current = { ...positions.current, [mode]: position };
    },
    [mode],
  );

  return (
    <ScrollableList
      key={mode}
      hasFocus={!dialogsVisible}
      data={data}
      renderItem={renderScrollableMainContentItem}
      keyExtractor={keyExtractorScrollableMainContentItem}
      estimatedItemHeight={estimateScrollableMainContentItemHeight}
      initialScrollPosition={positions.current[mode] ?? START_AT_BOTTOM}
      onScrollPositionChange={savePosition}
    />
  );
}
