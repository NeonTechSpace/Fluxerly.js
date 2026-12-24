---
"@neontechspace/fluxerly": major
---

### Keep `CHANNEL_DELETE` while the voice state cache is on

Creating a client with `cache.voiceStates` and an explicit `gateway.ignoredEvents` list that names `CHANNEL_DELETE` now fails with a `ConfigurationError`, as it already does for the channel cache. Without that event, people stay listed in a voice channel the bot can no longer see. Remove `CHANNEL_DELETE` from the list, or use `ignoredEvents: "auto"`
