/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';
import {
  filterHistoryByViewMode,
  filterPendingByViewMode,
} from './transcriptFilter.js';
import type { HistoryItem, HistoryItemWithoutId } from '../types.js';

describe('transcriptFilter', () => {
  describe('filterHistoryByViewMode', () => {
    it('returns all items unchanged when mode is "all"', () => {
      const items: HistoryItem[] = [
        { id: 1, type: 'user', text: 'Hello' },
        { id: 2, type: 'gemini', text: 'Response' },
        { id: 3, type: 'tool_group', tools: [] },
      ];

      const result = filterHistoryByViewMode(items, 'all');
      expect(result).toBe(items); // Same reference when no filtering needed
      expect(result).toHaveLength(3);
    });

    it('keeps only gemini and gemini_content items when mode is "model"', () => {
      const items: HistoryItem[] = [
        { id: 1, type: 'user', text: 'Hello' },
        { id: 2, type: 'gemini', text: 'Response 1' },
        { id: 3, type: 'tool_group', tools: [] },
        { id: 4, type: 'gemini_content', text: 'Response 2' },
        { id: 5, type: 'info', text: 'Info message' },
        { id: 6, type: 'error', text: 'Error message' },
      ];

      const result = filterHistoryByViewMode(items, 'model');
      expect(result).toHaveLength(2);
      expect(result[0]?.id).toBe(2);
      expect(result[0]?.type).toBe('gemini');
      expect(result[1]?.id).toBe(4);
      expect(result[1]?.type).toBe('gemini_content');
    });

    it('returns empty array when no model items exist in model mode', () => {
      const items: HistoryItem[] = [
        { id: 1, type: 'user', text: 'Hello' },
        { id: 2, type: 'tool_group', tools: [] },
        { id: 3, type: 'info', text: 'Info' },
      ];

      const result = filterHistoryByViewMode(items, 'model');
      expect(result).toHaveLength(0);
    });

    it('handles empty array correctly', () => {
      const items: HistoryItem[] = [];

      const allResult = filterHistoryByViewMode(items, 'all');
      const modelResult = filterHistoryByViewMode(items, 'model');

      expect(allResult).toHaveLength(0);
      expect(modelResult).toHaveLength(0);
    });
  });

  describe('filterPendingByViewMode', () => {
    it('returns all items unchanged when mode is "all"', () => {
      const items: HistoryItemWithoutId[] = [
        { type: 'user', text: 'Pending user' },
        { type: 'gemini', text: 'Pending model' },
      ];

      const result = filterPendingByViewMode(items, 'all');
      expect(result).toBe(items); // Same reference
      expect(result).toHaveLength(2);
    });

    it('keeps only gemini and gemini_content items when mode is "model"', () => {
      const items: HistoryItemWithoutId[] = [
        { type: 'user', text: 'Pending user' },
        { type: 'gemini', text: 'Pending model 1' },
        { type: 'tool_group', tools: [] },
        { type: 'gemini_content', text: 'Pending model 2' },
        { type: 'info', text: 'Pending info' },
      ];

      const result = filterPendingByViewMode(items, 'model');
      expect(result).toHaveLength(2);
      expect(result[0]?.type).toBe('gemini');
      expect(result[1]?.type).toBe('gemini_content');
    });

    it('handles empty array correctly', () => {
      const items: HistoryItemWithoutId[] = [];

      const allResult = filterPendingByViewMode(items, 'all');
      const modelResult = filterPendingByViewMode(items, 'model');

      expect(allResult).toHaveLength(0);
      expect(modelResult).toHaveLength(0);
    });
  });
});
