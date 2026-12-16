/**
 * @license
 * Copyright 2025 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import type {
  AgentAuthControl,
  AgentHookControl,
} from '@vybestack/llxprt-code-agents';
import { Box, type DOMElement, Static, Text } from 'ink';
import type { LoadedSettings } from '../../config/settings.js';
import type { UpdateObject } from '../utils/updateCheck.js';
import { useTerminalStore } from '../stores/terminal/TerminalContext.js';
import { useTurnStore } from '../stores/turn/TurnContext.js';
import { useSettingsProfileStore } from '../stores/settings/SettingsContext.js';
import { useStoreSelector } from '../stores/useStoreSelector.js';
import { StreamingContext } from '../contexts/StreamingContext.js';
import { AppHeader } from '../components/AppHeader.js';
import { HistoryItemDisplay } from '../components/HistoryItemDisplay.js';
import { ToolConfirmationMessage } from '../components/messages/ToolConfirmationMessage.js';
import { InlineToolApprovalContext } from '../components/messages/ToolGroupMessage.js';
import { SemanticColors } from '../colors.js';
import { TranscriptScroll } from './TranscriptScroll.js';
import {
  findFocusedTranscriptShell,
  FocusedTranscriptShell,
  withoutFocusedPendingShell,
} from '../components/FocusedTranscriptShell.js';
import {
  useHasActiveDialog,
  useScrollableContent,
  usePendingElement,
  QuittingDisplay,
  type LayoutRuntime,
} from './DefaultAppLayoutHelpers.js';
import {
  ComposerRegion,
  FooterRegion,
  DialogRegion,
  PanelsRegion,
} from './DefaultAppLayoutRegions.js';
import {
  ToolCallStatus,
  type HistoryItem,
  type HistoryItemWithoutId,
} from '../types.js';
import { themeManager } from '../themes/theme-manager.js';
import { TranscriptTabs } from '../components/TranscriptTabs.js';
import {
  filterHistoryByViewMode,
  filterPendingByViewMode,
} from './transcriptFilter.js';

export interface DefaultAppLayoutProps {
  readIdeMode: () => boolean;
  readIdeDiffingEnabled: () => boolean | null;
  subscribeIdeDiffing: (listener: () => void) => () => void;
  resolveIdeDiff: (
    filePath: string,
    outcome: 'accepted' | 'rejected',
  ) => Promise<void>;
  readIdeWorkspaceTrust: () => boolean | undefined;
  subscribeIdeWorkspaceTrust: (
    listener: (trusted: boolean | undefined) => void,
  ) => () => void;

  subscribeBucketConsent?: AgentAuthControl['subscribeBucketConsent'];
  respondToBucketConsent?: AgentAuthControl['respondToBucketConsent'];
  subscribeHookPhase?: AgentHookControl['subscribeExecutionPhase'];
  screenReaderEnabled: boolean;
  disableLoadingPhrases: boolean;
  debugMode: boolean;
  layoutRuntime: LayoutRuntime;
  settings: LoadedSettings;
  startupWarnings: string[];
  version: string;
  nightly: boolean;
  mainControlsRef: React.RefObject<DOMElement | null>;
  rootUiRef: React.RefObject<DOMElement | null>;
  pendingHistoryItemRef: React.RefObject<DOMElement | null>;
  contextFileNames: string[];
  updateInfo: UpdateObject | null;
}

function usesAlternateBuffer(props: DefaultAppLayoutProps): boolean {
  return (
    props.settings.merged.ui.useAlternateBuffer === true &&
    !props.screenReaderEnabled
  );
}

function StreamingBoundary({ children }: React.PropsWithChildren) {
  const { store } = useTurnStore();
  const state = useStoreSelector(store, (s) => s.streamingState);
  return (
    <StreamingContext.Provider value={state}>
      {children}
    </StreamingContext.Provider>
  );
}

function QuittingBoundary({
  children,
  ...props
}: React.PropsWithChildren<DefaultAppLayoutProps>) {
  const { store } = useTurnStore();
  const quitting = useStoreSelector(store, (s) => s.quittingMessages !== null);
  return quitting ? <QuittingRegion {...props} /> : children;
}

function QuittingRegion(props: DefaultAppLayoutProps) {
  const turn = useTurnStore();
  const terminal = useTerminalStore();
  const settings = useSettingsProfileStore();
  const messages = useStoreSelector(turn.store, (s) => s.quittingMessages);
  const width = useStoreSelector(terminal.store, (s) => s.terminalWidth);
  const height = useStoreSelector(
    terminal.store,
    (s) => s.availableTerminalHeight,
  );
  const constrain = useStoreSelector(terminal.store, (s) => s.constrainHeight);
  const slashCommands = useStoreSelector(
    settings.store,
    (s) => s.slashCommands,
  );
  return (
    <QuittingDisplay
      quittingMessages={messages ?? []}
      terminalWidth={width}
      effectiveAvailableHeight={height}
      constrainHeight={constrain}
      config={props.layoutRuntime}
      readIdeMode={props.readIdeMode}
      readIdeDiffingEnabled={props.readIdeDiffingEnabled}
      subscribeIdeDiffing={props.subscribeIdeDiffing}
      resolveIdeDiff={props.resolveIdeDiff}
      slashCommands={slashCommands}
      showTodoPanelSetting={props.settings.merged.ui.showTodoPanel ?? true}
    />
  );
}

/** Geometry changes belong to the viewport, not its transcript owner. */
function LayoutFrame({
  children,
  ...props
}: React.PropsWithChildren<DefaultAppLayoutProps>) {
  const { store } = useTerminalStore();
  const alternate = usesAlternateBuffer(props);
  const width = useStoreSelector(store, (s) =>
    alternate ? s.terminalWidth : undefined,
  );
  const height = useStoreSelector(store, (s) =>
    alternate ? s.terminalHeight : undefined,
  );
  return (
    <Box
      flexDirection="column"
      width={alternate ? width : '90%'}
      height={height}
      flexShrink={alternate ? 0 : undefined}
      flexGrow={alternate ? 0 : undefined}
      overflow={alternate ? 'hidden' : undefined}
      ref={props.rootUiRef}
    >
      {children}
    </Box>
  );
}

