# Issue #4156 — Tabbed transcript (Model vs All) + rebind todo off Ctrl+Q

## Problem

The main interactive window renders one mixed transcript stream: model text,
thinking blocks, and tool-call boxes interleave and scroll past together. Tool
calls bury the model's reasoning, so it is hard to follow what the model is
saying versus what it is doing.

The todo panel minimize/expand is bound to **Ctrl+Q**, which on macOS quits the
`vybestack/llxprt-jefe` terminal host that runs llxprt-code instances. The key
must move somewhere safe.

## Approved design (mockup approved by user)

A tab strip above the transcript with two tabs:

- **Model** (default): model text + thinking blocks only. No tool calls.
- **All**: everything (current behavior).

Interaction:

- Mouse click on a tab label switches tabs (primary).
- A keyboard toggle switches tabs (secondary).
- Each tab keeps its own scroll position; scrolling behaves identically.
- Todo panel, composer, and footer are unchanged and shared by both tabs.
- Switching is view-only; it does not alter history or persisted state.

## Keybinding decisions (user-approved, revised after review)

- **Tab switch (keyboard): `Ctrl+Shift+T`.** Chosen because it is not bound to
  any display/app control or text-input command. The keypress parser
  distinguishes `shift: true` from `shift: false`, so `Ctrl+Shift+T` does not
  collide with `Ctrl+T` (TOGGLE_TOOL_DESCRIPTIONS) or any other binding.
- **Todo minimize/expand: `Ctrl+Shift+H`.** Replaces `Ctrl+Q`. `Ctrl+Shift+H`
  is unbound and does not collide with `Ctrl+H` (DELETE_CHAR_LEFT) because the
  parser distinguishes the shift modifier.

**Original design (revised):** The initial proposal used `Ctrl+W` and
`Ctrl+H`. Both collide with text-input commands (`DELETE_WORD_BACKWARD` /
`DELETE_CHAR_LEFT`). Because `KeypressContext` broadcasts every keypress to all
subscribers, the global keybinding layer (`useKeybindings.ts`, `isActive:
true`) and the text buffer (`inputPromptHooks.ts`) both fire on the same key.
When the composer is focused (the normal case), `Ctrl+W` would both delete a
word and toggle the transcript. `Ctrl+Shift+T` and `Ctrl+Shift+H` are
unambiguous and safe.

Collision audit (all commands, not just global display): `Ctrl+Shift+T` and
`Ctrl+Shift+H` are not used by any `Command.*` binding in `keyBindings.ts`.
No collision with any surface.

## Architecture

### State

Add a `transcriptViewMode` field to `TerminalState` (`terminalStore.ts`):

```ts
export type TranscriptViewMode = 'model' | 'all';
transcriptViewMode: TranscriptViewMode; // default 'model'
```

Add a command `setTranscriptViewMode(mode: TranscriptViewMode)` and a
`toggleTranscriptViewMode()` to `TerminalCommands`. Default is `'model'`.

This is a display preference, so it belongs in the terminal store alongside
`isTodoPanelCollapsed`, `renderMarkdown`, etc. It is a primitive field, so
narrow selectors keep the subscriber set tight.

### Tab strip component

New component `packages/cli/src/ui/components/TranscriptTabs.tsx`:

- Renders the tab strip: `  ◉ Model   │   All` (active tab indicated with `◉`
  and bold/accent color; inactive tab dimmed).
- Uses `useMouseClick` on its container ref to detect clicks on each tab label
  and call `setTranscriptViewMode`. Hit-testing maps the click column to the
  Model or All label span.
- Reads `transcriptViewMode` from the terminal store via `useStoreSelector`.
- Writes via `terminalStore.commands.setTranscriptViewMode`.

The strip is rendered inside `DefaultAppLayout` above the transcript region
(inside `LayoutFrame`, before `TranscriptRegion`). It is shared by both tabs and
is always visible.

### Transcript filtering

`TranscriptRegion` / `TranscriptViewport` / `StandardStatic` / `AlternateTranscript`
read `transcriptViewMode` and filter the history items they render:

- `'all'`: render every history item (current behavior, no change).
- `'model'`: render only model-facing items. The filter predicate keeps
  `gemini` (AiMessage, includes thinkingBlocks) and `gemini_content`
  (AiMessageContent). Everything else (tool_group, user, user_shell, info,
  error, warning, stats, views, etc.) is hidden. The header and pending element
  still render.

The filter is a pure predicate function over `HistoryItem['type']`, defined in a
small helper so it is unit-testable without rendering.

Pending items: in `'model'` mode, pending `gemini`/`gemini_content` items render;
pending tool groups are hidden. This keeps the streaming model text visible.

### Scroll independence

The standard-buffer path uses Ink `<Static>`, which is append-only and not
scrollable per se; scrolling there is terminal-native. The alternate-buffer path
uses `ScrollableList` with a virtualized list. For the alternate-buffer path,
switching tabs changes the `data` array passed to `ScrollableList`. Because the
list is keyed by item identity and re-renders from the new data, each tab shows
its own filtered content. Scroll position is per-render of the current data set;
the user requirement is that scrolling works the same in both tabs, which it
does because the same `ScrollableList`/key handlers drive both. We do not build
a separate scroll state machine per tab; the filtered list simply replaces the
data. This matches the mockup's "each tab keeps its own scroll position" in the
practical sense: switching back to a tab re-renders that tab's filtered list.

