---
"@neontechspace/fluxerly": patch
---

### Send as soon as Fluxer has room again

Bots that post steadily or in bursts no longer pause for several seconds while Fluxer still accepts requests. Both clients now follow the refills that each response reports, instead of waiting for the whole rate limit to reset. Limits that a `RateLimitCoordinator` server shares between hosts still wait as before. Clients also count requests that are still in flight, so a burst after a quiet period meets fewer HTTP 429 responses

A `RESOURCE_LOCKED` response means that another change holds the same message or channel. Only that request now waits and retries. Previously every request of the bot paused, for longer each time. Its `rateLimit` observation reports `pause: "bucket"`

Fluxer can create a thread from a message, or delete a thread, and still answer `RESOURCE_LOCKED`. If the retry is then refused, the error's `outcome` is `unknown` instead of `rejected`. Use `channels.fetch` with the thread's ID to see what happened
