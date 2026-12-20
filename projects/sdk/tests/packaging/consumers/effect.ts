import { Config, Context, Effect, Layer, Redacted, Stream, type Scope } from "effect"
import { createTestBot, FluxerTestClient } from "@neontechspace/fluxerly/effect/testing"
import {
    type GuildCreate,
    createClient,
    createWebhookClient,
    defineBot,
    FluxerClient,
    runBot,
    guards,
    errors,
    type BotOptions,
    type BotEvents,
    type BotEventContext,
    type SendError,
    oauth,
    OAuthScopes,
    colors,
    permissionBits,
    text,
    type ColorInput,
    type RgbColor,
    type PermissionBitInspection,
    type PermissionName,
    type TextSplitOptions,
    type TextTruncateOptions,
    hierarchy,
    ChannelType,
    Permissions,
    MessageFlags,
    StagePrivacyLevel,
    UserFlags,
    GuildDisabledOperations,
    EmbedBuilder,
    builders,
    commands,
    supervisor,
    createRateLimitCoordinatorServer,
    createHttpRateLimitCoordinator,
    createFileCacheSnapshotStore,
    type ForwardMessageInput,
    type MessageSnapshot,
    type User,
    type UserProfile,
    type Guild,
    type GuildRole,
    type GuildChannel,
    type GuildAnnouncementChannel,
    type GuildStageChannel,
    type StageChannelCreate,
    type StageInstance,
    type StageCountsUpdate,
    type StageVoiceStatesSync,
    type VoiceJoinQueued,
    type ForumUnreads,
    type GuildSubscriptionsInput,
    type RtcRegion,
    type VoiceServerUpdate,
    type ChannelFollowInput,
    type FollowedChannel,
    type ChannelFollowerStats,
    type CrosspostSource,
    type CrosspostSourceGuild,
    type SelectedMessage,
    WebhookType,
    type Webhook,
    type IncomingWebhook,
    type ChannelFollowerWebhook,
    type UnknownWebhook,
    type MessageContextReference,
    type Client,
    type ShardRecoveryDiagnostic,
    type ShardState,
    type ShardingOptions,
    type EffectIdentifyCoordinator,
    type EffectSessionStore,
    ConfigurationError,
    type MessageReference,
    type MessageOperationFailure,
    type InputValidationDetail,
    type Message,
    type MessageNonce,
    type MessageHistoryQuery,
    type MessageSearchContext,
    type MessageSearchPage,
    type MessageSearchQuery,
    type MessageSearchIterationLimits,
    type MessageDeletion,
    type MessageBulkDeletion,
    type TypingStart,
    type PresenceUpdate,
    type FailureReport,
    type LogRecord,
    type ClientOptions,
    type CacheSnapshot,
    type CacheSnapshotImportReport,
    type CacheSnapshotStore,
    type MessageCacheOptions,
    type MessageCacheSettings,
    type Collector,
    type CollectorOptions,
    type CollectorResult,
    type CooldownStore,
    type EventWithContext,
    type MemberReference,
    type VoiceConnectionReference,
    type VoiceState,
    type VoiceStateSnapshot,
    type RoleHierarchyInput,
    type InstanceLimits,
    type InstanceLimitRule,
    type InstanceOptions,
    type ResolvedInstance,
    type AttachmentFileSource,
    type AttachmentInput,
    type AttachmentStreamSource,
    type RateLimitCoordinator,
    type RateLimitCoordinatorServer,
    type SupervisorBroadcastEntry,
    type SupervisorOptions,
    type PrefixCommandMetadata,
    type CommandHelpOptions,
    type DiscoverySearchPage,
    type DirectMessageLatestMessages,
    type WebhookClient,
    type WebhookMessageReference,
    type WebhookTokenEdit,
    type SupervisorWaitOptions,
    type OAuthClient,
    type OAuthConnection,
    type OAuthIntrospection,
} from "@neontechspace/fluxerly/effect"

/** Packed declarations expose the one-object native runner with commands and a scoped setup Effect */
export const packedRunBot = runBot({
    token: "fixture-only",
    processSignals: false,
    setup: (client) => client.on("guildCreate", () => Effect.void),
    commands: {
        prefix: (message) => Effect.succeed(message.guildId === undefined ? "?" : "!"),
        mentionPrefix: true,
        onReject: "reply",
        use: [
            (context, next) =>
                Effect.andThen(
                    Effect.sync(() => context.name),
                    next,
                ),
        ],
        commands: {
            ping: { execute: ({ reply }) => reply("Pong") },
            roll: {
                guard: [guards.guildOnly(), guards.requirePermissions(["SendMessages"])],
                cooldown: { durationMs: 1_000, per: "guild" },
                arguments: { sides: { type: "integer", min: 2, max: 100, default: 6 } },
                execute: ({ values }) => Effect.sync(() => values.sides satisfies number),
            },
        },
    },
})
// @ts-expect-error The installer overload was removed; pass events, commands or setup instead
runBot({ token: "fixture-only" }, () => Effect.succeed([]))

const BotService = Context.Service<{ readonly name: string }>("packed-bot-service")

/** The handler requirement stays in the caller's Effect environment. */
export function packedSimpleRunBot() {
    const events: BotEvents<SendError, Context.Service.Identifier<typeof BotService>> = {
        messageCreate: (ctx) =>
            Effect.gen(function* () {
                const service = yield* BotService
                const message: Message = ctx.message
                const client: Client = ctx.client
                const response = yield* ctx.reply({ content: `${service.name}: ${message.id}` }, { timeoutMs: 5_000 })
                void client
                void response
            }),
        channelPinsUpdate: (ctx) =>
            Effect.sync(() => {
                const event: BotEventContext<"channelPinsUpdate"> = ctx
                const channelId: string = event.event.channelId
                void channelId
                // @ts-expect-error The message shortcut belongs only to messageCreate
                void ctx.message
            }),
    }
    const options: BotOptions<SendError, Context.Service.Identifier<typeof BotService>> = {
        token: "fixture-only",
        events,
        processSignals: false,
    }
    const program = runBot(options)
    // @ts-expect-error Running the bot requires the handler's service
    Effect.runPromise(program)
    const complete = program.pipe(Effect.provideService(BotService, { name: "fixture" }))
    Effect.runPromise(complete)
    return complete
}

export function packedInferredBotService() {
    const program = runBot({
        token: "fixture-only",
        events: { channelPinsUpdate: () => Effect.as(BotService, undefined) },
    })
    // @ts-expect-error The handler's service is inferred without annotating BotOptions
    Effect.runPromise(program)
    return program.pipe(Effect.provideService(BotService, { name: "fixture" }))
}

export function packedSimpleSelectedMessages() {
    return runBot({
        token: "fixture-only",
        messageFields: ["attachments"],
        events: {
            messageCreate: (ctx) =>
                Effect.gen(function* () {
                    void ctx.message.attachments
                    // @ts-expect-error Unselected message fields are absent
                    void ctx.message.embeds
                    const fetched = yield* ctx.client.messages.fetch({
                        id: ctx.message.id,
                        channelId: ctx.message.channelId,
                    })
                    void fetched.attachments
                    // @ts-expect-error Client operations keep the selected message shape
                    void fetched.embeds
                    const replied = yield* ctx.reply({ content: "Pong!" })
                    void replied.attachments
                    // @ts-expect-error Reply results keep the selected message shape
                    void replied.embeds
                }),
        },
    })
}

const FirstBotService = Context.Service<{ readonly first: true }>("packed-first-bot-service")
const SecondBotService = Context.Service<{ readonly second: true }>("packed-second-bot-service")
const BotCacheService = Context.Service<{ readonly cache: true }>("packed-bot-cache-service")

export function packedMultipleBotServices() {
    const program = runBot({
        token: "fixture-only",
        messageFields: ["attachments"],
        onError: () => Effect.as(BotCacheService, undefined),
        events: {
            messageCreate: (ctx) => {
                void ctx.message.attachments
                // @ts-expect-error A selected message has no unselected embeds
                void ctx.message.embeds
                return Effect.as(FirstBotService, undefined)
            },
            channelPinsUpdate: (ctx) => {
                void ctx.event.channelId
                return Effect.as(SecondBotService, undefined)
            },
        },
    })
    // @ts-expect-error Both event services and the failure hook service are required
    Effect.runPromise(program)
    const first = program.pipe(Effect.provideService(FirstBotService, { first: true }))
    // @ts-expect-error A second event service and failure hook service are still required
    Effect.runPromise(first)
    const second = first.pipe(Effect.provideService(SecondBotService, { second: true }))
    // @ts-expect-error The failure hook service is still required
    Effect.runPromise(second)
    const complete = second.pipe(Effect.provideService(BotCacheService, { cache: true }))
    Effect.runPromise(complete)
    return complete
}

