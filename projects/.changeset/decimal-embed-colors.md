---
"@neontechspace/fluxerly": major
---

### Send embed colors as decimal strings

Both clients and Edge webhooks accept decimal strings such as `"2003199"` in plain embeds. Message helpers check the range and send a number. The builder's `.color("123456")` method still reads hexadecimal text

Code that reads `EmbedInput.color`, including the result of `EmbedBuilder.build()`, must now handle strings as well as numbers when the field is present. Received embed colors remain numeric

Offline replies now use Fluxer's default color of zero when none is supplied. Panel recovery recognizes that default and numeric equivalents of decimal strings, avoiding redundant edits after an uncertain result
