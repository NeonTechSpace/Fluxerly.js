/**
 * Build a Fluxer bot with JavaScript or TypeScript.
 * Import from @neontechspace/fluxerly and call its methods directly
 *
 * @example
 * ```ts
 * import { runBot } from "@neontechspace/fluxerly"
 *
 * // A failed run is logged and sets process.exitCode, and Ctrl+C stops the bot cleanly, so the returned Result needs
 * // no further handling here
 * await runBot({
 *     token: process.env.FLUXER_BOT_TOKEN,
 *     commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => reply("Pong!") } } },
 * })
 * ```
 *
 * @example
 * ```ts
 * import { createClient, orThrow } from "@neontechspace/fluxerly"
 *
 * const client = createClient({ token: process.env.FLUXER_BOT_TOKEN })
 * try {
 *     client.on("messageCreate", (message) =>
 *         message.content === "!ping" ? client.messages.reply(message, "Pong!") : undefined,
 *     )
 *
 *     // Run connects, recovers and stays pending until the client ends
 *     orThrow(await client.run())
 * } finally {
 *     await client.shutdown()
 * }
 * ```
 *
 * @example
 * ```ts
 * import { permissionBits, colors, text } from "@neontechspace/fluxerly"
 *
 * export function pureHelpersExample(bits: bigint, content: string) {
 *     return {
 *         required: permissionBits.from(["ManageRoles", "ManageMessages"]),
 *         missing: permissionBits.missing(bits, ["ManageRoles", "ManageMessages"]),
 *         inspection: permissionBits.inspect(bits),
 *         color: colors.parse("#ff8800"),
 *         chunks: text.split(content, { maxLength: 2_000 }),
 *     }
 * }
 * ```
 *
 * @remarks
 * This default API also includes webhooks, OAuth and local helpers, without requiring an Effect runtime.
 * Network and other I/O operations return ResultAsync, which starts when called, not when awaited.
 * Await it to get a Result: If isErr() is true, read error for the expected failure, otherwise read value.
 * Call orThrow to get the value and throw the error instead, and return a Result from a handler to report its failure.
 * Methods returning AsyncIterable start work when a for await loop pulls its first item.
 * Local work returns plain values: Creating clients and routers, registering handlers, cache lookups and pure helpers.
 * Misuse of those, such as invalid options or a missing token, throws ConfigurationError or the helper's own error at once.
 * Unexpected SDK or cleanup failures throw or reject with SdkDefect.
 * Use try/finally to release client resources even when work fails. Node.js 24 and newer also support `await using`
 *
 * The [glossary](https://fluxerly.neontechspace.com/docs/glossary/) defines terms such as guild, gateway,
 * shard, frozen snapshot and uncertain write
 *
 * Coding agents: Read node_modules/@neontechspace/fluxerly/agents/AGENTS.md before writing code with this package
 *
 * @packageDocumentation
 */
// Checked first, so an unsupported Node.js version fails with a clear message before any other SDK code runs
import "./internal/node-version.js"

// ---------------------------------------------------------------------------
// Core entry points: Bot runner, client, webhooks, OAuth and Results
// ---------------------------------------------------------------------------
export { defineBot, runBot } from "./api/default/bot.js"
export type {
    BotCommandRouter,
    BotCommandsOptions,
    BotEventContext,
    BotEventHandler,
    BotEventOptions,
    BotEvents,
    BotGuardNarrow,
    BotOptions,
    BotStateGuard,
    WithBotState,
} from "./api/default/bot.js"
export { CriticalWorkerStoppedError } from "./bot-runner.js"
export type { RunBotOptions } from "./bot-runner.js"
export { createClient, onReactionAdd } from "./api/default/client.js"
export type { Client, ScheduledTask } from "./api/default/client.js"
export type {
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
    RestRateLimitHold,
    ClientOptions,
    ConnectionRecoveryOptions,
    ConnectionState,
    GatewayOptions,
    OnReactionAddOptions,
    OperationSignal,
    OperationOptions,
    PresenceSetOptions,
    ScheduleOptions,
    ShutdownOptions,
} from "./client.js"
export type {
    AttachmentDownloadOptions,
    AttachmentStreamOptions,
    AuditedRequestOptions,
    CanManageOptions,
    ChannelConfirmOptions,
    ChannelDeleteOptions,
    ChannelPaginateOptions,
    ConfirmOptions,
    DirectMessageCloseOptions,
    ExperimentFetchOptions,
    ExpressionDeleteOptions,
    GuildLeaveOptions,
    MemberChunkOptions,
    MessageCleanupOptions,
    OwnMessageDeletionOptions,
    PaginateOptions,
    PermissionFetchOptions,
    ReactionRequestOptions,
    RequestOptions,
    StageInstanceDeleteOptions,
    TimeoutOptions,
    VoiceDisconnectAllOptions,
    VoiceJoinWaitOptions,
    WebhookMessageOperationOptions,
    WebhookSendOptions,
} from "./api/default/options.js"
export { createWebhookClient } from "./api/default/webhook-client.js"
export type { CreateWebhookClient, WebhookClient } from "./api/default/webhook-client.js"
export { oauth } from "./api/default/oauth.js"
export type { OAuthClient } from "./api/default/oauth.js"
export { orThrow } from "./api/default/results.js"
// The neverthrow result types every default operation returns, so applications can name them without another import
export type { Result, ResultAsync } from "neverthrow"

