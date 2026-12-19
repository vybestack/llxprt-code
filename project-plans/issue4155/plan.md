# Issue #4155: Repeating tool-call sequence detection with nudge-first response

## Problem

`LoopDetectionService` only detects a single tool call (name + args) repeated
`toolCallLoopThreshold` (default 50) times in a row. A model cycling through a
short sequence of different calls (the Qwen4 8-call lap documented in the
issue) resets the counter every time the call changes, so the loop is never
detected. The issue documents 4,173 tool calls over 4.5 hours without a trip,
plus a 140-call and a 91-call identical-call incident where the only available
response is a hard stop that discards the session.

## Design

### Detection (packages/core/src/services/loopDetectionService.ts)

Keep the last N (`toolCallCycleWindow`, default 20) tool-call keys of the
current prompt. A key is the tool name plus the args serialized as JSON with
sorted object keys (so key order cannot hide a repeat), hashed as today.

After each tool call, for each period `p` in 1..`toolCallCycleMaxPeriod`
(default 10): measure the trailing run length in which every call equals the
call `p` positions earlier, plus `p`. Trip thresholds:

- `p == 1`: the existing `toolCallLoopThreshold` (default 50). The old
  consecutive-identical counter becomes the `p = 1` case; keep
  `LoopType.CONSECUTIVE_IDENTICAL_TOOL_CALLS` telemetry for it.
- `p >= 2`: trip after 2 full laps, i.e. run length >= 2p. New
  `LoopType.REPEATING_TOOL_CALL_SEQUENCE` telemetry (`repeating_tool_call_sequence`).

A different call anywhere in the run breaks it, so normal edit-and-test work
with changing arguments never trips.

`toolCallLoopThreshold: -1` disables the period-1 check (unchanged semantics).
`toolCallCycleMaxPeriod: -1` disables sequence detection.

### Response (nudge first, stop second)

The service currently answers detection with a boolean that stops the run.
Extend it so the first tool-call-sequence detection in a prompt returns a
nudge instead: the orchestrator appends an end-of-context user message naming
what repeated (tool names plus a one-line arg summary), clears the tracked
window, and continues. The second tool-call-sequence detection in the same
prompt stops the run as today (`AgentEventType.LoopDetected`).

Content-chanting detection and `maxTurnsPerPrompt` keep the hard-stop path.
`toolCallCycleNudge` (default true) set to false restores stop-on-first for
sequence detection.

The nudge is delivered through the orchestrator's retry loop, which already
has a first-class path for injecting a synthetic follow-up request
(`newBaseRequest`), the same mechanism used for 413, tool-content 400, and
invalid-stream recovery. The window-clearing must survive the checkpoint /
restore cycle (attempt rollback restores a snapshot), so the new state
(cycle keys, detection count) joins `LoopDetectionSnapshot`.

### Settings

Registry entries in
packages/settings/src/settings/registry/registry-entries-2.ts next to
`toolCallLoopThreshold`, all `cli-behavior` / `agent-policy` / `next-turn`,
`persistToProfile: true`:

- `toolCallCycleWindow` (number, default 20, positive integer)
- `toolCallCycleMaxPeriod` (number, default 10, positive integer or -1)
- `toolCallCycleNudge` (boolean, default true)

Read through `readLoopDetectionPolicy` (session-settings-policy-reader.ts),
`LoopDetectionPolicy` in loopDetectionService.ts, and the profile type in
packages/settings/src/profiles/types.ts. Doc row in
docs/reference/ephemerals.md Loop Detection table.

## Test-first coverage (bun test, behavioral, real services)

Service level (loopDetectionService.test.ts, real `LoopDetectionService`,
real settings owner):

- 6 identical calls with a lowered threshold trip at the threshold; 5 do not
  (period-1 unchanged).
- An 8-call sequence repeated twice trips at the 16th call
  (`repeating_tool_call_sequence`); the same sequence with one argument
  changed in the second lap does not.
- A read, edit, test cycle where the edit args change each lap does not trip.
- Argument key order does not affect matching.
- First trip returns the nudge verdict and the window clears; a second trip
  in the same prompt stops; `reset(promptId)` clears everything.
- `toolCallCycleNudge: false` stops on first detection.
- `toolCallCycleMaxPeriod: -1` disables sequence detection.
- Checkpoint/restore round-trips the new state.

Orchestrator level (messageStreamOrchestrator.checkpoint.bun.test.ts style,
real detector, scripted stream events):

- First detection: run continues; the next request carries the loop nudge text
  as an end-of-context user message; no `LoopDetected` event.
- Second detection in the same prompt: `LoopDetected` is yielded and the run
  stops.
- Window clears when a new user prompt starts (`reset` path).

## Verification cycle

`npm run test`, `npm run lint`, `npm run typecheck`, `npm run format`,
`npm run build`, plus the profile smoke test. OCR review before push,
configured against the local qwen4-mi300x endpoint (same setup as the
qwen4-mi300x llxprt profile: OpenAI protocol, http://127.0.0.1:8330/v1).

## Out of scope (follow-ups)

- Forced compression on first detection and full summarization on second
  (comment's escalation ladder beyond the nudge; needs a compression trigger
  API design decision).
- Rate-based detection (20 calls within 60s).
- Profile-level model fallback on third detection.
- Content-chanting rate conditions (kept deliberately out to avoid the
  markdown false-positive class).