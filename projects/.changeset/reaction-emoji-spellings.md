---
"@neontechspace/fluxerly": patch
---

### Reach reactions such as ❤️ and ✌️

Reaction requests, `reactions.encode` and `reactions.parse` now keep the invisible variation selector U+FE0F. Fluxer stores `"❤️"` with it and `"❤"` without it as two separate reactions, and its app adds the one with it. Since 1008.0.0 the SDK removed the selector, so removing or listing a user's ❤️ reported success and found nothing, and adding ❤️ created a second heart

Collectors, confirmations, page arrows, `reactions.matches`, `reactions.key` and `reactions.normalizeUnicode` still treat both spellings as the same emoji

Reactions that a bot added with SDK 1008.0.0 through 1014.0.0 are stored without the selector. To remove or list them, pass the emoji from `message.reactions`, or `reactions.normalizeUnicode("❤️")`. A bot that adds ❤️ again to such a message creates a second reaction next to the old one, so remove the old one first