export function packedRejectUnsupportedBotEvent() {
    return runBot({
        token: "fixture-only",
        events: {
            // @ts-expect-error Simple bot events only accept supported event names
            notAFluxerEvent: () => Effect.void,
        },
    })
}

export function watchGuildJoins(client: Client) {
    return client.on("guildCreate", (event) =>
        Effect.sync(() => {
            const observation: GuildCreate = event
            const guild: import("@neontechspace/fluxerly/effect").Guild = observation
            const joined: boolean = observation.isNewJoin
            const members: number | undefined = observation.memberCount
            const online: number | undefined = observation.onlineCount
            const since: string | null | undefined = observation.joinedAt
            void [joined, members, online, since]
            // @ts-expect-error Event metadata is readonly
            observation.isNewJoin = false
            // @ts-expect-error Plain Guild snapshots do not contain event metadata
            void guild.isNewJoin
            // @ts-expect-error Plain Guild snapshots do not contain delivery-time counts
            void guild.memberCount
        }),
    )
}

/** Packed Effect declarations expose the fields only a created message carries */
export function watchCreatedMessages(client: Client) {
    return client.on("messageCreate", (message) =>
        Effect.sync(() => {
            const kind: number | undefined = message.channelType
            const here: boolean | undefined = message.mentionedHere
            const nicknames: Readonly<Record<string, string>> | undefined = message.nicknames
            void [kind, here, nicknames]
            // @ts-expect-error Nicknames are readonly
            if (message.nicknames) message.nicknames["30"] = "Nick"
        }),
    )
}
const exampleEmbed = { title: "Build finished", fields: [{ name: "Status", value: "Passed", inline: true }] }

/** Packed typed commands retain their handler service requirement */
export function typedCommandTypes(client: Client) {
    return Effect.gen(function* () {
        const created = commands.create({ prefix: "!" })
        const registered = created.register({
            name: "typed",
            arguments: {
                count: { type: "integer" },
                mode: { type: "choice", choices: ["fast", "slow"] },
                target: { type: "userChoice", candidates: [{ id: "1", username: "sample", privateField: true }] },
                userId: { type: "id", mention: "user" },
                channelId: { type: "id", mention: "channel" },
                roleId: { type: "id", mention: "role" },
                note: { type: "text", optional: true },
            },
            execute: ({ values, args }) => {
                const count: number = values.count
                const mode: "fast" | "slow" = values.mode
                const note: string | undefined = values.note
                const raw: readonly string[] = args
                const target: string = values.target.id
                const mentionIds: readonly string[] = [values.userId, values.channelId, values.roleId]
                void mentionIds
                // @ts-expect-error Integer conversion yields a number
                const wrong: string = values.count
                // @ts-expect-error An omitted trailing argument may be undefined
                const required: string = values.note
                // @ts-expect-error Undeclared arguments are not exposed
                values.missing
                // @ts-expect-error Resource projections omit caller-private fields
                values.target.privateField
                void [count, mode, note, raw, target, wrong, required]
                return Effect.service(CommandService)
            },
        })
        const attached = Effect.scoped(registered.attach(client))
        const helpOptions: CommandHelpOptions = { prefix: "!", maxLength: 100 }
        const help: readonly string[] = registered.help(helpOptions)
        void help
        // @ts-expect-error A page ceiling must be explicit
        registered.help({ prefix: "!" })
        // @ts-expect-error Help visibility is synchronous
        registered.help({ prefix: "!", maxLength: 100, include: async () => true })
        // @ts-expect-error Typed handlers still require their declared service
        Effect.runPromise(attached)
        return Effect.provideService(attached, CommandService, { enabled: true })
    })
}

/** Packed declaration coverage for combined code-grant URLs, connections reads, and confidential introspection */
export function oauthCompletion(client: OAuthClient) {
    const pkce = oauth.createPkce()
    return Effect.gen(function* () {
        const authorization = yield* client.authorizationUrl({
            redirectUri: "https://app.example.test/oauth/callback",
            scopes: [OAuthScopes.Identify, OAuthScopes.Bot],
            state: "caller-owned-state",
            codeChallenge: pkce.challenge,
            guildId: "1",
            permissions: 0n,
            disableGuildSelect: true,
        })
        const connections = yield* client.fetchConnections("delegated-access-token")
        const introspection: OAuthIntrospection = yield* client.introspect("candidate-token")
        const connection: OAuthConnection | undefined = connections[0]
        const providerId: string | null | undefined = connection?.providerId
        const url: string | null | undefined = connection?.url
        void [connection, providerId, url]
        return { authorization, introspection }
    })
}

export function oauthInstanceTypes() {
    const credentials = { clientId: "100", clientSecret: "fixture-only" }
    oauth.create(credentials)
    oauth.create({ ...credentials, instance: { url: "https://fluxer.example.test" } })
    oauth.create({ ...credentials, instance: { url: "http://localhost:8080", allowInsecure: true } })
    // @ts-expect-error A supplied instance requires its URL, unlike omitting the whole option
    oauth.create({ ...credentials, instance: {} })
    // @ts-expect-error Plaintext permission does not select an instance
    oauth.create({ ...credentials, instance: { allowInsecure: true } })
}

/** Packed declaration coverage for token lifecycle and tagged webhook references */
export const webhookReferenceTypes = (client: WebhookClient) => {
    const reply: WebhookMessageReference = { type: "reply", target: { id: "100", channelId: "200" } }
    const forward: WebhookMessageReference = {
        type: "forward",
        source: { source: { id: "100", channelId: "200" } },
    }
    const edit: WebhookTokenEdit = { name: "Packed webhook", avatar: null }
    return {
        reply: client.send({ content: "Reply", messageReference: reply }),
        forward: client.send({ messageReference: forward }),
        edit: client.edit(edit),
        fetch: client.fetch(),
        remove: client.delete(),
    }
}
const CommandService = Context.Service<{ readonly enabled: true }>("command-service")

const structuralAttachmentStream: AttachmentStreamSource = {
    getReader(_options?: { readonly mode?: "byob" }) {
        return {
            read: async () => ({ done: true as const }),
            cancel: async () => undefined,
            releaseLock: () => undefined,
        }
    },
}

const structuralAttachmentFile: AttachmentFileSource = {
    size: 2,
    slice: () => structuralAttachmentFile,
    stream: () => structuralAttachmentStream,
}

export const pureHelperTypes = (bits: bigint) =>
    Effect.gen(function* () {
        const input: ColorInput = [255, 136, 0]
        const rgb: RgbColor = [255, 136, 0]
        const options: TextSplitOptions = { maxLength: 2_000 }
        const truncation: TextTruncateOptions = { maxLength: 100, suffix: "..." }
        const snapshot: PermissionBitInspection = permissionBits.inspect(bits)
        // @ts-expect-error Inspection names are immutable
        snapshot.names.push("ManageRoles")
        // @ts-expect-error RGB channels are immutable
        rgb[0] = 0
        // @ts-expect-error Permission names are checked by the public type
        permissionBits.from(["UnknownPermission"])
        return {
            color: colors.parse(input),
            parsed: yield* colors.tryParse("#ff8800"),
            hex: colors.toHex(0xff8800),
            rgb: colors.toRgb(0xff8800),
            chunks: text.split("text", options),
            title: text.truncate("text", truncation),
        }
    })

/** Packed declaration coverage for explicit self-hosted selection and lifetime discovery */
export const resolveSelectedInstance = (client: Client) =>
    Effect.gen(function* () {
        const selected: InstanceOptions = { url: "https://community.example" }
        const created = createClient({ token: "fixture-only", instance: selected })
        const resolved: ResolvedInstance = yield* client.instance.resolve()
        const proxied: boolean = resolved.proxyAttachmentsThroughApi
        return {
            resolved,
            proxied,
            link: resolved.links.channel({ id: "20" }),
            asset: resolved.assets.defaultAvatar("20"),
            created,
        }
    })

export function shardingTypes(client: Client) {
    const plan: ShardingOptions = { totalShards: 2, shardIds: [0, 1] }
    const states: readonly ShardState[] = client.shards
    const recovery: ShardRecoveryDiagnostic | null = states[0]?.recovery ?? null
    // @ts-expect-error Client shard snapshots cannot be replaced
    client.shards = []
    // @ts-expect-error Snapshot arrays cannot be mutated
    states.push({ shardId: 2, state: "Connected", gatewayLatencyMs: null })
    // @ts-expect-error Shard totals are numeric
    createClient({ token: "fixture-only", sharding: { totalShards: "2" } })
    client.messages.collect("20", { guildId: "40" })
    client.messages.collectReactions({ id: "10", channelId: "20" }, { guildId: "40", idleMs: 1_000 })
    return { recovery, created: createClient({ token: "fixture-only", sharding: plan }) }
}

/** Packed native directory and explicitly selected private-message reads preserve public result types */
export function readDiscoveryAndLatestMessages(client: Client, channelId: string) {
    return Effect.gen(function* () {
        const page: DiscoverySearchPage = yield* client.discovery.search({ limit: 1 })
        const result: DirectMessageLatestMessages = yield* client.directMessages.fetchLatestMessages([channelId])
        return { page, result }
    })
}

