## Corruption-Prevention Guards

1. **`IsChatSafeToSave()`** — Returns `false` if the chat array is empty/invalid. A "dead man's switch" before *any* write.

2. **Partial-reload guard in `SaveAndReloadChat()`** — Captures the exact length being written, then after `reloadCurrentChat()` refuses to continue if the chat comes back **shorter than what was saved** — i.e. empty *or* only partially loaded (common on very large chats). The save already wrote the good file, so the operation aborts and nothing is allowed to write the truncated copy back over it. Callers skip their follow-up `BringIntoView`, which also clears the `/chat-jump … Max index: 0` warning that was the visible symptom.

3. **Non-destructive migration on chat open (`OnChatChanged`)** — Migration fires on chat open, when a very large chat may not have finished loading, and a partial load is indistinguishable from a genuinely small chat. So it now runs **in memory only and never saves on open**. `MigrateChat()` is additive (moves embedded originals → metadata store, strips swipe-copy bloat) and can no longer delete anything, so running it on a partial chat cannot lose data. The migration is persisted later by the next guarded operation or by SillyTavern's own autosave once the user acts.

4. **Deferred, guarded garbage collection (`GarbageCollectStore()`)** — Deleting dangling store entries is destructive (an unloaded message's originals look unreferenced), so it was removed from the open path. It now runs only inside `SaveAndReloadChat()`, during an explicit user operation on a chat that is actually loaded.

## Summary of All Safety Layers (Defense in Depth)

| Layer | What It Prevents |
|-------|-----------------|
| `BringIntoView` bounds check | `/chat-jump` warnings on out-of-range scroll |
| `summaryIndex > -1` guards | Writing summary text to wrong/missing message |
| `IsChatSafeToSave()` pre-save | Writing empty/corrupted chat to disk |
| `SaveAndReloadChat` partial-reload guard | Saving over a good file after an empty **or partial** reload |
| Additive-only migration on open | Truncating an unfinished chat by saving during load |
| Deferred `GarbageCollectStore` | Deleting still-referenced originals from a partial view |
| Ref-based summary location | Index-shift corruption during async generation |
| `operationLock` | Concurrent operations corrupting state |
