---
title: Apply production patterns for reliable bots
navTitle: Production patterns
description: Audit permissions with preflight, keep reaction panels idempotent, lock channels safely, bound batch reads and export health and metrics
search:
    - preflight
    - capabilities
    - syncPanel
    - syncReactions
    - reaction action bar
    - reaction radio
    - echo suppressor
    - safeDenyChannelPermissions
    - fetchMembersBatch
    - fetchMembersBatchEffect
    - cache profiles
    - cache snapshots
    - errors.inspect
    - health probe
    - prometheus
    - opentelemetry
---

Production Fluxer bots face recurring operational hazards: Drifting guild permissions, duplicate reaction panels after uncertain writes, accidental bot self-lockout when locking channels, unbounded member chunk scans, bloated caches and noisy telemetry. Fluxerly ships dedicated subpath entry points and built-in client primitives for each of these patterns:

- `@neontechspace/fluxerly/preflight`: Declarative capability manifests, least-privilege invite URLs, permission audits and deterministic fix messages
- `@neontechspace/fluxerly/panels`: Idempotent panel sync, reaction sync, reaction action bars, exclusive reaction radios and self-echo suppression
- `@neontechspace/fluxerly/bulk`: Self-lockout-safe channel permission locks and budget-bounded member and channel batch reads
- `@neontechspace/fluxerly/health`: Liveness and readiness evaluation plus a zero-dependency HTTP health probe server
- `@neontechspace/fluxerly/otel`: Zero-dependency metrics aggregation, Prometheus exposition and duck-typed OpenTelemetry Meter binding

The `/preflight`, `/panels` and `/bulk` entry points also provide Effect-native functions (`preflightGuildEffect`, `syncPanelEffect`, `syncReactionsEffect`, `createReactionActionBarEffect`, `createReactionRadioEffect`, `fetchMembersBatchEffect` and `fetchChannelsBatchEffect`), while `/health` and `/otel` accept both default and Effect clients

## Declare capabilities and audit guilds with preflight

Define every permission, managed role, target channel and channel-locking behavior in one manifest with `defineCapabilities` from `@neontechspace/fluxerly/preflight`. Derive the bot's least-privilege installation link from that manifest with `capabilitiesInviteUrl`, run `preflightGuild` to audit a live community (or `evaluatePreflight` on snapshots) and turn each finding into an actionable fix with `formatPreflightFix`:

```ts
import type { Client } from "@neontechspace/fluxerly"
import {
    capabilitiesInviteUrl,
    defineCapabilities,
    formatPreflightFix,
    preflightGuild,
} from "@neontechspace/fluxerly/preflight"

export const botCapabilities = defineCapabilities({
    basePermissions: ["ViewChannel", "SendMessages", "ReadMessageHistory"],
    features: {
        reactionRoles: {
            description: "Assign self-service roles from panel reactions",
            permissions: ["ManageRoles", "AddReactions"],
            channelPermissions: ["ViewChannel", "SendMessages", "AddReactions", "ManageMessages"],
        },
        channelLock: {
            description: "Temporarily prevent members from posting during raids",
            permissions: ["ManageRoles"],
            channelPermissions: ["ViewChannel", "SendMessages", "ManageRoles"],
            locksChannels: true,
            lockPermissions: ["SendMessages", "AddReactions"],
        },
    },
})

export function buildBotInvite(applicationId: string) {
    return capabilitiesInviteUrl(applicationId, botCapabilities, {
        features: ["reactionRoles", "channelLock"],
    })
}

export async function runPermissionDoctor(
    client: Client,
    guildId: string,
    panelChannelId: string,
    assignableRoleIds: readonly string[],
) {
    const result = await preflightGuild(client, guildId, botCapabilities, {
        activeFeatures: ["reactionRoles", "channelLock"],
        managedRoleIds: assignableRoleIds,
        channelTargets: { reactionRoles: [panelChannelId], channelLock: [panelChannelId] },
    })
    if (result.isErr()) return result

    const fixes = result.value.problems.map((problem) =>
        formatPreflightFix(problem, { useMentions: false }),
    )
    return { ok: result.value.ok, fixes }
}
```

When `locksChannels: true` is declared on a feature, preflight checks whether denying `@everyone` without `Administrator` would lock the bot out of that channel and reports a `selfLockoutRisk` problem before any moderator runs a lock command. Pass `useMentions: true` (the default) when posting fixes into a Fluxer channel, or `useMentions: false` for plain-text logs and CLI output

