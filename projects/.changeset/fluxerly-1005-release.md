---
"@neontechspace/fluxerly": major
---

Add Fluxer Stage Channels and drift parity, unified test worlds and the offline `fluxerly simulate` REPL, multi-host REST rate-limit coordination, L2 cache snapshots, supervisor IPC and rolling restarts, bidirectional `zstd-stream` gateway compression, singleflight `getOrFetch` reads and expanded CLI tooling

### Breaking interface changes

- Add required client, resource and gateway members that custom implementations or test fakes must supply: `Client.stages`, `Guilds.getOrFetch`, `Channels.getOrFetch`, `Members.getOrFetch`, `Roles.getAllOrFetch`, `Users.getOrFetch`, `DirectMessages.getOrFetch`, `Messages.getOrFetch`, `Webhooks.fetchCredentials`, `Voice` signaling and state methods (`joinAndWait`, `getRegions`, `getState`, `getGuildStates`, `getChannelStates`, `getUserStates`, `fetchSelfState`, `fetchUserState`, `updateSelfState`, `updateUserState`) and `GatewayCommands` (`requestForumUnreads`, `updateSubscriptions`)
- Add required cache, OAuth2, supervisor, guard and error-helper members: `ClientCache.exportSnapshot`, `ClientCache.importSnapshot`, `OAuthClient` (`fetchUser`, `fetchGuild`, `fetchGuildRoles`, `call`), `Supervisor` (`broadcast`, `requestForGuild`, `restartChild`, `rollingRestart`), `SupervisorChildContext.ipc`, `Guards` (`all`, `any`, `not`, `channelOnly`) and `ErrorTools` (`requiredPermissions`, `status`)
- Add required diagnostics, model and testing members: `ClientDiagnostics.events.queuedEvents`, `ClientDiagnostics.events.queuedBytes`, `ResolvedInstance.limits`, `ResolvedInstance.version`, `VoiceState.requestToSpeakTimestamp`, `VoiceServerUpdate.room`, `VoiceServerUpdate.shard`, `TestClient.gateway`, `TestClient.world`, `TestBot.react`, `TestRest.respondOnce` and `TestRequestFile.bytes` / `text`
- Add `GuildStageChannel` (`ChannelType.Stage`) to the `GuildChannel` union, requiring exhaustive switches on `channel.type` to handle stage channels
- Update `messages.iterateSearch` query typing to reject manual `cursor` values alongside `limit` and `page`, matching automatic cursor pagination

### Fluxer parity and Stage Channels

- Pin Fluxer upstream to commit `99c155e35dae71810de02e044bc0975c861f3af0` with regenerated REST routes, gateway dispatch schemas and contract fixtures
- Add `client.stages` (`create`, `fetch`, `edit`, `delete`), `ChannelType.Stage`, `GuildStageChannel`, `StageChannelCreate`, `StagePrivacyLevel`, `Permissions.RequestToSpeak`, channel-type permission masking, `AuditLogActions` 83 through 85, `MessageType` 27 through 31 and `MessageFlags.StageEndedAutomatically`
- Add six stage gateway events (`stageInstanceCreate`, `stageInstanceUpdate`, `stageInstanceDelete`, `stageCountsUpdate`, `stageVoiceStatesSync`, `voiceJoinQueued`), stage voice REST helpers (`client.voice.fetchSelfState`, `fetchUserState`, `updateSelfState`, `updateUserState`), optional stage fields (`ChannelMemberCount.listenerCount`, `Guild.maxStageVideoChannelUsers`, `GuildCreate.stageInstances`, `GuildCreate.stageCounts`) and `"stageInstance"` / `"voiceState"` on `NotFoundResource`
- Add engine-agnostic `client.voice.joinAndWait`, opt-in `cache.voiceStates` (`getState`, `getGuildStates`, `getChannelStates`, `getUserStates`), `READY.rtc_regions` (`client.voice.getRegions`) and optional `GuildVoiceChannel.rtcP2p`
- Add bidirectional gateway `zstd-stream` compression (`gateway.compress: "zstd-stream"`), Opcode 28 `client.gateway.requestForumUnreads` / `forumUnreads` and Opcode 14 `client.gateway.updateSubscriptions` with `GuildSubscriptionInput` support including `stageAudience` and `stageWatch`
- Add `UserFlags`, `GuildDisabledOperations` with optional `Guild.disabledOperations`, search cursor pagination past page 400, `ResolvedInstance.limits` and `ResolvedInstance.version`, `OAuthClient.fetchUser` / `fetchGuild` / `fetchGuildRoles` / `call` (`OAuthRestRoutes`), `OAuthAuthorizationInput.prompt`, and best-effort multipart upload abort cleanup on failure

### Testing, simulator and CLI

- Add browser-safe `createTestWorld(options?)`, `rest.respondOnce`, `gateway.onCommand`, `bot.react`, persona-aware `bot.say({ persona })` and `TestRequestFile.bytes()` / `text()` in `@neontechspace/fluxerly/testing` and `@neontechspace/fluxerly/effect/testing`
- Add `fluxerly simulate [entry]` for offline terminal bot simulation with personas, fault injection and `:export [file]` to emit runnable `node:test` suites
- Add `fluxerly init [dir] --example <name>` (six runnable examples), `fluxerly agents --dir --check --target`, monorepo-aware `fluxerly doctor` and opt-in read-only `fluxerly verify`

### Runtime ergonomics, caching, multi-host scaling and Effect 4 parity

- Add per-client singleflight `getOrFetch` / `getAllOrFetch` reads on cached namespaces, deduplicated `guards.canManage`, `guards.all` / `any` / `not` / `channelOnly`, inline command-group `guard` and `cooldown`, router-level `cooldownStore` and case-insensitive duration parsing (`10M`, `1H30M`, `7D`)
- Add `errors.requiredPermissions()`, `errors.status()`, `runBot` post-shutdown `teardown`, `parseWebhookUrl`, `createWebhookClient.fromUrl`, `webhooks.fetchCredentials`, `WebhookClient` / `OAuthClient` `transport` and `observe`, and attachment `refreshOnExpiry`
- Add `client.subscribe(event, { includeContext: true })`, `HandlerOptions.hungHandlerMs` (`events.handlerHung`), `diagnostics().events.queuedEvents` / `queuedBytes`, and OpenTelemetry error span status
- Add multi-host REST `RateLimitCoordinator` with zero-dependency HTTP sidecar server and fail-open client (`createRateLimitCoordinatorServer`, `createHttpRateLimitCoordinator`) and conflict-fenced L2 `CacheSnapshotStore` (`createFileCacheSnapshotStore`, `cache.exportSnapshot`, `cache.importSnapshot`, `serializeCacheSnapshot`, `deserializeCacheSnapshot`)
- Add supervisor typed JSON IPC (`broadcast`, `requestForGuild`, `ipc.handle`, `SupervisorIpcError`), `restartChild`, `rollingRestart` and stale-diagnostics `watchdogMs`
- Add Effect 4 `FluxerClient.layer` / `layerConfig` `shutdownDrainMs`, Effect-native `EffectSessionStore` and `EffectIdentifyCoordinator`, `TestBotOptions` on `@neontechspace/fluxerly/effect/testing`, and `Redacted.Redacted<string>` credential support on `createClient`, `createWebhookClient`, `oauth.create` and `supervisor`
