---
title: React to events and collect replies
navTitle: Events & collectors
description: Handle gateway events, detect community joins, follow threads, wait for one event and collect replies or reactions for a limited time
---

Fluxer sends live [events](/docs/glossary/#event), such as new messages, community joins and reactions, over the [gateway](/docs/glossary/#gateway) connection. A [handler](/docs/glossary/#handler) registered for an event name runs each time that event arrives. In a `runBot` bot, handlers go in the `events` option, as the [last section](/docs/events-and-collectors/#wire-it-up) shows

The helpers below take the `client` from the [first bot example](/docs/quick-start/). Register handlers before connecting so they also receive startup events. Unlike sending or fetching messages, waiting for future events needs a connected gateway

## Distinguish a join from community availability

The `guildCreate` event arrives when the bot joins a community, and also when a community's data becomes available at startup or after an outage. Check `isNewJoin` when a handler should react only to a new join. To know when a member joins a community the bot is already in, handle `guildMemberAdd` instead, which carries the member who joined

```ts
import type { Client } from "@neontechspace/fluxerly"

export function observeGuildJoins(client: Client, rememberGuild: (id: string) => void) {
    return client.on("guildCreate", (guild) => {
        if (!guild.isNewJoin) return
        rememberGuild(guild.id)
    })
}
```

The `client.on` method returns a subscription. Call its `close()` method when the handler is no longer needed

The event carries the community itself together with the snapshot collections Fluxer includes (`channels`, `roles`, `emojis`, `stickers`, `threads` and `members`), each omitted when absent on the wire. Startup `members` entries omit `username` and `isBot` until a full snapshot or `members.fetch` supplies them. With enabled caches such as `cache: { channels: true }`, those collections also populate the local caches automatically, and `client.channels.fetchAll(guild.id)` remains available whenever a fresh server read is needed

The event can also carry `memberCount`, `onlineCount` and `joinedAt`, as Fluxer reported them when it delivered the event. They are a snapshot that neither `guildUpdate` nor the guild cache refreshes, so call `guilds.fetchCounts` for current totals. Here `onlineCount` is the guild-wide figure every recipient receives, while `guilds.fetchCounts` counts only the online members the bot can see, so the two can differ

<details>
<summary>How reliable is isNewJoin?</summary>

The `isNewJoin` flag requires a Fluxer gateway that distinguishes new joins from startup community data. It does not guess from timing, readiness or an empty cache, and communities the bot already belonged to when it connected are not reported as new joins.
A replayed event can run the handler again, so check whether a welcome or onboarding action already ran before repeating it

A successful `connect()` means Fluxer accepted the session, not that every community or resource has finished arriving

</details>

<details>
<summary>What else does a handler receive?</summary>

A `client.on` handler receives the event, an `AbortSignal` that is aborted when the subscription closes or the client shuts down, and an event context. The context's `shardId` names the shard that received the event, `sessionEpoch` is that shard's session when the event arrived, `receipt` numbers events in the order the client received them, and `receivedBytes` is the size of the gateway message that carried it

Compare receipts to tell which of two events came first, as [`EventContext.receipt`](/docs/api/js-ts/events-and-collectors/#eventcontext-receipt) describes. Work that is not an event, such as a timer, can read `client.lastReceipt` when it starts and treat any event with a larger receipt as newer. For a change or removal, the context's `previous` holds the cached value from before it, as the [next section](/docs/events-and-collectors/#log-edits-and-deletions) shows

Pass the signal to SDK operations inside the handler so they stop with it. To run code around every handler, such as timing or tracing, register event [middleware](/docs/glossary/#middleware) with `client.use`

Pass `hungHandlerMs` in handler options to log `events.handlerHung` at Warn whenever a callback runs past that threshold without interrupting it. Pull-based subscriptions can also pass `client.subscribe(event, { includeContext: true })` so each `next()` call returns `{ payload, context }` with the same `shardId`, `sessionEpoch`, `receipt`, `receivedBytes` and `previous` fields

A handler runs one event at a time by default, except a `messageCreate` handler, which runs up to eight at a time so that one slow message does not stall the next ones. Those messages can finish out of order, and `{ concurrency: 1 }` or a `partition` keeps related messages in order

Later events wait in a queue of up to 256 events. When the queue is full, the oldest waiting event is dropped and a Warn record is logged, while the handler keeps running. Pass `{ overflow: "stop" }` as the third argument of `client.on` to close the subscription instead

To handle several events at a time and still keep related events in order, pass a `partition` option. The value `"channel"` keys each event by its channel, `"guild"` by its community, and a function returns a key of its own

Events with different keys run side by side, up to eight at a time unless `concurrency` says otherwise, while events with the same key run one after another in the order they arrived. When the queue is full, a partitioned handler drops from the longest backlog instead of the oldest event overall. The [`overflow`](/docs/api/js-ts/events-and-collectors/#handleroptions-overflow) reference lists how the backlog to drop from is chosen

</details>

## Log edits and deletions

Update events carry the new state. A single-message deletion can also carry the deleted text in `content` and the author's ID in `authorId`, even without a cache. When the matching cache is enabled, the handler's context also holds `previous`, the value that cache held just before the change, so a log can show what changed. Enable the message cache for message edits and deletions, the member and role caches for member and role changes, the channel cache for channels and threads, and the guild cache for community changes

Fluxer sends only IDs for a bulk deletion, such as the messages a ban removes, so its `previous` is the only source of their content and authors. It lists the messages the cache held and leaves out the rest, so compare it with the event's `ids` to see how many are unknown

Writes through the SDK's resource methods, such as `messages.edit`, update these caches too. After an edit by the bot, the event that follows can hold the value the edit stored, or no `previous` at all where the write removed the entry, such as a member after a role change. A log that must show the value from before the bot's own edits has to keep that value itself

```ts
import type { Client } from "@neontechspace/fluxerly"

// Create the client with createClient({ token, cache: { messages: true } })
export function logMessageChanges(client: Client, log: (line: string) => void) {
    const edits = client.on("messageUpdate", (message, _signal, { previous }) => {
        if (previous !== undefined && previous.content !== message.content)
            log(`Message ${message.id} was edited from "${previous.content}" to "${message.content}"`)
    })
    const deletions = client.on("messageDelete", (deletion, _signal, { previous }) => {
        const content = deletion.content === undefined ? previous?.content : deletion.content
        log(`Message ${deletion.id} was deleted${typeof content === "string" ? `: "${content}"` : ""}`)
    })
    const purges = client.on("messageDeleteBulk", (batch, _signal, { previous }) => {
        log(`${batch.ids.length} messages were deleted, ${previous?.length ?? 0} of them cached`)
    })
    return [edits, deletions, purges]
}
```

The snapshot is the client's own last observation, never fetched. It is `undefined` when the cache is off, never saw the entity, or already removed it, such as after an expiry, a capacity limit or a lost connection. The [`PreviousSnapshots`](/docs/api/js-ts/events-and-collectors/#previoussnapshots) reference lists the events that carry one

## Wait for a community's setup

A partitioned handler's key can need its own setup before its events run, such as a community that is still loading its data after a restart. Waiting inside the handler holds one of the shared slots, so starting communities would stall every other one

The `partitionReady` option moves that wait out of the handler: The SDK calls it with the key before the first waiting event of that key starts, and the key's events stay in the queue, using no slot, until the returned promise settles. Events of other keys keep running meanwhile

```ts
import type { Client } from "@neontechspace/fluxerly"

export function afterServerSetup(client: Client, setups: Map<string, Promise<void>>) {
    return client.on("messageCreate", (message) => console.log(message.content), {
        partition: "guild",
        // A direct message has no community and is keyed by its channel, so an unknown key counts as ready
        partitionReady: (key) => setups.get(key),
    })
}
```

The hook is valid only together with `partition`, and in the Effect entry point it returns an Effect. A promise that never settles holds the key until the subscription closes, and a draining shutdown waits for held events until its `drainMs` passes

The SDK remembers that a key is ready only while it has waiting or running events, so the hook is called again for the next burst after the key went idle. Hooks for different keys run at the same time, so keep the hook a cheap check that answers at once when the key is ready

A hook that throws or rejects reports every waiting event of that key as a failure of its handler, and those handlers do not run. Held events count toward `maxPendingMessages`, 256 by default, so a bot that waits for many starting communities needs a larger limit

## Follow threads

Six events report [threads](/docs/threads/). The `threadCreate` event arrives when a thread is created and also when the bot joins or is added to an existing thread, so check `isNewlyCreated` to react only to new threads

```ts
import type { Client } from "@neontechspace/fluxerly"

export function welcomeNewThreads(client: Client) {
    return client.on("threadCreate", (thread) =>
        thread.isNewlyCreated ? client.messages.send(thread.id, `Welcome to ${thread.name}`) : undefined,
    )
}
```

The other five are `threadUpdate`, with the thread after a change such as a rename, archive or lock, `threadDelete`, with the deleted thread's ID and parent, `threadListSync`, with the bot's active threads after Fluxer replaced them for a community or some of its channels, `threadMemberUpdate`, with changes to the bot's own membership of a thread, and `threadMembersUpdate`, with the accounts that joined (`added`, where each `ThreadMemberAddition` includes optional `presence`) or left a thread

Deleting a text, announcement, forum or media channel also deletes its threads, and Fluxer sends no `threadDelete` for them. To notice that, handle `guildChannelDelete` and treat every thread whose `parentId` is the deleted channel as gone

<details>
<summary>What do thread events change in the cache?</summary>

With `cache.channels` enabled, thread create and update events store the thread, a thread deletion removes it and a thread list replaces the cached threads it covers. A community's snapshot at startup also fills the cache with its active threads

When the bot's own membership of a thread changes, the SDK removes that cached thread, because its `membership` field would be out of date. Fluxer does not replay thread lists after a lost connection, so a resumed connection also removes its communities' cached threads. The [message cache](/docs/history-and-cache/#limit-the-message-cache) removes a deleted thread's messages

</details>

## Wait for one future event

Use `waitFor` to get the next matching event. The filter runs synchronously, so keep it small and do not make requests inside it

```ts
import { describeError, type Client } from "@neontechspace/fluxerly"

export async function waitForTyping(client: Client, channelId: string, userId: string) {
    const result = await client.waitFor("typingStart", {
        filter: (event) => event.channelId === channelId && event.userId === userId,
        timeoutMs: 10_000,
    })
    if (result.isErr()) {
        console.error(describeError(result.error))
        return
    }
    return result.value
}
```

If no matching event arrives within 10 seconds, `waitFor` returns a failed Result. Only a future event counts, not one that already happened. For a question with one answer, use `ask` so listening starts before the bot sends the question

## Ask a question without missing a fast reply

Ask the person to use **Reply** on the question. The bot accepts only a direct reply from that person in the same channel, so two open questions for the same person stay separate. A fast reply still counts if it arrives before Fluxer returns the sent message

```ts
import { commands, orThrow, type Client } from "@neontechspace/fluxerly"

export async function askForCount(client: Client, channelId: string, userId: string) {
    const answer = orThrow(await client.messages.ask(channelId, "Reply with a number from 1 to 10", {
        userId,
        timeoutMs: 30_000,
        parse: (text) => commands.parseArgument(text.trim(), { type: "integer", min: 1, max: 10 }),
    }))

    if (answer.reason === "timeout") return "No answer in time"
    if (answer.reason === "invalid") return "Expected a whole number from 1 to 10"
    return `Twice that is ${answer.value * 2}`
}
```

Omit `parse` to get the original text. Returning `undefined` from the parser ends the question with `invalid`, so a second attempt needs a new question. A timeout includes the send and can leave the question posted. The `orThrow` helper throws failures such as a lost connection

Keep `MESSAGE_CREATE` enabled. With `gateway.ignoredEvents: "auto"`, register commands or a `messageCreate` handler before connecting. The Effect client uses the same options and outcomes with `yield* client.messages.ask(...)`

## Collect several messages

A [collector](/docs/glossary/#collector) can gather several messages even when the person sends them as separate posts. Start collection before inviting them to answer

```ts
import { orThrow, type Client } from "@neontechspace/fluxerly"

export async function collectIdeas(client: Client, channelId: string, userId: string) {
    const collector = client.messages.collect(channelId, {
        filter: (message) => message.author.id === userId && !message.author.isBot,
        maxMessages: 3,
        timeoutMs: 30_000,
    })
    try {
        orThrow(await client.messages.send(channelId, "Send up to three ideas, one message each"))
        return orThrow(await collector.result()).messages.map((message) => message.content)
    } finally {
        collector.close()
        await collector.result()
    }
}
```

The collector returns any messages it gathered before the timeout. The `finally` block closes the collector and waits for cleanup even when sending fails

<details>
<summary>When does a collector fail?</summary>

A [gateway gap](/docs/glossary/#gateway-gap), such as a lost connection, fails collection because messages may have been missed, and so does a client that shuts down while the collector runs. A per-message or per-reaction callback that throws fails collection with a `CollectorError` whose reason is `handler`.
A callback may call `client.shutdown()` and await it or anything chained on it. The collector then ends with `ClientClosedError`. A callback that only chains, as in `void client.shutdown().map(report)`, can finish its other work first, because shutdown waits for it. Do not await the same collector's `result()` from inside its own callbacks

</details>

## Accept a confirmation reaction

Use an existing bot message as the target. Start this helper before inviting the person to react, and keep the client connected

```ts
import { orThrow, type Client, type MessageReference } from "@neontechspace/fluxerly"

export async function waitForConfirmation(client: Client, message: MessageReference, userId: string) {
    const collector = client.messages.collectReactions(message, {
        emoji: "✅",
        filter: (reaction) => reaction.userId === userId,
        maxReactions: 1,
        timeoutMs: 20_000,
    })
    const result = orThrow(await collector.result())
    return result.reactions.length > 0
}
```

The helper returns `true` when the person adds ✅ within 20 seconds. It watches for new reactions, not reactions already on the message. Removing a reaction does not undo a collected one, and repeated additions are not a count of unique voters, so keep a poll's votes in application state

For a community channel, pass its known `guildId` in the collector options so recovery is limited to that community's [shard](/docs/glossary/#shard). Do not assume a channel is private merely because an event omitted community context. See [emoji, reactions and stickers](/docs/emoji-and-stickers/) for custom community emoji markup and reaction inputs, and the [collector reference](/docs/api/js-ts/messages/#messages-collectreactions) for buffer limits and subscription ownership

## Show pages with reactions

Fluxer has no buttons, so a long list can be shown as pages that people flip with ◀ and ▶ reactions. The `messages.paginate` method sends the first page, adds both arrows as the bot and shows the previous or next page on each click, wrapping around at the ends. Pass `users` to choose who may flip, such as `[userId]`, or `() => true` for anyone

```ts
import type { Client } from "@neontechspace/fluxerly"

export function showRules(client: Client, channelId: string, userId: string) {
    return client.messages.paginate(channelId, ["Rules 1 to 5", "Rules 6 to 10"], { users: [userId] })
}
```

With several pages, the returned Result settles when listening ends, after `idleMs` without a click, 60 seconds by default, or `timeoutMs` after the first page, 5 minutes by default. The bot then removes its own arrows, and the current page stays shown. A page is text or an object with `content` and `embeds`

Adding or removing an arrow turns the page, so the bot needs only Add Reactions and Read Message History. With `removeClicks: true`, only additions count and the bot removes each click, which needs Manage Messages. Several pages need a connected gateway, while a single page is sent without a collector

In a command, the context's `paginate(pages)` lets the command's author flip by default, and `sendHelp()` sends the help pages this way. See [help in Commands](/docs/commands/#add-help-from-the-registered-commands)

## Request forum unreads and guild subscriptions

Fluxerly exposes typed gateway commands and decoded reply events for forum unread counts (opcode 28), per-community lazy subscriptions (opcode 14), per-shard readiness and gateway rate limits:

- **Forum unreads (opcode 28):** Subscribe to `forumUnreads` (`FORUM_UNREADS`), then call `client.gateway.requestForumUnreads({ guildId, channelId, threads })` with 1 through 40 unique `{ threadId, ackMessageId? }` entries. Automatic `gateway.ignoredEvents: "auto"` keeps `FORUM_UNREADS` enabled, and Fluxer silently rate-limits this opcode to 5 requests per 5 seconds while capping returned counts at 25
- **Guild subscriptions (opcode 14):** Call `client.gateway.updateSubscriptions(subscriptions)` to update Fluxer's twelve community subscription fields (`active`, `sync`, `syncNonce`, `typing`, `memberListChannels`, `memberListOps` via `MemberListOps`, `members`, `focusedChannelId`, `threads`, `threadMemberLists`, `stageAudience` and `stageWatch`). Pass `{ [channelId]: [] }` inside `memberListChannels` or `stageAudience` to unsubscribe from a channel (an empty map `{}` is rejected locally because Fluxer's server rejects it even where older docs show `{}`). The SDK validates Fluxer's bounds locally (at most 50 member-list channels per community with up to 10 ranges per channel, 1,000 members, 10 thread member lists, 1 `stageAudience` stage channel with up to 3 ranges, 2 `stageWatch` stage channels, range bounds `0 <= start <= end <= 100,000` with span `<= 99` and 16,384 encoded bytes) and routes each community to its owning shard
- **Bot sessions ignore `focusedChannelId`** because only users can visit a community. During a visit, this is the only subscription option Fluxer applies. It accepts a channel or public thread ID or a list such as `focusedChannelId: ["200", "201"]`. The SDK sends the first two distinct IDs in order. Fluxer drops unreadable entries. Pass `null` or `[]` to clear focus
- **Decoded subscription replies:** Subscribe to `guildSync` (whose available snapshots refresh enabled community caches like `guildCreate` and whose unavailable notices clear them like `guildDelete`), `guildMemberListUpdate`, `threadMemberListUpdate` and `stageAudienceListUpdate`. Automatic `gateway.ignoredEvents: "auto"` keeps all four dispatches enabled so post-connect subscriptions receive replies without pre-connect listeners
- **Per-shard READY and rate limits:** Subscribe to `shardReady` to receive each shard's READY metadata (including `privateChannels`, which also seeds `cache.directMessages` when enabled) or read it synchronously later with `client.gateway.getReadyInfo(shardId?)` and `client.gateway.getSessionId(shardId?)` (keep session IDs out of logs). Subscribe to `rateLimited` to observe gateway `RATE_LIMITED` notices for opcode 2 Identify or opcode 8 Request Guild Members with `retryAfterMs`

```ts
import type { Client } from "@neontechspace/fluxerly"

export async function inspectForumUnreads(client: Client, guildId: string, channelId: string, postIds: readonly string[]) {
    const subscription = client.subscribe("forumUnreads", { includeContext: true })
    try {
        const sent = await client.gateway.requestForumUnreads({
            guildId,
            channelId,
            threads: postIds.map((threadId) => ({ threadId })),
        })
        if (sent.isErr()) return sent
        return await subscription.next()
    } finally {
        subscription.close()
        await subscription.waitForClose()
    }
}
```

## Read events in Fluxer's own form

Every dispatch also arrives as the `raw` event, with Fluxer's field names and, once `documented` is true, the payload type Fluxer's documentation describes for it. A voice join that Fluxer refuses arrives as the `gatewayError` event, which is not a dispatch and never reaches `raw`. [Raw requests and raw events](/docs/raw-requests-and-events/#read-an-event-without-a-type) shows both

## Wire it up

In a `runBot` bot, event handlers go in `events` and receive the event and the client. In a command, `ask` already knows the channel and the command's author. This bot logs new community joins and answers `!ask`

```ts
import { orThrow, runBot } from "@neontechspace/fluxerly"

await runBot({
    token: process.env.FLUXER_BOT_TOKEN,
    onError: (report) => console.error(report.describe()),
    events: {
        guildCreate: ({ event }) => {
            if (event.isNewJoin) console.info(`Joined guild ${event.id}`)
        },
    },
    commands: {
        prefix: "!",
        commands: {
            ask: {
                description: "Ask for a preferred name",
                execute: async ({ ask, reply }) => {
                    const answer = orThrow(await ask("Reply with a preferred name", {
                        parse: (text) => text.trim() || undefined,
                    }))
                    if (answer.reason === "timeout") return reply("No answer in time")
                    if (answer.reason === "invalid") return reply("Please include a name")
                    return reply(`Hello, ${answer.value}!`)
                },
            },
        },
    },
})
```

A failing handler or command does not stop the bot. The `onError` hook receives its report with the original error, and without the hook the SDK logs it in full at Error. By default, `messageCreate` handlers and commands run up to eight at a time and other events one at a time. The [`events` option reference](/docs/api/js-ts/client-and-lifecycle/#botoptions-events) explains how to change that per event
