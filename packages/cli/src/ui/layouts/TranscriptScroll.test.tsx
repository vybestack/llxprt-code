/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'bun:test';
import { act } from 'react';
import type { ReactElement } from 'react';
import stripAnsi from 'strip-ansi';
import { Colors } from '../colors.js';
import type { TranscriptViewMode } from '../stores/terminal/terminalStore.js';
import type { ScrollableMainContentItem } from './scrollableMainContent.js';

const realInk: typeof import('ink') = await import(import.meta.resolve('ink'));
const { Box, Text } = realInk;
void vi.mock('ink', () => realInk);

const { render } = await import('../../__tests__/render.js');
const { KeypressProvider } = await import('../contexts/KeypressContext.js');
const { MouseProvider } = await import('../contexts/MouseContext.js');
const { ScrollProvider } = await import('../contexts/ScrollProvider.js');
const { DialogProvider } = await import('../stores/dialog/DialogContext.js');
const { createDialogStore } = await import('../stores/dialog/dialogStore.js');
const { TranscriptScroll } = await import('./TranscriptScroll.js');

const SCROLL_UP = '\x1b[1;2A';
const SCROLL_DOWN = '\x1b[1;2B';

function item(key: string, rows = 3): ScrollableMainContentItem {
  return {
    key,
    estimatedHeight: 100,
    element: (
      <Text color={Colors.Foreground}>
        {Array.from({ length: rows }, (_, i) => `${key}:${i + 1}`).join('\n')}
      </Text>
    ),
  };
}

function setup(mode: TranscriptViewMode, data: ScrollableMainContentItem[]) {
  const dialogs = createDialogStore();
  function tree(
    activeMode: TranscriptViewMode,
    activeData: ScrollableMainContentItem[],
  ): ReactElement {
    return (
      <DialogProvider store={dialogs}>
        <KeypressProvider>
          <MouseProvider>
            <ScrollProvider>
              <Box height={4} width={30} flexDirection="column">
                <TranscriptScroll mode={activeMode} data={activeData} />
              </Box>
            </ScrollProvider>
          </MouseProvider>
        </KeypressProvider>
      </DialogProvider>
    );
  }
  const view = render(tree(mode, data));
  return {
    show: (
      nextMode: TranscriptViewMode,
      nextData: ScrollableMainContentItem[],
    ): void => view.rerender(tree(nextMode, nextData)),
    press: (key: string): void => view.stdin.write(key),
    rows: (): string[] =>
      stripAnsi(view.lastFrame() ?? '')
        .split('\n')
        .flatMap((row) => row.match(/^[a-z]+:\d+/)?.[0] ?? []),
    dialogs: dialogs.commands,
    unmount: view.unmount,
  };
}

