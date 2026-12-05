---
"@neontechspace/fluxerly": major
---

Align the SDK with Fluxer commit `b975baa542fe`. Breaking changes, each with the code it affects and how to migrate:

- `GatewayDispatchPayloads["STAGE_AUDIENCE_LIST_UPDATE"]` updates `StageAudienceListItemObject` to replace `voice_state` and `member` with `user_id`, `connection_id`, `suppress`, optional `request_to_speak_timestamp`, optional `moderator`, a typed partial `user` object, optional `nick` and optional `avatar`, matching Fluxer's redesigned stage audience payload
  Affected: Code that reads `item.voice_state` or `item.member` on raw `STAGE_AUDIENCE_LIST_UPDATE` dispatches, or constructs typed `STAGE_AUDIENCE_LIST_UPDATE` fixtures with the old fields
  Migration: Read `user_id`, `connection_id`, `suppress`, `request_to_speak_timestamp`, `moderator`, `user`, `nick` and `avatar` directly on each item and update fixtures to the new shape
- `GatewayDispatchPayloads["STAGE_AUDIENCE_LIST_UPDATE"]` updates `StageAudienceListOperationObject` to `SYNC`-only operations, making `range` and `items` required and removing `index` and `item`
  Affected: Code that reads `op.index` or `op.item` on raw `STAGE_AUDIENCE_LIST_UPDATE` dispatches, or constructs typed fixtures omitting `range` or `items`
  Migration: Handle `SYNC` ranges via `op.range` and `op.items` and remove branches for `INSERT`, `UPDATE`, `DELETE`, `index` and `item`
- Pin Fluxer upstream to commit `b975baa542feffd84049b2ee8e4766254aab79f5`, keep client opcode `5` blocked locally after Fluxer removed `VoiceServerPing` from its gateway opcode table and refresh stage count, stage voice-state and `MessageType.StageRaiseHand` documentation
