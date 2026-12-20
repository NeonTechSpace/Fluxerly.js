/**
 * Conflict-fenced client cache snapshot export, validation, hydration and sync-option validation.
 * Invariant: Snapshot imports reject incompatible envelope versions, shard counts or message field selections before
 * modifying any store, skip expired or live-touched entries when overwriteExisting is false, deep-freeze hydrated
 * values to preserve the SDK snapshot immutability contract, and act as a rejected no-op on closing or closed clients.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import { createHash } from "node:crypto"
import * as Effect from "effect/Effect"
import type {
    CacheSnapshot,
    CacheSnapshotEntries,
    CacheSnapshotEntry,
    CacheSnapshotExportOptions,
    CacheSnapshotImportOptions,
    CacheSnapshotImportReport,
    CacheSnapshotShardSession,
    CacheSnapshotStore,
    CacheSnapshotSyncOptions,
} from "#sdk/cache-snapshot"
import type { CacheKind } from "#sdk/client"
import { ConfigurationError } from "#sdk/errors"
import type { VoiceState } from "#sdk/events"
import { ChannelType, type GuildChannel } from "#sdk/channels"
import type { GuildEmoji, GuildSticker } from "#sdk/expressions"
import type { Guild, GuildMember, GuildRole } from "#sdk/guilds"
import type { Message, MessageCore, MessageField } from "#sdk/messages"
import type { DirectMessageChannel, User } from "#sdk/users"
import { maximumTimerMs } from "./clock.js"
import { count as nonNegativeInt32, identifier, int32, record } from "./decode/primitives.js"
import { timestamp } from "./decode/timestamp.js"
import type { ClientCacheStores } from "./client/caches.js"
import type { ResourceKind, Resources } from "./guild-cache.js"
import { guildShardId, maximumShardCount } from "./sharding.js"
import { unsupportedKeyHint } from "./suggest.js"

const importOptionKeys = ["overwriteExisting", "maxAgeMs"] as const
const exportOptionKeys = ["kinds"] as const
const syncOptionKeys = [
    "store",
    "hydrateOnConnect",
    "persistOnShutdown",
    "intervalMs",
    "maxSnapshotAgeMs",
    "kinds",
] as const
const allCacheKinds: readonly CacheKind[] = [
    "messages",
    "guilds",
    "members",
    "roles",
    "channels",
    "users",
    "directMessages",
    "emojis",
    "stickers",
    "voiceStates",
]
const allCacheKindSet: ReadonlySet<string> = new Set(allCacheKinds)
const guildKinds: readonly ResourceKind[] = ["guilds", "members", "roles", "emojis", "stickers"]

/** Derive a canonical instance key from a configured instance bootstrap URL */
export function canonicalSnapshotInstanceKey(bootstrap: string): string {
    try {
        return new URL(bootstrap).origin
    } catch {
        // allow-silent: Fall back to the raw string if a synthetic test bootstrap is not a full URL
        return bootstrap
    }
}

/**
 * Derive a deterministic SHA-256 hex fingerprint binding cache snapshots to one bot token and Fluxer instance
 * without storing or exposing the raw token
 */
export function computeClientSnapshotFingerprint(instanceKey: string, token: string): string {
    return createHash("sha256")
        .update("fluxerly-cache-snapshot-v1\0")
        .update(instanceKey)
        .update("\0")
        .update(token)
        .digest("hex")
}

/** Client metadata required to tag exported snapshots and conflict-fence imported snapshots */
export interface ClientSnapshotMetadata {
    readonly totalShards: number | null
    readonly shardIds: readonly number[]
    readonly messageFields: readonly MessageField[] | null
    readonly clientFingerprint?: string
    readonly shardSessions?: Readonly<Record<string, CacheSnapshotShardSession>>
    readonly kinds?: readonly CacheKind[]
    readonly closingOrClosed: () => boolean
    readonly wallNow?: () => number
}

/** Internal import result carrying hydrated guild sets for resume cache-refill coordination */
export interface DetailedSnapshotImportResult {
    readonly report: CacheSnapshotImportReport
    readonly hydratedGuildIds: ReadonlySet<string>
    readonly hydratedChannelGuildIds: ReadonlySet<string>
    readonly exportedAt: number | undefined
    readonly shardSessions?: Readonly<Record<string, CacheSnapshotShardSession>>
}

const shardSessionKeyPattern = /^\d+$/

function freezeShardSessions(
    sessions: Readonly<Record<string, CacheSnapshotShardSession>> | undefined,
): Readonly<Record<string, CacheSnapshotShardSession>> | undefined {
    if (sessions === undefined) return undefined
    const entries = Object.entries(sessions)
    if (entries.length === 0) return undefined
    const frozen: Record<string, CacheSnapshotShardSession> = {}
    for (const [shardKey, cursor] of entries) {
        frozen[shardKey] = Object.freeze({ id: cursor.id, sequence: cursor.sequence })
    }
    return Object.freeze(frozen)
}

function parseShardSessions(
    raw: unknown,
): { readonly value: Readonly<Record<string, CacheSnapshotShardSession>> | undefined } | { readonly invalid: true } {
    if (raw === undefined) return { value: undefined }
    if (!record(raw)) return { invalid: true }
    const entries = Object.entries(raw)
    if (entries.length === 0) return { value: undefined }
    const parsed: Record<string, CacheSnapshotShardSession> = {}
    for (const [shardKey, cursor] of entries) {
        if (!shardSessionKeyPattern.test(shardKey) || !record(cursor)) return { invalid: true }
        const { id, sequence } = cursor
        if (
            typeof id !== "string" ||
            id.length === 0 ||
            typeof sequence !== "number" ||
            !Number.isSafeInteger(sequence) ||
            sequence < 0
        )
            return { invalid: true }
        parsed[shardKey] = Object.freeze({ id, sequence })
    }
    return { value: Object.freeze(parsed) }
}

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
    if (typeof value !== "object" || value === null || seen.has(value)) return value
    seen.add(value)
    if (Array.isArray(value)) {
        for (const item of value) deepFreeze(item, seen)
    } else {
        for (const item of Object.values(value as Record<string, unknown>)) deepFreeze(item, seen)
    }
    return Object.freeze(value)
}

