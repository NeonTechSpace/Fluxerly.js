/**
 * Build Fluxer bots, send webhook messages and use OAuth with Effect.
 * Use this entry point in applications that already use Effect
 *
 * @remarks
 * An Effect is a description of work, not a Promise that has already started.
 * Calling an SDK method usually builds that description without making a request.
 * Inside Effect.gen, `yield*` executes a description and returns its successful result.
 * Effect.runPromise executes a complete program and returns a JavaScript Promise.
 * Executing the same description again repeats its work, including remote writes
 *
 * `Effect.Effect<A, E, R>` describes a successful value A, expected errors E and required services R.
 * Expected errors, such as invalid operation input or an HTTP rejection, use Effect's error channel.
 * Defects are unexpected faults, such as a throwing property getter or failed cleanup.
 * Misuse is a defect too: Invalid client, router or registration options, including a missing createClient token,
 * die with ConfigurationError, and a pure helper given invalid input throws its error, which becomes a defect inside an Effect.
 * Interruption is Effect's cancellation mechanism.
 * Cause can represent errors, defects and interruption together.
 * Cancellation waits for SDK-owned cleanup, but cannot undo a request already sent to Fluxer
 *
 * Scope is the cleanup lifetime required by client creation, subscriptions and collectors.
 * Wrap a program in Effect.scoped to provide that lifetime and close its resources when the program ends.
 * Keep a client and its listeners inside their scopes rather than returning handles after their scopes close.
 * Other required services come from the caller's Effect program, including services used by handlers
 *
 * The [glossary](https://fluxerly.neontechspace.com/docs/glossary/) defines terms such as guild, gateway,
 * shard, gateway gap and REST
 *
 * Stream values describe sequences. Requests and listeners start when the caller consumes the Stream.
 * Methods returning plain values act immediately: The diagnostics and cache.clear methods, pure helpers such as format.userMention,
 * permissions.calculate, and command router creation, registration and help
 *
 * @example
 * ```ts
 * import { Effect } from "effect"
 * import { createClient } from "@neontechspace/fluxerly/effect"
 *
 * export function sendOnce(token: string, channelId: string) {
 *     const program = Effect.scoped(
 *         Effect.gen(function* () {
 *             const client = yield* createClient({ token })
 *             return yield* client.messages.send(channelId, "Hello")
 *         }),
 *     )
 *     return Effect.runPromise(program)
 * }
 * ```
 *
 * This example sends through HTTP without connecting the gateway.
 * The returned Promise settles after the scoped client finishes cleanup
 *
 * Coding agents: Read node_modules/@neontechspace/fluxerly/agents/AGENTS.md before writing code with this package
 *
 * @packageDocumentation
 */
// Checked first, so an unsupported Node.js version fails with a clear message before any other SDK code runs
import "./internal/node-version.js"
// Make FluxerlyError instances yieldable inside Effect.gen at runtime without leaking Effect types into default declarations
import "./internal/effect-error-yield.js"
import * as Effect from "effect/Effect"
import { errors, type NotFoundResource } from "./error-tools.js"

// ---------------------------------------------------------------------------
// Core entry points: Bot runner, client, service layer, webhooks and OAuth
// ---------------------------------------------------------------------------
export { defineBot, runBot } from "./api/effect/bot.js"
export type {
    BotCommandCallbackServices,
    BotCommandEntries,
    BotCommandsOptions,
    BotEventContext,
    BotEventHandler,
    BotEventOptions,
    BotEventServices,
    BotEvents,
    BotOptions,
    HandlerServices,
    NativeBotCommandRouter,
    NativeBotGuardNarrow,
    NativeBotStateGuard,
    WithNativeBotState,
} from "./api/effect/bot.js"
export { CriticalWorkerStoppedError } from "./bot-runner.js"
export type { RunBotOptions } from "./bot-runner.js"
export { createClient, onReactionAdd } from "./api/effect/client.js"
export type { Client, ClientOptions, ScheduledTask } from "./api/effect/client.js"
export { FluxerClient } from "./api/effect/service.js"
export type { FluxerClientConfigOptions, FluxerClientLayerOptions } from "./api/effect/service.js"
export type {
    AuditedRequestOptions,
    AuthoritySnapshot,
    AuthoritySnapshotInput,
    CacheDiagnostic,
    CacheEntriesOptions,
    CachedResources,
    CacheKind,
    CanManageBothInput,
    CanManageBothResult,
    ClientCacheOptions,
    ClientDiagnostics,
    ConnectionRecoveryOptions,
    ConnectionState,
    GatewayOptions,
    OnReactionAddOptions,
    OperationSignal,
    PresenceSetOptions,
    RequestOptions,
    RestRateLimitHold,
    ScheduleOptions,
    ShutdownOptions,
} from "./client.js"
export { createWebhookClient } from "./api/effect/webhook-client.js"
export type { CreateWebhookClient, WebhookClient, WebhookClientOptions } from "./api/effect/webhook-client.js"
export { oauth } from "./api/effect/oauth.js"
export type { OAuthClient, OAuthConfig } from "./api/effect/oauth.js"

