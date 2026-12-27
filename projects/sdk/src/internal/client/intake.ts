/**
 * Gateway cache intake: How decoded events, raw guild dispatches and skipped malformed dispatches update or invalidate
 * the client's message, guild, channel and user caches.
 * Invariant: Fluxer is the source of truth, and intake runs before subscriber delivery, so a subscriber never observes
 * a cache older than the event it is handling. The snapshot an event replaced is read just before intake applies it and
 * travels with the event as its previous snapshot, never fetched or copied. A skipped dispatch clears every entry it
 * could have changed.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import { isThreadChannel, type GuildChannel } from "#sdk/channels"
import type { EventMap, EventName, PreviousSnapshot, ThreadDeletion } from "#sdk/events"
import type { Guild, GuildDeletion, MemberReference, RoleReference } from "#sdk/guilds"
import type { Message, MessageBulkDeletion, MessageCore, MessageReference } from "#sdk/messages"
import type { User } from "#sdk/users"
import type { MessageCache } from "../cache.js"
import type { ChannelCache } from "../channel-cache.js"
import { identifier, record } from "../decode/primitives.js"
import { isMessageEvent } from "../events.js"
import type { GuildCache } from "../guild-cache.js"
import { memberDecoratedDispatches } from "../guilds.js"
import type { ClientLogger } from "../logging.js"
import type { DecodedGuildSnapshot } from "../subscription-events.js"
import { threadParentTypes } from "../thread-events.js"
import type { UserCache } from "../user-cache.js"
import type { VoiceStateCache } from "../voice-cache.js"

/** The caches one client owns. Only the user cache is always present */
export interface ClientCaches<M extends MessageCore> {
    readonly cache: MessageCache<M> | undefined
    readonly resources: GuildCache | undefined
    readonly channelCache: ChannelCache | undefined
    readonly userCache: UserCache
    readonly voiceStates?: VoiceStateCache | undefined
    /** Records threads that a community snapshot carried in a malformed form */
    readonly logging: ClientLogger
    /** The bot account ID once READY or a self read supplied it, which tells whether a thread member change is the bot's */
    readonly botUserId: string | undefined
    /** The bot's own account from READY, which completes its startup community memberships */
    readonly botUser: User | undefined
}

const userCacheFlags = new WeakMap<UserCache, { readonly users: boolean; readonly directMessages: boolean }>()

/** Cached per-client check of whether the users or directMessages caches are configured */
function configuredUserKinds(userCache: UserCache): { readonly users: boolean; readonly directMessages: boolean } {
    let flags = userCacheFlags.get(userCache)
    if (flags === undefined) {
        flags =
            typeof userCache.diagnostics === "function"
                ? {
                      users: userCache.diagnostics("users").configured,
                      directMessages: userCache.diagnostics("directMessages").configured,
                  }
                : { users: true, directMessages: true }
        userCacheFlags.set(userCache, flags)
    }
    return flags
}

/** Clear every cache without closing it */
export function clearCaches<M extends MessageCore>(caches: ClientCaches<M>) {
    caches.cache?.clear()
    caches.resources?.clear()
    caches.channelCache?.clear()
    const userKinds = configuredUserKinds(caches.userCache)
    if (userKinds.users || userKinds.directMessages) caches.userCache.clear()
    caches.voiceStates?.clear()
}

/**
 * The snapshot the enabled cache held for the entity an event changes, read before its intake applies the event, or
 * undefined when the event has none or the cache held none. The raw guild intake has already applied GUILD_UPDATE and
 * GUILD_DELETE, so their guild is the one shardIntake read just before that
 */