function sameMessageFields(left: readonly string[] | null, right: readonly string[] | null): boolean {
    if (left === null || right === null) return left === right
    const leftSet = new Set(left)
    const rightSet = new Set(right)
    if (leftSet.size !== rightSet.size) return false
    for (const field of leftSet) if (!rightSet.has(field)) return false
    return true
}

function reject(reason: string): DetailedSnapshotImportResult {
    return {
        report: Object.freeze({ imported: 0, skipped: 0, rejected: true, reason }),
        hydratedGuildIds: new Set(),
        hydratedChannelGuildIds: new Set(),
        exportedAt: undefined,
    }
}

/** Validate caller options for cache.importSnapshot, throwing ConfigurationError on misuse */
function validateImportOptions(options: unknown): CacheSnapshotImportOptions {
    if (options === undefined) return {}
    if (!record(options))
        throw new ConfigurationError("configuration", "Cache snapshot import options must be an object")
    const unsupported = Object.keys(options).find((key) => !(importOptionKeys as readonly string[]).includes(key))
    if (unsupported !== undefined)
        throw new ConfigurationError(
            "configuration",
            `Unsupported cache snapshot import option ${JSON.stringify(unsupported)}`,
            { hint: unsupportedKeyHint(unsupported, importOptionKeys) },
        )
    const { overwriteExisting, maxAgeMs } = options
    if (overwriteExisting !== undefined && typeof overwriteExisting !== "boolean")
        throw new ConfigurationError("configuration", 'The option "overwriteExisting" must be a boolean')
    if (maxAgeMs !== undefined && (typeof maxAgeMs !== "number" || !Number.isSafeInteger(maxAgeMs) || maxAgeMs < 0))
        throw new ConfigurationError(
            "maxAgeMs",
            'The option "maxAgeMs" must be a non-negative safe integer of milliseconds',
        )
    return {
        ...(overwriteExisting === undefined ? {} : { overwriteExisting }),
        ...(maxAgeMs === undefined ? {} : { maxAgeMs }),
    }
}

function parseSnapshotKinds(
    raw: unknown,
    field: "snapshotStore" | "kind",
    optionName: string,
): readonly CacheKind[] | ConfigurationError | undefined {
    if (raw === undefined) return undefined
    if (!Array.isArray(raw))
        return new ConfigurationError(field, `The option ${JSON.stringify(optionName)} must be an array of cache kinds`)
    const deduped: CacheKind[] = []
    const seen = new Set<CacheKind>()
    for (let index = 0; index < raw.length; index += 1) {
        if (!Object.hasOwn(raw, index))
            return new ConfigurationError(field, `The option ${JSON.stringify(optionName)} must not be sparse`)
        const item: unknown = raw[index]
        if (typeof item !== "string" || !allCacheKindSet.has(item))
            return new ConfigurationError(
                field,
                typeof item === "string" && item.length <= 64
                    ? `Unknown cache kind ${JSON.stringify(item)} in ${optionName}`
                    : `The option ${JSON.stringify(optionName)} must contain only supported cache kinds`,
                {
                    hint:
                        typeof item === "string"
                            ? unsupportedKeyHint(item, allCacheKinds, "cache kinds")
                            : `Supported cache kinds are ${allCacheKinds.join(", ")}`,
                },
            )
        const kind = item as CacheKind
        if (!seen.has(kind)) {
            seen.add(kind)
            deduped.push(kind)
        }
    }
    return Object.freeze(deduped)
}

/** Validate caller options for cache.exportSnapshot, throwing ConfigurationError on misuse */
function validateExportOptions(options: unknown): ReadonlySet<CacheKind> | undefined {
    if (options === undefined) return undefined
    if (!record(options))
        throw new ConfigurationError("configuration", "Cache snapshot export options must be an object")
    const unsupported = Object.keys(options).find((key) => !(exportOptionKeys as readonly string[]).includes(key))
    if (unsupported !== undefined)
        throw new ConfigurationError(
            "configuration",
            `Unsupported cache snapshot export option ${JSON.stringify(unsupported)}`,
            { hint: unsupportedKeyHint(unsupported, exportOptionKeys) },
        )
    const parsed = parseSnapshotKinds(options.kinds, "kind", "kinds")
    if (parsed instanceof ConfigurationError) throw parsed
    return parsed === undefined ? undefined : new Set(parsed)
}

function validSnapshotEnvelope(snapshot: unknown): snapshot is CacheSnapshot<MessageCore> {
    if (!record(snapshot)) return false
    if (snapshot.version !== 1) return false
    if (
        typeof snapshot.exportedAt !== "number" ||
        !Number.isSafeInteger(snapshot.exportedAt) ||
        snapshot.exportedAt < 0
    )
        return false
    const totalShards = snapshot.totalShards
    if (
        totalShards !== null &&
        (typeof totalShards !== "number" ||
            !Number.isSafeInteger(totalShards) ||
            totalShards < 1 ||
            totalShards > maximumShardCount)
    )
        return false
    if (
        !Array.isArray(snapshot.shardIds) ||
        !snapshot.shardIds.every((id) => typeof id === "number" && Number.isSafeInteger(id) && id >= 0)
    )
        return false
    const messageFields = snapshot.messageFields
    if (
        messageFields !== null &&
        (!Array.isArray(messageFields) || !messageFields.every((field) => typeof field === "string"))
    )
        return false
    const clientFingerprint = snapshot.clientFingerprint
    if (clientFingerprint !== undefined && (typeof clientFingerprint !== "string" || clientFingerprint.length === 0))
        return false
    if ("invalid" in parseShardSessions(snapshot.shardSessions)) return false
    if (
        !Array.isArray(snapshot.completeRoleGuildIds) ||
        !snapshot.completeRoleGuildIds.every((guildId) => typeof guildId === "string")
    )
        return false
    const rawCompleteChannelGuildIds = snapshot.completeChannelGuildIds
    if (
        rawCompleteChannelGuildIds !== undefined &&
        (!Array.isArray(rawCompleteChannelGuildIds) ||
            !rawCompleteChannelGuildIds.every((guildId) => typeof guildId === "string"))
    )
        return false
    return record(snapshot.entries)
}

