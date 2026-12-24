---
"@neontechspace/fluxerly": major
---

### Allow every mentioned user or role

`AllowedMentions.users` and `AllowedMentions.roles` accept `"all"` next to a list of IDs, in both clients, webhook clients and Edge webhooks. Whole categories combine freely, such as `{ users: "all", roles: "all", everyone: true }`. Fluxer refuses listed IDs together with a whole category, so that combination still fails before sending

Code that reads `users` or `roles` from an `AllowedMentions` value must now handle the string `"all"` as well as an array. Code that only sets them needs no change
