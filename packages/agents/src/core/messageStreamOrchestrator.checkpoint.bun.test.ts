import { Config as HostConfig } from '@vybestack/llxprt-code-core/config/config.js';
import { SettingsService } from '@vybestack/llxprt-code-settings';
import { createSessionPolicyFixture } from './__tests__/session-policy-fixture.js';
/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Behavioral tests for the unified attempt checkpoint in
 * MessageStreamOrchestrator (issue #3048 review findings 2, 3, 4).
 *
 * These tests exercise the REAL LoopDetectionService and REAL
 * TodoContinuationService through the orchestrator's public `execute` loop, and
 * prove that Retry restores attempt-mutable detector/task-list state and
 * preserves response text contributed by earlier successful internal-loop
 * iterations.
 *
 * @requirement REQ-3048-007 (review findings 2, 3, 4)
 */

import { describe, it, expect, vi, onTestFinished } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentMessageInput } from '@vybestack/llxprt-code-core/llm-types/index.js';
import type {
  ServerAgentStreamEvent,
  ServerFinishedOutcome,
  ThoughtSummary,
  ToolCallRequestInfo,
} from './turn.js';
import { AgentEventType, DEFAULT_AGENT_ID, Turn } from './turn.js';
import { ChatSession } from './chatSession.js';
import { chatSessionPorts } from './chatSessionPorts.js';
import { createAgentRuntimeState } from '@vybestack/llxprt-code-core/runtime/AgentRuntimeState.js';
import { createAgentRuntimeContext } from '@vybestack/llxprt-code-core/runtime/createAgentRuntimeContext.js';
import { createProviderRuntimeContext } from '@vybestack/llxprt-code-core/runtime/providerRuntimeContext.js';
import { createProviderAdapterFromManager } from '@vybestack/llxprt-code-core/runtime/runtimeAdapters.js';
import type { RuntimeProvider } from '@vybestack/llxprt-code-core/runtime/contracts/RuntimeProvider.js';
import type { RuntimeGenerateChatOptions } from '@vybestack/llxprt-code-core/runtime/contracts/RuntimeProviderChat.js';
import { HistoryService } from '@vybestack/llxprt-code-core/services/history/HistoryService.js';
import type { IContent } from '@vybestack/llxprt-code-core/services/history/IContent.js';
import { TestRuntimeProviderManager } from '../test-utils/runtimeProviderManager.js';
import type { Config } from '@vybestack/llxprt-code-core/config/config.js';
import type { DebugLogger } from '@vybestack/llxprt-code-core/debug/index.js';
import type { ComplexityAnalyzer } from '@vybestack/llxprt-code-core/services/complexity-analyzer.js';
import { LoopDetectionService } from '@vybestack/llxprt-code-core/services/loopDetectionService.js';
import { TodoContinuationService } from './TodoContinuationService.js';
import { TodoReminderService } from '@vybestack/llxprt-code-core/services/todo-reminder-service.js';
import { LocalTodoStore, type Todo } from '@vybestack/llxprt-code-tools';

import {
  MessageStreamOrchestrator,
  type MessageStreamDeps,
} from './MessageStreamOrchestrator.js';

const SESSION_ID = 'test-session';

function createTodoDataDir(): string {
  const dataDir = mkdtempSync(join(tmpdir(), 'llxprt-checkpoint-todos-'));
  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
  return dataDir;
}

// --- scripted event constructors ---

function content(text: string): ServerAgentStreamEvent {
  return { type: AgentEventType.Content, value: text };
}

function retryEvent(): ServerAgentStreamEvent {
  return { type: AgentEventType.Retry };
}

function thoughtEvent(): ServerAgentStreamEvent {
  const value: ThoughtSummary = {
    subject: 'planning',
    description: 'reasoning',
  };
  return { type: AgentEventType.Thought, value };
}

function finishedEvent(
  outcome?: Partial<ServerFinishedOutcome>,
): ServerAgentStreamEvent {
  const full: ServerFinishedOutcome = {
    hadVisibleOutput: outcome?.hadVisibleOutput ?? true,
    hadThinking: outcome?.hadThinking ?? false,
    hadToolCalls: outcome?.hadToolCalls ?? false,
  };
  return {
    type: AgentEventType.Finished,
    value: { reason: 'stop', outcome: full },
  };
}