/** Store subscriptions are owned by the regions below this static structure. */
export function DefaultAppLayout(
  props: DefaultAppLayoutProps,
): React.ReactNode {
  return (
    <MemoizedLayoutStructure
      {...props}
      themeName={themeManager.getActiveTheme().name}
      settingsSnapshot={props.settings.merged}
    />
  );
}

interface LayoutStructureProps extends DefaultAppLayoutProps {
  themeName: string;
  settingsSnapshot: LoadedSettings['merged'];
}

// Theme previews and mutable LoadedSettings are updated by the runtime. Keep
// those changes visible without propagating unrelated runtime hook renders.
function LayoutStructure(props: LayoutStructureProps) {
  return (
    <StreamingBoundary>
      <QuittingBoundary {...props}>
        <LayoutFrame {...props}>
          {usesAlternateBuffer(props) && <TranscriptTabs />}
          <TranscriptRegion {...props} />
          <Box
            flexDirection="column"
            ref={props.mainControlsRef}
            flexShrink={usesAlternateBuffer(props) ? 0 : undefined}
            flexGrow={usesAlternateBuffer(props) ? 0 : undefined}
          >
            <PanelsRegion {...props} />
            <DialogRegion {...props} />
            <ComposerRegion {...props} />
            <FooterRegion {...props} />
          </Box>
        </LayoutFrame>
      </QuittingBoundary>
    </StreamingBoundary>
  );
}

const MemoizedLayoutStructure = React.memo(LayoutStructure);

/** Owns transcript identity. Responsive rendering is delegated to its viewport. */
function TranscriptRegion(props: DefaultAppLayoutProps) {
  const { store } = useTurnStore();
  const history = useStoreSelector(store, (s) => s.history);
  const pendingHistoryItems = useStoreSelector(
    store,
    (s) => s.pendingHistoryItems,
  );
  const staticKey = useStoreSelector(store, (s) => s.staticKey);
  const transcriptProps = { ...props, history, pendingHistoryItems, staticKey };

  return usesAlternateBuffer(props) ? (
    <AlternateTranscript {...transcriptProps} />
  ) : (
    <TranscriptViewport {...transcriptProps} />
  );
}

interface TranscriptProps extends DefaultAppLayoutProps {
  history: HistoryItem[];
  pendingHistoryItems: HistoryItemWithoutId[];
  staticKey: number;
}

function useTranscriptGeometry() {
  const { store } = useTerminalStore();
  const settings = useSettingsProfileStore();
  const terminalWidth = useStoreSelector(store, (s) => s.terminalWidth);
  const terminalHeight = useStoreSelector(store, (s) => s.terminalHeight);
  const mainAreaWidth = useStoreSelector(store, (s) => s.mainAreaWidth);
  const constrainHeight = useStoreSelector(store, (s) => s.constrainHeight);
  const availableHeight = useStoreSelector(
    store,
    (s) => s.availableTerminalHeight,
  );
  const activeShellPtyId = useStoreSelector(store, (s) => s.activeShellPtyId);
  const embeddedShellFocused = useStoreSelector(
    store,
    (s) => s.embeddedShellFocused,
  );
  const slashCommands = useStoreSelector(
    settings.store,
    (s) => s.slashCommands,
  );
  return {
    terminalWidth,
    terminalHeight,
    mainAreaWidth,
    constrainHeight,
    availableHeight,
    activeShellPtyId,
    embeddedShellFocused,
    slashCommands,
  };
}

