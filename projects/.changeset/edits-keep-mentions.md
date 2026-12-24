---
"@neontechspace/fluxerly": patch
---

### Keep mentions when editing a message

Channel, webhook and Edge webhook edits without `allowedMentions` no longer remove the message's stored mentions. Previously every edit removed them, even one that only changed flags, so the message lost its highlight and its place in mention searches

An edit with new text or embeds now stores the mentions in the resulting text. The app highlights them, but edits never notify anyone. Webhook edits store user mentions this way, but no role or everyone mentions. Pass `allowedMentions: AllowedMentions.none` when the edited text comes from users and should not highlight anyone. Reaction pages keep mentions off on every page, and synced panels keep them off unless the panel sets `allowedMentions`
