/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import {
  useEffect,
  useState,
  useMemo,
  useCallback,
  useLayoutEffect,
  useRef,
} from 'react';
import { Box, Text, measureElement, type DOMElement } from 'ink';
import { DiffRenderer } from './DiffRenderer.js';
import { RenderInline } from '../../utils/InlineMarkdownRenderer.js';
import {
  type ToolCallConfirmationDetails,
  ToolConfirmationOutcome,
  hasRedirection,
} from '@vybestack/llxprt-code-core';
import type { RadioSelectItem } from '../shared/RadioButtonSelect.js';
import { RadioButtonSelect } from '../shared/RadioButtonSelect.js';
import { MaxSizedBox, MINIMUM_MAX_HEIGHT } from '../shared/MaxSizedBox.js';
import { useKeypress } from '../../hooks/useKeypress.js';
import { theme } from '../../semantic-colors.js';
import { useAlternateBuffer } from '../../hooks/useAlternateBuffer.js';
import { useSettings } from '../../contexts/SettingsContext.js';
import {
  REDIRECTION_WARNING_NOTE_LABEL,
  REDIRECTION_WARNING_NOTE_TEXT,
  REDIRECTION_WARNING_TIP_LABEL,
  REDIRECTION_WARNING_TIP_TEXT,
  BACKGROUND_NOTE_LABEL,
  BACKGROUND_NOTE_TEXT,
} from '../../textConstants.js';
import { getBorderStyle } from '../../contexts/UnicodeRenderingContext.js';

/**
 * Build options for edit-type confirmation.
 */
function buildEditOptions(
  isTrustedFolder: boolean,
  allowPermanentApproval: boolean,
  ideMode: boolean,
  isDiffingEnabled: boolean | null,
): Array<RadioSelectItem<ToolConfirmationOutcome>> {
  const options: Array<RadioSelectItem<ToolConfirmationOutcome>> = [];

  options.push({
    label: 'Allow once',
    value: ToolConfirmationOutcome.ProceedOnce,
    key: 'Allow once',
  });

  if (isTrustedFolder) {
    options.push({
      label: 'Allow for this session',
      value: ToolConfirmationOutcome.ProceedAlways,
      key: 'Allow for this session',
    });
    if (allowPermanentApproval) {
      options.push({
        label: 'Allow for all future sessions',
        value: ToolConfirmationOutcome.ProceedAlwaysAndSave,
        key: 'Allow for all future sessions',
      });
    }
  }

  if (!ideMode || isDiffingEnabled === false) {
    options.push({
      label: 'Modify with external editor',
      value: ToolConfirmationOutcome.ModifyWithEditor,
      key: 'Modify with external editor',
    });
  }

  options.push({
    label: 'No, suggest changes (esc)',
    value: ToolConfirmationOutcome.Cancel,
    key: 'No, suggest changes (esc)',
  });

  return options;
}

/**
 * Build options for exec/info-type confirmation.
 * Both exec and info types use the same option structure.
 */
function buildExecOptions(
  isTrustedFolder: boolean,
  allowPermanentApproval: boolean,
): Array<RadioSelectItem<ToolConfirmationOutcome>> {
  const options: Array<RadioSelectItem<ToolConfirmationOutcome>> = [];

  options.push({
    label: 'Allow once',
    value: ToolConfirmationOutcome.ProceedOnce,
    key: 'Allow once',
  });

  if (isTrustedFolder) {
    options.push({
      label: 'Allow for this session',
      value: ToolConfirmationOutcome.ProceedAlways,
      key: 'Allow for this session',
    });
    if (allowPermanentApproval) {
      options.push({
        label: 'Allow for all future sessions',
        value: ToolConfirmationOutcome.ProceedAlwaysAndSave,
        key: 'Allow for all future sessions',
      });
    }
  }

  options.push({
    label: 'No, suggest changes (esc)',
    value: ToolConfirmationOutcome.Cancel,
    key: 'No, suggest changes (esc)',
  });

  return options;
}

/**
 * Build options for info-type confirmation.
 */