function toolCallRequest(callId: string): ServerAgentStreamEvent {
  const value: ToolCallRequestInfo = {
    callId,
    name: 'read_file',
    args: { file_path: '/tmp/x' },
    isClientInitiated: false,
    prompt_id: 'prompt-1',
  };
  return { type: AgentEventType.ToolCallRequest, value };
}

function todoWriteRequest(
  callId: string,
  todos: readonly Todo[],
): ServerAgentStreamEvent {
  const value: ToolCallRequestInfo = {
    callId,
    name: 'todo_write',
    args: { todos: [...todos] },
    isClientInitiated: false,
    prompt_id: 'prompt-1',
  };
  return { type: AgentEventType.ToolCallRequest, value };
}

function streamFrom(
  events: readonly ServerAgentStreamEvent[],
): AsyncGenerator<ServerAgentStreamEvent> {
  return (async function* (): AsyncGenerator<ServerAgentStreamEvent> {
    for (const e of events) yield e;
  })();
}

// --- real service construction ---

function makeLoopConfig(
  toolCallThreshold: number,
  maxTurnsPerPrompt?: number,
): Config {
  return {
    getEphemeralSetting: (key: string) => {
      if (key === 'toolCallLoopThreshold') return toolCallThreshold;
      if (key === 'maxTurnsPerPrompt' && maxTurnsPerPrompt !== undefined)
        return maxTurnsPerPrompt;
      return undefined;
    },
    getMaxSessionTurns: () => 100,
    getIdeMode: () => false,
    getContinueOnFailedApiCall: () => false,
    getSettingsService: () => ({
      getCurrentProfileName: () => null,
      get: () => undefined,
    }),
    getSessionId: () => SESSION_ID,
  } as unknown as Config;
}

function makeRealLoopDetector(
  threshold: number,
  maxTurnsPerPrompt?: number,
): LoopDetectionService {
  const policy = createSessionPolicyFixture(
    createFixtureSettings({
      toolCallLoopThreshold: threshold,
      maxTurnsPerPrompt,
    }),
  );
  const config = new HostConfig({
    sessionId: 'checkpoint-fixture',
    targetDir: process.cwd(),
    cwd: process.cwd(),
    model: 'test-model',
    debugMode: false,
    telemetry: { enabled: false },
  });
  policy.owner.bindTelemetry(config);
  return new LoopDetectionService(
    config,
    policy.readLoopDetectionPolicy,
    () => policy.owner.telemetry,
  );
}

function makeRealTodoContinuationService(
  dataDir = createTodoDataDir(),
): TodoContinuationService {
  return new TodoContinuationService({
    config: makeLoopConfig(50),
    todoReminderService: new TodoReminderService(),
    complexitySuggestionCooldown: 300000,
    todoDataDirResolver: () => dataDir,
  });
}

interface HarnessOptions {
  loopDetector?: LoopDetectionService;
  todoContinuationService?: TodoContinuationService;
  complexity?: {
    isComplex?: boolean;
    shouldSuggestTodos?: boolean;
  };
}

interface Harness {
  orchestrator: MessageStreamOrchestrator;
  afterAgentTexts: string[];
}

function buildHarness(
  options: HarnessOptions & {
    streams: ReadonlyArray<readonly ServerAgentStreamEvent[]>;
  },
): Harness {
  const mockChat = {
    addHistory: vi.fn(),
    getHistory: vi.fn().mockReturnValue([]),
    getContextLimit: vi.fn().mockReturnValue(1_000_000),
  };
  let turnIndex = 0;
  const run = vi.spyOn(Turn.prototype, 'run').mockImplementation(() => {
    const events = options.streams.at(turnIndex++);
    if (events === undefined) throw new Error('Unexpected checkpoint turn');
    return streamFrom(events);
  });
  onTestFinished(() => run.mockRestore());
  return buildOrchestratorHarness(mockChat as unknown as ChatSession, options);
}

