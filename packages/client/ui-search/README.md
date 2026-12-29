---
description: "The ⌘F message search overlay: streamed Host full-text results rendered as addressable hits, with matched-span highlighting and keyboard navigation."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-search

English | [中文](README.zh.md)

## Summary

`dsh-client-ui-search` puts one search field over every Session in the Workspace. Typing streams ranked full-text results from `session/searchStream` (backed by `ctx.sessionSearch`) and paints each hit with its title and highlighted excerpt. Enter opens the selected hit at its matched message position when present; Escape dismisses the overlay. The panel debounces keystrokes, cancels superseded streams, preserves earlier pages while loading more or retrying during index preparation, and keeps archived visibility synchronized live.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

## Use this package

Press ⌘F on macOS, or Ctrl+F on Windows and Linux, anywhere in the desktop window. The browser build uses ⌘⌥F, because ⌘F and ⌘⇧F belong to the browser and to the existing Session search there; both entry points are the same command, `search.messages`, so remapping one remaps the other. Inside a CodeMirror editor (`.cm-editor`), the unmodified default Mod+F passes through to the editor while remapped bindings and menu invocations still open the panel.

The overlay owns the query, the accumulated hits, the keyboard selection, and the current stream coverage flags. It never owns transport state — every read goes through `ctx.sessions.searchStream`, which streams `matches` batches followed by a `done` frame reporting `hasMore`, `available`, `complete`, and optional index `progress.state`.

## Understand the implementation

`src/client/index.ts` holds the plugin body: it registers the dictionaries, the shortcut, and the `shell.overlay` entry, and owns the debounced stream lifecycle. Queries are sanitized before sending (NUL bytes stripped and length clamped to 500 UTF-16 code units without splitting surrogate pairs). Sequence and stream counters discard frames from superseded reads, while frozen prior pages (`before`) stay separate from the active window (`windowItems`) so bounded exponential-backoff indexing retries never overwrite loaded pages or flicker the list blank.

`src/client/state.ts` defines `SearchPanelState`, `SearchResultRow`, and field/highlight types derived from `SessionSearchItem`. `src/client/SearchPanel.tsx` is pure presentation: it receives the snapshot and callbacks through the slot's inject face and holds no service of its own.

Continuation follows the Host's `done.hasMore` flag: loading more freezes prior hits into `before` and requests `{ expanded: true, seen, continuation: true }`, stopping if `hasMore` is false or an expanded window adds no unseen hits. Archiving a Session hides its row locally without a Host round-trip; unarchiving triggers a fresh read so newly restored Sessions can appear.

## Further Exploration

- [Session search](../../session-search/session-search/README.md) defines `ctx.sessionSearch`, the standalone full-text search service and stream frames.
- [Session controller](../../api/session-controller/README.md) owns the `session/searchStream` Remote and its Client `ctx.sessions.searchStream` method.
- [Web client](../../../docs/subsystems/web-client.md) describes the slot and inject conventions this package follows.

## Model Experience

None, as this package renders search results for a human and touches no prompt, message, schema, stream, or tool result. The indexed content it displays belongs to Sessions the model already sees through their own transcripts.

#### KV Cache effect

None; the package never assembles or sends provider requests.

## Known Limitations and Deferred Work

- Content hits pass `revealSeq` so the Session's transcript lands on the matched event; title hits carry no `seq` and open the Session directly.
- The panel reads the Host's index as it stands. When `available` is `false`, the panel shows an unavailable notice; while `complete` is `false` and indexing is running, it retries up to a bounded cap before showing an incomplete-result warning.
- Results are flat rather than grouped by Session; the grouping alternative was drawn and deferred.
- Archived Sessions are excluded from results, matching the default sidebar view; there is no "include archived" option yet.
- `tool-call` excerpts decode JSON escape sequences while remapping highlight offsets; other fields collapse whitespace while preserving literal punctuation.

### Dev Note

The dictionaries own every visible string, so the panel carries no literal copy. Row highlighting derives from the `[start, end)` UTF-16 highlight spans the Host returns, validated, remapped through readable text normalization, snapped off UTF-16 surrogate pairs, merged across overlaps, and lead-trimmed before the first hit without re-searching the excerpt.
