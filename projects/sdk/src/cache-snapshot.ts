import { createHash, randomUUID } from "node:crypto"
import { mkdir, open, readFile, rename, rm } from "node:fs/promises"
import { isAbsolute, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import type { GuildChannel } from "./channels.js"
import { ConfigurationError } from "./errors.js"
import type { VoiceState } from "./events.js"
import type { GuildEmoji, GuildSticker } from "./expressions.js"
import type { Guild, GuildMember, GuildRole } from "./guilds.js"
import type { Message, MessageCore, MessageField } from "./messages.js"
import type { DirectMessageChannel, User } from "./users.js"

const bigIntTag = "__fluxerlyBigInt"

function bigIntReplacer(_key: string, value: unknown): unknown {
    if (typeof value === "bigint") return { [bigIntTag]: value.toString() }
    return value
}

function bigIntReviver(_key: string, value: unknown): unknown {
    if (
        typeof value === "object" &&
        value !== null &&
        !Array.isArray(value) &&
        Object.keys(value).length === 1 &&
        Object.hasOwn(value, bigIntTag)
    ) {
        const raw = (value as Record<string, unknown>)[bigIntTag]
        if (typeof raw === "string" && /^-?\d+$/.test(raw)) return BigInt(raw)
    }
    return value
}

/**
 * Serialize a cache snapshot to JSON while preserving BigInt permission fields as tagged decimal strings
 *
 * @category Caching
 */
export function serializeCacheSnapshot<M extends MessageCore = Message>(snapshot: CacheSnapshot<M>): string {
    return JSON.stringify(snapshot, bigIntReplacer)
}

/**
 * Parse JSON produced by {@link serializeCacheSnapshot}, restoring tagged decimal strings back to BigInt values
 *
 * @category Caching
 */
export function deserializeCacheSnapshot<M extends MessageCore = Message>(text: string): CacheSnapshot<M> {
    return JSON.parse(text, bigIntReviver) as CacheSnapshot<M>
}

/**
 * One serialized entry stored inside a {@link CacheSnapshot}
 *
 * @category Caching
 */
export interface CacheSnapshotEntry<T = unknown> {
    /** Cache key within its category, matching the CacheChange key format */
    readonly key: string
    /** Resource snapshot value */
    readonly value: T
    /** Wall-clock expiry timestamp in Unix epoch milliseconds, or null when the entry does not expire by age */
    readonly expiresAt: number | null
}

/**
 * Per-category entry lists carried inside a {@link CacheSnapshot}
 *
 * @category Caching
 */
export interface CacheSnapshotEntries<M extends MessageCore = Message> {
    /** Retained message observations */
    readonly messages?: readonly CacheSnapshotEntry<M>[]
    /** Retained community observations */
    readonly guilds?: readonly CacheSnapshotEntry<Guild>[]
    /** Retained member observations */
    readonly members?: readonly CacheSnapshotEntry<GuildMember>[]
    /** Retained role observations */
    readonly roles?: readonly CacheSnapshotEntry<GuildRole>[]
    /** Retained community channel and thread observations */
    readonly channels?: readonly CacheSnapshotEntry<GuildChannel>[]
    /** Retained public account observations */
    readonly users?: readonly CacheSnapshotEntry<User>[]
    /** Retained private conversation observations */
    readonly directMessages?: readonly CacheSnapshotEntry<DirectMessageChannel>[]
    /** Retained custom emoji observations */
    readonly emojis?: readonly CacheSnapshotEntry<GuildEmoji>[]
    /** Retained custom sticker observations */
    readonly stickers?: readonly CacheSnapshotEntry<GuildSticker>[]
    /** Retained community voice state observations keyed by guildId:connectionId */
    readonly voiceStates?: readonly CacheSnapshotEntry<VoiceState>[]
}

/**
 * Resumable gateway session cursor captured for one shard alongside a {@link CacheSnapshot}
 *
 * @category Caching
 */
export interface CacheSnapshotShardSession {
    /** Gateway session ID at export time */
    readonly id: string
    /** Last processed gateway dispatch sequence number at export time */
    readonly sequence: number
}

/**
 * Portable point-in-time snapshot of a client's enabled local caches for cross-restart warm hydration.
 * Envelope metadata allows the receiver to reject incompatible shard plans, schema versions or message field selections
 *
 * @category Caching
 */
export interface CacheSnapshot<M extends MessageCore = Message> {
    /** Envelope schema version, always 1 */
    readonly version: 1
    /** Wall-clock export time in Unix epoch milliseconds */
    readonly exportedAt: number
    /** Total shard count of the exporting client, or null when automatic sharding had not yet chosen a plan */
    readonly totalShards: number | null
    /** Locally owned shard IDs of the exporting client, in plan order */
    readonly shardIds: readonly number[]
    /** Selected message field names of the exporting client, or null when full Message objects were selected */
    readonly messageFields: readonly MessageField[] | null
    /**
     * Hash derived from the Fluxer instance and bot token, binding this snapshot to one bot credential and instance.
     * Exported snapshots always include it, and importSnapshot rejects snapshots whose fingerprint is missing or does
     * not match. Rotating the bot token changes the fingerprint and invalidates prior snapshots
     */
    readonly clientFingerprint?: string
    /**
     * Per-shard resumable gateway session cursors keyed by shard ID, binding each connected shard's snapshot state to
     * its gateway session so resume cache-refill skipping applies only when the restored session matches
     */
    readonly shardSessions?: Readonly<Record<string, CacheSnapshotShardSession>>
    /** Community IDs whose complete role lists were retained when exported */
    readonly completeRoleGuildIds: readonly string[]
    /** Community IDs whose complete non-thread channel lists were retained when exported */
    readonly completeChannelGuildIds?: readonly string[]
    /** Retained entries grouped by cache category, ordered least to most recently used */
    readonly entries: CacheSnapshotEntries<M>
}

/**
 * Options controlling how {@link CacheSnapshot} entries are hydrated into a client's local caches
 *
 * @category Caching
 */
export interface CacheSnapshotImportOptions {
    /** Replace existing or live-touched entries instead of letting live gateway and REST state win. Defaults to false */
    readonly overwriteExisting?: boolean
    /** Reject snapshots older than this age in milliseconds relative to wall-clock time */
    readonly maxAgeMs?: number
}

/**
 * Summary of one cache snapshot import attempt
 *
 * @category Caching
 */
export interface CacheSnapshotImportReport {
    /** Entries accepted into enabled local caches */
    readonly imported: number
    /** Entries skipped because they expired, conflicted with live state, belonged to a disabled cache or exceeded bounds */
    readonly skipped: number
    /** Whether the entire snapshot envelope was rejected before importing any entry */
    readonly rejected: boolean
    /** Explanation when rejected is true */
    readonly reason?: string
}

/**
 * Shard ownership scope passed to a {@link CacheSnapshotStore} when loading or saving a snapshot
 *
 * @category Caching
 */
export interface CacheSnapshotScope {
    /** Locally owned shard IDs */
    readonly shardIds: readonly number[]
    /** Total shard count of the client's shard plan */
    readonly totalShards: number
    /**
     * Hash derived from the Fluxer instance and bot token, isolating scopes per bot credential and instance.
     * Rotating the bot token changes the fingerprint and invalidates prior snapshots
     */
    readonly clientFingerprint?: string
}

/**
 * Persistent backing store for warming and saving client caches across process restarts
 *
 * @category Caching
 */
export interface CacheSnapshotStore {
    /** Return the saved snapshot for this shard scope, or undefined when none exists */
    load(scope: CacheSnapshotScope): Promise<CacheSnapshot<MessageCore> | undefined>
    /** Persist one snapshot for this shard scope */
    save(scope: CacheSnapshotScope, snapshot: CacheSnapshot<MessageCore>): Promise<void>
}

/**
 * Automatic cache snapshot hydration and persistence settings for a client
 *
 * @category Caching
 */
export interface CacheSnapshotSyncOptions {
    /** Backing store used to load and persist cache snapshots */
    readonly store: CacheSnapshotStore
    /** Hydrate enabled caches from the store before startup readiness. Defaults to true */
    readonly hydrateOnConnect?: boolean
    /** Persist enabled caches to the store during graceful shutdown. Defaults to true */
    readonly persistOnShutdown?: boolean
    /** Optional interval in milliseconds for periodic background persistence while connected */
    readonly intervalMs?: number
    /** Maximum snapshot age in milliseconds accepted during automatic hydration and resume refill skipping */
    readonly maxSnapshotAgeMs?: number
}

const fingerprintPattern = /^[0-9a-f]{16,64}$/

function validateSnapshotScope(scope: unknown): {
    readonly totalShards: number
    readonly shardIds: readonly number[]
    readonly clientFingerprint?: string
} {
    if (typeof scope !== "object" || scope === null || Array.isArray(scope))
        throw new ConfigurationError("snapshotStore", "The cache snapshot scope must be an object")
    const candidate = scope as {
        readonly totalShards?: unknown
        readonly shardIds?: unknown
        readonly clientFingerprint?: unknown
    }
    if (
        typeof candidate.totalShards !== "number" ||
        !Number.isSafeInteger(candidate.totalShards) ||
        candidate.totalShards < 1
    )
        throw new ConfigurationError(
            "snapshotStore",
            "The cache snapshot scope totalShards must be a positive safe integer",
        )
    if (!Array.isArray(candidate.shardIds) || candidate.shardIds.length === 0)
        throw new ConfigurationError(
            "snapshotStore",
            "The cache snapshot scope shardIds must be a non-empty array of non-negative safe integers",
        )
    const shardIds: number[] = []
    for (let index = 0; index < candidate.shardIds.length; index += 1) {
        if (!Object.hasOwn(candidate.shardIds, index))
            throw new ConfigurationError("snapshotStore", "The cache snapshot scope shardIds must not be sparse")
        const shardId: unknown = candidate.shardIds[index]
        if (typeof shardId !== "number" || !Number.isSafeInteger(shardId) || shardId < 0)
            throw new ConfigurationError(
                "snapshotStore",
                "The cache snapshot scope shardIds must contain only non-negative safe integers",
            )
        shardIds.push(shardId)
    }
    const clientFingerprint = candidate.clientFingerprint
    if (
        clientFingerprint !== undefined &&
        (typeof clientFingerprint !== "string" || !fingerprintPattern.test(clientFingerprint))
    )
        throw new ConfigurationError(
            "snapshotStore",
            "The cache snapshot scope clientFingerprint must be a lowercase hexadecimal string of 16 through 64 characters",
        )
    return {
        totalShards: candidate.totalShards,
        shardIds,
        ...(clientFingerprint === undefined ? {} : { clientFingerprint }),
    }
}

const maxInlineShardFilenameCount = 16

function snapshotFilename(scope: CacheSnapshotScope): string {
    const validated = validateSnapshotScope(scope)
    const sorted = [...validated.shardIds].sort((left, right) => left - right)
    const prefix =
        validated.clientFingerprint === undefined ? "snapshot" : `snapshot-${validated.clientFingerprint.slice(0, 16)}`
    const label = `${prefix}-t${validated.totalShards}-s${sorted.join("-")}`
    const filename =
        sorted.length <= maxInlineShardFilenameCount && label.length <= 120
            ? `${label}.json`
            : `${prefix}-t${validated.totalShards}-${createHash("sha256").update(label).digest("hex").slice(0, 32)}.json`
    if (/[\\/\0]/.test(filename) || filename.includes(".."))
        throw new ConfigurationError("snapshotStore", "The cache snapshot filename is invalid")
    return filename
}

/**
 * Create a {@link CacheSnapshotStore} that persists each shard scope's cache snapshot as one JSON file inside a directory.
 * Writes use an atomic temporary file with mode 0600, fsync and rename inside a 0700 directory so crashes never leave a
 * partial snapshot, and preserve BigInt permission fields across round-trips
 *
 * @remarks
 * A relative path resolves against the current working directory when the store is created, and a URL must use the
 * file: scheme. An empty path or another URL scheme throws ConfigurationError.
 * The store creates nothing until the first save. Load returns undefined when no snapshot file exists for the scope.
 * A file that is not valid JSON rejects with an Error naming the file path without quoting file contents.
 * Windows ignores POSIX permission modes, so directory access control lists govern file visibility there
 *
 * @category Caching
 */
export function createFileCacheSnapshotStore(directory: string | URL): CacheSnapshotStore {
    if (directory instanceof URL ? directory.protocol !== "file:" : typeof directory !== "string" || directory === "")
        throw new ConfigurationError(
            "snapshotStore",
            "The cache snapshot directory must be a non-empty path or a file: URL",
        )
    const root = resolve(directory instanceof URL ? fileURLToPath(directory) : directory)
    const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`
    const fileFor = (scope: CacheSnapshotScope): string => {
        const filename = snapshotFilename(scope)
        const target = resolve(root, filename)
        const rel = relative(root, target)
        if (
            rel === "" ||
            rel.startsWith("..") ||
            rel.includes("/") ||
            rel.includes("\\") ||
            rel.includes(sep) ||
            isAbsolute(rel) ||
            !target.startsWith(rootPrefix)
        )
            throw new ConfigurationError(
                "snapshotStore",
                "The cache snapshot path escapes the configured snapshot directory",
            )
        return target
    }
    const writeQueues = new Map<string, Promise<void>>()
    const nextSequence = new Map<string, number>()
    const committedSequence = new Map<string, number>()
    return Object.freeze({
        async load(scope: CacheSnapshotScope): Promise<CacheSnapshot<MessageCore> | undefined> {
            const target = fileFor(scope)
            let text: string
            try {
                text = await readFile(target, "utf8")
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
                throw error
            }
            try {
                return deserializeCacheSnapshot<MessageCore>(text)
            } catch {
                // allow-silent: The SyntaxError may quote cached payload text, so only the file path is named
                throw new Error(`The cache snapshot file ${target} is not valid JSON`)
            }
        },
        async save(scope: CacheSnapshotScope, snapshot: CacheSnapshot<MessageCore>): Promise<void> {
            const target = fileFor(scope)
            const sequence = (nextSequence.get(target) ?? 0) + 1
            nextSequence.set(target, sequence)
            const previous = writeQueues.get(target) ?? Promise.resolve()
            const run = previous
                .catch(() => {
                    // allow-silent: Previous save failure is reported to its own caller and never blocks later saves
                })
                .then(async () => {
                    if (sequence <= (committedSequence.get(target) ?? 0)) return
                    await mkdir(root, { recursive: true, mode: 0o700 })
                    const temporary = `${target}.${randomUUID()}.tmp`
                    try {
                        const handle = await open(temporary, "wx", 0o600)
                        try {
                            await handle.writeFile(serializeCacheSnapshot(snapshot))
                            await handle.sync()
                        } finally {
                            await handle.close()
                        }
                        await rename(temporary, target)
                        committedSequence.set(target, sequence)
                    } catch (error) {
                        await rm(temporary, { force: true }).catch(() => {
                            // allow-silent: The save error below is the outcome reported to the caller, and a leftover temp file is harmless
                        })
                        throw error
                    }
                })
            writeQueues.set(target, run)
            try {
                await run
            } finally {
                if (writeQueues.get(target) === run) writeQueues.delete(target)
            }
        },
    })
}