function buildOrchestratorHarness(
  chat: ChatSession,
  options: HarnessOptions,
): Harness {
  const afterAgentTexts: string[] = [];
  const deps: MessageStreamDeps = {
    config: makeLoopConfig(50),
    getChat: () => chat,
    logger: {
      debug: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
    } as unknown as DebugLogger,
    loopDetector: options.loopDetector ?? makeRealLoopDetector(50),
    todoContinuationService:
      options.todoContinuationService ?? makeRealTodoContinuationService(),
    ideContextTracker: {
      isEnabled: () => false,
      getContextParts: vi.fn().mockReturnValue({
        contextParts: [],
        newIdeContext: undefined,
      }),
      recordSentContext: vi.fn(),
    } as unknown as MessageStreamDeps['ideContextTracker'],
    agentHookManager: {
      cleanupOldHookState: vi.fn(),
      fireBeforeAgentHookSafe: vi.fn().mockResolvedValue(undefined),
      fireAfterAgentHookSafe: vi.fn(
        (_id: string, _promptText: string, responseText: string) => {
          afterAgentTexts.push(responseText);
          return Promise.resolve(undefined);
        },
      ),
    } as unknown as MessageStreamDeps['agentHookManager'],
    getEffectiveModelIdentity: () => ({
      providerName: 'openai',
      model: 'gpt-4',
    }),
    getHistory: () => Promise.resolve(chat.getHistory()),
    getSessionTurnCount: vi.fn().mockReturnValue(1),
    incrementSessionTurnCount: vi.fn(),
    lazyInitialize: vi.fn().mockResolvedValue(undefined),
    startChat: () => Promise.resolve(chat),
    getPreviousHistory: vi.fn().mockReturnValue(undefined),
    setChat: vi.fn(),
    hasChat: vi.fn().mockReturnValue(true),
    complexityAnalyzer: {
      analyzeComplexity: vi.fn().mockReturnValue({
        complexityScore: 0.1,
        isComplex: options.complexity?.isComplex ?? false,
        detectedTasks: [],
        sequentialIndicators: [],
        questionCount: 0,
        shouldSuggestTodos: options.complexity?.shouldSuggestTodos ?? false,
      }),
    } as unknown as ComplexityAnalyzer,
    getLastPromptId: () => undefined,
    setLastPromptId: vi.fn(),
    resetCurrentSequenceModel: vi.fn(),
    updateTelemetryTokenCount: vi.fn(),
    sendMessageStream: vi.fn(
      async function* (): AsyncGenerator<ServerAgentStreamEvent> {
        /* empty recovery stream */
      },
    ),
  };

  return {
    orchestrator: new MessageStreamOrchestrator(deps),
    afterAgentTexts,
  };
}

async function drain(
  orchestrator: MessageStreamOrchestrator,
  request: AgentMessageInput = [{ text: 'hi' }],
): Promise<ServerAgentStreamEvent[]> {
  const events: ServerAgentStreamEvent[] = [];
  for await (const event of orchestrator.execute(
    request,
    new AbortController().signal,
    'prompt-1',
    1,
    false,
  )) {
    events.push(event);
  }
  return events;
}

const VISIBLE = (
  overrides: Partial<ServerFinishedOutcome> = {},
): ServerFinishedOutcome => ({
  hadVisibleOutput: true,
  hadThinking: false,
  hadToolCalls: false,
  ...overrides,
});