/** Packed native command routers keep registered service requirements while earlier snapshots remain service-free */
export function optionalCommandTypes(client: Client) {
    const empty = builders.message()
    // @ts-expect-error Empty builders cannot build a message payload
    empty.build()
    // @ts-expect-error Empty variadic calls do not select a message body
    empty.addEmbeds().build()
    // @ts-expect-error Empty variadic calls do not select a message body
    empty.addAttachments().build()
    // @ts-expect-error Empty variadic calls do not select a message body
    empty.addStickers().build()
    return Effect.gen(function* () {
        const original = commands.create({ prefix: "!" })
        const extended = original.register({
            name: "service",
            description: "Uses the command service",
            usage: "[target]",
            onReject: (_context, rejection) =>
                Effect.sync(() => {
                    const retryAtMs: number | null | undefined =
                        rejection._tag === "CommandGuardRejected" ? undefined : rejection.retryAtMs
                    void retryAtMs
                }),
            execute: () => Effect.service(CommandService),
        })
        const listing: readonly PrefixCommandMetadata[] = extended.commands
        const parsed = commands.parseQuoted({ message: null as never, prefix: "!", source: 'service "two words"' })
        const closest: string | undefined = commands.suggest("pnig", ["ping", "help"])
        const minutes: number | undefined = commands.parseArgument("5m", { type: "duration" })
        const delays: import("@neontechspace/fluxerly/effect").CommandArgumentListResult<number> = commands.parseList(
            ["1m", "2h"],
            { type: "duration" },
            { max: 2 } satisfies import("@neontechspace/fluxerly/effect").CommandArgumentListOptions,
        )
        void [closest, minutes, delays]
        const originalAttachment: Effect.Effect<unknown, unknown> = Effect.scoped(original.attach(client))
        void originalAttachment
        const needsService = Effect.scoped(extended.attach(client))
        // @ts-expect-error Registered command services remain required until the caller provides CommandService
        Effect.runPromise(needsService)
        return { listing, parsed, attachment: Effect.provideService(needsService, CommandService, { enabled: true }) }
    })
}

/** Packed native waits infer their payload without a default cancellation error or detached environment */
export function eventWaitTypes(client: Client) {
    const waiting: Effect.Effect<
        import("@neontechspace/fluxerly/effect").TypingStart,
        import("@neontechspace/fluxerly/effect").EventWaitFailure
    > = client.waitFor("typingStart", {
        filter: (event) => {
            // @ts-expect-error Typing events are not message bodies
            event.content
            return event.channelId === "20"
        },
        timeoutMs: 10,
    })
    return waiting
}

/** Packed native supervisor tools retain callback services while child.run owns its nested Scope */
export function supervisorTypes(entry: string) {
    const plan: SupervisorOptions = {
        entry,
        totalShards: 1,
        assignments: [{ id: "worker", shardIds: [0] }],
    }
    const readiness: SupervisorWaitOptions = {}
    const child = supervisor.child.run({
        token: "fixture-only",
        configure: () => Effect.service(CommandService).pipe(Effect.asVoid),
    })
    // @ts-expect-error Callback services remain required until the caller provides CommandService
    Effect.runPromise(child)
    const scopedChild = supervisor.child.run({
        token: "fixture-only",
        configure: () => Effect.forkScoped(Effect.void).pipe(Effect.asVoid),
    })
    Effect.runPromise(scopedChild)
    return Effect.gen(function* () {
        const managed = yield* supervisor.create(plan)
        void readiness
        yield* managed.waitForReady()
        return yield* Effect.provideService(
            child.pipe(Effect.as([managed.status(), managed.start()])),
            CommandService,
            {
                enabled: true,
            },
        )
    })
}

export const useConsumerFeatures = (client: Client, channelId: string, source: MessageReference, userId: string) =>
    Effect.gen(function* () {
        const correlation: MessageNonce = 42
        const input: ForwardMessageInput = { source, nonce: correlation, attachmentIds: [], embedIndices: [0] }
        const forwarded = yield* client.messages.forward(channelId, input)
        const snapshot: MessageSnapshot | undefined = forwarded.messageSnapshots?.[0]
        const sent = yield* client.messages.send(channelId, {
            attachments: [{ data: new Uint8Array([1, 2]), filename: "chart.png" }],
            embeds: [{ image: { url: "attachment://chart.png" } }],
            flags: MessageFlags.SuppressNotifications,
            nonce: "packed-send-nonce",
        })
        const reply = yield* client.messages.reply(sent, { content: "Packed reply", nonce: "packed-reply-nonce" })
        const returnedNonce: string | null | undefined = reply.nonce
        void returnedNonce
        yield* client.messages.edit(sent, { flags: MessageFlags.SuppressEmbeds })
        yield* client.messages.edit(sent, {
            attachments: sent.attachments.map(({ id }) => ({ id, title: "Chart", description: null })),
        })
        const observed: UserProfile = yield* client.users.fetchProfile(userId, { guildId: "20" })
        // @ts-expect-error Forward inputs cannot add content
        client.messages.forward(channelId, { source, content: "extra" })
        // @ts-expect-error Profile observations are immutable
        observed.profile.bio = "changed"
        return { snapshot, observed }
    })

export const useChannels = (client: Client, guildId: string, channelId: string) =>
    Effect.gen(function* () {
        const retained: GuildChannel | undefined = yield* client.channels.get(channelId)
        const created = yield* client.channels.create(guildId, {
            type: ChannelType.Text,
            name: "help",
            permissionOverwrites: [],
        })
        yield* client.channels.fetchAll(guildId)
        yield* client.channels.fetch(created.id)
        yield* client.channels.edit(created.id, { topic: "Help desk" })
        yield* client.channels.reorder(guildId, [{ id: created.id, parentId: null }])
        yield* client.channels.setPermissionOverwrite(created.id, {
            id: guildId,
            type: "role",
            allow: 0n,
            deny: Permissions.ViewChannel,
        })
        yield* client.channels.removePermissionOverwrite(created.id, guildId)
        yield* client.channels.delete(created.id)
        yield* client.channels.create(guildId, {
            type: ChannelType.Link,
            name: "docs",
            url: "https://example.test/docs",
        })
        // @ts-expect-error Link channels require a URL on creation
        client.channels.create(guildId, { type: ChannelType.Link, name: "docs" })
        // @ts-expect-error Channel edits cannot clear a link channel URL with null
        client.channels.edit(created.id, { url: null })
        // @ts-expect-error Permission masks must be bigint
        client.channels.setPermissionOverwrite(channelId, { id: guildId, type: "role", allow: "0", deny: 0n })
        // @ts-expect-error Received channels are immutable
        created.name = "changed"
        return retained
    })

export const useEmbeds = (client: Client, channelId: string) =>
    Effect.gen(function* () {
        const sent = yield* client.messages.send(channelId, { embeds: [exampleEmbed] })
        const title: string | undefined = sent.embeds[0]?.title
        void title
        yield* client.messages.reply(sent, { embeds: [exampleEmbed] })
        yield* client.messages.edit(sent, { embeds: [{ title: "Replacement" }] })
        yield* client.messages.edit(sent, { content: "Plain text", embeds: [] })
        // @ts-expect-error A message body must specify content or embeds
        client.messages.send(channelId, {})
        // @ts-expect-error A reply cannot supply a separate reference
        client.messages.reply(sent, { embeds: [exampleEmbed], messageReference: sent })
        // @ts-expect-error Received arrays are readonly
        sent.embeds.push({ type: "rich" })
        // @ts-expect-error Received-only metadata is not a send field
        client.messages.send(channelId, { embeds: [{ type: "rich" }] })
        const received = sent.embeds[0]
        if (received) {
            // @ts-expect-error Received Embed objects must be copied through EmbedBuilder.from before sending
            client.messages.send(channelId, { embeds: [received] })
            // @ts-expect-error Spreading a received Embed preserves server-only read fields
            client.messages.send(channelId, { embeds: [{ ...received, title: "Updated" }] })
            // @ts-expect-error Received EmbedMedia preserves server-only read fields
            if (received.image) client.messages.send(channelId, { embeds: [{ image: received.image }] })
            yield* client.messages.send(channelId, { embeds: [EmbedBuilder.from(received).title("Updated").build()] })
            yield* client.messages.send(channelId, builders.message().embed(EmbedBuilder.from(received)))
        }
    })

export interface CacheReporter {
    readonly report: (report: FailureReport) => void
}

export const CacheReporter = Context.Service<CacheReporter>("packed-cache-reporter")

export const cacheSettings: MessageCacheSettings = {
    maxAgeMs: (message) => (message.author.isBot ? 0 : null),
}

