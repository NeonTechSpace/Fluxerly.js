/**
 * Operation table: The single definition of every client namespace member shared by the default and Effect APIs.
 * Each entry names its kind and the shared Effect it runs, and the [default](/projects/sdk/src/internal/binding/default.ts)
 * and [native](/projects/sdk/src/internal/binding/native.ts) binders adapt it by kind.
 * Invariant: Both APIs run the same Effect for a member, the default operation ID is the table key unless an entry names
 * an existing Operation, and public member types stay in the hand-written interfaces under src/api/.
 * Implements [SDK contracts: Public API model](/docs/SDK-CONTRACTS.md#public-api-model)
 */
import type { SelfAssignableRoleSectionInput, SelfAssignableRoleChanges, SelfAssignableRolePreview } from "#sdk/guilds"
import { previewSelfAssignableRoles, applySelfAssignableRoles } from "#sdk/internal/role-menu"
import { selfRole, setSelfAssignableRoles } from "#sdk/internal/self-roles"
import type { PollVotersQuery } from "#sdk/messages"
import type * as Effect from "effect/Effect"
import type { Operation } from "#sdk/errors"
import type { MessageBuilder } from "#sdk/builders"
import type {
    EditMessageInput,
    ForwardMessageInput,
    MessageCore,
    MessageHistoryQuery,
    MessageInput,
    MessageReference,
    OwnMessageDeletionOptions,
    ReplyInput,
} from "#sdk/messages"
import type { MessageSearchContext, MessageSearchIterationLimits, MessageSearchQuery } from "#sdk/message-search"
import type { MessagePinsQuery } from "#sdk/pins"
import type { ReactionEmojiInput, ReactionRequestOptions, ReactionUsersQuery } from "#sdk/reactions"
import type { MessageCleanupOptions, MessageCleanupPlan, MessageCleanupSelection } from "#sdk/message-cleanup"
import { cleanup, previewCleanup } from "#sdk/internal/message-cleanup"
import { configureLogging } from "#sdk/internal/logging"
import type { LogLevelSettings } from "#sdk/logging"
import { confirm } from "#sdk/internal/reaction-confirm"
import type { ChannelConfirmOptions } from "#sdk/reaction-confirm"
import { paginate } from "#sdk/internal/reaction-pages"
import type { ChannelPaginateOptions, PageInput } from "#sdk/reaction-pages"
import { searchMessagePagination } from "#sdk/internal/message-search-workflow"
import type {
    BanInput,
    GuildEdit,
    GuildLeaveOptions,
    GuildListQuery,
    CanManageOptions,
    GuildMember,
    MemberEdit,
    MemberProfileEdit,
    MemberQuery,
    MemberReference,
    RoleCreate,
    RoleEdit,
    RoleHoistPosition,
    RolePosition,
    RoleReference,
    TimeoutOptions,
    TimeoutStateOptions,
    VoiceConnectionReference,
    VoiceDeafenInput,
    VoiceMuteInput,
} from "#sdk/guilds"
import type { DiscoveryApplicationEdit, DiscoveryApplicationInput, DiscoverySearchQuery } from "#sdk/discovery"
import type { ForumUnreadsRequest, GuildSubscriptionsInput } from "#sdk/gateway"
import type { PresenceInput } from "#sdk/presence"
import type {
    SelfVoiceStateUpdate,
    StageInstanceCreate,
    StageInstanceDeleteOptions,
    StageInstanceEdit,
    UserVoiceStateUpdate,
} from "#sdk/stages"
import type { VoiceDisconnectAllOptions, VoiceJoinInput, VoiceJoinWaitOptions, VoiceStateUpdateInput } from "#sdk/voice"
import type { DirectMessageCloseOptions, DirectMessageGroupEdit, UserProfileQuery, UserTagCheckInput } from "#sdk/users"
import type { WebhookCreate, WebhookEdit } from "#sdk/webhooks"
import type {
    EmojiCreate,
    EmojiEdit,
    ExpressionDeleteOptions,
    ExpressionReference,
    StickerCreate,
    StickerEdit,
} from "#sdk/expressions"
import type {
    SoundboardPlayTarget,
    SoundboardSoundCreate,
    SoundboardSoundEdit,
    SoundboardSoundReference,
} from "#sdk/soundboard"
import type { AuditLogIterationQuery, AuditLogQuery } from "#sdk/audit-logs"
import type { InviteCreate } from "#sdk/invites"
import type {
    GuildIterationQuery,
    HistoryIterationQuery,
    PaginationError,
    PinIterationQuery,
    UserIterationQuery,
} from "#sdk/pagination"
import type {
    ChannelCreate,
    ChannelDeleteOptions,
    ChannelEdit,
    ChannelFollowInput,
    ChannelPosition,
    ForumTagInput,
    PermissionOverwrite,
} from "#sdk/channels"
import type {
    ArchivedThreadQuery,
    ForumPostCreate,
    ThreadCreate,
    ThreadEdit,
    ThreadFromMessageCreate,
    ThreadMemberIterationQuery,
    ArchivedThreadIterationQuery,
    ThreadMemberPageQuery,
    ThreadMemberQuery,
    ThreadSearchQuery,
} from "#sdk/threads"
import type { MemberSearchIterationLimits, MemberSearchQuery } from "#sdk/member-search"
import type { ExperimentFetchOptions, InstanceBadgeQuery } from "#sdk/instance"
import { instanceBadges } from "#sdk/internal/instance-badges"
import { instanceExperiments } from "#sdk/internal/instance-experiments"
import { giftFetch } from "#sdk/internal/gifts"
import {
    soundCreate,
    soundDefaults,
    soundDelete,
    soundEdit,
    soundFetch,
    soundList,
    soundPlay,
    soundSource,
} from "#sdk/internal/soundboard"
import type { PermissionFetchOptions, PermissionInput, PermissionTarget, RolePermissionInput } from "#sdk/permissions"
import type { Attachment, AttachmentDownloadOptions } from "#sdk/attachments"
import type { ClientOwner } from "#sdk/internal/client"
import {
    auditLogPagination,
    guildPagination,
    historyPagination,
    memberPagination,
    pinPagination,
    reactionUserPagination,
    threadMemberPagination,
    archivedThreadPagination,
    type Pagination,
} from "#sdk/internal/pagination"
import { applicationCurrent, applicationPublic } from "#sdk/internal/application"
import { auditLogPage } from "#sdk/internal/audit-logs"
import {
    channelCreate,
    channelDelete,
    channelEdit,
    channelFetch,
    channelFollow,
    channelFollowerStats,
    channelList,
    channelReorder,
    forumTagCreate,
    forumTagDelete,
    forumTagEdit,
    permissionRemove,
    permissionSet,
} from "#sdk/internal/channels"
import {
    expressionBatch,
    expressionClone,
    expressionCreate,
    expressionDelete,
    expressionEdit,
    expressionList,
    expressionMetadata,
    expressionSource,
} from "#sdk/internal/expressions"
import {
    discoveryCategories,
    discoverySearch,
    discoveryStatus,
    discoveryWithdraw,
    discoveryWrite,
} from "#sdk/internal/guild-discovery"
import { guildList } from "#sdk/internal/guild-lifecycle"
import { guildEdit } from "#sdk/internal/guild-settings"
import {
    guildFetch,
    memberEdit,
    memberEditSelf,
    memberFetch,
    memberNicknameEdit,
    memberPage,
    memberRole,
    memberRolesSet,
    roleCreate,
    roleDelete,
    roleEdit,
    roleList,
    roleMemberCounts,
    roleReorder,
    roleResetHoistPositions,
    roleSetHoistPositions,
} from "#sdk/internal/guilds"
import { inviteCreate, inviteDelete, inviteFetch, inviteList } from "#sdk/internal/invites"
import {
    fetchThreadMember,
    fetchThreadMembers,
    fetchThreadPostData,
    threadActive,
    threadArchived,
    threadCreate,
    threadCreateFromMessage,
    threadEdit,
    threadMembership,
    threadPost,
    threadSearch,
} from "#sdk/internal/threads"
import { searchMemberPagination, searchMembers } from "#sdk/internal/member-search-workflow"
import {
    guildBan,
    guildBanFetch,
    guildBans,
    guildUnban,
    memberKick,
    memberTimeout,
    memberVoiceFlag,
    memberVoiceMove,
} from "#sdk/internal/moderation"
import {
    calculatePermissions,
    calculatePermissionsForRolesEffect,
    fetchChannelPermissions,
    fetchPermissions,
} from "#sdk/internal/permissions"
import { memberTimeoutState } from "#sdk/internal/timeout-state"
import { fetchCanManage, fetchCanManageRole } from "#sdk/internal/role-hierarchy-workflow"
import {
    directMessageClose,
    directMessageEdit,
    directMessageFetch,
    directMessageLatestMessages,
    directMessageList,
    directMessageOpen,
    directMessageOpenGroup,
    userCheckTag,
    userFetch,
    userFetchSelf,
    userProfile,
} from "#sdk/internal/users"
import {
    stageInstanceCreate,
    stageInstanceDelete,
    stageInstanceEdit,
    stageInstanceFetch,
    voiceStateFetchSelf,
    voiceStateFetchUser,
    voiceStateUpdateSelf,
    voiceStateUpdateUser,
} from "#sdk/internal/stages"
import { vanityUrlEdit, vanityUrlFetch } from "#sdk/internal/vanity-url"
import {
    webhookCreate,
    webhookDelete,
    webhookEdit,
    webhookFetch,
    webhookFetchCredentials,
    webhookList,
} from "#sdk/internal/webhooks"
import type {
    AuditedRequestOptions,
    AuthoritySnapshotInput,
    CanManageBothInput,
    PresenceSetOptions,
    RequestOptions,
} from "#sdk/client"