function useAlternateTranscriptState(history: HistoryItem[]) {
  const turn = useTurnStore();
  const historyEpoch = useStoreSelector(turn.store, (s) => s.historyEpoch);
  const terminal = useTerminalStore();
  const transcriptViewMode = useStoreSelector(
    terminal.store,
    (s) => s.transcriptViewMode,
  );
  const filteredHistory = React.useMemo(
    () => filterHistoryByViewMode(history, transcriptViewMode),
    [history, transcriptViewMode],
  );
  return { historyEpoch, transcriptViewMode, filteredHistory };
}

function AlternateTranscript(props: TranscriptProps) {
  const { history, pendingHistoryItems } = props;
  const { historyEpoch, transcriptViewMode, filteredHistory } =
    useAlternateTranscriptState(history);
  const {
    terminalWidth,
    terminalHeight,
    mainAreaWidth,
    constrainHeight,
    availableHeight,
    activeShellPtyId,
    embeddedShellFocused,
    slashCommands,
  } = useTranscriptGeometry();
  const focusedShell =
    findFocusedTranscriptShell(
      pendingHistoryItems,
      activeShellPtyId,
      embeddedShellFocused,
    ) ??
    findFocusedTranscriptShell(history, activeShellPtyId, embeddedShellFocused);
  const filteredPendingItems = React.useMemo(
    () =>
      withoutFocusedPendingShell(
        filterPendingByViewMode(pendingHistoryItems, transcriptViewMode),
        focusedShell,
      ),
    [pendingHistoryItems, transcriptViewMode, focusedShell],
  );
  const content = useScrollableContent(
    props.readIdeMode,
    props.readIdeDiffingEnabled,
    props.subscribeIdeDiffing,
    props.resolveIdeDiff,
    props.layoutRuntime,
    props.settings,
    props.version,
    props.nightly,
    terminalWidth,
    mainAreaWidth,
    Math.max(terminalHeight * 4, 100),
    constrainHeight,
    availableHeight,
    props.settings.merged.ui.showTodoPanel ?? true,
    filteredHistory,
    filteredPendingItems,
    props.pendingHistoryItemRef,
    slashCommands,
    activeShellPtyId,
    embeddedShellFocused && !focusedShell,
  );
  return (
    <>
      <Box flexDirection="column" flexGrow={1} flexBasis={0}>
        <InlineToolApprovalContext.Provider value={false}>
          <TranscriptScroll
            key={historyEpoch}
            data={content.listItems}
            mode={transcriptViewMode}
          />
        </InlineToolApprovalContext.Provider>
      </Box>
      {focusedShell && (
        <FocusedTranscriptShell
          key={focusedShell.callId}
          tool={focusedShell}
          runtime={props.layoutRuntime}
          width={mainAreaWidth}
          height={availableHeight}
        />
      )}
      <AlternateToolApproval
        {...props}
        width={mainAreaWidth}
        height={availableHeight}
      />
    </>
  );
}

function AlternateToolApproval({
  pendingHistoryItems,
  width,
  height,
  layoutRuntime,
  readIdeMode,
  readIdeDiffingEnabled,
  subscribeIdeDiffing,
  resolveIdeDiff,
}: TranscriptProps & { width: number; height: number }) {
  const dialogOpen = useHasActiveDialog();
  for (const item of pendingHistoryItems) {
    const call =
      item.type === 'tool_group'
        ? item.tools.find((tool) => tool.status === ToolCallStatus.Confirming)
        : undefined;
    if (!call?.confirmationDetails) continue;
    return (
      <Box flexDirection="column" flexShrink={0}>
        <ToolConfirmationMessage
          key={call.callId}
          confirmationDetails={call.confirmationDetails}
          isTrustedFolder={layoutRuntime.isTrustedFolder()}
          readIdeMode={readIdeMode}
          readIdeDiffingEnabled={readIdeDiffingEnabled}
          subscribeIdeDiffing={subscribeIdeDiffing}
          resolveIdeDiff={resolveIdeDiff}
          isFocused={!dialogOpen}
          terminalWidth={width}
          availableTerminalHeight={height}
          boundExecBody
        />
      </Box>
    );
  }
  return null;
}

