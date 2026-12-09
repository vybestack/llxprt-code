# Issue #4153: Keep streamed JSON examples intact

Plan ID: PLAN-20261208-ISSUE4153

## Purpose and integration

1. A normal text line beginning with a JSON object can reach `GemmaToolCallParser` through the OpenAI chat stream's Qwen/GLM text buffering. The JSON-fragment scan must terminate and preserve prose, while still stripping genuinely unfinished tool calls.
2. `/toolformat openai` must force structured OpenAI tool handling even for a Qwen-named model. `/toolformat auto` must restore name-based selection. Trace the CLI command through the agent control, session settings, invocation policy, and OpenAI request/stream handling. No new setting or config migration is needed.

## P01: Test first

- Exercise the public parser with ordinary JSON-first prose and no tool call. Cover one with a later brace and a genuine unfinished fragment at index zero. Run the pre-fix regression within an externally bounded process because a synchronous loop cannot be interrupted by the test runner's timer.
- Exercise the live override path on a Qwen-named OpenAI chat model with a local or stubbed transport. Check observable output: manual OpenAI preserves tool-shaped text and accepts native structured calls; auto resumes Qwen text parsing. Prefer an existing integration fixture and real session control over mocked settings. Add a streaming regression for the issue input if it fits that fixture.

## P02: Minimal implementation

1. Search backward from the last opening brace.
2. Test the candidate, including index zero, for an unfinished JSON tool call; if it matches, return the prefix.
3. If the candidate was at index zero, finish without searching again. Otherwise continue strictly to its left. If nothing matches, return the original text.
4. Repair any settings or request-path precedence gap shown by the tests. Respect the resolved format for tool-specific behavior rather than re-inferring it from a Qwen name. Keep unrelated endpoint behavior intact. If an integration behavior already passes, preserve it under regression coverage without changing it gratuitously.
5. Document `/toolformat openai` and `/toolformat auto` with the Qwen example in the tool parsing guide.

## P03: Verification and PR

Run the targeted behavioral tests, the test audit, and the prescribed full verification cycle. Obtain an independent review and OCR before pushing. Open a PR closing #4153 and watch CI and CodeRabbit. Do not merge.

## Local preflight

- Test audit baseline completed with zero scan errors (`/tmp/llxprt-4153-audit-preflight`).
- Restored both runtime plugins' dependencies using CI's per-plugin `bun install --frozen-lockfile --omit=peer`. The checkout had been missing Gemini's Vertex dependency. No tracked files changed.
- The baseline `zai-glm-flash` startup command no longer failed on the missing dependency after reinstalling, but timed out without a response.
- Open Code Review's Z.ai backend rejected `ocr llm test` with HTTP 429 (`1113`, insufficient balance). This blocks the pre-push review gate until a working backend is configured.

## Remediation and verification handoff

- Confirmed the parser regression against the pre-fix code using a bounded child process. The index-zero scan guard passes the regression without changing unfinished-call cleanup.
- The CLI command tests exercise the registered `/toolformat` operations. The loopback uses a real OpenAI Chat agent and its session tool-format control to verify that explicit OpenAI keeps tool-shaped text literal and native structured calls still work. Provider tests cover text extraction and error handling in streaming and non-streaming paths. A live Degima session confirmed that `/toolformat auto` restored Qwen detection.
- A fresh root `bun install` corrected stale SimpleGit and OpenTelemetry dependencies without changing the lockfiles. Final verification logs: `/tmp/issue4153-current-verification.log` and `/tmp/issue4153-current-tests.log`. Focused parser, provider, and CLI suites passed after this install.
- The required Z.ai smoke reached the API and received HTTP 429 (`1113`, insufficient balance); the additional Luna profile is absent. OCR preflight continued to return the same Z.ai error after implementation.
- The first full test run exited nonzero in core and CLI. It overlapped a build and preceded the final fixture remediation. The rerun on the final patch, without a concurrent build, writes to `/tmp/issue4153-final-tests.log`. The matching main revision's [CI run](https://github.com/vybestack/llxprt-code/actions/runs/47874096636) succeeded, so the recorded local failures are not established as baseline failures.
- Moved the CLI subprocess fixture into the existing test-only filename convention and removed its private cross-workspace import. Focused CLI tests, full lint, typecheck, build, and formatting checks passed after remediation.
- The final full test rerun passed the issue regressions but exited 1. All six CLI sandbox failures also reproduced in a clean local archive of main: both proxy readiness paths require `timeout`, which is missing from this Mac's `PATH`. The PTY memory bound failed once in the full branch run (19 retained `Uint8Array` entries against 16); six focused runs each on main and on the branch passed. The reason for the full-suite PTY failure is unresolved. Logs: `/tmp/issue4153-final-tests.log` and `/tmp/issue4153-baseline.e5LpjuaY/`.
- The user requested `qwen4-r9700-degima` as the smoke profile. The live smoke returned a haiku with exit 0. OCR connectivity and tool round trip passed with the same backend in a temporary configuration. OCR output: `/tmp/issue4153-ocr-degima.log`.
- The local baseline full core run also reproduced the PTY failure with the same values (19 against 16). A full Linux rerun started in a disposable checkout with GNU `timeout` and the pinned toolchain. Log: `/tmp/issue4153-linux-tests.log`.
- The first Degima OCR round completed. Its high-priority finding confirmed a divergence between per-delta and terminal reasoning extraction for automatic OpenAI format. Both gates now use the explicit override flag. Tests cover split reasoning markers in automatic and forced modes. The claim about visible streamed text was not borne out: only Qwen format reaches the text buffer, and explicit OpenAI bypasses that buffer.
- OCR remediation also added child-process failure diagnostics, used a portable file URL for the parser test, tightened loopback cleanup and the native tool result assertion, and covered both the preserved and disabled Qwen error rewrites. The focused core/provider tests (59) and CLI tests (6) passed. Final check and review logs are `/tmp/issue4153-ocr-remediation-verification.log` and `/tmp/issue4153-ocr-final.log`.
- The Linux rerun with an init process passed both sandbox signal-forwarding files. The full run still exited 1, including permission and IDE transport tests. The container ran as root and is not a clean substitute for hosted CI.
- The first post-review typecheck exposed an unsupported custom message argument to Bun's `.toBe` typing. Replaced it with a diagnostic throw on nonzero child status; the core parser file passed all 27 tests. Typecheck, lint, and format are queued for a recheck after the current build, with output at `/tmp/issue4153-gate-recheck.log`.

