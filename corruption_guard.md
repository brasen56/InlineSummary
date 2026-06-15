## Corruption-Prevention Guards Added

1. **New `IsChatSafeToSave()` function** — Returns `false` if the chat array is empty/invalid. Acts as a "dead man's switch" before *any* write.

2. **Pre-save guard in `SaveAndReloadChat()`** — Now validates the chat is safe *before* the first `saveChat()` call, not just after the reload. Prevents writing a corrupted/empty chat even on the first save.

3. **Pre-save guard in the migration path** (`OnChatChanged`) — This was the gap. The migration save now goes through `IsChatSafeToSave()` before `saveChat()`, so a corrupted/empty chat state can never be written to disk.

## Summary of All Safety Layers (Defense in Depth)

| Layer | What It Prevents |
|-------|-----------------|
| `BringIntoView` bounds check | `/chat-jump` warnings on out-of-range scroll |
| `summaryIndex > -1` guards | Writing summary text to wrong/missing message |
| `IsChatSafeToSave()` pre-save | Writing empty/corrupted chat to disk |
| `SaveAndReloadChat` post-reload guard | Saving again after an empty reload |
| Ref-based summary location | Index-shift corruption during async generation |
| `operationLock` | Concurrent operations corrupting state |