function previousSnapshot<M extends MessageCore, K extends EventName>(
    caches: ClientCaches<M>,
    event: K,
    message: EventMap<M>[K],
    replacedGuild: Guild | undefined,
): PreviousSnapshot<K, M> {
    const { cache, resources, channelCache, voiceStates } = caches
    let previous: unknown
    if (event === "messageUpdate" || event === "messageDelete") previous = cache?.peek(message as MessageReference)
    else if (event === "messageDeleteBulk") {
        const { channelId, ids } = message as MessageBulkDeletion
        const held = [...new Set(ids)].flatMap((id) => cache?.peek({ id, channelId }) ?? [])
        if (held.length > 0) previous = Object.freeze(held)
    } else if (event === "guildMemberUpdate" || event === "guildMemberRemove") {
        const member = message as MemberReference
        previous = resources?.peek("members", member.guildId, member.userId)
    } else if (event === "guildRoleUpdate" || event === "guildRoleDelete") {
        const role = message as RoleReference
        previous = resources?.peek("roles", role.guildId, role.id)
    } else if (event === "guildChannelUpdate" || event === "guildChannelDelete")
        previous = channelCache?.peek((message as GuildChannel).id)
    else if (event === "threadUpdate" || event === "threadDelete") {
        const channel = channelCache?.peek((message as ThreadDeletion).id)
        previous = channel !== undefined && isThreadChannel(channel) ? channel : undefined
    } else if (
        (event === "guildUpdate" || event === "guildDelete") &&
        replacedGuild?.id === (message as GuildDeletion).id
    )
        previous = replacedGuild
    else if (event === "voiceStateUpdate") {
        const state = message as EventMap["voiceStateUpdate"]
        previous = voiceStates?.peek(state.guildId, state.connectionId)
    }
    return previous as PreviousSnapshot<K, M>
}

/**
 * One shard's cache intake, which applies each dispatch and returns the snapshot its event replaced, for the event's
 * EventContext.previous. Every step of one dispatch runs synchronously on the socket's turn, so the guild a raw
 * GUILD_UPDATE or GUILD_DELETE replaced is held only until that dispatch's decoded event, or the next dispatch
 */
export function shardIntake<M extends MessageCore>(caches: ClientCaches<M>) {
    const raw = guildIntake(caches)
    let replacedGuild: Guild | undefined
    return {
        /** Raw guild intake for the dispatch table, or undefined when no cache can use it */
        guild:
            raw &&
            ((event: string, value: unknown, decoded?: DecodedGuildSnapshot) => {
                replacedGuild =
                    (event === "GUILD_UPDATE" || event === "GUILD_DELETE") && record(value) && identifier(value.id)
                        ? caches.resources?.peek("guilds", value.id)
                        : undefined
                raw(event, value, decoded)
            }),
        /** Apply one decoded event and return the snapshot it replaced */
        event<K extends EventName>(event: K, message: EventMap<M>[K]): PreviousSnapshot<K, M> {
            const previous = previousSnapshot(caches, event, message, replacedGuild)
            replacedGuild = undefined
            applyEvent(caches, event, message)
            return previous
        },
    }
}