export const cacheOptions: MessageCacheOptions = {
    maxEntries: 100,
    maxBytes: 1_048_576,
    maxAgeMs: (message) => (message.author.isBot ? 0 : null),
}

/** The hook's required service is part of client creation, while local cache reads remain lazy Effects */
export function createWithCacheReporter(
    token: string,
): Effect.Effect<Client, ConfigurationError, Scope.Scope | CacheReporter> {
    const options: ClientOptions<never, CacheReporter> = {
        token,
        cache: { messages: cacheOptions },
        onError: (report) =>
            Effect.gen(function* () {
                const reporter = yield* CacheReporter
                const cause: import("effect").Cause.Cause<unknown> = report.cause
                void cause
                reporter.report(report)
            }),
    }
    return createClient(options)
}

export function createWithinCallerScope(token: string): Effect.Effect<Client, ConfigurationError, Scope.Scope> {
    return createClient({ token, logging: { level: "warn", categories: { gateway: "debug" } } })
}

export function nativeLoggingOptions(token: string) {
    const records: LogRecord[] = []
    // @ts-expect-error Removed development logging is replaced by levels
    createClient({ token, logging: { development: true } })
    return createClient({ token, logging: { debug: true, sink: (record) => records.push(record) } })
}

/** Invalid client options are misuse, so they are defects rather than a typed failure */
export const handled: Effect.Effect<unknown, never, never> = createClient({ token: "" }).pipe(
    Effect.catchDefect((defect) => Effect.succeed(defect instanceof ConfigurationError ? defect.field : undefined)),
    Effect.scoped,
)

export function rejectedTypeShapes(): void {
    // @ts-expect-error Creation requires a caller-owned scope
    Effect.runSync(createClient({ token: "fixture-only-not-a-credential" }))
    // @ts-expect-error Only declared expected error tags can be handled here
    createClient({ token: "" }).pipe(Effect.catchTag("UnknownError", () => Effect.void))
    // @ts-expect-error Retention policies are synchronous
    createClient({ token: "fixture", cache: { messages: { maxAgeMs: async () => null } } })
    // @ts-expect-error Native failure hooks return Effects, not Promises
    createClient({ token: "fixture", onError: async () => {} })
    const options: ClientOptions<never, CacheReporter> = {
        token: "fixture",
        // @ts-expect-error Native failure hooks cannot request an unrelated service through this explicit options type
        onError: () => Effect.service(Context.Service<{ readonly other: true }>("other")),
    }
    void options
}

/** A native local cache read is a lazy Effect and retains the immutable Message snapshot type */
export function readCachedSnapshot(client: Client): Effect.Effect<Message | undefined, MessageOperationFailure> {
    const lookup = client.messages.get({ id: "10", channelId: "20" })
    return Effect.gen(function* () {
        const snapshot: Message | undefined = yield* lookup
        if (snapshot) {
            const content: string = snapshot.content
            void content
            // @ts-expect-error Cached snapshots are readonly
            snapshot.content = "replacement"
        }
        return snapshot
    })
}

/** Typechecked local occupancy, lazy enumeration and synchronous release through the packed native package */
export function inspectCache(client: Client): Effect.Effect<Message | undefined, ConfigurationError> {
    const diagnostics: import("@neontechspace/fluxerly/effect").ClientDiagnostics = client.diagnostics()
    const options: import("@neontechspace/fluxerly/effect").CacheEntriesOptions = { limit: 10 }
    client.cache.clear()
    return client.cache.entries("messages", options).pipe(
        Effect.map((entries) => {
            const snapshots: readonly import("@neontechspace/fluxerly/effect").CachedResources["messages"][] = entries
            const capacity: number = diagnostics.gatewayRequests.activeCapacity
            void capacity
            // @ts-expect-error Enumerated arrays are readonly
            snapshots.push(entries[0]!)
            return snapshots[0]
        }),
    )
}

export const managed = Effect.scoped(
    Effect.gen(function* () {
        const client = yield* createClient({ token: "fixture" })
        yield* client.run()
    }),
).pipe(Effect.catchTag("AuthenticationError", () => Effect.void))

/** Typechecked registration fragment inside the application's owning Effect scope */
export function registerReply(client: Client) {
    return client.on(
        "messageCreate",
        (message) =>
            Effect.gen(function* () {
                if (message.author.isBot || message.content !== "!ping") return
                yield* client.messages.reply(message, { content: "Pong!" })
            }),
        { concurrency: 4 },
    )
}

/** Typechecked partition readiness hook that waits for a per-server setup without holding a handler slot */
export function registerAfterSetup(client: Client, setups: Map<string, Effect.Effect<void>>) {
    return client.on("messageCreate", (message) => Effect.sync(() => void message.content), {
        partition: "guild",
        partitionReady: (key) => setups.get(key) ?? Effect.void,
    })
}

/** Typechecked typing calls and ephemeral gateway delivery through the packed native package. */
export function typingOperations(client: Client, channelId: string) {
    return Effect.gen(function* () {
        yield* client.messages.typing(channelId, { timeoutMs: 5_000 })
        const work = yield* client.messages.keepTyping(channelId, Effect.succeed("prepared"))
        yield* client.on("typingStart", (event) =>
            Effect.sync(() => {
                const typing: TypingStart = event
                void typing.timestamp
                // @ts-expect-error Typing notices are frozen observations
                event.channelId = "21"
            }),
        )
        return work
    })
}

export function rejectedMessageShapes(client: Client): void {
    const reactionTarget = { id: "10", channelId: "20" }
    // @ts-expect-error Named removal requires an explicit user ID
    client.messages.removeUserReaction(reactionTarget, "👍")
    // @ts-expect-error Clearing one emoji requires its selector
    client.messages.clearReaction(reactionTarget)
    // @ts-expect-error Clear-all takes operation options, never an emoji selector
    client.messages.clearReactions(reactionTarget, "👍")
    // @ts-expect-error Collector registration requires an owning scope
    Effect.runPromise(client.messages.collect("20"))
    // @ts-expect-error Native collector cancellation uses scope lifetime, not AbortSignal options
    client.messages.collect("20", { signal: new AbortController().signal })
    // @ts-expect-error Native filters also return synchronous booleans, not Effects
    client.messages.collect("20", { filter: () => Effect.succeed(true) })
    const page: readonly Message[] = []
    // @ts-expect-error History arrays cannot be mutated
    page.push(page[0]!)
    // Fluxer accepts around with the other cursors and ignores them for the page
    client.messages.fetchHistory("20", { before: "10", around: "9" })
    // @ts-expect-error History IDs remain strings
    client.messages.fetchHistory("20", { before: "10", around: 9 })
    // @ts-expect-error Native history cancellation uses interruption
    client.messages.fetchHistory("20", {}, { signal: new AbortController().signal })
    // @ts-expect-error Native registration retains its owning scope requirement
    Effect.runPromise(client.on("messageCreate", () => Effect.void))
    // @ts-expect-error Native send cancellation uses interruption, not AbortSignal options
    client.messages.send("20", { content: "hello" }, { signal: new AbortController().signal })
    // @ts-expect-error Native message management also uses interruption rather than AbortSignal options
    client.messages.fetch({ channelId: "20", id: "10" }, { signal: new AbortController().signal })
    // @ts-expect-error Native typing uses Effect interruption rather than AbortSignal options
    client.messages.typing("20", { signal: new AbortController().signal })
    // @ts-expect-error Native typing work is an Effect, not a Promise
    client.messages.keepTyping("20", Promise.resolve("prepared"))
    // @ts-expect-error Edit requires content
    client.messages.edit({ channelId: "20", id: "10" }, {})
}

export function collectReplies(client: Client) {
    const options: CollectorOptions = {
        maxMessages: 2,
        timeoutMs: 5_000,
        idleMs: 1_000,
        maxBytes: 1_024,
        maxPendingMessages: 10,
        maxPendingBytes: 2_048,
    }
    return Effect.gen(function* () {
        const collector: Collector = yield* client.messages.collect("20", options)
        yield* collector.close()
        const result: CollectorResult = yield* collector.result()
        // @ts-expect-error Successful collector results are immutable
        result.messages.push(result.messages[0]!)
        const reason: "idle" | "limit" | "timeout" | "stopped" = result.reason
        return reason
    })
}

const MessageProgress = Context.Service<{ readonly accept: (message: Message) => void }>("packed-message-progress")

export function collectWithProgressService(client: Client) {
    const options: CollectorOptions<never, Context.Service.Identifier<typeof MessageProgress>> = {
        onMessage: (message) => Effect.map(MessageProgress, (service) => service.accept(message)),
    }
    const registration: Effect.Effect<
        Collector,
        never,
        Scope.Scope | Context.Service.Identifier<typeof MessageProgress>
    > = client.messages.collect("20", options)
    // @ts-expect-error Providing the scope alone does not satisfy the callback's required service
    Effect.runPromise(Effect.scoped(registration))
    // @ts-expect-error Native progress callbacks return Effects, not Promises
    client.messages.collect("20", { onMessage: async () => {} })
    return registration.pipe(Effect.provideService(MessageProgress, { accept: () => {} }))
}

