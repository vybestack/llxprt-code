/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AgentMessageInput } from '@vybestack/llxprt-code-core/llm-types/index.js';
import type {
  AgentRequestInput,
  AgentChatRecordingExecution,
} from '@vybestack/llxprt-code-core/core/clientContract.js';
import type { ContentBlock } from '@vybestack/llxprt-code-core/services/history/IContent.js';
import {
  Turn,
  AgentEventType,
  DEFAULT_AGENT_ID,
  type ServerAgentStreamEvent,
  type ServerFinishedOutcome,
  type ModelInfo,
} from './turn.js';
import {
  buildModelInfo,
  modelIdentityKey,
  type EffectiveModelIdentity,
} from './modelInfoHelpers.js';
import type { Config } from '@vybestack/llxprt-code-core/config/config.js';
import type { AdmittedModelParameters } from '@vybestack/llxprt-code-core/runtime/admittedModelParameters.js';
import type { IContent } from '@vybestack/llxprt-code-core/services/history/IContent.js';
import {
  iContentFromBlocks,
  iContentFromAgentMessageInput,
} from '@vybestack/llxprt-code-core/llm-types/index.js';
import type { ChatSession } from './chatSession.js';
import type { DebugLogger } from '@vybestack/llxprt-code-core/debug/index.js';
import type { LoopDetectionService } from '@vybestack/llxprt-code-core/services/loopDetectionService.js';
import type { TodoContinuationService } from './TodoContinuationService.js';
import type { IdeContextTracker } from './IdeContextTracker.js';
import type { AgentHookManager } from './AgentHookManager.js';
import type { AfterAgentHookOutput } from '@vybestack/llxprt-code-core/hooks/types.js';
import { extractPromptText } from './clientHelpers.js';
import type { Todo } from '@vybestack/llxprt-code-tools';
import type { ComplexityAnalyzer } from '@vybestack/llxprt-code-core/services/complexity-analyzer.js';
import { handleTerminalEvent } from './MessageStreamTerminalHandler.js';
import { applyRetryAwareLoopDetection } from './retryAwareLoopDetection.js';
import {
  sendAfterAgentDecision,
  emitAfterAgentContextClear,
} from './afterAgentDecisionStream.js';
import { AttemptBoundaryTracker } from './AttemptBoundaryTracker.js';
import { finishWithRefusal } from '../refusal/index.js';
import { recordAttemptActivity, type AttemptState } from './attemptActivity.js';
import {
  createAttemptRollbackContext,
  discardAbandonedAttempt,
} from './messageStreamAttemptRollback.js';

export interface MessageStreamDeps {
  config: Config;
  getChat: () => ChatSession;
  logger: DebugLogger;
  loopDetector: LoopDetectionService;
  todoContinuationService: TodoContinuationService;
  ideContextTracker: IdeContextTracker;
  agentHookManager: AgentHookManager;
  getEffectiveModelIdentity: () => EffectiveModelIdentity;
  getHistory: () => Promise<readonly IContent[]>;
  getSessionTurnCount: () => number;
  incrementSessionTurnCount: () => void;
  lazyInitialize: () => Promise<void>;
  startChat: (extraHistory?: readonly IContent[]) => Promise<ChatSession>;
  getPreviousHistory: () => readonly IContent[] | undefined;
  setChat: (chat: ChatSession) => void;
  hasChat: () => boolean;
  complexityAnalyzer: ComplexityAnalyzer;
  getLastPromptId: () => string | undefined;
  setLastPromptId: (id: string) => void;
  resetCurrentSequenceModel: () => void;
  updateTelemetryTokenCount: () => void;
  sendMessageStream: (
    initialRequest: AgentMessageInput,
    signal: AbortSignal,
    prompt_id: string,
    turns?: number,
    isInvalidStreamRetry?: boolean,
    isPayloadRecoveryRetry?: boolean,
    recordingExecution?: AgentChatRecordingExecution,
    modelParameters?: AdmittedModelParameters,
  ) => AsyncGenerator<ServerAgentStreamEvent, Turn>;
  createTurn?: (
    chat: ChatSession,
    promptId: string,
    agentId: string,
    providerName: string,
    recordingExecution?: AgentChatRecordingExecution,
  ) => Turn;
}

