---
"@neontechspace/fluxerly": patch
---

### Match Fluxer's text formatting and form checks

- `parseFluxerMarkdown` and `resolveMentions` treat `@`, `#`, `-` and `:` as escapable, so `format.escapeMarkdown("#general")` previews as `#general`. A backslash before a backtick now works inside inline code as it does in Fluxer
- `format.inlineCode` shows text that ends in a backslash, such as `C:\Users\`, and keeps backslashes that stand before a backtick
- `validateMessageInput` reports a blank embed description, author name, footer text, image URL or image description, which a send refuses