/** Typechecked explicit page navigation in the caller's Effect context */
export function readOlderMessages(client: Client): Effect.Effect<readonly Message[], MessageOperationFailure> {
    return Effect.gen(function* () {
        const query: MessageHistoryQuery = { limit: 50 }
        const page = yield* client.messages.fetchHistory("20", query, { timeoutMs: 5_000 })
        const oldest = page.at(-1)
        return oldest ? yield* client.messages.fetchHistory("20", { before: oldest.id }) : page
    })
}

/** Packed-declaration usage for explicit indexed search; indexing stays caller-visible and streams own bounded numbered pages */
export function searchIndexedMessages(
    client: Client,
    context: MessageSearchContext,
): Effect.Effect<MessageSearchPage, MessageOperationFailure> {
    const filters: Omit<MessageSearchQuery, "cursor" | "limit" | "page"> = { content: "todo" }
    const limits: MessageSearchIterationLimits = { maxItems: 100, pageSize: 25 }
    const stream = client.messages.iterateSearch(context, filters, limits)
    void stream
    const cursorPage = client.messages.search(context, { cursor: ["opaque"] })
    void cursorPage
    // @ts-expect-error Search context requires a decimal guild or channel ID
    client.messages.search({})
    // @ts-expect-error Iterator filters cannot set their own page
    client.messages.iterateSearch(context, { page: 2 }, { maxItems: 1 })
    // @ts-expect-error Iterator filters cannot replay a provider cursor
    client.messages.iterateSearch(context, { cursor: ["opaque"] }, { maxItems: 1 })
    // @ts-expect-error Native message search options do not accept AbortSignal
    client.messages.search(context, {}, { signal: new AbortController().signal })
    return client.messages.search(context, { content: "todo", has: ["link"] })
}

/** Typechecked message-management fragment in the application's Effect context */
export function manageMessage(client: Client, target: MessageReference): Effect.Effect<void, MessageOperationFailure> {
    return Effect.gen(function* () {
        const message = yield* client.messages.fetch(target, { timeoutMs: 5_000 })
        const edited = yield* client.messages.edit(message, { content: "Updated" })
        yield* client.messages.delete(edited)
    })
}

/** Typechecked event registration in the caller's scope, including explicit event-first generic arguments */
export function watchMessageChanges(client: Client) {
    return Effect.gen(function* () {
        yield* client.on<"messageCreate", never, never>("messageCreate", (message) =>
            Effect.sync(() => {
                const current: Message = message
                void current
            }),
        )
        yield* client.on<"typingStart", never, never>("typingStart", (typing) =>
            Effect.sync(() => {
                const channelId: string = typing.channelId
                void channelId
            }),
        )
        yield* client.on("messageUpdate", (message) =>
            Effect.sync(() => {
                const current: Message = message
                void current
            }),
        )
        yield* client.on("messageDelete", (message) =>
            Effect.sync(() => {
                const deletion: MessageDeletion = message
                const content: string | null | undefined = deletion.content
                const guildId: string | undefined = deletion.guildId
                const memberRoles: readonly string[] | undefined = deletion.member?.roleIds
                void content
                void guildId
                void memberRoles
                // @ts-expect-error A deleted message's member has no account fields
                void deletion.member?.username
                // @ts-expect-error Event guild context is readonly
                deletion.guildId = "99"
                // @ts-expect-error Missing authors are not fabricated
                message.author.username
            }),
        )
        yield* client.on("messageDeleteBulk", (batch) =>
            Effect.sync(() => {
                const deletion: MessageBulkDeletion = batch
                const guildId: string | undefined = deletion.guildId
                void deletion.ids
                void guildId
                // @ts-expect-error Event guild context is readonly
                deletion.guildId = "99"
                // @ts-expect-error Bulk IDs cannot be mutated
                batch.ids.push("10")
            }),
        )
        yield* client.on("channelPinsUpdate", (event) =>
            Effect.sync(() => {
                const update: import("@neontechspace/fluxerly/effect").ChannelPinsUpdate = event
                const guildId: string | undefined = update.guildId
                void guildId
                // @ts-expect-error Event guild context is readonly
                update.guildId = "99"
            }),
        )
    })
}
export function moderationOperations(client: Client, target: import("@neontechspace/fluxerly/effect").MemberReference) {
    const ban: import("@neontechspace/fluxerly/effect").BanInput = { durationMs: 60_000, reason: "Spam" }
    const options: import("@neontechspace/fluxerly/effect").AuditedRequestOptions = { auditReason: "Spam" }
    return Effect.gen(function* () {
        const cleared = yield* client.members.clearTimeout(target, options)
        const expiry: string | null | undefined = cleared.communicationDisabledUntil
        yield* client.members.kick(target, options)
        yield* client.members.ban(target, ban, options)
        yield* client.members.unban(target, options)
        const single: import("@neontechspace/fluxerly/effect").GuildBan = yield* client.members.fetchBan(target)
        const list: readonly import("@neontechspace/fluxerly/effect").GuildBan[] = yield* client.members.fetchBans(
            target.guildId,
        )
        yield* client.on("guildBanAdd", (notice) =>
            Effect.sync(() => {
                const id: string = notice.userId
                void id
            }),
        )
        // @ts-expect-error A string cannot be passed as a numeric timeout duration
        client.members.timeout(target, "60")
        // @ts-expect-error Single-ban reads do not accept an audit reason
        client.members.fetchBan(target, { auditReason: "Read" })
        return { expiry, single, list }
    })
}

/** Packed declarations expose non-media guild voice moderation and observations */
export function voiceOperations(client: Client, target: VoiceConnectionReference, channelId: string) {
    return Effect.gen(function* () {
        const moved = yield* client.members.move(target, channelId)
        const muted: boolean | undefined = moved.isMuted
        const deafened: boolean | undefined = moved.isDeafened
        yield* client.members.disconnect(target)
        yield* client.members.setMute(target, { muted: true })
        yield* client.members.setDeaf(target, { deafened: false })
        const initial = yield* client.on("voiceStateSnapshot", (snapshot) =>
            Effect.sync(() => {
                const current: VoiceStateSnapshot = snapshot
                void current.voiceStates
            }),
        )
        const updates = client.subscribe("voiceStateUpdate")
        yield* client.on("voiceStateUpdate", (state) =>
            Effect.sync(() => {
                const current: VoiceState = state
                const channel: string | null = current.channelId
                const video: boolean = current.isSelfVideoOn
                const sharing: boolean = current.isSelfStreaming
                const encrypted: boolean = current.isE2eeCapable
                const direct: boolean = current.isPeerToPeer
                const revision: number | undefined = current.version
                const watching: readonly string[] = current.viewerStreamKeys
                const memberId: string | undefined = current.member?.userId
                void [channel, video, sharing, encrypted, direct, revision, watching, memberId]
            }),
        )
        // @ts-expect-error Server deafen state is boolean
        client.members.setDeaf(target, { deafened: "yes" })
        // @ts-expect-error Connection IDs are strings
        const invalid: VoiceConnectionReference = { ...target, connectionId: 1 }
        void invalid
        return { muted, deafened, initial, updates }
    })
}

export function useAttachments(client: Client, channelId: string) {
    return Effect.gen(function* () {
        const file = { data: new Uint8Array([1, 2]), filename: "fixture.bin" }
        const sources = [
            { file: structuralAttachmentFile, filename: "sized.bin" },
            { stream: structuralAttachmentStream, size: 2, filename: "streamed.bin" },
        ] as const satisfies readonly AttachmentInput[]
        const sent = yield* client.messages.send(channelId, { attachments: [file, ...sources] })
        const attachment = sent.attachments[0]!
        const refreshed = yield* client.attachments.refreshUrls(attachment.url === undefined ? [""] : [attachment.url])
        const refreshedUrl: string = refreshed[0]!.refreshed
        const bytes: Uint8Array = yield* client.attachments.download(attachment, {
            maxBytes: 1_024,
            timeoutMs: 5_000,
        })
        yield* Stream.runForEach(
            client.attachments.stream(attachment, { maxBytes: 1_024, timeoutMs: 5_000 }),
            (chunk) => Effect.sync(() => void chunk),
        )
        yield* client.messages.reply(sent, { attachments: [file] })
        yield* client.messages.edit(sent, { attachments: [{ id: attachment.id }, file] })
        yield* client.messages.edit(sent, { content: "Cleared", attachments: [] })
        // @ts-expect-error References are edit-only
        client.messages.send(channelId, { attachments: [{ id: attachment.id }] })
        client.messages.send(channelId, {
            attachments: [
                // @ts-expect-error Stream uploads need an exact byte size
                { stream: structuralAttachmentStream, filename: "unknown.bin" },
            ],
        })
        // @ts-expect-error Bounded downloads require maxBytes
        client.attachments.download(attachment, {})
        // @ts-expect-error Bounded streamed downloads require maxBytes
        client.attachments.stream(attachment, {})
        // @ts-expect-error Attachment URL refresh accepts strings only
        client.attachments.refreshUrls([1])
        // @ts-expect-error Attachment input lists remain readonly
        sources.push({ file: structuralAttachmentFile, filename: "later.bin" })
        // @ts-expect-error Received arrays are immutable
        sent.attachments.push(attachment)
        return { url: attachment.url, refreshedUrl, bytes }
    })
}
/** Typechecked targeted nickname and local hierarchy usage against the packed Effect entry point */
export function manageMemberHierarchy(client: Client, target: MemberReference, snapshot: RoleHierarchyInput) {
    return Effect.gen(function* () {
        const renamed = yield* client.members.setNickname(target, null)
        const canTarget = hierarchy.canManage(snapshot)
        const first = snapshot.roles[0]
        const order = first ? hierarchy.compare(first, first) : undefined
        // @ts-expect-error Nicknames use explicit null to clear, not an omitted argument
        client.members.setNickname(target)
        return { renamed, canTarget, order }
    })
}