/** Filter a CacheSnapshot to retain only entries whose categories are in allowed, preserving invalid envelopes for import rejection */
function filterSnapshotByKinds<M extends MessageCore = Message>(
    snapshot: CacheSnapshot<M>,
    allowed: ReadonlySet<CacheKind>,
): CacheSnapshot<M> {
    if (!validSnapshotEnvelope(snapshot)) return snapshot
    const sourceEntries = snapshot.entries as Record<string, unknown>
    const filteredEntries: Record<string, unknown> = {}
    for (const kind of allCacheKinds) {
        if (allowed.has(kind) && Object.hasOwn(sourceEntries, kind) && sourceEntries[kind] !== undefined)
            filteredEntries[kind] = sourceEntries[kind]
    }
    return Object.freeze({
        ...snapshot,
        completeRoleGuildIds: allowed.has("roles") ? snapshot.completeRoleGuildIds : Object.freeze([]),
        ...(snapshot.completeChannelGuildIds === undefined
            ? {}
            : {
                  completeChannelGuildIds: allowed.has("channels")
                      ? snapshot.completeChannelGuildIds
                      : Object.freeze([]),
              }),
        entries: Object.freeze(filteredEntries) as CacheSnapshotEntries<M>,
    })
}

/** Validate a CacheSnapshotSyncOptions configuration object */
export function cacheSnapshotSyncConfiguration(
    value: unknown,
): CacheSnapshotSyncOptions | ConfigurationError | undefined {
    if (value === undefined) return undefined
    if (!record(value))
        return new ConfigurationError("snapshotStore", 'The option "cache.snapshotStore" must be an object', {
            hint: "Pass { store, hydrateOnConnect, persistOnShutdown, intervalMs, maxSnapshotAgeMs, kinds }",
        })
    const unsupported = Object.keys(value).find((key) => !(syncOptionKeys as readonly string[]).includes(key))
    if (unsupported !== undefined)
        return new ConfigurationError(
            "snapshotStore",
            `Unsupported cache.snapshotStore setting ${JSON.stringify(unsupported)}`,
            { hint: unsupportedKeyHint(unsupported, syncOptionKeys, "settings") },
        )
    const rawStore = value.store
    if (!record(rawStore) || typeof rawStore.load !== "function" || typeof rawStore.save !== "function")
        return new ConfigurationError(
            "snapshotStore",
            'The option "cache.snapshotStore.store" must be an object with load and save functions',
            { hint: "Pass createFileCacheSnapshotStore(directory) or a custom CacheSnapshotStore" },
        )
    const hydrateOnConnect = value.hydrateOnConnect ?? true
    if (typeof hydrateOnConnect !== "boolean")
        return new ConfigurationError(
            "snapshotStore",
            'The option "cache.snapshotStore.hydrateOnConnect" must be a boolean',
        )
    const persistOnShutdown = value.persistOnShutdown ?? true
    if (typeof persistOnShutdown !== "boolean")
        return new ConfigurationError(
            "snapshotStore",
            'The option "cache.snapshotStore.persistOnShutdown" must be a boolean',
        )
    const intervalMs = value.intervalMs
    if (
        intervalMs !== undefined &&
        (typeof intervalMs !== "number" ||
            !Number.isSafeInteger(intervalMs) ||
            intervalMs < 1 ||
            intervalMs > maximumTimerMs)
    )
        return new ConfigurationError(
            "intervalMs",
            'The option "cache.snapshotStore.intervalMs" must be an integer from 1 through 2,147,483,647 milliseconds',
        )
    const maxSnapshotAgeMs = value.maxSnapshotAgeMs
    if (
        maxSnapshotAgeMs !== undefined &&
        (typeof maxSnapshotAgeMs !== "number" || !Number.isSafeInteger(maxSnapshotAgeMs) || maxSnapshotAgeMs < 0)
    )
        return new ConfigurationError(
            "maxAgeMs",
            'The option "cache.snapshotStore.maxSnapshotAgeMs" must be a non-negative safe integer of milliseconds',
        )
    const kinds = parseSnapshotKinds(value.kinds, "snapshotStore", "cache.snapshotStore.kinds")
    if (kinds instanceof ConfigurationError) return kinds
    const allowedKinds = kinds === undefined ? undefined : new Set<CacheKind>(kinds)
    const rawLoad = (rawStore.load as CacheSnapshotStore["load"]).bind(rawStore)
    const rawSave = (rawStore.save as CacheSnapshotStore["save"]).bind(rawStore)
    const store: CacheSnapshotStore = Object.freeze({
        load:
            allowedKinds === undefined
                ? rawLoad
                : (scope) => {
                      const result: unknown = rawLoad(scope)
                      if (Effect.isEffect(result)) {
                          return (result as Effect.Effect<CacheSnapshot<MessageCore> | undefined, unknown, never>).pipe(
                              Effect.map((loaded) =>
                                  loaded === undefined ? undefined : filterSnapshotByKinds(loaded, allowedKinds),
                              ),
                          ) as unknown as Promise<CacheSnapshot<MessageCore> | undefined>
                      }
                      return Promise.resolve(
                          result as
                              | CacheSnapshot<MessageCore>
                              | undefined
                              | PromiseLike<CacheSnapshot<MessageCore> | undefined>,
                      ).then((loaded) =>
                          loaded === undefined ? undefined : filterSnapshotByKinds(loaded, allowedKinds),
                      )
                  },
        save:
            allowedKinds === undefined
                ? rawSave
                : (scope, snapshot) => rawSave(scope, filterSnapshotByKinds(snapshot, allowedKinds)),
    })
    return Object.freeze({
        store,
        hydrateOnConnect,
        persistOnShutdown,
        ...(intervalMs === undefined ? {} : { intervalMs }),
        ...(maxSnapshotAgeMs === undefined ? {} : { maxSnapshotAgeMs }),
        ...(kinds === undefined ? {} : { kinds }),
    })
}