/** Apply one decoded event to the caches before it is offered to subscribers */
function applyEvent<M extends MessageCore, K extends EventName>(
    caches: ClientCaches<M>,
    event: K,
    message: EventMap<M>[K],
) {
    const { cache, resources, channelCache, userCache, voiceStates } = caches
    resources?.event(event, message)
    channelCache?.event(event, message)
    if (voiceStates !== undefined) {
        if (event === "voiceStateSnapshot") {
            const snapshot = message as EventMap["voiceStateSnapshot"]
            voiceStates.replaceGuild(snapshot.guildId, snapshot.voiceStates)
        } else if (event === "voiceStateUpdate") {
            voiceStates.upsert(message as EventMap["voiceStateUpdate"])
        } else if (event === "stageVoiceStatesSync") {
            const sync = message as EventMap["stageVoiceStatesSync"]
            voiceStates.replaceChannel(sync.guildId, sync.channelId, sync.voiceStates, caches.botUserId)
        } else if (event === "callCreate" || event === "callUpdate") {
            const call = message as EventMap["callCreate"] | EventMap["callUpdate"]
            voiceStates.replaceChannel(null, call.channelId, call.voiceStates)
        } else if (event === "callDelete") {
            const deleted = message as EventMap["callDelete"]
            voiceStates.clearChannel(null, deleted.channelId)
        } else if (event === "guildDelete") {
            voiceStates.clearGuild((message as GuildDeletion).id)
        } else if (event === "guildSync") {
            const sync = message as EventMap["guildSync"]
            if (sync.unavailable) voiceStates.clearGuild(sync.id)
        } else if (event === "guildChannelDelete") {
            const channel = message as GuildChannel
            voiceStates.clearChannel(channel.guildId, channel.id)
        }
    }
    const userKinds = configuredUserKinds(userCache)
    if (userKinds.users || userKinds.directMessages) {
        if (event === "userUpdate" && "discriminator" in message) {
            if (userKinds.users) {
                const guard = userCache.begin("users", { id: message.id })
                userCache.complete(guard, [message])
            }
            if (userKinds.directMessages) userCache.invalidate("directMessages")
        } else if (event === "guildMemberUpdate") {
            const member = message as EventMap["guildMemberUpdate"]
            // Member projections omit complete account fields, so evict rather than fabricate a User snapshot.
            // A collection fence also covers pending DM reads whose recipients are not known until completion
            if (userKinds.users) userCache.invalidate("users", member.userId)
            if (userKinds.directMessages) userCache.invalidate("directMessages")
        } else if ((event === "directMessageCreate" || event === "directMessageUpdate") && "recipients" in message) {
            if (userKinds.directMessages) {
                const guard = userCache.begin("directMessages", { id: message.id })
                userCache.complete(guard, [message])
            }
        } else if (
            userKinds.directMessages &&
            (event === "directMessageRecipientAdd" ||
                event === "directMessageRecipientRemove" ||
                event === "directMessageDelete")
        ) {
            const id = "channelId" in message ? message.channelId : "id" in message ? message.id : undefined
            userCache.invalidate("directMessages", typeof id === "string" ? id : undefined)
        }
    }
    if (event === "directMessageDelete" && "id" in message) cache?.deleteChannel(message.id)
    if (event === "guildChannelDelete" || event === "threadDelete" || event === "threadMembersUpdate")
        applyThreadEffects(caches, event, message)
    // The cache keeps no member snapshot: It would go stale unseen, and REST copies of the message never carry it.
    // The member cache holds the current one. The fields only MESSAGE_CREATE carries stay out too, so a cached message
    // never mixes them with the update that follows
    if (cache !== undefined) {
        if (isMessageEvent<typeof event, M>(event, message)) cache.observe(withoutMember(message))
        else if ("ids" in message) {
            for (const id of message.ids) cache.delete({ id, channelId: message.channelId })
        } else if (event === "messageDelete" && "id" in message && "channelId" in message) cache.delete(message)
    }
}

/**
 * The message the handlers received, or a frozen copy without the fields only a gateway event carries, never mutating the
 * delivered object. Those are the member, which would go stale unseen, and the fields of a created message, which a later
 * update does not repeat
 */
function withoutMember<M extends MessageCore>(message: M): M {
    if (
        !("member" in message) &&
        !("mentionedHere" in message) &&
        !("channelType" in message) &&
        !("nicknames" in message)
    )
        return message
    const {
        member: _member,
        mentionedHere: _here,
        channelType: _type,
        nicknames: _nicks,
        ...rest
    } = message as M & Partial<Pick<Message, "member" | "mentionedHere" | "channelType" | "nicknames">>
    return Object.freeze(rest) as unknown as M
}

/** Apply a channel deletion's or thread event's effects on cached messages and on the bot's cached thread memberships */
function applyThreadEffects<M extends MessageCore>(
    caches: ClientCaches<M>,
    event: "guildChannelDelete" | "threadDelete" | "threadMembersUpdate",
    message: EventMap<M>[EventName],
) {
    const { cache, channelCache } = caches
    if (event === "guildChannelDelete") {
        const channel = message as GuildChannel
        cache?.deleteChannel(channel.id)
        // Fluxer deletes a parent's threads without THREAD_DELETE, and a message does not record its thread's parent.
        // The channel cache already evicted the parent's threads, so every channel it still holds is placed elsewhere.
        // A synthesized CHANNEL_DELETE omits type (rawType null), so the hidden channel could also have been a thread parent
        if (threadParentTypes.has(channel.type) || (channel.type === "unknown" && channel.rawType === null))
            cache?.deleteUnplaced(channel.guildId, (channelId) => channelCache?.holds(channelId) === true)
    } else if (event === "threadDelete") cache?.deleteChannel((message as EventMap["threadDelete"]).id)
    else {
        const update = message as EventMap["threadMembersUpdate"]
        const self = caches.botUserId
        // The cached thread carries the bot's membership, so a change that may be the bot's makes it stale
        const named =
            self === undefined
                ? update.added.length > 0 || update.removedUserIds.length > 0
                : update.added.some((member) => member.userId === self) || update.removedUserIds.includes(self)
        if (named) channelCache?.evictThread(update.threadId, update.guildId)
    }
}

