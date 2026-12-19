import type { RootTelemetry } from '@vybestack/llxprt-code-telemetry';
/**
 * @license
 * Copyright 2025 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { AgentEventType, type ServerAgentStreamEvent } from '../core/turn.js';
import { logLoopDetected } from '../telemetry/loggers.js';
import { LoopDetectedEvent, LoopType } from '../telemetry/types.js';
import type { Config } from '../config/config.js';

const CONTENT_CHUNK_SIZE = 50;
const MAX_HISTORY_LENGTH = 5000;

/** Returns true for space or tab (markdown list/heading separators). */
function isMarkdownWhitespace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '	';
}

// Default threshold values (used when config is undefined)
const DEFAULT_TOOL_CALL_LOOP_THRESHOLD = 50;
const DEFAULT_CONTENT_LOOP_THRESHOLD = 50;
const DEFAULT_TOOL_CALL_CYCLE_WINDOW = 20;
const DEFAULT_TOOL_CALL_CYCLE_MAX_PERIOD = 10;
/** Mirrors the registry validation bound for toolCallCycleWindow. */
const MAX_TOOL_CALL_CYCLE_WINDOW = 1000;
/** Minimum calls in the repeated window (2p) for a period to be significant. */
const MIN_SEQUENCE_WINDOW = 6;

/**
 * A tracked tool call: hash key plus the pre-rendered display fields for
 * the nudge text. Only the capped summary strings are retained, never the
 * raw args, so the window's memory is O(window x small) even for
 * content-bearing tools (replace/write_file carry whole file bodies).
 */
interface TrackedToolCall {
  readonly key: string;
  readonly name: string;
  readonly summary: string;
}

/**
 * Immutable snapshot of the attempt-mutable loop-detection state. The
 * `contentStats` map is deep-copied (each index array cloned) so restoring
 * cannot alias the live detector's arrays.
 */
export interface LoopDetectionSnapshot {
  readonly lastToolCallKey: string | null;
  readonly toolCallRepetitionCount: number;
  readonly cycleCalls: readonly TrackedToolCall[];
  readonly sequenceDetections: number;
  readonly nudgeText: string | undefined;
  readonly streamContentHistory: string;
  readonly contentStats: ReadonlyMap<string, number[]>;
  readonly lastContentIndex: number;
  readonly loopDetected: boolean;
  readonly inCodeBlock: boolean;
}

/** Deep-copies a content-stats map so snapshots and restores do not alias. */
function copyContentStats(
  source: ReadonlyMap<string, readonly number[]>,
): Map<string, number[]> {
  const copy = new Map<string, number[]>();
  for (const [hash, indices] of source) {
    copy.set(hash, [...indices]);
  }
  return copy;
}

/** Clones the cycle-window list so snapshots and restores do not alias. */
function copyCycleCalls(source: readonly TrackedToolCall[]): TrackedToolCall[] {
  return source.map((call) => ({ ...call }));
}

/** True when the last `period` calls all carry one key (period 1 in disguise). */
function isSingleKeyLap(
  calls: readonly TrackedToolCall[],
  period: number,
): boolean {
  const lapTail = calls.slice(calls.length - period);
  return lapTail.every((call) => call.key === lapTail[0].key);
}

/**
 * True when the trailing `period` calls are a repetition of a strictly
 * shorter sub-lap (a composite period). A period-2 alternation A,B
 * detected through p=4 carries the sub-lap A,B; the scan must not trip
 * through such a composite lap, or the period-2 floor would be defeated by
 * its own multiples.
 */
function isSubLapRepetition(
  calls: readonly TrackedToolCall[],
  period: number,
): boolean {
  const lapTail = calls.slice(calls.length - period);
  for (let sub = 1; sub < period; sub++) {
    if (period % sub !== 0) continue;
    const isRepetition = lapTail.every(
      (call, index) => call.key === lapTail[index % sub].key,
    );
    if (isRepetition) return true;
  }
  return false;
}

/**
 * Length of the trailing run of positions where `calls[i].key` equals
 * `calls[i - period].key`. Bounded by the two-lap window `calls.length -
 * period`, so the run stops before the window's first position.
 */