export interface StreamContext {
  prompt_id: string;
  promptText: string;
  responseChunks: string[];
  signal: AbortSignal;
  turns: number;
  isInvalidStreamRetry: boolean;
  isPayloadRecoveryRetry: boolean;
  recordingExecution?: AgentChatRecordingExecution;
  modelParameters?: AdmittedModelParameters;
  /** Presentation-only attempt separation (issue #3840). */
  attemptBoundary: AttemptBoundaryTracker;
}

export interface IterationResult {
  earlyReturn: boolean;
  hadToolCallsThisTurn: boolean;
  hadThinking: boolean;
  hadContent: boolean;
  deferredEvents: ServerAgentStreamEvent[];
  outcome?: ServerFinishedOutcome;
  /**
   * The attempt ended with a refusal. Terminal for the request: no tools, no
   * continuation of any kind (issue #4036).
   */
  refused?: boolean;
  /**
   * The detector's pending nudge text from a first tool-call-sequence
   * detection (issue #4155), captured when the stream attempt completed
   * without a hard stop. Delivered as the next end-of-context user message.
   */
  loopNudgeText?: string;
}

interface PostTurnResult {
  done: boolean;
  retryCount: number;
  newBaseRequest: AgentMessageInput | undefined;
}

function normalizeTodoSnapshotEntry(todo: Todo): Todo {
  const raw = todo as Partial<Todo>;
  return {
    id: `${raw.id ?? ''}`,
    content: raw.content ?? '',
    status: raw.status ?? 'pending',
  } as Todo;
}

export const MAX_TURNS = 100;
const MAX_RETRIES = 3;
const CONTINUE_REQUEST_TEXT =
  'System: Continue and take the next concrete action now. Use tools if needed.';

/**
 * Narrows the contract-level {@link AgentRequestInput} to the neutral
 * {@link AgentMessageInput} expected by the internal stream pipeline. Since
 * AgentRequestInput is now typed as AgentMessageInput, this is a direct
 * identity function — no cast or runtime check is needed.
 */
function toAgentMessageInput(input: AgentRequestInput): AgentMessageInput {
  return input;
}

/**
 * Runs the complexity analysis over the user message and appends the
 * task-list reminder to the request when the analysis produced one.
 */
function applyComplexityAnalysis(
  request: IContent[],
  todoContinuationService: TodoContinuationService,
  complexityAnalyzer: ComplexityAnalyzer,
  getSessionTurnCount: () => number,
): { request: AgentMessageInput; baseRequest: AgentMessageInput } {
  let shouldAppendTodoSuffix = false;

  if (request.length > 0) {
    const userMessage = iContentFromAgentMessageInput(request)
      .flatMap((content) => content.blocks)
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join(' ')
      .trim();

    if (userMessage.length > 0) {
      const analysis = complexityAnalyzer.analyzeComplexity(userMessage);
      const complexityReminder =
        todoContinuationService.processComplexityAnalysis(
          analysis,
          getSessionTurnCount(),
        );
      if (complexityReminder) shouldAppendTodoSuffix = true;
    } else {
      todoContinuationService.consecutiveComplexTurns = 0;
    }
  } else {
    todoContinuationService.consecutiveComplexTurns = 0;
  }

  if (shouldAppendTodoSuffix) {
    request = iContentFromAgentMessageInput(
      todoContinuationService.appendTodoSuffixToRequest(request),
    );
  }

  const baseRequest = iContentFromAgentMessageInput(request);
  return { request, baseRequest };
}

