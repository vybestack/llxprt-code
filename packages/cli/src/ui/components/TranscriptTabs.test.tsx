/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Component tests for TranscriptTabs.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act } from 'react';
import { MouseProvider } from '../contexts/MouseContext.js';
import { TerminalProvider } from '../stores/terminal/TerminalContext.js';
import { createTerminalStore } from '../stores/terminal/terminalStore.js';
import { TranscriptTabs } from './TranscriptTabs.js';
import { render as actRender } from '../../__tests__/render.js';
import { waitFor } from '../../__tests__/async.js';
import { disableMouseEvents, enableMouseEvents } from '../utils/mouse.js';

function renderTranscriptTabs(
  mode: 'model' | 'all',
  mouseEnabled: boolean = true,
) {
  const store = createTerminalStore({ transcriptViewMode: mode });

  const { lastFrame, unmount, stdin } = actRender(
    <TerminalProvider store={store}>
      <MouseProvider mouseEventsEnabled={mouseEnabled}>
        <TranscriptTabs />
      </MouseProvider>
    </TerminalProvider>,
  );

  return { lastFrame, unmount, store, stdin };
}

describe('TranscriptTabs', () => {
  it('renders both Model and All labels', () => {
    const { lastFrame, unmount } = renderTranscriptTabs('model');
    const frame = lastFrame();

    expect(frame).toContain('Model');
    expect(frame).toContain('All');
    expect(frame).toContain('│');

    unmount();
  });

  it('shows Model as active by default', () => {
    const { lastFrame, unmount } = renderTranscriptTabs('model');
    const frame = lastFrame();

    // Model should have the active indicator
    expect(frame).toContain('◉');

    unmount();
  });

  it('switches active tab when mode changes to all', () => {
    const { lastFrame, unmount } = renderTranscriptTabs('all');
    const frame = lastFrame();

    // Should still render both labels
    expect(frame).toContain('Model');
    expect(frame).toContain('All');
    // All should have the indicator when active
    expect(frame).toContain('◉');

    unmount();
  });
});

describe('TranscriptTabs mouse interaction', () => {
  beforeEach(() => {
    enableMouseEvents();
  });

  afterEach(() => {
    disableMouseEvents();
  });

  it('switches to model when the Model tab label is clicked', async () => {
    // Start in 'all' mode so a click on Model has an observable effect.
    const { store, unmount, stdin } = renderTranscriptTabs('all');

    // The tab strip is the root element at x=0. The Model label spans
    // relative columns [4, 9); click the middle of it (col 5 0-based ->
    // terminal col 6, 1-based). Row 1 is the only row.
    await act(async () => {
      stdin.write('\x1b[<0;6;1M');
    });

    await waitFor(() => {
      expect(store.store.getState().transcriptViewMode).toBe('model');
    });

    unmount();
  });

  it('switches to all when the All tab label is clicked', async () => {
    // Start in 'model' mode so a click on All has an observable effect.
    const { store, unmount, stdin } = renderTranscriptTabs('model');

    // The All label spans relative columns [18, 21); click the middle of it
    // (col 19 0-based -> terminal col 20, 1-based).
    await act(async () => {
      stdin.write('\x1b[<0;20;1M');
    });

    await waitFor(() => {
      expect(store.store.getState().transcriptViewMode).toBe('all');
    });

    unmount();
  });

  it('includes label edges but excludes adjacent indicators and spacing', async () => {
    const { store, unmount, stdin } = renderTranscriptTabs('model');
    const click = async (col: number): Promise<void> => {
      await act(async () => stdin.write(`\x1b[<0;${col};1M`));
    };

    try {
      for (const col of [13, 17, 18, 22]) {
        await click(col);
        expect(store.store.getState().transcriptViewMode).toBe('model');
      }
      await click(21);
      expect(store.store.getState().transcriptViewMode).toBe('all');

      for (const col of [1, 3, 4, 10]) {
        await click(col);
        expect(store.store.getState().transcriptViewMode).toBe('all');
      }
      await click(5);
      expect(store.store.getState().transcriptViewMode).toBe('model');
    } finally {
      unmount();
    }
  });

  it('ignores clicks outside the tab labels', async () => {
    const { store, unmount, stdin } = renderTranscriptTabs('model');

    // Click in the gap between the leading pad and the Model label
    // (relative col 2, terminal col 3). No tab should switch.
    await act(async () => {
      stdin.write('\x1b[<0;3;1M');
    });

    // The mode is unchanged.
    expect(store.store.getState().transcriptViewMode).toBe('model');

    unmount();
  });
});