// ---------------------------------------------------------------------------
// Commands, guards and builders
// ---------------------------------------------------------------------------
export { commands } from "./api/effect/commands.js"
export { guards } from "./api/effect/guards.js"
export type {
    BuiltInCommandGuard,
    CanManageGuard,
    Guards,
    NativeGuardError,
    NativeGuardServices,
} from "./api/effect/guards.js"
export { builders, EmbedBuilder, MessageBuilder } from "./builders.js"
export type { EmbedFieldOptions, MissingMessageBody } from "./builders.js"
export type {
    CommandArgumentSchema,
    CommandArgumentMetadata,
    CommandArgumentMention,
    CommandArgumentType,
    CommandArgumentDescriptor,
    CommandArgumentUser,
    CommandArgumentChannel,
    CommandArgumentRole,
    CommandArgumentText,
    CommandArgumentInteger,
    CommandArgumentNumber,
    CommandArgumentBoolean,
    CommandArgumentId,
    CommandArgumentChoice,
    CommandArgumentUserSelection,
    CommandArgumentChannelSelection,
    CommandArgumentRoleSelection,
    CommandArgumentMember,
    CommandArgumentDuration,
    CommandArgumentCustom,
    CommandArgumentValues,
    CommandArgumentValue,
    CommandArgumentOptionalValue,
    CommandArgumentParseOptions,
    CommandArgumentListOptions,
    CommandArgumentListResult,
    CommandArgumentRejectionReason,
} from "./command-arguments.js"
export type { CommandContextHelpOptions, CommandHelpOptions } from "./command-help.js"
export type {
    CanManageGuardOptions,
    ChannelOnlyOptions,
    CommandCooldownClaim,
    CommandCooldownRequest,
    CommandCooldownPer,
    GuardCacheOptions,
    GuardCombinatorOptions,
    GuardMessageRefinement,
    GuildMessage,
    GuildMessageRefinement,
    NarrowedCommandContext,
    NarrowedMessage,
    ParseQuotedOptions,
    PrefixCommandGuardResult,
    PrefixCommandPrefixValue,
    PrefixCommandParsing,
    MemoryCooldownOptions,
    PrefixCommandDefinition,
    PrefixCommandGroupDefinition,
    PrefixCommandGroupMetadata,
    PrefixCommandRegistrationOptions,
    PrefixCommandMetadata,
    PrefixCommandParse,
    PrefixCommandParseInput,
    PrefixCommandParseRejection,
    PrefixCommandPrefix,
    PrefixCommandRejection,
    PrefixCommandUnmatched,
    RequireRolesOptions,
} from "./commands.js"
export type {
    BatchRequirements,
    CommandRequirements,
    Commands,
    CooldownStore,
    EffectCommandContextHelpOptions,
    EffectCommandHelpOptions,
    EffectRequirements,
    MemoryCooldownStore,
    PrefixCommand,
    PrefixCommandAfterParseGuard,
    PrefixCommandBatch,
    PrefixCommandContext,
    PrefixCommandExecutionContext,
    PrefixCommandCooldown,
    PrefixCommandGroup,
    PrefixCommandGroupCooldown,
    PrefixCommandUnmatchedContext,
    PrefixCommandsOptions,
    PrefixCommandGuard,
    PrefixCommandMiddleware,
    PrefixCommandRejectionFeedback,
    PrefixCommandRouter,
} from "./native-commands.js"

// ---------------------------------------------------------------------------
// Errors, logging and observability
// ---------------------------------------------------------------------------
export { describeError, errors } from "./error-tools.js"
export type {
    DescribeErrorOptions,
    ErrorMatchHandlers,
    ErrorSummary,
    ErrorTools,
    NotFoundResource,
    WriteClassification,
} from "./error-tools.js"

/**
 * Pipeable Effect combinator that turns an SDK HTTP 404 failure (optionally narrowed to one `NotFoundResource`) into
 * `Effect.succeed(undefined)`, leaving every other failure, defect and interruption untouched.
 * Throws HelperError synchronously when `resource` is not a valid NotFoundResource
 *
 * @category Errors
 */
export function notFoundToUndefined(
    resource?: NotFoundResource,
): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A | undefined, E, R> {
    errors.isNotFound(undefined, resource)
    return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.catchIf(
            effect,
            (error) => errors.isNotFound(error, resource),
            () => Effect.succeed(undefined),
        )
}

/**
 * Pipeable Effect combinator that swallows an SDK HTTP 404 failure (optionally narrowed to one `NotFoundResource`) and
 * discards the success value as `void`, leaving every other failure, defect and interruption untouched.
 * Throws HelperError synchronously when `resource` is not a valid NotFoundResource
 *
 * @category Errors
 */
