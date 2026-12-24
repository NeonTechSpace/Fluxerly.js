---
"@neontechspace/fluxerly": patch
---

### Keep one message when panel syncs overlap

Two `syncPanel` or `syncPanelEffect` calls for the same new panel no longer post two messages. Syncs of one channel through the same client now run in the order they were called, so the second one loads the ID that the first one saved and edits that message. The content of the last call stays, and a failed or cancelled call does not stop the ones after it. Different panels in one channel still get their own messages

Read the storage inside `loadMessageId`, because an ID read before the call misses what the first sync saved. Several processes that manage the same panel still need a shared lock