## Keep reaction panels idempotent and suppress self-echoes

Persistent reaction-role and ticket panels must never post duplicate messages when an edit or send times out with an uncertain write outcome (`errors.outcome(error) === "unknown"`). The `syncPanel` helper from `@neontechspace/fluxerly/panels` edits the stored message in place, posts a fresh copy only on confirmed HTTP 404 (`UNKNOWN_MESSAGE`), reconciles uncertain writes by scanning recent channel history with `matchUncertain` (and can adopt an existing panel when local storage is empty via `adoptExisting: true`), saves the winning message ID and synchronizes the panel's reactions via `syncReactions`

Two syncs of one panel can overlap, for example when a command runs while the bot is still starting. Through one client, syncs of the same channel run in the order they were called, so the second loads the ID that the first saved and edits that message, and the content of the last call stays. This works when `loadMessageId` reads the storage each time it is called. Many panels in one channel take longer in total, because their syncs no longer overlap. A sync waits up to 30 seconds for the one before it and then goes ahead, so storage that never answers cannot block the channel. Several processes that manage the same panel still need a shared lock, or a single process that owns the panel

An edit replaces both the text and the embeds, so a panel that changes from an embed to plain text keeps nothing of the old one. Attached files stay, and so do the message's flags unless `desired.flags` sets them

A reaction radio lets each user hold one option. Give a role in `onSelect` and take it back in `onDeselect`. The radio runs both for one user in order and follows the reactions on the message, so the role still fits after fast clicks, a restart or a slow request. For a user it does not know yet, it reads which options they have and removes only those

The `attach` method subscribes to every event the radio needs. A bot that filters events first can call the radio in its own handlers instead. Pass the event context on there, because a slow handler can run a removal after a newer pick, and only the context tells which came first:

```ts
import type { Client } from "@neontechspace/fluxerly"
import type { ReactionRadio } from "@neontechspace/fluxerly/panels"

export function followRadio(client: Client, radio: ReactionRadio, guildId: string) {
    client.on("messageReactionAdd", (reaction, signal, context) =>
        reaction.guildId === guildId ? radio.handle(reaction, signal, context) : undefined,
    )
    client.on("messageReactionAddMany", (batch, signal, context) =>
        batch.guildId === guildId ? radio.handleBatch(batch, signal, context) : undefined,
    )
    client.on("messageReactionRemove", (reaction, signal, context) =>
        reaction.guildId === guildId ? radio.handleRemove(reaction, signal, context) : undefined,
    )
}
```

In an Effect bot, pass the context as the second argument, as in `radio.handle(reaction, context)`

A removal that is already on its way to Fluxer can take a reaction that the user adds again in that moment. No bot can prevent that, but the radio notices: The earlier choice stays, and `onDeselect` runs with the reason `lost`, for example to ask the user to pick again

When a bot removes a user's reaction on an action bar or radio panel, Fluxer dispatches a `MESSAGE_REACTION_REMOVE` event back to the bot. Share one `createEchoSuppressor` between `createReactionActionBar` or `createReactionRadio` and `messageReactionRemove` handlers so bot-initiated removals are ignored while genuine user un-reactions still run. When an action or a `canSelect` check fails, the controller still takes the user's reaction back before the error reaches `onError`, so the user can try again:

