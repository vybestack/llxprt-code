/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HistoryItem, HistoryItemWithoutId } from '../types.js';
import type { TranscriptViewMode } from '../stores/terminal/terminalStore.js';

/**
 * Checks whether a history item should be shown in model-only view.
 * Model-only mode keeps AI responses (gemini, gemini_content) and hides
 * everything else (tool calls, user input, info, errors, etc.).
 */
export function isModelVisible(
  item: Pick<HistoryItemWithoutId, 'type'>,
): boolean {
  return item.type === 'gemini' || item.type === 'gemini_content';
}

/**
 * Filters a history array by the current transcript view mode.
 * - 'all' returns the items unchanged (same reference when no filtering needed).
 * - 'model' keeps only gemini and gemini_content items.
 */
export function filterHistoryByViewMode(
  items: HistoryItem[],
  mode: TranscriptViewMode,
): HistoryItem[] {
  if (mode === 'all') return items;
  return items.filter(isModelVisible);
}

/**
 * Filters pending history items (HistoryItemWithoutId) by view mode.
 * Same predicate as filterHistoryByViewMode, but accepts the shape
 * used for streaming/in-progress items that lack an id.
 */
export function filterPendingByViewMode(
  items: HistoryItemWithoutId[],
  mode: TranscriptViewMode,
): HistoryItemWithoutId[] {
  if (mode === 'all') return items;
  return items.filter(isModelVisible);
}