/**
 * Raw guild lifecycle, expression, own thread membership and attached member intake, or undefined when no cache can use it.
 * The members that message, reaction and typing dispatches carry reach only the member cache
 */
function guildIntake<M extends MessageCore>(
    caches: ClientCaches<M>,
): ((event: string, value: unknown, decoded?: DecodedGuildSnapshot) => void) | undefined {
    const { cache, resources, channelCache, voiceStates, logging } = caches
    if (!resources && !channelCache && !cache && !voiceStates) return undefined
    return (event, value, decoded) => {
        if (memberDecoratedDispatches.has(event)) {
            if (event === "MESSAGE_REACTION_ADD_MANY") {
                if (applyReactionBatchMembers(resources, value)) {
                    const guildId = record(value) && identifier(value.guild_id) ? value.guild_id : undefined
                    logging.log({
                        level: "warn",
                        category: "gateway",
                        code: "gateway.memberSkipped",
                        message: `Skipped the member of a ${event} dispatch${guildId === undefined ? "" : ` in community ${guildId}`} because its data did not match the expected shape. The member cache dropped its entry for the account, and handlers still receive the event without the member`,
                        fields: { dispatch: event, ...(guildId === undefined ? {} : { guildId }) },
                    })
                }
                return
            }
            // Only the member cache reads the decoration, whatever message fields the subscribers selected
            if (resources?.decoratedEvent(event, value)) {
                const guildId = record(value) && identifier(value.guild_id) ? value.guild_id : undefined
                logging.log({
                    level: "warn",
                    category: "gateway",
                    code: "gateway.memberSkipped",
                    message: `Skipped the member of a ${event} dispatch${guildId === undefined ? "" : ` in community ${guildId}`} because its data did not match the expected shape. The member cache dropped its entry for the account, and handlers still receive the event without the member`,
                    fields: { dispatch: event, ...(guildId === undefined ? {} : { guildId }) },
                })
            }
            return
        }
        if (event === "THREAD_MEMBER_UPDATE") {
            // The dispatch table validated the body first. A cached thread carries the bot's membership, now stale
            if (record(value) && identifier(value.id) && identifier(value.guild_id))
                channelCache?.evictThread(value.id, value.guild_id)
            return
        }
        resources?.guildEvent(event, value, caches.botUser, decoded)
        if (event !== "GUILD_EMOJIS_UPDATE" && event !== "GUILD_STICKERS_UPDATE")
            for (const field of channelCache?.guildEvent(event, value, decoded) ?? [])
                logging.log({
                    level: "warn",
                    category: "gateway",
                    code: "gateway.threadSkipped",
                    message: `Skipped a thread in a ${event} dispatch because its data did not match the expected shape at ${field}. The channel cache does not hold it, and handlers still receive the community`,
                    fields: { dispatch: event, guildId: (value as { id: string }).id, field },
                })
        if (event === "GUILD_DELETE" || (event === "GUILD_SYNC" && record(value) && value.unavailable === true)) {
            if (record(value) && identifier(value.id)) {
                cache?.deleteGuild(value.id)
                voiceStates?.clearGuild(value.id)
            } else cache?.gap((guildId) => guildId === undefined)
        } else if (
            (event === "GUILD_CREATE" || event === "GUILD_SYNC") &&
            record(value) &&
            value.unavailable !== true &&
            identifier(value.id) &&
            !Array.isArray(value.voice_states)
        ) {
            voiceStates?.clearGuildSync(value.id)
        }
    }
}