/** Export a frozen point-in-time snapshot of every enabled client cache, or only the categories selected in options.kinds */
export function exportClientSnapshot<M extends MessageCore = Message>(
    caches: ClientCacheStores<M>,
    meta: ClientSnapshotMetadata,
    options?: CacheSnapshotExportOptions,
): CacheSnapshot<M> {
    let allowed = validateExportOptions(options)
    if (allowed === undefined && meta.kinds !== undefined) {
        const parsed = parseSnapshotKinds(meta.kinds, "kind", "kinds")
        if (parsed instanceof ConfigurationError) throw parsed
        if (parsed !== undefined) allowed = new Set(parsed)
    }
    const include = (kind: CacheKind): boolean => allowed === undefined || allowed.has(kind)
    const exportedAt = Math.floor(meta.wallNow?.() ?? Date.now())
    const shardIds = Object.freeze([...meta.shardIds])
    const messageFields = meta.messageFields === null ? null : Object.freeze([...meta.messageFields])
    if (meta.closingOrClosed()) {
        return Object.freeze({
            version: 1,
            exportedAt,
            totalShards: meta.totalShards,
            shardIds,
            messageFields,
            ...(meta.clientFingerprint === undefined ? {} : { clientFingerprint: meta.clientFingerprint }),
            completeRoleGuildIds: Object.freeze([]),
            completeChannelGuildIds: Object.freeze([]),
            entries: Object.freeze({}),
        })
    }
    const includeAnyGuild = guildKinds.some(include)
    const guildData = includeAnyGuild ? caches.resources?.exportEntries(exportedAt, allowed) : undefined
    const usersConfigured = include("users") && caches.userCache.diagnostics("users").configured
    const dmsConfigured = include("directMessages") && caches.userCache.diagnostics("directMessages").configured
    const includeChannels = include("channels")
    const exportedChannels = includeChannels ? caches.channelCache?.exportEntries(exportedAt) : undefined
    const completeChannelGuildIds =
        includeChannels && caches.channelCache ? caches.channelCache.completeGuildIds() : Object.freeze([])
    const entries: CacheSnapshotEntries<M> = Object.freeze({
        ...(include("messages") && caches.cache !== undefined
            ? { messages: caches.cache.exportEntries(exportedAt) }
            : {}),
        ...(include("guilds") && guildData?.entries.guilds !== undefined ? { guilds: guildData.entries.guilds } : {}),
        ...(include("members") && guildData?.entries.members !== undefined
            ? { members: guildData.entries.members }
            : {}),
        ...(include("roles") && guildData?.entries.roles !== undefined ? { roles: guildData.entries.roles } : {}),
        ...(exportedChannels === undefined ? {} : { channels: exportedChannels }),
        ...(usersConfigured ? { users: caches.userCache.exportEntries("users", exportedAt) } : {}),
        ...(dmsConfigured ? { directMessages: caches.userCache.exportEntries("directMessages", exportedAt) } : {}),
        ...(include("emojis") && guildData?.entries.emojis !== undefined ? { emojis: guildData.entries.emojis } : {}),
        ...(include("stickers") && guildData?.entries.stickers !== undefined
            ? { stickers: guildData.entries.stickers }
            : {}),
        ...(include("voiceStates") && caches.voiceStates !== undefined
            ? { voiceStates: caches.voiceStates.exportEntries(exportedAt) }
            : {}),
    })
    const shardSessions = freezeShardSessions(meta.shardSessions)
    return Object.freeze({
        version: 1,
        exportedAt,
        totalShards: meta.totalShards,
        shardIds,
        messageFields,
        ...(meta.clientFingerprint === undefined ? {} : { clientFingerprint: meta.clientFingerprint }),
        ...(shardSessions === undefined ? {} : { shardSessions }),
        completeRoleGuildIds:
            include("roles") && guildData !== undefined ? guildData.completeRoleGuildIds : Object.freeze([]),
        completeChannelGuildIds,
        entries,
    })
}

function parseEntryList<T>(
    raw: unknown,
    validValue: (value: unknown) => value is T,
    ownedGuild?: (value: T, key: string) => boolean,
    onMalformed?: (item: unknown) => void,
):
    | { readonly entries: readonly CacheSnapshotEntry<T>[]; readonly skipped: number; readonly malformedList?: true }
    | undefined {
    if (raw === undefined) return undefined
    if (!Array.isArray(raw)) return { entries: [], skipped: 1, malformedList: true }
    const entries: CacheSnapshotEntry<T>[] = []
    let skipped = 0
    for (const item of raw) {
        if (
            !record(item) ||
            typeof item.key !== "string" ||
            item.key.length === 0 ||
            !(item.expiresAt === null || (typeof item.expiresAt === "number" && Number.isFinite(item.expiresAt))) ||
            !validValue(item.value)
        ) {
            onMalformed?.(item)
            skipped++
            continue
        }
        if (ownedGuild !== undefined && !ownedGuild(item.value, item.key)) {
            skipped++
            continue
        }
        entries.push(Object.freeze({ key: item.key, value: deepFreeze(item.value), expiresAt: item.expiresAt }))
    }
    return { entries, skipped }
}