## Final OCR findings

- Removed the unused format argument from terminal chunk emission. The other high-priority finding did not match the actual stream path: explicit OpenAI resolves to `openai`, and only resolved `qwen` enters `parseBufferText`. A Qwen-named streaming regression verifies the literal text remains intact and no tool call is emitted.
- The loopback now checks both the literal assistant reply and the matching native tool result. The fixture uses a platform-correct file path, isolates the workspace, and reports spawn errors directly.
- Follow-ups from the second OCR round: consolidate the duplicated tool-list error and Kimi extraction predicates if another caller needs them; narrow the internal dispatch format type and make the streaming extraction flag required if that interface changes; consider selecting the fixture response by request shape if retry handling is added. Existing Cerebras endpoint tests already exercise the preserved endpoint branch. Keep the JSON hang test in a subprocess so an in-process assertion cannot stall the runner.

## Final verification

- Formatting, typecheck, lint, build, the test audit, and the requested Degima smoke all exited 0. All 65 focused tests passed.
- The final full macOS run passed the issue regressions and 1,006 of 1,008 CLI files. Both remaining files are the sandbox signal-forwarding tests that also failed on unchanged main without `timeout` and passed under Linux. The earlier PTY failure and AST Git canary failure did not recur. Full log: `/tmp/issue4153-post-review-verification.log`.

## macOS sandbox follow-up

The user requires a clean suite before opening the PR. Both sandbox launchers use `awaitSandboxProxyReady`; it currently starts a retry loop through GNU `timeout`, which stock macOS does not provide. Replace the shell loop with bounded, portable probing while retaining the existing endpoint, retry interval, and caller cleanup. Add local behavioral coverage for readiness and deadline expiry. Run both signal-forwarding suites unchanged and then rerun the full verification cycle. Do not skip tests or require users to install `timeout`.

The shared readiness check now starts curl directly, discards the response body, and bounds the child process and retry delay by a monotonic deadline. HTTP error responses still count as ready. Tests cover a dropped first connection, a stalled endpoint, and a missing curl executable. The stalled-endpoint test failed against the initial whole-second rounding and passed with the millisecond deadline. All 36 focused tests passed, including both macOS signal-forwarding files without GNU `timeout`. The full verification log is `/tmp/issue4153-sandbox-full.log`.

The full macOS run passed all 1,008 CLI files, including both sandbox signal-forwarding files. It reached the scripts shard and passed 370 of 371 files; `issue-2603-release-install.test.ts` exceeded the outer runner's deadline. Both sandbox lint errors were corrected, and the CLI/integration lint recheck and all 36 focused sandbox tests then passed. An isolated release-install run is recording its result in `/tmp/issue4153-release-focused.log`.

The isolated release run passed all 15 tests. The subsequent complete macOS cycle exited 0 with unchanged test budgets and no tests skipped to work around the failures. The CLI and scripts shards passed all 1,008 and 371 files respectively. Formatting, typecheck, lint, build, the Degima smoke, the test audit, and `git diff --check` also passed. Log: `/tmp/issue4153-green-verification.log`.

## Review follow-ups outside this fix

- Qwen text-tool wrappers split at a newline can be flushed before a complete call is available. This predates the index-zero scan bug and is not part of the OpenAI opt-out.
- Stream iteration error classification uses the provider URL rather than the request-scoped URL when checking for Cerebras. Keep the existing endpoint behavior for this PR; endpoint precedence can be fixed separately.