function buildInfoOptions(
  isTrustedFolder: boolean,
  allowPermanentApproval: boolean,
): Array<RadioSelectItem<ToolConfirmationOutcome>> {
  return buildExecOptions(isTrustedFolder, allowPermanentApproval);
}

/**
 * Build options for MCP tool confirmation.
 */
function buildMcpOptions(
  isTrustedFolder: boolean,
  allowPermanentApproval: boolean,
): Array<RadioSelectItem<ToolConfirmationOutcome>> {
  const options: Array<RadioSelectItem<ToolConfirmationOutcome>> = [];
  options.push({
    label: 'Allow once',
    value: ToolConfirmationOutcome.ProceedOnce,
    key: 'Allow once',
  });
  if (isTrustedFolder) {
    options.push({
      label: 'Allow tool for this session',
      value: ToolConfirmationOutcome.ProceedAlwaysTool,
      key: 'Allow tool for this session',
    });
    options.push({
      label: 'Allow all server tools for this session',
      value: ToolConfirmationOutcome.ProceedAlwaysServer,
      key: 'Allow all server tools for this session',
    });
    if (allowPermanentApproval) {
      options.push({
        label: 'Allow tool for all future sessions',
        value: ToolConfirmationOutcome.ProceedAlwaysAndSave,
        key: 'Allow tool for all future sessions',
      });
    }
  }
  options.push({
    label: 'No, suggest changes (esc)',
    value: ToolConfirmationOutcome.Cancel,
    key: 'No, suggest changes (esc)',
  });
  return options;
}

/**
 * Build question text and options for confirmation.
 */
function buildQuestionAndOptions(
  confirmationDetails: ToolCallConfirmationDetails,
  isTrustedFolder: boolean,
  allowPermanentApproval: boolean,
  ideMode: boolean,
  isDiffingEnabled: boolean | null,
): {
  question: string;
  options: Array<RadioSelectItem<ToolConfirmationOutcome>>;
} {
  if (confirmationDetails.type === 'edit') {
    if (confirmationDetails.isModifying !== true) {
      return {
        question: `Apply this change?`,
        options: buildEditOptions(
          isTrustedFolder,
          allowPermanentApproval,
          ideMode,
          isDiffingEnabled,
        ),
      };
    }
    return { question: '', options: [] };
  }

  if (confirmationDetails.type === 'exec') {
    const execProps = confirmationDetails;
    const question =
      execProps.commands && execProps.commands.length > 1
        ? `Allow execution of ${execProps.commands.length} commands?`
        : `Allow execution of: '${execProps.rootCommand}'?`;
    return {
      question,
      options: buildExecOptions(isTrustedFolder, allowPermanentApproval),
    };
  }

  if (confirmationDetails.type === 'info') {
    return {
      question: `Do you want to proceed?`,
      options: buildInfoOptions(isTrustedFolder, allowPermanentApproval),
    };
  }

  const mcpProps = confirmationDetails;
  return {
    question: `Allow execution of MCP tool "${mcpProps.toolName}" from server "${mcpProps.serverName}"?`,
    options: buildMcpOptions(isTrustedFolder, allowPermanentApproval),
  };
}

/**
 * Calculate available height for body content.
 */
function calculateAvailableBodyContentHeight(
  availableTerminalHeight: number | undefined,
  optionsLength: number,
): number | undefined {
  if (optionsLength === 0 || availableTerminalHeight === undefined) {
    return undefined;
  }

  const PADDING_OUTER_Y = 1;
  const MARGIN_BODY_BOTTOM = 1;
  const HEIGHT_QUESTION = 1;
  const MARGIN_QUESTION_BOTTOM = 1;
  const HEIGHT_OPTIONS = optionsLength;

  const surroundingElementsHeight =
    PADDING_OUTER_Y +
    MARGIN_BODY_BOTTOM +
    HEIGHT_QUESTION +
    MARGIN_QUESTION_BOTTOM +
    HEIGHT_OPTIONS;
  return Math.max(availableTerminalHeight - surroundingElementsHeight, 1);
}