const nonEmptyString = (value: unknown): value is string => typeof value === "string" && value.length > 0

const maxUint64 = (1n << 64n) - 1n

const isUint64BigInt = (value: unknown): value is bigint =>
    typeof value === "bigint" && value >= 0n && value <= maxUint64

const knownChannelTypes: ReadonlySet<unknown> = new Set(
    Object.values(ChannelType).filter((value) => value !== ChannelType.DM && value !== ChannelType.GroupDM),
)

const isThreadChannelType = (type: unknown): boolean =>
    type === ChannelType.AnnouncementThread || type === ChannelType.PublicThread || type === ChannelType.PrivateThread

const isMessageValue = <M extends MessageCore>(value: unknown): value is M =>
    record(value) &&
    nonEmptyString(value.id) &&
    nonEmptyString(value.channelId) &&
    (value.guildId === undefined || nonEmptyString(value.guildId)) &&
    record(value.author) &&
    nonEmptyString(value.author.id)

const isGuildValue = (value: unknown): value is Guild => record(value) && nonEmptyString(value.id)

const isMemberValue = (value: unknown): value is GuildMember =>
    record(value) &&
    nonEmptyString(value.guildId) &&
    nonEmptyString(value.userId) &&
    Array.isArray(value.roleIds) &&
    value.roleIds.every(nonEmptyString)

const isGuildResourceValue = <T extends { readonly guildId: string; readonly id: string }>(
    value: unknown,
): value is T => record(value) && nonEmptyString(value.guildId) && nonEmptyString(value.id)

const isOptionalNullableString = (value: unknown): boolean =>
    value === undefined || value === null || typeof value === "string"

const isOptionalNullableFiniteNumber = (value: unknown): boolean =>
    value === undefined || value === null || (typeof value === "number" && Number.isFinite(value))

const isPermissionOverwrite = (value: unknown): boolean =>
    record(value) &&
    nonEmptyString(value.id) &&
    (value.type === "role" || value.type === "member") &&
    isUint64BigInt(value.allow) &&
    isUint64BigInt(value.deny)

const isForumTag = (value: unknown): boolean =>
    record(value) &&
    nonEmptyString(value.id) &&
    typeof value.name === "string" &&
    typeof value.moderated === "boolean" &&
    (value.emojiId === null || nonEmptyString(value.emojiId)) &&
    (value.emojiName === null || typeof value.emojiName === "string")

// Version 1 snapshots written before managed roles omitted the flag. Keep the caller's snapshot untouched.
function roleEntries(raw: unknown): unknown {
    if (!Array.isArray(raw)) return raw
    return raw.map((entry: unknown) =>
        record(entry) && record(entry.value) && entry.value.managed === undefined
            ? { ...entry, value: { ...entry.value, managed: false } }
            : entry,
    )
}

const isRoleValue = (value: unknown): value is GuildRole =>
    record(value) &&
    nonEmptyString(value.id) &&
    nonEmptyString(value.guildId) &&
    typeof value.name === "string" &&
    typeof value.color === "number" &&
    Number.isFinite(value.color) &&
    typeof value.position === "number" &&
    Number.isFinite(value.position) &&
    isUint64BigInt(value.permissions) &&
    typeof value.hoist === "boolean" &&
    typeof value.mentionable === "boolean" &&
    typeof value.managed === "boolean" &&
    (value.tags === undefined ||
        (record(value.tags) && (value.tags.botId === undefined || identifier(value.tags.botId)))) &&
    isOptionalNullableFiniteNumber(value.hoistPosition) &&
    isOptionalNullableString(value.icon) &&
    isOptionalNullableString(value.unicodeEmoji)

const isThreadMembership = (value: unknown): boolean => record(value) && timestamp(value.joinedAt) && int32(value.flags)

const isThreadChannelFields = (value: Record<string, unknown>): boolean =>
    nonEmptyString(value.parentId) &&
    nonEmptyString(value.ownerId) &&
    typeof value.name === "string" &&
    typeof value.archived === "boolean" &&
    typeof value.locked === "boolean" &&
    nonNegativeInt32(value.autoArchiveMinutes) &&
    timestamp(value.archiveTimestamp) &&
    timestamp(value.createdAt) &&
    (value.type !== ChannelType.PrivateThread || typeof value.invitable === "boolean") &&
    (value.flags === undefined || int32(value.flags)) &&
    (value.messageCount === undefined || nonNegativeInt32(value.messageCount)) &&
    (value.totalMessageSent === undefined || nonNegativeInt32(value.totalMessageSent)) &&
    (value.memberCount === undefined || nonNegativeInt32(value.memberCount)) &&
    (value.memberIdsPreview === undefined ||
        (Array.isArray(value.memberIdsPreview) && value.memberIdsPreview.every(nonEmptyString))) &&
    (value.rateLimitPerUser === undefined || int32(value.rateLimitPerUser)) &&
    (value.lastMessageId === undefined || value.lastMessageId === null || nonEmptyString(value.lastMessageId)) &&
    (value.lastPinTimestamp === undefined || value.lastPinTimestamp === null || timestamp(value.lastPinTimestamp)) &&
    (value.membership === undefined || isThreadMembership(value.membership))

