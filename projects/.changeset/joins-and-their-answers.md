---
"@neontechspace/fluxerly": patch
---

### Match voice joins with their own answers

- **Refusals of other joins:** `voice.joinAndWait` could fail with the refusal of a `voice.join` or `voice.updateState` that the bot sent at the same time, and then drop its own grant. Fluxer's refusals name no channel, so while Fluxer has not answered another join yet, `joinAndWait` now waits until it is clear whose refusal it was, for at most 30 seconds, and reports it at its deadline at the latest
- **Busy stages:** When Fluxer queued a stage join, `joinAndWait` waited for a grant that never came. It now sends the join again when Fluxer asks for it, until `timeoutMs`. Code that did this by itself after a timeout can stop
- **Joins repeated after a timeout:** When Fluxer answered a timed-out join and its repeat with one grant, the repeat timed out as well. It now returns that grant three seconds later
