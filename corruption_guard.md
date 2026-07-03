## Corruption-Prevention Guards

The first four guards are the original corruption protections. Guards 5–7 were
added 2026-06-19 to close a **connection-profile async-reload race**: switching
the connection profile (`/profile`) makes SillyTavern reload the current chat
*asynchronously*, so for a moment the `chat` array is empty or only partially
populated. Reading it in that window produced a bogus "No messages to summarise",
silently-lost re-summarisations, and false "came back short" aborts — all on
large chats, where the reload takes longest.

1. **`IsChatSafeToSave()`** — Returns `false` if the chat array is empty/invalid. A "dead man's switch" before *any* write.

2. **Partial-reload guard in `SaveAndReloadChat()` (wait-then-verify)** — Captures the exact length being written, calls `saveChat()` (the good file is now on disk), then after `reloadCurrentChat()` **waits for the chat to repopulate to at least that length** via `WaitForChatReady()` before judging it. `reloadCurrentChat()` can resolve *before* the array has finished its async lazy-load, so the previous *immediate* length check produced false "came back short" aborts that reverted perfectly good saves (the visible symptom: a re-summarise that "didn't save" and snapped back to the old summary). Waiting eliminates those false positives while still catching a genuinely truncated reload — if the chat never recovers within the timeout the operation aborts and nothing is allowed to write the truncated copy back over the good file. On a genuine failure callers also skip their follow-up `BringIntoView`.

3. **Non-destructive migration on chat open (`OnChatChanged`)** — Migration fires on chat open, when a very large chat may not have finished loading, and a partial load is indistinguishable from a genuinely small chat. So it runs **in memory only and never saves on open**. `MigrateChat()` is additive (moves embedded originals → metadata store, strips swipe-copy bloat) and can no longer delete anything, so running it on a partial chat cannot lose data. It is persisted later by the next guarded operation or by SillyTavern's own autosave once the user acts.

4. **Deferred, guarded garbage collection (`GarbageCollectStore()`)** — Deleting dangling store entries is destructive (an unloaded message's originals look unreferenced), so it was removed from the open path. It now runs only inside `SaveAndReloadChat()`, during an explicit user operation on a chat that is actually loaded.

5. **`WaitForChatReady()` — reload-settle helper (new)** — Shared primitive behind guards 2, 6, and 7. Polls `SillyTavern.getContext().chat` until it is back to at least the expected length and returns a fresh context, or returns `null` if it never recovers within a timeout (~10 s). Callers that get `null` must abort cleanly — never read or splice a chat that hasn't settled.

6. **Profile-swap reload race in `GenerateSummaryAI()` (new)** — The summary connection-profile swap runs *before* the prompt is built. The originals are sliced only after `WaitForChatReady()` confirms the chat has settled; previously the swap's in-flight reload could hand `chat.slice()` an empty range, surfacing as a false "No messages to summarise. Are all messages in the selected range hidden or blank?". Before splicing the originals out, it also verifies they are still exactly where expected (`chat[start] === originals[0] && chat[end] === originals[last]`); if a late reload shifted them it aborts cleanly rather than splicing blind and corrupting the chat.

7. **Detached-summary guard in the re-summarise / regenerate path (new)** — The summary message object is captured *before* the profile swap; the swap's reload replaces chat objects, so writing the regenerated text to the captured reference would be silently lost on save (the message that actually got saved still held the old text). After `WaitForChatReady()`, the path re-finds the **live** summary by its store ref (`ILS_Data.Ref`) and operates on that object and its current index. It aborts cleanly if the summary can't be re-located after the swap.

## Summary of All Safety Layers (Defense in Depth)

| Layer | What It Prevents |
|-------|-----------------|
| `BringIntoView` bounds check | `/chat-jump` warnings on out-of-range scroll |
| `summaryIndex > -1` guards | Writing summary text to wrong/missing message |
| `IsChatSafeToSave()` pre-save | Writing empty/corrupted chat to disk |
| `SaveAndReloadChat` partial-reload guard (wait-then-verify) | False aborts from an async-lazy-load reload **and** saving over a good file after a genuinely empty/partial reload |
| `WaitForChatReady()` settle helper | Reading/splicing the chat mid-reload (empty/partial array) |
| `GenerateSummaryAI` post-swap slice + splice-intact check | False "No messages to summarise"; splicing a shifted/truncated chat |
| Re-summarise re-find by ref | Regenerated text written to a detached pre-swap object (silent loss) |
| Additive-only migration on open | Truncating an unfinished chat by saving during load |
| Deferred `GarbageCollectStore` | Deleting still-referenced originals from a partial view |
| Ref-based summary location | Index-shift corruption during async generation |
| `operationLock` | Concurrent operations corrupting state |

## Known interaction — auto-jump during profile swap-back

`SwapBackFromSummaryProfile` issues a second `/profile` (back to the user's
profile), which triggers **another** async chat reload after the save. The
follow-up `BringIntoView` auto-scroll can fire while that reload is still
re-rendering, producing a double jump and a benign `/chat-jump … element not
found` warning. Disabling "auto jump to summary" (the `autoScroll` setting)
avoids it entirely. A robust alternative (not yet applied): have `BringIntoView`
poll for the target message's DOM element before scrolling and skip silently if
it never renders, so the scroll lands once after the swap-back reload settles.