/** Typechecked delivery-only presence subscription through the packed Effect entry point */
export function watchPresence(client: Client) {
    return client.on("presenceUpdate", (presence) =>
        Effect.sync(() => {
            const update: PresenceUpdate = presence
            const status: string = update.status
            const guildId: string | undefined = update.guildId
            const emojiName: string | null | undefined = update.customStatus?.emoji?.name
            const expiresAt: string | null | undefined = update.customStatus?.expiresAt
            void status
            void guildId
            void emojiName
            void expiresAt
            // @ts-expect-error Presence observations are immutable
            update.afk = true
        }),
    )
}

/** Typechecked explicit selected-member presence intent through the packed Effect entry point */
export function selectMemberPresence(client: Client, guildId: string, memberId: string) {
    return client.presence.setMembers(guildId, [memberId])
}

/** Typechecked fresh hierarchy, optional guild-list fields, and exact cleanup-plan use through the packed Effect entry point */
export function previewModerationCleanup(client: Client, guildId: string, channelId: string, authorId: string) {
    return Effect.gen(function* () {
        const hierarchy = yield* client.members.fetchCanManage({ guildId, userId: authorId })
        const memberships = yield* client.guilds.fetchPage({ withCounts: true })
        const permissions: bigint | undefined = memberships[0]?.permissions
        const plan = yield* client.messages.previewCleanup(channelId, {
            authorId,
            filter: (message) => message.attachments.length > 0,
            maxScanned: 500,
            maxSelected: 200,
        })
        const report = yield* client.messages.cleanup(plan, { onProgress: (event) => void event.batch.batchIndex })
        void permissions
        return { hierarchy, report }
    })
}

/** Packed native input extensions retain lazy Effect composition */
export function approvedRequestInputs(client: Client) {
    const options: import("@neontechspace/fluxerly/effect").TimeoutOptions = {
        timeoutReason: "Timeout context",
        auditReason: "Moderator action",
    }
    const guildAudit: import("@neontechspace/fluxerly/effect").AuditedRequestOptions = {
        auditReason: "Provision reviewed role",
    }
    const channelAudit: import("@neontechspace/fluxerly/effect").AuditedRequestOptions = {
        auditReason: "Provision reviewed channel",
    }
    const mention: import("@neontechspace/fluxerly/effect").CommandArgumentMention = "role"
    return Effect.gen(function* () {
        yield* client.members.timeout({ guildId: "1", userId: "2" }, 60_000, options)
        yield* client.members.clearTimeout({ guildId: "1", userId: "2" }, { timeoutReason: null })
        yield* client.roles.create("1", { name: "Reviewed role", permissions: 0n }, guildAudit)
        yield* client.channels.create("1", { name: "reviewed-channel", type: ChannelType.Text }, channelAudit)
        yield* client.directMessages.editGroup("3", { name: null })
        return mention
    })
}

/** Typechecked local-validation facts through the packed Effect entry point */
export function describeNativeInputValidation(error: MessageOperationFailure): InputValidationDetail | null {
    return error._tag === "MessageOperationError" ? error.inputValidation : null
}

/** Packed announcement operations retain native Effects, interruption options and selected message fields */
export function announcementOperations(
    client: Client<SelectedMessage<readonly ["attachments"]>>,
    target: MessageReference,
) {
    const input: ChannelFollowInput = { targetChannelId: "30" }
    const audit: import("@neontechspace/fluxerly/effect").AuditedRequestOptions = {
        auditReason: "Subscribe reviewed channel",
        timeoutMs: 5_000,
    }
    const read: import("@neontechspace/fluxerly/effect").RequestOptions = { timeoutMs: 5_000 }
    const message: import("@neontechspace/fluxerly/effect").RequestOptions = { timeoutMs: 5_000 }
    const followed: Effect.Effect<FollowedChannel, import("@neontechspace/fluxerly/effect").ChannelOperationFailure> =
        client.channels.follow("20", input, audit)
    const stats: Effect.Effect<ChannelFollowerStats, import("@neontechspace/fluxerly/effect").ChannelOperationFailure> =
        client.channels.fetchFollowerStats("20", read)
    const published = client.messages.publish(target, message) satisfies Effect.Effect<
        SelectedMessage<readonly ["attachments"]>,
        MessageOperationFailure
    >
    const source: Effect.Effect<CrosspostSource, MessageOperationFailure> = client.messages.fetchCrosspostSource(
        target,
        message,
    )
    client.channels.create("40", { type: ChannelType.Announcement, name: "announcements" }, audit)
    client.channels.edit("20", { type: ChannelType.Announcement }, audit)
    client.channels.follow("20", input)
    client.channels.fetchFollowerStats("20")
    client.messages.publish(target)
    client.messages.fetchCrosspostSource(target)
    // @ts-expect-error Following requires a receiving channel ID
    client.channels.follow("20", {})
    // @ts-expect-error Follower reads do not accept an audit reason
    client.channels.fetchFollowerStats("20", { auditReason: "Read" })
    // @ts-expect-error Publishing requires a message reference rather than one positional ID
    client.messages.publish("10")
    // @ts-expect-error Crosspost-source reads also require a message reference
    client.messages.fetchCrosspostSource({ channelId: "20" })
    // @ts-expect-error Native follow cancellation uses Effect interruption
    client.channels.follow("20", input, { signal: new AbortController().signal })
    // @ts-expect-error Native follower-stat cancellation uses Effect interruption
    client.channels.fetchFollowerStats("20", { signal: new AbortController().signal })
    // @ts-expect-error Native publish cancellation uses Effect interruption
    client.messages.publish(target, { signal: new AbortController().signal })
    // @ts-expect-error Native source-read cancellation uses Effect interruption
    client.messages.fetchCrosspostSource(target, { signal: new AbortController().signal })
    return Effect.gen(function* () {
        const follow = yield* followed
        const channelId: string = follow.channelId
        const webhookId: string = follow.webhookId
        const counts = yield* stats
        const channelCount: number = counts.channelCount
        const guildCount: number = counts.guildCount
        // @ts-expect-error Follower counts are immutable observations
        counts.guildCount = 0
        const publishedMessage = yield* published
        // @ts-expect-error Publishing preserves the configured message selection
        void publishedMessage.embeds
        const crosspostSource = yield* source
        return {
            channelId,
            webhookId,
            channelCount,
            guildCount,
            attachments: publishedMessage.attachments,
            crosspostSource,
        }
    })
}

/** Announcement channels and all webhook kinds narrow through their exported constants */
export function announcementResourceTypes(channel: GuildChannel, webhook: Webhook, context: MessageContextReference) {
    if (channel.type === ChannelType.Announcement) {
        const announcement: GuildAnnouncementChannel = channel
        const topic: string | null | undefined = announcement.topic
        void topic
        // @ts-expect-error Announcement channels do not expose voice settings
        void channel.bitrate
    }
    if (webhook.type === WebhookType.Incoming) {
        const incoming: IncomingWebhook = webhook
        void incoming
        // @ts-expect-error Incoming webhook metadata contains no follower source
        void webhook.sourceChannel
    } else if (webhook.type === WebhookType.ChannelFollower) {
        const follower: ChannelFollowerWebhook = webhook
        const sourceId: string | undefined = follower.sourceChannel?.id
        void sourceId
        // @ts-expect-error Known follower webhooks have no unknown-kind marker
        void webhook.rawType
    } else {
        const unknown: UnknownWebhook = webhook
        const rawType: number = unknown.rawType
        void rawType
    }
    // @ts-expect-error Metadata never exposes a webhook token
    void webhook.token
    const sourceContext: MessageContextReference = { channelId: "20", guildId: "30" }
    const sourceId: string | undefined = context.id
    // @ts-expect-error A channel-only context cannot be used as a message operation target
    const incomplete: MessageReference = context
    const target: MessageReference | undefined =
        sourceId === undefined ? undefined : { channelId: context.channelId, id: sourceId }
    void incomplete
    return { sourceContext, target }
}