/** Clear cached observations that a skipped malformed dispatch could have changed */
export function invalidateDispatch<M extends MessageCore>(caches: ClientCaches<M>, type: string, body: unknown) {
    const { cache, resources, channelCache, userCache, voiceStates } = caches
    const userKinds = configuredUserKinds(userCache)
    const value = record(body) ? body : undefined
    if (memberDecoratedDispatches.has(type)) {
        if (type === "MESSAGE_REACTION_ADD_MANY") evictRejectedReactionBatchMembers(resources, value)
        else resources?.evictRejectedMember(type, value)
    }
    if (type.startsWith("MESSAGE_")) {
        invalidateMessageDispatch(caches, type, value)
        return
    }
    if (feedsNoCache(type)) return
    if (type === "USER_UPDATE") {
        if (userKinds.users) userCache.invalidate("users")
        if (userKinds.directMessages) userCache.invalidate("directMessages")
        return
    }
    if (type.startsWith("THREAD_")) {
        invalidateThreadDispatch(caches, type, value)
        return
    }
    if (type === "GUILD_MEMBER_UPDATE") {
        if (userKinds.users) {
            const userId = value && record(value.user) && identifier(value.user.id) ? value.user.id : undefined
            userCache.invalidate("users", userId)
        }
        if (userKinds.directMessages) userCache.invalidate("directMessages")
    }
    const guildId =
        value && identifier(value.guild_id)
            ? value.guild_id
            : value && type.startsWith("GUILD_") && identifier(value.id)
              ? value.id
              : undefined
    if (type === "VOICE_STATE_UPDATE" || type === "STAGE_VOICE_STATES_SYNC") {
        if (value && identifier(value.guild_id)) voiceStates?.clearGuild(value.guild_id)
        else if (type === "VOICE_STATE_UPDATE" && value && value.guild_id === null) {
            if (identifier(value.channel_id)) voiceStates?.clearChannel(null, value.channel_id)
            else voiceStates?.clearDm()
        } else voiceStates?.gap()
        return
    }
    if (type.startsWith("CALL_")) {
        if (value && identifier(value.channel_id)) voiceStates?.clearChannel(null, value.channel_id)
        else voiceStates?.clearDm()
        return
    }
    if (guildId !== undefined) {
        const affects = (candidate: string | null | undefined) => candidate === undefined || candidate === guildId
        cache?.gap(affects)
        resources?.gap(affects)
        channelCache?.gap(affects)
        voiceStates?.clearGuild(guildId)
        return
    }
    if (type.startsWith("CHANNEL_")) {
        if (userKinds.directMessages) userCache.invalidate("directMessages")
        // Without a usable guild ID the affected guild is unknown, and a category change can reorder its siblings,
        // so the channel cache is cleared entirely
        channelCache?.gap()
        if (value && identifier(value.id)) {
            cache?.deleteChannel(value.id)
            if (type === "CHANNEL_DELETE") voiceStates?.deleteChannel(value.id)
        } else {
            cache?.gap()
            if (type === "CHANNEL_DELETE") voiceStates?.gap()
        }
        return
    }
    clearCaches(caches)
}

/** Apply every acting member attached to a MESSAGE_REACTION_ADD_MANY batch, returning whether any entry was skipped */
function applyReactionBatchMembers(resources: GuildCache | undefined, value: unknown): boolean {
    if (!resources || !record(value) || !identifier(value.guild_id) || !Array.isArray(value.reactions)) return false
    let skipped = false
    for (const item of value.reactions) {
        if (
            record(item) &&
            identifier(item.user_id) &&
            item.member !== undefined &&
            item.member !== null &&
            resources.decoratedEvent("MESSAGE_REACTION_ADD", {
                guild_id: value.guild_id,
                user_id: item.user_id,
                member: item.member,
            })
        )
            skipped = true
    }
    return skipped
}