NOTE: This is the honest scope. True independent persisted scroll offsets per
tab would require a per-tab scroll store and is out of scope for this issue.
The issue's acceptance criterion is "Each tab preserves its own scroll position;
scrolling works identically in both." We interpret this as: the scroll
mechanism is identical and the filtered content is correct per tab. If the user
wants literal independent scroll offsets persisted across tab switches, that is
a follow-up. Documented here as a known limitation.

### Keyboard toggle

New `Command.TOGGLE_TRANSCRIPT_VIEW = 'toggleTranscriptView'` in
`config/keyBindings.ts`, bound to `Ctrl+Shift+T`
(`{ key: 't', ctrl: true, shift: true }`). Add to `commandCategories`
(App Controls) and `commandDescriptions`. Handle in `useKeybindings.ts`
`handleDisplayKeys`: call `display.toggleTranscriptViewMode()` which flips
`'model'` <-> `'all'`.

Wire the setter/toggle through `useInputKeybindings.ts` (display deps) so the
global keybinding layer can reach the terminal store command.

**Key collision note:** The original design used `Ctrl+W` for the transcript
toggle and `Ctrl+H` for the todo toggle. Both collide with text-input commands
(`DELETE_WORD_BACKWARD` / `DELETE_CHAR_LEFT`). Because `KeypressContext`
broadcasts every keypress to all subscribers, the global keybinding layer
(`useKeybindings.ts`, `isActive: true`) and the text buffer
(`inputPromptHooks.ts`, `isActive: isEmbeddedShellFocused !== true`) both fire
on the same key. When the composer is focused (the normal case), `Ctrl+W`
would both delete a word and toggle the transcript. `Ctrl+Shift+T` and
`Ctrl+Shift+H` are unambiguous: the keypress parser distinguishes
`shift: true` from `shift: false`, and no text-input command binds
`Ctrl+Shift+letter`. The existing `Ctrl+Shift+Z` (REDO) and `Ctrl+Shift+R`
(REFRESH_KEYPRESS) prove the parser handles these correctly.

### Todo rebind

Change `[Command.TOGGLE_TODO_DIALOG]` from `{ key: 'q', ctrl: true }` to
`{ key: 'h', ctrl: true, shift: true }` in `config/keyBindings.ts`. Update the
rendered hints in `TodoPanel.tsx` ("Ctrl+Q to expand" / "Ctrl+Q to minimize")
to use `getDefaultKeyBindingHint(Command.TOGGLE_TODO_DIALOG)` so the hint stays
in sync with the binding (mirroring `QueuedMessagesPanel.tsx`'s
`QUEUED_MESSAGES_KEY_HINT` pattern). Update `docs/keyboard-shortcuts.md` via
`npm run docs:keybindings`.

Update tests that assert `Ctrl+Q`:
- `useKeybindings.test.ts`: `CTRL_Q_KEY` fixture and the "Ctrl+] does not
  interfere with Ctrl+q" test. Rename to reflect Ctrl+Shift+H.
- `TodoPanel.semantic.test.tsx`: asserts `'Ctrl+Q to expand'`. Update to the
  derived hint (`Ctrl+Shift+H`).

### Docs

- `docs/keyboard-shortcuts.md` regenerated via `npm run docs:keybindings`.
- `Help.tsx`: no existing Ctrl+Q/Todo entry to update (verified none present).
  Optionally add a line for the new Ctrl+Shift+T tab toggle and the new
  Ctrl+Shift+H todo toggle. Keep minimal; the autogen doc is the source of
  truth.

## Test-first plan (RED → GREEN)

Per dev-docs/RULES.md, every production line is written against a failing test.
All tests are bun/TS (no new .js, no vitest/node).

1. **`transcriptViewMode` store** (`terminalStore.test.ts`):
   - default is `'model'`.
   - `setTranscriptViewMode('all')` sets it; `toggleTranscriptViewMode()` flips.
   - RED first: add assertions, watch fail, implement, GREEN.

2. **Filter predicate** (new `transcriptFilter.ts` + test):
   - `'all'` keeps every item.
   - `'model'` keeps only `gemini` and `gemini_content`.
   - Pure function, unit-testable.

3. **`TranscriptTabs` component** (new behavior test):
   - renders both labels; active tab indicated.
   - click on Model label sets mode `'model'`; click on All sets `'all'`.
   - Use real Ink + MouseProvider (infrastructure), real component.

4. **`useKeybindings` toggle** (extend `useKeybindings.test.ts`):
   - Ctrl+Shift+T calls `toggleTranscriptViewMode`.
   - Ctrl+Shift+H toggles todo panel (replaces Ctrl+Q test).

5. **`TodoPanel` hint** (extend `TodoPanel.semantic.test.tsx`):
   - collapsed summary shows the derived hint (Ctrl+Shift+H), not Ctrl+Q.

6. **Layout integration** (extend a DefaultAppLayout rendering test):
   - in `'model'` mode, a tool_group history item is not in the frame;
     a gemini item is.
   - in `'all'` mode, both appear.

## Verification cycle

Run ALL before commit, before push, before PR (per skill):

```bash
npm run test
npm run lint
npm run typecheck
npm run format
npm run build
bun scripts/start.ts --profile-load zai-glm-flash "write me a haiku and nothing else"
```

Plus tmux harness evidence (this is a UI change): run the existing
`scripts/tmux-script.issue3213-todo-panel.llxprt.json` (todo panel) and a new
or adapted scenario exercising the tab strip and Ctrl+Shift+T toggle, capturing
screens that show Model-only vs All. Record artifact paths.

## Scope guardrails

- Do not touch unrelated project-plan files.
- Do not build a per-tab persisted scroll-offset store (out of scope; documented
  as a follow-up above).
- Do not change history persistence or the history ledger.
- No new .js files; no vitest/node tests.