function trailingRunLength(
  calls: readonly TrackedToolCall[],
  period: number,
): number {
  let run = 0;
  while (
    run < calls.length - period &&
    calls[calls.length - 1 - run].key ===
      calls[calls.length - 1 - run - period].key
  ) {
    run++;
  }
  return run;
}

const NUDGE_ARGUMENT_MAX_LENGTH = 80;
const NUDGE_SUMMARY_MAX_LENGTH = 600;

/**
 * Renders one tool-call argument value for the nudge text. Primitives are
 * stringified directly; non-primitives use a compact JSON rendering so an
 * object never degrades to "[object Object]". The cap is applied to the
 * rendered string, so the per-value bound holds on the final text.
 */
function renderNudgeArgumentValue(value: unknown): string {
  const rendered =
    typeof value === 'object' && value !== null
      ? JSON.stringify(value)
      : String(value);
  return truncateForNudge(rendered, NUDGE_ARGUMENT_MAX_LENGTH);
}

/**
 * Renders the argument map of one call as `key=value` pairs. The result is
 * capped, so storing it per tracked call bounds the window's memory.
 */
function renderArgsSummary(args: Record<string, unknown>): string {
  return truncateForNudge(
    Object.entries(args)
      .map(([key, value]) => `${key}=${renderNudgeArgumentValue(value)}`)
      .join(', '),
    NUDGE_SUMMARY_MAX_LENGTH,
  );
}

function truncateForNudge(text: string, maxLength: number): string {
  return text.length <= maxLength ? text : `${text.slice(0, maxLength)}…`;
}

/**
 * Counts non-overlapping occurrences of a literal substring.
 */
function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) {
    return 0;
  }
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count++;
    pos += needle.length;
  }
  return count;
}

/**
 * Checks whether any line in the content, after optional leading whitespace,
 * starts with a markdown table row (`|…|`) or a run of three-or-more table
 * delimiter characters (`|`, `+`, `-`).
 */