/**
 * Builds the redirection warning block and returns it with its height cost.
 */
function buildRedirectionWarning(terminalWidth: number): {
  node: React.ReactNode;
  height: number;
} {
  const safeWidth = Math.max(terminalWidth, 1);
  const noteLength =
    REDIRECTION_WARNING_NOTE_LABEL.length +
    REDIRECTION_WARNING_NOTE_TEXT.length;
  const tipLength =
    REDIRECTION_WARNING_TIP_LABEL.length + REDIRECTION_WARNING_TIP_TEXT.length;
  const noteLines = Math.ceil(noteLength / safeWidth);
  const tipLines = Math.ceil(tipLength / safeWidth);
  const spacerLines = 1;
  return {
    node: (
      <>
        <Box height={1} />
        <Text color={theme.text.primary}>
          <Text bold color={theme.text.primary}>
            {REDIRECTION_WARNING_NOTE_LABEL}
          </Text>
          {REDIRECTION_WARNING_NOTE_TEXT}
        </Text>
        <Text color={theme.border.default}>
          <Text bold color={theme.border.default}>
            {REDIRECTION_WARNING_TIP_LABEL}
          </Text>
          {REDIRECTION_WARNING_TIP_TEXT}
        </Text>
      </>
    ),
    height: noteLines + tipLines + spacerLines,
  };
}

/**
 * Builds the background note block and returns it with its height cost. When
 * `hasPrecedingWarning` is true the leading spacer is omitted (the preceding
 * warning already provided the visual separation) and the reported height
 * drops by one accordingly so the available-height accounting stays in sync
 * with what is actually rendered.
 */
function buildBackgroundNote(
  terminalWidth: number,
  hasPrecedingWarning: boolean,
): {
  node: React.ReactNode;
  height: number;
} {
  const safeWidth = Math.max(terminalWidth, 1);
  const noteLength = BACKGROUND_NOTE_LABEL.length + BACKGROUND_NOTE_TEXT.length;
  const noteLines = Math.ceil(noteLength / safeWidth);
  const spacerLines = hasPrecedingWarning ? 0 : 1;
  return {
    node: (
      <>
        {hasPrecedingWarning ? null : <Box height={1} />}
        <Text color={theme.text.primary}>
          <Text bold color={theme.text.primary}>
            {BACKGROUND_NOTE_LABEL}
          </Text>
          {BACKGROUND_NOTE_TEXT}
        </Text>
      </>
    ),
    height: noteLines + spacerLines,
  };
}

/**
 * Build body content for exec confirmation.
 */
function buildExecBodyContent(
  executionProps: ToolCallConfirmationDetails & { type: 'exec' },
  terminalWidth: number,
  availableBodyContentHeight: number | undefined,
  isAlternateBuffer: boolean,
): React.ReactNode {
  const commandsToDisplay =
    executionProps.commands && executionProps.commands.length > 1
      ? executionProps.commands
      : [executionProps.command];
  const containsRedirection = commandsToDisplay.some((cmd) =>
    hasRedirection(cmd),
  );
  const isBackground = executionProps.isBackground === true;

  let bodyContentHeight = availableBodyContentHeight;
  let warnings: React.ReactNode = null;

  if (bodyContentHeight !== undefined) {
    bodyContentHeight -= 2;
  }

  if (containsRedirection) {
    const { node, height } = buildRedirectionWarning(terminalWidth);
    if (bodyContentHeight !== undefined) {
      bodyContentHeight = Math.max(
        bodyContentHeight - height,
        MINIMUM_MAX_HEIGHT,
      );
    }
    warnings = node;
  }

  if (isBackground) {
    const { node, height } = buildBackgroundNote(
      terminalWidth,
      warnings !== null,
    );
    if (bodyContentHeight !== undefined) {
      bodyContentHeight = Math.max(
        bodyContentHeight - height,
        MINIMUM_MAX_HEIGHT,
      );
    }
    warnings = (
      <>
        {warnings}
        {node}
      </>
    );
  }

  const commandList = commandsToDisplay.join('\n');

  return (
    <Box flexDirection="column">
      {isAlternateBuffer ? (
        <Text color={theme.text.link}>{commandList}</Text>
      ) : (
        <MaxSizedBox
          maxHeight={bodyContentHeight}
          maxWidth={Math.max(terminalWidth, 1)}
        >
          <Box>
            <Text color={theme.text.link}>{commandList}</Text>
          </Box>
        </MaxSizedBox>
      )}
      {isAlternateBuffer ? (
        warnings
      ) : (
        <Box flexDirection="column">{warnings}</Box>
      )}
    </Box>
  );
}