export function ignoreNotFound(
    resource?: NotFoundResource,
): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<void, E, R> {
    errors.isNotFound(undefined, resource)
    return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.asVoid(
            Effect.catchIf(
                effect,
                (error) => errors.isNotFound(error, resource),
                () => Effect.void,
            ),
        )
}
export {
    ApplicationError,
    AuthenticationError,
    ShardConnectionError,
    ClientBusyError,
    ClientClosedError,
    ConfigurationError,
    ConnectionError,
    ConnectionTimeoutError,
    FluxerlyError,
    RateLimitError,
} from "./errors.js"
export type {
    ConnectError,
    ConnectionFailure,
    FluxerlyErrorJson,
    FluxerlyErrorOptions,
    Operation,
    OperationErrorOptions,
    OperationOutcome,
    OperationReason,
} from "./errors.js"
export type {
    ApiErrorCode,
    ApiErrorDetail,
    ApiRefusedRecipient,
    ApiProviderCode,
    ApiValidationCode,
    ApiValidationErrorDetail,
} from "./api-errors.js"
export type { InputValidationConstraint, InputValidationDetail } from "./input-validation.js"
export type { FailureReport } from "./api/effect/failures.js"
export type { FailureKind, FailureMessageReference } from "./failures.js"
export type { ClientLogging } from "./api/effect/logging.js"
export type {
    ClientCounters,
    ErrorInfo,
    LogCategory,
    LogLevel,
    LoggingOptions,
    LogLevelSettings,
    LogRecord,
    LogSink,
    LogThreshold,
} from "./logging.js"
export type {
    HandlerObservation,
    Observation,
    Observer,
    RateLimitObservation,
    ReconnectObservation,
    RestObservation,
    RestOperationObservation,
    NewSessionObservation,
    ResumeObservation,
} from "./observer.js"

// ---------------------------------------------------------------------------
// Events, gateway and raw REST
// ---------------------------------------------------------------------------
export type {
    EventHandlerOptions,
    EventMiddleware,
    EventSubscribeOptions,
    EventWithContext,
    MiddlewareRegistration,
    Subscription,
} from "./api/effect/events.js"
export type {
    EventBufferOptions,
    HandlerOptions,
    EventMap,
    MessagePollVote,
    MessagePollVoteBatch,
    EventName,
    EventWaitOptions,
    EventContext,
    EventEntry,
    EventEntryOf,
    EventInvocation,
    EventInvocationOf,
    PreviousSnapshot,
    PreviousSnapshots,
    RawDispatch,
    RawDispatchEvent,
    DocumentedRawDispatch,
    UndocumentedRawDispatch,
    GatewayErrorEvent,
    GatewayRateLimited,
    ShardReadyEvent,
    TypingStart,
    PresenceUpdate,
    ObservedPresenceStatus,
    ObservedCustomStatus,
    ObservedCustomStatusEmoji,
    VoiceState,
    GuildVoiceState,
    VoiceStateSnapshot,
    CallCreate,
    CallDelete,
    CallUpdate,
    CallVoiceState,
    EntranceSoundPlay,
    GuildSnapshotMember,
    GuildSnapshotCollections,
    GuildCreate,
    GuildUpdate,
    GuildSyncAvailable,
    GuildSyncUnavailable,
    GuildSync,
    MemberListPresence,
    MemberListGroup,
    MemberListItem,
    MemberListOperation,
    GuildMemberListUpdate,
    ThreadMemberListItem,
    ThreadMemberListUpdate,
    StageAudienceUser,
    StageAudienceListItem,
    StageAudienceListOperation,
    StageAudienceListUpdate,
    GuildHealthUpdate,
    GuildEmojisUpdate,
    GuildStickersUpdate,
    GuildSoundboardSoundDelete,
    GuildSoundboardSoundsUpdate,
    VoiceChannelEffect,
    VoiceChannelEffectEmoji,
    GuildLifecycleEvents,
    WebhooksUpdate,
    InviteDeleteEvent,
    GuildAuditLogEntryCreate,
    ThreadCreateEvent,
    ThreadDeletion,
    ThreadListSync,
    ThreadMemberAddition,
    ThreadMembersUpdate,
    ThreadMemberUpdate,
} from "./events.js"
export type { GatewayDispatchPayloads, GatewayErrorData, GatewayPayloadObjects } from "./gateway-payloads.js"
export type { GatewayCommands } from "./api/effect/gateway.js"
export {
    GatewayCloseCode,
    GatewayOpcode,
    GatewayOperationError,
    GatewaySendError,
    IdentifyFlags,
    MemberListOps,
} from "./gateway.js"
export type {
    ForumUnreadEntry,
    ForumUnreads,
    ForumUnreadsRequest,
    ForumUnreadsThreadInput,
    GatewayBotInfo,
    GatewayCloseCodeValue,
    GatewayOpcodeValue,
    GatewayOperation,
    GatewayOperationFailure,
    GatewayReadyInfo,
    GatewaySendFailure,
    GatewaySessionStartLimit,
    GuildMemberListRange,
    GuildSubscriptionInput,
    GuildSubscriptionsInput,
    IdentifyFlag,
    MemberListOpsMode,
} from "./gateway.js"
export type { Voice } from "./api/effect/voice.js"
export { VoiceError } from "./voice.js"
export type {
    RtcRegion,
    VoiceDisconnectAllOptions,
    VoiceFailure,
    VoiceIceServer,
    VoiceJoinInput,
    VoiceJoinWaitOptions,
    VoiceOperation,
    VoiceServerUpdate,
    VoiceSignal,
    VoiceStateUpdateInput,
} from "./voice.js"
export type { RestRequests } from "./api/effect/rest.js"
export { RestRequestError } from "./rest.js"
export type { OAuthRestRoutes, RestRoutes } from "./rest-routes.js"
export type {
    RestCallArguments,
    RestCallInput,
    RestOperation,
    RestOptions,
    RestRequest,
    RestRequestFailure,
    RestResponse,
    RestRoute,
    RestRouteInput,
    RestRouteOptions,
    RestRouteResponse,
    TransportOptions,
    WebSocketLike,
    WebSocketOptions,
} from "./rest.js"

