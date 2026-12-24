---
"@neontechspace/fluxerly": minor
---

### Keep group cooldowns free when a command is refused

A command that its own cooldown refuses no longer uses up the cooldown of its group, so a refused `!shop buy` leaves `!shop list` usable. The same applies when a cooldown store fails. The router's own store and `commands.memoryCooldowns()` support this without changes

A custom cooldown store can add `releaseClaim(request, claim)` to get the same behavior. Remove the key only while it still holds that claim. Stores without the method keep working, and their earlier claims last until they expire