/**
 * Build body content for info confirmation.
 */
function buildInfoBodyContent(
  infoProps: ToolCallConfirmationDetails & { type: 'info' },
): React.ReactNode {
  const displayUrls =
    infoProps.urls !== undefined &&
    infoProps.urls.length > 0 &&
    !(infoProps.urls.length === 1 && infoProps.urls[0] === infoProps.prompt);

  return (
    <Box flexDirection="column">
      <RenderInline text={infoProps.prompt} defaultColor={theme.text.link} />
      {displayUrls && infoProps.urls !== undefined && (
        <Box flexDirection="column" marginTop={1}>
          <Text color={theme.text.primary}>URLs to fetch:</Text>
          {infoProps.urls.map((url) => (
            <Box key={url} flexDirection="row">
              <Text color={theme.text.primary}> - </Text>
              <RenderInline text={url} />
            </Box>
          ))}
        </Box>
      )}
    </Box>
  );
}

/**
 * Build body content based on confirmation type.
 */
function buildBodyContent(
  confirmationDetails: ToolCallConfirmationDetails,
  terminalWidth: number,
  availableBodyContentHeight: number | undefined,
  isAlternateBuffer: boolean,
): React.ReactNode | null {
  if (confirmationDetails.type === 'edit') {
    if (confirmationDetails.isModifying !== true) {
      return (
        <DiffRenderer
          diffContent={confirmationDetails.fileDiff}
          filename={confirmationDetails.fileName}
          availableTerminalHeight={availableBodyContentHeight}
          terminalWidth={terminalWidth}
        />
      );
    }
    return null;
  }

  if (confirmationDetails.type === 'exec') {
    return buildExecBodyContent(
      confirmationDetails,
      terminalWidth,
      availableBodyContentHeight,
      isAlternateBuffer,
    );
  }

  if (confirmationDetails.type === 'info') {
    return buildInfoBodyContent(confirmationDetails);
  }

  const mcpProps = confirmationDetails;
  return (
    <Box flexDirection="column">
      <Text color={theme.text.link}>MCP Server: {mcpProps.serverName}</Text>
      <Text color={theme.text.link}>Tool: {mcpProps.toolName}</Text>
    </Box>
  );
}

/**
 * Hook to manage IDE client state.
 */
function useIdeDiffingState(
  ideMode: boolean,
  readIdeDiffingEnabled: () => boolean | null,
  subscribeIdeDiffing: (listener: () => void) => () => void,
): boolean | null {
  const [isDiffingEnabled, setIsDiffingEnabled] = useState<boolean | null>(
    ideMode ? null : false,
  );
  useEffect(() => {
    const update = (): void =>
      setIsDiffingEnabled(ideMode ? readIdeDiffingEnabled() : false);
    update();
    return subscribeIdeDiffing(update);
  }, [ideMode, readIdeDiffingEnabled, subscribeIdeDiffing]);
  return isDiffingEnabled;
}

/**
 * Hook to derive confirmation question, body content, and options.
 */
