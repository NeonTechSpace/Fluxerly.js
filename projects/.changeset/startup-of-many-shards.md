---
"@neontechspace/fluxerly": minor
---

### Start and recover bots with many shards

- **Automatic shard count:** `sharding: "auto"` and a supervisor with `totalShards: "auto"` now use the count Fluxer recommends, one shard for every 1,000 communities, instead of one for every 2,000. **A bot with more than 1,000 communities starts with more shards after this update**, so its saved sessions start new once. Set a number to keep a fixed count
- **Growing past the limit:** When Fluxer asks for more shards with close code 4011, the bot moves to at least two and a half times as many, so it does not have to move again soon
- **Startup of many shards:** A shard waits for its turn before it connects. Bots with more than about 40 shards lost connections with close code 4003 while they waited, and could fail to start
- **Coordinators:** `sharding.identify` and the supervisor's `identify.coordinator` are asked before a shard connects rather than right before Identify. A permit that has not settled after two minutes counts as failed, so one call that hangs cannot keep a bot offline
- **Sounds once per bot:** `entranceSoundPlay` arrives once, on the shard that owns the community, instead of once on every shard. A client that runs only some shards receives it for their communities. `raw` still has every copy
