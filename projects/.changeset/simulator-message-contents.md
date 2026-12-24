---
"@neontechspace/fluxerly": minor
---

### Test replies, mentions, attachments and reactions offline

Messages in a test world now carry what Fluxer returns. Replies name and include their target, forwards carry a copy, uploads appear as attachments and fetched messages include reaction totals with the bot's own share. Sends, fetches, history and gateway events agree

`say("<@id> help")` and typed messages in `fluxerly simulate` and `fluxerly dev` now fill in mentions from the text, so a bot that answers when mentioned works offline. Everyone counts only when the persona has Mention Everyone. Pass `message: { message_reference }` to `say` to type a reply

Pins, new threads and renamed threads also add the notice Fluxer posts in the channel. `WireMessage` describes the new fields, including `message_reference`, `referenced_message` and `reactions`

Messages and accounts that a test delivers with `say`, `emit`, `replay` or `react` become part of the attached world, so the bot can answer, react to or ban them. Embed times read back in UTC with milliseconds, as Fluxer returns them
