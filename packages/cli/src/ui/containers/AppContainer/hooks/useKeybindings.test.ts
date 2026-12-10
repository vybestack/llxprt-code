/**
 * @license
 * Copyright 2025 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { describe, it, expect, vi, beforeEach } from 'bun:test';
import { renderHook } from '../../../../__tests__/render.js';
import type { Key } from '../../../hooks/useKeypress.js';
import { useKeybindings } from './useKeybindings.js';

const realUseKeypressModule = {
  ...(await import('../../../hooks/useKeypress.js')),
};
const realLlxprtCodeCoreModule = {
  ...(await import('@vybestack/llxprt-code-core')),
};

const useKeypressMock = vi.fn();
const isMouseEventsActiveMock = vi.fn();
const setMouseEventsActiveMock = vi.fn();
const disableMouseEventsMock = vi.fn();
const enableMouseEventsMock = vi.fn();
const getLastActivePtyIdMock = vi.fn();
const isActivePtyMock = vi.fn();

void vi.mock('../../../hooks/useKeypress.js', () => {
  const actual = realUseKeypressModule;

  return {
    ...actual,
    useKeypress: useKeypressMock,
  };
});

void vi.mock('../../../utils/mouse.js', () => ({
  isMouseEventsActive: isMouseEventsActiveMock,
  setMouseEventsActive: setMouseEventsActiveMock,
  disableMouseEvents: disableMouseEventsMock,
  enableMouseEvents: enableMouseEventsMock,
}));

void vi.mock('@vybestack/llxprt-code-core', () => {
  const actual = realLlxprtCodeCoreModule;

  return {
    ...actual,
    ShellExecutionService: {
      getLastActivePtyId: getLastActivePtyIdMock,
      isActivePty: isActivePtyMock,
    },
    DebugLogger: class {
      log(): void {
        // noop for tests
      }
    },
  };
});

interface HookHarness {
  requestCtrlCExit: ReturnType<typeof vi.fn>;
  requestCtrlDExit: ReturnType<typeof vi.fn>;
  cancelOngoingRequest: ReturnType<typeof vi.fn>;
  setShowErrorDetails: ReturnType<typeof vi.fn>;
  setShowToolDescriptions: ReturnType<typeof vi.fn>;
  setRenderMarkdown: ReturnType<typeof vi.fn>;
  setIsTodoPanelCollapsed: ReturnType<typeof vi.fn>;
  setIsQueuedMessagesPanelCollapsed: ReturnType<typeof vi.fn>;
  setConstrainHeight: ReturnType<typeof vi.fn>;
  toggleTranscriptViewMode: ReturnType<typeof vi.fn>;
  refreshStatic: ReturnType<typeof vi.fn>;
  addItem: ReturnType<typeof vi.fn>;
  handleSlashCommand: ReturnType<typeof vi.fn>;
  setEmbeddedShellFocused: ReturnType<typeof vi.fn>;
  setCopyModeEnabled: ReturnType<typeof vi.fn>;
}

const CTRL_BRACKET_KEY: Key = {
  ctrl: true,
  meta: false,
  shift: false,
  name: ']',
  sequence: ']',
};

const F10_KEY: Key = {
  ctrl: false,
  meta: false,
  shift: false,
  name: 'f10',
  sequence: '\u001b[21~',
};

const F12_KEY: Key = {
  ctrl: false,
  meta: false,
  shift: false,
  name: 'f12',
  sequence: '\u001b[24~',
};

const ctrlKey = (name: string, sequence = name): Key => ({
  ctrl: true,
  meta: false,
  shift: false,
  name,
  sequence,
});

const createHarness = (): HookHarness => ({
  requestCtrlCExit: vi.fn(),
  requestCtrlDExit: vi.fn(),
  cancelOngoingRequest: vi.fn(),
  setShowErrorDetails: vi.fn(),
  setShowToolDescriptions: vi.fn(),
  setRenderMarkdown: vi.fn(),
  setIsTodoPanelCollapsed: vi.fn(),
  setIsQueuedMessagesPanelCollapsed: vi.fn(),
  setConstrainHeight: vi.fn(),
  toggleTranscriptViewMode: vi.fn(),
  refreshStatic: vi.fn(),
  addItem: vi.fn().mockReturnValue(1),
  handleSlashCommand: vi.fn().mockResolvedValue({ type: 'handled' }),
  setEmbeddedShellFocused: vi.fn(),
  setCopyModeEnabled: vi.fn(),
});

type UseKeybindingsParams = Parameters<typeof useKeybindings>[0];
type DisplayParams = UseKeybindingsParams['display'];

const buildDisplay = (
  harness: HookHarness,
  overrides: Partial<DisplayParams> = {},
): DisplayParams => ({
  showErrorDetails: false,
  setShowErrorDetails: harness.setShowErrorDetails,
  showToolDescriptions: false,
  setShowToolDescriptions: harness.setShowToolDescriptions,
  renderMarkdown: true,
  setRenderMarkdown: harness.setRenderMarkdown,
  isTodoPanelCollapsed: false,
  setIsTodoPanelCollapsed: harness.setIsTodoPanelCollapsed,
  isQueuedMessagesPanelCollapsed: false,
  setIsQueuedMessagesPanelCollapsed: harness.setIsQueuedMessagesPanelCollapsed,
  constrainHeight: true,
  setConstrainHeight: harness.setConstrainHeight,
  transcriptViewMode: 'model',
  toggleTranscriptViewMode: harness.toggleTranscriptViewMode,
  refreshStatic: harness.refreshStatic,
  addItem: harness.addItem,
  handleSlashCommand: harness.handleSlashCommand,
  ...overrides,
});

const renderUseKeybindings = (
  harness: HookHarness,
  overrides: Partial<UseKeybindingsParams> = {},
) =>
  renderHook(() =>
    useKeybindings({
      exit: {
        requestCtrlCExit: harness.requestCtrlCExit,
        requestCtrlDExit: harness.requestCtrlDExit,
        ctrlCPressedOnce: false,
        cancelOngoingRequest: harness.cancelOngoingRequest,
        bufferTextLength: 0,
      },
      display: buildDisplay(harness),
      shell: {
        activeShellPtyId: null,
        setEmbeddedShellFocused: harness.setEmbeddedShellFocused,
        getEnableInteractiveShell: () => false,
      },
      copyMode: {
        copyModeEnabled: false,
        setCopyModeEnabled: harness.setCopyModeEnabled,
        useAlternateBuffer: false,
      },
      ideContext: {
        getIdeMode: () => false,
        ideContextState: undefined,
      },
      mcp: {
        getMcpServers: () => undefined,
      },
      ...overrides,
    }),
  );

const getRegisteredHandler = (): ((key: Key) => void) => {
  const handler = useKeypressMock.mock.calls.at(-1)?.[0] as
    | ((key: Key) => void)
    | undefined;
  expect(handler).toBeTypeOf('function');
  return handler as (key: Key) => void;
};

describe('useKeybindings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isMouseEventsActiveMock.mockReturnValue(false);
    getLastActivePtyIdMock.mockReturnValue(null);
    isActivePtyMock.mockReturnValue(false);
  });

  it('keeps the registered keypress callback stable across rerenders', () => {
    const harness = createHarness();
    const rendered = renderUseKeybindings(harness);
    const firstHandler = getRegisteredHandler();

    rendered.rerender();

    expect(getRegisteredHandler()).toBe(firstHandler);
  });

  it('copy mode consumes keypress before exit handling', () => {
    const harness = createHarness();

    renderUseKeybindings(harness, {
      copyMode: {
        copyModeEnabled: true,
        setCopyModeEnabled: harness.setCopyModeEnabled,
        useAlternateBuffer: true,
      },
    });

    const handler = getRegisteredHandler();

    act(() => {
      handler(ctrlKey('c'));
    });

    expect(harness.setCopyModeEnabled).toHaveBeenCalledWith(false);
    expect(enableMouseEventsMock).toHaveBeenCalledTimes(1);
    expect(harness.requestCtrlCExit).not.toHaveBeenCalled();
    expect(harness.cancelOngoingRequest).not.toHaveBeenCalled();
  });

  it('Ctrl+C triggers cancel and exit flow on first press', () => {
    const harness = createHarness();

    renderUseKeybindings(harness);

    const handler = getRegisteredHandler();

    act(() => {
      handler(ctrlKey('c'));
    });

    expect(harness.cancelOngoingRequest).toHaveBeenCalledTimes(1);
    expect(harness.requestCtrlCExit).toHaveBeenCalledTimes(1);
  });

  it('Ctrl+D is ignored for exit when buffer has text', () => {
    const harness = createHarness();

    renderUseKeybindings(harness, {
      exit: {
        requestCtrlCExit: harness.requestCtrlCExit,
        requestCtrlDExit: harness.requestCtrlDExit,
        ctrlCPressedOnce: false,
        cancelOngoingRequest: harness.cancelOngoingRequest,
        bufferTextLength: 10,
      },
    });

    const handler = getRegisteredHandler();

    act(() => {
      handler(ctrlKey('d'));
    });

    expect(harness.requestCtrlDExit).not.toHaveBeenCalled();
  });

  it('toggle mouse events flips mouse state and adds status message', () => {
    const harness = createHarness();
    isMouseEventsActiveMock.mockReturnValue(false);

    renderUseKeybindings(harness);

    const handler = getRegisteredHandler();

    act(() => {
      handler({
        ctrl: true,
        meta: false,
        shift: false,
        paste: false,
        name: '\\',
        sequence: '\x1c',
      } as Key);
    });

    expect(setMouseEventsActiveMock).toHaveBeenCalledWith(true);
    expect(harness.addItem).toHaveBeenCalledWith(
      {
        type: 'info',
        text: 'Mouse events enabled (wheel scrolling + in-app selection/copy on).',
      },
      expect.any(Number),
    );
  });

  it('toggle tool descriptions dispatches slash command when MCP servers are configured', () => {
    const harness = createHarness();

    renderUseKeybindings(harness, {
      mcp: {
        getMcpServers: () => ({ serverA: {} }),
      },
    });

    const handler = getRegisteredHandler();

    act(() => {
      handler(ctrlKey('t'));
    });

    expect(harness.setShowToolDescriptions).toHaveBeenCalledWith(true);
    expect(harness.handleSlashCommand).toHaveBeenCalledWith('/mcp desc');
  });

  it('toggles markdown and refreshes static content', () => {
    const harness = createHarness();

    renderUseKeybindings(harness);

    const handler = getRegisteredHandler();

    act(() => {
      handler({
        ctrl: false,
        meta: true,
        shift: false,
        paste: false,
        name: 'm',
        sequence: 'm',
      } as Key);
    });

    expect(harness.setRenderMarkdown).toHaveBeenCalledWith(false);
    expect(harness.refreshStatic).toHaveBeenCalledTimes(1);
  });

  it('enters constrained mode before processing display command when unconstrained', () => {
    const harness = createHarness();

    renderUseKeybindings(harness, {
      display: buildDisplay(harness, { constrainHeight: false }),
    });

    const handler = getRegisteredHandler();

    act(() => {
      handler({
        ctrl: false,
        meta: true,
        shift: false,
        paste: false,
        name: 'm',
        sequence: 'm',
      } as Key);
    });

    expect(harness.setConstrainHeight).toHaveBeenCalledWith(true);
    expect(harness.setRenderMarkdown).toHaveBeenCalledWith(false);
  });

  it('toggles embedded shell focus when interactive shell is enabled and a pty exists', () => {
    const harness = createHarness();
    isActivePtyMock.mockReturnValue(true);

    renderUseKeybindings(harness, {
      shell: {
        activeShellPtyId: 42,
        setEmbeddedShellFocused: harness.setEmbeddedShellFocused,
        getEnableInteractiveShell: () => true,
      },
    });

    const handler = getRegisteredHandler();

    act(() => {
      handler(ctrlKey('f'));
    });

    expect(harness.setEmbeddedShellFocused).toHaveBeenCalledWith(
      expect.any(Function),
    );
  });

  it('does not toggle shell focus when activeShellPtyId is nonzero but isActivePty returns false (stale PTY)', () => {
    const harness = createHarness();
    // activeShellPtyId is a nonzero id that is no longer alive
    isActivePtyMock.mockReturnValue(false);

    renderUseKeybindings(harness, {
      shell: {
        activeShellPtyId: 42,
        setEmbeddedShellFocused: harness.setEmbeddedShellFocused,
        getEnableInteractiveShell: () => true,
      },
    });

    const handler = getRegisteredHandler();

    act(() => {
      handler(ctrlKey('f'));
    });

    expect(harness.setEmbeddedShellFocused).not.toHaveBeenCalled();
  });

  it('toggles embedded shell focus when activeShellPtyId is null but lastActivePtyId is alive', () => {
    const harness = createHarness();
    getLastActivePtyIdMock.mockReturnValue(99);
    isActivePtyMock.mockReturnValue(true);

    renderUseKeybindings(harness, {
      shell: {
        activeShellPtyId: null,
        setEmbeddedShellFocused: harness.setEmbeddedShellFocused,
        getEnableInteractiveShell: () => true,
      },
    });

    const handler = getRegisteredHandler();

    act(() => {
      handler(ctrlKey('f'));
    });

    expect(harness.setEmbeddedShellFocused).toHaveBeenCalledWith(
      expect.any(Function),
    );
  });

  it('does not toggle shell focus when lastActivePtyId points to a dead PTY', () => {
    const harness = createHarness();
    getLastActivePtyIdMock.mockReturnValue(99);
    isActivePtyMock.mockReturnValue(false);

    renderUseKeybindings(harness, {
      shell: {
        activeShellPtyId: null,
        setEmbeddedShellFocused: harness.setEmbeddedShellFocused,
        getEnableInteractiveShell: () => true,
      },
    });

    const handler = getRegisteredHandler();

    act(() => {
      handler(ctrlKey('f'));
    });

    expect(harness.setEmbeddedShellFocused).not.toHaveBeenCalled();
  });

  it('runs /ide status command only when IDE mode and context are both present', () => {
    const harness = createHarness();

    renderUseKeybindings(harness, {
      ideContext: {
        getIdeMode: () => true,
        ideContextState: { workspaceState: { isTrusted: true } },
      },
    });

    const handler = getRegisteredHandler();

    act(() => {
      handler({
        ctrl: true,
        meta: false,
        shift: false,
        paste: false,
        name: 'g',
        sequence: 'g',
      } as Key);
    });

    expect(harness.handleSlashCommand).toHaveBeenCalledWith('/ide status');
  });

  it('does not run /ide status command when IDE context is absent', () => {
    const harness = createHarness();

    renderUseKeybindings(harness, {
      ideContext: {
        getIdeMode: () => true,
        ideContextState: undefined,
      },
    });

    const handler = getRegisteredHandler();

    act(() => {
      handler({
        ctrl: true,
        meta: false,
        shift: false,
        paste: false,
        name: 'g',
        sequence: 'g',
      } as Key);
    });

    expect(harness.handleSlashCommand).not.toHaveBeenCalledWith('/ide status');
  });

  describe('toggle keybindings regression', () => {
    it('Ctrl+] collapses queued messages panel when currently expanded (collapsed=false)', () => {
      const harness = createHarness();

      renderUseKeybindings(harness, {
        display: buildDisplay(harness, {
          isQueuedMessagesPanelCollapsed: false,
        }),
      });

      const handler = getRegisteredHandler();

      act(() => {
        handler(CTRL_BRACKET_KEY);
      });

      // false → !false = true: collapse the panel
      expect(harness.setIsQueuedMessagesPanelCollapsed).toHaveBeenCalledWith(
        true,
      );
      expect(harness.setIsTodoPanelCollapsed).not.toHaveBeenCalled();
    });

    it('Ctrl+] expands queued messages panel when currently collapsed (collapsed=true)', () => {
      const harness = createHarness();

      renderUseKeybindings(harness, {
        display: buildDisplay(harness, {
          isQueuedMessagesPanelCollapsed: true,
        }),
      });

      const handler = getRegisteredHandler();

      act(() => {
        handler(CTRL_BRACKET_KEY);
      });

      // true → !true = false: expand the panel
      expect(harness.setIsQueuedMessagesPanelCollapsed).toHaveBeenCalledWith(
        false,
      );
      expect(harness.setIsTodoPanelCollapsed).not.toHaveBeenCalled();
    });

    it('F10 toggles todo panel', () => {
      const harness = createHarness();

      renderUseKeybindings(harness);

      const handler = getRegisteredHandler();

      act(() => {
        handler(F10_KEY);
      });

      expect(harness.setIsTodoPanelCollapsed).toHaveBeenCalledWith(true);
      expect(harness.setIsQueuedMessagesPanelCollapsed).not.toHaveBeenCalled();
    });

    it('F12 toggles transcript view mode in the alternate buffer', () => {
      const harness = createHarness();

      renderUseKeybindings(harness, {
        copyMode: {
          copyModeEnabled: false,
          setCopyModeEnabled: harness.setCopyModeEnabled,
          useAlternateBuffer: true,
        },
      });

      const handler = getRegisteredHandler();

      act(() => {
        handler(F12_KEY);
      });

      expect(harness.toggleTranscriptViewMode).toHaveBeenCalledTimes(1);
      expect(harness.setIsTodoPanelCollapsed).not.toHaveBeenCalled();
      expect(harness.setIsQueuedMessagesPanelCollapsed).not.toHaveBeenCalled();
    });

    it('leaves the transcript unchanged on F12 in the standard buffer', () => {
      const harness = createHarness();
      renderUseKeybindings(harness);

      act(() => getRegisteredHandler()(F12_KEY));

      expect(harness.toggleTranscriptViewMode).not.toHaveBeenCalled();
    });
  });
});