```ts
import { EmbedBuilder, type Client } from "@neontechspace/fluxerly"
import {
    createEchoSuppressor,
    createReactionActionBar,
    createReactionRadio,
    syncPanel,
    syncReactions,
} from "@neontechspace/fluxerly/panels"

export async function installTicketAndRolePanels(
    client: Client,
    panelChannelId: string,
    store: { load(key: string): Promise<string | null>; save(key: string, id: string): Promise<void> },
    onOpenTicket: (userId: string) => Promise<void>,
    setTier: (userId: string, tier: string) => Promise<void>,
    clearTier: (userId: string, tier: string) => Promise<void>,
) {
    const echoSuppressor = createEchoSuppressor({ ttlMs: 10_000, maxEntries: 1_024 })
    const marker = "Support Desk"

    const synced = await syncPanel(client, {
        channelId: panelChannelId,
        loadMessageId: () => store.load("ticket-panel"),
        saveMessageId: (id) => store.save("ticket-panel", id),
        desired: {
            embeds: [new EmbedBuilder().title(marker).description("React with 🎫 to open a ticket")],
        },
        reactions: ["🎫"],
        removeStaleReactions: true,
        adoptExisting: true,
        matchUncertain: (message) => message.embeds[0]?.title === marker,
        echoSuppressor,
    })
    if (synced.isErr()) return synced

    // Synchronize standalone reactions when managing an existing message directly
    const reactionSync = await syncReactions(client, panelChannelId, synced.value.message.id, ["🎫"], {
        existing: synced.value.message.reactions ?? null,
        echoSuppressor,
    })
    if (reactionSync.isErr()) return reactionSync

    const actionBar = createReactionActionBar({
        client,
        channelId: panelChannelId,
        messageId: synced.value.message.id,
        echoSuppressor,
        actions: {
            "🎫": async (reaction) => {
                await onOpenTicket(reaction.userId)
            },
        },
    })

    const tierRadio = createReactionRadio({
        client,
        channelId: panelChannelId,
        echoSuppressor,
        options: [
            { emoji: "1️⃣", value: "starter" },
            { emoji: "2️⃣", value: "pro" },
        ],
        onSelect: async (reaction, selection) => {
            await setTier(reaction.userId, selection.value)
        },
        onDeselect: async (reaction, selection) => {
            // Clear only this tier, because the user can already have another one
            await clearTier(reaction.userId, selection.value)
        },
    })

    const actionHandle = actionBar.attach(client)
    const radioHandle = tierRadio.attach(client)
    const removeSub = client.on("messageReactionRemove", (reaction) => {
        if (actionBar.isSelfEcho(reaction) || tierRadio.isSelfEcho(reaction)) return
        // Handle genuine user reaction removals here
    })

    return { actionHandle, radioHandle, removeSub }
}
```

Both `attach` calls subscribe to single and batched reaction additions together, and the radio also to removals. Each returns an `AsyncDisposable` handle, so cleanup stops all of its subscriptions at once

In the Effect API, the callbacks return Effects. Their failures and services stay in the types, `attach` belongs to the scope that runs it, and a failed callback is reported like any other event handler:

```ts
import { Context, Effect } from "effect"
import type { Client } from "@neontechspace/fluxerly/effect"
import { createReactionActionBarEffect, createReactionRadioEffect } from "@neontechspace/fluxerly/panels"

class Members extends Context.Service<
    Members,
    {
        readonly setTier: (userId: string, tier: string) => Effect.Effect<void>
        readonly clearTier: (userId: string, tier: string) => Effect.Effect<void>
        readonly openTicket: (userId: string) => Effect.Effect<void>
    }
>()("Members") {}

export const attachPanelControls = (client: Client, messageId: string) =>
    Effect.all(
        [
            createReactionActionBarEffect({
                client,
                messageId,
                actions: {
                    "🎫": (reaction) => Members.use((members) => members.openTicket(reaction.userId)),
                },
            }).attach(client),
            createReactionRadioEffect({
                client,
                messageId,
                options: [
                    { emoji: "1️⃣", value: "starter" },
                    { emoji: "2️⃣", value: "pro" },
                ],
                onSelect: (reaction, { value }) =>
                    Members.use((members) => members.setTier(reaction.userId, value)),
                onDeselect: (reaction, { value }) =>
                    Members.use((members) => members.clearTier(reaction.userId, value)),
            }).attach(client),
        ],
        { discard: true },
    )
```

## Lock channels safely and bound batch reads

On Fluxer, denying `@everyone` `ViewChannel`, `SendMessages` or `ManageRoles` in a channel strips those rights from a non-Administrator bot unless the bot first has an explicit member allow overwrite. Calling `safeDenyChannelPermissions` from `@neontechspace/fluxerly/bulk` pre-grants a restorable bot member allow overwrite (intersected with permissions the bot holds in the channel, and skipped automatically when the bot already holds `Administrator`) before applying the target deny, and returns a frozen `ChannelPermissionSnapshot` delta. Later, `restoreChannelPermissions` reverses only the bits changed by the lock against live overwrites, restores the target overwrite before removing the bot's safety allow overwrite, and deletes empty `0n`/`0n` overwrites cleanly