describe('TranscriptScroll', () => {
  it('restores each mode to its own row within a multiline item', () => {
    const model = [item('reasoning'), item('answer')];
    const all = [item('reasoning'), item('tool'), item('answer')];
    const expectedModelRows = [
      'reasoning:2',
      'reasoning:3',
      'answer:1',
      'answer:2',
    ];
    const expectedAllRows = ['tool:1', 'tool:2', 'tool:3', 'answer:1'];
    const view = setup('model', model);
    try {
      view.press(SCROLL_UP);
      const modelRows = view.rows();

      view.show('all', all);
      expect(view.rows()).toStrictEqual([
        'tool:3',
        'answer:1',
        'answer:2',
        'answer:3',
      ]);
      view.press(SCROLL_UP);
      view.press(SCROLL_UP);
      const allRows = view.rows();

      view.show('model', model);
      const restoredModelRows = view.rows();
      view.show('all', all);
      expect([
        modelRows,
        allRows,
        restoredModelRows,
        view.rows(),
      ]).toStrictEqual([
        expectedModelRows,
        expectedAllRows,
        expectedModelRows,
        expectedAllRows,
      ]);
    } finally {
      view.unmount();
    }
  });

  it('finds the same item after history replacement moves its index', () => {
    const view = setup('model', [
      item('old'),
      item('reasoning'),
      item('answer'),
    ]);
    try {
      view.press(SCROLL_UP);
      view.show('all', [item('tool', 6)]);
      view.show('model', [item('reasoning'), item('answer'), item('new')]);
      expect(view.rows()).toStrictEqual([
        'reasoning:2',
        'reasoning:3',
        'answer:1',
        'answer:2',
      ]);
    } finally {
      view.unmount();
    }
  });

  it('keeps the visible row when older history is evicted in the active mode', () => {
    const model = [item('old', 5), item('reasoning'), item('answer')];
    const view = setup('model', model);
    try {
      const expectedRows = [
        'reasoning:2',
        'reasoning:3',
        'answer:1',
        'answer:2',
      ];
      view.press(SCROLL_UP);
      expect(view.rows()).toStrictEqual(expectedRows);

      view.show('model', [item('reasoning'), item('answer'), item('new')]);
      expect(view.rows()).toStrictEqual(expectedRows);
    } finally {
      view.unmount();
    }
  });

  it('starts at the first row when active history is completely replaced', () => {
    const view = setup('model', [
      item('old'),
      item('reasoning'),
      item('answer'),
    ]);
    try {
      view.press(SCROLL_UP);
      view.show('model', [item('first'), item('second'), item('third')]);
      expect(view.rows()).toStrictEqual([
        'first:1',
        'first:2',
        'first:3',
        'second:1',
      ]);
    } finally {
      view.unmount();
    }
  });

  it('keeps following the tail when older history is evicted in the active mode', () => {
    const view = setup('model', [
      item('old'),
      item('reasoning'),
      item('answer'),
    ]);
    try {
      view.show('model', [item('reasoning'), item('answer'), item('new')]);
      expect(view.rows()).toStrictEqual([
        'answer:3',
        'new:1',
        'new:2',
        'new:3',
      ]);
    } finally {
      view.unmount();
    }
  });

  it('uses the earliest remaining row when history removes the saved item', () => {
    const view = setup('model', [item('old'), item('answer')]);
    try {
      view.press(SCROLL_UP);
      view.show('all', [item('tool', 6)]);
      view.show('model', [item('answer'), item('new')]);
      expect(view.rows()).toStrictEqual([
        'answer:1',
        'answer:2',
        'answer:3',
        'new:1',
      ]);
    } finally {
      view.unmount();
    }
  });

  it('keeps following new rows in a mode previously left at the bottom', () => {
    const model = [item('reasoning'), item('answer')];
    const view = setup('model', model);
    try {
      view.press(SCROLL_UP);
      view.press(SCROLL_DOWN);
      view.show('all', [item('tool', 6)]);
      view.press(SCROLL_UP);
      view.show('model', [...model, item('new')]);
      expect(view.rows()).toStrictEqual([
        'answer:3',
        'new:1',
        'new:2',
        'new:3',
      ]);
      view.show('model', [...model, item('new'), item('latest')]);
      expect(view.rows()).toStrictEqual([
        'new:3',
        'latest:1',
        'latest:2',
        'latest:3',
      ]);
    } finally {
      view.unmount();
    }
  });

  it('restores a row deeper than the initial estimate for its item', () => {
    const model = [item('reasoning', 230)];
    const view = setup('model', model);
    try {
      view.press(SCROLL_UP);
      expect(view.rows()[0]).toBe('reasoning:226');
      view.show('all', [item('tool', 6)]);
      view.show('model', [...model, item('new'), item('latest')]);
      expect(view.rows()).toStrictEqual([
        'reasoning:226',
        'reasoning:227',
        'reasoning:228',
        'reasoning:229',
      ]);
    } finally {
      view.unmount();
    }
  });

  it('clamps a saved row when the same item becomes shorter', () => {
    const view = setup('model', [item('reasoning', 12)]);
    try {
      view.press(SCROLL_UP);
      view.show('all', [item('tool', 6)]);
      view.show('model', [item('reasoning'), item('answer', 12)]);
      expect(view.rows()).toStrictEqual([
        'reasoning:3',
        'answer:1',
        'answer:2',
        'answer:3',
      ]);
    } finally {
      view.unmount();
    }
  });

  it('does not scroll the visible transcript while a dialog owns input', () => {
    const view = setup('model', [item('reasoning'), item('answer')]);
    try {
      act(() => view.dialogs.openDialog({ kind: 'settings', payload: {} }));
      view.press(SCROLL_UP);
      expect(view.rows()).toStrictEqual([
        'reasoning:3',
        'answer:1',
        'answer:2',
        'answer:3',
      ]);
      act(() => view.dialogs.closeDialog('settings'));
      view.press(SCROLL_UP);
      expect(view.rows()).toStrictEqual([
        'reasoning:2',
        'reasoning:3',
        'answer:1',
        'answer:2',
      ]);
    } finally {
      view.unmount();
    }
  });
});
