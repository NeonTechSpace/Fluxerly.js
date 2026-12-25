---
title: Build workflows with Effect
navTitle: Effect workflows
description: Handle expected failures, collect replies and limit concurrent reads
---

After the [first Effect bot](/docs/effect-first-bot/), these examples take a native `Client` as a parameter. It can come from `createClient`, from the `FluxerClient` service described in [Effect application testing](/docs/effect-application-testing/) or from the `client` that `runBot` passes to its handlers and `setup`. Each helper returns an [Effect](/docs/glossary/#effect). Call it with `yield*` inside the application program

## Handle success and expected failure

Use `Effect.match` to turn either success or an expected failure into a value

```ts
import { Effect } from "effect"
import type { Client } from "@neontechspace/fluxerly/effect"

export function sendNotice(client: Client, channelId: string) {
    return client.messages.send(channelId, "The event starts in ten minutes").pipe(
        Effect.match({
            onSuccess: message => ({ status: "confirmed" as const, messageId: message.id }),
            onFailure: error => ({ status: "failed" as const, error }),
        }),
    )
}
```

The failure branch retains the expected SDK error for the caller. Defects and interruption still propagate to the caller

<details>
<summary>Decide whether a failed send can be repeated</summary>

A message error's `outcome` field is `notDispatched` when the request never left the client, `rejected` when Fluxer refused it, and `unknown` when it may have been delivered. Reconcile an `unknown` outcome before another send attempt, because repeating it can post a duplicate. The `errors.isRetryable(error)` helper, exported by both entry points, says whether repeating the same call is safe. See [reliability](/docs/reliability/)

</details>

## Collect replies and clean up

A nested scope cleans up a short conversation's collector while the bot stays open

```ts
import { Effect } from "effect"
import type { Client } from "@neontechspace/fluxerly/effect"

export function askPreferredName(client: Client, channelId: string, userId: string) {
    return Effect.scoped(
        Effect.gen(function* () {
            const collector = yield* client.messages.collect(channelId, {
                filter: message => message.author.id === userId && !message.author.isBot,
                maxMessages: 1,
                timeoutMs: 30_000,
            })
            yield* client.messages.send(channelId, "What name should the bot use?")
            const result = yield* collector.result()
            return result.messages[0]?.content
        }),
    )
}
```

The client must already be connected. The `yield*` expression finishes registration before sending the prompt, so a fast reply can be observed. Success, prompt failure and interruption all release the collector before this helper completes. The outer client stays open

A timeout can return `undefined`. A [gateway gap](/docs/glossary/#gateway-gap) fails collection because replies may have been missed. The prompt remains posted after collection ends

## Run independent reads together

Fetch independent data at the same time, with a limit on concurrent requests. REST reads need no connected gateway

```ts
import { Effect } from "effect"
import type { Client } from "@neontechspace/fluxerly/effect"

export function readGuildOverview(client: Client, guildId: string) {
    return Effect.all({
        guild: client.guilds.fetch(guildId),
        channels: client.channels.fetchAll(guildId),
    }, { concurrency: 2 })
}
```

A failure interrupts unfinished sibling work and waits for its finalizers. The SDK's request limits and rate-limit handling still apply. Concurrent reads can observe different remote revisions

## Count messages without storing them all

A Stream describes values processed as they arrive

```ts
import { Stream } from "effect"
import type { Client } from "@neontechspace/fluxerly/effect"

export function countRecentHumanMessages(client: Client, channelId: string) {
    return client.messages.iterateHistory(channelId, { maxItems: 200, pageSize: 50 }).pipe(
        Stream.runFold(() => 0, (count, message) => count + (message.author.isBot ? 0 : 1)),
    )
}
```

Messages arrive newest first. Requests begin when the Stream is consumed, page failures remain failures, and interruption waits for in-flight cleanup

## Read history and post a summary

Keep reusable work as Effects and run the completed program at the application entry point

```ts
import { Effect, Stream } from "effect"
import { createClient } from "@neontechspace/fluxerly/effect"

export function postActivitySummary(token: string, channelId: string) {
    return Effect.scoped(
        Effect.gen(function* () {
            const client = yield* createClient({ token })
            const count = yield* client.messages.iterateHistory(channelId, {
                maxItems: 200,
                pageSize: 50,
            }).pipe(Stream.runFold(() => 0, total => total + 1))

            return yield* client.messages.send(channelId, `Scanned ${count} recent messages`)
        }),
    )
}
```

Run the returned Effect with `Effect.runPromise` from the application entry point, or `yield*` it inside a larger program. A failed history scan skips the summary. Reconcile an [uncertain](/docs/glossary/#uncertain-write) summary delivery before rerunning the job, which can otherwise post a duplicate

For the next step, learn [Effect resource management](https://effect.website/docs/v4/resource-management/introduction) and [expected errors versus defects](https://effect.website/docs/v4/error-management/two-error-types)
