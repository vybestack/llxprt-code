## TLDR

Fix an infinite loop in the text tool-call parser that can freeze an OpenAI-compatible stream when Qwen or GLM emits ordinary JSON prose. Cover and document `/toolformat openai` as the way to force structured tool calls for a Qwen-named model.

## Dive Deeper

The parser scans opening braces backward to identify unfinished tool arguments. JavaScript clamps a negative `lastIndexOf` start index to zero, so a rejected brace at the beginning of the text could be revisited forever. The scan now checks that brace once and stops, preserving prose while still removing an actual unfinished tool call.

The existing session setting now makes explicit OpenAI selection structured-only. Tool-shaped text is not extracted from content or reasoning, native structured tool calls still work, and `/toolformat auto` resumes model-based detection. This retains fallback parsing when OpenAI is selected automatically.

The full test run also exposed a macOS sandbox startup bug: proxy readiness depended on GNU `timeout`. The shared readiness check now runs curl directly and enforces the deadline without an extra system command.

## Reviewer Test Plan

- Run the parser, CLI command, and OpenAI Chat loopback regressions. The loopback uses the agent's real session override, checks that tool-shaped text stays literal in OpenAI mode, and verifies a native call by checking its file content in the follow-up request.
- With a Qwen-named OpenAI-compatible model, run `/toolformat openai` and `/toolformat` to confirm the manual selection. Verify native function calls still work, then run `/toolformat auto` to restore auto-detection.
- In auto mode, stream an ordinary answer that starts with a JSON object containing a `name` field. The answer should finish and preserve the example as text.
- The full macOS verification cycle passed: `npm run test`, formatting, typecheck, lint, build, test audit, and the live Degima smoke. The test run passed all 1,008 CLI files and all 371 script test files, including the sandbox signal-forwarding suites and release-install smoke.
- An interactive Degima session reported `openai (manual override)` and then `qwen (auto-detected)` after clearing it.

## Testing Matrix

|          | 🍏  | 🪟  | 🐧  |
| -------- | --- | --- | --- |
| npm run  | [OK]  |   |   |
| npx      | ❓  | ❓  | ❓  |
| Docker   | ❓  | ❓  | ❓  |
| Podman   | ❓  | -   | -   |
| Seatbelt | ❓  | -   | -   |

## Linked issues / bugs

Closes #4153
