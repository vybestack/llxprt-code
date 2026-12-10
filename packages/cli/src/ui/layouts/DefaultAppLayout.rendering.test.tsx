/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { createUiSessionOwner } from '../../__tests__/uiSessionOwner.js';

/**
 * Rendering regression coverage for DefaultAppLayout (issue #2025).
 *
 * These tests render through REAL Ink (the package test setup otherwise
 * redirects `ink` to a stub) so the assertions are made against actual frame
 * output and real Ink refs rather than render spies.
 *
 * The alternate-buffer branch mounts a fixed-height viewport
 * (`height={terminalHeight}`, `overflow="hidden"`), so its frame is padded to
 * exactly `terminalHeight` lines. The standard-buffer branch mounts a
 * content-height root (`width="90%"`, no height), so its frame is shorter.
 * Frame line count is therefore a mock-free discriminator between the two
 * branches.
 *
 * Note: an empty `<Static>` renders byte-identically to `null` under Ink, so
 * the absence of the static region cannot be observed from frame output. What
 * is observable — and what is asserted here — is that static content reaches
 * the frame exactly when there is static content to show.
 */

import { ToolConfirmationOutcome } from '@vybestack/llxprt-code-tools';
import { restoreEnv, setEnv } from '@vybestack/llxprt-code-test-utils';
import { afterEach, describe, expect, it, vi } from 'bun:test';
import { render } from 'ink-testing-library';
import type { DOMElement } from 'ink';
import { act } from 'react';

const realInkModule = {
  ...(await import('../../../test-utils/real-ink.js')),
};

void vi.mock('ink', () => realInkModule);

