# Issue #4147: Send TODO continuations without replaying user input

## Plan

1. Add behavioral tests that drive the real stream orchestrator and TODO continuation service. Capture outbound requests and inspect history. Verify the regular and pending escalation paths carry their reminder without replaying the prompt or the complexity suffix. Retain coverage that a successful `todo_pause` ends the turn without a follow-up.
2. Run the new tests before the fix and confirm the request or history assertions fail because the original prompt is replayed.
3. Build each continuation from fresh content. Keep reminder selection, retry limits, and the original request used by transport retries unchanged. If the pending reminder clears before dispatch, the follow-up must not fall back to user content or send an empty request.
4. Run focused tests and the repository verification cycle, then address review and CI findings within the issue scope.