/** Crosspost source snapshots retain unavailable counts, optional artwork and provider feature strings */
export function crosspostSourceTypes(source: CrosspostSource) {
    const minimal: CrosspostSourceGuild = {
        id: "40",
        name: "Source community",
        description: null,
        features: ["VERIFIED", "PARTNERED", "DISCOVERABLE"],
        approximateMemberCount: null,
        approximatePresenceCount: null,
        discoverable: true,
    }
    const withArtwork: CrosspostSource = { guild: { ...minimal, icon: null, banner: "banner-hash" } }
    const guild: CrosspostSourceGuild = source.guild
    const counts: readonly (number | null)[] = [guild.approximateMemberCount, guild.approximatePresenceCount]
    const description: string | null = guild.description
    const artwork: readonly (string | null | undefined)[] = [guild.icon, guild.banner]
    const features: readonly string[] = guild.features
    const discoverable: boolean = guild.discoverable
    const futureFeature: CrosspostSourceGuild = { ...minimal, features: ["FUTURE_PUBLIC_BADGE"] }
    // @ts-expect-error Crosspost source features must be strings
    const invalidFeature: CrosspostSourceGuild = { ...minimal, features: [0] }
    // @ts-expect-error Received source features are immutable
    guild.features.push("VERIFIED")
    // @ts-expect-error Received source fields are immutable
    guild.approximateMemberCount = 0
    void invalidFeature
    return { withArtwork, futureFeature, counts, description, artwork, features, discoverable }
}

/** Packed Effect declaration coverage for stage channels, stage instances, stage events and voice signaling/state workflows */
export function stageAndVoiceWorkflows(
    client: Client,
    guildId: string,
    channelId: string,
    target: MemberReference,
    channel: GuildChannel,
) {
    return Effect.gen(function* () {
        if (channel.type === ChannelType.Stage) {
            const stageChannel: GuildStageChannel = channel
            const region: string | null | undefined = stageChannel.rtcRegion
            void region
        }
        const createInput: StageChannelCreate = { type: ChannelType.Stage, name: "town-hall", bitrate: 64_000 }
        yield* client.channels.create(guildId, createInput)
        const requestToSpeak: bigint = Permissions.RequestToSpeak
        const started: StageInstance = yield* client.stages.create({
            channelId,
            topic: "Community Q&A",
            privacyLevel: StagePrivacyLevel.GuildOnly,
            sendStartNotification: false,
        })
        const fetched: StageInstance = yield* client.stages.fetch(channelId)
        const updated: StageInstance = yield* client.stages.edit(channelId, { topic: "Updated topic" })
        yield* client.stages.delete(channelId, { disconnectAll: true, auditReason: "Stage finished" })

        yield* client.on("stageInstanceCreate", (instance) => Effect.sync(() => void instance.topic))
        yield* client.on("stageInstanceUpdate", (instance) => Effect.sync(() => void instance.privacyLevel))
        yield* client.on("stageInstanceDelete", (instance) => Effect.sync(() => void instance.id))
        yield* client.on("stageCountsUpdate", (counts: StageCountsUpdate) =>
            Effect.sync(
                () => void [counts.speakerCount, counts.listenerCount, counts.requestCount, counts.videoEnabled],
            ),
        )
        yield* client.on("stageVoiceStatesSync", (sync: StageVoiceStatesSync) =>
            Effect.sync(() => void sync.voiceStates),
        )
        yield* client.on("voiceJoinQueued", (queued: VoiceJoinQueued) => Effect.sync(() => void queued.retryAfterMs))

        const regions: readonly RtcRegion[] = yield* client.voice.getRegions()
        const cachedState: VoiceState | undefined = yield* client.voice.getState(guildId, "conn-1")
        const guildStates: readonly VoiceState[] = yield* client.voice.getGuildStates(guildId)
        const channelStates: readonly VoiceState[] = yield* client.voice.getChannelStates(guildId, channelId)
        const userStates: readonly VoiceState[] = yield* client.voice.getUserStates(guildId, target.userId)
        const grant: VoiceServerUpdate = yield* client.voice.joinAndWait(
            { guildId, channelId, selfDeaf: true },
            { timeoutMs: 10_000 },
        )
        const selfState: VoiceState = yield* client.voice.fetchSelfState(guildId)
        yield* client.voice.updateSelfState(guildId, {
            channelId,
            suppress: false,
            requestToSpeakTimestamp: null,
        })
        const userState: VoiceState = yield* client.voice.fetchUserState(target)
        yield* client.voice.updateUserState(target, { channelId, suppress: true })
        return {
            requestToSpeak,
            started,
            fetched,
            updated,
            regions,
            cachedState,
            guildStates,
            channelStates,
            userStates,
            grant,
            selfState,
            userState,
        }
    })
}

/** Packed Effect declaration coverage for ResolvedInstance version/limits, OAuth call/reads/prompt, op28/op14 and flags */
export function parityInstanceOAuthGatewayAndFlags(client: Client, oauthClient: OAuthClient, user: User, guild: Guild) {
    return Effect.gen(function* () {
        const resolved = yield* client.instance.resolve()
        const version: string | null = resolved.version
        const limits: InstanceLimits | null = resolved.limits
        const rule: InstanceLimitRule | undefined = limits?.rules[0]
        void [version, limits?.defaultsHash, rule?.overrides]

        const pkce = oauth.createPkce()
        const authUrl = yield* oauthClient.authorizationUrl({
            redirectUri: "https://app.example.test/callback",
            scopes: [OAuthScopes.Identify, OAuthScopes.Guilds],
            state: oauth.createState(),
            codeChallenge: pkce.challenge,
            prompt: "consent",
        })
        const calledMe = yield* oauthClient.call("delegated-token", "GET /users/@me")
        const calledGuild = yield* oauthClient.call("delegated-token", "GET /guilds/{guild_id}", {
            params: { guild_id: "100" },
        })
        const oauthUser: User = yield* oauthClient.fetchUser("delegated-token")
        const oauthGuild: Guild = yield* oauthClient.fetchGuild("delegated-token", "100")
        const oauthRoles: readonly GuildRole[] = yield* oauthClient.fetchGuildRoles("delegated-token", "100")

        yield* client.on("forumUnreads", (event: ForumUnreads) => Effect.sync(() => void event.threads[0]?.threadId))
        yield* client.gateway.requestForumUnreads({
            guildId: "100",
            channelId: "200",
            threads: [{ threadId: "300", ackMessageId: "400" }],
        })
        const subscriptionsInput: GuildSubscriptionsInput = {
            "100": {
                active: true,
                sync: true,
                typing: false,
                memberListChannels: { "200": [[0, 99]] },
                members: ["300"],
                focusedChannelId: null,
                threads: true,
                threadMemberLists: ["400"],
                stageAudience: { "500": [[0, 99]] },
                stageWatch: ["500", "501"],
            },
            "101": { focusedChannelId: ["200", "400"] as const },
        }
        yield* client.gateway.updateSubscriptions(subscriptionsInput)

        const isStaff = ((user.flags ?? 0) & UserFlags.Staff) !== 0
        const sendDisabled = ((guild.disabledOperations ?? 0) & GuildDisabledOperations.SendMessage) !== 0
        return { authUrl, calledMe, calledGuild, oauthUser, oauthGuild, oauthRoles, isStaff, sendDisabled }
    })
}