describe('MessageStreamOrchestrator — attempt checkpoint rollback (issue #3048 review)', () => {
  // ----- Finding 2: loop detection transactional rollback -----

  describe('loop detection rollback (finding 2)', () => {
    /**
     * @requirement REQ-3048-007
     * @given a real LoopDetectionService with toolCallLoopThreshold=2.
     * @when an abandoned tool A is fed, then a transport Retry, then a
     *   replacement tool A (same signature).
     * @then the replacement tool A is forwarded (not rejected as a loop),
     *   because the abandoned attempt's detector state was rolled back.
     */
    it('forwards the replacement tool call after an abandoned identical one (threshold 2)', async () => {
      const { loopDetected, forwardedToolCalls } =
        await observeForwardsTheReplacementToolCallAfterAnAbandonedIdenticalOneThreshold2();
      expect(loopDetected).toBe(false);
      expect(forwardedToolCalls).toHaveLength(1);
    });

    const observeForwardsTheReplacementToolCallAfterAnAbandonedIdenticalOneThreshold2 =
      async () => {
        const loopDetector = makeRealLoopDetector(2);
        const { orchestrator } = buildHarness({
          loopDetector,
          streams: [
            [
              toolCallRequest('abandoned-a'),
              retryEvent(),
              toolCallRequest('replacement-a'),
              finishedEvent(VISIBLE()),
            ],
          ],
        });

        const events = await drain(orchestrator);

        const loopDetected = events.some(
          (e) => e.type === AgentEventType.LoopDetected,
        );

        const forwardedToolCalls = events.filter(
          (event) =>
            event.type === AgentEventType.ToolCallRequest &&
            event.value.callId === 'replacement-a',
        );

        return { loopDetected, forwardedToolCalls };
      };

    /**
     * @requirement REQ-3048-007
     * @given two identical tool calls in an abandoned attempt reach the detector
     *   threshold immediately before the transport Retry signal.
     * @when the replacement attempt emits the same tool once.
     * @then the pending loop verdict is discarded with the abandoned attempt and
     *   the replacement call is forwarded.
     */
    it('discards a loop verdict reached by the abandoned attempt before retry', async () => {
      const rollbackResult =
        await observeDiscardsALoopVerdictReachedByTheAbandonedAttemptBeforeRetry();
      expect(rollbackResult).toStrictEqual({
        loopDetected: false,
        replacementCallForwarded: true,
      });
    });

    const observeDiscardsALoopVerdictReachedByTheAbandonedAttemptBeforeRetry =
      async () => {
        const loopDetector = makeRealLoopDetector(2);
        const { orchestrator } = buildHarness({
          loopDetector,
          streams: [
            [
              toolCallRequest('abandoned-a-1'),
              toolCallRequest('abandoned-a-2'),
              retryEvent(),
              toolCallRequest('replacement-a'),
              finishedEvent(VISIBLE()),
            ],
          ],
        });

        const events = await drain(orchestrator);
        const loopDetected = events.some(
          (event) => event.type === AgentEventType.LoopDetected,
        );
        const replacementCallForwarded = events.some(
          (event) =>
            event.type === AgentEventType.ToolCallRequest &&
            event.value.callId === 'replacement-a',
        );

        return { loopDetected, replacementCallForwarded };
      };

    /**
     * @requirement REQ-3048-007
     * @given threshold 2 and the SAME detector without rollback wiring would
     *   flag the second identical tool call as a loop. This fence proves the
     *   detector still catches a genuine repeated tool call within ONE attempt.
     */
    it('still detects a genuine repeated tool call within a single attempt', async () => {
      const loopDetector = makeRealLoopDetector(2);
      const { orchestrator } = buildHarness({
        loopDetector,
        streams: [
          [
            toolCallRequest('first'),
            toolCallRequest('second'), // same signature -> 2nd -> loop
            finishedEvent(VISIBLE()),
          ],
        ],
      });

      const events = await drain(orchestrator);

      expect(events.some((e) => e.type === AgentEventType.LoopDetected)).toBe(
        true,
      );
    });

    /**
     * @requirement REQ-3048-007
     * @scenario content detector rollback: abandoned content must not
     *   contaminate the content-chanting detector for the replacement attempt.
     */
    it('rolls back content detector state on retry', async () => {
      const loopDetector = makeRealLoopDetector(50);
      const repeatedChunk = 'A'.repeat(50);
      // Abandoned attempt emits the chunk once; replacement attempt emits it
      // only once more. Without rollback, the abandoned chunk persists in the
      // history and the second chunk could look like a repeat.
      const { orchestrator } = buildHarness({
        loopDetector,
        streams: [
          [
            content(repeatedChunk),
            retryEvent(),
            content(repeatedChunk),
            finishedEvent(VISIBLE()),
          ],
        ],
      });

      const events = await drain(orchestrator);
      expect(events.some((e) => e.type === AgentEventType.LoopDetected)).toBe(
        false,
      );
    });
  });

  // ----- Finding 3: earlier successful internal-loop response preservation -----

  describe('response text preservation across internal iterations (finding 3)', () => {
    /**
     * @requirement REQ-3048-007
     * @given an earlier internal-loop iteration contributes text, then the loop
     *   continues; a later iteration emits abandoned text, then Retry, then
     *   replacement text.
     * @when the AfterAgent hook fires for the completed turn.
     * @then its responseText is earlier + replacement text, excluding the
     *   abandoned text.
     */
    it('preserves earlier iteration text and excludes abandoned text on AfterAgent', async () => {
      const { orchestrator, afterAgentTexts } = buildHarness({
        // Iteration 1: contributes "earlier " but is classified thinking-only
        // (Finished outcome hadVisibleOutput:false, hadThinking:true), so the
        // internal loop continues without firing AfterAgent.
        streams: [
          [
            content('earlier '),
            thoughtEvent(),
            finishedEvent({ hadVisibleOutput: false, hadThinking: true }),
          ],
          // Iteration 2: abandoned text, then transport Retry, then replacement.
          [
            content('abandoned '),
            retryEvent(),
            content('replacement'),
            finishedEvent(VISIBLE()),
          ],
        ],
      });

      await drain(orchestrator);

      expect(afterAgentTexts).toHaveLength(1);
      expect(afterAgentTexts[0]).toBe('earlier replacement');
    });
  });

  // ----- Finding 4: TodoContinuationService transactional rollback -----

  describe('task-list continuation rollback (finding 4)', () => {
    /**
     * @requirement REQ-3048-007
     * @given a real TodoContinuationService whose complexity analysis has
     *   incremented consecutiveComplexTurns to 1 at stream-iteration entry.
     * @when an abandoned task-list write resets consecutiveComplexTurns,
     *   then Retry occurs and the replacement produces no task-list call.
     * @then consecutiveComplexTurns is restored to its pre-attempt value (1),
     *   not left at the abandoned attempt's 0.
     */
    it('restores consecutiveComplexTurns after an abandoned todo_write on retry', async () => {
      const todoContinuationService = makeRealTodoContinuationService();
      // Enable complexity tracking so the entry value is non-zero.
      todoContinuationService.updateTodoToolAvailabilityFromDeclarations([
        { name: 'todo_write' },
        { name: 'todo_read' },
      ]);

      const { orchestrator } = buildHarness({
        todoContinuationService,
        complexity: { isComplex: true, shouldSuggestTodos: true },
        streams: [
          [
            todoWriteRequest('abandoned-todo', [
              { id: 'abandoned', content: 'abandoned task', status: 'pending' },
            ]),
            retryEvent(),
            finishedEvent(VISIBLE()),
          ],
        ],
      });

      await drain(orchestrator);

      // processComplexityAnalysis incremented this to 1 at entry; the
      // The abandoned task-list write reset the counter; restoration must
      // return it to the value captured at attempt entry.
      expect(todoContinuationService.consecutiveComplexTurns).toBe(1);
    });

    /**
     * @requirement REQ-3048-007
     * @scenario an abandoned task-list write must not leak its snapshot:
     *   restoration retains the snapshot captured at attempt entry.
     */
    it('does not leak the abandoned todo snapshot after rollback', async () => {
      const todoContinuationService = makeRealTodoContinuationService();
      todoContinuationService.lastTodoSnapshot = [
        { id: 'orig', content: 'original task', status: 'in_progress' },
      ];

      const { orchestrator } = buildHarness({
        todoContinuationService,
        streams: [
          [
            todoWriteRequest('abandoned-todo', [
              { id: 'abandoned', content: 'abandoned task', status: 'pending' },
            ]),
            retryEvent(),
            // End without another task-list call so the restored snapshot can
            // be observed without further mutation.
            finishedEvent(VISIBLE()),
          ],
        ],
      });

      await drain(orchestrator);

      expect(
        todoContinuationService.lastTodoSnapshot.some(
          (task) => task.id === 'abandoned',
        ),
      ).toBe(false);
    });

    /**
     * @requirement REQ-3048-007
     * @scenario reminder behavior is unaffected by the rollback: the restored
     *   lastTodoToolTurn keeps escalation logic tied to the prior value.
     */
    it('keeps reminder escalation behavior tied to the restored lastTodoToolTurn', async () => {
      const todoContinuationService = makeRealTodoContinuationService();
      todoContinuationService.consecutiveComplexTurns = 3;
      todoContinuationService.setLastTodoToolTurn(3);

      const snapshot = todoContinuationService.checkpoint();

      // Simulate an abandoned attempt mutating state.
      todoContinuationService.setLastTodoToolTurn(99);
      todoContinuationService.consecutiveComplexTurns = 1;

      todoContinuationService.restore(snapshot);

      // Three turns and three consecutive complex results satisfy the
      // escalation policy after state restoration.
      expect(todoContinuationService.shouldEscalateReminder(6)).toBe(true);
    });
  });

  // ----- Direct checkpoint/restore API contracts -----

  describe('LoopDetectionService checkpoint/restore (direct contract)', () => {
    it('snapshots and restores attempt-mutable tool-call state', () => {
      const loopDetector = makeRealLoopDetector(2);
      const toolA = {
        type: AgentEventType.ToolCallRequest,
        value: { callId: 'a', name: 'read_file', args: { file_path: '/x' } },
      };
      // Checkpoint at entry (before any event), matching the orchestrator.
      const checkpoint = loopDetector.checkpoint();
      // First identical tool call -> count 1 (no loop).
      expect(loopDetector.addAndCheck(toolA)).toBe(false);
      // Second identical -> count 2 -> loop.
      expect(loopDetector.addAndCheck(toolA)).toBe(true);
      // Restore undoes both abandoned calls back to entry state.
      loopDetector.restore(checkpoint);
      // The replacement first call is again count 1 -> no loop.
      expect(loopDetector.addAndCheck(toolA)).toBe(false);
    });

    it('preserves prompt turn counts across checkpoint/restore (maxTurnsPerPrompt=3)', async () => {
      const loopDetector = makeRealLoopDetector(50, 3);
      loopDetector.reset('prompt-X');
      // Two turns accumulate turnsInCurrentPrompt=2 (< 3 threshold).
      await loopDetector.turnStarted(new AbortController().signal);
      await loopDetector.turnStarted(new AbortController().signal);
      const checkpoint = loopDetector.checkpoint();
      // Abandoned attempt mutates attempt-scoped detector state only.
      loopDetector.addAndCheck({
        type: AgentEventType.Content,
        value: 'some content',
      });
      // Restore undoes attempt-scoped mutations but must NOT reset
      // turnsInCurrentPrompt (prompt-scoped, excluded from the snapshot). If
      // restore had cleared it to 0, the next turn would be turn 1 and return
      // false; with correct restore it is turn 3, hitting the threshold.
      loopDetector.restore(checkpoint);
      expect(await loopDetector.turnStarted(new AbortController().signal)).toBe(
        true,
      );
    });

    it('deep-copies content stats so restore removes abandoned content', () => {
      const loopDetector = makeRealLoopDetector(50);
      const unique = 'Unique distinctive paragraph number one. ';
      // Feed enough distinct content to populate the content detector.
      loopDetector.addAndCheck({
        type: AgentEventType.Content,
        value: unique.repeat(2),
      });
      const checkpoint = loopDetector.checkpoint();
      // Abandoned attempt adds different content.
      loopDetector.addAndCheck({
        type: AgentEventType.Content,
        value: 'Completely different abandoned filler content here. ',
      });
      // Restore must wipe the abandoned content so the detector only sees the
      // pre-attempt history going forward.
      loopDetector.restore(checkpoint);
      // Re-feeding the original content does not falsely amplify counts.
      const result = loopDetector.addAndCheck({
        type: AgentEventType.Content,
        value: unique,
      });
      expect(result).toBe(false);
    });
  });

  describe('TodoContinuationService checkpoint/restore (direct contract)', () => {
    it('snapshots and restores all five attempt-local fields', () => {
      const service = makeRealTodoContinuationService();
      service.consecutiveComplexTurns = 3;
      service.setLastTodoToolTurn(4);
      service.lastTodoSnapshot = [
        { id: 'orig', content: 'task', status: 'in_progress' },
      ];
      // recordModelActivity mutates these mid-attempt, so they must survive a
      // transport Retry rollback (MessageStreamOrchestrator records model
      // activity before the Retry signal clears abandoned state).
      service.toolActivityCount = 4;
      service.toolCallReminderLevel = 'base';

      const snapshot = service.checkpoint();

      // Simulate an abandoned attempt mutating every attempt-local field.
      service.consecutiveComplexTurns = 9;
      service.setLastTodoToolTurn(40);
      service.lastTodoSnapshot = [
        { id: 'gone', content: 'x', status: 'pending' },
      ];
      service.toolActivityCount = 99;
      service.toolCallReminderLevel = 'escalated';

      service.restore(snapshot);

      expect(service.consecutiveComplexTurns).toBe(3);
      expect(service.toolActivityCount).toBe(4);
      expect(service.toolCallReminderLevel).toBe('base');
      // Restored cadence and complexity counters satisfy the escalation policy.
      expect(service.shouldEscalateReminder(7)).toBe(true);
      expect(service.lastTodoSnapshot[0]?.id).toBe('orig');
    });

    it('clones the todo snapshot so restore does not alias live state', () => {
      const service = makeRealTodoContinuationService();
      service.lastTodoSnapshot = [
        { id: 'orig', content: 'task', status: 'pending' },
      ];
      const snapshot = service.checkpoint();
      service.lastTodoSnapshot = [
        { id: 'mutated', content: 'other', status: 'pending' },
      ];

      service.restore(snapshot);
      const firstRestore = service.lastTodoSnapshot;
      firstRestore[0] = {
        id: 'tampered',
        content: 'changed',
        status: 'pending',
      };
      service.restore(snapshot);

      expect(service.lastTodoSnapshot[0]?.id).toBe('orig');
    });
  });
});