const isChannelValue = (value: unknown): value is GuildChannel => {
    if (!record(value) || !nonEmptyString(value.id) || !nonEmptyString(value.guildId)) return false
    if (value.name !== undefined && typeof value.name !== "string") return false
    if (value.position !== undefined && (typeof value.position !== "number" || !Number.isFinite(value.position)))
        return false
    if (value.parentId !== undefined && value.parentId !== null && !nonEmptyString(value.parentId)) return false
    if (isThreadChannelType(value.type) && !isThreadChannelFields(value)) return false
    if (value.nsfw !== undefined && typeof value.nsfw !== "boolean") return false
    if (value.nsfwOverride !== undefined && value.nsfwOverride !== null && typeof value.nsfwOverride !== "boolean")
        return false
    if (
        value.permissionOverwrites !== undefined &&
        (!Array.isArray(value.permissionOverwrites) || !value.permissionOverwrites.every(isPermissionOverwrite))
    )
        return false
    if (
        value.appliedTagIds !== undefined &&
        (!Array.isArray(value.appliedTagIds) || !value.appliedTagIds.every(nonEmptyString))
    )
        return false
    if (
        value.availableTags !== undefined &&
        (!Array.isArray(value.availableTags) || !value.availableTags.every(isForumTag))
    )
        return false
    if (knownChannelTypes.has(value.type)) return true
    return (
        value.type === "unknown" &&
        (value.rawType === null || (typeof value.rawType === "number" && Number.isSafeInteger(value.rawType)))
    )
}

const isIdValue = <T extends { readonly id: string }>(value: unknown): value is T =>
    record(value) && nonEmptyString(value.id)

const isVoiceStateValue = (value: unknown): value is VoiceState =>
    record(value) &&
    (value.guildId === null || nonEmptyString(value.guildId)) &&
    nonEmptyString(value.channelId) &&
    nonEmptyString(value.userId) &&
    nonEmptyString(value.connectionId)

function findConflictingChannelIds(
    rawChannels: unknown,
    incompleteChannelGuildIds: Set<string>,
): { readonly conflictingIds: ReadonlySet<string>; readonly hasUnknownGuildConflict: boolean } {
    const conflictingIds = new Set<string>()
    let hasUnknownGuildConflict = false
    if (!Array.isArray(rawChannels)) return { conflictingIds, hasUnknownGuildConflict }
    const summaries = new Map<
        string,
        {
            count: number
            readonly guildIds: Set<string>
            unknownGuild: boolean
            malformed: boolean
            hasThread: boolean
            hasNonThread: boolean
        }
    >()
    const mismatchedIds = new Set<string>()
    const recordId = (
        id: string,
        guildId: string | undefined,
        malformed: boolean,
        isThread: boolean | undefined,
    ): void => {
        let summary = summaries.get(id)
        if (summary === undefined) {
            summary = {
                count: 0,
                guildIds: new Set(),
                unknownGuild: false,
                malformed: false,
                hasThread: false,
                hasNonThread: false,
            }
            summaries.set(id, summary)
        }
        summary.count++
        if (guildId !== undefined) summary.guildIds.add(guildId)
        else summary.unknownGuild = true
        if (malformed) summary.malformed = true
        if (isThread === true) summary.hasThread = true
        else if (isThread === false) summary.hasNonThread = true
    }
    for (const item of rawChannels) {
        const rec = record(item) ? item : undefined
        const val = rec !== undefined && record(rec.value) ? rec.value : undefined
        const keyId = rec !== undefined && nonEmptyString(rec.key) ? rec.key : undefined
        const valueId = val !== undefined && nonEmptyString(val.id) ? val.id : undefined
        const guildId = val !== undefined && nonEmptyString(val.guildId) ? val.guildId : undefined
        const validEnvelope =
            rec !== undefined &&
            keyId !== undefined &&
            (rec.expiresAt === null || (typeof rec.expiresAt === "number" && Number.isFinite(rec.expiresAt)))
        const validChannel = val !== undefined && isChannelValue(val)
        const keyMismatch = keyId !== undefined && valueId !== undefined && keyId !== valueId
        const malformed = !validEnvelope || !validChannel || keyMismatch
        const isThread = validChannel ? isThreadChannelType(val.type) : undefined
        if (keyMismatch) {
            mismatchedIds.add(keyId)
            mismatchedIds.add(valueId)
        }
        if (keyId !== undefined) recordId(keyId, guildId, malformed, isThread)
        if (valueId !== undefined && valueId !== keyId) recordId(valueId, guildId, malformed, isThread)
    }
    for (const [id, summary] of summaries) {
        const hasConflict =
            mismatchedIds.has(id) ||
            (summary.count > 1 &&
                (summary.guildIds.size > 1 ||
                    summary.malformed ||
                    summary.unknownGuild ||
                    (summary.hasThread && summary.hasNonThread)))
        if (!hasConflict) continue
        conflictingIds.add(id)
        for (const guildId of summary.guildIds) incompleteChannelGuildIds.add(guildId)
        if (summary.unknownGuild) hasUnknownGuildConflict = true
    }
    return { conflictingIds, hasUnknownGuildConflict }
}

/**
 * Validate and hydrate a snapshot into a client's enabled caches, returning both the public report and hydrated guild
 * tracking sets for resume cache-refill coordination
 */