// ---------------------------------------------------------------------------
// Messages, embeds, attachments, reactions, pins and collectors
// ---------------------------------------------------------------------------
export type { Messages } from "./api/effect/messages.js"
export { AllowedMentions, MessageFlags, MessageLimits, MessageReferenceTypes, MessageType } from "./messages.js"
export type {
    Message,
    MessageBody,
    MessageCall,
    MessageContent,
    MessageCore,
    MessageField,
    MessageFields,
    SelectedMessage,
    ForwardMessageInput,
    MessageSnapshot,
    MessageFlag,
    MessageReferenceType,
    MessageSticker,
    MessageUser,
    ReferencedMessage,
    MessageChannelMention,
    MessageReactionEmoji,
    MessageReactionSummary,
    MessagePoll,
    PollInput,
    PollVotersQuery,
    MessageContextReference,
    CrosspostSource,
    CrosspostSourceGuild,
    MessageHistoryQuery,
    MessageDeletion,
    MessageBulkDeletion,
    MessageReference,
    MessageInput,
    MessageNonce,
    ReplyInput,
    EditMessageInput,
    EditMessageOptions,
    OwnMessageDeletionOptions,
} from "./messages.js"
export {
    EventOverflowError,
    EventReadBusyError,
    EventWaitError,
    MessageError,
    MessageOperationError,
} from "./message-errors.js"
export type { EventReadError, EventWaitFailure, SendError, MessageOperationFailure } from "./message-errors.js"
export { MessageCleanupError } from "./message-cleanup.js"
export type {
    MessageCleanupBatch,
    MessageCleanupErrorReason,
    MessageCleanupFailure,
    MessageCleanupFailureMetadata,
    MessageCleanupOptions,
    MessageCleanupOutcome,
    MessageCleanupPlan,
    MessageCleanupProgress,
    MessageCleanupReport,
    MessageCleanupSelection,
    MessageCleanupStopReason,
} from "./message-cleanup.js"
export { EmbedLimits, EmbedMediaFlags, MessageEmbedTypes } from "./embeds.js"
export type {
    EmbedInput,
    EmbedAuthorInput,
    EmbedFooterInput,
    EmbedMediaInput,
    EmbedFieldInput,
    Embed,
    EmbedChild,
    EmbedAuthor,
    EmbedProvider,
    EmbedFooter,
    EmbedMedia,
    EmbedMediaFlag,
    EmbedField,
    MessageEmbedType,
} from "./embeds.js"
export type { Attachments } from "./api/effect/attachments.js"
export { AttachmentDownloadError, AttachmentRefreshError, MessageAttachmentFlags } from "./attachments.js"
export type {
    Attachment,
    AttachmentBytesInput,
    AttachmentDownloadFailure,
    AttachmentDownloadOptions,
    AttachmentFileInput,
    AttachmentFileSource,
    AttachmentInput,
    AttachmentRefreshFailure,
    AttachmentRefreshOperation,
    AttachmentReference,
    AttachmentStreamInput,
    AttachmentStreamReadResult,
    AttachmentStreamReader,
    AttachmentStreamReaderOptions,
    AttachmentStreamSource,
    AttachmentTransformFormat,
    MessageAttachmentFlag,
    RefreshedAttachmentUrl,
} from "./attachments.js"
export { reactions } from "./reactions.js"
export type {
    ParsedReactionEmoji,
    ReactionEmojiInput,
    ReactionHelpers,
    ReactionRequestOptions,
    ReactionUsersQuery,
    ReactionUsersPage,
    ReactionUser,
    ReactionEmoji,
    ReactionTarget,
    MessageReaction,
    MessageReactionBatch,
    MessageReactionEmojiRemoval,
} from "./reactions.js"
export type { MessagePinsQuery, MessagePinsPage, MessagePin, ChannelPinsUpdate } from "./pins.js"
export type {
    Collector,
    CollectorOptions,
    ReactionCollector,
    ReactionCollectorOptions,
} from "./api/effect/collectors.js"
export { CollectorError } from "./collectors.js"
export type { CollectorResult, CollectorFailure, ReactionCollectorResult } from "./collectors.js"
export type {
    ChannelPaginateOptions,
    PageInput,
    PageTurners,
    PaginateFailure,
    PaginateOptions,
    PaginateResult,
} from "./reaction-pages.js"
export type { ChannelConfirmOptions, ConfirmFailure, ConfirmOptions, ConfirmResult } from "./reaction-confirm.js"