/** Builds the follow-up task-list reminder request, if the state owes one. */
async function buildFollowUpRequest(
  todoContinuationService: TodoContinuationService,
  latestSnapshot: Todo[],
  activeTodos: Todo[],
): Promise<AgentMessageInput | undefined> {
  const previousSnapshot = todoContinuationService.lastTodoSnapshot ?? [];
  const snapshotUnchanged = todoContinuationService.areTodoSnapshotsEqual(
    previousSnapshot,
    latestSnapshot,
  );

  const followUpReminder = (
    await todoContinuationService.getTodoReminderForCurrentState({
      todoSnapshot: latestSnapshot,
      activeTodos,
      escalate: snapshotUnchanged,
    })
  ).reminder;

  todoContinuationService.lastTodoSnapshot = latestSnapshot;

  if (!followUpReminder) {
    todoContinuationService.toolCallReminderLevel = 'none';
    todoContinuationService.toolActivityCount = 0;
    return undefined;
  }

  return [{ type: 'text', text: followUpReminder }];
}

/**
 * Snapshots the task-list tool call when the event carries one, so the
 * continuation service sees the todos the model just requested.
 */
function handleTodoToolCall(
  event: ServerAgentStreamEvent,
  todoContinuationService: TodoContinuationService,
  getSessionTurnCount: () => number,
): void {
  const rawEvent = event as unknown as {
    type: AgentEventType;
    value?: { name?: string; args?: { todos?: unknown } };
  };
  if (
    rawEvent.type !== AgentEventType.ToolCallRequest ||
    !todoContinuationService.isTodoToolCall(rawEvent.value?.name)
  )
    return;

  todoContinuationService.setLastTodoToolTurn(getSessionTurnCount());
  todoContinuationService.consecutiveComplexTurns = 0;

  const args = rawEvent.value?.args;
  const requestedTodos: Todo[] =
    args && Array.isArray(args.todos) ? args.todos : [];
  if (requestedTodos.length > 0) {
    todoContinuationService.lastTodoSnapshot = requestedTodos.map((todo) =>
      normalizeTodoSnapshotEntry(todo),
    );
  }
}

/**
 * Applies one non-Retry stream event to the attempt accumulators and shared
 * context: records activity, snapshots the task-list tool call, appends
 * content to the response chunks. Returns the attempt-boundary presentation
 * event, if any.
 */
function recordStreamEvent(
  event: ServerAgentStreamEvent,
  state: AttemptState,
  ctx: StreamContext,
  todoContinuationService: TodoContinuationService,
  getSessionTurnCount: () => number,
): ServerAgentStreamEvent | undefined {
  recordAttemptActivity(event, state);
  handleTodoToolCall(event, todoContinuationService, getSessionTurnCount);
  if (event.type === AgentEventType.Content && event.value)
    ctx.responseChunks.push(event.value);
  return ctx.attemptBoundary.boundaryBefore(event);
}

/**
 * Builds the {@link IterationResult} for an attempt whose stream completed
 * without an early return. A nudge produced during a tool-calling turn stays
 * pending on the detector: consuming it here would strand it, because the
 * tool-call continuation path cannot deliver a user message on top of the
 * committed tool_call blocks (issue #4155 review finding). The next attempt of
 * this prompt picks it up at its own attempt end, when that turn ends without
 * tool calls. A cancelled attempt has nothing committable either, so its
 * nudge stays pending too.
 */
function completedIterationResult(
  loopDetector: LoopDetectionService,
  state: AttemptState,
  deferredEvents: ServerAgentStreamEvent[],
  outcome: ServerFinishedOutcome | undefined,
): IterationResult {
  return {
    ...state,
    earlyReturn: false,
    deferredEvents,
    outcome,
    loopNudgeText:
      state.hadToolCallsThisTurn || state.userCancelled
        ? undefined
        : loopDetector.consumePendingNudge(),
  };
}

/**
 * Deferred events safe to surface when the turn is retried with a synthetic
 * user message: Content and Citation only, so events that were deferred for
 * verdict confirmation do not leak into the retry.
 */
function* visibleDeferredEvents(
  deferredEvents: ServerAgentStreamEvent[],
): Generator<ServerAgentStreamEvent> {
  for (const d of deferredEvents) {
    if (d.type === AgentEventType.Content || d.type === AgentEventType.Citation)
      yield d;
  }
}

