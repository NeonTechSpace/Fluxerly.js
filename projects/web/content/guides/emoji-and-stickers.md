---
title: Use emoji, reactions and stickers
navTitle: Emoji & stickers
description: Put custom emoji in messages, add reactions, send community stickers and create emoji
---

Unicode emoji such as 🎉 work directly in message content and reactions. Custom emoji belong to a [community](/docs/glossary/#guild) and have a name and an ID. Fluxer displays them from markup such as `<:name:id>` for a static image or `<a:name:id>` for an animated one

| Task | Input |
| --- | --- |
| Display an emoji in a message | Unicode or custom markup in `content` |
| React to a message | Unicode, custom markup, parsed emoji fields or a `GuildEmoji` |
| Send a sticker | Its ID in `stickerIds` |
| Manage community emoji or stickers | The `client.emojis` or `client.stickers` namespace |

The SDK does not turn shortcodes such as `:party:` into emoji IDs. Look up the name in application code, or configure the ID when several communities have an emoji with the same name

## Find an emoji and use it twice

Fetch a community's emoji and find the configured ID. The helper uses that emoji in a message and as a reaction to it. Add it to a bot that already has a [client](/docs/quick-start/)

```ts
import { format, type Client } from "@neontechspace/fluxerly"

export async function celebrateWithEmoji(
    client: Client,
    guildId: string,
    channelId: string,
    emojiId: string,
) {
    const listed = await client.emojis.fetchAll(guildId)
    if (listed.isErr()) return listed
    const emoji = listed.value.find((item) => item.id === emojiId)
    if (!emoji) return

    const sent = await client.messages.send(channelId, `Build passed ${format.customEmoji(emoji)}`)
    if (sent.isErr()) return sent

    return await client.messages.addReaction(sent.value, emoji)
}
```

The helper returns `undefined` when the configured emoji is not in the community. If adding the reaction fails, the sent message stays posted. Fluxer checks that the emoji is available and that the bot has permission for each request

Custom markup can also be passed directly, for example `client.messages.addReaction(message, "<a:party:123>")`, with the example ID replaced by an available emoji. The SDK converts it to the form Fluxer's reaction endpoint expects

### Emoji and stickers from age-restricted communities

Fluxer treats a community as age-restricted when it is marked NSFW or set to the age-restricted level. Its custom emoji and stickers work only inside that community, whatever the bot's permissions:

- A new reaction with such an emoji elsewhere fails with reason `rejected` and an `apiError` with code `missingPermissions`. Adding to a reaction that is already on the message still works
- A sticker from such a community fails the same way when it is sent anywhere else
- Such an emoji in message text sent or edited anywhere else becomes plain `:name:` text, so the message is sent without the image

## Reuse a received or parsed emoji

Reaction [events](/docs/glossary/#event) already contain everything needed to add the same reaction. This [handler](/docs/glossary/#handler), registered with `client.on`, mirrors each person's reaction with the bot's own. Supply the connected bot's ID so the bot ignores its own reactions

```ts
import { describeError, type Client } from "@neontechspace/fluxerly"

export function mirrorReactions(client: Client, botId: string) {
    return client.on("messageReactionAdd", async (reaction) => {
        if (reaction.userId === botId) return
        const added = await client.messages.addReaction(reaction, reaction.emoji)
        if (added.isErr()) console.warn(describeError(added.error))
    })
}
```

The `client.on` method returns a subscription. Keep it and call its `close()` method when mirroring should end. The same emoji inputs work for removing reactions, listing the people who reacted and choosing a [collector](/docs/glossary/#collector)'s emoji. Pass `{ sessionId }` on `addReaction`, `removeReaction` or `removeUserReaction` when synchronizing reactions with a gateway session. To read custom emoji markup typed by a user, use `format.tryParseCustomEmoji()`, which returns a [Result](/docs/glossary/#result) instead of throwing on invalid text, and pass the parsed value on

<details>
<summary>Grouped reactions and emoji matching</summary>

This example handles one added reaction at a time, which is how reactions in a community always arrive. Fluxer groups additions into a `messageReactionAddMany` event only in direct messages, and only when `gateway.flags.debounceMessageReactions` is set. For a time or item limit that handles both forms, use a [reaction collector](/docs/events-and-collectors/#accept-a-confirmation-reaction).
Collectors match custom emoji by ID, even after a rename. Unicode emoji match by text, including skin tone, and ignore the invisible variation selector U+FE0F, so `"❤"` and `"❤️"` match the same reactions

Requests do not ignore it. Fluxer stores the two spellings as separate reactions, and its app adds `❤️` with the selector. Adding, removing, clearing and listing reactions name exactly the emoji given, so pass `reaction.emoji` from an event or an entry of `message.reactions` to act on a reaction that already exists

</details>

## Send a community sticker

Fetch the community's stickers and select one by configured ID. A message can contain up to three sticker IDs, with optional text, embeds and attachments

```ts
import type { Client } from "@neontechspace/fluxerly"

export async function sendGuildSticker(
    client: Client,
    guildId: string,
    channelId: string,
    stickerId: string,
) {
    const listed = await client.stickers.fetchAll(guildId)
    if (listed.isErr()) return listed
    const sticker = listed.value.find((item) => item.id === stickerId)
    if (!sticker) return

    return await client.messages.send(channelId, {
        content: "Ready for the next round",
        stickerIds: [sticker.id],
    })
}
```

Received messages list their stickers in `message.stickers`. Image URLs come from the [asset helpers](/docs/api/js-ts/builders-and-formatting/#assets), and image bytes are downloaded only on request

## Create a reusable community emoji

Supply image bytes from a trusted source. Fluxer decides how large an emoji or sticker image may be, 512 KiB by default, and a community can have a different limit. Creating emoji or stickers needs `CreateExpressions`. Fluxer also checks the image format, dimensions and the community's remaining slots

```ts
import type { Client } from "@neontechspace/fluxerly"

export function createBuildEmoji(client: Client, guildId: string, image: Uint8Array) {
    return client.emojis.create(guildId, {
        name: "build_passed",
        image: Buffer.from(image).toString("base64"),
    })
}
```

The returned `GuildEmoji` can be formatted into a message or used as a reaction. Both `GuildEmoji` and `GuildSticker` extend `ExpressionBase` (`id`, `name`, `animated`) and expose `nsfw` alongside optional `creatorId`. Stickers are created with `client.stickers.create` and a name, image and optional description and tags. Both namespaces can also fetch, rename, copy and delete. To find which community owns a custom emoji or sticker, use `emojis.fetchSource(id)` or `stickers.fetchSource(id)`, which Fluxer answers with public `ExpressionMetadata` (extending `ExpressionBase` with `allowCloning`, without `nsfw` or `creatorId`) when that community is discoverable or the bot is a member of it

Renaming or deleting an emoji or sticker the bot created needs `CreateExpressions`. Changing another account's emoji or sticker needs `ManageExpressions`. Emoji and stickers from `fetchAll` carry the uploader's user ID as `creatorId`, so a bot with only `CreateExpressions` can tell which ones it may change. Creations, edits and the gateway's community snapshots leave it out, so an emoji or sticker from the cache can lack it

<details>
<summary>Creating several emoji at once</summary>

Batch creation with `createMany` returns separate `success` and `failed` lists, so inspect both. Each failure has the `name` it was given and, when Fluxer explains it, a `providerMessage`, such as a full community or an image Fluxer could not read. That text is localized for a person to read, not a code to match. If the whole request fails with an unknown outcome, some emoji may still have been created, so fetch the community's emoji before retrying. The [reliability guide](/docs/reliability/) explains these uncertain writes

</details>

## Send and react with Effect

The [Effect](/docs/glossary/#effect) API accepts the same reaction inputs. This function sends a reply, parses a custom emoji, then reacts to the reply. Run it inside the [Effect bot](/docs/effect-first-bot/)'s existing runtime

```ts
import { Effect } from "effect"
import { format, type Client, type Message } from "@neontechspace/fluxerly/effect"

export function celebrateWithEffect(client: Client, message: Message, emojiMarkup: string) {
    return Effect.gen(function* () {
        const emoji = yield* format.tryParseCustomEmoji(emojiMarkup)
        const sent = yield* client.messages.reply(message, "Build passed")
        yield* client.messages.addReaction(sent, emoji)
        return sent
    })
}
```

Each step adds its possible failures to the function's Effect type. Interrupting the surrounding task stops the remaining steps. A completed reply stays posted if a later step fails

## Wire it up

In a `runBot` bot, a command can reply and then react to its own reply with the `client` from its context. This bot answers `!celebrate` and adds 🎉 to the answer

```ts
import { runBot } from "@neontechspace/fluxerly"

await runBot({
    token: process.env.FLUXER_BOT_TOKEN,
    commands: {
        prefix: "!",
        commands: {
            celebrate: {
                description: "Celebrate with a reaction",
                execute: async ({ client, reply, signal }) => {
                    const sent = await reply("Build passed")
                    if (sent.isErr()) return sent
                    return client.messages.addReaction(sent.value, "🎉", { signal })
                },
            },
        },
    },
})
```

Returning the reaction's Result lets the router report a failed reaction with the command name. To mirror reactions instead, add a `messageReactionAdd` handler to the `events` option. Its `event` is the same reaction that `mirrorReactions` above receives, and its context also provides the `client`