For a membership check, `fetchMembersBatch` and `fetchMembersBatchEffect` request up to 100 distinct IDs at a time. Batches on the same client take turns using the gateway. The total `budgetMs` includes time in that queue, gateway requests, rate-limit waits and optional REST reads

Fluxer can omit an ID without explaining why. With `fallbackToRest: true`, the helper checks omitted IDs and IDs left unread by a failed stream one at a time. Only an HTTP 404 with `UNKNOWN_MEMBER` puts an ID in `missingIds`. Any unresolved ID stays in `unknownIds`, so a bot can defer a decision about that user. The `observedAt` map records when each member or confirmed absence was received in milliseconds

For channels and threads, `fetchChannelsBatch` reads `channels.fetchAll(guildId)` once when more than one ID is requested and falls back to bounded-concurrency per-ID `channels.fetch` for threads or uncached channels. Both clients reject a response with a mismatched channel ID or a missing or mismatched community ID, even when the bot can read that channel

```ts
import { Permissions, type Client } from "@neontechspace/fluxerly"
import {
    fetchChannelsBatch,
    fetchMembersBatch,
    restoreChannelPermissions,
    safeDenyChannelPermissions,
} from "@neontechspace/fluxerly/bulk"

export async function lockAndRestoreChannel(client: Client, guildId: string, channelId: string) {
    const locked = await safeDenyChannelPermissions(
        client,
        channelId,
        guildId,
        Permissions.SendMessages | Permissions.AddReactions,
        { auditReason: "Incident channel lock" },
    )
    if (locked.isErr()) return locked

    // Persist locked.value (converting bigint fields if stored in JSON) until unlock time
    return await restoreChannelPermissions(client, channelId, locked.value, {
        auditReason: "Incident resolved",
    })
}

export async function inspectGuildResources(
    client: Client,
    guildId: string,
    userIds: readonly string[],
    channelIds: readonly string[],
) {
    const [membersRes, channelsRes] = await Promise.all([
        fetchMembersBatch(client, guildId, userIds, {
            budgetMs: 15_000,
            fallbackToRest: true,
        }),
        fetchChannelsBatch(client, guildId, channelIds, { concurrency: 4 }),
    ])
    if (membersRes.isErr()) return membersRes
    if (channelsRes.isErr()) return channelsRes

    return {
        foundMembers: membersRes.value.members.size,
        observedAt: membersRes.value.observedAt,
        missingMembers: membersRes.value.missingIds,
        unknownMembers: membersRes.value.unknownIds,
        timedOut: membersRes.value.timedOut,
        foundChannels: channelsRes.value.channels.size,
        missingChannels: channelsRes.value.missingIds,
    }
}
```

An Effect bot can limit each REST lookup while keeping the whole check within one budget. The helper uses the caller's clock and releases the active stream on interruption

```ts
import { fetchMembersBatchEffect } from "@neontechspace/fluxerly/bulk"
import type { Client } from "@neontechspace/fluxerly/effect"

export function checkParticipants(client: Client, guildId: string, userIds: readonly string[]) {
    return fetchMembersBatchEffect(client, guildId, userIds, {
        budgetMs: 15_000,
        fallbackToRest: true,
        restTimeoutMs: 5_000,
    })
}
```

## Bound caches, persist structural snapshots and inspect errors without PII

Instead of tuning ten cache categories by hand, pass a preset cache profile (`"minimal"`, `"balanced"` or `"full"`) directly as `cache` or inside `cache.profile`, optionally paired with `totalMaxBytes` to scale enabled category budgets proportionally:

- `"minimal"`: Retains structural community metadata only (`guilds`, `channels` and `roles`, 8 MiB accounted total) for constrained hosts
- `"balanced"`: Retains structural metadata plus bounded volatile caches (`members`, `users` and `voiceStates` with 15-minute age limits, 30 MiB accounted total)
- `"full"`: Enables all ten categories with age expiry on high-churn caches (88 MiB accounted total)

To speed up warm restarts without writing message content, member lists or user profiles to disk, restrict `createFileCacheSnapshotStore` and `cache.snapshotStore` to `kinds: ["guilds", "channels", "roles"]`. Snapshot files write atomically with mode `0600` in a `0700` directory, preserve `BigInt` permission fields and bind each snapshot to a fingerprint derived from the Fluxer instance and bot token so token rotation invalidates older files automatically. On hydration, live gateway and REST observations always win unless `overwriteExisting: true` is passed to `client.cache.importSnapshot`