/** Resets the task-list continuation state after the turn's todos settle. */
function resetTodoState(
  todoContinuationService: TodoContinuationService,
  latestSnapshot: Todo[],
): void {
  todoContinuationService.lastTodoSnapshot = latestSnapshot;
  todoContinuationService.toolCallReminderLevel = 'none';
  todoContinuationService.toolActivityCount = 0;
}

/** Builds the early {@link IterationResult} for an attempt that ended early. */
function earlyIterResult(
  hadToolCalls: boolean,
  overrides?: Partial<
    Omit<IterationResult, 'earlyReturn' | 'hadToolCallsThisTurn'>
  >,
): IterationResult {
  return {
    earlyReturn: true,
    hadToolCallsThisTurn: hadToolCalls,
    hadThinking: false,
    hadContent: false,
    deferredEvents: [],
    ...overrides,
  };
}

export class MessageStreamOrchestrator {
  #lastModelIdentity: string | null = null;
  constructor(private readonly deps: MessageStreamDeps) {}

  private _createTurn(
    promptId: string,
    recordingExecution?: AgentChatRecordingExecution,
    modelParameters?: AdmittedModelParameters,
  ): Turn {
    const createTurn =
      this.deps.createTurn ??
      ((chat, id, agentId, providerName, execution) =>
        new Turn(chat, id, agentId, providerName, execution));
    return createTurn(
      this.deps.getChat(),
      promptId,
      DEFAULT_AGENT_ID,
      modelParameters?.route?.provider.name ??
        this.deps.getEffectiveModelIdentity().providerName,
      recordingExecution,
    );
  }

  async *execute(
    initialRequest: AgentRequestInput,
    signal: AbortSignal,
    prompt_id: string,
    turns: number,
    isInvalidStreamRetry: boolean,
    isPayloadRecoveryRetry: boolean = false,
    recordingExecution?: AgentChatRecordingExecution,
    modelParameters?: AdmittedModelParameters,
  ): AsyncGenerator<ServerAgentStreamEvent, Turn> {
    this.deps.logger.debug(() => 'DEBUG: AgentClient.sendMessageStream called');

    await this.deps.lazyInitialize();
    await this._ensureChatInitialized();

    const narrowedRequest = toAgentMessageInput(initialRequest);
    const promptText = extractPromptText(narrowedRequest);
    const ctx: StreamContext = {
      prompt_id,
      promptText,
      responseChunks: [],
      signal,
      turns,
      isInvalidStreamRetry,
      isPayloadRecoveryRetry,
      recordingExecution,
      modelParameters,
      attemptBoundary: new AttemptBoundaryTracker(),
    };

    const request = yield* this._preflight(narrowedRequest, ctx);
    if (request instanceof Turn) return request;

    const earlyTurn = yield* this._checkSessionLimits(ctx);
    if (earlyTurn) return earlyTurn;

    await this._injectIdeContext();
    return yield* this._runRetryLoop(request, signal, ctx);
  }

  private async _ensureChatInitialized(): Promise<void> {
    const { hasChat, getPreviousHistory, setChat, startChat, logger } =
      this.deps;
    if (hasChat()) return;

    const previousHistory = getPreviousHistory();
    if (previousHistory && previousHistory.length > 0) {
      logger.debug('Restoring previous history during prompt generation', {
        historyLength: previousHistory.length,
      });
      setChat(await startChat(previousHistory));
    } else {
      setChat(await startChat());
    }
  }