// Closed dialog-store stubs and omitted child components isolate layout geometry
// and history rendering. The Bun runner gives each test file its own process.
void vi.mock('../stores/dialog/DialogContext.js', () => ({
  useDialogStore: () => createDialogStore(),
  DialogProvider: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));
void vi.mock('../stores/dialog/dialogStore.js', () => ({
  createDialogStore: () => ({
    store: {
      getState: () => ({
        requests: [],
        confirmationRequest: null,
        confirmUpdateLlxprtExtensionRequests: [],
      }),
      subscribe: () => () => {},
      getInitialState: () => undefined,
    },
    commands: {
      openDialog: () => {},
      closeDialog: () => {},
      updateDialogPayload: () => {},
      setConfirmationRequest: () => {},
      addConfirmUpdateExtensionRequest: () => {},
      resolveConfirmUpdateExtensionRequest: () => {},
    },
  }),
}));
void vi.mock('../components/DialogManager.js', () => ({
  DialogManager: () => null,
}));
void vi.mock('../components/Composer.js', () => ({ Composer: () => null }));
void vi.mock('../components/AppHeader.js', () => ({ AppHeader: () => null }));
void vi.mock('../components/ShowMoreLines.js', () => ({
  ShowMoreLines: () => null,
}));
void vi.mock('../components/Notifications.js', () => ({
  Notifications: () => null,
}));
void vi.mock('../components/TodoPanel.js', () => ({ TodoPanel: () => null }));
void vi.mock('../components/Footer.js', () => ({ Footer: () => null }));
void vi.mock('../components/BucketAuthConfirmation.js', () => ({
  BucketAuthConfirmation: () => null,
}));
void vi.mock('../components/LoadingIndicator.js', () => ({
  LoadingIndicator: () => null,
}));
void vi.mock('../components/AutoAcceptIndicator.js', () => ({
  AutoAcceptIndicator: () => null,
}));
void vi.mock('../components/ShellModeIndicator.js', () => ({
  ShellModeIndicator: () => null,
}));
void vi.mock('../components/ContextSummaryDisplay.js', () => ({
  ContextSummaryDisplay: () => null,
}));
void vi.mock('../components/DetailedMessagesDisplay.js', () => ({
  DetailedMessagesDisplay: () => null,
}));
const { DefaultAppLayout } = await import('./DefaultAppLayout.js');
import { createDialogStore } from '../stores/dialog/dialogStore.js';
import { TerminalProvider } from '../stores/terminal/TerminalContext.js';
import { createTerminalStore } from '../stores/terminal/terminalStore.js';
import { TurnProvider } from '../stores/turn/TurnContext.js';
import { createTurnStore } from '../stores/turn/turnStore.js';
import { MouseProvider } from '../contexts/MouseContext.js';
import {
  GetEphemeralSettingProvider,
  GetWorkspaceDirectoriesProvider,
} from '../contexts/RuntimeContext.js';
import { SettingsContext } from '../contexts/SettingsContext.js';
import {
  ToolCallStatus,
  type HistoryItem,
  type HistoryItemWithoutId,
  type IndividualToolCallDisplay,
} from '../types.js';
import { ShellCommandDisplayProvider } from '../contexts/ShellCommandDisplayContext.js';
import { KeypressProvider } from '../contexts/KeypressContext.js';
import { ScrollProvider } from '../contexts/ScrollProvider.js';
import { SettingsProfileProvider } from '../stores/settings/SettingsContext.js';
import { createSettingsProfileStore } from '../stores/settings/settingsStore.js';
import { VimModeProvider } from '../contexts/VimModeContext.js';
const { buildUiRuntimeFromSource } = await import(
  '../../__tests__/ui-runtime-composition-fixture.js'
);
const { buildLayoutRuntimeForTest } = await import(
  '../../__tests__/slash-command-runtime-fixture.js'
);

const TERMINAL_HEIGHT = 24;

/** Sentinel supplied as history-item input; never produced by a stub. */
const HISTORY_SENTINEL = 'static-history-sentinel-2026';

/** A tool call whose rendered result display carries a sentinel for assertions. */
const TOOL_SENTINEL = 'tool-result-sentinel-2026';

function createToolCall(
  overrides: Partial<IndividualToolCallDisplay> = {},
): IndividualToolCallDisplay {
  return {
    callId: 'tool-123',
    name: 'test-tool',
    description: 'A tool for testing',
    resultDisplay: TOOL_SENTINEL,
    status: ToolCallStatus.Success,
    confirmationDetails: undefined,
    renderOutputAsMarkdown: false,
    ...overrides,
  };
}

/** Inputs that select the layout branch under test. */
interface RenderOptions {
  useAlternateBuffer: boolean;
  screenReader?: boolean;
  historyText?: string;
  history?: HistoryItem[];
  pendingHistoryItems?: HistoryItemWithoutId[];
  /** Transcript view mode under test; defaults to the store's 'model'. */
  transcriptViewMode?: 'model' | 'all';
  viewport?: { width: number; height: number; availableHeight: number };
}

/** What a render exposes to assertions: frame text, geometry, and real Ink refs. */
interface RenderedLayout {
  frame: string;
  ink: ReturnType<typeof render>;
  toggleTranscriptViewMode: () => void;
  lineCount: number;
  mainControlsRef: { current: DOMElement | null };
  rootUiRef: { current: DOMElement | null };
}

/**
 * Minimal runtime source. Only `getScreenReader` varies, because it is the
 * gate `useLayoutSettings` applies on top of `ui.useAlternateBuffer`.
 */
function createConfigSource(screenReader: boolean) {
  return {
    getScreenReader: () => screenReader,
    getAccessibility: () => ({ disableLoadingPhrases: false }),
    getMcpServers: () => [],
    getBlockedMcpServers: () => [],
    getTargetDir: () => '/tmp',
    getProjectTempDir: () => '/tmp',
    getDebugMode: () => false,
    getEphemeralSetting: () => undefined,
    isTrustedFolder: () => true,
    // Shell runtime surface ToolGroupMessage reads via its `config` prop
    // (ToolGroupRuntime extends ShellSessionRuntime). ToolMessage invokes
    // getEnableInteractiveShell unconditionally, so the fixture must supply it.
    getShouldUseNodePtyShell: () => false,
    getEnableInteractiveShell: () => false,
    getPtyTerminalWidth: () => 80,
    getPtyTerminalHeight: () => 24,
    setPtyTerminalSize: () => {},
    getTerminalBackground: () => undefined,
    getShellReplacement: () => undefined,
    getShellExecutionConfig: () => undefined,
  };
}

/** Settings carrying the buffer choice the layout branches on. */
function createSettings(useAlternateBuffer: boolean) {
  return {
    merged: {
      ui: {
        showTodoPanel: false,
        hideFooter: false,
        hideContextSummary: false,
        useAlternateBuffer,
      },
      security: { enablePermanentToolApproval: false },
      hideCWD: false,
      hideSandboxStatus: false,
      hideModelInfo: false,
    },
  };
}

/** Renders DefaultAppLayout through real Ink and returns what tests assert on. */
async function renderLayout({
  useAlternateBuffer,
  screenReader = false,
  historyText,
  history = historyText === undefined
    ? []
    : [{ id: 1, type: 'user', text: historyText }],
  pendingHistoryItems = [],
  transcriptViewMode,
  viewport = {
    width: 80,
    height: TERMINAL_HEIGHT,
    availableHeight: TERMINAL_HEIGHT,
  },
}: RenderOptions): Promise<RenderedLayout> {
  const mainControlsRef: { current: DOMElement | null } = { current: null };
  const rootUiRef: { current: DOMElement | null } = { current: null };
  const pendingHistoryItemRef: { current: DOMElement | null } = {
    current: null,
  };
  const configSource = createConfigSource(screenReader);
  const settings = createSettings(useAlternateBuffer) as never;

  const turnStore = createTurnStore({ history, pendingHistoryItems });
  const terminalStore = createTerminalStore({
    terminalWidth: viewport.width,
    terminalHeight: viewport.height,
    mainAreaWidth: viewport.width,
    inputWidth: viewport.width,
    suggestionsWidth: 60,
    isNarrow: false,
    constrainHeight: false,
    availableTerminalHeight: viewport.availableHeight,
    isInputActive: true,
    transcriptViewMode,
  });

  const uiRuntime = buildUiRuntimeFromSource(
    configSource as never,
    await createUiSessionOwner(),
  );
  const rendered = render(
    <SettingsContext.Provider value={settings}>
      <SettingsProfileProvider store={createSettingsProfileStore()}>
        <VimModeProvider settings={settings}>
          <TerminalProvider store={terminalStore}>
            <MouseProvider mouseEventsEnabled={false}>
              <KeypressProvider>
                <ScrollProvider>
                  <GetEphemeralSettingProvider value={() => undefined}>
                    <GetWorkspaceDirectoriesProvider value={() => []}>
                      <ShellCommandDisplayProvider
                        alwaysDisplayFullShellCommand={false}
                      >
                        <TurnProvider store={turnStore}>
                          <DefaultAppLayout
                            readIdeMode={() => false}
                            readIdeDiffingEnabled={() => false}
                            subscribeIdeDiffing={() => () => {}}
                            resolveIdeDiff={async () => {}}
                            readIdeWorkspaceTrust={() => undefined}
                            subscribeIdeWorkspaceTrust={() => () => {}}
                            screenReaderEnabled={uiRuntime.app.getScreenReader()}
                            disableLoadingPhrases={
                              uiRuntime.app.getAccessibility()
                                .disableLoadingPhrases === true
                            }
                            debugMode={uiRuntime.app.getDebugMode()}
                            layoutRuntime={buildLayoutRuntimeForTest(
                              configSource as never,
                              await createUiSessionOwner(),
                            )}
                            settings={settings}
                            startupWarnings={[]}
                            version={'0.0.0-test'}
                            nightly={false}
                            mainControlsRef={mainControlsRef}
                            rootUiRef={rootUiRef}
                            pendingHistoryItemRef={pendingHistoryItemRef}
                            contextFileNames={[]}
                            updateInfo={null}
                          />
                        </TurnProvider>
                      </ShellCommandDisplayProvider>
                    </GetWorkspaceDirectoriesProvider>
                  </GetEphemeralSettingProvider>
                </ScrollProvider>
              </KeypressProvider>
            </MouseProvider>
          </TerminalProvider>
        </VimModeProvider>
      </SettingsProfileProvider>
    </SettingsContext.Provider>,
  );

  const frame = rendered.lastFrame() ?? '';

  return {
    frame,
    ink: rendered,
    toggleTranscriptViewMode: terminalStore.commands.toggleTranscriptViewMode,
    lineCount: frame.split('\n').length,
    mainControlsRef,
    rootUiRef,
  };
}

describe('DefaultAppLayout rendering', () => {
  afterEach(() => {
    restoreEnv();
  });

  describe('standard buffer with the static header suppressed', () => {
    it('mounts the live controls and the root when there are no static items', async () => {
      setEnv('LLXPRT_CODE_SUPPRESS_STATIC_HEADER', 'true');

      const { mainControlsRef, rootUiRef } = await renderLayout({
        useAlternateBuffer: false,
      });

      expect(rootUiRef.current).not.toBeNull();
      expect(mainControlsRef.current).not.toBeNull();
    });

    it('renders committed history content into the frame', async () => {
      setEnv('LLXPRT_CODE_SUPPRESS_STATIC_HEADER', 'true');

      const { frame } = await renderLayout({
        useAlternateBuffer: false,
        historyText: HISTORY_SENTINEL,
      });

      expect(frame).toContain(HISTORY_SENTINEL);
      expect(frame).not.toContain('◉ Model');
    });

    it('renders no history content when history is empty', async () => {
      setEnv('LLXPRT_CODE_SUPPRESS_STATIC_HEADER', 'true');

      const { frame, mainControlsRef } = await renderLayout({
        useAlternateBuffer: false,
      });

      expect(mainControlsRef.current).not.toBeNull();
      expect(frame).not.toContain(HISTORY_SENTINEL);
    });
  });

  describe('buffer selection', () => {
    it('renders a fixed-height viewport when the alternate buffer is enabled', async () => {
      const { lineCount, mainControlsRef } = await renderLayout({
        useAlternateBuffer: true,
      });

      expect(lineCount).toBe(TERMINAL_HEIGHT);
      expect(mainControlsRef.current).not.toBeNull();
    });

    it('renders a content-height root when the alternate buffer is disabled', async () => {
      setEnv('LLXPRT_CODE_SUPPRESS_STATIC_HEADER', 'true');

      const { frame, lineCount, mainControlsRef } = await renderLayout({
        useAlternateBuffer: false,
        historyText: HISTORY_SENTINEL,
        // Default view mode is 'model', which filters user items out; opt into
        // 'all' so this pre-existing geometry assertion still sees real content.
        transcriptViewMode: 'all',
      });

      // The sentinel guards against a degenerate render passing the
      // upper-bound line count: the frame has to carry real content.
      expect(frame).toContain(HISTORY_SENTINEL);
      expect(lineCount).toBeLessThan(TERMINAL_HEIGHT);
      expect(mainControlsRef.current).not.toBeNull();
    });

    it('falls back to the standard buffer when the screen reader is enabled', async () => {
      const { lineCount, mainControlsRef } = await renderLayout({
        useAlternateBuffer: true,
        screenReader: true,
      });

      expect(mainControlsRef.current).not.toBeNull();
      expect(lineCount).toBeLessThan(TERMINAL_HEIGHT);
    });
  });

  describe('transcript tabs', () => {
    const history: HistoryItem[] = [
      { id: 1, type: 'gemini', text: 'GEMINI_SENTINEL' },
      { id: 2, type: 'tool_group', tools: [createToolCall()] },
    ];

    it('shows model output and hides tool results in Model', async () => {
      const { frame } = await renderLayout({
        useAlternateBuffer: true,
        transcriptViewMode: 'model',
        history,
      });
      expect(frame).toContain('◉ Model');
      expect(frame).toContain('GEMINI_SENTINEL');
      expect(frame).not.toContain(TOOL_SENTINEL);
    });

    it('shows the same model output and the tool result in All', async () => {
      const { frame } = await renderLayout({
        useAlternateBuffer: true,
        transcriptViewMode: 'all',
        history,
      });
      expect(frame).toContain('◉ All');
      expect(frame).toContain('GEMINI_SENTINEL');
      expect(frame).toContain(TOOL_SENTINEL);
    });

    it('keeps a pending approval visible without showing the tool result in Model', async () => {
      const { frame } = await renderLayout({
        useAlternateBuffer: true,
        transcriptViewMode: 'model',
        pendingHistoryItems: [
          {
            type: 'tool_group',
            tools: [
              createToolCall({
                status: ToolCallStatus.Confirming,
                confirmationDetails: {
                  type: 'info',
                  title: 'Activate approval fixture',
                  prompt: 'Allow this fixture operation?',
                  onConfirm: async () => {},
                },
              }),
            ],
          },
        ],
      });
      expect(frame).toContain('Allow this fixture operation?');
      expect(frame).toContain('Allow once');
      expect(frame).not.toContain(TOOL_SENTINEL);
    });

    it('keeps one set of choices visible for a long exec approval across tabs', async () => {
      const outcomes: ToolConfirmationOutcome[] = [];
      const expectOneSetOfChoices = (frame: string) => {
        for (const choice of [
          'Allow once',
          'Allow for this session',
          'No, suggest changes (esc)',
        ]) {
          expect(frame.split(choice)).toHaveLength(2);
        }
      };
      const command = [
        `echo exec-start-${'x'.repeat(140)}-wrapped-tail`,
        ...Array.from({ length: 24 }, (_, index) => `echo detail-${index}`),
        'echo exec-end',
      ].join('\n');
      const { frame, ink, toggleTranscriptViewMode } = await renderLayout({
        useAlternateBuffer: true,
        transcriptViewMode: 'model',
        viewport: { width: 60, height: 18, availableHeight: 13 },
        pendingHistoryItems: [
          {
            type: 'tool_group',
            tools: [
              createToolCall({
                status: ToolCallStatus.Confirming,
                confirmationDetails: {
                  type: 'exec',
                  title: 'Run command',
                  command,
                  rootCommand: 'echo',
                  rootCommands: ['echo'],
                  onConfirm: async (outcome) => {
                    outcomes.push(outcome);
                  },
                },
              }),
            ],
          },
        ],
      });
      try {
        expect(frame).toContain('◉ Model');
        expectOneSetOfChoices(frame);
        expect(frame).not.toContain('test-tool');
        expect(frame).toContain('exec-start');
        expect(frame).toContain('[ / ]');
        expect(frame).not.toContain('exec-end');

        const inspected = [frame];
        for (let page = 0; page < 30; page++) {
          await act(async () => ink.stdin.write(']'));
          const nextFrame = ink.lastFrame() ?? '';
          expectOneSetOfChoices(nextFrame);
          inspected.push(nextFrame);
          if (nextFrame.includes('exec-end')) break;
        }
        const viewedCommand = inspected.join('\n');
        expect(viewedCommand).toContain('wrapped-tail');
        const viewedDetails = new Set(
          viewedCommand.match(/^echo detail-\d+\b/gm),
        );
        for (let index = 0; index < 24; index++) {
          expect(viewedDetails).toContain(`echo detail-${index}`);
        }
        expect(inspected.at(-1)).toContain('exec-end');

        act(toggleTranscriptViewMode);
        const allFrame = ink.lastFrame() ?? '';
        expect(allFrame).toContain('◉ All');
        expectOneSetOfChoices(allFrame);
        expect(allFrame).toContain('exec-end');
        expect(allFrame).toContain('[ / ]');
        expect(allFrame).toContain('test-tool');

        await act(async () => ink.stdin.write('['));
        expect(ink.lastFrame()).not.toContain('exec-end');
        await act(async () => ink.stdin.write('\r'));
        expect(outcomes).toStrictEqual([ToolConfirmationOutcome.ProceedOnce]);
      } finally {
        act(() => ink.unmount());
      }
    });
  });
});
