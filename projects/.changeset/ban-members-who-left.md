---
"@neontechspace/fluxerly": patch
---

### Let guarded commands ban someone who already left

`guards.canManage` passes a target that Fluxer confirms is not a member of the community, because Fluxer compares ranks only between members. Commands such as `!ban` and `!tempban` in the moderation example used to fail with `UNKNOWN_MEMBER` for a raider who had just left

Kicks, timeouts and role changes still fail with `UNKNOWN_MEMBER` for that user. The guard still stops the command when the invoking member is missing or when any other read fails