  private async *_preflight(
    initialRequest: AgentMessageInput,
    ctx: StreamContext,
  ): AsyncGenerator<ServerAgentStreamEvent, AgentMessageInput | Turn> {
    const {
      agentHookManager,
      loopDetector,
      getLastPromptId,
      setLastPromptId,
      resetCurrentSequenceModel,
      todoContinuationService,
      incrementSessionTurnCount,
    } = this.deps;

    const lastPromptId = getLastPromptId();
    if (lastPromptId && lastPromptId !== ctx.prompt_id) {
      agentHookManager.cleanupOldHookState(ctx.prompt_id, lastPromptId);
    }

    let request: AgentMessageInput = initialRequest;
    const isNewPrompt = getLastPromptId() !== ctx.prompt_id;

    if (isNewPrompt) {
      loopDetector.reset(ctx.prompt_id);
      setLastPromptId(ctx.prompt_id);
      resetCurrentSequenceModel();
      await todoContinuationService.clearPausedState();

      yield* this._modelInfoEvents(true, ctx.modelParameters);

      const hookOutput = await agentHookManager.fireBeforeAgentHookSafe(
        ctx.prompt_id,
        ctx.promptText,
        ctx.recordingExecution?.hookOwner,
      );

      if (
        hookOutput?.isBlockingDecision() === true ||
        hookOutput?.shouldStopExecution() === true
      ) {
        yield {
          type: AgentEventType.Error,
          value: {
            error: new Error(
              `BeforeAgent hook blocked processing: ${hookOutput.getEffectiveReason()}`,
            ),
          },
        };
        return this._createTurn(
          ctx.prompt_id,
          ctx.recordingExecution,
          ctx.modelParameters,
        );
      }

      const additionalContext = hookOutput?.getAdditionalContext();
      if (additionalContext) {
        const additionalBlock: ContentBlock = {
          type: 'text',
          text: additionalContext,
        };
        // Normalize the request to ContentBlock[] so the resulting array is
        // a valid AgentMessageInput (ContentBlock[]). Mixing a raw string
        // with ContentBlock in a plain array produces an invalid union that
        // iContentFromAgentMessageInput cannot classify, causing the context
        // to be dropped ("unsupported legacy input: empty conversion").
        const blocks = iContentFromAgentMessageInput(request).flatMap(
          (c) => c.blocks,
        );
        request = [...blocks, additionalBlock] as AgentMessageInput;
      }
    } else {
      yield* this._modelInfoEvents(false, ctx.modelParameters);
    }

    incrementSessionTurnCount();
    todoContinuationService.toolActivityCount = 0;
    todoContinuationService.toolCallReminderLevel = 'none';

    return request;
  }

  private async *_checkSessionLimits(
    ctx: StreamContext,
  ): AsyncGenerator<ServerAgentStreamEvent, Turn | undefined> {
    const { config, getSessionTurnCount } = this.deps;

    if (
      config.getMaxSessionTurns() > 0 &&
      getSessionTurnCount() > config.getMaxSessionTurns()
    ) {
      yield { type: AgentEventType.MaxSessionTurns };
      yield* this._fireAfterHookAndEmitClearContext(ctx);
      return this._createTurn(
        ctx.prompt_id,
        ctx.recordingExecution,
        ctx.modelParameters,
      );
    }

    if (Math.min(ctx.turns, MAX_TURNS) === 0) {
      yield* this._fireAfterHookAndEmitClearContext(ctx);
      return this._createTurn(
        ctx.prompt_id,
        ctx.recordingExecution,
        ctx.modelParameters,
      );
    }
    return undefined;
  }

  /**
   * Pending-tool-call detection on neutral blocks (P15).
   *
   * @plan:PLAN-20260707-AGENTNEUTRAL.P15
   * @requirement:REQ-005.4
   */
  private async _injectIdeContext(): Promise<void> {
    const { ideContextTracker, getChat, getHistory } = this.deps;
    const history = await getHistory();
    const lastMessage =
      history.length > 0 ? history[history.length - 1] : undefined;
    const lastIContent = lastMessage;
    const hasPendingToolCall =
      !!lastIContent &&
      lastIContent.speaker === 'ai' &&
      lastIContent.blocks.some((b) => b.type === 'tool_call');

    if (ideContextTracker.isEnabled() && !hasPendingToolCall) {
      const { contextParts, newIdeContext } = ideContextTracker.getContextParts(
        history.length === 0,
      );
      if (contextParts.length > 0) {
        getChat().addHistory(
          iContentFromBlocks(
            [{ type: 'text', text: contextParts.join('\n') }],
            'human',
          ),
        );
      }
      ideContextTracker.recordSentContext(newIdeContext);
    }
  }

