---
"@neontechspace/fluxerly": patch
---

### Keep status updates, voice states and attachment downloads reliable

Status updates are now 4,200 milliseconds apart instead of 4,000. Fluxer drops a status that arrives too early without an error, so a bot that changed its status constantly could keep showing an old one

The voice state cache now receives the event that hides or deletes a channel when `gateway.ignoredEvents` is `"auto"`. Previously people could stay listed in a channel the bot no longer sees. An explicit `ignoredEvents` list that names `CHANNEL_DELETE` is now refused while `cache.voiceStates` is on, as it already is for the channel cache

Attachment downloads work on self-hosted instances that proxy attachments through the API and use a separate client API address. The bot token goes to that address too, because the instance's own discovery document names it. Every other address is still refused

### Print correct retry advice and hide encoded credentials

Printing a `ConnectionError` with `console.error` no longer says that a permanent failure, such as a wrong instance URL or shard count, is safe to retry. It now agrees with `errors.isRetryable`

Error text, logs and `fluxerly triage` now hide credentials inside percent-encoded text, such as a webhook URL in the query of a proxy link
