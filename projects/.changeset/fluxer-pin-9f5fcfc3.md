---
"@neontechspace/fluxerly": major
---

Align the SDK with Fluxer commit `9f5fcfc3a05b`

- Send polls with messages, replies, webhooks and forum posts. Read visible voters with `messages.fetchPollVoters` and close the bot's own polls with `messages.endPoll`. Listen for single and batched vote additions and removals. Hidden results keep voter and answer IDs absent
- Configure future anonymous poll visibility with `channels.edit`. Existing polls keep their original visibility
- Replace role choices with `guilds.setSelfAssignableRoles` and use `members.addSelfRole` and `members.removeSelfRole` for the bot itself
- Read discovery application pauses, experiment assignments and the legacy passkey relying party ID

### Breaking Changes
- Reply mention preferences now include 5 and 6 for overrides without warnings. Polls add message, event, permission and error variants
  Affected: Exhaustive switches and records over message types, preferences, events, permissions, operations and error codes
  Migration: Handle the new members, including anonymous votes without IDs. Treat 5 like 1 and 6 like 2 when no warning is needed
- Discovery snapshots add required `discoveryApplicationsPaused`. Raw guild and migration responses add required `self_assignable_role_sections` and `passkey_legacy_rp_id`
  Affected: Custom clients and fixtures constructing SDK or raw responses
  Migration: Add the five new client methods to mocks. Use false for an unpaused instance, an empty array for no sections and the old passkey relying party ID for migration fixtures