  private async *_runRetryLoop(
    initialRequest: AgentMessageInput,
    signal: AbortSignal,
    ctx: StreamContext,
  ): AsyncGenerator<ServerAgentStreamEvent, Turn> {
    const { todoContinuationService, complexityAnalyzer, getSessionTurnCount } =
      this.deps;

    let baseRequest: AgentMessageInput =
      iContentFromAgentMessageInput(initialRequest);
    let retryCount = 0;
    let lastTurn: Turn | undefined;
    let hadToolCallsThisTurn = false;

    while (retryCount < MAX_RETRIES) {
      let iterRequest: AgentMessageInput = iContentFromAgentMessageInput(
        baseRequest,
      ).map((content) => ({
        ...content,
        blocks: [...content.blocks],
      }));

      if (retryCount === 0) {
        const analyzed = applyComplexityAnalysis(
          iterRequest,
          todoContinuationService,
          complexityAnalyzer,
          getSessionTurnCount,
        );
        iterRequest = analyzed.request;
        baseRequest = analyzed.baseRequest;
      } else {
        todoContinuationService.consecutiveComplexTurns = 0;
      }

      iterRequest =
        await todoContinuationService.applyPendingReminder(iterRequest);

      const turn = this._createTurn(
        ctx.prompt_id,
        ctx.recordingExecution,
        ctx.modelParameters,
      );
      lastTurn = turn;

      ctx.attemptBoundary.beginAttempt();
      const iterResult: IterationResult = yield* this._processStreamIteration(
        iterRequest,
        signal,
        turn,
        ctx,
        hadToolCallsThisTurn,
        initialRequest,
      );
      if (iterResult.earlyReturn) return turn;
      ctx.attemptBoundary.endAttempt();
      hadToolCallsThisTurn = iterResult.hadToolCallsThisTurn;

      const postTurnResult: PostTurnResult = yield* this._evaluatePostTurn(
        iterResult,
        retryCount,
        ctx,
      );
      if (postTurnResult.done) return turn;
      if (postTurnResult.newBaseRequest !== undefined) {
        baseRequest = postTurnResult.newBaseRequest;
      }
      retryCount = postTurnResult.retryCount;
    }

    yield* this._fireAfterHookAndEmitClearContext(ctx);
    return lastTurn!;
  }

  private async *_processStreamIteration(
    iterRequest: AgentMessageInput,
    signal: AbortSignal,
    turn: Turn,
    ctx: StreamContext,
    hadToolCallsPrior: boolean,
    initialRequest: AgentMessageInput,
  ): AsyncGenerator<ServerAgentStreamEvent, IterationResult> {
    const { loopDetector, todoContinuationService } = this.deps;
    if (await loopDetector.turnStarted(signal)) {
      yield { type: AgentEventType.LoopDetected };
      yield* this._fireAfterHookAndEmitClearContext(ctx);
      return earlyIterResult(hadToolCallsPrior);
    }
    const rollback = createAttemptRollbackContext(
      ctx,
      hadToolCallsPrior,
      loopDetector,
      todoContinuationService,
    );
    const { state, deferredEvents } = rollback;
    let finishedOutcome: ServerFinishedOutcome | undefined;
    const events = applyRetryAwareLoopDetection(
      turn.run(iterRequest, signal, ctx.modelParameters),
      loopDetector,
    );
    for await (const { event, loopDetected: eventLoopDetected } of events) {
      if (eventLoopDetected) {
        yield { type: AgentEventType.LoopDetected };
        yield* this._fireAfterHookAndEmitClearContext(ctx);
        return earlyIterResult(state.hadToolCallsThisTurn, {
          hadThinking: state.hadThinking,
          hadContent: state.hadContent,
          deferredEvents,
          outcome: finishedOutcome,
        });
      }

      todoContinuationService.recordModelActivity(event);

      if (event.type === AgentEventType.Retry) {
        discardAbandonedAttempt(rollback);
        ctx.attemptBoundary.discardAttempt();
        yield event;
        this.deps.updateTelemetryTokenCount();
        continue;
      }

      if (event.type === AgentEventType.Finished && event.value.outcome)
        finishedOutcome = event.value.outcome;
      const boundary = recordStreamEvent(
        event,
        state,
        ctx,
        todoContinuationService,
        () => this.deps.getSessionTurnCount(),
      );
      if (boundary !== undefined) yield boundary;

      if (todoContinuationService.shouldDeferStreamEvent(event)) {
        deferredEvents.push(event);
      } else if (event.type !== AgentEventType.Error) {
        yield event;
      }
      this.deps.updateTelemetryTokenCount();

      const terminalResult = yield* handleTerminalEvent(
        this.deps,
        event,
        signal,
        ctx,
        deferredEvents,
        state,
        initialRequest,
      );
      if (terminalResult) return terminalResult;
    }

    return completedIterationResult(
      loopDetector,
      state,
      deferredEvents,
      finishedOutcome,
    );
  }

