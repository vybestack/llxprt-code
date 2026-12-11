# Issue #4156: Model and All transcript tabs

## Purpose

The transcript mixes model responses, thinking, user messages, and tool activity. The alternate-buffer interface provides a Model view for following model output and an All view for the complete transcript.

The todo panel also needs a toggle that does not interfere with the existing text-editing shortcuts.

## Current behavior

### Alternate-buffer interface

The default alternate-buffer UI has two tabs:

- **Model** is the default. It keeps model and thinking transcript rows. An active approval is surfaced separately, rather than hidden with other non-model rows.
- **All** shows the complete transcript.

F6 switches between Model and All. F10 toggles the todo panel. These bindings leave the existing Ctrl+W and Ctrl+H editing aliases unchanged.

Each tab has one session-local bookmark. A bookmark records an item key and an intra-item offset, or follows the tail when the view is at the end. Bookmarks reset when the history epoch changes.

### Standard scrollback and accessibility

Standard/native terminal scrollback and screen-reader output retain the complete linear transcript. They do not show transcript tabs or apply the Model filter.

The choice between native scrollback and an in-app viewport remains open. Work on replacing native scrollback with an in-app viewport is awaiting user direction.

## Implementation notes

The tabbed view is specific to the alternate-buffer UI. The Model filter retains model and thinking rows, while active approval is handled separately so the user can still act on it. The All tab presents the complete transcript.

Tab selection is a view operation. Scroll position is tracked locally for each tab during the session, using the history item's key and the offset within that item. When the view follows the transcript tail, that state is recorded as tail-following. A history epoch change clears the bookmarks because item identity and position may no longer be valid.

F6 switches transcript tabs in the alternate buffer. F10 toggles the todo panel in both buffers. Neither shortcut changes the Ctrl+W or Ctrl+H editing bindings.

## Regression coverage

The working tree includes regression coverage for:

- The real key parser and F6/F10 handling, including preservation of Ctrl+W and Ctrl+H editing aliases.
- The shared alternate-buffer approval panel in a small terminal, including paging through a long shell command with `[` and `]` and switching tabs with only one active set of choices.
- Per-tab bookmarks, item-key and intra-item offset restoration after trimming, and tail following.
- Tmux tab switching, including a focused shell that stays visible and accepts input across tab changes without receiving the F10 todo shortcut.
- A notice in Model when `/help`, an unknown slash command, or `/memory refresh` writes output to All. Refresh checks the active tab when it writes progress, success, or error output. It does not show a notice in All or the standard buffer.

Full verification is not yet complete. Other commands that still use registration-time history writers are outside this notice fix. Streaming rows still share a pending bookmark key across turns and do not carry that identity into committed history.

## Open decision

Native scrollback and screen-reader output currently provide the complete linear transcript without tabs. Replacing native scrollback with an in-app viewport would change that behavior. Await user direction before pursuing that change.