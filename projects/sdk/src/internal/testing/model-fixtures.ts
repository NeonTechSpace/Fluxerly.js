/**
 * Decoded SDK model fixture builders for unit tests: Frozen camelCase objects matching the public TypeScript
 * interfaces of User, Guild, GuildChannel, GuildThreadChannel, GuildRole, GuildMember, Message and GuildVoiceState.
 * Invariant: Zero Node.js, Effect or Buffer imports so browser bundles, TestWorld and both testing entry points share
 * the exact same lightweight model builders without type casts.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import type {
    ChannelType,
    GuildChannel,
    GuildPublicThreadChannel,
    GuildTextChannel,
    GuildThreadChannel,
} from "../../channels.js"
import type { GuildVoiceState } from "../../events.js"
import type { Guild, GuildMember, GuildRole } from "../../guilds.js"
import type { Message } from "../../messages.js"
import type { User } from "../../users.js"

/**
 * Shared deterministic snowflake identity source backing a set of decoded model fixtures
 *
 * @category Testing
 */
export interface ModelFixtureIds {
    /** Default guild ID for guild, channel, thread, role, member, message and voice state models */
    readonly guild: string
    /** Default text channel ID for channel, thread, message and voice state models */
    readonly channel: string
    /** Default human account ID for user, member, message author and voice state models */
    readonly user: string
    /** Default bot account ID */
    readonly bot: string
}

/**
 * A set of typed decoded SDK model builders sharing one deterministic snowflake ID sequence.
 * Every builder returns a frozen SDK model object matching the public camelCase interfaces so unit tests can construct
 * realistic inputs with partial overrides and without type casts
 *
 * @category Testing
 */
export interface ModelFixtures {
    /** Default community, channel, human account and bot account IDs shared across builders */
    readonly ids: ModelFixtureIds
    /** Return the next unused snowflake ID from this set's sequence. Each call returns a new, larger ID */
    nextId(): string
    /** Build a decoded public User model, by default the default human account */
    user(overrides?: Partial<User>): User
    /** Build a decoded bot User model, by default the test bot account */
    botUser(overrides?: Partial<User>): User
    /** Build a decoded Guild model, by default owned by the default human account */
    guild(overrides?: Partial<Guild>): Guild
    /** Build a decoded GuildTextChannel model in the default community */
    channel(
        overrides?: Partial<Omit<GuildTextChannel, "type">> & { readonly type?: typeof ChannelType.Text },
    ): GuildTextChannel
    /** Build a decoded GuildChannel model narrowed to the supplied channel type */
    channel<T extends GuildChannel>(overrides: Partial<T> & { readonly type: T["type"] }): T
    /** Build a decoded GuildPublicThreadChannel model with a new ID in the default channel */
    thread(
        overrides?: Partial<Omit<GuildPublicThreadChannel, "type">> & {
            readonly type?: typeof ChannelType.PublicThread
        },
    ): GuildPublicThreadChannel
    /** Build a decoded GuildThreadChannel model narrowed to the supplied thread type */
    thread<T extends GuildThreadChannel>(overrides: Partial<T> & { readonly type: T["type"] }): T
    /** Build a decoded GuildRole model with a new ID in the default community */
    role(overrides?: Partial<GuildRole>): GuildRole
    /** Build a decoded GuildMember model in the default community */
    member(overrides?: Partial<GuildMember>): GuildMember
    /** Build a decoded Message model with a new ID in the default channel and community */
    message(overrides?: Partial<Message>): Message
    /** Build a decoded GuildVoiceState model in the default channel and community */
    voiceState(overrides?: Partial<GuildVoiceState>): GuildVoiceState
}

function validateModelOverrides(overrides: unknown): void {
    if (overrides !== undefined && (typeof overrides !== "object" || overrides === null || Array.isArray(overrides)))
        throw new TypeError("Model fixture overrides must be a plain object")
}

function mergeModel<T extends object>(defaults: T, overrides: Partial<T> | undefined): T {
    validateModelOverrides(overrides)
    if (overrides === undefined) return Object.freeze(defaults)
    return Object.freeze({ ...defaults, ...overrides })
}

