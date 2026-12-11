---
"@neontechspace/fluxerly": major
---

Align the SDK with Fluxer commit `eaa1cd22808b`:

- Expose `stageChannelsEveryone` on `GatewayReadyInfo` and `ShardReadyEvent` (reflecting `READY.stage_channels_everyone`, always `false` when `stageChannels` is `false` or omitted)
- Refresh pinned Fluxer REST and gateway schemas to commit `eaa1cd22808b`, adding `MessageSearchResultsResponse` full `referenced_message` support, `READY.stage_channels_everyone`, `UserPrivateResponse.extensions` and `DomainMigrationDiscoveryResponse` migration fields while removing obsolete `UserSettingsObject` mention-suppression fields

### Breaking Changes
- Required `stageChannelsEveryone: boolean` member added to `GatewayReadyInfo` and `ShardReadyEvent`
  Affected: Custom test fakes or manual fixtures constructing `GatewayReadyInfo` or `ShardReadyEvent`
  Migration: Add `stageChannelsEveryone` to custom fixtures or use the SDK testing helpers
- Generated `UserSettingsObject` removes `suppress_unprivileged_self_mentions` and `suppress_unprivileged_self_mentions_bypass_user_ids` on `GatewayDispatchPayloads["READY"]["user_settings"]` and `GatewayDispatchPayloads["USER_SETTINGS_UPDATE"]`, and generated `DomainMigrationDiscoveryResponse` adds required `moved_web_origins` and `passkey_migration_rp_id` on `RestRoutes["GET /.well-known/fluxer"]`
  Affected: TypeScript callers typing raw `UserSettingsObject` mention-suppression fields or constructing raw `DomainMigrationDiscoveryResponse` payloads
  Migration: Remove reads of the deleted `UserSettingsObject` fields and include `moved_web_origins` and `passkey_migration_rp_id` in raw `DomainMigrationDiscoveryResponse` fixtures
