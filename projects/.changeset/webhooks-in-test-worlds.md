---
"@neontechspace/fluxerly": minor
---

### Test webhooks offline

A `TestWorld` now holds webhooks and answers every webhook operation as Fluxer does, with its permissions, limits, tokens, error codes, audit log entries and events. The bot can create, list, edit, move and delete webhooks, and webhook messages are ordinary messages that the bot can read, answer, react to, pin and delete. They work in threads and forum posts too

- **Seeding:** Pass `webhooks` to `createTestWorld` or an extra community, and read them from `world.webhooks` and snapshots. The new `fixtures.webhook()` builds one with a made-up token, and `WireMessage` describes `webhook_id`
- **Webhook clients:** The new `transport` of test clients and bots lets other clients reach the world, as in `createWebhookClient({ id, token, transport: test.transport })` or `createEdgeWebhookClient({ id, token, fetch: test.transport.fetch })`
- **Existing stubs:** A `rest.respond` handler for a webhook route still wins over the world. Without one, webhook requests in a world now succeed or fail by Fluxer's rules instead of always returning HTTP 404

In a world, the author of a webhook message is no longer an account that `users.fetch` finds, deleting such a message names no author in `messageDelete`, and answering it mentions nobody, as on Fluxer