// ---------------------------------------------------------------------------
// Commands, guards and builders
// ---------------------------------------------------------------------------
export { commands } from "./api/default/commands.js"
export { guards } from "./api/default/guards.js"
export type { BuiltInCommandGuard, CanManageGuard, Guards } from "./api/default/guards.js"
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
export type {
    AsyncCommandContextHelpOptions,
    AsyncCommandHelpOptions,
    CommandContextHelpOptions,
    CommandHelpOptions,
} from "./command-help.js"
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
    Commands,
    CooldownStore,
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
} from "./default-commands.js"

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
export {
    ApplicationError,
    AuthenticationError,
    ShardConnectionError,
    CancelledError,
    ClientBusyError,
    ClientClosedError,
    ConfigurationError,
    ConnectionError,
    ConnectionTimeoutError,
    FluxerlyError,
    RateLimitError,
    SdkDefect,
} from "./errors.js"
export type {
    ConnectError,
    ConnectionFailure,
    DefectReason,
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
export type { FailureKind, FailureMessageReference, FailureReport } from "./failures.js"
export type { ClientLogging } from "./api/default/logging.js"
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
    EventMiddleware,
    MiddlewareRegistration,
    Subscription,
    EventSubscribeOptions,
    EventSubscription,
    EventSubscriptionWithContext,
    EventWithContext,
    EventHandlerOptions,
    StateObserver,
    EventWaitOptions,
} from "./api/default/events.js"
export type {
    EventBufferOptions,
    HandlerOptions,
    EventMap,
    MessagePollVote,
    MessagePollVoteBatch,
    EventName,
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
export type { GatewayCommands } from "./api/default/gateway.js"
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
export type { Voice } from "./api/default/voice.js"
export { VoiceError } from "./voice.js"
export type {
    RtcRegion,
    VoiceFailure,
    VoiceIceServer,
    VoiceJoinInput,
    VoiceOperation,
    VoiceServerUpdate,
    VoiceSignal,
    VoiceStateUpdateInput,
} from "./voice.js"
export type { RestCallInput, RestRequest, RestRequests } from "./api/default/rest.js"
export { RestRequestError } from "./rest.js"
export type { OAuthRestRoutes, RestRoutes } from "./rest-routes.js"
export type {
    RestCallArguments,
    RestOperation,
    RestOptions,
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
export type { Messages } from "./api/default/messages.js"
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
export type { Attachments } from "./api/default/attachments.js"
export { AttachmentDownloadError, AttachmentRefreshError, MessageAttachmentFlags } from "./attachments.js"
export type {
    Attachment,
    AttachmentBytesInput,
    AttachmentDownloadFailure,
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
} from "./api/default/collectors.js"
export { CollectorError } from "./collectors.js"
export type { CollectorResult, CollectorFailure, ReactionCollectorResult } from "./collectors.js"
export type { PageInput, PageTurners, PaginateResult, PaginateFailure } from "./reaction-pages.js"
export type { ConfirmResult, ConfirmFailure } from "./reaction-confirm.js"

// ---------------------------------------------------------------------------
// Channels, threads, forums and counts
// ---------------------------------------------------------------------------
export type { Channels } from "./api/default/channels.js"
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
export type { Stages } from "./api/default/stages.js"
export { StagePrivacyLevel } from "./stages.js"
export type {
    SelfVoiceStateUpdate,
    StageCounts,
    StageCountsUpdate,
    StageInstance,
    StageInstanceCreate,
    StageInstanceEdit,
    StagePrivacyLevelValue,
    StageVoiceStatesSync,
    UserVoiceStateUpdate,
    VoiceJoinQueued,
} from "./stages.js"
export type { Threads } from "./api/default/threads.js"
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
export type { Guilds } from "./api/default/guilds.js"
export type { Members } from "./api/default/members.js"
export type { Roles } from "./api/default/roles.js"
export type { PermissionHelpers } from "./api/default/permissions.js"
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
    TimeoutStateOptions,
    MemberTimeoutState,
    GuildOperation,
    GuildOperationFailure,
} from "./guilds.js"
export { calculatePermissionsForRoles } from "./permissions.js"
export type { ChannelPermissions, PermissionInput, PermissionTarget, RolePermissionInput } from "./permissions.js"
export { hierarchy } from "./role-hierarchy.js"
export type {
    HierarchyHelpers,
    RoleHierarchyInput,
    RoleManagementInput,
    RolePartitionInput,
    RolePartitionResult,
} from "./role-hierarchy.js"
export { MemberChunkError } from "./member-chunks.js"
export type { MemberChunk, MemberChunkQuery, MemberChunkFailure } from "./member-chunks.js"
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
export type { Emojis } from "./api/default/emojis.js"
export type { Stickers } from "./api/default/stickers.js"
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
} from "./expressions.js"
export type { Soundboard } from "./api/default/soundboard.js"
export type {
    GuildSoundboardSound,
    SoundboardPlayTarget,
    SoundboardSound,
    SoundboardSoundCreate,
    SoundboardSoundEdit,
    SoundboardSoundReference,
} from "./soundboard.js"
export type { Invites } from "./api/default/invites.js"
export type { Invite, InviteCreate, InviteMetadata } from "./invites.js"
export type { Discovery } from "./api/default/discovery.js"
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
export type { AuditLogs } from "./api/default/audit-logs.js"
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
export type { Webhooks } from "./api/default/webhooks.js"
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
    WebhookMessageOptions,
    WebhookMessageReference,
    WebhookReplyReference,
    WebhookForwardReference,
    WebhookMessageEdit,
    WebhookForumPostOptions,
    WebhookClientOptions,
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
    OAuthConfig,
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
export type { Users } from "./api/default/users.js"
export type { DirectMessages } from "./api/default/direct-messages.js"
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
export type { CurrentBotApplication } from "./api/default/application.js"
export { BotApplicationOperationError } from "./application.js"
export type {
    BotApplication,
    BotApplicationBot,
    BotApplicationOperation,
    BotApplicationOperationFailure,
    PublicApplication,
    PublicApplicationBot,
} from "./application.js"
export type { Gifts } from "./api/default/gifts.js"
export { GiftDurationTypes, GiftOperationError } from "./gifts.js"
export type {
    GiftClaimGuild,
    GiftClaimRules,
    GiftCode,
    GiftDurationType,
    GiftOperation,
    GiftOperationFailure,
} from "./gifts.js"
export type { Instance } from "./api/default/instance.js"
export type {
    ChannelThreadsExperimentAssignment,
    DomainMigrationExperimentAssignment,
    ExperimentAssignments,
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
    ResolvedInstance,
    VoiceP2pExperimentAssignment,
} from "./instance.js"
export type { Presence } from "./api/default/presence.js"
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
} from "./api/default/helpers.js"
export type { ColorHelpers, FormatHelpers, SnowflakeHelpers, TryAssetHelpers } from "./api/default/helpers.js"
export { HelperError, TimestampStyles } from "./helpers.js"
export type {
    ChannelLinkTarget,
    CustomEmojiMarkup,
    DisplayHelpers,
    InstallationLinkOptions,
    LinkHelpers,
    Mention,
    PermissionBitHelpers,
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
    AssetHelpers,
    AssetQuality,
    AssetUrlOptions,
    ProfileBadgeAssetUrlOptions,
    StickerAssetUrlOptions,
} from "./assets.js"
export type { ColorInput, RgbColor } from "./colors.js"
export type { TextHelpers, TextSplitOptions, TextTruncateOptions } from "./text.js"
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
export { supervisor } from "./api/default/supervisor.js"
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
    SupervisorIpcHandler,
    SupervisorIpcReason,
    SupervisorIpcRemoteError,
    SupervisorOptions,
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
    SupervisorIpcOptions,
    SupervisorTools,
} from "./default-supervisor.js"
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
export type { CacheObserver, ClientCache } from "./api/default/cache.js"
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
export type { AskFailure, AskResult } from "./message-prompt.js"
export type { AskOptions, ChannelAskOptions } from "./api/default/options.js"