/** Packed Effect declaration coverage for Effect 4 layers, Redacted credentials, sharding stores, subscribe context, teardown, guards, groups, errors, snapshots, rate-limit coordinator and supervisor IPC */
export function effectOperationalSurfaceTypes(client: Client, entry: string, unknownError: unknown) {
    const token = Redacted.make("fixture-only")
    const layerDirect = FluxerClient.layer({ token, shutdownDrainMs: 5_000 })
    const layerConfigured = FluxerClient.layerConfig({
        token: Config.Redacted("FLUXER_BOT_TOKEN"),
        shutdownDrainMs: Config.succeed(5_000),
    })

    const sessionStore: EffectSessionStore<never, Context.Service.Identifier<typeof BotService>> = {
        load: () => Effect.as(BotService, undefined),
        save: () => Effect.as(BotService, undefined),
    }
    const identifyCoordinator: EffectIdentifyCoordinator<never, Context.Service.Identifier<typeof BotService>> = {
        permit: () => Effect.as(BotService, undefined),
    }
    const shardedClient = createClient({
        token,
        sharding: { totalShards: 1, sessions: sessionStore, identify: identifyCoordinator },
    })
    // @ts-expect-error EffectSessionStore and EffectIdentifyCoordinator services propagate to createClient
    Effect.runPromise(Effect.scoped(shardedClient))

    const redactedOAuth = oauth.create({ clientId: "100", clientSecret: Redacted.make("fixture-secret") })
    const redactedWebhook = createWebhookClient({ id: "100", token: Redacted.make("fixture-webhook-token") })
    const redactedWebhookUrl = createWebhookClient.fromUrl(
        Redacted.make("https://fluxer.com/api/v1/webhooks/100/fixture-webhook-token"),
    )

    const withContextStream: Stream.Stream<
        EventWithContext<"messageCreate">,
        import("@neontechspace/fluxerly/effect").EventOverflowError
    > = client.subscribe("messageCreate", { includeContext: true })

    const defined = defineBot({
        teardown: (runningClient) =>
            Effect.gen(function* () {
                const service = yield* BotService
                yield* Effect.addFinalizer(() => Effect.sync(() => void [service.name, runningClient.state]))
            }),
    })
    const botRun = runBot({ token, processSignals: false, ...defined })
    // @ts-expect-error Teardown services remain required while Scope is satisfied internally by runBot
    Effect.runPromise(botRun)
    const providedBot = botRun.pipe(Effect.provideService(BotService, { name: "fixture" }))

    const sharedCooldowns: CooldownStore = commands.memoryCooldowns({ maxEntries: 50 })
    const combinedGuard = guards.all([
        guards.guildOnly(),
        guards.any([guards.channelOnly("20"), guards.channelOnly(["21", "22"])], { deny: "Wrong channel" }),
        guards.not(guards.channelOnly("99"), { deny: "Blocked channel" }),
    ])
    const router = commands
        .create({ prefix: "!", cooldownStore: sharedCooldowns })
        .registerGroup({
            name: "mod",
            guard: combinedGuard,
            cooldown: { durationMs: 5_000, per: "user", store: sharedCooldowns },
        })
        .register({ name: "check", execute: ({ reply }) => reply("ok") }, { group: ["mod"] })

    const requiredPerms: readonly PermissionName[] | undefined = errors.requiredPermissions(unknownError)
    const httpStatus: number | undefined = errors.status(unknownError)
    const missingStage: boolean = errors.isNotFound(unknownError, "stageInstance")
    const missingVoice: boolean = errors.isNotFound(unknownError, "voiceState")

    const coordinatorServer: RateLimitCoordinatorServer = createRateLimitCoordinatorServer({
        host: "127.0.0.1",
        port: 0,
        authToken: "secret",
    })
    const coordinator: RateLimitCoordinator = createHttpRateLimitCoordinator({
        url: "http://127.0.0.1:8080",
        authToken: "secret",
        timeoutMs: 250,
    })
    const snapshotStore: CacheSnapshotStore = createFileCacheSnapshotStore("/tmp/fluxerly-cache-snapshots")
    const coordinatedClient = createClient({
        token,
        rest: { rateLimitCoordinator: coordinator, coordinatorTimeoutMs: 250 },
        cache: {
            guilds: true,
            voiceStates: true,
            snapshotStore: { store: snapshotStore, hydrateOnConnect: true, persistOnShutdown: true },
        },
    })
    const exported: CacheSnapshot = client.cache.exportSnapshot()
    const imported: CacheSnapshotImportReport = client.cache.importSnapshot(exported, {
        maxAgeMs: 60_000,
        overwriteExisting: false,
    })

    const supervisorProgram = Effect.gen(function* () {
        const managed = yield* supervisor.create({
            entry,
            totalShards: "auto",
            processes: 2,
            token,
            watchdogMs: 30_000,
        })
        const entries: readonly SupervisorBroadcastEntry<{ readonly ok: boolean }>[] = yield* managed.broadcast<{
            readonly ok: boolean
        }>("health", { ping: 1 }, { timeoutMs: 5_000 })
        const routed: number = yield* managed.requestForGuild<number>("100", "guildCount", undefined, {
            timeoutMs: 5_000,
        })
        yield* managed.restartChild("process-0", { waitForReady: true, timeoutMs: 10_000 })
        yield* managed.rollingRestart({
            maxUnavailable: 1,
            delayBetweenMs: 500,
            waitForReady: true,
            timeoutMs: 10_000,
        })
        return { entries, routed }
    })
    const childRun = supervisor.child.run({
        token,
        configure: ({ ipc }) =>
            Effect.gen(function* () {
                const off = yield* ipc.handle<{ readonly ping: number }, { readonly ok: boolean }>("health", () =>
                    Effect.succeed({ ok: true }),
                )
                yield* ipc.broadcast("health")
                yield* ipc.requestForGuild("100", "guildCount")
                off()
            }),
    })

    // Independent onError, identify, sessions.load and sessions.save service composition across all Effect entry points
    const OnErrorSvc = Context.Service<{ readonly onError: true }>("packed-sharding-on-error")
    const IdentifySvc = Context.Service<{ readonly identify: true }>("packed-sharding-identify")
    const LoadSvc = Context.Service<{ readonly load: true }>("packed-sharding-load")
    const SaveSvc = Context.Service<{ readonly save: true }>("packed-sharding-save")
    type AllFourShardingServices =
        | Context.Service.Identifier<typeof OnErrorSvc>
        | Context.Service.Identifier<typeof IdentifySvc>
        | Context.Service.Identifier<typeof LoadSvc>
        | Context.Service.Identifier<typeof SaveSvc>

    const shardedLayer: Layer.Layer<FluxerClient, never, AllFourShardingServices> = FluxerClient.layer({
        token,
        onError: () =>
            Effect.andThen(
                OnErrorSvc,
                Effect.addFinalizer(() => Effect.void),
            ),
        sharding: {
            totalShards: 2,
            identify: { permit: () => Effect.as(IdentifySvc, undefined) },
            sessions: {
                load: () => Effect.as(LoadSvc, undefined),
                save: () => Effect.as(SaveSvc, undefined),
            },
        },
    })
    const shardedConfigLayer: Layer.Layer<FluxerClient, Config.ConfigError, AllFourShardingServices> =
        FluxerClient.layerConfig({
            token: Config.Redacted("FLUXER_BOT_TOKEN"),
            onError: () =>
                Effect.andThen(
                    OnErrorSvc,
                    Effect.addFinalizer(() => Effect.void),
                ),
            sharding: {
                totalShards: 2,
                identify: { permit: () => Effect.as(IdentifySvc, undefined) },
                sessions: {
                    load: () => Effect.as(LoadSvc, undefined),
                    save: () => Effect.as(SaveSvc, undefined),
                },
            },
        })
    const shardedTestLayer: Layer.Layer<FluxerTestClient | FluxerClient, never, AllFourShardingServices> =
        FluxerTestClient.layer({
            onError: () =>
                Effect.andThen(
                    OnErrorSvc,
                    Effect.addFinalizer(() => Effect.void),
                ),
            sharding: {
                totalShards: 2,
                identify: { permit: () => Effect.as(IdentifySvc, undefined) },
                sessions: {
                    load: () => Effect.as(LoadSvc, undefined),
                    save: () => Effect.as(SaveSvc, undefined),
                },
            },
        })
    const shardedDefinedBot = defineBot({
        onError: () => Effect.as(OnErrorSvc, undefined),
        sharding: {
            totalShards: 2,
            identify: { permit: () => Effect.as(IdentifySvc, undefined) },
            sessions: {
                load: () => Effect.as(LoadSvc, undefined),
                save: () => Effect.as(SaveSvc, undefined),
            },
        },
    })
    const shardedBotRun = runBot({ token, processSignals: false, ...shardedDefinedBot })
    // @ts-expect-error All four independent services remain required on runBot
    Effect.runPromise(shardedBotRun)
    const shardedTestBot = createTestBot({ token, ...shardedDefinedBot })
    // @ts-expect-error All four independent services remain required on createTestBot
    Effect.runPromise(Effect.scoped(shardedTestBot))
    const shardedChildRun = supervisor.child.run({
        token,
        clientOptions: {
            onError: () => Effect.as(OnErrorSvc, undefined),
            sharding: {
                sessions: {
                    load: () => Effect.as(LoadSvc, undefined),
                    save: () => Effect.as(SaveSvc, undefined),
                },
            },
        },
        configure: () => Effect.as(BotService, undefined),
    })
    // @ts-expect-error Configure, onError, load and save services remain required on supervisor.child.run
    Effect.runPromise(shardedChildRun)

    return {
        layerDirect,
        layerConfigured,
        shardedClient,
        redactedOAuth,
        redactedWebhook,
        redactedWebhookUrl,
        withContextStream,
        providedBot,
        router,
        requiredPerms,
        httpStatus,
        missingStage,
        missingVoice,
        coordinatorServer,
        coordinatedClient,
        imported,
        supervisorProgram,
        childRun,
        shardedLayer,
        shardedConfigLayer,
        shardedTestLayer,
        shardedBotRun,
        shardedTestBot,
        shardedChildRun,
    }
}
