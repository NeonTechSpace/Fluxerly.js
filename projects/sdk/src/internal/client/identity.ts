/**
 * Bot identity state learned from READY and self reads, plus the lifecycle.connected summary record.
 * Invariant: Mention-prefix lookups share a single in-flight users.fetchSelf read with exponential failure backoff
 * until READY supplies the bot ID, and an incomplete READY user never overwrites a previously decoded self user.
 * Implements [SDK contracts: Connection and recovery](/docs/SDK-CONTRACTS.md#connection-and-recovery)
 */
import type * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import type { ClientClosedError } from "#sdk/errors"
import type { ShardReadyEvent } from "#sdk/events"
import type { GatewayReadyInfo } from "#sdk/gateway"
import type { LinkHelpers } from "#sdk/helpers"
import type { DirectMessageChannel, User, UserOperationError } from "#sdk/users"
import type { RtcRegion } from "#sdk/voice"
import { identifier, record } from "../decode/primitives.js"
import { decodeRtcRegions } from "../decode/voice.js"
import type { ClientLogger } from "../logging.js"
import type { LogicalScheduler } from "../logical-scheduler.js"
import type { ShardPlan } from "../sharding.js"
import { decodeDirectMessage, decodeUser } from "../users.js"

/** Tracks the bot account identity, READY community counts and instance installation links for one client */
export class BotIdentity {
    #selfUserId: string | undefined
    /** The bot's own public account from the latest READY that carried a complete one, for users.getSelf */
    #selfUser: User | undefined
    /**
     * The bot account ID from a members.fetchSelf result, which members.getSelf uses before READY supplies it. It is kept
     * apart from the READY ID so mention prefixes and thread intake behave as before
     */
    #selfMemberUserId: string | undefined
    /** The one users.fetchSelf read in flight, which concurrent mentions share */
    #selfUserRead: Deferred.Deferred<string | undefined> | undefined
    /** Consecutive failed reads, and the logical time before which no new read starts */
    #selfUserFailures = 0
    #selfUserRetryAtMs = 0
    static readonly #selfUserBackoffMs = 5_000
    static readonly #selfUserMaxBackoffMs = 300_000

    /** The bot's username from the latest READY, for the connected record */
    #readyName: string | undefined
    /** Each shard's community count from its latest READY, for the connected record */
    readonly #readyCommunities = new Map<number, number>()
    /** Per-shard READY metadata snapshots, excluding session credentials and private channel lists */
    readonly #readyInfo = new Map<number, GatewayReadyInfo>()
    /** Voice regions advertised by the latest READY that carried a valid rtc_regions list */
    #rtcRegions: readonly RtcRegion[] = Object.freeze([])
    /** Links for the discovered instance, so the connected record can offer an installation link */
    #instanceLinks: LinkHelpers | undefined

    /** The bot account ID once READY or a self read supplied it, without starting a read, for gateway cache intake */
    get botUserId(): string | undefined {
        return this.#selfUserId
    }

    /** The bot's own account for gateway cache intake, which completes its startup community memberships */
    get botUser(): User | undefined {
        return this.#selfUser
    }

    /** The bot account ID from READY or members.fetchSelf, for members.getSelf */
    get selfMemberUserId(): string | undefined {
        return this.#selfUserId ?? this.#selfMemberUserId
    }

    /** Keep the bot account ID learned from members.fetchSelf */
    recordSelfMemberUserId(userId: string): void {
        this.#selfMemberUserId = userId
    }

    /** Store discovered instance links for the zero-community installation hint */
    setInstanceLinks(links: LinkHelpers): void {
        this.#instanceLinks = links
    }