// ---------------------------------------------------------------------------
// Channels, threads, forums and counts
// ---------------------------------------------------------------------------
export type { Channels } from "./api/effect/channels.js"
export {
    ChannelFlags,
    ChannelOperationError,
    ChannelType,
    ForumLayout,
    ForumSortOrder,
    ForumTagSettings,
    ThreadAutoArchiveMinutes,
    ThreadMemberFlags,
    groupChannelsByCategory,
    isThreadChannel,
    sortChannels,
} from "./channels.js"
export type {
    ChannelCategoryGroup,
    PermissionOverwrite,
    GuildChannel,
    GuildChannelBase,
    GuildChannelType,
    ForumTagSetting,
    ThreadMemberFlag,
    ChannelDeleteOptions,
    GuildTextChannelBase,
    GuildTextChannel,
    GuildAnnouncementChannel,
    GuildVoiceChannel,
    GuildStageChannel,
    GuildCategoryChannel,
    GuildLinkChannel,
    GuildUnknownChannel,
    ChannelCreateBase,
    TextChannelCreate,
    AnnouncementChannelCreate,
    VoiceChannelCreate,
    StageChannelCreate,
    CategoryChannelCreate,
    LinkChannelCreate,
    ChannelCreate,
    ChannelEdit,
    ChannelPosition,
    ChannelFollowInput,
    FollowedChannel,
    ChannelFollowerStats,
    GuildChannelUpdateBulk,
    ChannelOperation,
    ChannelOperationFailure,
    GuildThreadChannelBase,
    GuildAnnouncementThreadChannel,
    GuildPublicThreadChannel,
    GuildPrivateThreadChannel,
    GuildThreadChannel,
    ThreadMembership,
    ThreadMember,
    GuildForumChannelBase,
    GuildForumChannel,
    GuildMediaChannel,
    ForumTag,
    ForumDefaultReaction,
    ThreadParentDefaults,
    ForumTagInput,
    ForumDefaultReactionInput,
    ForumChannelCreateBase,
    ForumChannelCreate,
    MediaChannelCreate,
} from "./channels.js"
export type { Stages } from "./api/effect/stages.js"
export { StagePrivacyLevel } from "./stages.js"
export type {
    SelfVoiceStateUpdate,
    StageCounts,
    StageCountsUpdate,
    StageInstance,
    StageInstanceCreate,
    StageInstanceDeleteOptions,
    StageInstanceEdit,
    StagePrivacyLevelValue,
    StageVoiceStatesSync,
    UserVoiceStateUpdate,
    VoiceJoinQueued,
} from "./stages.js"
export type { Threads } from "./api/effect/threads.js"
export type {
    ThreadCreate,
    ThreadFromMessageCreate,
    ForumPostMessage,
    ForumPostCreate,
    ForumPost,
    ThreadEdit,
    ArchivedThreadScope,
    ArchivedThreadQuery,
    ArchivedThreadIterationQuery,
    ArchivedThreadPage,
    ThreadSearchQuery,
    ThreadSearchIndexingPage,
    ThreadSearchResultsPage,
    ThreadSearchPage,
    ForumPostData,
    ThreadMemberQuery,
    ThreadMemberPageQuery,
    ThreadMemberIterationQuery,
} from "./threads.js"
export { CountOperationError } from "./counts.js"
export type {
    CountOperation,
    CountOperationFailure,
    GuildCount,
    GuildCountsResult,
    ChannelMemberCount,
    ChannelMemberCountsResult,
} from "./counts.js"