function useConfirmationContent(
  confirmationDetails: ToolCallConfirmationDetails,
  ideMode: boolean,
  isTrustedFolder: boolean,
  isDiffingEnabled: boolean | null,
  availableTerminalHeight: number | undefined,
  terminalWidth: number,
  { boundExecBody, isFocused }: { boundExecBody: boolean; isFocused: boolean },
): {
  question: string;
  bodyContent: React.ReactNode | null;
  options: Array<RadioSelectItem<ToolConfirmationOutcome>>;
} {
  const isAlternateBuffer = useAlternateBuffer();
  const settings = useSettings();
  const allowPermanentApproval =
    settings.merged.security.enablePermanentToolApproval === true;

  return useMemo(() => {
    const { question, options } = buildQuestionAndOptions(
      confirmationDetails,
      isTrustedFolder,
      allowPermanentApproval,
      ideMode,
      isDiffingEnabled,
    );

    const availableBodyContentHeight = calculateAvailableBodyContentHeight(
      availableTerminalHeight,
      options.length,
    );

    const body = buildBodyContent(
      confirmationDetails,
      terminalWidth,
      availableBodyContentHeight,
      isAlternateBuffer,
    );
    const bodyContent =
      boundExecBody &&
      confirmationDetails.type === 'exec' &&
      availableBodyContentHeight !== undefined ? (
        <ScrollableExecBody
          maxHeight={availableBodyContentHeight}
          isFocused={isFocused}
        >
          {body}
        </ScrollableExecBody>
      ) : (
        body
      );

    return { question, bodyContent, options };
  }, [
    confirmationDetails,
    isTrustedFolder,
    ideMode,
    isDiffingEnabled,
    availableTerminalHeight,
    terminalWidth,
    isAlternateBuffer,
    allowPermanentApproval,
    boundExecBody,
    isFocused,
  ]);
}

/**
 * Create the keypress handler for confirmation cancellation.
 */
function useCancelKeypress(
  isFocused: boolean,
  handleConfirm: (outcome: ToolConfirmationOutcome) => Promise<void>,
): void {
  useKeypress(
    (key) => {
      if (isFocused !== true) return;
      if (key.name === 'escape' || (key.ctrl === true && key.name === 'c')) {
        void handleConfirm(ToolConfirmationOutcome.Cancel);
      }
    },
    { isActive: isFocused },
  );
}

export interface ToolConfirmationMessageProps {
  confirmationDetails: ToolCallConfirmationDetails;
  isTrustedFolder: boolean;
  readIdeMode: () => boolean;
  readIdeDiffingEnabled: () => boolean | null;
  subscribeIdeDiffing: (listener: () => void) => () => void;
  resolveIdeDiff: (
    filePath: string,
    outcome: 'accepted' | 'rejected',
  ) => Promise<void>;

  isFocused?: boolean;
  availableTerminalHeight?: number;
  boundExecBody?: boolean;
  terminalWidth: number;
}

/**
 * Resolves the confirmation outcome, including IDE diff resolution when
 * applicable, then delegates to the caller's onConfirm callback.
 */
async function performConfirm(
  outcome: ToolConfirmationOutcome,
  confirmationDetails: ToolCallConfirmationDetails,
  ideMode: boolean,
  resolveIdeDiff: ToolConfirmationMessageProps['resolveIdeDiff'],
  isDiffingEnabled: boolean | null,
  onConfirm: (outcome: ToolConfirmationOutcome) => Promise<void>,
): Promise<void> {
  if (
    confirmationDetails.type === 'edit' &&
    ideMode &&
    isDiffingEnabled === true
  ) {
    const cliOutcome =
      outcome === ToolConfirmationOutcome.Cancel ? 'rejected' : 'accepted';
    await resolveIdeDiff(confirmationDetails.filePath, cliOutcome);
  }
  await onConfirm(outcome);
}

export const ToolConfirmationMessage: React.FC<
  ToolConfirmationMessageProps