  private async *_evaluatePostTurn(
    iter: IterationResult,
    retryCount: number,
    ctx: StreamContext,
  ): AsyncGenerator<ServerAgentStreamEvent, PostTurnResult> {
    if (iter.refused === true) {
      return yield* finishWithRefusal(this.deps, iter.deferredEvents, ctx);
    }

    // Loop-nudge delivery (issue #4155): the detector owes the prompt a
    // nudge as the next end-of-context user message. This preempts every
    // other continuation path — the whole point is that the model changes
    // approach now, and the retry loop bounds the delivery like the other
    // recoveries.
    //
    // The capture site above owns the invariant: loopNudgeText is only
    // produced when the attempt neither called tools nor was cancelled, so
    // no second guard belongs here — a tool-calling turn commits an AI
    // message with tool_call blocks to history, and a user message on top
    // of unanswered tool_call blocks is rejected by most providers.
    if (iter.loopNudgeText !== undefined) {
      const newRetry = retryCount + 1;
      if (newRetry >= MAX_RETRIES) {
        this.deps.logger.debug(
          () =>
            `[stream:loop-nudge] max retries reached; ending turn without nudge`,
        );
        for (const d of iter.deferredEvents) yield d;
        return { done: true, retryCount: newRetry, newBaseRequest: undefined };
      }
      this.deps.logger.debug(
        () =>
          `[stream:loop-nudge] delivering sequence-loop nudge; retry=${newRetry}/${MAX_RETRIES}`,
      );
      for (const d of visibleDeferredEvents(iter.deferredEvents)) yield d;
      return {
        done: false,
        retryCount: newRetry,
        newBaseRequest: [{ type: 'text', text: iter.loopNudgeText }],
      };
    }

    if (iter.hadToolCallsThisTurn) {
      return yield* this._finishWithToolCalls(iter.deferredEvents, ctx);
    }

    const hadVisible = iter.outcome?.hadVisibleOutput ?? iter.hadContent;
    const hadThinking = iter.outcome?.hadThinking ?? iter.hadThinking;

    if (hadThinking && !hadVisible) {
      const newRetry = retryCount + 1;
      this.deps.logger.debug(
        () =>
          `[stream:thinking-only] detected thinking-only turn; retry=${newRetry}/${MAX_RETRIES}`,
      );
      if (newRetry >= MAX_RETRIES) {
        this.deps.logger.debug(
          () =>
            `[stream:thinking-only] max retries reached; ending turn without user-visible error`,
        );
        for (const d of iter.deferredEvents) yield d;
        return { done: true, retryCount: newRetry, newBaseRequest: undefined };
      }
      for (const d of visibleDeferredEvents(iter.deferredEvents)) yield d;
      return {
        done: false,
        retryCount: newRetry,
        newBaseRequest: [{ type: 'text', text: CONTINUE_REQUEST_TEXT }],
      };
    }

    return yield* this._evaluateTodoContinuation(iter, retryCount, ctx);
  }