// ---------------------------------------------------------------------------
// Communities (guilds), roles, members, permissions, expressions and moderation
// ---------------------------------------------------------------------------
export type { Guilds } from "./api/effect/guilds.js"
export type { Members } from "./api/effect/members.js"
export type { Roles } from "./api/effect/roles.js"
export type { PermissionHelpers } from "./api/effect/permissions.js"
export {
    GuildOperationError,
    Permissions,
    GuildSystemChannelFlags,
    GuildDefaultMessageNotifications,
    GuildDisabledOperations,
    GuildVerificationLevels,
    GuildMfaLevels,
    GuildNsfwLevels,
    GuildExplicitContentFilters,
    GuildContentWarningLevels,
    GuildSplashCardAlignments,
    GuildFeatures,
    GuildFeatureToggles,
    guildFeatures,
    GuildMemberProfileFlags,
    MemberMentionPreferences,
} from "./guilds.js"
export type {
    Guild,
    GuildDeletion,
    GuildEdit,
    GuildLeaveOptions,
    GuildListQuery,
    GuildListSummary,
    GuildVanityUrl,
    GuildVanityUrlUsage,
    GuildSystemChannelFlag,
    GuildDefaultMessageNotification,
    GuildDisabledOperation,
    GuildVerificationLevel,
    GuildMfaLevel,
    GuildNsfwLevel,
    GuildExplicitContentFilter,
    GuildContentWarningLevel,
    GuildSplashCardAlignment,
    GuildFeature,
    GuildFeatureHelpers,
    GuildFeaturePatch,
    GuildFeatureToggle,
    GuildRole,
    GuildRoleUpdateBulk,
    RoleReference,
    RolePosition,
    RoleHoistPosition,
    RoleCreate,
    RoleEdit,
    GuildMember,
    DeletedMessageMember,
    MemberReference,
    MemberEdit,
    MemberProfileEdit,
    MemberMentionPreference,
    SelfAssignableRoleSection,
    SelfAssignableRoleSectionInput,
    SelfAssignableRoleChanges,
    SelfAssignableRolePreview,
    VoiceConnectionReference,
    VoiceMuteInput,
    VoiceDeafenInput,
    MemberQuery,
    BanInput,
    GuildBan,
    CanManageOptions,
    TimeoutOptions,
    TimeoutStateOptions,
    MemberTimeoutState,
    GuildOperation,
    GuildOperationFailure,
} from "./guilds.js"
export { calculatePermissionsForRoles } from "./permissions.js"
export type {
    ChannelPermissions,
    PermissionFetchOptions,
    PermissionInput,
    PermissionTarget,
    RolePermissionInput,
} from "./permissions.js"
export { hierarchy } from "./api/effect/hierarchy.js"
export type {
    HierarchyHelpers,
    RoleHierarchyInput,
    RoleManagementInput,
    RolePartitionInput,
    RolePartitionResult,
} from "./role-hierarchy.js"
export { MemberChunkError } from "./member-chunks.js"
export type { MemberChunk, MemberChunkQuery, MemberChunkFailure, MemberChunkOptions } from "./member-chunks.js"
export { GuildMemberJoinSourceTypes } from "./member-search.js"
export type {
    GuildMemberJoinSourceType,
    MemberSearchQuery,
    MemberSearchPage,
    MemberSearchHit,
    MemberSearchIterationLimits,
} from "./member-search.js"
export type {
    MessageSearchAuthorType,
    MessageSearchChannel,
    MessageSearchContentType,
    MessageSearchContext,
    MessageSearchEmbedType,
    MessageSearchIndexingPage,
    MessageSearchIterationLimits,
    MessageSearchPage,
    MessageSearchQuery,
    MessageSearchResultsPage,
} from "./message-search.js"
export type { Emojis } from "./api/effect/emojis.js"
export type { Stickers } from "./api/effect/stickers.js"
export type {
    ExpressionBase,
    GuildEmoji,
    GuildSticker,
    ExpressionReference,
    ExpressionMetadata,
    ExpressionSourceGuild,
    EmojiCreate,
    EmojiEdit,
    StickerCreate,
    StickerEdit,
    ExpressionBatch,
    ExpressionDeleteOptions,
} from "./expressions.js"
export type { Soundboard } from "./api/effect/soundboard.js"
export type {
    GuildSoundboardSound,
    SoundboardPlayTarget,
    SoundboardSound,
    SoundboardSoundCreate,
    SoundboardSoundEdit,
    SoundboardSoundReference,
} from "./soundboard.js"
export type { Invites } from "./api/effect/invites.js"
export type { Invite, InviteCreate, InviteMetadata } from "./invites.js"
export type { Discovery } from "./api/effect/discovery.js"
export { DiscoveryCategories } from "./discovery.js"
export type {
    DiscoveryApplication,
    DiscoveryApplicationInput,
    DiscoveryApplicationEdit,
    DiscoveryCategory,
    DiscoveryCategoryCount,
    DiscoveryGuild,
    DiscoverySearchPage,
    DiscoverySearchQuery,
    DiscoveryStatus,
} from "./discovery.js"
export type { AuditLogs } from "./api/effect/audit-logs.js"
export { AuditLogActions, auditLogChanges } from "./audit-logs.js"
export type {
    AuditLogActionType,
    AuditLogChangeHelpers,
    AuditLogEntry,
    AuditLogFilter,
    AuditLogIterationQuery,
    AuditLogIterationQueryBase,
    AuditLogOverwriteTarget,
    AuditLogOverwriteTargetOptions,
    AuditLogPage,
    AuditLogPermissionDiffDelta,
    AuditLogPermissionDiffResult,
    AuditLogPermissionsDiff,
    AuditLogQuery,
    AuditLogQueryBase,
    AuditLogRoleDiff,
    AuditLogChangeValue,
    AuditLogChange,
    AuditLogOptions,
    AuditLogWebhook,
} from "./audit-logs.js"