For structured logs, metrics and alerts that must never leak message text, usernames or raw stack traces, `errors.inspect(error)` returns a frozen, PII-free `ErrorSummary` (`tag`, `code`, `reason`, `outcome`, `status`, `apiCode`, `retryable`, `retryAfterMs`, `isDefect`), and `errors.classifyWrite(error)` classifies write failures into `"retry"`, `"rejected"` or `"uncertain"`:

```ts
import {
    createClient,
    createFileCacheSnapshotStore,
    errors,
    type Client,
} from "@neontechspace/fluxerly"

export function createProductionClient(token: string | undefined, snapshotDir: string) {
    const store = createFileCacheSnapshotStore(snapshotDir, {
        kinds: ["guilds", "channels", "roles"],
    })

    return createClient({
        token,
        cache: {
            profile: "balanced",
            totalMaxBytes: 16_777_216,
            snapshotStore: {
                store,
                kinds: ["guilds", "channels", "roles"],
                maxSnapshotAgeMs: 30 * 60_000,
            },
        },
        onError: (report) => {
            const summary = errors.inspect(report.error)
            console.error(JSON.stringify({ kind: report.kind, ...summary }))
        },
    })
}

export async function sendAndClassify(client: Client, channelId: string, content: string) {
    const sent = await client.messages.send(channelId, content)
    if (sent.isOk()) return { ok: true as const, messageId: sent.value.id }

    const summary = errors.inspect(sent.error)
    const action = errors.classifyWrite(sent.error)
    return { ok: false as const, action, summary }
}
```

## Expose health probes and OpenTelemetry or Prometheus metrics

Wire `@neontechspace/fluxerly/health` and `@neontechspace/fluxerly/otel` into the bot's lifecycle without adding third-party telemetry dependencies:

- **Health probes** created with `createHealthProbe` bind to `127.0.0.1` by default. The `/livez` endpoint (`livePath`) returns 200 until the client is `Closed`. The `/readyz` endpoint (`readyPath`) returns 200 only while event intake is open, the client and all local shards are connected, at least one shard exists and all custom checks pass. A drain makes new readiness requests return 503 immediately, even while the gateway stays connected. The probe reads fresh diagnostics after pending checks finish. The `evaluateHealth` helper computes the same frozen report for an existing HTTP server without exposing tokens, IDs or raw errors
- **Metrics and OpenTelemetry:** The `createMetricsObserver` helper passes its synchronous `observe` callback to `createClient({ observe: metrics.observe })`, aggregates REST latency, retries, proactive and reactive rate-limit waits, gateway reconnects, resumes and handler durations with bounded `maxSeries` cardinality protection, renders Prometheus text via `toPrometheus()` and forwards observations and live diagnostics gauges to any duck-typed OpenTelemetry Meter via `bindMeter(meter)`

```ts
import { createClient } from "@neontechspace/fluxerly"
import { createHealthProbe, evaluateHealth } from "@neontechspace/fluxerly/health"
import { createMetricsObserver, type OtelMeter } from "@neontechspace/fluxerly/otel"

export async function startObservableBot(
    token: string | undefined,
    checkDatabase: () => Promise<boolean>,
    meter?: OtelMeter,
) {
    const metrics = createMetricsObserver({ prefix: "fluxer_bot", maxSeries: 512 })
    const client = createClient({ token, observe: metrics.observe })
    metrics.attachDiagnostics(client)

    const meterBinding = meter === undefined ? undefined : metrics.bindMeter(meter)
    const probe = createHealthProbe(client, {
        host: "127.0.0.1",
        port: 8081,
        checks: { database: checkDatabase },
        checkTimeoutMs: 3_000,
    })

    const probeUrl = await probe.start()
    const report = await evaluateHealth(client, { database: checkDatabase })

    return {
        client,
        probeUrl,
        report,
        scrapePrometheus: () => metrics.toPrometheus(),
        close: async () => {
            meterBinding?.unbind()
            await probe.close()
            await client.shutdown()
        },
    }
}
```

Combine these patterns with the [production checklist](/docs/production-checklist/), [deploying guide](/docs/deploying/) and [logging guide](/docs/logging/) before shipping a bot to live communities
