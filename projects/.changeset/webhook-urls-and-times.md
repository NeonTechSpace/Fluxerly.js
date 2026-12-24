---
"@neontechspace/fluxerly": major
---

### Accept more values that Fluxer accepts

- **Webhook URLs:** `parseWebhookUrl` and every `fromUrl` accept a self-hosted webhook URL with any API path before `/webhooks`, such as `https://api.example.com/webhooks/{id}/{token}`. The new `apiBaseUrl` field of the parsed URL holds the API address when the path is not `/api`, and the Edge client uses it. Hosted Fluxer URLs still need `/api`
- **Times:** Embed timestamps accept Unix epoch milliseconds, such as `timestamp: Date.now()`. Code that reads `EmbedInput.timestamp` must now handle a number as well as a string. Embed timestamps and archived-thread cursors accept offsets such as `+0200` and times without an offset. Pin cursors accept any time that `Date.parse` reads. Include an offset, because Fluxer reads a time without one in the server's own timezone
- **Edge OAuth:** `exchangeCode`, `refreshToken` and `revokeToken` return `invalid_input` when the client has no `clientSecret`, instead of sending a request that Fluxer always refuses
