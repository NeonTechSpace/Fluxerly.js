---
"@neontechspace/fluxerly": patch
---

### Check each preflight feature against its own channels

`preflightGuild` and `preflightGuildEffect` no longer check a feature that names no channels against the channels of other features, which reported permission problems that the feature did not have. Pass `fetchAllChannels: true` to check such a feature in every visible channel
