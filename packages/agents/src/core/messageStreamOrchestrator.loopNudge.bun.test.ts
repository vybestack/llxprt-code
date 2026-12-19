/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Behavioral tests for repeating tool-call sequence detection delivery
 * (issue #4155): the first detection nudges the model through the retry
 * loop's follow-up request instead of stopping the run; the second detection
 * in the same prompt stops it; a new user prompt clears the window.
 *
 * These tests exercise the REAL LoopDetectionService through the
 * orchestrator's public `execute` loop with scripted stream events; only
 * Turn.run is mocked as transport infrastructure.
 */

import { describe, it, expect, vi, onTestFinished } from 'bun:test';
import {
  iContentFromAgentMessageInput,
  type AgentMessageInput,
} from '@vybestack/llxprt-code-core/llm-types/index.js';
import type {
  ServerAgentStreamEvent,
  ServerFinishedOutcome,
  ToolCallRequestInfo,
} from './turn.js';
import { AgentEventType } from './turn.js';
import type { ChatSession } from './chatSession.js';
import type { Config } from '@vybestack/llxprt-code-core/config/config.js';
import type { DebugLogger } from '@vybestack/llxprt-code-core/debug/index.js';
import type { ComplexityAnalyzer } from '@vybestack/llxprt-code-core/services/complexity-analyzer.js';
import { Config as HostConfig } from '@vybestack/llxprt-code-core/config/config.js';
import {
  LoopDetectionService,
  type LoopDetectionPolicy,
} from '@vybestack/llxprt-code-core/services/loopDetectionService.js';
import { createSessionPolicyFixture } from './__tests__/session-policy-fixture.js';
import {
  createLoopDetectorStub,
  stubConsumePendingNudge,
} from './__tests__/loop-detector-stub.js';
import { TodoContinuationService } from './TodoContinuationService.js';
import { TodoReminderService } from '@vybestack/llxprt-code-core/services/todo-reminder-service.js';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Scripted transport: Turn.run is the only mocked seam. Following the
// vi.mock pattern of the sibling orchestrator tests (retryDiscard,
// todoPause) keeps the mock an own property on MockTurn, so repeated
// spying in the same process cannot fail on bun's accessor-property
// restriction after a sibling test file replaces the class.
const realTurnJsModule = { ...(await import('./turn.js')) };
const mockTurnRun = vi.fn();

void vi.mock('./turn.js', () => {
  class MockTurn {
    pendingToolCalls: unknown[] = [];
    run = mockTurnRun;
  }
  return {
    ...realTurnJsModule,
    Turn: MockTurn as unknown as typeof realTurnJsModule.Turn,
  };
});

import {
  MessageStreamOrchestrator,
  type MessageStreamDeps,
} from './MessageStreamOrchestrator.js';

const SESSION_ID = 'test-session';

function createTodoDataDir(): string {
  const dataDir = mkdtempSync(join(tmpdir(), 'llxprt-loop-nudge-todos-'));
  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
  return dataDir;
}

// --- scripted event constructors ---

function toolCall(
  callId: string,
  name: string,
  args: Record<string, unknown>,
): ServerAgentStreamEvent {
  const value: ToolCallRequestInfo = {
    callId,
    name,
    args,
    isClientInitiated: false,
    prompt_id: 'prompt-1',
  };
  return { type: AgentEventType.ToolCallRequest, value };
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

function streamFrom(
  events: readonly ServerAgentStreamEvent[],
): AsyncGenerator<ServerAgentStreamEvent> {
  return (async function* (): AsyncGenerator<ServerAgentStreamEvent> {
    for (const e of events) yield e;
  })();
}

// --- real services ---

const VISIBLE = (): ServerFinishedOutcome => ({
  hadVisibleOutput: true,
  hadThinking: false,
  hadToolCalls: false,
});

function makeStubConfig(): Config {
  return {
    getEphemeralSetting: (key: string) => {
      if (key === 'toolCallLoopThreshold') return 50;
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

function makeRealLoopDetector(policy: LoopDetectionPolicy): {
  detector: LoopDetectionService;
  owner: ReturnType<typeof createSessionPolicyFixture>['owner'];
} {
  const fixture = createSessionPolicyFixture();
  for (const [key, value] of Object.entries(policy)) {
    fixture.owner.writeUserParameter(key, value);
  }
  const config = new HostConfig({
    sessionId: 'loop-nudge-fixture',
    targetDir: process.cwd(),
    cwd: process.cwd(),
    model: 'test-model',
    debugMode: false,
    telemetry: { enabled: false },
  });
  fixture.owner.bindTelemetry(config);
  return {
    detector: new LoopDetectionService(
      config,
      fixture.readLoopDetectionPolicy,
      () => fixture.owner.telemetry,
    ),
    owner: fixture.owner,
  };
}

function makeRealTodoContinuationService(
  dataDir = createTodoDataDir(),
): TodoContinuationService {
  return new TodoContinuationService({
    config: makeStubConfig(),
    todoReminderService: new TodoReminderService(),
    complexitySuggestionCooldown: 300000,
    todoDataDirResolver: () => dataDir,
  });
}

interface HarnessOptions {
  loopDetector: LoopDetectionService;
  streams: ReadonlyArray<readonly ServerAgentStreamEvent[]>;
}

interface Harness {
  orchestrator: MessageStreamOrchestrator;
  lastPromptId: { current: string | undefined };
}

function buildHarness(options: HarnessOptions): Harness {
  const mockChat = {
    addHistory: vi.fn(),
    getHistory: vi.fn().mockReturnValue([]),
    getContextLimit: vi.fn().mockReturnValue(1_000_000),
  };
  let turnIndex = 0;
  mockTurnRun.mockReset();
  mockTurnRun.mockImplementation(() => {
    // Indexing instead of .at(): the package tsconfig pins ES2021 lib,
    // which does not declare Array.prototype.at.
    const events =
      turnIndex < options.streams.length
        ? options.streams[turnIndex]
        : undefined;
    turnIndex++;
    if (events === undefined) throw new Error('Unexpected loop-nudge turn');
    return streamFrom(events);
  });

  const lastPromptId: { current: string | undefined } = { current: undefined };
  const deps: MessageStreamDeps = {
    config: makeStubConfig(),
    getChat: () => mockChat as unknown as ChatSession,
    logger: {
      debug: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
    } as unknown as DebugLogger,
    loopDetector: options.loopDetector,
    todoContinuationService: makeRealTodoContinuationService(),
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
      fireAfterAgentHookSafe: vi.fn().mockResolvedValue(undefined),
    } as unknown as MessageStreamDeps['agentHookManager'],
    getEffectiveModelIdentity: () => ({
      providerName: 'openai',
      model: 'gpt-4',
    }),
    getHistory: () => Promise.resolve(mockChat.getHistory()),
    getSessionTurnCount: vi.fn().mockReturnValue(1),
    incrementSessionTurnCount: vi.fn(),
    lazyInitialize: vi.fn().mockResolvedValue(undefined),
    startChat: () => Promise.resolve(mockChat as unknown as ChatSession),
    getPreviousHistory: vi.fn().mockReturnValue(undefined),
    setChat: vi.fn(),
    hasChat: vi.fn().mockReturnValue(true),
    complexityAnalyzer: {
      analyzeComplexity: vi.fn().mockReturnValue({
        complexityScore: 0.1,
        isComplex: false,
        detectedTasks: [],
        sequentialIndicators: [],
        questionCount: 0,
        shouldSuggestTodos: false,
      }),
    } as unknown as ComplexityAnalyzer,
    getLastPromptId: () => lastPromptId.current,
    setLastPromptId: (id: string) => {
      lastPromptId.current = id;
    },
    resetCurrentSequenceModel: vi.fn(),
    updateTelemetryTokenCount: vi.fn(),
    sendMessageStream: vi.fn(
      async function* (): AsyncGenerator<ServerAgentStreamEvent> {
        /* empty recovery stream */
      },
    ),
  };

  return { orchestrator: new MessageStreamOrchestrator(deps), lastPromptId };
}

interface Observed {
  events: ServerAgentStreamEvent[];
  requests: AgentMessageInput[];
}

function textOf(contents: AgentMessageInput): string {
  return iContentFromAgentMessageInput(contents)
    .flatMap((content) => content.blocks)
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('');
}

async function drain(
  orchestrator: MessageStreamOrchestrator,
  promptId: string,
): Promise<Observed> {
  const requests: AgentMessageInput[] = [];
  const events: ServerAgentStreamEvent[] = [];
  for await (const event of orchestrator.execute(
    [{ type: 'text', text: 'do the work' }],
    new AbortController().signal,
    promptId,
    10,
    false,
  )) {
    events.push(event);
  }
  for (const call of mockTurnRun.mock.calls) {
    const [request] = call as [AgentMessageInput];
    requests.push(request);
  }
  return { events, requests };
}

const LAP_OF_FOUR = [
  ['read_file', { file_path: '/a' }],
  ['run_shell_command', { command: 'bun test' }],
  ['replace', { file_path: '/a', old_string: 'x', new_string: 'y' }],
  ['search_file_content', { pattern: 'alpha' }],
] as const;

function lapStream(prefix: string): ServerAgentStreamEvent[] {
  return LAP_OF_FOUR.map(([name, args], index) =>
    toolCall(`${prefix}-${index}`, name, { ...args }),
  );
}

describe('MessageStreamOrchestrator — repeating tool-call sequence nudge (issue #4155)', () => {
  it('nudges on the first detection and stops on the second in the same prompt', async () => {
    const { detector } = makeRealLoopDetector({ toolCallLoopThreshold: -1 });
    const { orchestrator } = buildHarness({
      loopDetector: detector,
      streams: [
        // Prompt turn 1: two full laps. Detection 1 fires at the 8th
        // call, mid tool-calling turn; the nudge cannot ride as a
        // follow-up on top of the committed tool_call blocks, so it
        // stays pending on the detector and the turn finishes through
        // the tool-call path.
        [...lapStream('a'), ...lapStream('b'), finishedEvent(VISIBLE())],
        // Prompt turn 2 (after the tool responses): the model answers
        // with text and no tool calls; the pending nudge is delivered
        // as the next end-of-context user message.
        [finishedEvent(VISIBLE())],
        // Prompt turn 3 (the nudge follow-up): two fresh full laps. The
        // 8th call trips detection 2, whose stop verdict ends the run
        // mid-stream.
        [...lapStream('c'), ...lapStream('d')],
      ],
    });

    const first = await drain(orchestrator, 'prompt-1');
    expect(first.requests).toHaveLength(1);
    expect(
      first.events.some((e) => e.type === AgentEventType.LoopDetected),
    ).toBe(false);
    // The nudge survived the tool-calling turn on the detector.
    expect(detector.checkpoint().nudgeText).toBeDefined();
    const firstToolCalls = first.events.filter(
      (e) => e.type === AgentEventType.ToolCallRequest,
    );
    expect(firstToolCalls).toHaveLength(8);

    const { events, requests } = await drain(orchestrator, 'prompt-1');

    // The second execute adds the text turn and the nudge follow-up; no
    // request rides on top of the committed tool_call blocks.
    expect(requests).toHaveLength(3);
    const nudgeText = textOf(requests[2]);
    expect(nudgeText).toContain('Loop detected');
    expect(nudgeText).toContain('read_file');
    expect(nudgeText).toContain('4-call sequence');

    // Exactly one LoopDetected event, belonging to the second detection.
    const loopDetected = events.filter(
      (e) => e.type === AgentEventType.LoopDetected,
    );
    expect(loopDetected).toHaveLength(1);
    const yieldedToolCalls = events.filter(
      (e) => e.type === AgentEventType.ToolCallRequest,
    );
    // The first 7 calls of the follow-up; the 8th tripping call is
    // deferred pending verdict confirmation and the stream ends without
    // one.
    expect(yieldedToolCalls).toHaveLength(7);
  });

  it('defers a detection nudge produced during a tool-calling turn to the next post-turn evaluation', async () => {
    const { detector } = makeRealLoopDetector({ toolCallLoopThreshold: -1 });
    const { orchestrator } = buildHarness({
      loopDetector: detector,
      streams: [
        // Turn 1: two full laps. Detection 1 fires at the 8th call, mid
        // tool-calling turn, and stays pending on the detector.
        [...lapStream('a'), ...lapStream('b'), finishedEvent(VISIBLE())],
        // Turn 2: another tool-calling turn with no detection; the
        // nudge stays pending.
        [...lapStream('c'), finishedEvent(VISIBLE())],
        // Turn 3: a text-only turn; its post-turn evaluation delivers
        // the pending nudge.
        [finishedEvent(VISIBLE())],
        // Turn 4 (the nudge follow-up): two fresh full laps. Detection 2
        // trips on the 8th call and its stop verdict ends the run
        // mid-stream.
        [...lapStream('d'), ...lapStream('e')],
      ],
    });

    const first = await drain(orchestrator, 'prompt-1');
    expect(first.requests).toHaveLength(1);
    expect(
      first.events.some((e) => e.type === AgentEventType.LoopDetected),
    ).toBe(false);
    expect(detector.checkpoint().nudgeText).toBeDefined();

    // A second tool-calling turn: the nudge is not delivered on top of
    // its tool_call blocks.
    const second = await drain(orchestrator, 'prompt-1');
    expect(second.requests).toHaveLength(2);
    expect(textOf(second.requests[1])).not.toContain('Loop detected');
    expect(detector.checkpoint().nudgeText).toBeDefined();

    // The text-only turn delivers the pending nudge as its follow-up;
    // the follow-up's fresh laps trip detection 2 and stop the run.
    const third = await drain(orchestrator, 'prompt-1');
    expect(third.requests).toHaveLength(4);
    expect(textOf(third.requests[2])).not.toContain('Loop detected');
    const nudgeText = textOf(third.requests[3]);
    expect(nudgeText).toContain('Loop detected');
    expect(nudgeText).toContain('read_file');
    const loopDetected = third.events.filter(
      (e) => e.type === AgentEventType.LoopDetected,
    );
    expect(loopDetected).toHaveLength(1);
  });

  it('does not consume the pending nudge on a cancelled attempt', async () => {
    const detectorStub = createLoopDetectorStub();
    const consumePendingNudge = stubConsumePendingNudge(detectorStub);
    consumePendingNudge.mockReturnValue(
      'Loop detected: the sequence keeps repeating.',
    );
    const { orchestrator } = buildHarness({
      loopDetector: detectorStub,
      streams: [
        // A cancelled attempt: UserCancelled and nothing committable.
        // The nudge must stay pending, not be consumed for a turn that
        // can neither continue nor commit.
        [{ type: AgentEventType.UserCancelled }, finishedEvent(VISIBLE())],
        // The retry loop keeps re-running (the nudge stays owed), each
        // attempt cancelled the same way.
        [{ type: AgentEventType.UserCancelled }, finishedEvent(VISIBLE())],
        [{ type: AgentEventType.UserCancelled }],
        [{ type: AgentEventType.UserCancelled }],
      ],
    });

    await drain(orchestrator, 'prompt-1');

    // The cancelled attempts produced no committable output, so the
    // pending nudge must never be consumed: a later attempt (or prompt)
    // that does complete can still deliver it.
    expect(consumePendingNudge).not.toHaveBeenCalled();
  });

  it('ends the turn without unbounded retries when the nudge keeps being owed', async () => {
    const detectorStub = createLoopDetectorStub();
    stubConsumePendingNudge(detectorStub).mockReturnValue(
      'Loop detected: the sequence keeps repeating.',
    );
    const { orchestrator } = buildHarness({
      loopDetector: detectorStub,
      streams: [
        [finishedEvent(VISIBLE())],
        [finishedEvent(VISIBLE())],
        [finishedEvent(VISIBLE())],
        [finishedEvent(VISIBLE())],
      ],
    });

    const { requests } = await drain(orchestrator, 'prompt-1');

    // The nudge branch bounds the delivery like the other recoveries:
    // retryCount climbs 1, 2 and the turn ends at MAX_RETRIES without a
    // fourth request.
    expect(requests).toHaveLength(3);
  });

  it('clears the sequence window when a new user prompt starts', async () => {
    const { detector } = makeRealLoopDetector({ toolCallLoopThreshold: -1 });
    const { orchestrator, lastPromptId } = buildHarness({
      loopDetector: detector,
      streams: [
        // Prompt 1 ends with lap 1 plus the first lap-2 call: the carried
        // tail is [A,B,C,D,A], one call short of the 10-call window that
        // would trip, so nothing is delivered.
        [
          ...lapStream('a'),
          toolCall('b-0', 'read_file', { file_path: '/a' }),
          finishedEvent(VISIBLE()),
        ],
        // Prompt 2 scripts one lap of calls identical to prompt 1's lap.
        // Without the _preflight reset, the carried tail makes the window
        // [A,B,C,D,A,A,B,C,D,A] on the 5th fresh call: the trailing run at
        // p=5 is 5 >= p, so detection 1 fires mid-turn and the turn would
        // finish through the tool-call path with a nudge pending. With the
        // reset the window starts empty, one lap is never two laps, and
        // the turn ends cleanly.
        [...lapStream('c'), finishedEvent(VISIBLE())],
      ],
    });

    await drain(orchestrator, 'prompt-1');
    expect(lastPromptId.current).toBe('prompt-1');
    const prompt1RunCount = mockTurnRun.mock.calls.length;

    // A second execute with a new prompt id goes through the _preflight
    // reset path; the previously tracked calls must be gone.
    const events: ServerAgentStreamEvent[] = [];
    for await (const event of orchestrator.execute(
      [{ type: 'text', text: 'new task' }],
      new AbortController().signal,
      'prompt-2',
      10,
      false,
    )) {
      events.push(event);
    }
    // Exactly one Turn.run for prompt 2: no detection fired, so no nudge
    // follow-up was injected (a detection would have triggered one).
    expect(mockTurnRun.mock.calls.length - prompt1RunCount).toBe(1);
    expect(events.some((e) => e.type === AgentEventType.LoopDetected)).toBe(
      false,
    );
  });
});
