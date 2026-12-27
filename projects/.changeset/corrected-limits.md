---
"@neontechspace/fluxerly": patch
---

### Correct limits and descriptions

- `members.timeout` accepts Fluxer's full limit of 365.25 days instead of 365
- `fluxerly verify` shows the shard count Fluxer recommends and no longer prints a number of remaining sessions, which Fluxer always reports as the same constant
- `fluxerly invite` and `fluxerly audit` ask to check permissions for `soundboard.edit` and `soundboard.delete`, and `createDryRunTransport` answers created emoji and stickers and all soundboard writes
- Comments now say that `members.setMute` and `members.setDeaf` work for members outside voice, that moving a member needs no permission of that member in the destination, that bots cannot take part in peer-to-peer voice, how many voice connections a channel allows, and when a stage speaker differs from an invited listener
- The stage example in the guides returns the grant that lets the bot speak. Promoting the bot replaces the first grant