/** An asynchronous remote operation. The default API executes it with the options argument at optionsAt */
export interface OperationEntry<M extends MessageCore, Args extends readonly unknown[], A, E> {
    readonly kind: "op"
    readonly optionsAt: number
    readonly run: (owner: ClientOwner<M>, ...args: Args) => Effect.Effect<A, E>
}

/** A synchronous local command whose failure is a runtime outcome, such as a presence update, returned as Result by the default API */
export interface LookupEntry<M extends MessageCore, Args extends readonly unknown[], A, E> {
    readonly kind: "lookup"
    readonly run: (owner: ClientOwner<M>, ...args: Args) => Effect.Effect<A, E>
}

/**
 * A local cache lookup. The default API returns the value or undefined and throws for invalid input, and the native API
 * returns an Effect without an error channel whose misuse is a defect. A closing or closed client has no cache, so both
 * APIs read undefined instead of failing
 */
export interface GetEntry<M extends MessageCore, Args extends readonly unknown[], A, E> {
    readonly kind: "get"
    readonly run: (owner: ClientOwner<M>, ...args: Args) => Effect.Effect<A, E>
}

/** A pure local calculation that both APIs return directly, throwing its error for invalid input */
export interface PureEntry<M extends MessageCore, Args extends readonly unknown[], A, E> {
    readonly kind: "pure"
    readonly run: (owner: ClientOwner<M>, ...args: Args) => Effect.Effect<A, E>
}

/** A paged traversal, iterated by the default API and streamed by the native API */
export interface PageEntry<M extends MessageCore, Args extends readonly unknown[], A, E> {
    readonly kind: "page"
    readonly optionsAt: number
    readonly run: (owner: ClientOwner<M>, ...args: Args) => Effect.Effect<Pagination<A, E>, PaginationError>
}

/** Identifiers for operation table members whose default and native adapters live in separate adapter tables */
export type CustomAdapterKey =
    | "instance.resolve"
    | "cache.entries"
    | "cache.clear"
    | "cache.delete"
    | "cache.onChange"
    | "cache.exportSnapshot"
    | "cache.importSnapshot"
    | "rest.request"
    | "rest.call"
    | "members.iterateChunks"
    | "attachments.stream"
    | "messages.ask"
    | "messages.collect"
    | "messages.collectReactions"
    | "messages.keepTyping"

/** A member whose two API styles need their own adapters, such as byte streams, collectors and callbacks */
export interface CustomEntry<M extends MessageCore, K extends CustomAdapterKey> {
    readonly kind: "custom"
    readonly adapter: K
    readonly _message?: (message: M) => M
}

/** Any table entry, as the binders read it */
export type BindableEntry<M extends MessageCore> =
    | OperationEntry<M, readonly unknown[], unknown, unknown>
    | LookupEntry<M, readonly unknown[], unknown, unknown>
    | GetEntry<M, readonly unknown[], unknown, unknown>
    | PureEntry<M, readonly unknown[], unknown, unknown>
    | PageEntry<M, readonly unknown[], unknown, unknown>
    | CustomEntry<M, CustomAdapterKey>

type EntryId<NS extends string, K extends string, E> = E extends { readonly kind: "custom" }
    ? Operation
    : E extends { readonly id: infer I }
      ? I
      : `${NS}.${K}`

// Each default operation ID must be an existing Operation, so SdkDefect attribution stays stable
type CheckedTable<T> = {
    readonly [NS in keyof T & string]: {
        readonly [K in keyof T[NS] & string]: EntryId<NS, K, T[NS][K]> extends Operation
            ? T[NS][K]
            : { readonly unknownOperationId: `${NS}.${K}` }
    }
}

const checked = <T>(table: T & CheckedTable<T>): T => table

/** Keep an operation ID that differs from the table key, such as the message operations' unqualified IDs */
const named = <const I extends Operation, E>(id: I, entry: E): E & { readonly id: I } => Object.freeze({ ...entry, id })

