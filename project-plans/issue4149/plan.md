# Issue #4149: Ordered model failback with OAuth bucket recovery

`PLAN-20261215-ISSUE4149` · Branch `issue4149` · Source baseline `446f1e762b`

[Issue #4149](https://github.com/vybestack/llxprt-code/issues/4149) describes a failing OAuth bucket and a profile that appeared to start on its backup model. The previous failover cursor could start a later request on the last successful model, and a load-balancer delegate could bypass bucket recovery. Neither the reported quota display nor the saved profile shows which request reached which provider. The implementation was verified with isolated fixtures, not by replaying the incident against the original accounts.

## Implemented behavior

| Requirement | Result |
| --- | --- |
| Model policy | Ordered failover starts each logical request at the first eligible member. Context, health, TPM and the shared send budget can still prevent a send. Round-robin advances per logical request, not per bucket retry, and does not silently choose another member when its selected one fails. No recovery replays committed output. |
| Credential binding | A standalone or child profile with an explicit selector publishes that selector to its provider manager when applied. The load balancer binds the selected member's declaration. The OAuth owner uses a request-local slot session, and a bound credential lookup uses the selected slot rather than the ambient default. The candidate order wraps from the scoped starting slot without revisiting a rotated slot. A slot that completes service can become the preference only while its admitted credential configuration is current. A failed or stale completion does not replace the preference. A scoped `/auth switch` supplies a starting slot without disabling recovery. |
| `{all}` | The selector is distinct from a literal bucket named `all`. Discovery is scoped to the OAuth provider. The request uses its admitted list, with `default` first only if listed, followed by code-unit order. A missing credential, an empty pool and discovery failure are different outcomes. Inference-time rotation does not open a browser. |
| Diagnostics | Each provider manager retains a bounded, redacted routing history for its own load-balancer and standalone OAuth bucket requests. A slot that is reached but has no usable credential is reported without a send. A slot that the budget never reached is `unvisited`. A refresh failure or unsuccessful lock wait after a rejection can appear separately from the provider send. A generic throttle is reported separately from explicit quota; payment is its own reason. |
| Lock recovery | Plain unlock remains dead-owner-only. Explicit `--force` can remove one named auth lock held by a live owner if the inspected file is unchanged under the mutation fence. A successor lease survives an evicted owner's late release or credential result. Force does not stop a process or browser, restore quota, or delete credentials, session data, or refresh locks. Processes sharing the lock directory need to use the same protocol version. |

## Red and green evidence

| Regression | Red or starting observation | Green fixture evidence |
| --- | --- | --- |
| Child `messages` POST | The reported opt-in fixture enumerated named slots and looked up `default` without a POST. The exact filtered command already passed on the supplied checkout before this pass, so there is no new captured red for that specific symptom. | The test runs without `LLXPRT_TEST_CHILD_OAUTH_REPRO`. It requires an actual `/v1/messages` POST with the named fixture credential. The complete file passed from the agents workspace, the repository runner's working directory. |
| Applied standalone selector vs saved edit | The foreground fixture failed after the saved profile was edited to list a different slot without applying it. | The loaded selector still served the fixture response, and the POST used the admitted credential. Running the three focused foreground and child cases produced 3 passes. |
| Standalone trace and skipped slots | The two new trace tests failed: the manager had no standalone request trace. | The budget-one case sends once and records the next slot as `unvisited`. The missing-slot case with a budget of two produces two POSTs and inserts an unsent `no-token` entry between them. |
| Refresh vs lock | Both new cases failed because a refresh attempt after a 401 was absent from the trace. | Both preserve the provider rejection and record an unsent `refresh-failed` or `lock-wait-failed` entry before the next slot serves. The standalone suite passed all 15 tests. |
| Ordered routing, isolation, selector and lock ownership | Earlier red results for the branch's other changes were not reconstructed in this pass. | The final provider routing, trace and ordered failback run passed 149 tests. The agents workspace child and selector tests passed 13, and the CLI diagnostics, OAuth profile and unlock checks passed 79. The lock successor and auth flow tests passed, including byte-for-byte preservation of the successor and refresh lock fixtures. |

## Follow-up corrections: RED and isolated GREEN

| Regression | Corrected behavior and fixture evidence |
| --- | --- |
| Projected Claude Code `{all}` envelope | Removing A or switching to B after projection sends B on the first `/v1/messages` request. The body keeps the required Claude Code `system` field and the assembled prompt in the context prefix. Diagnostics credit the admitted B ordinal, and the next request starts at B even when A has been restored. |
| Reported Anthropic 429 | The HTTP fixture returns `rate_limit_error` with the issue's message. With a budget of two the wire order is A, B. Diagnostics show `rate_limit`, not `quota`. A separate integration case retains same-slot retries when the budget permits them. |
| Missing singleton credential | Both an explicit missing slot and a slot that disappears after `{all}` listing are recorded as unsent `no-token`. Neither starts login. GPT spends the one available send. |
| Active membership | After member replacement, `/auth switch` resolves against the active route both before and after that route first serves. Historical preferences do not make the switch ambiguous. Tests still reject genuine ambiguity between two active members. |
| Credential listing outage | A real `KeyringTokenStore` with a failing injected listing reports `discovery-failed` and sends nothing. A later request serves once listing recovers. A core factory test separately exercises the real `SecureStore` with an injected keyring adapter and distinguishes successful empty enumeration from a thrown listing failure. |
| Codex sends | The real WebSocket transport records one send for a successful `response.create` frame, two for a sent frame followed by HTTP fallback, and one for HTTP after a handshake failure. The fixture checks the bearer and account header. A later correction below enforces the budget at both send sites. |
| Bounded diagnostics and revision labels | With 65 distinct visits the trace retains 64 rows, reports 65 actual sends, 65 visits and three omitted rows, and still reports `budget-stop`. The renderer accepts generated `rev-N` labels and replaces arbitrary slugs and zero-padded revisions with `unknown`. |

RED before the fixes: the four focused provider files ran 55 passing and 11 failing cases; the CLI renderer ran 6 passing and 1 failing case. The core factory's adapter outage test separately failed before strict enumeration was enabled at the storage boundary. The Codex failed-handshake case was a passing control on RED.

GREEN used `env -i PATH="$PATH" HOME=/var/empty bun test` from each owning workspace with test storage isolation and fixture credentials:

| Workspace | Selected suites | Result |
| --- | --- | --- |
| Providers | `issue4149.*.test.ts`, `routingTrace.test.ts`, retry infrastructure, load-balancer projection, #3444 prepared-envelope retry and Codex WebSocket transport tests | 292 passed |
| CLI | Routing renderer, routing diagnostics integration and auth switch | 27 passed |
| Core | Keyring and encrypted fallback auth factories | 8 passed |
| Auth | `keyring-token-store.di.test.ts` | 35 passed |
| Agents | Child transport and applied `{all}` selection | 13 passed |

Scoped Prettier, ESLint with zero warnings, provider/CLI/core `tsc --noEmit`, and `git diff --check` passed. The test-audit scan added no `MOCK_MIRROR`, `ALWAYS_TRUE`, `SELF_CONFIRMING` or `NO_ASSERT` findings on the correction tests compared with the earlier issue snapshot. The full repository cycle was not complete at that point. No live auth, keyring or provider endpoint was used; the production keyring path was exercised via an injected adapter. At that point the Codex checks established diagnostic send counts only.

## Final review corrections

The test-first run produced 47 passes and five expected failures. With a budget of one, Codex could send both a `response.create` frame and an HTTP POST, or two frames after a connection-limit response. An Opus response that completed after reconfiguration could overwrite the new route's preference, and round-robin emitted no attempt entry for either kind of credential admission failure.

- Codex now debits the shared budget at the frame or POST send. With one send left, a handshake failure can still fall back to HTTP, but a failure after a frame cannot send a POST or a second frame. With two sends available, both fallback and reconnect can serve.
- Replacing an admitted member's slot order from A, B to B, A lets the in-flight response from A finish. The next request sends on B. Round-robin records the selected member with no send: `no-token` for an empty pool and `credential-failed` for a store outage. The next logical request selects the next member.
- The composition suites now exercise the current OAuth binding contract. The CLI owner isolation fixture checks both inclusion and exclusion of valid revision labels.
- The 4% fixtures first serve a response carrying the synthetic limit headers. The next standalone request still sends on A. The failover fixture sends on A and tries B only after A rejects. The exact wire sequences establish local routing behavior under those fixture responses, with no inference about external quota.

The corrected provider routing suites passed 150 tests. The two provider composition suites passed six tests, and the CLI diagnostics suite passed three tests.

## Standalone Codex: three ordered slots

A follow-up report described a standalone Codex profile that failed while its later slots reportedly had quota. The read-only projection confirmed an explicit three-slot order, a model name independent of the provider name, `prompt-caching: 24h`, and no saved transport override. The fixture uses a different model and synthetic names, tokens, and account IDs. It starts at the provider manager's applied-profile seam, uses in-memory OAuth storage and an issuer that cannot authenticate, and replaces only transport I/O. The HTTP cases reject the WebSocket handshake before any frame, then use the real HTTP POST and SSE parser. The WebSocket cases use the real frame transport and reject any HTTP send in the trace.

**RED (`EXIT codex-red 1`):** Twelve cases failed; both cancellation controls passed. HTTP 200 SSE `response.failed` with code `usage_limit_reached` was treated as a stream interruption and retried slot 1 until the budget ran out. The WebSocket `error` frame carried status 429 and the same provider type, but the parser lost the quota meaning and the WebSocket wrapper fell back to HTTP using the rejected credential.

**GREEN (14 passed):** The Responses parser classifies the structured quota code or type as a 429 quota rejection. The WebSocket wrapper forwards it to the routing owner without falling back on the rejected bearer. The same-slot retry path still owns transient errors; a quota rejection is a reason to try another slot, not another transport with the same slot.

| Scenario | Expected send order on each transport |
| --- | --- |
| First rejects / first two reject | `1, 2` / `1, 2, 3`. Both later prompts start on the serving slot even after earlier slots accept again. |
| Slot 2 missing or expired and cannot refresh | `1, 3` with two sends; slot 2 is reached but unsent. Restoring it does not displace slot 3 after it serves. |
| All slots reject with budget left | `1, 2, 3` once each, with three `quota-exhausted` reasons. The next prompt starts at slot 1. |
| Budget of two / cancellation at first send | `1, 2` with slot 3 `unvisited` / `1` and `AbortError`. |

Each physical send must pair the selected bearer with its account ID and keep the invocation's session affinity headers. After rotation, the WebSocket fixture requires a new connection for the new identity and reuse for later prompts on the successful identity. The exact send sequences guard against duplicate same-slot retries, skipped candidates, spurious HTTP fallback, and bounce. Separate existing tests preserve generic throttle, handshake-failure fallback, and socket lifecycle reconnect behavior. The reported accounts, quota, exact upstream frames, and live fallback behavior were not inspected or verified.

The earlier socket budget, round-robin unsent admission, and stale completion fixes were already present. The prior routing files passed 150 tests in isolated processes, and the composition and CLI diagnostic fixtures passed 6 and 26 respectively. A combined direct Bun invocation leaked the composition test's module mock into routing tests; use the repository's per-file runner or run those files separately. Removing the physical frame debit, credential admission trace, current-route completion guard, successful-slot write, or WebSocket session header respectively broke 2, 2, 1, 4, and 2 focused tests (each mutant exited 1). The 4% standalone regression also failed when a mutant treated the observed low-headroom headers as an immediate pre-send rejection. The unmodified 4% fixture sends `1, 1`; its failover counterpart sends `1, 1, 2`, with the last send occurring only after a provider rejection. All mutations were removed.

## Previous full verification (before the standalone Codex addition)

The full sequential run used isolated storage and a UTF-8 locale. The earlier full run exposed a double debit in the standard Responses HTTP test and a locale-dependent shell fixture failure. The final run preserves the standard Responses first-attempt accounting, gives Codex ownership of its physical sends, and runs the unchanged shell fixtures under UTF-8.

| Check | Final result |
| --- | --- |
| `npm run test` | Exit 0. The workspace and scripts runners reported 4,016 passing test files in total, including 682 provider, 537 core, and 1,015 CLI files. The scripts orchestration reported `Result: PASSED`. |
| `npm run lint`, `npm run typecheck`, `npm run build` | All exit 0. |
| `npm run format`, `npm run format:check`, `git diff --check` | All exit 0. |
| `bun scripts/test-audit/scan.ts` | Exit 0 with no scan errors. Compared with the earlier issue snapshot, the edited tests added no `MOCK_MIRROR`, `ALWAYS_TRUE`, `SELF_CONFIRMING`, or `NO_ASSERT` findings. |
| `npm run lint:doc-links`, `npm run lint:doc-placement`, `npm run lint:settings-sync` | All exit 0. |

The sequence ended with `EXIT test 0` and `VERIFICATION COMPLETE 0`. No live provider smoke test was run.

## Integrated verification with the standalone Codex addition

The serial verification run uses an empty home, no inherited credentials, UTF-8, and the repository's isolated test storage. The new test file uses the checked 2026 copyright year.

| Check | Recorded marker |
| --- | --- |
| Format, lint, typecheck, build, format check | `EXIT format 0`, `EXIT lint 0`, `EXIT typecheck 0`, `EXIT build 0`, `EXIT format:check 0` |
| Test audit against `tmp/scan-4149-base` | `EXIT audit 0`, `EXIT audit-compare 0`. The findings went from 2,402 to 2,401 when compared without line numbers: three `DUP_ASSERT` additions and four removals. The added findings are identical success assertions on different requests in the two 4% cases and the Codex stickiness case. No new `MOCK_MIRROR`, `ALWAYS_TRUE`, `SELF_CONFIRMING`, or `NO_ASSERT`. |
| Documentation and working tree checks | `EXIT doc-links 0`, `EXIT doc-placement 0`, `EXIT settings-sync 0`, `EXIT diff 0`, `EXIT index 0`, `EXIT config 0` |
| Initial full `npm run test` | All workspace runners passed. The scripts runner passed 365 of 372 files, and the sequence ended with `EXIT test 1` and `VERIFICATION COMPLETE 1`. Focused Codex verification separately passed all 14 cases. |
| Isolated rerun of the seven failing script files | All seven files passed: 95 tests passed and none failed. One release artifact test had its existing skip because no release-built root was supplied. |
| First full `npm run test` rerun | Exit 1 before the scripts shard. The shell's `077` umask changed fixture permissions in one Core file and one CLI file. With the original `022` umask, those files passed in isolation (27 and 13 tests). |
| Full rerun with the original `022` umask | Exit 1 before the scripts shard. Core and CLI passed; the Agents refusal-dump file failed in two cases. It recorded an extra attempt in the stream-timeout case and an extra file in the ordinary completion case. The same file passed both previous runs and all 12 tests passed in isolation. |
| Final full `npm run test` rerun | **Exit 0.** All 4,017 reported test files passed, including 889 Agents files and both scripts batches (372 and 2 files). The scripts orchestration reported `Result: PASSED`. The rerun used the writable npm cache, the original `022` umask, and two Agents file workers instead of four. Test selection, assertions, and timeouts were unchanged. |

The initial log is `/tmp/issue4149-codex-final-verification.txt`. The seven failing files exercised npm packaging or installation for the core runtime, CLI, plugins, release artifacts, Ink, MCP, and published package integrity. With `HOME=/var/empty`, npm tried to create `/var/empty/.npm` and failed with `EPERM`. A core `npm pack` dry run reproduced exit 255; the same command exited 0 with `npm_config_cache` pointed at a private writable directory. The reruns kept the empty home, UTF-8 locale, and the runner's storage isolation. No product code, test, or check changed during this verification pass, so the earlier format, lint, typecheck, and build results still apply.

The completed full run ended with `EXIT test 0` and `VERIFICATION COMPLETE 0`.

## Live smoke test

The CLI returned a haiku using Qwen4 on the R9700. This inference check was separate from the offline routing and OAuth fixtures. It does not verify live Codex quota or OAuth recovery against the reported accounts. No login was performed in this verification pass.

## Limits

- No live quota inference, account comparison, login or lock recovery was performed in this pass. Two slots tied to the same account can still hit the same quota. Recovery gives the preferred member a new chance on the next request, which can cost attempts when the provider remains limited.
- The diagnostic trace reports the routing path it observed. It does not measure live lock ownership, elapsed lock wait time or remaining quota, and it does not cover standalone requests without OAuth bucket recovery. Child agents retain their own trace rather than appending it to the parent's history.
- Lock coverage uses temporary storage and fixture processes. It does not establish safety when old clients share a lock directory with current clients.
- The child test file passes from the agents workspace. A separate invocation of the whole file from the repository root loaded repeated suites and one older proxy case failed its declarative-tool binding check. The unconditional OAuth POST case passed in both invocation modes.