export function importClientSnapshotDetailed<M extends MessageCore = Message>(
    caches: ClientCacheStores<M>,
    meta: ClientSnapshotMetadata,
    snapshot: unknown,
    rawOptions?: CacheSnapshotImportOptions,
): DetailedSnapshotImportResult {
    const options = validateImportOptions(rawOptions)
    let allowedKinds: ReadonlySet<CacheKind> | undefined
    if (meta.kinds !== undefined) {
        const parsed = parseSnapshotKinds(meta.kinds, "kind", "kinds")
        if (parsed instanceof ConfigurationError) throw parsed
        if (parsed !== undefined) allowedKinds = new Set(parsed)
    }
    if (meta.closingOrClosed()) return reject("The client is closing or closed")
    if (!record(snapshot)) return reject("The cache snapshot must be an object")
    if (snapshot.version !== 1) return reject("Unsupported cache snapshot version")
    if (
        typeof snapshot.exportedAt !== "number" ||
        !Number.isSafeInteger(snapshot.exportedAt) ||
        snapshot.exportedAt < 0
    )
        return reject("Invalid cache snapshot exportedAt timestamp")
    const wallNow = Math.floor(meta.wallNow?.() ?? Date.now())
    if (options.maxAgeMs !== undefined && wallNow - snapshot.exportedAt > options.maxAgeMs)
        return reject("The cache snapshot is older than maxAgeMs")
    const totalShards = snapshot.totalShards
    if (
        totalShards !== null &&
        (typeof totalShards !== "number" ||
            !Number.isSafeInteger(totalShards) ||
            totalShards < 1 ||
            totalShards > maximumShardCount)
    )
        return reject("Invalid cache snapshot totalShards")
    if (totalShards !== meta.totalShards)
        return reject("The cache snapshot totalShards does not match this client's shard plan")
    if (
        !Array.isArray(snapshot.shardIds) ||
        !snapshot.shardIds.every((id) => typeof id === "number" && Number.isSafeInteger(id) && id >= 0)
    )
        return reject("Invalid cache snapshot shardIds")
    const messageFields = snapshot.messageFields
    if (
        messageFields !== null &&
        (!Array.isArray(messageFields) || !messageFields.every((field) => typeof field === "string"))
    )
        return reject("Invalid cache snapshot messageFields")
    if (!sameMessageFields(messageFields as readonly string[] | null, meta.messageFields))
        return reject("The cache snapshot messageFields do not match this client's messageFields")
    const clientFingerprint = snapshot.clientFingerprint
    if (clientFingerprint !== undefined && (typeof clientFingerprint !== "string" || clientFingerprint.length === 0))
        return reject("Invalid cache snapshot clientFingerprint")
    if (meta.clientFingerprint !== undefined && clientFingerprint !== meta.clientFingerprint)
        return reject("The cache snapshot does not match this client's bot or instance")
    const parsedShardSessions = parseShardSessions(snapshot.shardSessions)
    if ("invalid" in parsedShardSessions) return reject("Invalid cache snapshot shardSessions")
    if (
        !Array.isArray(snapshot.completeRoleGuildIds) ||
        !snapshot.completeRoleGuildIds.every((guildId) => typeof guildId === "string")
    )
        return reject("Invalid cache snapshot completeRoleGuildIds")
    const rawCompleteChannelGuildIds = snapshot.completeChannelGuildIds
    if (
        rawCompleteChannelGuildIds !== undefined &&
        (!Array.isArray(rawCompleteChannelGuildIds) ||
            !rawCompleteChannelGuildIds.every((guildId) => typeof guildId === "string"))
    )
        return reject("Invalid cache snapshot completeChannelGuildIds")
    if (!record(snapshot.entries)) return reject("Invalid cache snapshot entries")

    const validatedSnapshot = snapshot as unknown as CacheSnapshot<M>
    const activeSnapshot =
        allowedKinds === undefined ? validatedSnapshot : filterSnapshotByKinds(validatedSnapshot, allowedKinds)
    const activeEntries = activeSnapshot.entries
    const activeCompleteRoleGuildIds = activeSnapshot.completeRoleGuildIds
    const activeCompleteChannelGuildIds = activeSnapshot.completeChannelGuildIds

    const ownedShards = new Set(meta.shardIds)
    const ownsGuild = (guildId: string): boolean => {
        if (meta.totalShards === null || meta.totalShards <= 1 || ownedShards.size === 0) return true
        if (!/^\d+$/.test(guildId)) return true
        return ownedShards.has(guildShardId(guildId, meta.totalShards))
    }

    const importOptions = {
        overwriteExisting: options.overwriteExisting === true,
        wallNow,
    }
    let imported = 0
    let skipped = 0

    const parsedMessages = parseEntryList<M>(
        activeEntries.messages,
        isMessageValue<M>,
        (message) => message.guildId === undefined || ownsGuild(message.guildId),
    )
    if (parsedMessages !== undefined) {
        skipped += parsedMessages.skipped
        if (caches.cache) {
            const result = caches.cache.importEntries(parsedMessages.entries, importOptions)
            imported += result.imported
            skipped += result.skipped
        } else {
            skipped += parsedMessages.entries.length
        }
    }

    const parsedGuildEntries: Partial<{ [K in ResourceKind]: readonly CacheSnapshotEntry<Resources[K]>[] }> = {}
    const parsedGuilds = parseEntryList<Guild>(activeEntries.guilds, isGuildValue, (guild) => ownsGuild(guild.id))
    if (parsedGuilds !== undefined) {
        skipped += parsedGuilds.skipped
        parsedGuildEntries.guilds = parsedGuilds.entries
    }
    const parsedMembers = parseEntryList<GuildMember>(activeEntries.members, isMemberValue, (member) =>
        ownsGuild(member.guildId),
    )
    if (parsedMembers !== undefined) {
        skipped += parsedMembers.skipped
        parsedGuildEntries.members = parsedMembers.entries
    }
    let rolesAllIncomplete = false
    const incompleteRoleGuildIds = new Set<string>()
    const parsedRoles = parseEntryList<GuildRole>(
        roleEntries(activeEntries.roles),
        isRoleValue,
        (role) => ownsGuild(role.guildId),
        (item) => {
            let attributed = false
            if (record(item)) {
                if (record(item.value) && typeof item.value.guildId === "string" && item.value.guildId.length > 0) {
                    incompleteRoleGuildIds.add(item.value.guildId)
                    attributed = true
                }
                if (typeof item.key === "string") {
                    const separator = item.key.indexOf(":")
                    if (separator > 0) {
                        incompleteRoleGuildIds.add(item.key.slice(0, separator))
                        attributed = true
                    }
                }
            }
            if (!attributed) rolesAllIncomplete = true
        },
    )
    if (parsedRoles !== undefined) {
        skipped += parsedRoles.skipped
        if (parsedRoles.malformedList) rolesAllIncomplete = true
        else parsedGuildEntries.roles = parsedRoles.entries
    }
    const parsedEmojis = parseEntryList<GuildEmoji>(activeEntries.emojis, isGuildResourceValue<GuildEmoji>, (emoji) =>
        ownsGuild(emoji.guildId),
    )
    if (parsedEmojis !== undefined) {
        skipped += parsedEmojis.skipped
        parsedGuildEntries.emojis = parsedEmojis.entries
    }
    const parsedStickers = parseEntryList<GuildSticker>(
        activeEntries.stickers,
        isGuildResourceValue<GuildSticker>,
        (sticker) => ownsGuild(sticker.guildId),
    )
    if (parsedStickers !== undefined) {
        skipped += parsedStickers.skipped
        parsedGuildEntries.stickers = parsedStickers.entries
    }

    let hydratedGuildIds: ReadonlySet<string> = new Set()
    const hasGuildData = guildKinds.some((kind) => parsedGuildEntries[kind] !== undefined)
    if (hasGuildData) {
        if (caches.resources) {
            const completeRoleGuildIds = rolesAllIncomplete
                ? []
                : activeCompleteRoleGuildIds.filter(
                      (guildId) => ownsGuild(guildId) && !incompleteRoleGuildIds.has(guildId),
                  )
            const result = caches.resources.importEntries(
                { entries: parsedGuildEntries, completeRoleGuildIds },
                importOptions,
            )
            imported += result.imported
            skipped += result.skipped
            hydratedGuildIds = result.hydratedGuildIds
        } else {
            for (const kind of guildKinds) skipped += parsedGuildEntries[kind]?.length ?? 0
        }
    }

    let hydratedChannelGuildIds: ReadonlySet<string> = new Set()
    const incompleteChannelGuildIds = new Set<string>()
    const channelConflicts = findConflictingChannelIds(activeEntries.channels, incompleteChannelGuildIds)
    let channelsAllIncomplete = channelConflicts.hasUnknownGuildConflict
    const parsedChannels = parseEntryList<GuildChannel>(
        activeEntries.channels,
        isChannelValue,
        (channel, key) => {
            if (channelConflicts.conflictingIds.has(key) || channelConflicts.conflictingIds.has(channel.id)) {
                incompleteChannelGuildIds.add(channel.guildId)
                return false
            }
            return ownsGuild(channel.guildId)
        },
        (item) => {
            if (
                record(item) &&
                record(item.value) &&
                typeof item.value.guildId === "string" &&
                item.value.guildId.length > 0
            ) {
                incompleteChannelGuildIds.add(item.value.guildId)
            } else {
                channelsAllIncomplete = true
            }
        },
    )
    if (parsedChannels !== undefined) {
        skipped += parsedChannels.skipped
        if (parsedChannels.malformedList) channelsAllIncomplete = true
        if (caches.channelCache) {
            const completeChannelGuildIds = channelsAllIncomplete
                ? []
                : (activeCompleteChannelGuildIds ?? []).filter(
                      (guildId) => ownsGuild(guildId) && !incompleteChannelGuildIds.has(guildId),
                  )
            const result = caches.channelCache.importEntries(
                parsedChannels.entries,
                completeChannelGuildIds,
                importOptions,
            )
            imported += result.imported
            skipped += result.skipped
            hydratedChannelGuildIds = result.hydratedGuildIds
        } else {
            skipped += parsedChannels.entries.length
        }
    }

    const parsedUsers = parseEntryList<User>(activeEntries.users, isIdValue<User>)
    if (parsedUsers !== undefined) {
        skipped += parsedUsers.skipped
        const result = caches.userCache.importEntries("users", parsedUsers.entries, importOptions)
        imported += result.imported
        skipped += result.skipped
    }

    const parsedDms = parseEntryList<DirectMessageChannel>(
        activeEntries.directMessages,
        isIdValue<DirectMessageChannel>,
    )
    if (parsedDms !== undefined) {
        skipped += parsedDms.skipped
        const result = caches.userCache.importEntries("directMessages", parsedDms.entries, importOptions)
        imported += result.imported
        skipped += result.skipped
    }

    const parsedVoiceStates = parseEntryList<VoiceState>(activeEntries.voiceStates, isVoiceStateValue, (state) =>
        state.guildId === null
            ? meta.totalShards === null || meta.totalShards <= 1 || ownedShards.size === 0 || ownedShards.has(0)
            : ownsGuild(state.guildId),
    )
    if (parsedVoiceStates !== undefined) {
        skipped += parsedVoiceStates.skipped
        if (caches.voiceStates) {
            const result = caches.voiceStates.importEntries(parsedVoiceStates.entries, importOptions)
            imported += result.imported
            skipped += result.skipped
        } else {
            skipped += parsedVoiceStates.entries.length
        }
    }

    return {
        report: Object.freeze({ imported, skipped, rejected: false }),
        hydratedGuildIds,
        hydratedChannelGuildIds,
        exportedAt: snapshot.exportedAt,
        ...(parsedShardSessions.value === undefined ? {} : { shardSessions: parsedShardSessions.value }),
    }
}

/** Validate and hydrate a snapshot into a client's enabled caches */
export function importClientSnapshot<M extends MessageCore = Message>(
    caches: ClientCacheStores<M>,
    meta: ClientSnapshotMetadata,
    snapshot: unknown,
    options?: CacheSnapshotImportOptions,
): CacheSnapshotImportReport {
    return importClientSnapshotDetailed(caches, meta, snapshot, options).report
}