// ---------------------------------------------------------------------------
// Webhooks, OAuth, users, direct messages, application, instance and presence
// ---------------------------------------------------------------------------
export type { Webhooks } from "./api/effect/webhooks.js"
export { parseWebhookUrl, WebhookOperationError, WebhookType } from "./webhooks.js"
export type {
    Webhook,
    WebhookBase,
    IncomingWebhook,
    ChannelFollowerWebhook,
    UnknownWebhook,
    WebhookSourceGuild,
    WebhookSourceChannel,
    WebhookCredentials,
    CreatedWebhook,
    WebhookCreate,
    WebhookEdit,
    WebhookTokenEdit,
    WebhookMessageInput,
    WebhookMessageOperationOptions,
    WebhookSendOptions,
    WebhookMessageOptions,
    WebhookMessageReference,
    WebhookReplyReference,
    WebhookForwardReference,
    WebhookMessageEdit,
    WebhookForumPostOptions,
    ParsedWebhookUrl,
    WebhookClientUrlOptions,
    WebhookOperation,
    WebhookOperationFailure,
} from "./webhooks.js"
export { OAuthOperationError, OAuthScopes } from "./oauth.js"
export type {
    OAuthAuthorizationInput,
    OAuthActiveIntrospection,
    OAuthAuthorization,
    OAuthCallArguments,
    OAuthCallInput,
    OAuthConnection,
    OAuthCodeExchangeInput,
    OAuthIdentity,
    OAuthInactiveIntrospection,
    OAuthIntrospection,
    OAuthOperation,
    OAuthOperationFailure,
    OAuthPkce,
    OAuthRequestInput,
    OAuthRequestResponse,
    OAuthRestRoute,
    OAuthRestRouteInput,
    OAuthRestRouteResponse,
    OAuthScope,
    OAuthTokens,
    OAuthUser,
} from "./oauth.js"
export type { Users } from "./api/effect/users.js"
export type { DirectMessages } from "./api/effect/direct-messages.js"
export {
    ConnectionTypes,
    ConnectionVisibilityFlags,
    UserAuthenticatorTypes,
    UserFlags,
    UserOperationError,
    UserPremiumTypes,
} from "./users.js"
export type {
    ConnectionType,
    ConnectionVisibilityFlag,
    DirectMessageCloseOptions,
    MutualGuild,
    PendingBulkMessageDeletion,
    SelfUser,
    User,
    UserAuthenticatorType,
    UserConnection,
    UserFlag,
    UserPremiumType,
    UserTagCheckInput,
    UserTagCheckResult,
    ProfileBadge,
    UserProfile,
    UserProfileFields,
    UserProfileQuery,
    DirectMessageChannel,
    DirectMessageGroupEdit,
    DirectMessageLatestMessages,
    DirectMessageRecipientChange,
    UserOperation,
    UserOperationFailure,
} from "./users.js"
export type { CurrentBotApplication } from "./api/effect/application.js"
export { BotApplicationOperationError } from "./application.js"
export type {
    BotApplication,
    BotApplicationBot,
    BotApplicationOperation,
    BotApplicationOperationFailure,
    PublicApplication,
    PublicApplicationBot,
} from "./application.js"
export type { Gifts } from "./api/effect/gifts.js"
export { GiftDurationTypes, GiftOperationError } from "./gifts.js"
export type {
    GiftClaimGuild,
    GiftClaimRules,
    GiftCode,
    GiftDurationType,
    GiftOperation,
    GiftOperationFailure,
} from "./gifts.js"
export type { Instance, ResolvedInstance } from "./api/effect/instance.js"
export type {
    ChannelThreadsExperimentAssignment,
    DomainMigrationExperimentAssignment,
    ExperimentAssignments,
    ExperimentFetchOptions,
    ExperimentFetchResult,
    GuildVisitsExperimentAssignment,
    InstanceAgePolicy,
    InstanceAgePolicyGeo,
    InstanceAppPublic,
    InstanceAppPublicRegistration,
    InstanceBadge,
    InstanceBadgeLookup,
    InstanceBadgePage,
    InstanceBadgePageQuery,
    InstanceBadgeQuery,
    InstanceBranding,
    InstanceBuiltInGuildBadge,
    InstanceBuiltInGuildBadgeImages,
    InstanceCaptcha,
    InstanceCommunity,
    InstanceConnectionProvider,
    InstanceDiscoveryGuildBadge,
    InstanceDomainMigration,
    InstanceEndpoints,
    InstanceGif,
    InstanceLegal,
    InstanceLimitFilters,
    InstanceLimitRule,
    InstanceLimits,
    InstanceNotice,
    InstanceOptions,
    InstancePush,
    InstanceRegistration,
    InstanceResolveError,
    InstanceServices,
    InstanceSetup,
    InstanceSso,
    PlutoniumPageExperimentAssignment,
    VoiceP2pExperimentAssignment,
} from "./instance.js"
export type { Presence } from "./api/effect/presence.js"
export { PresenceError } from "./presence.js"
export type {
    PresenceInput,
    PresenceStatus,
    CustomStatusInput,
    CustomStatusEmoji,
    PresenceFailure,
} from "./presence.js"

