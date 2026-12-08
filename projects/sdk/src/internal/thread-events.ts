/**
 * Thread gateway events: Decoders for the THREAD_* dispatches a bot receives and for the threads of a community snapshot.
 * Invariant: A thread event decodes whole or not at all, like every dispatch. Only a community snapshot's thread list is
 * decoded entry by entry, so one malformed thread costs only itself and the caller logs each skipped entry.
 * Payload shapes follow gateway/threads.md and fluxer_gateway/src/fluxer_gateway/threads/dispatch.gleam,
 * fluxer_gateway/src/fluxer_gateway/threads/payload.gleam and fluxer_api ThreadDispatch.ts at 66cede64.
 * Implements [SDK contracts: Validation requirements](/docs/SDK-CONTRACTS.md#validation-requirements)
 */
import { ChannelType, type GuildThreadChannel } from "#sdk/channels"
import type {
    MemberListPresence,
    ThreadCreateEvent,
    ThreadDeletion,
    ThreadListSync,
    ThreadMemberAddition,
    ThreadMembersUpdate,
    ThreadMemberUpdate,
} from "#sdk/events"
import type { ForumUnreadEntry, ForumUnreads } from "#sdk/gateway"
import { InputValidationFailure, inputValidationFailure, unsupportedKeyFailure } from "#sdk/input-validation"
import { decodeThread, decodeThreadList, decodeThreadMember } from "./channel-decode.js"
import { count, fieldsOnce, identifier, inputGatewayId, record } from "./decode/primitives.js"
import { decodeMemberListPresence } from "./presence.js"
import { maxClientPayloadBytes, Opcode } from "./protocol/gateway.js"

const threadTypes: ReadonlySet<unknown> = new Set([
    ChannelType.AnnouncementThread,
    ChannelType.PublicThread,
    ChannelType.PrivateThread,
])

/**
 * Channel types that can hold threads. Fluxer deletes such a channel's threads with it and sends no THREAD_DELETE for
 * them (ChannelOperationsService.deleteChannel and the deleteChannelThreads worker task at the commit above)
 */
export const threadParentTypes: ReadonlySet<unknown> = new Set([
    ChannelType.Text,
    ChannelType.Announcement,
    ChannelType.Forum,
    ChannelType.Media,
])

const identifiers = (value: unknown): value is readonly string[] => Array.isArray(value) && value.every(identifier)

/** A thread, plus newly_created, which Fluxer sends only as true and only for a thread that was just created */
export function decodeThreadCreate(value: unknown): ThreadCreateEvent | undefined {
    const thread = decodeThread(value)
    if (!thread || !record(value) || (value.newly_created !== undefined && typeof value.newly_created !== "boolean"))
        return undefined
    return Object.freeze({ ...thread, isNewlyCreated: value.newly_created === true })
}

/** A deleted thread's identity, the only fields Fluxer keeps in THREAD_DELETE */
export function decodeThreadDeletion(value: unknown): ThreadDeletion | undefined {
    if (
        !record(value) ||
        !identifier(value.id) ||
        !identifier(value.guild_id) ||
        !identifier(value.parent_id) ||
        !threadTypes.has(value.type)
    )
        return undefined
    return Object.freeze({
        id: value.id,
        guildId: value.guild_id,
        parentId: value.parent_id,
        type: value.type as ThreadDeletion["type"],
    })
}

/** A replaced thread set, with the bot's memberships folded into their threads. channel_ids becomes parentIds */
export function decodeThreadListSync(value: unknown): ThreadListSync | undefined {
    if (!record(value) || !identifier(value.guild_id)) return undefined
    if (value.channel_ids !== undefined && !identifiers(value.channel_ids)) return undefined
    const guildId = value.guild_id
    const threads = decodeThreadList(value.threads, value.members)
    if (!threads || threads.some((thread) => thread.guildId !== guildId)) return undefined
    return Object.freeze({
        guildId,
        ...(value.channel_ids === undefined ? {} : { parentIds: Object.freeze([...value.channel_ids]) }),
        threads,
    })
}

/**
 * Joined and departed thread members. Fluxer leaves out an empty added_members or removed_member_ids, and attaches an
 * optional embedded presence to each added member
 */