  private async *_evaluateTodoContinuation(
    iter: IterationResult,
    retryCount: number,
    ctx: StreamContext,
  ): AsyncGenerator<ServerAgentStreamEvent, PostTurnResult> {
    const { todoContinuationService, sendMessageStream } = this.deps;
    const getBoundedTurns = () => Math.min(ctx.turns, MAX_TURNS);

    const reminderState =
      await todoContinuationService.getTodoReminderForCurrentState();
    const latestSnapshot = reminderState.todos;
    const activeTodos = reminderState.activeTodos;

    const todosStillPending = activeTodos.length > 0;
    const hasPendingReminder =
      todoContinuationService.toolCallReminderLevel !== 'none';

    if (!todosStillPending && !hasPendingReminder) {
      for (const d of iter.deferredEvents) yield d;
      resetTodoState(todoContinuationService, latestSnapshot);
      const afterOut = yield* this._fireAfterHookAndEmitClearContext(ctx);
      yield* sendAfterAgentDecision(
        sendMessageStream,
        ctx,
        afterOut,
        getBoundedTurns(),
      );
      return { done: true, retryCount, newBaseRequest: undefined };
    }

    const newRetry = retryCount + 1;
    if (newRetry >= MAX_RETRIES) {
      for (const d of iter.deferredEvents) yield d;
      resetTodoState(todoContinuationService, latestSnapshot);
      yield* this._fireAfterHookAndEmitClearContext(ctx);
      return { done: true, retryCount: newRetry, newBaseRequest: undefined };
    }

    if (!hasPendingReminder) {
      const newBase = await buildFollowUpRequest(
        todoContinuationService,
        latestSnapshot,
        activeTodos,
      );
      if (newBase === undefined) {
        return { done: true, retryCount: newRetry, newBaseRequest: undefined };
      }
      return { done: false, retryCount: newRetry, newBaseRequest: newBase };
    }

    todoContinuationService.lastTodoSnapshot = latestSnapshot;
    return {
      done: false,
      retryCount: newRetry,
      newBaseRequest: [{ type: 'text', text: CONTINUE_REQUEST_TEXT }],
    };
  }

  private async *_finishWithToolCalls(
    deferredEvents: ServerAgentStreamEvent[],
    ctx: StreamContext,
  ): AsyncGenerator<ServerAgentStreamEvent, PostTurnResult> {
    const { todoContinuationService, sendMessageStream } = this.deps;
    const getBoundedTurns = () => Math.min(ctx.turns, MAX_TURNS);

    this.deps.logger.debug(
      () => `[stream:orchestrator] finishing turn after tool-call path`,
      {
        deferredEventCount: deferredEvents.length,
      },
    );

    const reminderState =
      await todoContinuationService.getTodoReminderForCurrentState();
    for (const d of deferredEvents) yield d;
    todoContinuationService.lastTodoSnapshot = reminderState.todos;
    todoContinuationService.toolCallReminderLevel = 'none';
    todoContinuationService.toolActivityCount = 0;

    const afterOut = yield* this._fireAfterHookAndEmitClearContext(ctx);
    yield* sendAfterAgentDecision(
      sendMessageStream,
      ctx,
      afterOut,
      getBoundedTurns(),
    );

    return { done: true, retryCount: 0, newBaseRequest: undefined };
  }

  private _buildModelInfo(
    modelParameters?: AdmittedModelParameters,
  ): ModelInfo {
    const route = modelParameters?.route;
    const identity = route
      ? { providerName: route.provider.name, model: route.model }
      : this.deps.getEffectiveModelIdentity();
    return buildModelInfo(identity, route?.profileName ?? null);
  }

  private *_modelInfoEvents(
    force: boolean,
    modelParameters?: AdmittedModelParameters,
  ): Generator<ServerAgentStreamEvent> {
    const info = this._buildModelInfo(modelParameters);
    const key = modelIdentityKey(info);
    if (!force && key === this.#lastModelIdentity) return;
    this.#lastModelIdentity = key;
    yield { type: AgentEventType.ModelInfo, value: info };
  }

  /**
   * If the AfterAgent hook requested context clearing, emit an
   * AgentExecutionStopped event with contextCleared=true so the UI can react.
   * Returns the hook output for further caller checks.
   */
  private async *_fireAfterHookAndEmitClearContext(
    ctx: StreamContext,
  ): AsyncGenerator<ServerAgentStreamEvent, AfterAgentHookOutput | undefined> {
    return yield* emitAfterAgentContextClear(this.deps.agentHookManager, ctx);
  }
}
