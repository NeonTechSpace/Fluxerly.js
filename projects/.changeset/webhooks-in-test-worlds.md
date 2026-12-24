---
"@neontechspace/fluxerly": minor
---

### Test webhooks offline

A `TestWorld` now holds webhooks and answers every webhook operation as Fluxer does, with its permissions, limits, tokens, error codes, audit log entries and events. The bot can create, list, edit, move and delete webhooks, and webhook messages are ordinary messages that the bot can read, answer, react to, pin and delete. They work in threads and forum posts too

- **Seeding:** Pass `webhooks` to `createTestWorld` or an extra community, and read them from `world.webhooks` and snapshots. The new `fixtures.webhook()` builds one with a made-up token, and `WireMessage` describes `webhook_id`
- **Webhook clients:** The new `transport` of test clients and bots lets other clients reach the world, as in `createWebhookClient({ id, token, transport: test.transport })` or `createEdgeWebhookClient({ id, token, fetch: test.transport.fetch })`
- **Existing stubs:** A `rest.respond` handler for a webhook route still wins over the world when it is registered after it, as with `createTestBot({ world })`. After a manual `world.install(test.rest)`, register such a stub later than the world. Without one, webhook requests in a world now succeed or fail by Fluxer's rules instead of always returning HTTP 404
- **Delivered reactions:** The world now stores reactions that a test delivers with `emit`, so later requests see them. A total that the test seeded on the message stays as it is
- **Hidden threads:** With `syncGateway`, thread events of channels that the bot cannot see no longer arrive, as on Fluxer

In a world, the author of a webhook message is no longer an account that `users.fetch` finds, deleting such a message names no author in `messageDelete`, and answering it mentions nobody, as on Fluxer