    /**
     * Keep the bot account ID from a READY body's user, so mention prefixes need no REST read, its public account for
     * users.getSelf when the user is complete, so an incomplete one keeps the previous account, the bot's username and
     * the shard's community count for the connected record, and the per-shard GatewayReadyInfo snapshot. Returns the
     * frozen ShardReadyEvent including any decoded privateChannels so the caller can seed cache.directMessages and
     * emit shardReady
     */
    observeReady(body: unknown, shardId: number, sessionEpoch = 0): ShardReadyEvent {
        const payload = record(body) ? body : undefined
        const user = payload && record(payload.user) ? payload.user : undefined
        if (identifier(user?.id) && user.id !== "0") this.#selfUserId = user.id
        const self = decodeUser(user)
        const eventUser = self !== undefined && self.id !== "0" ? self : undefined
        if (eventUser !== undefined) this.#selfUser = eventUser
        if (typeof user?.username === "string" && user.username.length > 0) this.#readyName = user.username
        const guildCount = payload && Array.isArray(payload.guilds) ? payload.guilds.length : undefined
        if (guildCount !== undefined) this.#readyCommunities.set(shardId, guildCount)
        else this.#readyCommunities.delete(shardId)
        const regions = payload && payload.rtc_regions !== undefined ? decodeRtcRegions(payload.rtc_regions) : undefined
        if (regions !== undefined) this.#rtcRegions = regions
        const wireVersion = payload?.version ?? payload?.v
        const version =
            typeof wireVersion === "number" && Number.isSafeInteger(wireVersion) && wireVersion >= 0
                ? wireVersion
                : undefined
        const countryCode =
            payload && typeof payload.country_code === "string" && payload.country_code.length > 0
                ? payload.country_code
                : undefined
        const geoipCountryCode =
            payload && (payload.geoip_country_code === null || typeof payload.geoip_country_code === "string")
                ? payload.geoip_country_code
                : undefined
        const latitude =
            payload && typeof payload.latitude === "string" && payload.latitude.length > 0
                ? payload.latitude
                : payload && typeof payload.latitude === "number" && Number.isFinite(payload.latitude)
                  ? String(payload.latitude)
                  : undefined
        const longitude =
            payload && typeof payload.longitude === "string" && payload.longitude.length > 0
                ? payload.longitude
                : payload && typeof payload.longitude === "number" && Number.isFinite(payload.longitude)
                  ? String(payload.longitude)
                  : undefined
        const stageChannels = payload?.stage_channels === true
        const stageChannelsEveryone = stageChannels && payload?.stage_channels_everyone === true
        const shardTuple =
            payload &&
            Array.isArray(payload.shard) &&
            payload.shard.length === 2 &&
            typeof payload.shard[0] === "number" &&
            Number.isSafeInteger(payload.shard[0]) &&
            payload.shard[0] >= 0 &&
            typeof payload.shard[1] === "number" &&
            Number.isSafeInteger(payload.shard[1]) &&
            payload.shard[1] >= 1
                ? (Object.freeze([payload.shard[0], payload.shard[1]]) as readonly [number, number])
                : undefined
        const info: GatewayReadyInfo = Object.freeze({
            shardId,
            sessionEpoch,
            ...(version === undefined ? {} : { version }),
            ...(eventUser === undefined ? {} : { user: eventUser }),
            ...(guildCount === undefined ? {} : { guildCount }),
            rtcRegions: regions ?? Object.freeze([]),
            ...(countryCode === undefined ? {} : { countryCode }),
            ...(geoipCountryCode === undefined ? {} : { geoipCountryCode }),
            ...(latitude === undefined ? {} : { latitude }),
            ...(longitude === undefined ? {} : { longitude }),
            stageChannels,
            stageChannelsEveryone,
            stageVoiceStates: payload?.stage_voice_states === true,
            ...(shardTuple === undefined ? {} : { shard: shardTuple }),
        })
        this.#readyInfo.set(shardId, info)
        const privateChannels: DirectMessageChannel[] = []
        if (payload && Array.isArray(payload.private_channels)) {
            for (const entry of payload.private_channels as readonly unknown[]) {
                const decoded = decodeDirectMessage(entry)
                if (decoded !== undefined) privateChannels.push(decoded)
            }
        }
        return Object.freeze({
            ...info,
            privateChannels: Object.freeze(privateChannels),
        })
    }

    /** Per-shard READY metadata snapshot from the latest READY, or undefined when not yet ready */
    getReadyInfo(shardId: number): GatewayReadyInfo | undefined {
        return this.#readyInfo.get(shardId)
    }

    /** Clear one shard's READY metadata when it drops its session for a fresh Identify */
    clearShardReadyInfo(shardId: number): void {
        this.#readyInfo.delete(shardId)
    }

    /** Clear all per-shard READY metadata on shutdown or resharding */
    clearReadyInfo(): void {
        this.#readyInfo.clear()
        this.#readyCommunities.clear()
    }

