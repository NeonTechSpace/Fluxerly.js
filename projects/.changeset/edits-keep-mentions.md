---
"@neontechspace/fluxerly": major
---

### Keep mentions when editing a message

Channel, webhook and Edge webhook edits without `allowedMentions` no longer remove the message's stored mentions. Previously every edit removed them, even one that only changed flags, so the message lost its highlight and its place in mention searches. This replaces the rule from 1012.0.0 that edits select no mentions by default

**Check every edit that contains text from users.** An edit with new text or embeds now stores the mentions in the resulting text, including `@everyone` when the bot may mention everyone. The app highlights them, but edits never notify anyone. Pass `allowedMentions: AllowedMentions.none` to such edits to keep highlights off, as sends do by default. TypeScript does not point these places out

Webhook edits store user mentions this way, but no role or everyone mentions. Reaction pages keep mentions off on every page, and synced panels keep them off unless the panel sets `allowedMentions`