// ---------------------------------------------------------------------------
// Pure helpers: Formatting, snowflakes, permissions, colors, text, links and assets
// ---------------------------------------------------------------------------
export {
    format,
    snowflakes,
    display,
    permissionBits,
    colors,
    text,
    links,
    assets,
    tryAssets,
} from "./api/effect/helpers.js"
export type {
    AssetHelpers,
    ColorHelpers,
    FormatHelpers,
    LinkHelpers,
    PermissionBitHelpers,
    SnowflakeHelpers,
    TextHelpers,
    TryAssetHelpers,
} from "./api/effect/helpers.js"
export { HelperError, TimestampStyles } from "./helpers.js"
export type {
    ChannelLinkTarget,
    CustomEmojiMarkup,
    DisplayHelpers,
    InstallationLinkOptions,
    Mention,
    PermissionBitInspection,
    PermissionName,
    PermissionOverwriteBits,
    PermissionOverwriteInput,
    OverwritePatch,
    TimestampMarkup,
    TimestampStyle,
} from "./helpers.js"
export { AssetFormats, AssetQualities, AssetUrlError } from "./assets.js"
export type {
    AssetFormat,
    AssetQuality,
    AssetUrlOptions,
    ProfileBadgeAssetUrlOptions,
    StickerAssetUrlOptions,
} from "./assets.js"
export type { ColorInput, RgbColor } from "./colors.js"
export type { TextSplitOptions, TextTruncateOptions } from "./text.js"
export { voiceWaveform } from "./voice-notes.js"
export type { VoiceWaveform, VoiceWaveformOptions } from "./voice-notes.js"

// ---------------------------------------------------------------------------
// Sharding, supervisor, caching and pagination
// ---------------------------------------------------------------------------
export { fileSessionStore } from "./sharding.js"
export type {
    IdentifyCoordinator,
    SessionSnapshot,
    SessionStore,
    ShardingOptions,
    ShardRecoveryDiagnostic,
    ShardState,
} from "./sharding.js"
export type { EffectIdentifyCoordinator, EffectSessionStore, EffectShardingOptions } from "./api/effect/sharding.js"
export { supervisor } from "./api/effect/supervisor.js"
export { SupervisorChildError, SupervisorError, SupervisorIpcError } from "./supervisor.js"
export type {
    SupervisorAssignment,
    SupervisorAssignmentOptions,
    SupervisorBroadcastEntry,
    SupervisorChildDiagnostics,
    SupervisorChildSharding,
    SupervisorChildState,
    SupervisorChildStatus,
    SupervisorFileUrl,
    SupervisorIdentifyOptions,
    SupervisorIpcOptions,
    SupervisorIpcReason,
    SupervisorIpcRemoteError,
    SupervisorRestartChildOptions,
    SupervisorRestartOptions,
    SupervisorRollingRestartOptions,
    SupervisorState,
    SupervisorStatus,
    SupervisorWaitOptions,
} from "./supervisor.js"
export type {
    Supervisor,
    SupervisorChildContext,
    SupervisorChildIpc,
    SupervisorChildOptions,
    SupervisorIpcHandler,
    SupervisorOptions,
    SupervisorTools,
} from "./native-supervisor.js"
export { createHttpRateLimitCoordinator, createRateLimitCoordinatorServer } from "./rate-limit-coordinator.js"
export type {
    HttpRateLimitCoordinatorOptions,
    RateLimitAcquireRequest,
    RateLimitCoordinator,
    RateLimitCoordinatorServer,
    RateLimitCoordinatorServerOptions,
    RateLimitGrant,
    RateLimitReport,
} from "./rate-limit-coordinator.js"
export { createFileCacheSnapshotStore, deserializeCacheSnapshot, serializeCacheSnapshot } from "./cache-snapshot.js"
export type {
    CacheSnapshot,
    CacheSnapshotEntries,
    CacheSnapshotEntry,
    CacheSnapshotExportOptions,
    CacheSnapshotImportOptions,
    CacheSnapshotImportReport,
    CacheSnapshotScope,
    CacheSnapshotShardSession,
    CacheSnapshotStore,
    CacheSnapshotSyncOptions,
} from "./cache-snapshot.js"
export type { CacheObserver, ClientCache } from "./api/effect/cache.js"
export type {
    CacheChange,
    CacheObserverOptions,
    CacheProfile,
    MessageCacheOptions,
    MessageCacheSettings,
    ResourceCacheSettings,
} from "./cache.js"
export { PaginationError } from "./pagination.js"
export type {
    GuildIterationQuery,
    HistoryIterationQuery,
    PaginationOperation,
    PaginationQuery,
    PinIterationQuery,
    UserIterationQuery,
} from "./pagination.js"
export type { AskFailure, AskOptions, AskResult, ChannelAskOptions } from "./message-prompt.js"
