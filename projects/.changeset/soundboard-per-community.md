---
"@neontechspace/fluxerly": minor
---

### Follow Fluxer's soundboard switch for each community

- **Where it is on:** Fluxer can switch the soundboard on for single communities. `soundboard` on `guildCreate`, `guildSync` and `guildUpdate` tells it for each one, and `instance.fetchExperiments` reports `assignments.fluxerVoice.soundboard` for the bot's own account
- **Playing:** `client.soundboard.play` only works while the channel is on Fluxer's new voice system. A bot can play four sounds at once and then one every 1.25 seconds, and a channel takes eight in ten seconds from everyone together
- **Type:** `guildUpdate` delivers the new `GuildUpdate` type, which is a `Guild` with `soundboard`