function createFixtureSettings(
  values: Readonly<Record<string, unknown>>,
): SettingsService {
  const settings = new SettingsService();
  for (const [key, value] of Object.entries(values)) settings.set(key, value);
  return settings;
}

// The provider sees the full conversation, including prior requests. Inspect
// the new human input separately from the history retained by the real chat.
function humanText(contents: readonly IContent[]): string[] {
  return contents.flatMap((item) =>
    item.speaker === 'human'
      ? item.blocks.flatMap((block) =>
          block.type === 'text' ? [block.text] : [],
        )
      : [],
  );
}

function createProviderBackedChat(provider: RuntimeProvider): ChatSession {
  const manager = new TestRuntimeProviderManager();
  manager.registerProvider(provider);
  const state = createAgentRuntimeState({
    runtimeId: 'todo-continuation-test',
    sessionId: SESSION_ID,
    provider: provider.name,
    model: 'gpt-4',
  });
  const policy = createSessionPolicyFixture(undefined, state.runtimeId);
  const runtime = createAgentRuntimeContext({
    state,
    history: new HistoryService(),
    settings: policy.readRuntimeSettings(),
    prepareProviderInvocation: policy.prepareProviderInvocation,
    provider: createProviderAdapterFromManager(manager),
    providerRuntime: createProviderRuntimeContext({
      runtimeId: state.runtimeId,
    }),
    telemetry: {
      logApiRequest: () => {},
      logApiResponse: () => {},
      logApiError: () => {},
    },
    tools: { listToolNames: () => [], getToolMetadata: () => undefined },
  });
  return new ChatSession(
    chatSessionPorts(runtime),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      generateContent: vi.fn(),
      generateContentStream: vi.fn(),
      countTokens: vi.fn(),
      embedContent: vi.fn(),
    },
  );
}