function detectMarkdownTable(content: string): boolean {
  const lines = content.split('\n');
  for (const line of lines) {
    const trimmed = line.trimStart();
    if (trimmed.length === 0) {
      continue;
    }
    if (
      trimmed.length >= 2 &&
      trimmed.startsWith('|') &&
      trimmed.endsWith('|')
    ) {
      return true;
    }
    let delimiterCount = 0;
    for (const ch of trimmed) {
      if (ch === '|' || ch === '+' || ch === '-') {
        delimiterCount++;
      } else {
        break;
      }
    }
    if (delimiterCount >= 3) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether any line starts with an unordered list marker (`*`, `-`, `+`
 * followed by whitespace) or an ordered list marker (digits followed by `.`
 * and whitespace).
 */
function detectMarkdownListItem(content: string): boolean {
  const lines = content.split('\n');
  for (const rawLine of lines) {
    const line = rawLine.trimStart();
    if (line.length < 2) {
      continue;
    }
    const first = line[0];
    const second = line[1];
    if (
      (first === '*' || first === '-' || first === '+') &&
      isMarkdownWhitespace(second)
    ) {
      return true;
    }
    // Ordered list: one or more digits, then '.', then whitespace
    let i = 0;
    while (i < line.length && line[i] >= '0' && line[i] <= '9') {
      i++;
    }
    if (
      i > 0 &&
      i + 1 < line.length &&
      line[i] === '.' &&
      isMarkdownWhitespace(line[i + 1])
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether any line starts with one or more `#` characters followed by
 * whitespace (markdown heading).
 */
function detectMarkdownHeading(content: string): boolean {
  const lines = content.split('\n');
  for (const rawLine of lines) {
    const line = rawLine.trimStart();
    let hashCount = 0;
    while (hashCount < line.length && line[hashCount] === '#') {
      hashCount++;
    }
    if (
      hashCount > 0 &&
      hashCount < line.length &&
      isMarkdownWhitespace(line[hashCount])
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether any line starts with `>` followed by whitespace (markdown
 * blockquote).
 */
function detectMarkdownBlockquote(content: string): boolean {
  const lines = content.split('\n');
  for (const rawLine of lines) {
    const line = rawLine.trimStart();
    if (line.length >= 2 && line[0] === '>' && line[1] === ' ') {
      return true;
    }
  }
  return false;
}

/**
 * Service for detecting and preventing infinite loops in AI responses.
 * Monitors tool call repetitions and content sentence repetitions.
 */
export interface LoopDetectionPolicy {
  readonly loopDetectionEnabled?: boolean;
  readonly maxTurnsPerPrompt?: number;
  readonly toolCallLoopThreshold?: number;
  readonly contentLoopThreshold?: number;
  readonly toolCallCycleWindow?: number;
  readonly toolCallCycleMaxPeriod?: number;
  readonly toolCallCycleNudge?: boolean;
}

/**
 * Verdict of a stream-event loop check. `stopRun` ends the run with the
 * existing hard-stop semantics; `nudgeText` carries the end-of-context user
 * message for the first tool-call-sequence detection in a prompt (issue
 * #4155), which does NOT stop the run.
 */
export interface LoopDetectionVerdict {
  readonly loopDetected: boolean;
  readonly stopRun: boolean;
  readonly nudgeText: string | undefined;
}

const NO_DETECTION: LoopDetectionVerdict = {
  loopDetected: false,
  stopRun: false,
  nudgeText: undefined,
};

export class LoopDetectionService {
  private readonly config: Config;
  private promptId = '';

  // Tool call tracking
  private lastToolCallKey: string | null = null;
  private toolCallRepetitionCount: number = 0;
  // Tool-call sequence tracking (issue #4155)
  private cycleCalls: TrackedToolCall[] = [];
  private sequenceDetections = 0;
  private nudgeText: string | undefined;

  // Content streaming tracking
  private streamContentHistory = '';
  private contentStats = new Map<string, number[]>();
  private lastContentIndex = 0;
  private loopDetected = false;
  private inCodeBlock = false;

  // Turn tracking for potential future rule-based checks
  private turnsInCurrentPrompt = 0;

  constructor(
    config: Config,
    private readonly readPolicy: () => LoopDetectionPolicy,
    private readonly readTelemetry: () => RootTelemetry,
  ) {
    this.config = config;
  }

  /** Recursively sorts object keys so argument key order cannot hide a repeat. */
  private sortedJson(value: unknown): string {
    if (Array.isArray(value)) {
      return `[${value.map((item) => this.sortedJson(item)).join(',')}]`;
    }
    if (typeof value === 'object' && value !== null) {
      const entries = Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(
          ([key, item]) => `${JSON.stringify(key)}:${this.sortedJson(item)}`,
        );
      return `{${entries.join(',')}}`;
    }
    // Non-object leaves are primitives JSON always serializes to a string.
    return JSON.stringify(value);
  }

  private getToolCallKey(toolCall: { name: string; args: object }): string {
    const argsString = this.sortedJson(toolCall.args);
    const keyString = `${toolCall.name}:${argsString}`;
    return createHash('sha256').update(keyString).digest('hex');
  }

  /**
   * Processes a stream event and reports whether a loop was detected.
   *
   * `true` means "loop detected", NOT "run stopped": a nudge-only verdict
   * (the first tool-call-sequence detection, issue #4155) also returns
   * true. {@link check} is the verdict API that distinguishes the two.
   */
  addAndCheck(event: ServerAgentStreamEvent): boolean {
    return this.check(event).loopDetected;
  }

  /**
   * Processes a stream event and returns the full verdict, including the
   * nudge text for the first tool-call-sequence detection (issue #4155).
   */
  check(event: ServerAgentStreamEvent): LoopDetectionVerdict {
    // Check if loop detection is disabled
    const loopDetectionEnabled = this.readPolicy().loopDetectionEnabled ?? true;
    if (!loopDetectionEnabled) {
      return NO_DETECTION;
    }

    if (this.loopDetected) {
      return {
        loopDetected: true,
        stopRun: true,
        nudgeText: undefined,
      };
    }

    switch (event.type) {
      case AgentEventType.ToolCallRequest:
        // content chanting only happens in one single stream, reset if there
        // is a tool call in between
        this.resetContentTracking();
        return this.checkToolCallLoop(event.value);
      case AgentEventType.Content:
        this.loopDetected = this.checkContentLoop(event.value);
        return this.loopDetected
          ? { loopDetected: true, stopRun: true, nudgeText: undefined }
          : NO_DETECTION;
      default:
        return NO_DETECTION;
    }
  }

  /**
   * The pending nudge text from the most recent first sequence detection,
   * consumed by the orchestrator when it delivers the nudge request. Returns
   * undefined when no nudge is pending.
   */
  consumePendingNudge(): string | undefined {
    const text = this.nudgeText;
    this.nudgeText = undefined;
    return text;
  }

  /**
   * Signals the start of a new turn in the conversation.
   *
   * This method increments the turn counter and checks if the maximum
   * number of turns per prompt has been exceeded.
   *
   * @param _signal - An AbortSignal (currently unused)
   * @returns true if max turns exceeded, false otherwise
   */
  async turnStarted(_signal: AbortSignal) {
    // Check if loop detection is disabled (master switch)
    const loopDetectionEnabled = this.readPolicy().loopDetectionEnabled ?? true;
    if (!loopDetectionEnabled) {
      return false;
    }

    this.turnsInCurrentPrompt++;

    // Check if max turns per prompt is configured and exceeded
    const maxTurnsPerPrompt = this.readPolicy().maxTurnsPerPrompt ?? -1;
    if (
      maxTurnsPerPrompt > 0 &&
      this.turnsInCurrentPrompt >= maxTurnsPerPrompt
    ) {
      logLoopDetected(
        this.config,
        new LoopDetectedEvent(LoopType.MAX_TURNS_EXCEEDED, this.promptId),
        this.readTelemetry(),
      );
      return true;
    }

    return false;
  }

  private checkToolCallLoop(toolCall: {
    name: string;
    args: Record<string, unknown>;
  }): LoopDetectionVerdict {
    const threshold =
      this.readPolicy().toolCallLoopThreshold ??
      DEFAULT_TOOL_CALL_LOOP_THRESHOLD;
    const key = this.getToolCallKey(toolCall);
    if (threshold !== -1) {
      if (this.lastToolCallKey === key) {
        this.toolCallRepetitionCount++;
      } else {
        this.lastToolCallKey = key;
        this.toolCallRepetitionCount = 1;
      }
      if (this.toolCallRepetitionCount >= threshold) {
        logLoopDetected(
          this.config,
          new LoopDetectedEvent(
            LoopType.CONSECUTIVE_IDENTICAL_TOOL_CALLS,
            this.promptId,
          ),
          this.readTelemetry(),
        );
        this.loopDetected = true;
        return { loopDetected: true, stopRun: true, nudgeText: undefined };
      }
    }
    return this.checkSequenceLoop(key, toolCall);
  }

  /**
   * Sequence detection (issue #4155): keeps the last `toolCallCycleWindow`
   * tool-call keys of the current prompt and, for each period p up to
   * `toolCallCycleMaxPeriod`, measures the trailing run in which every call
   * equals the call p positions earlier. A period p >= 2 run of length >= 2p
   * (two full laps) is a repeating tool-call sequence.
   *
   * A period only counts when its two-lap window reaches
   * {@link MIN_SEQUENCE_WINDOW} calls: a period-2 pattern trips after just
   * four calls, which is normal verify/fix alternation, not a loop. The
   * single-distinct-key lap rule excludes A,A-style runs (period 1 in
   * disguise); periods 3 and up trip once their window reaches 6 calls.
   */
  private checkSequenceLoop(
    key: string,
    toolCall: { name: string; args: Record<string, unknown> },
  ): LoopDetectionVerdict {
    const maxPeriod =
      this.readPolicy().toolCallCycleMaxPeriod ??
      DEFAULT_TOOL_CALL_CYCLE_MAX_PERIOD;
    if (maxPeriod === -1) {
      return NO_DETECTION;
    }
    // Clamped like the window below: the registry validate is not
    // enforced on writeUserParameter, and a programmatic MAX_SAFE_INTEGER
    // would make the period scan effectively infinite.
    const boundedMaxPeriod = Number.isFinite(maxPeriod)
      ? Math.max(0, Math.trunc(maxPeriod))
      : DEFAULT_TOOL_CALL_CYCLE_MAX_PERIOD;
    // Clamped because slice(-0) returns the whole array and NaN defeats
    // every comparison; the registry validate is not enforced on
    // writeUserParameter.
    const configuredWindow =
      this.readPolicy().toolCallCycleWindow ?? DEFAULT_TOOL_CALL_CYCLE_WINDOW;
    const window = Number.isFinite(configuredWindow)
      ? Math.min(
          MAX_TOOL_CALL_CYCLE_WINDOW,
          Math.max(1, Math.trunc(configuredWindow)),
        )
      : DEFAULT_TOOL_CALL_CYCLE_WINDOW;
    this.cycleCalls.push({
      key,
      name: toolCall.name,
      summary: renderArgsSummary(toolCall.args),
    });
    if (this.cycleCalls.length > window) {
      this.cycleCalls = this.cycleCalls.slice(-window);
    }
    const calls = this.cycleCalls;
    // Eligible periods run from 2 up to both the configured max and the
    // largest period the window can hold two laps of. The upper bound
    // matters: with the window full at 20, periods 3-9 are still tested on
    // every call, and without it a registry-legal maxPeriod of 1000 scans
    // ~10^6 periods per tool call. Periods whose two laps are shorter than
    // MIN_SEQUENCE_WINDOW (only p = 2) cannot be distinguished from normal
    // verify/fix alternation and never trip.
    const lastPeriod = Math.min(boundedMaxPeriod, Math.floor(calls.length / 2));
    for (let p = 2; p <= lastPeriod; p++) {
      // A trailing lap of one repeated key is period 1 in disguise (the
      // consecutive-identical detector owns that case), and every
      // period-p pattern is also a period-2p, 3p, ... pattern. A
      // composite lap must not trip, or a floored-out period-2
      // verify/fix alternation is caught through its p = 4 multiple.
      // `run` counts trailing positions where call[i] == call[i-p]; once
      // run >= p the last p calls exactly repeat the p before them, i.e.
      // two full laps of the period.
      const isMinimalPeriodicLap =
        !isSingleKeyLap(calls, p) &&
        !isSubLapRepetition(calls, p) &&
        trailingRunLength(calls, p) >= p;
      if (isMinimalPeriodicLap && 2 * p >= MIN_SEQUENCE_WINDOW) {
        return this.handleSequenceDetection(p, calls.slice(-2 * p));
      }
    }
    return NO_DETECTION;
  }

  private handleSequenceDetection(
    period: number,
    repeatedLap: readonly TrackedToolCall[],
  ): LoopDetectionVerdict {
    this.sequenceDetections++;
    // Every sequence detection is observable, whether it nudges or stops.
    logLoopDetected(
      this.config,
      new LoopDetectedEvent(
        LoopType.REPEATING_TOOL_CALL_SEQUENCE,
        this.promptId,
      ),
      this.readTelemetry(),
    );
    const nudgeEnabled = this.readPolicy().toolCallCycleNudge ?? true;
    if (this.sequenceDetections === 1 && nudgeEnabled) {
      this.nudgeText = this.buildSequenceNudge(period, repeatedLap);
      this.cycleCalls = [];
      return {
        loopDetected: true,
        stopRun: false,
        nudgeText: this.nudgeText,
      };
    }
    this.loopDetected = true;
    // The run is ending: drop the window and any nudge a previous
    // detection left pending so it cannot be delivered for a dead run.
    this.cycleCalls = [];
    this.nudgeText = undefined;
    return { loopDetected: true, stopRun: true, nudgeText: undefined };
  }

  private buildSequenceNudge(
    period: number,
    repeatedLap: readonly TrackedToolCall[],
  ): string {
    const lap = repeatedLap.slice(repeatedLap.length - period);
    const summary = lap
      .map((call) => `${call.name} (${call.summary})`)
      .join(', ');
    return `Loop detected: the model is repeating itself. The same ${period}-call sequence has now run twice. Repeated: ${truncateForNudge(summary, NUDGE_SUMMARY_MAX_LENGTH)}. If this continues the job will fail. Change your approach now.`;
  }

  /**
   * Detects content loops by analyzing streaming text for repetitive patterns.
   *
   * The algorithm works by:
   * 1. Appending new content to the streaming history
   * 2. Truncating history if it exceeds the maximum length
   * 3. Analyzing content chunks for repetitive patterns using hashing
   * 4. Detecting loops when identical chunks appear frequently within a short distance
   * 5. Disabling loop detection within code blocks to prevent false positives,
   *    as repetitive code structures are common and not necessarily loops.
   */
  private checkContentLoop(content: string): boolean {
    // Different content elements can often contain repetitive syntax that is not indicative of a loop.
    // To avoid false positives, we detect when we encounter different content types and
    // reset tracking to avoid analyzing content that spans across different element boundaries.
    const numFences = countOccurrences(content, '```');
    const hasTable = detectMarkdownTable(content);
    const hasListItem = detectMarkdownListItem(content);
    const hasHeading = detectMarkdownHeading(content);
    const hasBlockquote = detectMarkdownBlockquote(content);
    const isDivider =
      content.length > 0 &&
      [...content].every((char) => {
        const isAsterisk = char === '*';
        const isDividerChar = '+-=_.'.includes(char);
        const isBoxDrawing = char >= '─' && char <= '╿';
        return isAsterisk || isDividerChar || isBoxDrawing;
      });

    const hasStructuralElement = numFences > 0 || hasTable || hasListItem;
    const hasMarkdownElement = hasStructuralElement || hasHeading;
    if (hasMarkdownElement || hasBlockquote || isDivider) {
      // Reset tracking when different content elements are detected to avoid analyzing content
      // that spans across different element boundaries.
      this.resetContentTracking();
    }

    const wasInCodeBlock = this.inCodeBlock;
    this.inCodeBlock =
      numFences % 2 === 0 ? this.inCodeBlock : !this.inCodeBlock;
    if (wasInCodeBlock || this.inCodeBlock || isDivider) {
      return false;
    }

    this.streamContentHistory += content;

    this.truncateAndUpdate();
    return this.analyzeContentChunksForLoop();
  }

  /**
   * Truncates the content history to prevent unbounded memory growth.
   * When truncating, adjusts all stored indices to maintain their relative positions.
   */
  private truncateAndUpdate(): void {
    if (this.streamContentHistory.length <= MAX_HISTORY_LENGTH) {
      return;
    }

    // Calculate how much content to remove from the beginning
    const truncationAmount =
      this.streamContentHistory.length - MAX_HISTORY_LENGTH;
    this.streamContentHistory =
      this.streamContentHistory.slice(truncationAmount);
    this.lastContentIndex = Math.max(
      0,
      this.lastContentIndex - truncationAmount,
    );

    // Update all stored chunk indices to account for the truncation
    for (const [hash, oldIndices] of this.contentStats.entries()) {
      const adjustedIndices = oldIndices
        .map((index) => index - truncationAmount)
        .filter((index) => index >= 0);

      if (adjustedIndices.length > 0) {
        this.contentStats.set(hash, adjustedIndices);
      } else {
        this.contentStats.delete(hash);
      }
    }
  }

  /**
   * Analyzes content in fixed-size chunks to detect repetitive patterns.
   *
   * Uses a sliding window approach:
   * 1. Extract chunks of fixed size (CONTENT_CHUNK_SIZE)
   * 2. Hash each chunk for efficient comparison
   * 3. Track positions where identical chunks appear
   * 4. Detect loops when chunks repeat frequently within a short distance
   */
  private analyzeContentChunksForLoop(): boolean {
    while (this.hasMoreChunksToProcess()) {
      // Extract current chunk of text
      const currentChunk = this.streamContentHistory.substring(
        this.lastContentIndex,
        this.lastContentIndex + CONTENT_CHUNK_SIZE,
      );
      const chunkHash = createHash('sha256').update(currentChunk).digest('hex');

      if (this.isLoopDetectedForChunk(currentChunk, chunkHash)) {
        logLoopDetected(
          this.config,
          new LoopDetectedEvent(
            LoopType.CHANTING_IDENTICAL_SENTENCES,
            this.promptId,
          ),
          this.readTelemetry(),
        );
        return true;
      }

      // Move to next position in the sliding window
      this.lastContentIndex++;
    }

    return false;
  }

  private hasMoreChunksToProcess(): boolean {
    return (
      this.lastContentIndex + CONTENT_CHUNK_SIZE <=
      this.streamContentHistory.length
    );
  }

  /**
   * Determines if a content chunk indicates a loop pattern.
   *
   * Loop detection logic:
   * 1. Check if we've seen this hash before (new chunks are stored for future comparison)
   * 2. Verify actual content matches to prevent hash collisions
   * 3. Track all positions where this chunk appears
   * 4. A loop is detected when the same chunk appears threshold times
   *    within a small average distance (<= 5 * chunk size)
   */
  private isLoopDetectedForChunk(chunk: string, hash: string): boolean {
    const threshold =
      this.readPolicy().contentLoopThreshold ?? DEFAULT_CONTENT_LOOP_THRESHOLD;
    if (threshold === -1) {
      return false; // Disabled
    }

    const existingIndices = this.contentStats.get(hash);

    if (!existingIndices) {
      this.contentStats.set(hash, [this.lastContentIndex]);
      return false;
    }

    if (!this.isActualContentMatch(chunk, existingIndices[0])) {
      return false;
    }

    existingIndices.push(this.lastContentIndex);

    if (existingIndices.length < threshold) {
      return false;
    }

    // Analyze the most recent occurrences to see if they're clustered closely together
    const recentIndices = existingIndices.slice(-threshold);
    const totalDistance =
      recentIndices[recentIndices.length - 1] - recentIndices[0];
    const averageDistance = totalDistance / (threshold - 1);
    const maxAllowedDistance = CONTENT_CHUNK_SIZE * 5;

    return averageDistance <= maxAllowedDistance;
  }

  /**
   * Verifies that two chunks with the same hash actually contain identical content.
   * This prevents false positives from hash collisions.
   */
  private isActualContentMatch(
    currentChunk: string,
    originalIndex: number,
  ): boolean {
    const originalChunk = this.streamContentHistory.substring(
      originalIndex,
      originalIndex + CONTENT_CHUNK_SIZE,
    );
    return originalChunk === currentChunk;
  }

  /**
   * Resets all loop detection state.
   */
  reset(promptId: string): void {
    this.promptId = promptId;
    this.resetToolCallCount();
    this.resetSequenceTracking();
    this.resetContentTracking();
    this.resetTurnTracking();
    this.loopDetected = false;
  }

  /**
   * Snapshot of the attempt-mutable detector state for transactional rollback.
   * Captured at the start of a stream attempt and restored when a transport
   * retry discards the abandoned attempt, so abandoned Content/ToolCallRequest
   * cannot contaminate the detector (issue #3048 review finding).
   *
   * Prompt identity ({@link promptId}) and {@link turnsInCurrentPrompt} are
   * deliberately excluded: they are prompt-scoped, not attempt-scoped.
   */
  checkpoint(): LoopDetectionSnapshot {
    return {
      lastToolCallKey: this.lastToolCallKey,
      toolCallRepetitionCount: this.toolCallRepetitionCount,
      cycleCalls: copyCycleCalls(this.cycleCalls),
      sequenceDetections: this.sequenceDetections,
      nudgeText: this.nudgeText,
      streamContentHistory: this.streamContentHistory,
      contentStats: copyContentStats(this.contentStats),
      lastContentIndex: this.lastContentIndex,
      loopDetected: this.loopDetected,
      inCodeBlock: this.inCodeBlock,
    };
  }

  /**
   * Restores attempt-mutable detector state from a snapshot taken by
   * {@link checkpoint}. Prompt identity and turn counts are preserved.
   */
  restore(snapshot: LoopDetectionSnapshot): void {
    this.lastToolCallKey = snapshot.lastToolCallKey;
    this.toolCallRepetitionCount = snapshot.toolCallRepetitionCount;
    this.cycleCalls = copyCycleCalls(snapshot.cycleCalls);
    this.sequenceDetections = snapshot.sequenceDetections;
    this.nudgeText = snapshot.nudgeText;
    this.streamContentHistory = snapshot.streamContentHistory;
    this.contentStats = copyContentStats(snapshot.contentStats);
    this.lastContentIndex = snapshot.lastContentIndex;
    this.loopDetected = snapshot.loopDetected;
    this.inCodeBlock = snapshot.inCodeBlock;
  }

  private resetToolCallCount(): void {
    this.lastToolCallKey = null;
    this.toolCallRepetitionCount = 0;
  }

  private resetSequenceTracking(): void {
    this.cycleCalls = [];
    this.sequenceDetections = 0;
    this.nudgeText = undefined;
  }

  private resetContentTracking(resetHistory = true): void {
    if (resetHistory) {
      this.streamContentHistory = '';
    }
    this.contentStats.clear();
    this.lastContentIndex = 0;
  }

  private resetTurnTracking(): void {
    this.turnsInCurrentPrompt = 0;
  }
}