export function decodeThreadMembersUpdate(value: unknown): ThreadMembersUpdate | undefined {
    if (
        !record(value) ||
        !identifier(value.id) ||
        !identifier(value.guild_id) ||
        !count(value.member_count) ||
        (value.added_members !== undefined && !Array.isArray(value.added_members)) ||
        (value.removed_member_ids !== undefined && !identifiers(value.removed_member_ids))
    )
        return undefined
    const added: ThreadMemberAddition[] = []
    for (const item of (value.added_members as readonly unknown[] | undefined) ?? []) {
        const member = decodeThreadMember(item, value.guild_id, value.id)
        if (!member || !record(item)) return undefined
        let presence: MemberListPresence | null = null
        if (item.presence !== undefined && item.presence !== null) {
            const decodedPresence = decodeMemberListPresence(item.presence)
            if (!decodedPresence) return undefined
            presence = decodedPresence
        }
        added.push(Object.freeze({ ...member, presence }))
    }
    return Object.freeze({
        threadId: value.id,
        guildId: value.guild_id,
        memberCount: value.member_count,
        added: Object.freeze(added),
        removedUserIds: Object.freeze([...((value.removed_member_ids as readonly string[] | undefined) ?? [])]),
    })
}

/** The bot's updated membership in one thread. The payload is the bot's thread member with guild_id */
export function decodeThreadMemberUpdate(value: unknown): ThreadMemberUpdate | undefined {
    if (!record(value) || !identifier(value.guild_id)) return undefined
    const member = decodeThreadMember(value, value.guild_id)
    return member && Object.freeze({ ...member, guildId: value.guild_id })
}

/**
 * Decode the threads of a community snapshot one at a time. Returns the threads in this community and the field path,
 * such as threads[2], of each entry that is malformed or names another community. A threads value that is present but
 * not an array skips the whole list, reported as threads
 */
export function decodeSnapshotThreads(
    value: Record<string, unknown>,
    guildId: string,
): { readonly threads: readonly GuildThreadChannel[]; readonly skipped: readonly string[] } {
    if (value.threads === undefined) return { threads: [], skipped: [] }
    if (!Array.isArray(value.threads)) return { threads: [], skipped: ["threads"] }
    const threads: GuildThreadChannel[] = []
    const skipped: string[] = []
    value.threads.forEach((item: unknown, index) => {
        const thread = decodeThread(item)
        if (thread && thread.guildId === guildId) threads.push(thread)
        else skipped.push(`threads[${index}]`)
    })
    return { threads, skipped }
}

/** Maximum unique posts Fluxer accepts in one opcode 28 Request Forum Unreads payload */
const maxForumUnreadsThreads = 40

/** Outbound opcode 28 REQUEST_FORUM_UNREADS wire payload */
export interface GatewayForumUnreadsRequest {
    readonly guild_id: string
    readonly channel_id: string
    readonly threads: readonly Readonly<{
        readonly thread_id: string
        readonly ack_message_id?: string
    }>[]
}

/** Decode a FORUM_UNREADS gateway dispatch into a frozen snapshot, or undefined when malformed */
export function decodeForumUnreads(value: unknown): ForumUnreads | undefined {
    if (!record(value) || !identifier(value.guild_id) || !identifier(value.channel_id) || !Array.isArray(value.threads))
        return undefined
    const threads: ForumUnreadEntry[] = []
    const seen = new Set<string>()
    for (const item of value.threads as readonly unknown[]) {
        if (!record(item) || !identifier(item.thread_id) || seen.has(item.thread_id)) return undefined
        const hasMissing = item.missing === true && item.count === undefined
        const hasCount = item.missing === undefined && count(item.count)
        if (!hasMissing && !hasCount) return undefined
        seen.add(item.thread_id)
        threads.push(
            Object.freeze(
                hasMissing
                    ? { threadId: item.thread_id, missing: true as const }
                    : { threadId: item.thread_id, count: item.count as number },
            ),
        )
    }
    return Object.freeze({
        guildId: value.guild_id,
        channelId: value.channel_id,
        threads: Object.freeze(threads),
    })
}