function TranscriptViewport(props: TranscriptProps) {
  const {
    mainAreaWidth,
    constrainHeight,
    availableHeight,
    activeShellPtyId,
    embeddedShellFocused,
    slashCommands,
  } = useTranscriptGeometry();
  const pending = usePendingElement(
    props.pendingHistoryItems,
    props.pendingHistoryItemRef,
    props.readIdeMode,
    props.readIdeDiffingEnabled,
    props.subscribeIdeDiffing,
    props.resolveIdeDiff,
    props.layoutRuntime,
    mainAreaWidth,
    constrainHeight,
    availableHeight,
    slashCommands,
    props.settings.merged.ui.showTodoPanel ?? true,
    activeShellPtyId,
    embeddedShellFocused,
  );
  return (
    <>
      <StandardStatic {...props} />
      {pending}
    </>
  );
}

interface StaticSnapshot {
  history: HistoryItem[];
  epoch: number;
  refresh: number;
  truncatedItems: number;
  chunk: number;
}

function staticDelta(
  history: HistoryItem[],
  committed: StaticSnapshot | null,
  replay: boolean,
): HistoryItem[] {
  if (committed === null || replay) return history;
  if (committed.history === history) return [];
  let priorIndex = 0;
  for (let index = 0; index < history.length; index += 1) {
    while (
      priorIndex < committed.history.length &&
      committed.history[priorIndex].id !== history[index].id
    ) {
      priorIndex += 1;
    }
    if (priorIndex === committed.history.length) return history.slice(index);
    priorIndex += 1;
  }
  return [];
}

function StandardStatic(props: TranscriptProps) {
  const turn = useTurnStore();
  const geometry = useTerminalStore().store.getState();
  const settings = useSettingsProfileStore();
  const epoch = useStoreSelector(turn.store, (s) => s.historyEpoch);
  const truncatedItems = useStoreSelector(
    turn.store,
    (s) => s.historyTruncatedItems,
  );
  const previous = React.useRef<StaticSnapshot | null>(null);
  const [, releaseChunk] = React.useReducer((n: number) => n + 1, 0);
  const committed = previous.current;
  const replay =
    committed === null ||
    committed.epoch !== epoch ||
    committed.refresh !== props.staticKey;
  const changed =
    replay ||
    committed.history !== props.history ||
    committed.truncatedItems !== truncatedItems;
  const delta = staticDelta(props.history, committed, replay);
  const items: React.ReactElement[] = [];
  if (replay && process.env.LLXPRT_CODE_SUPPRESS_STATIC_HEADER !== 'true') {
    items.push(
      <StaticHeader
        key="header"
        props={props}
        terminalWidth={geometry.terminalWidth}
      />,
    );
  }
  if (
    changed &&
    truncatedItems > 0 &&
    (replay || truncatedItems !== committed.truncatedItems)
  ) {
    items.push(
      <Text key="truncation" color={SemanticColors.text.secondary}>
        [{truncatedItems} earlier messages truncated]
      </Text>,
    );
  }
  items.push(
    ...delta.map((item) => (
      <HistoryItemDisplay
        key={item.id}
        item={item}
        isPending={false}
        config={props.layoutRuntime}
        readIdeMode={props.readIdeMode}
        readIdeDiffingEnabled={props.readIdeDiffingEnabled}
        subscribeIdeDiffing={props.subscribeIdeDiffing}
        resolveIdeDiff={props.resolveIdeDiff}
        terminalWidth={geometry.mainAreaWidth}
        availableTerminalHeight={Math.max(geometry.terminalHeight * 4, 100)}
        slashCommands={settings.store.getState().slashCommands}
        showTodoPanel={props.settings.merged.ui.showTodoPanel ?? true}
        activeShellPtyId={geometry.activeShellPtyId}
        embeddedShellFocused={geometry.embeddedShellFocused}
      />
    )),
  );
  const chunk = (committed?.chunk ?? 0) + (items.length > 0 ? 1 : 0);
  React.useLayoutEffect(() => {
    if (!changed) return;
    previous.current = {
      history: props.history,
      epoch,
      refresh: props.staticKey,
      truncatedItems,
      chunk,
    };
    if (items.length > 0) releaseChunk();
  });
  return (
    <Static key={chunk} items={items}>
      {(item) => item}
    </Static>
  );
}

function StaticHeader({
  props: { layoutRuntime, settings, version, nightly },
  terminalWidth,
}: {
  props: TranscriptProps;
  terminalWidth: number;
}): React.ReactNode {
  return (
    <AppHeader
      config={layoutRuntime}
      settings={settings}
      version={version}
      nightly={nightly}
      terminalWidth={terminalWidth}
    />
  );
}
