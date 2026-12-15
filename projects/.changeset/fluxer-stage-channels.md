---
"@neontechspace/fluxerly": major
---

Stage channels are available unless a community has `GuildFeatures.StageChannelsDisabled`. The deprecated `GuildFeatures.StageChannels` flag has no effect

Raw `READY` payloads now require `stage_channels: true` and `stage_channels_everyone: true`, and raw REST `GuildResponse` and `WireGuild` payloads now require `max_stage_video_channel_users`. The testing helpers supply both stage flags and the default stage video limit of 300

The `shardReady` event and `client.gateway.getReadyInfo()` now report the negotiated version from `READY.version`

Validation errors now recognize `TOO_MANY_ALLOWED_DOMAINS` for oversized registration and single sign-on domain lists