function defineOperations<M extends MessageCore>() {
    type Owner = ClientOwner<M>
    const op = <Args extends readonly unknown[], A, E>(
        optionsAt: number,
        run: (owner: Owner, ...args: Args) => Effect.Effect<A, E>,
    ): OperationEntry<M, Args, A, E> => Object.freeze({ kind: "op", optionsAt, run })
    const lookup = <Args extends readonly unknown[], A, E>(
        run: (owner: Owner, ...args: Args) => Effect.Effect<A, E>,
    ): LookupEntry<M, Args, A, E> => Object.freeze({ kind: "lookup", run })
    const get = <Args extends readonly unknown[], A, E>(
        run: (owner: Owner, ...args: Args) => Effect.Effect<A, E>,
    ): GetEntry<M, Args, A, E> => Object.freeze({ kind: "get", run })
    const pure = <Args extends readonly unknown[], A, E>(
        run: (owner: Owner, ...args: Args) => Effect.Effect<A, E>,
    ): PureEntry<M, Args, A, E> => Object.freeze({ kind: "pure", run })
    const page = <Args extends readonly unknown[], A, E>(
        optionsAt: number,
        run: (owner: Owner, ...args: Args) => Effect.Effect<Pagination<A, E>, PaginationError>,
    ): PageEntry<M, Args, A, E> => Object.freeze({ kind: "page", optionsAt, run })
    const custom = <const K extends CustomAdapterKey>(adapter: K): CustomEntry<M, K> =>
        Object.freeze({ kind: "custom", adapter })
    return checked({
        instance: {
            resolve: custom("instance.resolve"),
            fetchBadges: op(1, (owner: Owner, query?: InstanceBadgeQuery, options?: RequestOptions) =>
                owner.guild("instance.fetchBadges", () => instanceBadges(query), options),
            ),
            fetchExperiments: op(0, (owner: Owner, options?: ExperimentFetchOptions) =>
                owner.guild("instance.fetchExperiments", () => instanceExperiments(options), options),
            ),
        },
        gifts: {
            fetch: op(1, (owner: Owner, code: string, options?: RequestOptions) =>
                owner.gift("gifts.fetch", () => giftFetch(code), options),
            ),
        },
        presence: {
            set: lookup((owner: Owner, input: PresenceInput, options?: PresenceSetOptions) =>
                owner.setPresence(input, options),
            ),
            setMembers: lookup((owner: Owner, guildId: string, memberIds: readonly string[]) =>
                owner.setPresenceMembers(guildId, memberIds),
            ),
        },
        cache: {
            entries: custom("cache.entries"),
            clear: custom("cache.clear"),
            delete: custom("cache.delete"),
            onChange: custom("cache.onChange"),
            exportSnapshot: custom("cache.exportSnapshot"),
            importSnapshot: custom("cache.importSnapshot"),
        },
        logging: {
            configure: pure((owner: Owner, settings: LogLevelSettings) => configureLogging(owner.logging, settings)),
        },
        rest: {
            // Generic in the response body and typed with each API's own request shape, so each API adapts it
            request: custom("rest.request"),
            // Typed by each API's generic route signature, which the adapters erase to the shared route request
            call: custom("rest.call"),
        },
        gateway: {
            fetchBot: op(0, (owner: Owner, options?: RequestOptions) => owner.gatewayBot(options)),
            // The default API passes its options as a fourth argument, which the public Effect member does not have
            send: op(3, (owner: Owner, shardId: number, opcode: number, data: unknown, ...options: readonly []) =>
                owner.gatewaySend(shardId, opcode, data, (options as readonly unknown[])[0]),
            ),
            requestForumUnreads: op(1, (owner: Owner, input: ForumUnreadsRequest, ...options: readonly []) =>
                owner.gatewayRequestForumUnreads(input, (options as readonly unknown[])[0], true),
            ),
            updateSubscriptions: op(
                1,
                (owner: Owner, subscriptions: GuildSubscriptionsInput, ...options: readonly []) =>
                    owner.gatewayUpdateSubscriptions(subscriptions, (options as readonly unknown[])[0], true),
            ),
            getReadyInfo: get((owner: Owner, shardId?: number) => owner.gatewayGetReadyInfo(shardId)),
            getSessionId: get((owner: Owner, shardId?: number) => owner.gatewayGetSessionId(shardId)),
        },
        voice: {
            // The default API passes OperationOptions as a second argument, which the public Effect member does not have
            join: op(1, (owner: Owner, input: VoiceJoinInput, ...options: readonly []) =>
                owner.voiceJoin(input, (options as readonly unknown[])[0]),
            ),
            joinAndWait: op(1, (owner: Owner, input: VoiceJoinInput, options?: VoiceJoinWaitOptions) =>
                owner.voiceJoinAndWait(input, options, true),
            ),
            leave: op(1, (owner: Owner, guildId: string, ...options: readonly []) =>
                owner.voiceLeave(guildId, (options as readonly unknown[])[0]),
            ),
            leaveCall: op(1, (owner: Owner, connectionId: string, ...options: readonly []) =>
                owner.voiceLeaveCall(connectionId, (options as readonly unknown[])[0]),
            ),
            disconnectAll: op(0, (owner: Owner, options?: VoiceDisconnectAllOptions) =>
                owner.voiceDisconnectAll(options, true),
            ),
            updateState: op(1, (owner: Owner, input: VoiceStateUpdateInput, ...options: readonly []) =>
                owner.voiceUpdateState(input, (options as readonly unknown[])[0]),
            ),
            getRegions: get((owner: Owner) => owner.voiceGetRegions()),
            getState: get((owner: Owner, guildId: string | null, connectionId: string) =>
                owner.voiceGetState(guildId, connectionId),
            ),
            getGuildStates: get((owner: Owner, guildId: string) => owner.voiceGetGuildStates(guildId)),
            getChannelStates: get((owner: Owner, guildId: string | null, channelId: string) =>
                owner.voiceGetChannelStates(guildId, channelId),
            ),
            getUserStates: get((owner: Owner, guildId: string | null, userId: string) =>
                owner.voiceGetUserStates(guildId, userId),
            ),
            isGuildSynced: named(
                "voice.getGuildStates",
                get((owner: Owner, guildId: string) => owner.voiceIsGuildSynced(guildId)),
            ),
            fetchSelfState: op(1, (owner: Owner, guildId: string, options?: RequestOptions) =>
                owner.guild("voice.fetchSelfState", () => voiceStateFetchSelf(guildId), options),
            ),
            fetchUserState: op(1, (owner: Owner, target: MemberReference, options?: RequestOptions) =>
                owner.guild("voice.fetchUserState", () => voiceStateFetchUser(target), options),
            ),
            updateSelfState: op(
                2,
                (owner: Owner, guildId: string, input: SelfVoiceStateUpdate, options?: RequestOptions) =>
                    owner.guild("voice.updateSelfState", () => voiceStateUpdateSelf(guildId, input), options),
            ),
            updateUserState: op(
                2,
                (owner: Owner, target: MemberReference, input: UserVoiceStateUpdate, options?: RequestOptions) =>
                    owner.guild("voice.updateUserState", () => voiceStateUpdateUser(target, input), options),
            ),
        },
        stages: {
            create: op(1, (owner: Owner, input: StageInstanceCreate, options?: AuditedRequestOptions) =>
                owner.channel("stages.create", () => stageInstanceCreate(input), options),
            ),
            fetch: op(1, (owner: Owner, channelId: string, options?: RequestOptions) =>
                owner.channel("stages.fetch", () => stageInstanceFetch(channelId), options),
            ),
            edit: op(2, (owner: Owner, channelId: string, input: StageInstanceEdit, options?: AuditedRequestOptions) =>
                owner.channel("stages.edit", () => stageInstanceEdit(channelId, input), options),
            ),
            delete: op(1, (owner: Owner, channelId: string, options?: StageInstanceDeleteOptions) =>
                owner.channel("stages.delete", () => stageInstanceDelete(channelId, options), options),
            ),
        },
        application: {
            fetch: op(0, (owner: Owner, options?: RequestOptions) =>
                owner.application("application.fetch", () => applicationCurrent(), options),
            ),
            fetchPublic: op(1, (owner: Owner, applicationId: string, options?: RequestOptions) =>
                owner.application("application.fetchPublic", () => applicationPublic(applicationId), options),
            ),
        },
        users: {
            get: get((owner: Owner, id: string) => owner.getUserResource("users", id)),
            getSelf: get((owner: Owner) => owner.getSelf()),
            fetch: op(1, (owner: Owner, id: string, options?: RequestOptions) =>
                owner.user("users.fetch", () => userFetch(id), options),
            ),
            getOrFetch: op(1, (owner: Owner, id: string, options?: RequestOptions) =>
                owner.getOrFetchUser(id, options),
            ),
            fetchSelf: op(0, (owner: Owner, options?: RequestOptions) =>
                owner.user("users.fetchSelf", () => userFetchSelf(), options),
            ),
            getOrFetchSelf: named(
                "users.fetchSelf",
                op(0, (owner: Owner, options?: RequestOptions) => owner.getOrFetchSelfUser(options)),
            ),
            fetchProfile: op(2, (owner: Owner, id: string, query?: UserProfileQuery, options?: RequestOptions) =>
                owner.user("users.fetchProfile", () => userProfile(id, query), options),
            ),
            checkTag: op(1, (owner: Owner, input: UserTagCheckInput, options?: RequestOptions) =>
                owner.user("users.checkTag", () => userCheckTag(input), options),
            ),
        },
        directMessages: {
            send: op(
                2,
                (
                    owner: Owner,
                    userId: string,
                    input: ReplyInput | MessageBuilder<true> | string,
                    options?: RequestOptions,
                ) => owner.sendDirectMessage(userId, input, options),
            ),
            get: get((owner: Owner, id: string) => owner.getUserResource("directMessages", id)),
            open: op(1, (owner: Owner, userId: string, options?: RequestOptions) =>
                owner.user("directMessages.open", () => directMessageOpen(userId), options),
            ),
            openGroup: op(1, (owner: Owner, recipientIds: readonly string[], options?: RequestOptions) =>
                owner.user("directMessages.openGroup", () => directMessageOpenGroup(recipientIds), options),
            ),
            fetch: op(1, (owner: Owner, id: string, options?: RequestOptions) =>
                owner.user("directMessages.fetch", () => directMessageFetch(id), options),
            ),
            getOrFetch: op(1, (owner: Owner, id: string, options?: RequestOptions) =>
                owner.getOrFetchDirectMessage(id, options),
            ),
            fetchAll: op(0, (owner: Owner, options?: RequestOptions) =>
                owner.user("directMessages.fetchAll", () => directMessageList(), options),
            ),
            fetchLatestMessages: op(1, (owner: Owner, channelIds: readonly string[], options?: RequestOptions) =>
                owner.user(
                    "directMessages.fetchLatestMessages",
                    () => directMessageLatestMessages(channelIds, owner.decodeMessage),
                    options,
                ),
            ),
            editGroup: op(2, (owner: Owner, id: string, input: DirectMessageGroupEdit, options?: RequestOptions) =>
                owner.user("directMessages.editGroup", () => directMessageEdit(id, input), options),
            ),
            close: op(1, (owner: Owner, id: string, options?: DirectMessageCloseOptions) =>
                owner.user("directMessages.close", () => directMessageClose(id, undefined, options), options),
            ),
            removeRecipient: op(2, (owner: Owner, id: string, userId: string, options?: DirectMessageCloseOptions) =>
                owner.user("directMessages.removeRecipient", () => directMessageClose(id, userId, options), options),
            ),
        },
        webhooks: {
            create: op(2, (owner: Owner, channelId: string, input: WebhookCreate, options?: AuditedRequestOptions) =>
                owner.webhook("webhooks.create", () => webhookCreate(channelId, input, options), options),
            ),
            fetch: op(1, (owner: Owner, id: string, options?: RequestOptions) =>
                owner.webhook("webhooks.fetch", () => webhookFetch(id), options),
            ),
            fetchCredentials: op(1, (owner: Owner, id: string, options?: RequestOptions) =>
                owner.webhook("webhooks.fetchCredentials", () => webhookFetchCredentials(id), options),
            ),
            fetchForChannel: op(1, (owner: Owner, channelId: string, options?: RequestOptions) =>
                owner.webhook("webhooks.fetchForChannel", () => webhookList(channelId, "channels"), options),
            ),
            fetchForGuild: op(1, (owner: Owner, guildId: string, options?: RequestOptions) =>
                owner.webhook("webhooks.fetchForGuild", () => webhookList(guildId, "guilds"), options),
            ),
            edit: op(2, (owner: Owner, id: string, input: WebhookEdit, options?: AuditedRequestOptions) =>
                owner.webhook("webhooks.edit", () => webhookEdit(id, input, options), options),
            ),
            delete: op(1, (owner: Owner, id: string, options?: AuditedRequestOptions) =>
                owner.webhook("webhooks.delete", () => webhookDelete(id, options), options),
            ),
        },
        emojis: {
            get: get((owner: Owner, target: ExpressionReference) => owner.getResource("emojis", target)),
            fetchAll: op(1, (owner: Owner, guildId: string, options?: RequestOptions) =>
                owner.guild("emojis.fetchAll", () => expressionList("emojis", guildId), options),
            ),
            fetchMetadata: op(1, (owner: Owner, id: string, options?: RequestOptions) =>
                owner.guild("emojis.fetchMetadata", () => expressionMetadata("emojis", id), options),
            ),
            fetchSource: op(1, (owner: Owner, id: string, options?: RequestOptions) =>
                owner.guild("emojis.fetchSource", () => expressionSource("emojis", id), options),
            ),
            create: op(2, (owner: Owner, guildId: string, input: EmojiCreate, options?: AuditedRequestOptions) =>
                owner.guild("emojis.create", () => expressionCreate("emojis", guildId, input, options), options),
            ),
            createMany: op(
                2,
                (owner: Owner, guildId: string, input: readonly EmojiCreate[], options?: AuditedRequestOptions) =>
                    owner.guild("emojis.createMany", () => expressionBatch("emojis", guildId, input, options), options),
            ),
            clone: op(2, (owner: Owner, guildId: string, sourceId: string, options?: AuditedRequestOptions) =>
                owner.guild("emojis.clone", () => expressionClone("emojis", guildId, sourceId, options), options),
            ),
            edit: op(
                2,
                (owner: Owner, target: ExpressionReference, input: EmojiEdit, options?: AuditedRequestOptions) =>
                    owner.guild("emojis.edit", () => expressionEdit("emojis", target, input, options), options),
            ),
            delete: op(1, (owner: Owner, target: ExpressionReference, options?: ExpressionDeleteOptions) =>
                owner.guild("emojis.delete", () => expressionDelete("emojis", target, options), options),
            ),
        },
        stickers: {
            get: get((owner: Owner, target: ExpressionReference) => owner.getResource("stickers", target)),
            fetchAll: op(1, (owner: Owner, guildId: string, options?: RequestOptions) =>
                owner.guild("stickers.fetchAll", () => expressionList("stickers", guildId), options),
            ),
            fetchMetadata: op(1, (owner: Owner, id: string, options?: RequestOptions) =>
                owner.guild("stickers.fetchMetadata", () => expressionMetadata("stickers", id), options),
            ),
            fetchSource: op(1, (owner: Owner, id: string, options?: RequestOptions) =>
                owner.guild("stickers.fetchSource", () => expressionSource("stickers", id), options),
            ),
            create: op(2, (owner: Owner, guildId: string, input: StickerCreate, options?: AuditedRequestOptions) =>
                owner.guild("stickers.create", () => expressionCreate("stickers", guildId, input, options), options),
            ),
            createMany: op(
                2,
                (owner: Owner, guildId: string, input: readonly StickerCreate[], options?: AuditedRequestOptions) =>
                    owner.guild(
                        "stickers.createMany",
                        () => expressionBatch("stickers", guildId, input, options),
                        options,
                    ),
            ),
            clone: op(2, (owner: Owner, guildId: string, sourceId: string, options?: AuditedRequestOptions) =>
                owner.guild("stickers.clone", () => expressionClone("stickers", guildId, sourceId, options), options),
            ),
            edit: op(
                2,
                (owner: Owner, target: ExpressionReference, input: StickerEdit, options?: AuditedRequestOptions) =>
                    owner.guild("stickers.edit", () => expressionEdit("stickers", target, input, options), options),
            ),
            delete: op(1, (owner: Owner, target: ExpressionReference, options?: ExpressionDeleteOptions) =>
                owner.guild("stickers.delete", () => expressionDelete("stickers", target, options), options),
            ),
        },
        soundboard: {
            fetchDefaults: op(0, (owner: Owner, options?: RequestOptions) =>
                owner.guild("soundboard.fetchDefaults", () => soundDefaults(), options),
            ),
            fetchAll: op(1, (owner: Owner, guildId: string, options?: RequestOptions) =>
                owner.guild("soundboard.fetchAll", () => soundList(guildId), options),
            ),
            fetch: op(1, (owner: Owner, target: SoundboardSoundReference, options?: RequestOptions) =>
                owner.guild("soundboard.fetch", () => soundFetch(target), options),
            ),
            fetchSource: op(1, (owner: Owner, target: SoundboardSoundReference, options?: RequestOptions) =>
                owner.guild("soundboard.fetchSource", () => soundSource(target), options),
            ),
            create: op(
                2,
                (owner: Owner, guildId: string, input: SoundboardSoundCreate, options?: AuditedRequestOptions) =>
                    owner.guild("soundboard.create", () => soundCreate(guildId, input, options), options),
            ),
            edit: op(
                2,
                (
                    owner: Owner,
                    target: SoundboardSoundReference,
                    input: SoundboardSoundEdit,
                    options?: AuditedRequestOptions,
                ) => owner.guild("soundboard.edit", () => soundEdit(target, input, options), options),
            ),
            delete: op(1, (owner: Owner, target: SoundboardSoundReference, options?: AuditedRequestOptions) =>
                owner.guild("soundboard.delete", () => soundDelete(target, options), options),
            ),
            play: op(2, (owner: Owner, channelId: string, sound: SoundboardPlayTarget, options?: RequestOptions) =>
                owner.guild("soundboard.play", () => soundPlay(channelId, sound), options),
            ),
        },
        auditLogs: {
            fetchPage: op(2, (owner: Owner, guildId: string, query?: AuditLogQuery, options?: RequestOptions) =>
                owner.guild("auditLogs.fetchPage", () => auditLogPage(guildId, query), options),
            ),
            iterate: page(2, (owner: Owner, guildId: string, query: AuditLogIterationQuery, options?: RequestOptions) =>
                auditLogPagination(owner, guildId, query, options),
            ),
        },
        invites: {
            fetch: op(1, (owner: Owner, code: string, options?: RequestOptions) =>
                owner.guild("invites.fetch", () => inviteFetch(code), options),
            ),
            create: op(2, (owner: Owner, channelId: string, input?: InviteCreate, options?: AuditedRequestOptions) =>
                owner.guild("invites.create", () => inviteCreate(channelId, input, options), options),
            ),
            fetchForChannel: op(1, (owner: Owner, channelId: string, options?: RequestOptions) =>
                owner.guild("invites.fetchForChannel", () => inviteList("channels", channelId), options),
            ),
            fetchForGuild: op(1, (owner: Owner, guildId: string, options?: RequestOptions) =>
                owner.guild("invites.fetchForGuild", () => inviteList("guilds", guildId), options),
            ),
            delete: op(1, (owner: Owner, code: string, options?: AuditedRequestOptions) =>
                owner.guild("invites.delete", () => inviteDelete(code, options), options),
            ),
        },
        discovery: {
            search: op(1, (owner: Owner, query?: DiscoverySearchQuery, options?: RequestOptions) =>
                owner.guild("discovery.search", () => discoverySearch(query), options),
            ),
            fetchStatus: op(1, (owner: Owner, guildId: string, options?: RequestOptions) =>
                owner.guild("discovery.fetchStatus", () => discoveryStatus(guildId), options),
            ),
            fetchCategories: op(0, (owner: Owner, options?: RequestOptions) =>
                owner.guild("discovery.fetchCategories", discoveryCategories, options),
            ),
            apply: op(2, (owner: Owner, guildId: string, input: DiscoveryApplicationInput, options?: RequestOptions) =>
                owner.guild("discovery.apply", () => discoveryWrite(guildId, input), options),
            ),
            edit: op(2, (owner: Owner, guildId: string, input: DiscoveryApplicationEdit, options?: RequestOptions) =>
                owner.guild("discovery.edit", () => discoveryWrite(guildId, input, true), options),
            ),
            withdraw: op(1, (owner: Owner, guildId: string, options?: RequestOptions) =>
                owner.guild("discovery.withdraw", () => discoveryWithdraw(guildId), options),
            ),
        },
        guilds: {
            previewSelfAssignableRoles: op(
                2,
                (owner: Owner, guildId: string, changes: SelfAssignableRoleChanges, options?: RequestOptions) =>
                    previewSelfAssignableRoles(owner, guildId, changes, options),
            ),
            applySelfAssignableRoles: op(
                1,
                (owner: Owner, preview: SelfAssignableRolePreview, options?: AuditedRequestOptions) =>
                    applySelfAssignableRoles(owner, preview, options),
            ),
            setSelfAssignableRoles: op(
                2,
                (
                    owner: Owner,
                    guildId: string,
                    sections: readonly SelfAssignableRoleSectionInput[],
                    options?: AuditedRequestOptions,
                ) =>
                    owner.guild(
                        "guilds.setSelfAssignableRoles",
                        () => setSelfAssignableRoles(guildId, sections),
                        options,
                    ),
            ),
            fetchCounts: op(1, (owner: Owner, guildIds: readonly string[], options?: RequestOptions) =>
                owner.counts.fetchGuilds(guildIds, options),
            ),
            fetchPage: op(1, (owner: Owner, query?: GuildListQuery, options?: RequestOptions) =>
                owner.guild("guilds.fetchPage", () => guildList(query), options),
            ),
            iterate: page(1, (owner: Owner, query: GuildIterationQuery, options?: RequestOptions) =>
                guildPagination(owner, query, options),
            ),
            leave: op(1, (owner: Owner, guildId: string, options?: GuildLeaveOptions) =>
                owner.leaveGuild(guildId, options),
            ),
            deleteOwnMessages: op(1, (owner: Owner, guildId: string, options: OwnMessageDeletionOptions) =>
                owner.deleteOwnGuildMessages(guildId, options),
            ),
            fetchVanityUrl: op(1, (owner: Owner, guildId: string, options?: RequestOptions) =>
                owner.guild("guilds.fetchVanityUrl", () => vanityUrlFetch(guildId), options),
            ),
            editVanityUrl: op(
                2,
                (owner: Owner, guildId: string, code: string | null, options?: AuditedRequestOptions) =>
                    owner.guild("guilds.editVanityUrl", () => vanityUrlEdit(guildId, code, options), options),
            ),
            edit: op(2, (owner: Owner, guildId: string, input: GuildEdit, options?: AuditedRequestOptions) =>
                owner.guild("guilds.edit", () => guildEdit(guildId, input, options), options),
            ),
            get: get((owner: Owner, guildId: string) => owner.getResource("guilds", guildId)),
            fetch: op(1, (owner: Owner, guildId: string, options?: RequestOptions) =>
                owner.guild("guilds.fetch", () => guildFetch(guildId), options),
            ),
            getOrFetch: op(1, (owner: Owner, guildId: string, options?: RequestOptions) =>
                owner.getOrFetchGuild(guildId, options),
            ),
        },
        channels: {
            follow: op(
                2,
                (owner: Owner, channelId: string, input: ChannelFollowInput, options?: AuditedRequestOptions) =>
                    owner.channel("channels.follow", () => channelFollow(channelId, input), options),
            ),
            fetchFollowerStats: op(1, (owner: Owner, channelId: string, options?: RequestOptions) =>
                owner.channel("channels.fetchFollowerStats", () => channelFollowerStats(channelId), options),
            ),
            fetchMemberCounts: op(
                2,
                (owner: Owner, guildId: string, channelIds: readonly string[], options?: RequestOptions) =>
                    owner.counts.fetchChannels(guildId, channelIds, options),
            ),
            get: get((owner: Owner, channelId: string) => owner.getChannel(channelId)),
            getChildThreads: named(
                "channels.get",
                get((owner: Owner, parentId: string) => owner.getChildThreads(parentId)),
            ),
            fetch: op(1, (owner: Owner, channelId: string, options?: RequestOptions) =>
                owner.channel("channels.fetch", () => channelFetch(channelId), options),
            ),
            getOrFetch: op(1, (owner: Owner, channelId: string, options?: RequestOptions) =>
                owner.getOrFetchChannel(channelId, options),
            ),
            fetchAll: op(1, (owner: Owner, guildId: string, options?: RequestOptions) =>
                owner.channel("channels.fetchAll", () => channelList(guildId), options),
            ),
            getAllOrFetch: named(
                "channels.fetchAll",
                op(1, (owner: Owner, guildId: string, options?: RequestOptions) =>
                    owner.getAllOrFetchChannels(guildId, options),
                ),
            ),
            create: op(2, (owner: Owner, guildId: string, input: ChannelCreate, options?: AuditedRequestOptions) =>
                owner.channel("channels.create", () => channelCreate(guildId, input), options),
            ),
            edit: op(2, (owner: Owner, channelId: string, input: ChannelEdit, options?: AuditedRequestOptions) =>
                owner.channel("channels.edit", () => channelEdit(channelId, input), options),
            ),
            delete: op(1, (owner: Owner, channelId: string, options?: ChannelDeleteOptions) =>
                owner.channel("channels.delete", () => channelDelete(channelId, options), options),
            ),
            reorder: op(
                2,
                (
                    owner: Owner,
                    guildId: string,
                    positions: readonly ChannelPosition[],
                    options?: AuditedRequestOptions,
                ) => owner.channel("channels.reorder", () => channelReorder(guildId, positions), options),
            ),
            setPermissionOverwrite: op(
                2,
                (owner: Owner, channelId: string, input: PermissionOverwrite, options?: AuditedRequestOptions) =>
                    owner.channel("channels.setPermissionOverwrite", () => permissionSet(channelId, input), options),
            ),
            removePermissionOverwrite: op(
                2,
                (owner: Owner, channelId: string, targetId: string, options?: AuditedRequestOptions) =>
                    owner.channel(
                        "channels.removePermissionOverwrite",
                        () => permissionRemove(channelId, targetId),
                        options,
                    ),
            ),
            createForumTag: op(
                2,
                (owner: Owner, channelId: string, input: ForumTagInput, options?: AuditedRequestOptions) =>
                    owner.channel("channels.createForumTag", () => forumTagCreate(channelId, input), options),
            ),
            editForumTag: op(
                3,
                (
                    owner: Owner,
                    channelId: string,
                    tagId: string,
                    input: ForumTagInput,
                    options?: AuditedRequestOptions,
                ) => owner.channel("channels.editForumTag", () => forumTagEdit(channelId, tagId, input), options),
            ),
            deleteForumTag: op(2, (owner: Owner, channelId: string, tagId: string, options?: AuditedRequestOptions) =>
                owner.channel("channels.deleteForumTag", () => forumTagDelete(channelId, tagId), options),
            ),
        },
        members: {
            addSelfRole: op(2, (owner: Owner, guildId: string, roleId: string, options?: AuditedRequestOptions) =>
                owner.guild("members.addSelfRole", () => selfRole(guildId, roleId, true), options),
            ),
            removeSelfRole: op(2, (owner: Owner, guildId: string, roleId: string, options?: AuditedRequestOptions) =>
                owner.guild("members.removeSelfRole", () => selfRole(guildId, roleId, false), options),
            ),
            iterateChunks: custom("members.iterateChunks"),
            setRoles: op(
                2,
                (owner: Owner, member: MemberReference, roleIds: readonly string[], options?: AuditedRequestOptions) =>
                    owner.guild("members.setRoles", () => memberRolesSet(member, roleIds), options),
            ),
            search: op(2, (owner: Owner, guildId: string, filters?: MemberSearchQuery, options?: RequestOptions) =>
                searchMembers(owner, guildId, filters, options),
            ),
            iterateSearch: page(
                3,
                (
                    owner: Owner,
                    guildId: string,
                    filters: Omit<MemberSearchQuery, "limit"> & {
                        /** Use limits.pageSize instead of filters.limit when iterating member search results */
                        readonly limit?: never
                    },
                    limits: MemberSearchIterationLimits,
                    options?: RequestOptions,
                ) => searchMemberPagination(owner, guildId, filters, limits, options),
            ),
            edit: op(2, (owner: Owner, member: MemberReference, input: MemberEdit, options?: AuditedRequestOptions) =>
                owner.guild("members.edit", () => memberEdit(member, input), options),
            ),
            editSelf: op(
                2,
                (owner: Owner, guildId: string, input: MemberProfileEdit, options?: AuditedRequestOptions) =>
                    owner.guild("members.editSelf", () => memberEditSelf(guildId, input), options),
            ),
            setNickname: op(
                2,
                (owner: Owner, member: MemberReference, nickname: string | null, options?: AuditedRequestOptions) =>
                    owner.guild("members.setNickname", () => memberNicknameEdit(member, nickname), options),
            ),
            move: op(
                2,
                (owner: Owner, target: VoiceConnectionReference, channelId: string, options?: AuditedRequestOptions) =>
                    owner.guild("members.move", () => memberVoiceMove(target, channelId, options), options),
            ),
            disconnect: op(1, (owner: Owner, target: VoiceConnectionReference, options?: AuditedRequestOptions) =>
                owner.guild("members.disconnect", () => memberVoiceMove(target, null, options), options),
            ),
            setMute: op(
                2,
                (owner: Owner, target: MemberReference, input: VoiceMuteInput, options?: AuditedRequestOptions) =>
                    owner.guild("members.setMute", () => memberVoiceFlag(target, "mute", input, options), options),
            ),
            setDeaf: op(
                2,
                (owner: Owner, target: MemberReference, input: VoiceDeafenInput, options?: AuditedRequestOptions) =>
                    owner.guild("members.setDeaf", () => memberVoiceFlag(target, "deaf", input, options), options),
            ),
            timeout: op(2, (owner: Owner, target: MemberReference, durationMs: number, options?: TimeoutOptions) =>
                owner.guild(
                    "members.timeout",
                    () =>
                        memberTimeout(
                            target,
                            { durationMs, nowMs: owner.logical.clock.currentTimeMillisUnsafe() },
                            options,
                        ),
                    options,
                ),
            ),
            clearTimeout: op(1, (owner: Owner, target: MemberReference, options?: TimeoutOptions) =>
                owner.guild("members.clearTimeout", () => memberTimeout(target, null, options), options),
            ),
            timeoutState: pure(
                (
                    owner: Owner,
                    member: Pick<GuildMember, "communicationDisabledUntil">,
                    options?: TimeoutStateOptions,
                ) => memberTimeoutState(member, options, () => owner.logical.clock.currentTimeMillisUnsafe()),
            ),
            kick: op(1, (owner: Owner, target: MemberReference, options?: AuditedRequestOptions) =>
                owner.guild("members.kick", () => memberKick(target, options), options),
            ),
            ban: op(2, (owner: Owner, target: MemberReference, input?: BanInput, options?: AuditedRequestOptions) =>
                owner.guild("members.ban", () => guildBan(target, input, options), options),
            ),
            unban: op(1, (owner: Owner, target: MemberReference, options?: AuditedRequestOptions) =>
                owner.guild("members.unban", () => guildUnban(target, options), options),
            ),
            fetchBan: op(1, (owner: Owner, target: MemberReference, options?: RequestOptions) =>
                owner.guild("members.fetchBan", () => guildBanFetch(target), options),
            ),
            fetchBans: op(1, (owner: Owner, guildId: string, options?: RequestOptions) =>
                owner.guild("members.fetchBans", () => guildBans(guildId), options),
            ),
            iterate: page(2, (owner: Owner, guildId: string, query: UserIterationQuery, options?: RequestOptions) =>
                memberPagination(owner, guildId, query, options),
            ),
            get: get((owner: Owner, member: MemberReference) => owner.getResource("members", member)),
            getSelf: get((owner: Owner, guildId: string) => owner.getSelfMember(guildId)),
            fetch: op(1, (owner: Owner, member: MemberReference, options?: RequestOptions) =>
                owner.guild("members.fetch", () => memberFetch(member), options),
            ),
            getOrFetch: op(1, (owner: Owner, member: MemberReference, options?: RequestOptions) =>
                owner.getOrFetchMember(member, options),
            ),
            fetchSelf: op(1, (owner: Owner, guildId: string, options?: RequestOptions) =>
                owner.fetchSelfMember(guildId, options),
            ),
            getOrFetchSelf: named(
                "members.fetchSelf",
                op(1, (owner: Owner, guildId: string, options?: RequestOptions) =>
                    owner.getOrFetchSelfMember(guildId, options),
                ),
            ),
            fetchCanManage: op(1, (owner: Owner, target: MemberReference, options?: CanManageOptions) =>
                fetchCanManage(owner, target, options),
            ),
            fetchCanManageBoth: named(
                "members.fetchCanManage",
                op(1, (owner: Owner, input: CanManageBothInput, options?: RequestOptions) =>
                    owner.fetchCanManageBoth(input, options),
                ),
            ),
            fetchPage: op(2, (owner: Owner, guildId: string, query?: MemberQuery, options?: RequestOptions) =>
                owner.guild("members.fetchPage", () => memberPage(guildId, query), options),
            ),
            addRole: op(2, (owner: Owner, member: MemberReference, roleId: string, options?: AuditedRequestOptions) =>
                owner.guild("members.addRole", () => memberRole(member, roleId, true), options),
            ),
            removeRole: op(
                2,
                (owner: Owner, member: MemberReference, roleId: string, options?: AuditedRequestOptions) =>
                    owner.guild("members.removeRole", () => memberRole(member, roleId, false), options),
            ),
        },
        permissions: {
            calculate: pure((_owner: Owner, input: PermissionInput) => calculatePermissions(input)),
            calculateForRoles: pure((_owner: Owner, input: RolePermissionInput) =>
                calculatePermissionsForRolesEffect(input),
            ),
            fetch: op(1, (owner: Owner, target: PermissionTarget, options?: PermissionFetchOptions) =>
                fetchPermissions(owner, target, options),
            ),
            fetchChannels: op(1, (owner: Owner, target: MemberReference, options?: RequestOptions) =>
                fetchChannelPermissions(owner, target, options),
            ),
            fetchSnapshot: named(
                "permissions.fetch",
                op(1, (owner: Owner, input: AuthoritySnapshotInput, options?: RequestOptions) =>
                    owner.fetchPermissionSnapshot(input, options),
                ),
            ),
        },
        roles: {
            setHoistPositions: op(
                2,
                (
                    owner: Owner,
                    guildId: string,
                    positions: readonly RoleHoistPosition[],
                    options?: AuditedRequestOptions,
                ) => owner.guild("roles.setHoistPositions", () => roleSetHoistPositions(guildId, positions), options),
            ),
            resetHoistPositions: op(1, (owner: Owner, guildId: string, options?: AuditedRequestOptions) =>
                owner.guild("roles.resetHoistPositions", () => roleResetHoistPositions(guildId), options),
            ),
            get: get((owner: Owner, role: RoleReference) => owner.getResource("roles", role)),
            getAll: get((owner: Owner, guildId: string) => owner.getRoleList(guildId)),
            fetchAll: op(1, (owner: Owner, guildId: string, options?: RequestOptions) =>
                owner.guild("roles.fetchAll", () => roleList(guildId), options),
            ),
            fetchMemberCounts: op(1, (owner: Owner, guildId: string, options?: RequestOptions) =>
                owner.guild("roles.fetchMemberCounts", () => roleMemberCounts(guildId), options),
            ),
            getAllOrFetch: op(1, (owner: Owner, guildId: string, options?: RequestOptions) =>
                owner.getAllOrFetchRoles(guildId, options),
            ),
            fetchCanManage: op(1, (owner: Owner, role: RoleReference, options?: CanManageOptions) =>
                fetchCanManageRole(owner, role, options),
            ),
            create: op(2, (owner: Owner, guildId: string, input: RoleCreate, options?: AuditedRequestOptions) =>
                owner.guild("roles.create", () => roleCreate(guildId, input), options),
            ),
            edit: op(2, (owner: Owner, role: RoleReference, input: RoleEdit, options?: AuditedRequestOptions) =>
                owner.guild("roles.edit", () => roleEdit(role, input), options),
            ),
            delete: op(1, (owner: Owner, role: RoleReference, options?: AuditedRequestOptions) =>
                owner.guild("roles.delete", () => roleDelete(role), options),
            ),
            reorder: op(
                2,
                (owner: Owner, guildId: string, positions: readonly RolePosition[], options?: AuditedRequestOptions) =>
                    owner.guild("roles.reorder", () => roleReorder(guildId, positions), options),
            ),
        },
        threads: {
            create: op(2, (owner: Owner, channelId: string, input: ThreadCreate, options?: AuditedRequestOptions) =>
                owner.channel("threads.create", () => threadCreate(channelId, input), options),
            ),
            createFromMessage: op(
                2,
                (
                    owner: Owner,
                    message: MessageReference,
                    input: ThreadFromMessageCreate,
                    options?: AuditedRequestOptions,
                ) => owner.channel("threads.createFromMessage", () => threadCreateFromMessage(message, input), options),
            ),
            createPost: op(
                2,
                (owner: Owner, channelId: string, input: ForumPostCreate, options?: AuditedRequestOptions) =>
                    owner.channel(
                        "threads.createPost",
                        () => threadPost(channelId, input, owner.decodeMessage),
                        options,
                    ),
            ),
            edit: op(2, (owner: Owner, threadId: string, input: ThreadEdit, options?: AuditedRequestOptions) =>
                owner.channel("threads.edit", () => threadEdit(threadId, input), options),
            ),
            fetchActive: op(1, (owner: Owner, guildId: string, options?: RequestOptions) =>
                owner.channel("threads.fetchActive", () => threadActive(guildId), options),
            ),
            fetchArchived: op(
                2,
                (owner: Owner, channelId: string, query?: ArchivedThreadQuery, options?: RequestOptions) =>
                    owner.channel("threads.fetchArchived", () => threadArchived(channelId, query), options),
            ),
            search: op(2, (owner: Owner, channelId: string, query?: ThreadSearchQuery, options?: RequestOptions) =>
                owner.channel("threads.search", () => threadSearch(channelId, query, owner.decodeMessage), options),
            ),
            fetchPostData: op(
                2,
                (owner: Owner, channelId: string, threadIds: readonly string[], options?: RequestOptions) =>
                    fetchThreadPostData(owner, channelId, threadIds, options),
            ),
            join: op(1, (owner: Owner, threadId: string, options?: RequestOptions) =>
                owner.channel("threads.join", () => threadMembership(threadId, undefined, "PUT"), options),
            ),
            leave: op(1, (owner: Owner, threadId: string, options?: RequestOptions) =>
                owner.channel("threads.leave", () => threadMembership(threadId, undefined, "DELETE"), options),
            ),
            addMember: op(2, (owner: Owner, threadId: string, userId: string, options?: RequestOptions) =>
                owner.channel("threads.addMember", () => threadMembership(threadId, userId, "PUT"), options),
            ),
            removeMember: op(2, (owner: Owner, threadId: string, userId: string, options?: RequestOptions) =>
                owner.channel("threads.removeMember", () => threadMembership(threadId, userId, "DELETE"), options),
            ),
            fetchMember: op(
                3,
                (owner: Owner, threadId: string, userId: string, query?: ThreadMemberQuery, options?: RequestOptions) =>
                    fetchThreadMember(owner, threadId, userId, query, options),
            ),
            fetchMembers: op(
                2,
                (owner: Owner, threadId: string, query?: ThreadMemberPageQuery, options?: RequestOptions) =>
                    fetchThreadMembers(owner, threadId, query, options),
            ),
            iterateMembers: page(
                2,
                (owner: Owner, threadId: string, query: ThreadMemberIterationQuery, options?: RequestOptions) =>
                    threadMemberPagination(owner, threadId, query, options),
            ),
            iterateArchived: page(
                2,
                (owner: Owner, channelId: string, query: ArchivedThreadIterationQuery, options?: RequestOptions) =>
                    archivedThreadPagination(owner, channelId, query, options),
            ),
        },
        attachments: {
            refreshUrls: op(1, (owner: Owner, urls: readonly string[], options?: RequestOptions) =>
                owner.refreshAttachmentUrls(urls, options),
            ),
            download: op(1, (owner: Owner, attachment: Attachment, options: AttachmentDownloadOptions) =>
                owner.downloadAttachment(attachment, options),
            ),
            stream: custom("attachments.stream"),
        },
        messages: {
            endPoll: named(
                "endPoll",
                op(1, (owner: Owner, target: MessageReference, options?: RequestOptions) =>
                    owner.endPoll(target, options),
                ),
            ),
            fetchPollVoters: named(
                "fetchPollVoters",
                op(
                    3,
                    (
                        owner: Owner,
                        target: MessageReference,
                        answerId: number,
                        query?: PollVotersQuery,
                        options?: RequestOptions,
                    ) => owner.fetchPollVoters(target, answerId, query, options),
                ),
            ),
            publish: named(
                "publish",
                op(1, (owner: Owner, target: MessageReference, options?: RequestOptions) =>
                    owner.publish(target, options),
                ),
            ),
            fetchCrosspostSource: named(
                "fetchCrosspostSource",
                op(1, (owner: Owner, target: MessageReference, options?: RequestOptions) =>
                    owner.fetchCrosspostSource(target, options),
                ),
            ),
            iterateHistory: named(
                "iterateHistory",
                page(2, (owner: Owner, channelId: string, query: HistoryIterationQuery, options?: RequestOptions) =>
                    historyPagination(owner, channelId, query, options),
                ),
            ),
            search: named(
                "search",
                op(
                    2,
                    (
                        owner: Owner,
                        context: MessageSearchContext,
                        query?: MessageSearchQuery,
                        options?: RequestOptions,
                    ) => owner.searchMessages(context, query, options),
                ),
            ),
            iterateSearch: page(
                3,
                (
                    owner: Owner,
                    context: MessageSearchContext,
                    filters: Omit<MessageSearchQuery, "limit" | "page" | "cursor"> & {
                        /** Use limits.pageSize instead of filters.limit when iterating search results */
                        readonly limit?: never
                        /** Traversal manages page numbers automatically, so do not set filters.page */
                        readonly page?: never
                        /** Traversal manages search cursors automatically, so do not set filters.cursor */
                        readonly cursor?: never
                    },
                    limits: MessageSearchIterationLimits,
                    options?: RequestOptions,
                ) => searchMessagePagination(owner, context, filters, limits, options),
            ),
            iterateReactionUsers: named(
                "iterateReactionUsers",
                page(
                    3,
                    (
                        owner: Owner,
                        message: MessageReference,
                        emoji: ReactionEmojiInput,
                        query: UserIterationQuery,
                        options?: RequestOptions,
                    ) => reactionUserPagination(owner, message, emoji, query, options),
                ),
            ),
            iteratePins: named(
                "iteratePins",
                page(2, (owner: Owner, channelId: string, query: PinIterationQuery, options?: RequestOptions) =>
                    pinPagination(owner, channelId, query, options),
                ),
            ),
            removeUserReaction: named(
                "removeUserReaction",
                op(
                    3,
                    (
                        owner: Owner,
                        message: MessageReference,
                        emoji: ReactionEmojiInput,
                        userId: string,
                        options?: ReactionRequestOptions,
                    ) => owner.reaction("removeUserReaction", message, emoji, options, userId),
                ),
            ),
            clearReaction: named(
                "clearReaction",
                op(2, (owner: Owner, message: MessageReference, emoji: ReactionEmojiInput, options?: RequestOptions) =>
                    owner.reaction("clearReaction", message, emoji, options),
                ),
            ),
            clearReactions: named(
                "clearReactions",
                op(1, (owner: Owner, message: MessageReference, options?: RequestOptions) =>
                    owner.reaction("clearReactions", message, undefined, options),
                ),
            ),
            pin: named(
                "pin",
                op(1, (owner: Owner, message: MessageReference, options?: AuditedRequestOptions) =>
                    owner.pin("pin", message, options),
                ),
            ),
            unpin: named(
                "unpin",
                op(1, (owner: Owner, message: MessageReference, options?: AuditedRequestOptions) =>
                    owner.pin("unpin", message, options),
                ),
            ),
            fetchPins: named(
                "fetchPins",
                op(2, (owner: Owner, channelId: string, query?: MessagePinsQuery, options?: RequestOptions) =>
                    owner.fetchPins(channelId, query, options),
                ),
            ),
            fetchReactionUsers: named(
                "fetchReactionUsers",
                op(
                    3,
                    (
                        owner: Owner,
                        message: MessageReference,
                        emoji: ReactionEmojiInput,
                        query?: ReactionUsersQuery,
                        options?: RequestOptions,
                    ) => owner.fetchReactionUsers(message, emoji, query, options),
                ),
            ),
            fetchHasReaction: named(
                "fetchHasReaction",
                op(
                    3,
                    (
                        owner: Owner,
                        message: MessageReference,
                        emoji: ReactionEmojiInput,
                        userId: string,
                        options?: RequestOptions,
                    ) => owner.fetchHasReaction(message, emoji, userId, options),
                ),
            ),
            addReaction: named(
                "addReaction",
                op(
                    2,
                    (
                        owner: Owner,
                        message: MessageReference,
                        emoji: ReactionEmojiInput,
                        options?: ReactionRequestOptions,
                    ) => owner.reaction("addReaction", message, emoji, options),
                ),
            ),
            removeReaction: named(
                "removeReaction",
                op(
                    2,
                    (
                        owner: Owner,
                        message: MessageReference,
                        emoji: ReactionEmojiInput,
                        options?: ReactionRequestOptions,
                    ) => owner.reaction("removeReaction", message, emoji, options),
                ),
            ),
            collect: custom("messages.collect"),
            collectReactions: custom("messages.collectReactions"),
            paginate: named(
                "paginate",
                op(2, (owner: Owner, channelId: string, pages: readonly PageInput[], options: ChannelPaginateOptions) =>
                    paginate(owner, channelId, pages, options),
                ),
            ),
            ask: custom("messages.ask"),
            confirm: named(
                "confirm",
                op(
                    2,
                    (
                        owner: Owner,
                        channelId: string,
                        input: MessageInput | MessageBuilder<true> | string,
                        options: ChannelConfirmOptions,
                    ) => confirm(owner, channelId, input, options),
                ),
            ),
            get: get((owner: Owner, message: MessageReference) => owner.get(message)),
            send: named(
                "send",
                op(
                    2,
                    (
                        owner: Owner,
                        channelId: string,
                        input: MessageInput | MessageBuilder<true> | string,
                        options?: RequestOptions,
                    ) => owner.send(channelId, input, options),
                ),
            ),
            forward: named(
                "forward",
                op(2, (owner: Owner, channelId: string, input: ForwardMessageInput, options?: RequestOptions) =>
                    owner.forward(channelId, input, options),
                ),
            ),
            typing: named(
                "typing",
                op(1, (owner: Owner, channelId: string, options?: RequestOptions) => owner.typing(channelId, options)),
            ),
            keepTyping: custom("messages.keepTyping"),
            reply: named(
                "reply",
                op(
                    2,
                    (
                        owner: Owner,
                        message: MessageReference,
                        input: ReplyInput | MessageBuilder<true> | string,
                        options?: RequestOptions,
                    ) => owner.reply(message, input, options),
                ),
            ),
            fetch: named(
                "fetch",
                op(1, (owner: Owner, message: MessageReference, options?: RequestOptions) =>
                    owner.fetch(message, options),
                ),
            ),
            getOrFetch: named(
                "messages.getOrFetch",
                op(1, (owner: Owner, message: MessageReference, options?: RequestOptions) =>
                    owner.getOrFetchMessage(message, options),
                ),
            ),
            fetchHistory: named(
                "fetchHistory",
                op(2, (owner: Owner, channelId: string, query?: MessageHistoryQuery, options?: RequestOptions) =>
                    owner.fetchHistory(channelId, query, options),
                ),
            ),
            previewCleanup: named(
                "previewCleanup",
                op(
                    2,
                    (
                        owner: Owner,
                        channelId: string,
                        selection: MessageCleanupSelection<M>,
                        options?: RequestOptions,
                    ) => previewCleanup(owner, channelId, selection, options),
                ),
            ),
            cleanup: named(
                "cleanup",
                op(1, (owner: Owner, plan: MessageCleanupPlan<M>, options?: MessageCleanupOptions) =>
                    cleanup(owner, plan, options),
                ),
            ),
            edit: named(
                "edit",
                op(
                    2,
                    (
                        owner: Owner,
                        message: MessageReference,
                        input: EditMessageInput | string,
                        options?: RequestOptions,
                    ) => owner.edit(message, input, options),
                ),
            ),
            delete: named(
                "delete",
                op(1, (owner: Owner, message: MessageReference, options?: AuditedRequestOptions) =>
                    owner.delete(message, options),
                ),
            ),
            deleteAttachment: named(
                "deleteAttachment",
                op(2, (owner: Owner, message: MessageReference, attachmentId: string, options?: RequestOptions) =>
                    owner.deleteAttachment(message, attachmentId, options),
                ),
            ),
            deleteMany: named(
                "deleteMany",
                op(
                    2,
                    (owner: Owner, channelId: string, messageIds: readonly string[], options?: AuditedRequestOptions) =>
                        owner.deleteMany(channelId, messageIds, options),
                ),
            ),
            deleteOwnMessages: named(
                "deleteOwnMessages",
                op(1, (owner: Owner, channelId: string, options: OwnMessageDeletionOptions) =>
                    owner.deleteOwnMessages(channelId, options),
                ),
            ),
        },
    })
}

/** The operation table for one client's selected message type */
export type OperationTable<M extends MessageCore> = ReturnType<typeof defineOperations<M>>

/** Build the table for one client. Entries hold no client state until a binder supplies the owner */
export const operationTable = <M extends MessageCore>(): OperationTable<M> => defineOperations<M>()

/** Iterate table entries with their default operation IDs */
export function eachEntry<M extends MessageCore>(
    table: OperationTable<M>,
    bind: (entry: BindableEntry<M>, id: Operation) => unknown,
): Record<string, Readonly<Record<string, unknown>>> {
    const namespaces: Record<string, Readonly<Record<string, unknown>>> = {}
    for (const [namespace, members] of Object.entries(table)) {
        const bound: Record<string, unknown> = {}
        for (const [member, entry] of Object.entries(
            members as Record<string, BindableEntry<M> & { readonly id?: Operation }>,
        ))
            bound[member] = bind(entry, entry.id ?? (`${namespace}.${member}` as Operation))
        namespaces[namespace] = Object.freeze(bound)
    }
    return namespaces
}