/** Clear cached members that a rejected MESSAGE_REACTION_ADD_MANY dispatch could have updated */
function evictRejectedReactionBatchMembers(
    resources: GuildCache | undefined,
    value: Record<string, unknown> | undefined,
) {
    if (!resources || !value) return
    if (!Array.isArray(value.reactions)) {
        if (value.guild_id !== undefined)
            resources.evictRejectedMember("MESSAGE_REACTION_ADD", { guild_id: value.guild_id, member: {} })
        return
    }
    for (const item of value.reactions) {
        if (record(item)) {
            if (item.member !== undefined && item.member !== null)
                resources.evictRejectedMember("MESSAGE_REACTION_ADD", {
                    guild_id: value.guild_id,
                    user_id: item.user_id,
                    member: item.member,
                })
        } else if (value.guild_id !== undefined)
            resources.evictRejectedMember("MESSAGE_REACTION_ADD", { guild_id: value.guild_id, member: {} })
    }
}

/** Clear cached messages that a skipped message dispatch could have changed */
function invalidateMessageDispatch<M extends MessageCore>(
    caches: ClientCaches<M>,
    type: string,
    value: Record<string, unknown> | undefined,
) {
    const { cache } = caches
    // Reactions never change cached message snapshots
    if (type.startsWith("MESSAGE_REACTION")) return
    if (value && identifier(value.channel_id)) {
        if (identifier(value.id)) cache?.delete({ id: value.id, channelId: value.channel_id })
        else cache?.deleteChannel(value.channel_id)
    } else if (value && identifier(value.id)) {
        // Without a usable channel the message can still be found by its ID, which is the cache key
        cache?.deleteId(value.id)
    } else if (value && identifier(value.guild_id)) {
        const guildId = value.guild_id
        cache?.gap((candidate) => candidate === undefined || candidate === guildId)
    } else cache?.gap()
}

/** Whether a dispatch type changes nothing that any cache holds */
function feedsNoCache(type: string): boolean {
    return (
        type === "TYPING_START" ||
        type.startsWith("PRESENCE_UPDATE") ||
        type.startsWith("INVITE_") ||
        type === "WEBHOOKS_UPDATE" ||
        type === "VOICE_SERVER_UPDATE" ||
        type === "VOICE_SIGNAL" ||
        type === "VOICE_JOIN_QUEUED" ||
        type === "FORUM_UNREADS" ||
        type === "STAGE_INSTANCE_CREATE" ||
        type === "STAGE_INSTANCE_UPDATE" ||
        type === "STAGE_INSTANCE_DELETE" ||
        type === "STAGE_COUNTS_UPDATE" ||
        type === "GUILD_AUDIT_LOG_ENTRY_CREATE" ||
        type === "GUILD_HEALTH_UPDATE" ||
        type === "GUILD_MEMBER_LIST_UPDATE" ||
        type === "THREAD_MEMBER_LIST_UPDATE" ||
        type === "STAGE_AUDIENCE_LIST_UPDATE" ||
        type === "RATE_LIMITED" ||
        type === "ENTRANCE_SOUND_PLAY" ||
        type === "VOICE_CHANNEL_EFFECT_SEND" ||
        type.startsWith("GUILD_SOUNDBOARD_")
    )
}

/**
 * Clear what a skipped thread dispatch could have changed: Only cached threads, and for a deletion also the thread's
 * messages. THREAD_LIST_SYNC names its guild in guild_id, and each other type also names its thread in id
 */
function invalidateThreadDispatch<M extends MessageCore>(
    caches: ClientCaches<M>,
    type: string,
    value: Record<string, unknown> | undefined,
) {
    const { cache, channelCache } = caches
    const guildId = value && identifier(value.guild_id) ? value.guild_id : undefined
    const threadId = type !== "THREAD_LIST_SYNC" && value && identifier(value.id) ? value.id : undefined
    const affects =
        guildId === undefined
            ? undefined
            : (candidate: string | null | undefined) => candidate === undefined || candidate === guildId
    if (threadId !== undefined) channelCache?.evictThread(threadId, guildId)
    else channelCache?.gap(affects)
    if (type !== "THREAD_DELETE") return
    if (threadId !== undefined) cache?.deleteChannel(threadId)
    else cache?.gap(affects)
}
