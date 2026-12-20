---
"@neontechspace/fluxerly": major
---

### Check role ownership and membership

Use `roles.fetchMemberCounts(guildId)` with ManageRoles to read member counts by role ID. The everyone role is omitted. Fluxer may return counts up to 30 seconds old

Custom implementations and test doubles of `Roles` must add `fetchMemberCounts` in both the default and Effect APIs

Role snapshots now require `managed`. Set it to false in fixtures for ordinary roles. Check `tags?.botId` for ownership. Fluxer controls managed membership and refuses deletion while the bot remains in the community. The new SDK error codes are `managedRoleCannotBeAssigned` and `managedRoleCannotBeDeleted`

In test worlds, enable `SELF_ASSIGNABLE_ROLES` for editing role sections and `SELF_ASSIGNABLE_ROLES_ENABLED` for picking roles. Members can leave a role after losing the prerequisite. Check the permissions a role grants before offering it to members

### Read updated instance and gateway data

Instance discovery exposes `registration.pendingApprovalMessage`. The current raw registration response requires the nullable `pending_approval_message` field. Older servers can omit the notice

Treat `READY.favorite_memes` as optional in raw gateway handlers. Subscription focus accepts a list of channel IDs for visiting user sessions. Bots cannot visit communities

### Check webhook mentions

Webhook edits recalculate mentions without notifying anyone. The SDK explicitly selects none by default. Combining `everyone: true` with listed users or roles now fails before an edit is sent, including on Edge. Edge also checks this combination for text sends
