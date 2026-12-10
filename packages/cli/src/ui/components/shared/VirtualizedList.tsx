/**
 * @license
 * Copyright 2025 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  forwardRef,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import type React from 'react';
import { Box } from 'ink';
import { Colors } from '../../colors.js';

import {
  useVirtualizedListState,
  useVirtualizedListEffects,
  useImperativeCtx,
  useViewportAndRender,
  buildImperativeHandle,
} from './VirtualizedList.hooks.js';

import {
  SCROLL_TO_ITEM_END,
  type VirtualizedListProps,
  type VirtualizedListRef,
  type VirtualizedListScrollPosition,
} from './VirtualizedList.types.js';

export { SCROLL_TO_ITEM_END } from './VirtualizedList.types.js';
export type {
  VirtualizedListRef,
  VirtualizedListScrollPosition,
} from './VirtualizedList.types.js';

type ScrollAnchor = { index: number; offset: number };
type ItemBookmark = Extract<
  VirtualizedListScrollPosition,
  { isStickingToBottom: false }
>;

function resolveItemBookmark<T>(
  data: T[],
  keyExtractor: VirtualizedListProps<T>['keyExtractor'],
  { key, offset }: ItemBookmark,
): ScrollAnchor {
  const index = data.findIndex((item, i) => keyExtractor(item, i) === key);
  return index < 0 ? { index: 0, offset: 0 } : { index, offset };
}

function findSavedAnchor<T>({
  data,
  keyExtractor,
  initialScrollPosition,
}: VirtualizedListProps<T>): ScrollAnchor | undefined {
  if (!initialScrollPosition || initialScrollPosition.isStickingToBottom) {
    return undefined;
  }
  return resolveItemBookmark(data, keyExtractor, initialScrollPosition);
}

function useRestoreScrollAnchor(
  initialScrollAnchor: ScrollAnchor | undefined,
  {
    containerHeight,
    heights,
    setScrollAnchor,
  }: ReturnType<typeof useVirtualizedListState>,
): void {
  const restored = useRef(false);
  useLayoutEffect(() => {
    if (!initialScrollAnchor || restored.current || containerHeight <= 0) {
      return;
    }

    const { index, offset } = initialScrollAnchor;
    const height = heights.at(index);
    if (height === undefined) {
      return;
    }

    restored.current = true;
    setScrollAnchor({
      index,
      offset: Math.min(offset, Math.max(0, height - 1)),
    });
  }, [containerHeight, heights, initialScrollAnchor, setScrollAnchor]);
}

function useTrackScrollPosition<T>(
  { data, keyExtractor, onScrollPositionChange }: VirtualizedListProps<T>,
  {
    containerHeight,
    getAnchorForScrollTop,
    isStickingToBottom,
    offsets,
    scrollTop,
    setScrollAnchor,
  }: ReturnType<typeof useVirtualizedListState>,
): void {
  const previous = useRef<{
    data: T[];
    index: number;
    bookmark: ItemBookmark;
  } | null>(null);
  useLayoutEffect(() => {
    if (!onScrollPositionChange || containerHeight <= 0) {
      return;
    }

    if (isStickingToBottom) {
      previous.current = null;
      onScrollPositionChange({ isStickingToBottom: true });
      return;
    }

    const last = previous.current;
    if (last && last.data !== data) {
      const itemAtOldIndex = data[last.index];
      if (
        itemAtOldIndex === undefined ||
        keyExtractor(itemAtOldIndex, last.index) !== last.bookmark.key
      ) {
        // Rebase before the stale index can be saved as a different item.
        previous.current = null;
        setScrollAnchor(resolveItemBookmark(data, keyExtractor, last.bookmark));
        return;
      }
    }

    const { index, offset } = getAnchorForScrollTop(scrollTop, offsets);
    const item = data[index];
    if (item !== undefined) {
      const bookmark: ItemBookmark = {
        isStickingToBottom: false,
        key: keyExtractor(item, index),
        offset,
      };
      previous.current = { data, index, bookmark };
      onScrollPositionChange(bookmark);
    }
  }, [
    containerHeight,
    data,
    getAnchorForScrollTop,
    isStickingToBottom,
    keyExtractor,
    offsets,
    onScrollPositionChange,
    scrollTop,
    setScrollAnchor,
  ]);
}

function useVirtualizedListHandle<T>(
  ref: React.Ref<VirtualizedListRef<T>>,
  state: ReturnType<typeof useVirtualizedListState>,
  data: T[],
  {
    getScrollTop,
    setPendingScrollTop,
  }: ReturnType<typeof useVirtualizedListEffects>,
): void {
  const imperativeCtx = useImperativeCtx(
    state,
    data,
    getScrollTop,
    setPendingScrollTop,
  );
  useImperativeHandle(
    ref,
    () =>
      buildImperativeHandle(
        imperativeCtx,
        state.setScrollAnchor,
        state.setIsStickingToBottom,
        state.getAnchorForScrollTop,
      ),
    [
      imperativeCtx,
      state.getAnchorForScrollTop,
      state.setScrollAnchor,
      state.setIsStickingToBottom,
    ],
  );
}

function VirtualizedList<T>(
  props: VirtualizedListProps<T>,
  ref: React.Ref<VirtualizedListRef<T>>,
) {
  const {
    data,
    renderItem,
    estimatedItemHeight,
    keyExtractor,
    initialScrollIndex,
    initialScrollOffsetInIndex,
  } = props;

  const [{ isStickingToBottom, anchor }] = useState(() => ({
    isStickingToBottom:
      props.initialScrollPosition?.isStickingToBottom ?? false,
    anchor: findSavedAnchor(props),
  }));
  const initialIndex = isStickingToBottom
    ? SCROLL_TO_ITEM_END
    : (anchor?.index ?? initialScrollIndex);

  const state = useVirtualizedListState(
    data,
    estimatedItemHeight,
    initialIndex,
    anchor ? 0 : initialScrollOffsetInIndex,
  );

  const scroll = useVirtualizedListEffects(
    data,
    state.scrollTop,
    state.totalHeight,
    state.scrollableContainerHeight,
    state.scrollAnchor,
    state.isStickingToBottom,
    state.setIsStickingToBottom,
    state.setScrollAnchor,
    state.getAnchorForScrollTop,
    state.offsets,
    anchor ? undefined : initialIndex,
    initialScrollOffsetInIndex,
    state.containerHeight,
    state.scrollableContainerHeight,
    state.heights,
  );

  const { renderedItems, topSpacerHeight, bottomSpacerHeight } =
    useViewportAndRender(state, data, keyExtractor, renderItem);

  useRestoreScrollAnchor(anchor, state);
  useTrackScrollPosition(props, state);

  useVirtualizedListHandle(ref, state, data, scroll);
  return (
    <Box
      ref={state.containerRef}
      overflowY="scroll"
      overflowX="hidden"
      scrollTop={state.scrollTop}
      scrollbarThumbColor={props.scrollbarThumbColor ?? Colors.Gray}
      width="100%"
      height="100%"
      flexDirection="column"
      paddingRight={1}
    >
      <Box flexShrink={0} width="100%" flexDirection="column">
        <Box height={topSpacerHeight} flexShrink={0} />
        {renderedItems}
        <Box height={bottomSpacerHeight} flexShrink={0} />
      </Box>
    </Box>
  );
}

type VirtualizedListComponent = (<T>(
  props: VirtualizedListProps<T> & { ref?: React.Ref<VirtualizedListRef<T>> },
) => React.ReactElement) & { displayName?: string };

const VirtualizedListWithForwardRef = forwardRef(
  VirtualizedList,
) as VirtualizedListComponent;

export { VirtualizedListWithForwardRef as VirtualizedList };

VirtualizedListWithForwardRef.displayName = 'VirtualizedList';