    /**
     * Log once per start that every local shard is connected, naming the bot and its community count when READY
     * supplied them. A bot that owns every shard and is in no community gets a Warn with an installation link instead
     */
    logConnected(options: {
        readonly plan: ShardPlan | undefined
        readonly logging: ClientLogger
        readonly context: Context.Context<never>
    }): void {
        const { plan, logging, context } = options
        if (plan === undefined) return
        const counts = plan.shardIds.map((shardId) => this.#readyCommunities.get(shardId))
        const communities = counts.every((count) => count !== undefined)
            ? counts.reduce<number>((total, count) => total + count!, 0)
            : undefined
        const everyShard = plan.shardIds.length === plan.totalShards
        const subject = `Connected to Fluxer${this.#readyName === undefined ? "" : ` as ${this.#readyName}`}`
        const empty = communities === 0 && everyShard
        const message = empty
            ? `${subject}, but the bot is not in any community yet. ${this.#inviteText()}`
            : communities === undefined
              ? subject
              : `${subject} in ${communities} ${communities === 1 ? "community" : "communities"}${everyShard ? "" : " on this client's shards"}`
        logging.log(
            {
                level: empty ? "warn" : "info",
                category: "lifecycle",
                code: "lifecycle.connected",
                message,
                fields: { communities: communities ?? null, shards: plan.shardIds.length },
            },
            context,
        )
    }

    /** Where to invite the bot: Its installation link when the bot account ID and instance are known */
    #inviteText(): string {
        const id = this.#selfUserId
        if (id === undefined || this.#instanceLinks === undefined)
            return "Invite it with an installation link that uses the application ID"
        try {
            return `Invite it by opening ${this.#instanceLinks.installation(id)}`
        } catch {
            // allow-silent: An ID the link helper rejects still gets the general instruction
            return "Invite it with an installation link that uses the application ID"
        }
    }

    /** The bot's own public account from the latest READY, kept for the client lifetime. It never fails */
    getSelf(): Effect.Effect<User | undefined> {
        return Effect.sync(() => this.#selfUser)
    }

    /** Voice regions advertised by the latest READY that supplied a valid list, kept for the client lifetime */
    getRtcRegions(): Effect.Effect<readonly RtcRegion[]> {
        return Effect.sync(() => this.#rtcRegions)
    }

    /**
     * The bot account ID for command mention prefixes, kept for the client lifetime.
     * READY normally supplies it. Until then it is read through users.fetchSelf, and concurrent callers share one read.
     * A failed read is logged at Warn and produces undefined, and callers get undefined without a new read for a backoff
     * that starts at 5 seconds and doubles per consecutive failure up to 5 minutes, unless READY supplies the ID first
     */
    resolveSelfUserId(options: {
        readonly logical: LogicalScheduler
        readonly logging: ClientLogger
        readonly fetchSelf: () => Effect.Effect<User, UserOperationError | ClientClosedError>
    }): Effect.Effect<string | undefined> {
        const { logical, logging, fetchSelf } = options
        return Effect.suspend(() => {
            if (this.#selfUserId !== undefined) return Effect.succeed(this.#selfUserId)
            if (this.#selfUserRead !== undefined) return Deferred.await(this.#selfUserRead)
            if (logical.now() < this.#selfUserRetryAtMs) return Effect.succeed(undefined)
            const read = Deferred.makeUnsafe<string | undefined>()
            this.#selfUserRead = read
            return fetchSelf().pipe(
                Effect.map((user) => {
                    this.#selfUserFailures = 0
                    return (this.#selfUserId = user.id)
                }),
                Effect.catch((error) =>
                    Effect.sync(() => {
                        this.#selfUserFailures += 1
                        const retryInMs = Math.min(
                            BotIdentity.#selfUserMaxBackoffMs,
                            BotIdentity.#selfUserBackoffMs * 2 ** (this.#selfUserFailures - 1),
                        )
                        this.#selfUserRetryAtMs = logical.now() + retryInMs
                        logging.log({
                            level: "warn",
                            category: "commands",
                            code: "commands.mentionPrefixUnavailable",
                            message: `The bot's user ID could not be read, so commands that start with a mention of the bot are ignored for ${retryInMs / 1_000} s. The next such command after that reads the ID again`,
                            error,
                            fields: { retryInMs, failures: this.#selfUserFailures },
                        })
                        return undefined
                    }),
                ),
                // Waiters get the reader's result. An interrupted or defective read releases them with undefined and
                // lets the next mention read again
                Effect.onExit((exit) =>
                    Effect.sync(() => {
                        this.#selfUserRead = undefined
                        Deferred.doneUnsafe(read, Effect.succeed(Exit.isSuccess(exit) ? exit.value : undefined))
                    }),
                ),
            )
        })
    }
}