const forumUnreadsKeys = ["guildId", "channelId", "threads"] as const
const forumUnreadsThreadKeys = ["threadId", "ackMessageId"] as const

/** Validate and build an outbound opcode 28 REQUEST_FORUM_UNREADS payload, reading each caller property once */
export function validateForumUnreadsRequest(value: unknown): GatewayForumUnreadsRequest | InputValidationFailure {
    if (!record(value)) return inputValidationFailure("input", "type", "Forum unreads request input must be an object")
    const unsupported = unsupportedKeyFailure(value, forumUnreadsKeys, "input", "the forum unreads request")
    if (unsupported) return unsupported
    const read = fieldsOnce(value)
    const rawGuildId = read("guildId")
    const guildId = inputGatewayId(rawGuildId)
    if (guildId === undefined)
        return inputValidationFailure(
            "guildId",
            typeof rawGuildId === "string" ? "format" : "type",
            "Guild IDs must be positive canonical decimal strings no greater than 9223372036854775807, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    const rawChannelId = read("channelId")
    const channelId = inputGatewayId(rawChannelId)
    if (channelId === undefined)
        return inputValidationFailure(
            "channelId",
            typeof rawChannelId === "string" ? "format" : "type",
            "Channel IDs must be positive canonical decimal strings no greater than 9223372036854775807, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    const rawThreads = read("threads")
    if (!Array.isArray(rawThreads))
        return inputValidationFailure("threads", "type", "Forum unreads threads must be an array of post objects")
    if (rawThreads.length === 0 || rawThreads.length > maxForumUnreadsThreads)
        return inputValidationFailure(
            "threads",
            "length",
            `Forum unreads requests must include 1 through ${maxForumUnreadsThreads} posts`,
        )
    const threads: Array<Readonly<{ readonly thread_id: string; readonly ack_message_id?: string }>> = []
    const seen = new Set<string>()
    for (let index = 0; index < rawThreads.length; index++) {
        const entry: unknown = rawThreads[index]
        if (!record(entry))
            return inputValidationFailure(`threads[${index}]`, "type", "Each forum unreads entry must be an object")
        const badEntry = unsupportedKeyFailure(
            entry,
            forumUnreadsThreadKeys,
            `threads[${index}]`,
            "a forum unreads thread entry",
        )
        if (badEntry) return badEntry
        const entryRead = fieldsOnce(entry)
        const rawThreadId = entryRead("threadId")
        const threadId = inputGatewayId(rawThreadId)
        if (threadId === undefined)
            return inputValidationFailure(
                `threads[${index}].threadId`,
                typeof rawThreadId === "string" ? "format" : "type",
                "Thread IDs must be positive canonical decimal strings no greater than 9223372036854775807, because JavaScript numbers cannot hold Fluxer IDs exactly",
            )
        if (seen.has(threadId))
            return inputValidationFailure(
                `threads[${index}].threadId`,
                "unique",
                "Forum unreads thread IDs must be unique",
            )
        seen.add(threadId)
        const rawAckId = entryRead("ackMessageId")
        let ackMessageId: string | undefined
        if (rawAckId !== undefined) {
            ackMessageId = inputGatewayId(rawAckId)
            if (ackMessageId === undefined)
                return inputValidationFailure(
                    `threads[${index}].ackMessageId`,
                    typeof rawAckId === "string" ? "format" : "type",
                    "Message IDs must be positive canonical decimal strings no greater than 9223372036854775807, because JavaScript numbers cannot hold Fluxer IDs exactly",
                )
        }
        threads.push(
            Object.freeze({
                thread_id: threadId,
                ...(ackMessageId === undefined ? {} : { ack_message_id: ackMessageId }),
            }),
        )
    }
    const payload: GatewayForumUnreadsRequest = Object.freeze({
        guild_id: guildId,
        channel_id: channelId,
        threads: Object.freeze(threads),
    })
    if (Buffer.byteLength(JSON.stringify({ op: Opcode.requestForumUnreads, d: payload })) > maxClientPayloadBytes)
        return inputValidationFailure(
            "input",
            "size",
            "Forum unreads request must encode to at most 16,384 UTF-8 bytes with its opcode",
        )
    return payload
}
