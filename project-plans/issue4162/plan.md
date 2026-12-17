# Issue #4162: Reliable claudecode bucket selection and failover

`PLAN-20261217-ISSUE4162` · Branch `issue4162` · Baseline `f071350430`

[Issue #4162](https://github.com/vybestack/llxprt-code/issues/4162) follows #4149. With `default` live and `claudius` out of its weekly quota, sessions keep landing on `claudius`, wait out its Retry-After, and end with a 429 or `AllBucketsExhausted`. This plan fixes five causes. Each phase is test-first and follows dev-docs/RULES.md: behavioural tests through real seams, no mock theater, and fixtures that replace only transport I/O and the OS keyring adapter.

## Observed evidence (do not re-derive)

- Linux reports, 2026-12-17: `Provider retries exhausted after 6 transport attempts: This request would exceed your account's rate limit` (single slot retried); `default: provider-failed - claudius: rate-limited` (live slot failed with connection errors at load average 46, dead slot returned 429, request ended); `default: no-token - claudius: rate-limited`; `OAuthSlotPoolError pool-empty` while both credentials were stored.
- macOS: a presence-only probe of `@napi-rs/keyring` from an SSH session returns NULL for both `claudecode:*` entries and an empty `findCredentials`, while the GUI session sees both. From SSH, `setPassword` throws `Platform failure: User interaction is not allowed.` (errSecInteractionNotAllowed). `/provider claudecode` from SSH opens the paste-code login dialog.
- Claude subscription 429s carry `anthropic-ratelimit-unified-status: rejected`, `anthropic-ratelimit-unified-representative-claim` (`five_hour`, `seven_day`, `seven_day_opus`, `seven_day_sonnet`, `seven_day_overage_included`, `overage`) and `anthropic-ratelimit-unified-reset` (epoch seconds), plus `retry-after`. These headers are undocumented and reverse-engineered by several projects; parse them defensively because they are external input.

## Phase A: classify Anthropic subscription rejections as quota exhaustion

Code: `packages/providers/src/utils/quotaExhaustion.ts` (`isQuotaExhaustionError`), consumers in `retryFailureTaxonomy.ts`, `retryFailoverLogic.ts`, `routingTrace.ts`.

- Add a parser `readAnthropicUnifiedRejection(error)` that reads headers from the same shapes `retryAfterHeader.ts` reads (`error.headers` as `Headers` or a plain record, then `error.response.headers`). It returns `{ claim: string | undefined; resetAtMs: number | undefined }` only when the status is 429 and `anthropic-ratelimit-unified-status` is `rejected`, otherwise `undefined`.
- `isQuotaExhaustionError` returns true for such a rejection. This makes the same-slot retry stop (`isRetryableFailure` already returns false for quota), makes `shouldAttemptFailover` fail over on the first rejection (`flags.isQuotaExhausted`), and records `quota-exhausted` as the bucket reason. Move the shared header reader out of `retryAfterHeader.ts` into a small helper both modules use, rather than duplicating it.
- A 429 without the unified headers (the #4149 fixture) keeps its current `rate_limit` classification and same-slot retry behaviour. Do not change that test's expectations.

Tests (red first):
- Unit: parser over a `Headers` instance, a plain record with mixed-case names, `response.headers`, a non-429 with the header, `allowed` / `allowed_warning`, missing reset, non-numeric reset.
- Behavioural, using the #4149 routing harness (`packages/providers/src/__tests__/helpers/issue4149-routing-harness.ts`) with a 429 carrying `unified-status: rejected` and `retry-after: 3600` on slot A: wire order is A then B, B serves, the routing trace reports `quota` for A, and no same-slot retry of A happens.
- Single-slot profile with the same 429: the request fails with the quota rejection after one send instead of retrying six times.

## Phase B: do not wait on the old credential's Retry-After after switching

Code: `RetryOrchestrator.handleFailoverDecision`.

- After a successful switch to a slot that has not been tried in this request, continue with no delay when the rejection belonged to the credential (quota, payment, auth). Its Retry-After says nothing about the next credential.
- A provider-wide condition (overload, throttle, server error) keeps the #1564 backoff after a switch, including its Retry-After. `RetryOrchestrator.failover-backoff.test.ts` stays unchanged.
- When the switch revisits a slot (Phase C), apply ordinary exponential backoff from `state.currentDelay`, ignoring any Retry-After from the other slot's error.
- Tests: a 429 subscription rejection with `retry-after: 300` on A and success on B completes inside a 15-second test timeout. Before the change, all seven #4162 routing tests timed out on the 300-second wait.

## Phase C: revisit a transiently failed slot before declaring exhaustion

Code: `BucketFailoverHandlerImpl.rotateRequestSlot` and `unvisitedAlternativeCount`, `retryBucketRecovery.slotFailoverThreshold`.

- A reason is transient when it is `provider-failed` (connection error, timeout, server error) or `lock-wait-failed`. Every other reason holds for the rest of the request. `rate-limited` stays non-revisitable: the slot already had its same-slot retries, and the #4149 tests pin one visit per slot for a plain throttle.
- When no untried slot remains, rotate to a tried slot whose recorded reason is transient and that has not been revisited in this request, preferring the original start slot. Each slot is revisited at most once per request, which keeps the #4149 rule that the request does not bounce between slots. The shared transport budget still caps total sends.
- `AllBucketsExhausted` is thrown only when every slot has a terminal reason, or a revisit has already been spent for every transient slot, or the budget is gone. The reasons map keeps each slot's latest reason.
- Tests (harness): A fails twice with a connection error, B returns a quota rejection, A then succeeds: wire order `A, A, B, A`, the request serves, the next request starts at A. A connection errors throughout and B quota-rejects: the request ends with `AllBucketsExhausted` listing `A: provider-failed, B: quota-exhausted` after A is revisited once, and total sends never exceed the budget. Existing #4149 ordered-failback and Codex three-slot tests stay green unchanged.

## Phase D: remember exhausted slots across requests and sessions

New module `packages/providers/src/auth/oauthSlotCooldowns.ts`, wired through `OAuthSlotRecovery.createSession` and `OAuthRequestSession.recordSuccess`.

- Record `{ provider, slot, scope, resetAtMs, recordedAtMs }` when a slot fails with a quota rejection that carries a reset time (Phase A parser; fall back to `retry-after` when the unified reset is missing; record nothing when neither is present). `scope` is `account` for `five_hour`, `seven_day`, `overage` and unknown claims, or a model family for `seven_day_opus` (`opus`), `seven_day_sonnet` (`sonnet`) and `seven_day_overage_included` (`fable`).
- Persist to `<Storage.getGlobalLogDir()>/oauth/slot-cooldowns.json` so every llxprt process on the machine shares it. Write to a temporary file in the same directory and rename. Read the file at request admission; drop entries whose reset time has passed. A missing file means no cooldowns. A corrupt file is logged at debug level and treated as empty, because it is local state any process may be rewriting, and the next write replaces it. Tests must point the store at a temporary directory through injection, never the real user directory.
- At admission, order the slots so a slot cooling down for this request's scope (account-wide, or matching the request's model family) moves behind every slot that is not cooling down. Among cooling slots, the soonest reset goes first. The starting-slot preference applies only among slots that are not cooling down. If every slot is cooling down, keep that order and try them; do not fail without a send.
- The model family needs the request's model: add an optional `model` to `BucketRequestAdmission`, filled from the request options in `admitBucketRecovery`. When the model is unknown, apply only account-wide cooldowns.
- A successful response on a slot clears that slot's cooldown entries for the provider. A manual `/auth <provider> switch <slot>` clears that slot's entries too, so the user can override a stale record.
- Tests: a fresh `OAuthSlotRecovery` (a new process) that shares only the cooldown directory with an earlier one starts on B after A was quota-rejected with a future reset, sends nothing to A, and starts on A again once the injected clock passes the reset. An Opus-only claim on A does not demote A for a Sonnet request. A success on A clears its entry. A corrupt file does not break admission.

## Phase E: tell an unreachable keychain apart from a missing token

Code: `packages/storage/src/secure-store/classify-error.ts`, `secure-store.ts` (`get`, `list`, `isKeychainAvailable`), `packages/auth/src/keyring-token-store.ts`, `packages/providers/src/auth/token-store-outage.ts` and its callers.

- Classify `User interaction is not allowed` (errSecInteractionNotAllowed) as `LOCKED`. The existing #2928 latch in `keyring-session-state.ts` already disables the keyring for the process on `LOCKED`, and its remediation already says to restart after unlocking; keep that policy. Record the code that tripped the latch so callers can tell a locked keychain from an absent backend.
- (Superseded by the review outcome below: the check is an explicit `assertKeychainReachable()`, not part of `get`/`list`.) The native binding turns this read failure into null (#3067), so a read alone cannot detect it. In `SecureStore.get` and `SecureStore.list`: when the keyring returns null or no accounts and there is no fallback file, run the availability probe (or consult the latch). If the probe's write failed with `LOCKED`, or the latch was tripped by `LOCKED`, throw `SecureStoreError('LOCKED')` with this remediation: "The macOS login keychain is not reachable from this session (an SSH session, or a tmux server first started over SSH). Run `security unlock-keychain ~/Library/Keychains/login.keychain-db` in this session and restart llxprt, or start llxprt from the desktop session." A probe that fails for any other reason keeps today's behaviour, so a headless Linux machine with no Secret Service still reports a missing token and can log in through the encrypted fallback. A fallback file, when present, still wins.
- `SecureStore.list` with a reachable keyring that returns zero accounts for the service re-reads up to `KEYRING_NULL_CONFIRMATION_READS` times before accepting an empty listing, matching `readKeyringConfirmingNull`.
- `KeyringTokenStore.getToken` and `listBuckets` rethrow `LOCKED`. `rethrowIfStoreOutage` treats `LOCKED` as an outage alongside `RUNTIME_REPLACED`, so the token access paths, slot recovery and `/provider` switching surface the remediation instead of reporting `no-token` or opening the login dialog.
- Tests: an injected keyring adapter whose `setPassword` throws `User interaction is not allowed` and whose reads return null makes `getToken` reject with `LOCKED`, makes an `{all}` request fail with that remediation and no send, and makes `/provider claudecode` (CLI command test through its operations seam) report the remediation without opening the OAuth dialog. An adapter whose probe fails with `access platform storage` keeps returning null and allows login. An adapter that returns an empty listing once and then the stored accounts yields the full `{all}` pool.

## Review outcome (round 1)

An independent review found two HIGH regressions in the first Phase E design, which put the locked-keychain check inside the generic `SecureStore.get()` and `list()`. Both were reproduced and fixed:

- Tool keys stored in their own encrypted file were unreachable from an SSH session, because `ToolKeyStorage` falls through to its file only on `UNAVAILABLE`. The check now lives in an explicit `SecureStore.assertKeychainReachable()`. Only `KeyringTokenStore.getToken` (on a miss) and `listBuckets` (on an empty listing) call it. `tool-key-storage.locked-keychain.test.ts` guards the regression.
- A locked Linux Secret Service collection ("object locked") already classified as `LOCKED` and would have blocked the #2928 encrypted-file login with a macOS-only remediation. The hard failure is now keyed to errSecInteractionNotAllowed ("User interaction is not allowed") through a separate session flag, so a locked Linux collection keeps the fallback. A storage test covers the Linux message.

The MEDIUM and LOW findings fixed in the same round:

- A served request now clears only the cooldowns that bind its model, and only those recorded before the request was admitted (`recordedAtMs`). A Sonnet success no longer erases an Opus-only cooldown, and a slow request cannot clear a newer record from another process.
- The availability probe runs at most once per store, and only on an OAuth miss.
- The routing harness uses the real `FileSlotCooldownStore` in a per-harness file instead of a second in-memory implementation.
- The reset taken from provider headers is capped at 8 days.
- A failed temp-file cleanup is logged instead of thrown.
- Unit tests cover the header parser and the quota window.
- The single-bucket test asserts the 429 rejection.

Deferred, as follow-ups:

- A slot that reads as `no-token` is still terminal for the request. The reported `default: no-token` on Linux came from keyring reads that return null. #3965 already re-reads three times; a request-level re-read would be another layer of retries on the same read, so this waits for evidence that the three re-reads are not enough.
- `/auth <provider> login <slot>` and logout do not clear that slot's cooldown. A successful request or `/auth <provider> switch <slot>` does.
- A strict listing in a session whose keychain is locked returns only the buckets held in encrypted fallback files, without the lock error, when any exist. The lock is reported only when no bucket is found.
- There is no CLI-level test of `/provider claudecode`. The routing and `authenticate` tests cover the behaviour below the command. (The revisit backoff is covered by `issue4162.switched-send-delay.test.ts`.)

## Review outcome (round 2)

A second full review found that calling `assertKeychainReachable()` on every `getToken` miss made one unreadable bucket fail the whole request, even when another bucket was readable from the encrypted fallback. It also blocked `/auth login` and `/auth logout` over SSH. Reclassifying "User interaction is not allowed" as `LOCKED` made the first tool-key save over SSH fail. Phase E was narrowed so ordinary reads and writes behave exactly as on `main`:

- "User interaction is not allowed" stays `UNAVAILABLE`, so nothing latches and every SecureStore consumer keeps the encrypted fallback. Only a separate session flag records it.
- `KeyringTokenStore.getToken` no longer checks the keychain. Each bucket is read on its own, and a missing one is skipped as before. A routing test serves from a bucket in the fallback while the keychain is locked.
- Only `KeyringTokenStore.listBuckets`, when it finds no bucket at all, asks `assertKeychainReachable()`. An `{all}` request then reports the locked keychain instead of "No OAuth credentials are stored".
- The probe runs only on macOS (`detectSessionLockedKeychain`, default `process.platform === 'darwin'`), so Linux and Windows do no extra keyring work.
- `rethrowIfStoreOutage` is unchanged from `main`.
- Smaller fixes in the same round:
  - Admission resolves the model the way the send does (falling back to the provider default), so per-model cooldowns match.
  - `consumeSwitchedSendDelay` is named for its side effect.
  - The no-wait test asserts elapsed time.
  - A tool-key save test was added.

Deferred, as follow-ups:

- Ordered-bucket requests in an SSH session still report `no-token` and `/provider claudecode` still offers a login, as on `main`. A login there writes a second copy of the credential to the encrypted fallback. Telling the user about the lock at that point needs a check in the interactive login path, which the review showed must not block explicit `/auth` commands. The troubleshooting page explains the state and the unlock command.
- The cooldown file has no cross-process lock. Interleaved writers can lose one update, which costs at most one extra rejected send.
- `assertKeychainReachable` is optional on `ISecureStore`, so test doubles need no change.
- No test covers `/auth <provider> switch <slot>` clearing a cooldown, or Codex quota errors recording cooldowns through the Retry-After fallback. That Codex path is intended: an exhausted Codex bucket is benched the same way.

## Review outcome (round 3, reviewer subagent on the commit)

The review passed with no HIGH findings. Fixed in response:

- The keychain check moved out of `KeyringTokenStore.listBuckets`, so `/auth` status, switch, logout and usage lookups for a provider with no buckets list an empty result again instead of failing. It now runs only where a request has found no credential at all:
  - an empty `{all}` pool, in `OAuthSlotRecovery.enumerate`;
  - every visited bucket reporting `no-token`, in `explainMissingCredentials` on the `AllBucketsExhausted` path.
  That second point covers the reported ordered-bucket SSH symptom (`claudius: no-token - default: no-token`). It is on the request-failure path, so explicit `/auth login` and `logout` are not affected. The store side is the optional `TokenStore.assertCredentialsReadable()`.
- `seven_day_overage_included` and any other unknown claim bench the whole account. Only `seven_day_opus` and `seven_day_sonnet` are family scopes.
- Cooldown file writes through one store are serialised, so concurrent requests on one OAuth manager no longer drop each other's record. The queue and the keychain-locked flag are instance state, not module state, so the runtime-boundary audit needs no new baseline entries. A record whose reset has already passed is not written, and a reset read from the shared file is capped at 8 days.
- The empty-listing re-read applies only to strict (OAuth) listings.
- The docs state that a success clears only the records that applied to the served model, and give the Windows path.
- The revisit delay test asserts a bounded positive delay rather than the jitter band.

Deferred:

- A revisit reached through `skipUnreadableSlot` goes out without the revisit backoff. The slot already had its same-slot retries.
- `/provider claudecode` over SSH still offers a login. The session flag is not cleared if the keychain becomes readable later in the same process.
- `slotCooldowns` stays on the OAuth manager's runtime dependency bag, which already carries the cache-invalidation hook.
- There is no harness test of `/auth switch` clearing a cooldown.

## CI and CodeRabbit (PR #4163)

The runtime-boundary audit rejected two new pieces of module-level state: the cooldown write queue and the keychain-locked session flag. Both now live on their instances (`FileSlotCooldownStore`, `SecureStore`), and `keyring-session-state.ts` matches `main` again.

CodeRabbit findings addressed:

- Claim-to-family lookup uses a `Map`, so `constructor` and `__proto__` claims bench the whole account rather than resolving to inherited properties.
- Recording a cooldown for a scope that is already out keeps the later reset. A five-hour rejection inside a weekly window no longer shortens the bench. Only a served request or an explicit switch clears it early.
- A Retry-After fallback is persisted uncapped (`getReportedRetryAfterMs`), then capped at 8 days. The five-minute cap stays on retry sleeps, and `getRetryAfterDelayMs` behaves exactly as before.
- The keychain probe is shared only while in flight. A keychain locked after an earlier passing check is detected once the availability cache expires.
- A single-bucket load-balancer member with no readable credential also gets the unlock remediation (`dispatchBoundWithoutRecovery`).
- Admission model: `ProviderManager`'s `runtimeNormalizer` fills `resolved.model` from the invocation policy before any provider runs, and fails if it cannot. The admission fallback is reached only by direct provider calls. A routing test sends with the model from the session policy alone and confirms it is admitted as that model.

Not changed: there is no cross-process lock on the cooldown file. It is advisory. A lost record costs one immediate 429 from the dead bucket, which records it again; with phase B there is no wait. A lock would add a lock-file failure mode to every rejection.

## Out of scope

- Fixing two Secret Service daemons on the Linux box (`ksecretd` and `kwalletd6`) is host configuration. It will be noted in the PR body.
- A proactive `/api/oauth/usage` poll at admission. The response headers and the shared cooldown file cover the reported failures without an extra request per prompt.

## Verification

Full cycle from the issue workflow: `npm run test`, `npm run lint`, `npm run typecheck`, `npm run format`, `npm run build`, then the smoke test with the Qwen4 R9700 profile (`bun scripts/start.ts --profile-load qwen4-r9700-degima "write me a haiku and nothing else"`). Focused suites run from each owning workspace with `bun test`.