/** Build a frozen {@link ModelFixtures} namespace backed by a fixture ID sequence and timestamp */
export function buildModelFixtures(source: {
    readonly ids: ModelFixtureIds
    readonly nextId: () => string
    readonly timestamp: string
}): ModelFixtures {
    const { ids, nextId, timestamp } = source

    const user = (overrides?: Partial<User>): User =>
        mergeModel<User>(
            {
                id: ids.user,
                username: "fixture-user",
                discriminator: "0001",
                displayName: null,
                avatar: null,
                avatarColor: null,
                isBot: false,
                isSystem: false,
                flags: 0,
            },
            overrides,
        )

    const botUser = (overrides?: Partial<User>): User =>
        mergeModel<User>(
            {
                id: ids.bot,
                username: "fixture-bot",
                discriminator: "0000",
                displayName: null,
                avatar: null,
                avatarColor: null,
                isBot: true,
                isSystem: false,
                flags: 0,
            },
            overrides,
        )

    const guild = (overrides?: Partial<Guild>): Guild =>
        mergeModel<Guild>(
            {
                id: ids.guild,
                name: "Fixture Guild",
                ownerId: ids.user,
                features: Object.freeze([]),
                icon: null,
                banner: null,
                splash: null,
                embedSplash: null,
                splashCardAlignment: 0,
                systemChannelId: ids.channel,
                systemChannelFlags: 0,
                rulesChannelId: null,
                vanityUrlCode: null,
                afkChannelId: null,
                afkTimeoutSeconds: 300,
                maxStageVideoChannelUsers: 300,
                defaultMessageNotifications: 0,
                verificationLevel: 0,
                mfaLevel: 0,
                nsfw: false,
                nsfwLevel: 0,
                contentWarningLevel: 0,
                contentWarningText: null,
                explicitContentFilter: 0,
                disabledOperations: 0,
            },
            overrides,
        )

    function channel(
        overrides?: Partial<Omit<GuildTextChannel, "type">> & { readonly type?: typeof ChannelType.Text },
    ): GuildTextChannel
    function channel<T extends GuildChannel>(overrides: Partial<T> & { readonly type: T["type"] }): T
    function channel(overrides?: Partial<GuildChannel>): GuildChannel {
        const base: GuildTextChannel = {
            id: ids.channel,
            guildId: ids.guild,
            type: 0,
            name: "general",
            topic: null,
            position: 0,
            parentId: null,
            nsfw: false,
            rateLimitPerUser: 0,
            lastMessageId: null,
            lastPinTimestamp: null,
            permissionOverwrites: Object.freeze([]),
        }
        return mergeModel(base as GuildChannel, overrides)
    }

    const resolveId = (overrides: { readonly id?: string | undefined } | undefined): string => {
        validateModelOverrides(overrides)
        return overrides !== undefined && Object.hasOwn(overrides, "id") ? (overrides.id as string) : nextId()
    }

    function thread(
        overrides?: Partial<Omit<GuildPublicThreadChannel, "type">> & {
            readonly type?: typeof ChannelType.PublicThread
        },
    ): GuildPublicThreadChannel
    function thread<T extends GuildThreadChannel>(overrides: Partial<T> & { readonly type: T["type"] }): T
    function thread(overrides?: Partial<GuildThreadChannel>): GuildThreadChannel {
        const id = resolveId(overrides)
        const isPrivate = overrides?.type === 12
        const base: GuildThreadChannel = isPrivate
            ? {
                  id,
                  guildId: ids.guild,
                  type: 12,
                  parentId: ids.channel,
                  ownerId: ids.user,
                  name: "fixture-thread",
                  archived: false,
                  locked: false,
                  invitable: true,
                  autoArchiveMinutes: 4320,
                  archiveTimestamp: timestamp,
                  createdAt: timestamp,
                  lastMessageId: null,
                  lastPinTimestamp: null,
                  rateLimitPerUser: 0,
                  flags: 0,
                  messageCount: 0,
                  totalMessageSent: 0,
                  memberCount: 1,
              }
            : {
                  id,
                  guildId: ids.guild,
                  type: 11,
                  parentId: ids.channel,
                  ownerId: ids.user,
                  name: "fixture-thread",
                  archived: false,
                  locked: false,
                  autoArchiveMinutes: 4320,
                  archiveTimestamp: timestamp,
                  createdAt: timestamp,
                  lastMessageId: null,
                  lastPinTimestamp: null,
                  rateLimitPerUser: 0,
                  flags: 0,
                  messageCount: 0,
                  totalMessageSent: 0,
                  memberCount: 1,
              }
        return mergeModel(base as GuildThreadChannel, overrides)
    }

    const role = (overrides?: Partial<GuildRole>): GuildRole =>
        mergeModel<GuildRole>(
            {
                guildId: ids.guild,
                id: resolveId(overrides),
                name: "fixture-role",
                color: 0,
                position: 1,
                hoistPosition: null,
                permissions: 0n,
                hoist: false,
                mentionable: false,
                managed: false,
                icon: null,
                unicodeEmoji: null,
            },
            overrides,
        )

    const member = (overrides?: Partial<GuildMember>): GuildMember => {
        const account = overrides?.user ?? user()
        return mergeModel<GuildMember>(
            {
                guildId: ids.guild,
                userId: account.id,
                username: account.username,
                isBot: account.isBot,
                user: account,
                roleIds: Object.freeze([]),
                joinedAt: timestamp,
                nickname: null,
                avatar: null,
                banner: null,
                accentColor: null,
                isMuted: false,
                isDeafened: false,
                communicationDisabledUntil: null,
            },
            overrides,
        )
    }

    const message = (overrides?: Partial<Message>): Message => {
        const id = resolveId(overrides)
        const defaultAuthor = user()
        return mergeModel<Message>(
            {
                id,
                channelId: ids.channel,
                guildId: ids.guild,
                author: defaultAuthor,
                type: 0,
                flags: 0,
                content: "fixture message",
                createdAt: timestamp,
                editedAt: null,
                pinned: false,
                mentionedEveryone: false,
                tts: false,
                mentions: Object.freeze([]),
                mentionRoleIds: Object.freeze([]),
                embeds: Object.freeze([]),
                attachments: Object.freeze([]),
                stickers: Object.freeze([]),
            },
            overrides,
        )
    }

    const voiceState = (overrides?: Partial<GuildVoiceState>): GuildVoiceState =>
        mergeModel<GuildVoiceState>(
            {
                guildId: ids.guild,
                channelId: ids.channel,
                userId: ids.user,
                connectionId: "fixture-voice-connection",
                sessionId: "fixture-voice-session",
                isMuted: false,
                isDeafened: false,
                isSelfMuted: false,
                isSelfDeafened: false,
                isMobile: false,
                isSuppressed: false,
                requestToSpeakTimestamp: null,
                isSelfVideoOn: false,
                isSelfStreaming: false,
                isE2eeCapable: false,
                isPeerToPeer: false,
                isFluxerVoice: false,
                version: 0,
                viewerStreamKeys: Object.freeze([]),
            },
            overrides,
        )

    return Object.freeze({
        ids,
        nextId,
        user,
        botUser,
        guild,
        channel,
        thread,
        role,
        member,
        message,
        voiceState,
    })
}
