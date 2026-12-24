---
"@neontechspace/fluxerly": patch
---

### Show any text as code

- **Inline code:** `format.inlineCode` shows two or more backticks in a row as inline code. Previously the result came out as a code block. Spaces and backticks at the edges now appear without an extra space next to them. Tests that compare the exact string for such text need the new form
- **Safe values:** Text from users can no longer leave `format.inlineCode` through a line break or its length, and an empty value no longer pairs its backticks with the next one. Each line break becomes a space, and text over 4,096 bytes becomes several spans. `format.codeBlock` puts text over 1,000 lines into several blocks, because Fluxer shows a longer one as plain text with working mentions
- **Hidden characters:** `format.inlineCode`, `format.codeBlock` and `format.stripMentions` handle form feeds and U+202E. Fluxer removes both from a message, which could complete a fence or a mention that the helper had not seen
- **Markdown preview:** `parseFluxerMarkdown` and `resolveMentions` read code by Fluxer's own rules, so a dashboard shows the same code as the app. This covers closing fences, fences that never close, quotes, lists, spoilers, spaces inside inline code, bold or other marks that end inside inline code, and link labels whose bracket sits in inline code, which are text
- **Test worlds:** Messages in a test world read code by the same rules, so a mention next to a fence that Fluxer does not read as code now notifies there too
