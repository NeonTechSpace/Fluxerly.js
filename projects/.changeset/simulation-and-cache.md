---
"@neontechspace/fluxerly": patch
---

Simulation exports now replay custom world setup from the bot module. Reloading a bot in the simulator or local development server also reloads relative ES module imports

The message cache now drops a stale message after a confirmed missing response without removing a newer observation. Restoring a snapshot also respects community removals and large batches of deletions
