---
"@neontechspace/fluxerly": major
---

### See why Fluxer refused a request

- **Blocked networks:** A banned or refused IP address now has the `apiError.code` `networkBlocked`, for `GLOBAL_IP_BANNED`, `GLOBAL_IP_TEMPORARILY_BANNED` and `GLOBAL_NETWORK_NOT_ALLOWED`. The hint points at the host's network instead of the bot's permissions, and automatic sharding no longer blames the community count at startup
- **Limits:** `apiError.limit` holds the number Fluxer applied, for example for roles, invites, webhooks, badges, forum tags, threads and group conversations
- **Group conversations:** When `directMessages.openGroup` is refused, `apiError.refusedRecipients` names each refused account with the reason
- **Message history:** The hint for `UNKNOWN_MESSAGE` names the Read Message History permission. Without it, Fluxer answers replies, reactions and message reads as if the message did not exist. `fluxerly invite --from` asks for it when a bot replies, reacts or reads messages
- **Missing permissions:** `details.requiredPermissions` and the hint no longer suggest View Channel where Fluxer would have answered `UNKNOWN_CHANNEL`, so a refused send names Send Messages alone

Exhaustive switches over `ApiErrorCode` or `ApiProviderCode` must handle the new values
