---
"@neontechspace/fluxerly": patch
---

### Match Fluxer's answers in offline tests and the simulator

A bot could pass its tests and still fail on Fluxer, because the test world accepted requests that Fluxer refuses. `createTestWorld`, `fluxerly simulate` and `fluxerly dev` now follow Fluxer's server rules. Some existing tests will change, and each change points at something Fluxer does

- Permissions: Creating or editing a channel can no longer grant a permission the bot lacks. A role edit fails when the role keeps such a permission. Without Read Message History, history is empty and older messages are unknown
- Missing things: Replying to, reacting to, editing or deleting a deleted message returns `UNKNOWN_MESSAGE`. A channel hidden from the bot returns `UNKNOWN_CHANNEL` instead of `MISSING_PERMISSIONS`, and leaves channel lists and events
- Blocked sends: A timed-out bot gets `COMMUNICATION_DISABLED`, a locked thread `THREAD_LOCKED`, and a forum or category refuses messages. Sending to an archived thread opens it again
- Threads: The bot can rename, archive and lock its own thread. One message starts one thread, posts belong in forums, and forum tag rules apply
- Channels: A new channel copies the permissions of its category, text channel names become lowercase with hyphens, and deleting a category moves its channels out of it
- Edits: Only the supplied fields change, so attachments, the reply target and the creation time survive. With Manage Messages, the bot can hide the embeds of other people's messages
- Repeats: Sending with the same nonce returns the first message, and pinning a pinned message does nothing
- Moderation: Banning an unknown account, unbanning someone who is not banned and kicking the owner return Fluxer's errors. Audit entries for deletions and pins name the message, and the audit header takes precedence over a ban reason

Tests that use `enforcePermissions: false` still skip permission, timeout and lock checks