> = ({
  confirmationDetails,
  isTrustedFolder,
  readIdeMode,
  readIdeDiffingEnabled,
  subscribeIdeDiffing,
  resolveIdeDiff,
  isFocused = true,
  availableTerminalHeight,
  boundExecBody = false,
  terminalWidth,
}) => {
  const { onConfirm } = confirmationDetails;
  const ideMode = readIdeMode();
  const isDiffingEnabled = useIdeDiffingState(
    ideMode,
    readIdeDiffingEnabled,
    subscribeIdeDiffing,
  );

  const handleConfirm = useCallback(
    async (outcome: ToolConfirmationOutcome) => {
      await performConfirm(
        outcome,
        confirmationDetails,
        ideMode,
        resolveIdeDiff,
        isDiffingEnabled,
        onConfirm,
      );
    },
    [confirmationDetails, ideMode, resolveIdeDiff, isDiffingEnabled, onConfirm],
  );

  useCancelKeypress(isFocused, handleConfirm);

  const handleSelect = useCallback(
    (item: ToolConfirmationOutcome) => {
      void handleConfirm(item);
    },
    [handleConfirm],
  );

  const { question, bodyContent, options } = useConfirmationContent(
    confirmationDetails,
    ideMode,
    isTrustedFolder,
    isDiffingEnabled,
    availableTerminalHeight,
    terminalWidth,
    { boundExecBody, isFocused },
  );

  if (
    confirmationDetails.type === 'edit' &&
    confirmationDetails.isModifying === true
  ) {
    return <ModifyingConfirmation terminalWidth={terminalWidth} />;
  }

  return (
    <Box flexDirection="column" paddingTop={0} paddingBottom={1}>
      <Box flexGrow={1} flexShrink={1} overflow="hidden" marginBottom={1}>
        {bodyContent}
      </Box>
      <Box marginBottom={1} flexShrink={0}>
        <Text color={theme.text.primary}>{question}</Text>
      </Box>
      <Box flexShrink={0}>
        <RadioButtonSelect
          items={options}
          onSelect={handleSelect}
          isFocused={isFocused}
        />
      </Box>
    </Box>
  );
};

function ScrollableExecBody({
  children,
  maxHeight,
  isFocused,
}: React.PropsWithChildren<{
  maxHeight: number;
  isFocused: boolean;
}>): React.ReactNode {
  const contentRef = useRef<DOMElement>(null);
  const [contentHeight, setContentHeight] = useState(0);
  const [scrollTop, setScrollTop] = useState(0);
  const overflowing = contentHeight > maxHeight;
  const viewportHeight = overflowing ? Math.max(1, maxHeight - 1) : maxHeight;
  const maxScrollTop = Math.max(0, contentHeight - viewportHeight);

  useLayoutEffect(() => {
    if (contentRef.current) {
      setContentHeight(measureElement(contentRef.current).height);
    }
  }, [children]);

  useKeypress(
    (key) => {
      if (key.name === 'paste') return;
      if (key.sequence !== '[' && key.sequence !== ']') return;
      const delta = key.sequence === '[' ? -viewportHeight : viewportHeight;
      setScrollTop((top) =>
        Math.max(
          0,
          Math.min(maxScrollTop, Math.min(top, maxScrollTop) + delta),
        ),
      );
    },
    { isActive: isFocused && overflowing },
  );

  return (
    <Box flexDirection="column" flexShrink={0}>
      <Box
        maxHeight={viewportHeight}
        flexDirection="column"
        flexShrink={0}
        overflowY="scroll"
        paddingRight={1}
        scrollTop={Math.min(scrollTop, maxScrollTop)}
      >
        <Box ref={contentRef} flexDirection="column" flexShrink={0}>
          {children}
        </Box>
      </Box>
      {overflowing && (
        <Text color={theme.text.secondary} wrap="truncate">
          [ / ] to scroll command details
        </Text>
      )}
    </Box>
  );
}

function ModifyingConfirmation({
  terminalWidth,
}: {
  terminalWidth: number;
}): React.ReactNode {
  return (
    <Box
      width={terminalWidth}
      borderStyle={getBorderStyle('round')}
      borderColor={theme.border.default}
      justifyContent="space-around"
      paddingTop={1}
      paddingBottom={1}
      overflow="hidden"
    >
      <Text color={theme.text.primary}>Modify in progress: </Text>
      <Text color={theme.status.success}>
        Save and close external editor to continue
      </Text>
    </Box>
  );
}