function queueEscalatedReminder(service: TodoContinuationService): void {
  // Turn streams don't emit tool results; feed activity through the service's
  // public input to put a reminder in flight without stubbing its policy.
  for (let index = 0; index < 5; index += 1) {
    service.recordModelActivity({
      type: AgentEventType.ToolCallResponse,
      value: {
        callId: `tool-result-${index}`,
        responseParts: [],
        resultDisplay: undefined,
        error: undefined,
        errorType: undefined,
      },
    });
  }
}

const ORIGINAL_PROMPT = 'Distinctive original user request';
const COMPLEXITY_SUFFIX = 'Use TODO List to organize this effort.';
const ESCALATED_REMINDER = 'You still have unfinished todos';

describe('MessageStreamOrchestrator TODO continuation requests (issue #4147)', () => {
  it.each([
    {
      name: 'ordinary continuation',
      queued: false,
      pauseBeforeDispatch: false,
      expected: 'Update the active todo',
    },
    {
      name: 'queued escalated reminder',
      queued: true,
      pauseBeforeDispatch: false,
      expected: ESCALATED_REMINDER,
    },
    {
      name: 'queued reminder that clears before dispatch',
      queued: true,
      pauseBeforeDispatch: true,
      expected: 'Continue and take the next concrete action now.',
    },
  ])(
    'sends fresh input for $name',
    async ({ queued, pauseBeforeDispatch, expected }) => {
      const dataDir = createTodoDataDir();
      const store = new LocalTodoStore(
        SESSION_ID,
        { dataDir },
        DEFAULT_AGENT_ID,
      );
      const activeTodo: Todo = {
        id: 'todo-1',
        content: 'Finish the active task',
        status: 'in_progress',
      };
      await store.writeTodos([activeTodo]);

      const service = makeRealTodoContinuationService(dataDir);
      service.updateTodoToolAvailabilityFromDeclarations([
        { name: 'todo_write' },
        { name: 'todo_read' },
      ]);
      const requestTexts: string[] = [];
      const chat = createProviderBackedChat({
        name: 'openai',
        getModels: () => Promise.resolve([]),
        async *generateChatCompletion(
          input: RuntimeGenerateChatOptions | IContent[],
        ): AsyncIterableIterator<IContent> {
          const contents = Array.isArray(input) ? input : input.contents;
          requestTexts.push(humanText(contents.slice(-1)).join('\n'));
          if (requestTexts.length === 1) {
            if (queued) queueEscalatedReminder(service);
            if (pauseBeforeDispatch) await store.writePausedState(true);
          } else if (requestTexts.length === 2) {
            // The second request has reached the provider. Settle the task
            // before that reply finishes, so a third turn isn't warranted.
            await store.writeTodos([{ ...activeTodo, status: 'completed' }]);
          } else {
            throw new Error('Unexpected third provider request');
          }
          yield {
            speaker: 'ai',
            blocks: [{ type: 'text', text: 'Checked the task list.' }],
            metadata: { finishReason: 'stop' },
          };
        },
      });
      try {
        const { orchestrator } = buildOrchestratorHarness(chat, {
          todoContinuationService: service,
          complexity: { isComplex: true, shouldSuggestTodos: true },
        });
        await drain(orchestrator, [{ type: 'text', text: ORIGINAL_PROMPT }]);

        expect(requestTexts).toHaveLength(2);
        const [initial, continuation] = requestTexts;
        expect(initial).toContain(ORIGINAL_PROMPT);
        expect(initial).toContain(COMPLEXITY_SUFFIX);
        expect(continuation).toContain(expected);
        expect(continuation).not.toContain(ORIGINAL_PROMPT);
        expect(continuation).not.toContain(COMPLEXITY_SUFFIX);
        expect(continuation.includes(ESCALATED_REMINDER)).toBe(
          queued && !pauseBeforeDispatch,
        );
        expect(
          humanText(chat.getHistory()).filter((text) =>
            text.includes(ORIGINAL_PROMPT),
          ),
        ).toHaveLength(1);
      } finally {
        chat.dispose();
      }
    },
  );
});
