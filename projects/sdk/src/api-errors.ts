import {
    operationDetails,
    operationHint,
    type FluxerlyErrorOptions,
    type OperationErrorOptions,
    type OperationOutcome,
} from "./errors.js"
import type { InputValidationDetail } from "./input-validation.js"
import type { PermissionName } from "./helpers.js"
import { identifier, record } from "#sdk/internal/decode/primitives"
import { permissionLabel as label } from "#sdk/internal/permission-labels"
import {
    permissionRequirement,
    refusablePermissions,
    requiredPermissionsHint,
    threadSend,
    type PermissionRequirement,
} from "#sdk/internal/permission-requirements"
/**
 * @internal Reviewed Fluxer codes behind ApiErrorDetail. Not part of the supported API
 *
 * @category Errors
 */
export const apiErrorMappings = {
    UNKNOWN_POLL_ANSWER: { code: "unknownPollAnswer", explanation: "The requested poll answer does not exist" },
    SELF_ASSIGNABLE_ROLES_UNAVAILABLE: {
        code: "selfAssignableRolesUnavailable",
        explanation: "Self-assignable roles are unavailable here",
    },
    POLL_EXPIRED: { code: "pollExpired", explanation: "The poll has already closed" },
    NOT_A_POLL_MESSAGE: { code: "notAPollMessage", explanation: "The selected message has no poll" },
    MAX_SELF_ASSIGNED_ROLES: {
        code: "maxSelfAssignedRoles",
        explanation: "The member has reached the role selection limit",
    },
    MANAGED_ROLE_CANNOT_BE_ASSIGNED: {
        code: "managedRoleCannotBeAssigned",
        explanation: "Fluxer controls membership of this bot role",
    },
    MANAGED_ROLE_CANNOT_BE_DELETED: {
        code: "managedRoleCannotBeDeleted",
        explanation: "The bot that owns this role is still in the community",
    },
    DISCOVERY_APPLICATIONS_PAUSED: {
        code: "discoveryApplicationsPaused",
        explanation: "Discovery applications and listing changes are paused",
    },
    CANNOT_SEND_POLL_IN_PERSONAL_NOTES: {
        code: "cannotSendPollInPersonalNotes",
        explanation: "Personal notes cannot contain polls",
    },
    CANNOT_SEND_POLL_IN_CHANNEL: { code: "cannotSendPollInChannel", explanation: "This channel cannot accept polls" },
    CANNOT_FORWARD_POLL: { code: "cannotForwardPoll", explanation: "Polls cannot be forwarded" },
    CANNOT_END_OTHER_USERS_POLL: {
        code: "cannotEndOtherUsersPoll",
        explanation: "Only the poll author can end this poll",
    },
    CANNOT_EDIT_POLL_MESSAGE: {
        code: "cannotEditPollMessage",
        explanation: "Messages containing polls cannot be edited",
    },
    BOTS_CANNOT_VOTE: { code: "botsCannotVote", explanation: "Bots cannot vote in polls" },
    MISSING_ACCESS: { code: "missingAccess", explanation: "Fluxer denied access to the requested resource" },
    MISSING_PERMISSIONS: {
        code: "missingPermissions",
        explanation: "Fluxer reports that the bot lacks a required permission",
    },
    COMMUNICATION_DISABLED: {
        code: "communicationDisabled",
        explanation: "Fluxer reports that communication is disabled for this operation",
    },
    CANNOT_SEND_MESSAGES_TO_USER: {
        code: "cannotSendMessagesToUser",
        explanation: "Fluxer rejected delivery of this message to the requested user",
    },
    CANNOT_SEND_EMPTY_MESSAGE: {
        code: "cannotSendEmptyMessage",
        explanation: "Fluxer requires message content, an embed, an attachment, or a sticker",
    },
    CANNOT_MODIFY_SYSTEM_WEBHOOK: {
        code: "cannotModifySystemWebhook",
        explanation: "Fluxer does not allow editing a system message, pinning it or starting a thread from it",
    },
    ANNOUNCEMENT_CHANNEL_REQUIRED: {
        code: "announcementChannelRequired",
        explanation: "Fluxer requires an announcement channel for this operation",
    },
    CHANNEL_ALREADY_FOLLOWED: {
        code: "channelAlreadyFollowed",
        explanation: "The destination channel already receives updates from this announcement channel",
    },
    CHANNEL_HAS_FOLLOWED_CHANNELS: {
        code: "channelHasFollowedChannels",
        explanation: "The channel receives followed-channel updates and cannot become an announcement channel",
    },
    CHANNEL_TYPE_CONVERSION_NOT_SUPPORTED: {
        code: "channelTypeConversionNotSupported",
        explanation: "Fluxer rejected the requested channel type conversion",
    },
    FOLLOW_TARGET_CONTENT_WARNING_REQUIRED: {
        code: "followTargetContentWarningRequired",
        explanation:
            "The announcement source has a content warning but the destination has no warning or age restriction",
    },
    FOLLOW_TARGET_NOT_AGE_RESTRICTED: {
        code: "followTargetNotAgeRestricted",
        explanation: "The announcement source is age-restricted but the destination is not",
    },
    INVALID_FOLLOW_TARGET_CHANNEL: {
        code: "invalidFollowTargetChannel",
        explanation: "Fluxer requires a community text channel as the follow destination",
    },
    MESSAGE_ALREADY_CROSSPOSTED: {
        code: "messageAlreadyCrossposted",
        explanation: "The message has already been published",
    },
    MESSAGE_NOT_CROSSPOSTABLE: {
        code: "messageNotCrosspostable",
        explanation: "Fluxer cannot publish replies, system messages, forwarded messages or received crosspost copies",
    },
    MESSAGE_CROSSPOST_RATE_LIMITED: {
        code: "messageCrosspostRateLimited",
        explanation: "The announcement channel has reached its publishing rate limit",
    },
    PUBLISHED_MESSAGE_EDIT_RATE_LIMITED: {
        code: "publishedMessageEditRateLimited",
        explanation: "The published message has reached its editing rate limit",
    },
    INVALID_CHANNEL_TYPE: {
        code: "invalidChannelType",
        explanation: "Fluxer does not allow this operation for the type of this channel",
    },
    CHANNEL_HAS_THREADS: {
        code: "channelHasThreads",
        explanation: "The channel has private threads and cannot become an announcement channel",
    },
    THREAD_ALREADY_CREATED_FOR_MESSAGE: {
        code: "threadAlreadyCreated",
        explanation: "The message already has a thread",
    },
    THREAD_ARCHIVED: {
        code: "threadArchived",
        explanation: "Fluxer does not allow this operation in an archived thread",
    },
    THREAD_LOCKED: {
        code: "threadLocked",
        explanation: "Fluxer allows only members who can manage threads to act in a locked thread",
    },
    FORUM_TAG_NAMES_MUST_BE_UNIQUE: {
        code: "forumTagNamesNotUnique",
        explanation: "Fluxer requires every tag of a forum or media channel to have a different name",
    },
    FORUM_TAG_REQUIRED: {
        code: "forumTagRequired",
        explanation: "The forum or media channel requires every post to have at least one tag",
    },
    NO_TAGS_AVAILABLE_TO_NON_MODERATORS: {
        code: "noTagsAvailable",
        explanation: "The channel requires a tag on every post but has no tag that is not moderated",
    },
    HIDE_MEDIA_DOWNLOAD_OPTION_MEDIA_ONLY: {
        code: "mediaChannelRequired",
        explanation: "Fluxer accepts the flag that hides download options only on a media channel",
    },
    WEBHOOK_FORUM_TARGET_REQUIRED: {
        code: "webhookForumTargetRequired",
        explanation: "A webhook in a forum or media channel needs either a post name or an existing post to send to",
    },
    WEBHOOK_THREAD_NAME_REQUIRES_FORUM: {
        code: "webhookThreadNameRequiresForum",
        explanation: "Fluxer accepts a post name and tags only from a webhook in a forum or media channel",
    },
    CAPTCHA_REQUIRED: { code: "captchaRequired", explanation: "Fluxer requires CAPTCHA verification" },
    INVALID_CAPTCHA: { code: "invalidCaptcha", explanation: "Fluxer rejected the CAPTCHA verification" },
    INVALID_FORM_BODY: { code: "invalidFormBody", explanation: "Fluxer rejected one or more request fields" },
    VALIDATION_ERROR: { code: "invalidFormBody", explanation: "Fluxer rejected one or more request fields" },
    UNKNOWN_APPLICATION: { code: "unknownResource", explanation: "The requested application was not found" },
    UNKNOWN_BAN: { code: "unknownBan", explanation: "The requested user is not banned in this community" },
    UNKNOWN_CHANNEL: { code: "unknownResource", explanation: "The requested channel was not found" },
    UNKNOWN_CONNECTION_PROVIDER: {
        code: "unknownConnectionProvider",
        explanation: "The requested connection provider was not found",
    },
    UNKNOWN_EMOJI: { code: "unknownResource", explanation: "The requested emoji was not found" },
    UNKNOWN_FORUM_TAG: { code: "unknownResource", explanation: "The requested forum tag was not found" },
    UNKNOWN_GUILD: { code: "unknownResource", explanation: "The requested community was not found" },
    UNKNOWN_INVITE: { code: "unknownResource", explanation: "The requested invite was not found" },
    UNKNOWN_MEMBER: { code: "unknownResource", explanation: "The requested member was not found" },
    UNKNOWN_MESSAGE: { code: "unknownResource", explanation: "The requested message was not found" },
    UNKNOWN_ROLE: { code: "unknownResource", explanation: "The requested role was not found" },
    UNKNOWN_STICKER: { code: "unknownResource", explanation: "The requested sticker was not found" },
    UNKNOWN_SOUNDBOARD_SOUND: {
        code: "unknownResource",
        explanation: "The requested soundboard sound was not found or is not available",
    },
    UNKNOWN_THREAD_MEMBER: { code: "unknownResource", explanation: "The requested thread member was not found" },
    UNKNOWN_USER: { code: "unknownResource", explanation: "The requested user was not found" },
    UNKNOWN_WEBHOOK: { code: "unknownResource", explanation: "The requested webhook was not found" },
    MISSING_OAUTH_SCOPE: { code: "missingOAuthScope", explanation: "The OAuth token lacks a required scope" },
    CANNOT_EDIT_OTHER_USER_MESSAGE: {
        code: "cannotEditOtherUserMessage",
        explanation: "Fluxer does not allow editing another user's message",
    },
    CANNOT_SEND_MESSAGES_IN_NON_TEXT_CHANNEL: {
        code: "cannotSendMessagesInNonTextChannel",
        explanation: "Fluxer does not allow messages in the requested channel type",
    },
    CONTENT_BLOCKED: { code: "contentBlocked", explanation: "Fluxer blocked the submitted content" },
    DIRECT_MESSAGES_DISABLED: {
        code: "directMessagesDisabled",
        explanation: "Direct messages are turned off on this Fluxer instance",
    },
    COMMUNITY_MEMBER_DMS_DISABLED: {
        code: "communityMemberDmsDisabled",
        explanation: "This community has direct messages between members turned off",
    },
    EXPLICIT_CONTENT_CANNOT_BE_SENT: {
        code: "explicitContentCannotBeSent",
        explanation: "Fluxer blocked explicit content for this delivery",
    },
    FILE_SIZE_TOO_LARGE: { code: "fileSizeTooLarge", explanation: "A submitted file exceeds Fluxer's limit" },
    FEATURE_TEMPORARILY_DISABLED: {
        code: "featureTemporarilyDisabled",
        explanation:
            "Fluxer has turned this operation off, either for this community or for the whole instance, such as sending messages, reactions, invites or search",
    },
    SLOWMODE_RATE_LIMITED: { code: "slowmodeRateLimited", explanation: "Fluxer's channel slowmode is active" },
    GUILD_VERIFICATION_REQUIRED: {
        code: "guildVerificationRequired",
        explanation: "Fluxer requires community verification for this operation",
    },
    GUILD_EMAIL_VERIFICATION_REQUIRED: {
        code: "guildVerificationRequired",
        explanation: "Fluxer requires community email verification for this operation",
    },
    TWO_FACTOR_REQUIRED: {
        code: "twoFactorRequired",
        explanation: "Fluxer requires two-factor authentication on the calling account for this operation",
    },
    BOT_ALREADY_IN_GUILD: { code: "botAlreadyInGuild", explanation: "The bot is already in the requested community" },
    BOT_IS_PRIVATE: { code: "botIsPrivate", explanation: "Fluxer does not allow adding this private bot" },
    NOT_A_BOT_APPLICATION: { code: "notBotApplication", explanation: "The requested application is not a bot" },
    RESOURCE_LOCKED: {
        code: "resourceLocked",
        explanation: "Fluxer has temporarily locked the requested resource",
    },
    // Fluxer checks the caller's address before every route except discovery, bots included
    // (fluxer_api/src/api/middleware/IpBanMiddleware.ts:401-418 at dceea4e2)
    GLOBAL_IP_BANNED: {
        code: "networkBlocked",
        explanation: "This Fluxer instance has banned the IP address the request came from",
    },
    GLOBAL_IP_TEMPORARILY_BANNED: {
        code: "networkBlocked",
        explanation: "This Fluxer instance has temporarily banned the IP address the request came from",
    },
    GLOBAL_NETWORK_NOT_ALLOWED: {
        code: "networkBlocked",
        explanation: "This Fluxer instance does not accept requests from the network the request came from",
    },
    ACCESS_DENIED: { code: "accessDenied", explanation: "Fluxer denied this request" },
    BAD_REQUEST: {
        code: "badRequest",
        explanation: "The request was malformed or failed a Fluxer precondition",
    },
    CONFLICT: { code: "conflict", explanation: "The request conflicts with Fluxer's current resource state" },
    FORBIDDEN: { code: "forbidden", explanation: "Fluxer forbids this request" },
    NOT_FOUND: { code: "notFound", explanation: "Fluxer could not find the requested resource" },
    RATE_LIMITED: { code: "rateLimited", explanation: "Fluxer rate-limited this request" },
    SERVICE_UNAVAILABLE: { code: "serviceUnavailable", explanation: "Fluxer service is temporarily unavailable" },
    UNAUTHORIZED: { code: "unauthorized", explanation: "Fluxer rejected the request credentials" },
    INVALID_TOKEN: { code: "unauthorized", explanation: "Fluxer rejected the request token" },
    MISSING_AUTHORIZATION: { code: "unauthorized", explanation: "Fluxer requires request credentials" },
    GONE: { code: "gone", explanation: "Fluxer reports that this resource is no longer available" },
    BAD_GATEWAY: { code: "serviceFailure", explanation: "Fluxer's gateway returned an invalid upstream response" },
    GATEWAY_TIMEOUT: { code: "serviceFailure", explanation: "Fluxer's gateway timed out" },
    INTERNAL_SERVER_ERROR: { code: "serviceFailure", explanation: "Fluxer encountered an internal error" },
    NOT_IMPLEMENTED: { code: "notImplemented", explanation: "Fluxer does not implement this operation" },
    CANNOT_EXECUTE_ON_DM: {
        code: "cannotExecuteOnDirectMessage",
        explanation: "Fluxer does not allow this operation in a direct message",
    },
    INVITES_DISABLED: { code: "invitesDisabled", explanation: "Fluxer has disabled invites for this community" },
    FEATURE_NOT_AVAILABLE_SELF_HOSTED: {
        code: "featureNotAvailableSelfHosted",
        explanation: "Fluxer does not offer this feature on this self-hosted instance",
    },
    USER_NOT_IN_VOICE: {
        code: "userNotInVoice",
        explanation: "Fluxer reports that the member is not connected to voice",
    },
    VOICE_MOVE_TARGET_UNSUPPORTED: {
        code: "voiceMoveTargetUnsupported",
        explanation: "The member's app cannot join the voice system that the destination channel currently uses",
    },
    VOICE_MOVE_P2P_CHANNEL: {
        code: "voiceMovePeerToPeer",
        explanation: "Fluxer moves nobody into an occupied channel whose participants all use peer-to-peer voice",
    },
    VOICE_MOVE_TARGET_AGE_RESTRICTED: {
        code: "voiceMoveAgeRestricted",
        explanation: "The member is not eligible for the adult content of the destination channel",
    },
    CHANNEL_MUST_BE_STAGE: {
        code: "stageChannelRequired",
        explanation: "Fluxer requires a stage channel for this operation",
    },
    STAGE_ALREADY_OPEN: {
        code: "stageAlreadyOpen",
        explanation: "The stage channel already has a live stage instance",
    },
    UNKNOWN_STAGE_INSTANCE: {
        code: "unknownStageInstance",
        explanation: "The stage channel has no live stage instance",
    },
    UNKNOWN_VOICE_STATE: {
        code: "unknownVoiceState",
        explanation: "The requested member is not connected to voice, or is in a channel this bot cannot access",
    },
    USER_NOT_IN_STAGE: {
        code: "userNotInStage",
        explanation: "Fluxer reports that the member is not connected to this stage channel",
    },
    STAGE_SPEAKERS_FULL: {
        code: "stageSpeakersFull",
        explanation: "The stage channel has reached its speaker limit",
    },
    STAGE_REQUEST_QUEUE_FULL: {
        code: "stageRequestQueueFull",
        explanation: "The stage channel has reached its raised-hand request limit",
    },
    STAGE_FULL: {
        code: "stageFull",
        explanation: "The stage channel has reached its participant limit",
    },
    STAGE_PRIVACY_LEVEL_UNSUPPORTED: {
        code: "stagePrivacyLevelUnsupported",
        explanation: "Fluxer rejected the requested stage privacy level",
    },
    UNKNOWN_GUILD_SCHEDULED_EVENT: {
        code: "unknownGuildScheduledEvent",
        explanation: "The requested community scheduled event was not found",
    },
    REQUEST_TO_SPEAK_TIMESTAMP_INVALID: {
        code: "requestToSpeakTimestampInvalid",
        explanation: "Fluxer rejected the request-to-speak timestamp",
    },
    CANNOT_CHANGE_CHANNEL_TYPE: {
        code: "cannotChangeChannelType",
        explanation: "Fluxer does not allow changing the type of this channel",
    },
    STAGE_CHANNELS_UNAVAILABLE: {
        code: "stageChannelsUnavailable",
        explanation: "Instance staff disabled stage channels for this community",
    },
    STAGE_CLIENT_UNSUPPORTED: {
        code: "stageClientUnsupported",
        explanation: "Fluxer rejected the voice join because the session does not advertise stage channel support",
    },
    STAGE_UNAVAILABLE: {
        code: "stageUnavailable",
        explanation: "Fluxer's stage media service is temporarily unavailable",
    },
    NSFW_CONTENT_AGE_RESTRICTED: {
        code: "nsfwContentAgeRestricted",
        explanation:
            "Fluxer refused age-restricted content in a channel that is not age-restricted, such as a forwarded message with age-restricted media",
    },
    SINGLE_COMMUNITY_CANNOT_LEAVE: {
        code: "singleCommunityCannotLeave",
        explanation: "This Fluxer instance runs as a single community, which members cannot leave",
    },
    DISCOVERY_DISABLED: {
        code: "discoveryDisabled",
        explanation: "Community directory discovery is turned off on this Fluxer instance",
    },
    DISCOVERY_INSUFFICIENT_MEMBERS: {
        code: "discoveryInsufficientMembers",
        explanation: "The community has fewer members than this instance requires for a discovery listing",
    },
    DISCOVERY_ALREADY_APPLIED: {
        code: "discoveryAlreadyApplied",
        explanation: "The community already has a pending or approved discovery application",
    },
    DISCOVERY_APPLICATION_NOT_FOUND: {
        code: "discoveryApplicationNotFound",
        explanation: "The community has no discovery application",
    },
    DISCOVERY_APPLICATION_ALREADY_REVIEWED: {
        code: "discoveryApplicationAlreadyReviewed",
        explanation: "Fluxer already rejected or removed this discovery application, so it can no longer be edited",
    },
    MAX_ACTIVE_THREADS: { code: "resourceLimit", explanation: "Fluxer's community active-thread limit was reached" },
    MAX_CATEGORY_CHANNELS: { code: "resourceLimit", explanation: "Fluxer's category-channel limit was reached" },
    MAX_EMOJIS: { code: "resourceLimit", explanation: "Fluxer's emoji limit was reached" },
    MAX_FORUM_TAGS: { code: "resourceLimit", explanation: "Fluxer's forum-tag limit was reached" },
    MAX_GUILD_CHANNELS: { code: "resourceLimit", explanation: "Fluxer's community channel limit was reached" },
    MAX_GUILD_MEMBERS: { code: "resourceLimit", explanation: "Fluxer's community member limit was reached" },
    MAX_GUILD_ROLES: { code: "resourceLimit", explanation: "Fluxer's community role limit was reached" },
    MAX_INVITES: { code: "resourceLimit", explanation: "Fluxer's community invite limit was reached" },
    MAX_PINNED_THREADS_IN_FORUM: {
        code: "resourceLimit",
        explanation: "Fluxer's pinned-post limit for a forum or media channel was reached",
    },
    MAX_REACTIONS: { code: "resourceLimit", explanation: "Fluxer's reaction limit was reached" },
    MAX_STICKERS: { code: "resourceLimit", explanation: "Fluxer's sticker limit was reached" },
    MAX_GUILD_SOUNDBOARD_SOUNDS: { code: "resourceLimit", explanation: "Fluxer's soundboard sound limit was reached" },
    MAX_THREAD_MEMBERS: { code: "resourceLimit", explanation: "Fluxer's thread member limit was reached" },
    MAX_WEBHOOKS_PER_CHANNEL: {
        code: "resourceLimit",
        explanation: "Fluxer's channel-webhook limit was reached",
    },
    MAX_WEBHOOKS_PER_GUILD: { code: "resourceLimit", explanation: "Fluxer's community webhook limit was reached" },
    MAX_BADGES: { code: "resourceLimit", explanation: "Fluxer's badge limit was reached" },
    MAX_GROUP_DMS: { code: "resourceLimit", explanation: "Fluxer's group direct message limit was reached" },
    MAX_GROUP_DM_RECIPIENTS: {
        code: "resourceLimit",
        explanation: "Fluxer's group direct message recipient limit was reached",
    },
    MAX_GUILDS: { code: "resourceLimit", explanation: "Fluxer's community membership limit was reached" },
    UNKNOWN_BADGE: { code: "unknownResource", explanation: "The requested badge was not found" },
    UNKNOWN_GIFT_CODE: { code: "unknownResource", explanation: "The requested gift code was not found" },
    UNKNOWN_VOICE_REGION: { code: "unknownResource", explanation: "The requested voice region was not found" },
    BOTS_CANNOT_CREATE_GUILDS: {
        code: "botsCannotCreateGuilds",
        explanation: "Fluxer does not allow bot accounts to create communities",
    },
    BOTS_CANNOT_SEND_FRIEND_REQUESTS: {
        code: "botsCannotSendFriendRequests",
        explanation: "Fluxer does not allow bot accounts to send friend requests",
    },
    CALL_ALREADY_EXISTS: {
        code: "callAlreadyExists",
        explanation: "The channel already has an active call",
    },
    CANNOT_TRANSFER_OWNERSHIP_TO_BOT: {
        code: "cannotTransferOwnershipToBot",
        explanation: "Fluxer does not allow transferring community ownership to a bot account",
    },
    DELETION_FAILED: {
        code: "deletionFailed",
        explanation: "Fluxer could not delete the requested resource",
    },
    DISCOVERY_NOT_DISCOVERABLE: {
        code: "discoveryNotDiscoverable",
        explanation: "The community is not listed in discovery",
    },
    GENERAL_ERROR: {
        code: "generalError",
        explanation: "Fluxer reported a general request error",
    },
    GROUP_DM_MATURE_CONTENT_INELIGIBLE: {
        code: "groupDmMatureContentIneligible",
        explanation: "The group direct message cannot be marked as adult content",
    },
    GROUP_DM_RECIPIENTS_NOT_ADDABLE: {
        code: "groupDmRecipientsNotAddable",
        explanation: "Fluxer refused to add one or more recipients to the group direct message",
    },
    GUILD_TEMPLATE_INVALID: {
        code: "guildTemplateInvalid",
        explanation: "The supplied community template is invalid",
    },
    INVALID_CHANNEL_TYPE_FOR_CALL: {
        code: "invalidChannelTypeForCall",
        explanation: "Fluxer does not allow calls in this channel type",
    },
    INVALID_PERMISSIONS_INTEGER: {
        code: "invalidPermissionsInteger",
        explanation: "Fluxer rejected the permission bitfield because it is not a valid integer",
    },
    INVALID_PERMISSIONS_NEGATIVE: {
        code: "invalidPermissionsNegative",
        explanation: "Fluxer rejected the permission bitfield because it is negative",
    },
    INVALID_REQUEST: {
        code: "invalidRequest",
        explanation: "Fluxer rejected the request as invalid",
    },
    INVALID_THREAD_NOTIFICATION_SETTINGS: {
        code: "invalidThreadNotificationSettings",
        explanation: "Fluxer rejected the thread notification settings",
    },
    INVALID_TIMESTAMP: {
        code: "invalidTimestamp",
        explanation: "Fluxer rejected the supplied timestamp",
    },
    MEDIA_METADATA_ERROR: {
        code: "mediaMetadataError",
        explanation: "Fluxer could not process the submitted media metadata",
    },
    METHOD_NOT_ALLOWED: {
        code: "methodNotAllowed",
        explanation: "Fluxer does not allow this HTTP method for the requested route",
    },
    NEW_CONVERSATIONS_LIMITED: {
        code: "newConversationsLimited",
        explanation: "Fluxer rate-limited creating new direct message conversations",
    },
    NO_ACTIVE_CALL: {
        code: "noActiveCall",
        explanation: "The channel does not have an active call",
    },
    PROCESSING_FAILED: {
        code: "processingFailed",
        explanation: "Fluxer failed while processing the request",
    },
    RESPONSE_VALIDATION_ERROR: {
        code: "responseValidationError",
        explanation: "Fluxer failed to validate its own response",
    },
    SEARCH_INDEX_NOT_READY: {
        code: "searchIndexNotReady",
        explanation: "Fluxer is still building the search index for this community",
    },
    SINGLE_COMMUNITY_CANNOT_CREATE_GUILDS: {
        code: "singleCommunityCannotCreateGuilds",
        explanation:
            "This Fluxer instance runs as a single community and does not allow creating additional communities",
    },
    SINGLE_COMMUNITY_CANNOT_DELETE: {
        code: "singleCommunityCannotDelete",
        explanation: "This Fluxer instance runs as a single community that cannot be deleted",
    },
    TEMPORARY_INVITE_REQUIRES_PRESENCE: {
        code: "temporaryInviteRequiresPresence",
        explanation: "Fluxer requires temporary-membership prerequisites for this invite",
    },
    UPDATE_FAILED: {
        code: "updateFailed",
        explanation: "Fluxer could not apply the requested update",
    },
    USER_BANNED_FROM_GUILD: {
        code: "userBannedFromGuild",
        explanation: "The user is banned from this community",
    },
    USER_IP_BANNED_FROM_GUILD: {
        code: "userIpBannedFromGuild",
        explanation: "The user's address is banned from this community",
    },
    VOICE_CHANNEL_FULL: {
        code: "voiceChannelFull",
        explanation: "The voice channel has reached its user limit",
    },
    WEBHOOK_FORUM_TARGET_CONFLICT: {
        code: "webhookForumTargetConflict",
        explanation: "Fluxer does not allow specifying both a thread ID and a new forum post name",
    },
    WEBHOOK_SERVICE_FORUM_UNSUPPORTED: {
        code: "webhookServiceForumUnsupported",
        explanation: "Fluxer does not allow this webhook service format in a forum or media channel",
    },
} as const satisfies Readonly<Record<ApiProviderCode, { readonly code: ApiErrorCode; readonly explanation: string }>>

/**
 * @internal Reviewed validation codes behind ApiValidationErrorDetail. Not part of the supported API
 *
 * @category Errors
 */
export const validationErrorMappings = {
    ATTACHMENT_ID_NOT_FOUND_IN_MESSAGE: "The referenced attachment ID does not exist on this message",
    ATTACHMENTS_NOT_ALLOWED_FOR_MESSAGE: "Attachments are not allowed for this message",
    CANNOT_ADD_YOURSELF_TO_GROUP_DM:
        "The calling account cannot be added as an explicit group direct message recipient",
    CANNOT_DELETE_MORE_THAN_100_MESSAGES: "Fluxer allows at most 100 messages in one deletion request",
    CANNOT_DM_YOURSELF: "A direct message cannot be opened with the calling account itself",
    CANNOT_EDIT_ATTACHMENT_METADATA: "Attachment metadata cannot be edited in this request",
    CANNOT_LEAVE_GUILD_AS_OWNER: "The community owner cannot leave the community without transferring ownership",
    CANNOT_POSITION_CHANNEL_RELATIVE_TO_ITSELF: "A channel cannot be positioned relative to itself",
    CANNOT_REFERENCE_ATTACHMENTS_WITHOUT_ATTACHMENTS:
        "Attachments cannot be referenced when no attachments are present",
    CANNOT_REORDER_EVERYONE_ROLE: "The community's default role cannot be reordered",
    CANNOT_REPLY_TO_SYSTEM_MESSAGE: "A message cannot reply to a system message",
    CANNOT_SET_HOIST_FOR_EVERYONE_ROLE: "The community's default role cannot be hoisted",
    CANNOT_SET_ICON_ON_EVERYONE_ROLE: "The community's default role cannot have an icon",
    CANNOT_SPECIFY_BOTH_BEFORE_AND_AFTER: "Fluxer does not allow both before and after pagination bounds",
    CATEGORIES_CANNOT_HAVE_PARENTS: "A category channel cannot have a parent category",
    CATEGORIES_CANNOT_HAVE_PARENT_CHANNEL: "A category channel cannot have a parent channel",
    CHANNEL_MUST_BE_DM_OR_GROUP_DM: "The target channel must be a direct message or group direct message",
    CHANNEL_MUST_BE_VOICE: "The target channel must be a voice channel",
    COLOR_VALUE_TOO_HIGH: "The color value exceeds Fluxer's maximum",
    COLOR_VALUE_TOO_LOW: "The color value is below Fluxer's minimum",
    CONTENT_EXCEEDS_MAX_LENGTH: "Submitted text exceeds Fluxer's limit",
    CUSTOM_EMOJI_NOT_FOUND: "The referenced custom emoji was not found",
    CUSTOM_STICKER_NOT_FOUND: "The referenced custom sticker was not found",
    DISCRIMINATOR_INVALID_FORMAT: "The discriminator has an invalid format",
    DISCRIMINATOR_OUT_OF_RANGE: "The discriminator is outside the allowed range",
    DUPLICATE_ATTACHMENT_IDS_NOT_ALLOWED: "Attachment identifiers must be unique",
    DUPLICATE_FILE_INDEX: "Attachment file indexes must be unique",
    DUPLICATE_RECIPIENTS_NOT_ALLOWED: "Recipient identifiers must be unique",
    EMBED_INDEX_OUT_OF_BOUNDS: "The selected embed index is out of bounds",
    EMBEDS_EXCEED_MAX_CHARACTERS: "Submitted embeds exceed Fluxer's combined text limit",
    FILE_INDEX_EXCEEDS_MAXIMUM: "An attachment file index exceeds Fluxer's limit",
    INVALID_AUDIT_LOG_REASON: "The audit-log reason is invalid",
    INVALID_BASE64_FORMAT: "The submitted base64 data has an invalid format",
    INVALID_CHANNEL_ID: "The submitted channel identifier is invalid",
    INVALID_FORMAT: "A submitted value has an invalid format",
    INVALID_IMAGE_FORMAT: "The submitted image has an unsupported or invalid format",
    INVALID_INTEGER_FORMAT: "A submitted value must be a valid integer",
    INVALID_ISO_TIMESTAMP: "A submitted value must be a valid ISO 8601 timestamp",
    INVALID_MESSAGE_DATA: "The submitted message data is invalid",
    INVALID_PARENT_CHANNEL: "The specified parent channel is invalid",
    INVALID_ROLE_ID: "The submitted role identifier is invalid",
    SELF_ASSIGNABLE_ROLE_ABOVE_EDITOR: "This role must be below the editor's highest role to grant wider access",
    SELF_ASSIGNABLE_ROLE_MANAGED: "A managed role cannot be offered as a choice",
    INVALID_RTC_REGION: "The specified voice region is invalid",
    INVALID_SNOWFLAKE: "A submitted identifier is invalid",
    INVALID_SNOWFLAKE_FORMAT: "A submitted identifier has an invalid format",
    INVALID_TIMEOUT_VALUE: "The requested timeout is invalid",
    INVALID_URL_FORMAT:
        "A submitted URL is not accepted, such as one that is not http or https, contains a user name or password, or has no top-level domain",
    MESSAGE_IDS_CANNOT_BE_EMPTY: "At least one message identifier is required",
    MESSAGES_WITH_SNAPSHOTS_CANNOT_BE_EDITED: "Forwarded messages carrying snapshots cannot be edited",
    NOT_A_VALID_UNICODE_EMOJI: "The submitted value is not a valid Unicode emoji",
    PARENT_CHANNEL_NOT_IN_GUILD: "The parent channel does not belong to this community",
    PARENT_MUST_BE_CATEGORY: "The parent channel must be a category channel",
    PARSE_AND_USERS_OR_ROLES_CANNOT_BE_USED_TOGETHER:
        "Allowed mentions cannot combine parse values with explicit user or role lists for the same kind",
    PRECEDING_CHANNEL_MUST_SHARE_PARENT: "The preceding sibling channel must share the same parent category",
    PRECEDING_CHANNEL_NOT_IN_GUILD: "The preceding sibling channel does not belong to this community",
    RECIPIENT_IDS_CANNOT_BE_EMPTY: "At least one recipient identifier is required",
    REFERENCED_ATTACHMENT_NOT_FOUND: "A referenced attachment was not found in the request",
    ROLE_ICON_AND_EMOJI_EXCLUSIVE: "A role cannot set both an image icon and a Unicode emoji icon",
    SOUNDBOARD_SOUND_DURATION_EXCEEDS_LIMIT: "The soundboard sound is longer than 5.2 seconds",
    SOUNDBOARD_SOUND_INVALID_FORMAT: "The soundboard sound is not a readable MP3 or OGG file",
    SOUNDBOARD_SOUND_SIZE_EXCEEDS_LIMIT: "The soundboard sound is larger than 512 KiB",
    SOUNDBOARD_SOUND_UPLOAD_FAILED: "Fluxer could not store the soundboard sound",
    SNOWFLAKE_OUT_OF_RANGE: "A submitted identifier is outside the allowed snowflake range",
    STAGE_CHANNEL_CANNOT_BE_PEER_TO_PEER: "A stage channel cannot use peer-to-peer voice",
    STRING_LENGTH_INVALID: "A submitted string has an invalid length",
    SYSTEM_CHANNEL_MUST_BE_IN_GUILD: "The system channel must belong to this community",
    SYSTEM_CHANNEL_MUST_BE_TEXT: "The system channel must be a text channel",
    TIMEOUT_CANNOT_EXCEED_365_DAYS: "The requested timeout exceeds Fluxer's limit",
    TOO_LARGE: "Submitted data exceeds Fluxer's limit",
    TOO_MANY_ALLOWED_DOMAINS: "The list of allowed domains exceeds Fluxer's limit",
    TOO_MANY_EMBEDS: "Too many embeds were submitted",
    TOO_MANY_FILES: "Too many files were submitted",
    UPLOADED_PARTS_MISSING: "One or more multipart attachment upload parts are missing",
    USER_IS_NOT_BANNED: "The specified user is not banned from this community",
    USER_NOT_IN_CHANNEL: "The specified user is not in this channel",
    USERNAME_INVALID_CHARACTERS: "The username contains invalid characters",
    USERNAME_LENGTH_INVALID: "The username has an invalid length",
    VALUE_MUST_BE_INTEGER_IN_RANGE: "A submitted integer is outside the allowed range",
    VANITY_URL_CODE_ALREADY_TAKEN: "The vanity URL code is already taken",
    VANITY_URL_CODE_LENGTH_INVALID: "The vanity URL code has an invalid length",
    VANITY_URL_INVALID_CHARACTERS: "The vanity URL code has invalid characters",
    VOICE_MESSAGES_ATTACHMENT_MUST_BE_AUDIO: "A voice note or an attachment with a waveform must be an audio file",
    VOICE_MESSAGES_ATTACHMENT_WAVEFORM_REQUIRED: "A voice note's attachment needs a waveform",
    VOICE_MESSAGES_ATTACHMENT_DURATION_REQUIRED: "A voice note's attachment needs a duration",
    VOICE_MESSAGES_CANNOT_HAVE_CONTENT: "A voice note cannot have message content",
    VOICE_MESSAGES_CANNOT_HAVE_EMBEDS: "A voice note cannot have embeds",
    VOICE_MESSAGES_CANNOT_HAVE_FAVORITE_MEMES: "A voice note cannot have a saved meme",
    VOICE_MESSAGES_CANNOT_HAVE_STICKERS: "A voice note cannot have stickers",
    VOICE_MESSAGES_DURATION_EXCEEDS_LIMIT: "The voice note is longer than this instance allows",
    VOICE_MESSAGES_REQUIRE_SINGLE_ATTACHMENT: "A voice note needs exactly one attachment",
    WEBHOOK_NAME_LENGTH_INVALID: "The webhook name has an invalid length",
} as const satisfies Readonly<Record<ApiValidationCode, string>>

/**
 * Stable SDK category of a recognized Fluxer API rejection, read from ApiErrorDetail.code.
 * Branch on this rather than on providerCode when several server codes mean the same thing, such as every resource limit.
 * Announcement, follow, channel conversion and publishing preconditions have distinct categories. Publishing and
 * published-message editing limits are separate from the general rateLimited category. Thread state, forum tag and
 * webhook post preconditions also have distinct categories, while the thread, tag and pinned-post limits join
 * resourceLimit and a missing forum tag or thread member joins unknownResource.
 * The name cannotModifySystemWebhook comes from Fluxer's code. Fluxer sends it for system messages, not webhooks
 *
 * @category Errors
 */
export type ApiErrorCode =
    | "unknownPollAnswer"
    | "selfAssignableRolesUnavailable"
    | "pollExpired"
    | "notAPollMessage"
    | "maxSelfAssignedRoles"
    | "managedRoleCannotBeAssigned"
    | "managedRoleCannotBeDeleted"
    | "discoveryApplicationsPaused"
    | "cannotSendPollInPersonalNotes"
    | "cannotSendPollInChannel"
    | "cannotForwardPoll"
    | "cannotEndOtherUsersPoll"
    | "cannotEditPollMessage"
    | "botsCannotVote"
    | "missingAccess"
    | "missingPermissions"
    | "communicationDisabled"
    | "cannotSendMessagesToUser"
    | "cannotSendEmptyMessage"
    | "cannotModifySystemWebhook"
    | "announcementChannelRequired"
    | "channelAlreadyFollowed"
    | "channelHasFollowedChannels"
    | "channelTypeConversionNotSupported"
    | "followTargetContentWarningRequired"
    | "followTargetNotAgeRestricted"
    | "invalidFollowTargetChannel"
    | "messageAlreadyCrossposted"
    | "messageNotCrosspostable"
    | "messageCrosspostRateLimited"
    | "publishedMessageEditRateLimited"
    | "invalidChannelType"
    | "channelHasThreads"
    | "threadAlreadyCreated"
    | "threadArchived"
    | "threadLocked"
    | "forumTagNamesNotUnique"
    | "forumTagRequired"
    | "noTagsAvailable"
    | "mediaChannelRequired"
    | "webhookForumTargetRequired"
    | "webhookThreadNameRequiresForum"
    | "captchaRequired"
    | "invalidCaptcha"
    | "invalidFormBody"
    | "unknownBan"
    | "unknownConnectionProvider"
    | "unknownResource"
    | "missingOAuthScope"
    | "cannotEditOtherUserMessage"
    | "cannotSendMessagesInNonTextChannel"
    | "contentBlocked"
    | "communityMemberDmsDisabled"
    | "directMessagesDisabled"
    | "explicitContentCannotBeSent"
    | "fileSizeTooLarge"
    | "featureTemporarilyDisabled"
    | "slowmodeRateLimited"
    | "guildVerificationRequired"
    | "twoFactorRequired"
    | "botAlreadyInGuild"
    | "botIsPrivate"
    | "notBotApplication"
    | "resourceLocked"
    | "networkBlocked"
    | "accessDenied"
    | "badRequest"
    | "conflict"
    | "forbidden"
    | "notFound"
    | "rateLimited"
    | "serviceUnavailable"
    | "unauthorized"
    | "gone"
    | "serviceFailure"
    | "notImplemented"
    | "cannotExecuteOnDirectMessage"
    | "invitesDisabled"
    | "featureNotAvailableSelfHosted"
    | "userNotInVoice"
    | "voiceMoveTargetUnsupported"
    | "voiceMovePeerToPeer"
    | "voiceMoveAgeRestricted"
    | "stageChannelRequired"
    | "stageAlreadyOpen"
    | "unknownStageInstance"
    | "unknownVoiceState"
    | "userNotInStage"
    | "stageSpeakersFull"
    | "stageRequestQueueFull"
    | "stageFull"
    | "stagePrivacyLevelUnsupported"
    | "unknownGuildScheduledEvent"
    | "requestToSpeakTimestampInvalid"
    | "cannotChangeChannelType"
    | "stageChannelsUnavailable"
    | "stageClientUnsupported"
    | "stageUnavailable"
    | "nsfwContentAgeRestricted"
    | "singleCommunityCannotLeave"
    | "discoveryDisabled"
    | "discoveryInsufficientMembers"
    | "discoveryAlreadyApplied"
    | "discoveryApplicationNotFound"
    | "discoveryApplicationAlreadyReviewed"
    | "botsCannotCreateGuilds"
    | "botsCannotSendFriendRequests"
    | "callAlreadyExists"
    | "cannotTransferOwnershipToBot"
    | "deletionFailed"
    | "discoveryNotDiscoverable"
    | "generalError"
    | "groupDmMatureContentIneligible"
    | "groupDmRecipientsNotAddable"
    | "guildTemplateInvalid"
    | "invalidChannelTypeForCall"
    | "invalidPermissionsInteger"
    | "invalidPermissionsNegative"
    | "invalidRequest"
    | "invalidThreadNotificationSettings"
    | "invalidTimestamp"
    | "mediaMetadataError"
    | "methodNotAllowed"
    | "newConversationsLimited"
    | "noActiveCall"
    | "processingFailed"
    | "responseValidationError"
    | "searchIndexNotReady"
    | "singleCommunityCannotCreateGuilds"
    | "singleCommunityCannotDelete"
    | "temporaryInviteRequiresPresence"
    | "updateFailed"
    | "userBannedFromGuild"
    | "userIpBannedFromGuild"
    | "voiceChannelFull"
    | "webhookForumTargetConflict"
    | "webhookServiceForumUnsupported"
    | "resourceLimit"

/**
 * Exact Fluxer server code that the SDK recognizes, read from ApiErrorDetail.providerCode.
 * An unrecognized server code produces no ApiErrorDetail
 *
 * @category Errors
 */
export type ApiProviderCode =
    | "UNKNOWN_POLL_ANSWER"
    | "SELF_ASSIGNABLE_ROLES_UNAVAILABLE"
    | "POLL_EXPIRED"
    | "NOT_A_POLL_MESSAGE"
    | "MAX_SELF_ASSIGNED_ROLES"
    | "MANAGED_ROLE_CANNOT_BE_ASSIGNED"
    | "MANAGED_ROLE_CANNOT_BE_DELETED"
    | "DISCOVERY_APPLICATIONS_PAUSED"
    | "CANNOT_SEND_POLL_IN_PERSONAL_NOTES"
    | "CANNOT_SEND_POLL_IN_CHANNEL"
    | "CANNOT_FORWARD_POLL"
    | "CANNOT_END_OTHER_USERS_POLL"
    | "CANNOT_EDIT_POLL_MESSAGE"
    | "BOTS_CANNOT_VOTE"
    | "MISSING_ACCESS"
    | "MISSING_PERMISSIONS"
    | "COMMUNICATION_DISABLED"
    | "CANNOT_SEND_MESSAGES_TO_USER"
    | "CANNOT_SEND_EMPTY_MESSAGE"
    | "CANNOT_MODIFY_SYSTEM_WEBHOOK"
    | "ANNOUNCEMENT_CHANNEL_REQUIRED"
    | "CHANNEL_ALREADY_FOLLOWED"
    | "CHANNEL_HAS_FOLLOWED_CHANNELS"
    | "CHANNEL_TYPE_CONVERSION_NOT_SUPPORTED"
    | "FOLLOW_TARGET_CONTENT_WARNING_REQUIRED"
    | "FOLLOW_TARGET_NOT_AGE_RESTRICTED"
    | "INVALID_FOLLOW_TARGET_CHANNEL"
    | "MESSAGE_ALREADY_CROSSPOSTED"
    | "MESSAGE_NOT_CROSSPOSTABLE"
    | "MESSAGE_CROSSPOST_RATE_LIMITED"
    | "PUBLISHED_MESSAGE_EDIT_RATE_LIMITED"
    | "INVALID_CHANNEL_TYPE"
    | "CHANNEL_HAS_THREADS"
    | "THREAD_ALREADY_CREATED_FOR_MESSAGE"
    | "THREAD_ARCHIVED"
    | "THREAD_LOCKED"
    | "FORUM_TAG_NAMES_MUST_BE_UNIQUE"
    | "FORUM_TAG_REQUIRED"
    | "NO_TAGS_AVAILABLE_TO_NON_MODERATORS"
    | "HIDE_MEDIA_DOWNLOAD_OPTION_MEDIA_ONLY"
    | "WEBHOOK_FORUM_TARGET_REQUIRED"
    | "WEBHOOK_THREAD_NAME_REQUIRES_FORUM"
    | "CAPTCHA_REQUIRED"
    | "INVALID_CAPTCHA"
    | "INVALID_FORM_BODY"
    | "VALIDATION_ERROR"
    | "UNKNOWN_APPLICATION"
    | "UNKNOWN_BAN"
    | "UNKNOWN_CHANNEL"
    | "UNKNOWN_CONNECTION_PROVIDER"
    | "UNKNOWN_EMOJI"
    | "UNKNOWN_FORUM_TAG"
    | "UNKNOWN_GUILD"
    | "UNKNOWN_INVITE"
    | "UNKNOWN_MEMBER"
    | "UNKNOWN_MESSAGE"
    | "UNKNOWN_ROLE"
    | "UNKNOWN_STICKER"
    | "UNKNOWN_SOUNDBOARD_SOUND"
    | "UNKNOWN_THREAD_MEMBER"
    | "UNKNOWN_USER"
    | "UNKNOWN_WEBHOOK"
    | "MISSING_OAUTH_SCOPE"
    | "CANNOT_EDIT_OTHER_USER_MESSAGE"
    | "CANNOT_SEND_MESSAGES_IN_NON_TEXT_CHANNEL"
    | "CONTENT_BLOCKED"
    | "COMMUNITY_MEMBER_DMS_DISABLED"
    | "DIRECT_MESSAGES_DISABLED"
    | "EXPLICIT_CONTENT_CANNOT_BE_SENT"
    | "FILE_SIZE_TOO_LARGE"
    | "FEATURE_TEMPORARILY_DISABLED"
    | "SLOWMODE_RATE_LIMITED"
    | "GUILD_VERIFICATION_REQUIRED"
    | "GUILD_EMAIL_VERIFICATION_REQUIRED"
    | "TWO_FACTOR_REQUIRED"
    | "BOT_ALREADY_IN_GUILD"
    | "BOT_IS_PRIVATE"
    | "NOT_A_BOT_APPLICATION"
    | "RESOURCE_LOCKED"
    | "GLOBAL_IP_BANNED"
    | "GLOBAL_IP_TEMPORARILY_BANNED"
    | "GLOBAL_NETWORK_NOT_ALLOWED"
    | "ACCESS_DENIED"
    | "BAD_REQUEST"
    | "CONFLICT"
    | "FORBIDDEN"
    | "NOT_FOUND"
    | "RATE_LIMITED"
    | "SERVICE_UNAVAILABLE"
    | "UNAUTHORIZED"
    | "INVALID_TOKEN"
    | "MISSING_AUTHORIZATION"
    | "GONE"
    | "BAD_GATEWAY"
    | "GATEWAY_TIMEOUT"
    | "INTERNAL_SERVER_ERROR"
    | "NOT_IMPLEMENTED"
    | "CANNOT_EXECUTE_ON_DM"
    | "INVITES_DISABLED"
    | "FEATURE_NOT_AVAILABLE_SELF_HOSTED"
    | "USER_NOT_IN_VOICE"
    | "VOICE_MOVE_TARGET_UNSUPPORTED"
    | "VOICE_MOVE_P2P_CHANNEL"
    | "VOICE_MOVE_TARGET_AGE_RESTRICTED"
    | "CHANNEL_MUST_BE_STAGE"
    | "STAGE_ALREADY_OPEN"
    | "UNKNOWN_STAGE_INSTANCE"
    | "UNKNOWN_VOICE_STATE"
    | "USER_NOT_IN_STAGE"
    | "STAGE_SPEAKERS_FULL"
    | "STAGE_REQUEST_QUEUE_FULL"
    | "STAGE_FULL"
    | "STAGE_PRIVACY_LEVEL_UNSUPPORTED"
    | "UNKNOWN_GUILD_SCHEDULED_EVENT"
    | "REQUEST_TO_SPEAK_TIMESTAMP_INVALID"
    | "CANNOT_CHANGE_CHANNEL_TYPE"
    | "STAGE_CHANNELS_UNAVAILABLE"
    | "STAGE_CLIENT_UNSUPPORTED"
    | "STAGE_UNAVAILABLE"
    | "NSFW_CONTENT_AGE_RESTRICTED"
    | "SINGLE_COMMUNITY_CANNOT_LEAVE"
    | "DISCOVERY_DISABLED"
    | "DISCOVERY_INSUFFICIENT_MEMBERS"
    | "DISCOVERY_ALREADY_APPLIED"
    | "DISCOVERY_APPLICATION_NOT_FOUND"
    | "DISCOVERY_APPLICATION_ALREADY_REVIEWED"
    | "MAX_ACTIVE_THREADS"
    | "MAX_CATEGORY_CHANNELS"
    | "MAX_EMOJIS"
    | "MAX_FORUM_TAGS"
    | "MAX_GUILD_CHANNELS"
    | "MAX_GUILD_MEMBERS"
    | "MAX_GUILD_ROLES"
    | "MAX_INVITES"
    | "MAX_PINNED_THREADS_IN_FORUM"
    | "MAX_REACTIONS"
    | "MAX_STICKERS"
    | "MAX_GUILD_SOUNDBOARD_SOUNDS"
    | "MAX_THREAD_MEMBERS"
    | "MAX_WEBHOOKS_PER_CHANNEL"
    | "MAX_WEBHOOKS_PER_GUILD"
    | "MAX_BADGES"
    | "MAX_GROUP_DMS"
    | "MAX_GROUP_DM_RECIPIENTS"
    | "MAX_GUILDS"
    | "UNKNOWN_BADGE"
    | "UNKNOWN_GIFT_CODE"
    | "UNKNOWN_VOICE_REGION"
    | "BOTS_CANNOT_CREATE_GUILDS"
    | "BOTS_CANNOT_SEND_FRIEND_REQUESTS"
    | "CALL_ALREADY_EXISTS"
    | "CANNOT_TRANSFER_OWNERSHIP_TO_BOT"
    | "DELETION_FAILED"
    | "DISCOVERY_NOT_DISCOVERABLE"
    | "GENERAL_ERROR"
    | "GROUP_DM_MATURE_CONTENT_INELIGIBLE"
    | "GROUP_DM_RECIPIENTS_NOT_ADDABLE"
    | "GUILD_TEMPLATE_INVALID"
    | "INVALID_CHANNEL_TYPE_FOR_CALL"
    | "INVALID_PERMISSIONS_INTEGER"
    | "INVALID_PERMISSIONS_NEGATIVE"
    | "INVALID_REQUEST"
    | "INVALID_THREAD_NOTIFICATION_SETTINGS"
    | "INVALID_TIMESTAMP"
    | "MEDIA_METADATA_ERROR"
    | "METHOD_NOT_ALLOWED"
    | "NEW_CONVERSATIONS_LIMITED"
    | "NO_ACTIVE_CALL"
    | "PROCESSING_FAILED"
    | "RESPONSE_VALIDATION_ERROR"
    | "SEARCH_INDEX_NOT_READY"
    | "SINGLE_COMMUNITY_CANNOT_CREATE_GUILDS"
    | "SINGLE_COMMUNITY_CANNOT_DELETE"
    | "TEMPORARY_INVITE_REQUIRES_PRESENCE"
    | "UPDATE_FAILED"
    | "USER_BANNED_FROM_GUILD"
    | "USER_IP_BANNED_FROM_GUILD"
    | "VOICE_CHANNEL_FULL"
    | "WEBHOOK_FORUM_TARGET_CONFLICT"
    | "WEBHOOK_SERVICE_FORUM_UNSUPPORTED"

/**
 * Exact Fluxer validation code that the SDK recognizes, read from ApiValidationErrorDetail.providerCode.
 * An unrecognized validation code stays in validationErrors with a generic explanation when it has a safe code shape
 *
 * @category Errors
 */
export type ApiValidationCode =
    | "ATTACHMENT_ID_NOT_FOUND_IN_MESSAGE"
    | "ATTACHMENTS_NOT_ALLOWED_FOR_MESSAGE"
    | "CANNOT_ADD_YOURSELF_TO_GROUP_DM"
    | "CANNOT_DELETE_MORE_THAN_100_MESSAGES"
    | "CANNOT_DM_YOURSELF"
    | "CANNOT_EDIT_ATTACHMENT_METADATA"
    | "CANNOT_LEAVE_GUILD_AS_OWNER"
    | "CANNOT_POSITION_CHANNEL_RELATIVE_TO_ITSELF"
    | "CANNOT_REFERENCE_ATTACHMENTS_WITHOUT_ATTACHMENTS"
    | "CANNOT_REORDER_EVERYONE_ROLE"
    | "CANNOT_REPLY_TO_SYSTEM_MESSAGE"
    | "CANNOT_SET_HOIST_FOR_EVERYONE_ROLE"
    | "CANNOT_SET_ICON_ON_EVERYONE_ROLE"
    | "CANNOT_SPECIFY_BOTH_BEFORE_AND_AFTER"
    | "CATEGORIES_CANNOT_HAVE_PARENTS"
    | "CATEGORIES_CANNOT_HAVE_PARENT_CHANNEL"
    | "CHANNEL_MUST_BE_DM_OR_GROUP_DM"
    | "CHANNEL_MUST_BE_VOICE"
    | "COLOR_VALUE_TOO_HIGH"
    | "COLOR_VALUE_TOO_LOW"
    | "CONTENT_EXCEEDS_MAX_LENGTH"
    | "CUSTOM_EMOJI_NOT_FOUND"
    | "CUSTOM_STICKER_NOT_FOUND"
    | "DISCRIMINATOR_INVALID_FORMAT"
    | "DISCRIMINATOR_OUT_OF_RANGE"
    | "DUPLICATE_ATTACHMENT_IDS_NOT_ALLOWED"
    | "DUPLICATE_FILE_INDEX"
    | "DUPLICATE_RECIPIENTS_NOT_ALLOWED"
    | "EMBED_INDEX_OUT_OF_BOUNDS"
    | "EMBEDS_EXCEED_MAX_CHARACTERS"
    | "FILE_INDEX_EXCEEDS_MAXIMUM"
    | "INVALID_AUDIT_LOG_REASON"
    | "INVALID_BASE64_FORMAT"
    | "INVALID_CHANNEL_ID"
    | "INVALID_FORMAT"
    | "INVALID_IMAGE_FORMAT"
    | "INVALID_INTEGER_FORMAT"
    | "INVALID_ISO_TIMESTAMP"
    | "INVALID_MESSAGE_DATA"
    | "INVALID_PARENT_CHANNEL"
    | "INVALID_ROLE_ID"
    | "SELF_ASSIGNABLE_ROLE_ABOVE_EDITOR"
    | "SELF_ASSIGNABLE_ROLE_MANAGED"
    | "INVALID_RTC_REGION"
    | "INVALID_SNOWFLAKE"
    | "INVALID_SNOWFLAKE_FORMAT"
    | "INVALID_TIMEOUT_VALUE"
    | "INVALID_URL_FORMAT"
    | "MESSAGE_IDS_CANNOT_BE_EMPTY"
    | "MESSAGES_WITH_SNAPSHOTS_CANNOT_BE_EDITED"
    | "NOT_A_VALID_UNICODE_EMOJI"
    | "PARENT_CHANNEL_NOT_IN_GUILD"
    | "PARENT_MUST_BE_CATEGORY"
    | "PARSE_AND_USERS_OR_ROLES_CANNOT_BE_USED_TOGETHER"
    | "PRECEDING_CHANNEL_MUST_SHARE_PARENT"
    | "PRECEDING_CHANNEL_NOT_IN_GUILD"
    | "RECIPIENT_IDS_CANNOT_BE_EMPTY"
    | "REFERENCED_ATTACHMENT_NOT_FOUND"
    | "ROLE_ICON_AND_EMOJI_EXCLUSIVE"
    | "SOUNDBOARD_SOUND_DURATION_EXCEEDS_LIMIT"
    | "SOUNDBOARD_SOUND_INVALID_FORMAT"
    | "SOUNDBOARD_SOUND_SIZE_EXCEEDS_LIMIT"
    | "SOUNDBOARD_SOUND_UPLOAD_FAILED"
    | "SNOWFLAKE_OUT_OF_RANGE"
    | "STAGE_CHANNEL_CANNOT_BE_PEER_TO_PEER"
    | "STRING_LENGTH_INVALID"
    | "SYSTEM_CHANNEL_MUST_BE_IN_GUILD"
    | "SYSTEM_CHANNEL_MUST_BE_TEXT"
    | "TIMEOUT_CANNOT_EXCEED_365_DAYS"
    | "TOO_LARGE"
    | "TOO_MANY_ALLOWED_DOMAINS"
    | "TOO_MANY_EMBEDS"
    | "TOO_MANY_FILES"
    | "UPLOADED_PARTS_MISSING"
    | "USER_IS_NOT_BANNED"
    | "USER_NOT_IN_CHANNEL"
    | "USERNAME_INVALID_CHARACTERS"
    | "USERNAME_LENGTH_INVALID"
    | "VALUE_MUST_BE_INTEGER_IN_RANGE"
    | "VANITY_URL_CODE_ALREADY_TAKEN"
    | "VANITY_URL_CODE_LENGTH_INVALID"
    | "VANITY_URL_INVALID_CHARACTERS"
    | "VOICE_MESSAGES_ATTACHMENT_MUST_BE_AUDIO"
    | "VOICE_MESSAGES_ATTACHMENT_WAVEFORM_REQUIRED"
    | "VOICE_MESSAGES_ATTACHMENT_DURATION_REQUIRED"
    | "VOICE_MESSAGES_CANNOT_HAVE_CONTENT"
    | "VOICE_MESSAGES_CANNOT_HAVE_EMBEDS"
    | "VOICE_MESSAGES_CANNOT_HAVE_FAVORITE_MEMES"
    | "VOICE_MESSAGES_CANNOT_HAVE_STICKERS"
    | "VOICE_MESSAGES_DURATION_EXCEEDS_LIMIT"
    | "VOICE_MESSAGES_REQUIRE_SINGLE_ATTACHMENT"
    | "WEBHOOK_NAME_LENGTH_INVALID"

/** A validation error reported by Fluxer, with a fixed SDK explanation.
 * This is a server rejection, not a problem found by local input checks.
 * It includes the rejected field path when Fluxer supplied one, but never the rejected value or localized server message
 *
 * @category Errors
 */
export interface ApiValidationErrorDetail {
    /**
     * Fluxer validation code. A code this SDK version does not recognize is kept when it is an uppercase code of at most
     * 64 characters, with a generic explanation, so its field path is not lost. An empty string when Fluxer named the
     * field without a code
     */
    readonly providerCode: ApiValidationCode | (string & {})
    /** Fixed SDK explanation of the validation code */
    readonly explanation: string
    /** Request field path that Fluxer rejected, such as embeds.0.title, when supplied in a plain dotted form */
    readonly path?: string
}

/**
 * Safe details about a Fluxer API rejection, available in an operation error's apiError field.
 * The code is the SDK's category. The providerCode is the exact server code that the SDK recognizes.
 * The explanation is fixed SDK text, not the server's message or text to show directly to users.
 * If the SDK does not recognize the server code, apiError is null rather than containing unreviewed text, and the
 * error's details.providerCode names the unrecognized code when it is an uppercase code of at most 64 characters.
 * For form errors, validationErrors contains at most 32 validation codes with their field paths, without messages or rejected values.
 * For a reached limit, limit carries Fluxer's number, and for a refused group conversation, refusedRecipients names each
 * refused account with the reason.
 * These details never contain the response body, localized message, rejected form value or private caller data.
 * Responses from presigned upload destinations do not receive this classification
 *
 * For code missingPermissions, the operation error's details.requiredPermissions lists the permissions whose absence
 * Fluxer answers this way for the failed operation, as keys of Permissions such as SendMessages, and the error's hint
 * names them. A bot without View channel gets UNKNOWN_CHANNEL (HTTP 404) instead, and one without Read message history
 * gets UNKNOWN_MESSAGE (HTTP 404), so those two are usually not listed.
 * Fluxer does not report which one is missing, so the bot may already have some of them. The list covers the
 * operation's usual path, and the hint adds other checks behind the same rejection, such as role hierarchy or a
 * permission that only some inputs need. Other rejections, rest.request and operations whose checks depend on data the
 * SDK does not have, such as who created an emoji, carry no details.requiredPermissions and keep a general hint
 *
 * @example
 * ```ts
 * import type { ApiErrorDetail } from "@neontechspace/fluxerly"
 *
 * export function formatApiErrorDetail(detail: ApiErrorDetail): string {
 *     // Branch on the category, which groups related server codes such as every resource limit
 *     if (detail.code === "resourceLimit") return `Limit reached: ${detail.explanation}`
 *     const fields = detail.validationErrors?.map((error) => error.path ?? error.providerCode) ?? []
 *     return `${detail.providerCode}: ${detail.explanation}${fields.length > 0 ? ` (${fields.join(", ")})` : ""}`
 * }
 * ```
 *
 * @category Errors
 */
export interface ApiErrorDetail {
    /** Stable SDK category for this recognized rejection. Several Fluxer codes can share one category */
    readonly code: ApiErrorCode
    /** Exact recognized Fluxer server code */
    readonly providerCode: ApiProviderCode
    /** Fixed SDK explanation, never Fluxer's localized response text */
    readonly explanation: string
    /**
     * Present only when code is invalidFormBody. Holds at most 32 validation codes with field paths, without Fluxer
     * messages or rejected values
     */
    readonly validationErrors?: readonly ApiValidationErrorDetail[]
    /**
     * The limit that Fluxer applied, such as 250 roles for MAX_GUILD_ROLES. Present only when Fluxer sends the number,
     * which it does for roles, invites, webhooks, badges, forum tags, active and pinned threads, thread members,
     * self-assigned roles and group conversations
     */
    readonly limit?: number
    /**
     * The accounts Fluxer refused for a group conversation and why, at most 100. Present only for
     * GROUP_DM_RECIPIENTS_NOT_ADDABLE. Open the conversation again without them to include everyone else
     */
    readonly refusedRecipients?: readonly ApiRefusedRecipient[]
}

/** One account that Fluxer refused as a member of a group conversation
 *
 * @category Errors
 */
export interface ApiRefusedRecipient {
    /** Decimal account ID from the request */
    readonly userId: string
    /**
     * Why Fluxer refused it: The account does not exist, a block stands between the two accounts, they are not friends,
     * or the account does not allow being added. Absent for a reason this SDK version does not know
     */
    readonly reason?: "unknownUser" | "blocked" | "notFriends" | "groupDmAddDisabled"
}

/** Shape of a Fluxer error code that is safe to keep even when this SDK version does not describe it */
const providerCodePattern = /^[A-Z][A-Z0-9_]{0,63}$/

/** The explanation of a validation entry that names a field without a code */
const uncodedExplanation = "Fluxer rejected this field without a code"

function validationDetails(value: unknown): readonly ApiValidationErrorDetail[] {
    if (!Array.isArray(value)) return Object.freeze([])
    const details: ApiValidationErrorDetail[] = []
    for (const item of value) {
        if (details.length === 32 || !record(item)) continue
        const path =
            typeof item.path === "string" &&
            /^[A-Za-z_][A-Za-z0-9_]*(?:\.(?:[A-Za-z_][A-Za-z0-9_]*|\d{1,4})){0,8}$/.test(item.path)
                ? item.path
                : undefined
        // Fluxer's schema makes the code optional, and some checks name only the field, such as a badge cursor
        // (fluxer_common/js/fluxer-schema/src/domains/common/ErrorSchemas.ts:6-10)
        if (item.code === undefined && path !== undefined) {
            details.push(Object.freeze({ providerCode: "", explanation: uncodedExplanation, path }))
            continue
        }
        if (typeof item.code !== "string") continue
        const known = Object.hasOwn(validationErrorMappings, item.code)
        if (!known && !providerCodePattern.test(item.code)) continue
        const explanation = known
            ? validationErrorMappings[item.code as keyof typeof validationErrorMappings]
            : "Fluxer rejected this field with a code that this SDK version does not describe"
        details.push(
            Object.freeze({
                providerCode: item.code,
                explanation,
                ...(path === undefined ? {} : { path }),
            }),
        )
    }
    return Object.freeze(details)
}

/** The response field that carries the applied limit, by error code
 * (fluxer_common/js/fluxer-errors/src/domains at dceea4e2, the Max*Error classes with a data object)
 */
const limitFields: Readonly<Record<string, string>> = {
    MAX_ACTIVE_THREADS: "max_active_threads",
    MAX_BADGES: "max_badges",
    MAX_FORUM_TAGS: "max_forum_tags",
    MAX_GROUP_DMS: "max_group_dms",
    MAX_GROUP_DM_RECIPIENTS: "max_recipients",
    MAX_GUILD_ROLES: "max_guild_roles",
    MAX_INVITES: "max_guild_invites",
    MAX_PINNED_THREADS_IN_FORUM: "max_pinned_threads",
    MAX_SELF_ASSIGNED_ROLES: "max_roles",
    MAX_THREAD_MEMBERS: "max_thread_members",
    MAX_WEBHOOKS_PER_CHANNEL: "max_webhooks_per_channel",
    MAX_WEBHOOKS_PER_GUILD: "max_webhooks_per_guild",
}

function appliedLimit(body: Record<string, unknown>, code: string): number | undefined {
    const value = Object.hasOwn(limitFields, code) ? body[limitFields[code]!] : undefined
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

/** Fluxer's reasons (fluxer_common/js/fluxer-errors/src/domains/channel/GroupDmRecipientsNotAddableError.ts:6 at dceea4e2) */
const recipientReasons = new Map<unknown, NonNullable<ApiRefusedRecipient["reason"]>>([
    ["unknown_user", "unknownUser"],
    ["blocked", "blocked"],
    ["not_friends", "notFriends"],
    ["group_dm_add_disabled", "groupDmAddDisabled"],
])

function refusedRecipients(value: unknown): readonly ApiRefusedRecipient[] | undefined {
    if (!Array.isArray(value)) return undefined
    const refused: ApiRefusedRecipient[] = []
    for (const item of value.slice(0, 100)) {
        if (!record(item) || !identifier(item.user_id)) continue
        const reason = recipientReasons.get(item.reason)
        refused.push(Object.freeze({ userId: item.user_id, ...(reason === undefined ? {} : { reason }) }))
    }
    return Object.freeze(refused)
}

/** Return frozen, SDK-written details only for recognized Fluxer response codes. Return null for unknown codes */
export function apiErrorDetail(body: unknown): ApiErrorDetail | null {
    if (!record(body) || typeof body.code !== "string") return null
    if (!Object.hasOwn(apiErrorMappings, body.code)) return null
    const mapped = apiErrorMappings[body.code as keyof typeof apiErrorMappings]
    const limit = appliedLimit(body, body.code)
    const recipients =
        body.code === "GROUP_DM_RECIPIENTS_NOT_ADDABLE" ? refusedRecipients(body.unaddable_recipients) : undefined
    const detail = {
        code: mapped.code,
        providerCode: body.code,
        explanation: mapped.explanation,
        ...(body.code === "INVALID_FORM_BODY" || body.code === "VALIDATION_ERROR"
            ? { validationErrors: validationDetails(body.errors) }
            : {}),
        ...(limit === undefined ? {} : { limit }),
        ...(recipients === undefined ? {} : { refusedRecipients: recipients }),
    }
    return Object.freeze(detail) as ApiErrorDetail
}

/** @internal A Fluxer error code that apiErrorDetail does not recognize but that is safe to show, or null */
export function unrecognizedProviderCode(body: unknown): string | null {
    if (!record(body) || typeof body.code !== "string" || Object.hasOwn(apiErrorMappings, body.code)) return null
    return providerCodePattern.test(body.code) ? body.code : null
}

/**
 * @internal Suggested fixes by API error category. The rejection's explanation says what Fluxer refused, and this text
 * says what to change
 */
const apiErrorHints: Readonly<Record<ApiErrorCode, string>> = /* @__PURE__ */ (() => ({
    unknownPollAnswer: "Use an answer ID from the selected poll",
    selfAssignableRolesUnavailable: "Check the self-assignable roles rollout and guild settings",
    pollExpired: "Fetch the latest message to check the results",
    notAPollMessage: "Choose a message with a poll",
    maxSelfAssignedRoles: "Remove a selected role from this section before adding another",
    managedRoleCannotBeAssigned: "Choose an ordinary community role for manual changes",
    managedRoleCannotBeDeleted: "Leave the managed role in place while its bot belongs to the community",
    discoveryApplicationsPaused: "Wait for the instance to resume discovery applications",
    cannotSendPollInPersonalNotes: "Send the poll to a supported message channel",
    cannotSendPollInChannel: "Choose a channel that supports polls",
    cannotForwardPoll: "Share a link to the original message",
    cannotEndOtherUsersPoll: "Choose an active poll sent by this bot",
    cannotEditPollMessage: "Send a new poll with the corrected question or choices",
    botsCannotVote: "Use messages.fetchPollVoters to read visible votes instead",
    missingPermissions:
        "Grant the bot's role the permission this operation needs in the community settings or the channel's permission overrides",
    missingAccess: `Give the bot's role ${label("ViewChannel")} for this channel or its category, and check that the bot is still in the community. For a private thread, ask a thread member to add the bot, or grant ${label("ManageThreads")} in the parent channel. Hidden community channels can also return UNKNOWN_CHANNEL (HTTP 404) instead`,
    unknownBan:
        "The user has no active ban in this community. Check the user ID, or list active bans with members.fetchBans",
    unknownConnectionProvider:
        "Check the connection provider ID. The provider may be removed or turned off on this instance",
    unknownResource:
        "Check the ID. The resource may be deleted or hidden from this bot, because Fluxer returns UNKNOWN_CHANNEL (HTTP 404) for a channel the bot cannot view",
    notFound:
        "Check the ID. The resource may be deleted or hidden from this bot, because Fluxer returns UNKNOWN_CHANNEL (HTTP 404) for a channel the bot cannot view",
    unauthorized:
        "Check the configured credential. A valid bot token can also be rejected when the application owner's account is closed, disabled or limited (ACCOUNT_LIMITED). For OAuth, check whether the authorizing user's account is closed or temporarily banned. A new token does not fix an account-standing rejection. The rejection alone does not identify the cause",
    invalidFormBody:
        "Correct the fields named in the message. The error's apiError.validationErrors lists them as data",
    cannotSendMessagesToUser: "The user does not accept direct messages from this bot, so retrying does not help",
    communityMemberDmsDisabled:
        "This community has MEMBER_DMS_DISABLED enabled, so retrying does not help unless a community administrator turns it off or the recipient already accepts direct messages",
    directMessagesDisabled:
        "This Fluxer instance has turned off direct messages, so retrying does not help. Ask its administrator if bots should be able to send them",
    communicationDisabled:
        "The bot is timed out in this community. Wait for the timeout to end, or ask a moderator to remove it",
    contentBlocked:
        "This instance's content filter blocked text, a link or a file in the request. Change or remove the blocked content and send again",
    cannotModifySystemWebhook: "Use an ordinary message or reply instead of a system message",
    cannotSendEmptyMessage: "Include content, an embed, an attachment or a sticker",
    announcementChannelRequired: "Use an announcement channel as the source of this operation",
    channelAlreadyFollowed: "Keep the existing follow or choose a destination that does not already follow this source",
    channelHasFollowedChannels: "Remove the channel-follower webhooks from this channel before converting it",
    channelTypeConversionNotSupported:
        "Convert only between community text and announcement channels, using the channel's current type as the source",
    followTargetContentWarningRequired:
        "Use a destination with a content warning or an age restriction, including inherited category or community settings",
    followTargetNotAgeRestricted:
        "Use an age-restricted destination, including inherited category or community settings",
    invalidFollowTargetChannel: "Use a community text channel as the follow destination",
    messageAlreadyCrossposted: "Edit the source message to update its published copies instead of publishing it again",
    messageNotCrosspostable:
        "Publish an ordinary source message rather than a reply, forwarded message or received crosspost copy",
    messageCrosspostRateLimited: "Wait before publishing another message in this channel",
    publishedMessageEditRateLimited: "Wait before editing this published message again",
    invalidChannelType: "Check the channel's type, because this operation does not accept it",
    channelHasThreads: "Delete the channel's private threads before converting it to an announcement channel",
    threadAlreadyCreated: "Use the existing thread, which has the same ID as the message",
    threadArchived: "Unarchive the thread first, by editing it with archived set to false, then repeat the operation",
    threadLocked: `Grant the bot's role ${label("ManageThreads")}, or ask a member who has it to unlock the thread`,
    forumTagNamesNotUnique: "Give every tag of the channel a different name",
    forumTagRequired: "Include at least one of the channel's tag IDs, because the channel requires a tag on every post",
    noTagsAvailable: "Add a tag that is not moderated to the channel, or turn off ChannelFlags.RequireTag",
    mediaChannelRequired: "Remove ChannelFlags.HideMediaDownloadOptions, because only a media channel accepts it",
    webhookForumTargetRequired: "Set threadName to start a post, or threadId to send into an existing post",
    webhookThreadNameRequiresForum:
        "Remove threadName and appliedTagIds, because only a webhook in a forum or media channel starts posts",
    cannotSendMessagesInNonTextChannel: "Send the message to a text channel",
    cannotEditOtherUserMessage: "Only messages that the bot sent can be edited",
    twoFactorRequired: "The application owner's account needs two-factor authentication enabled for this operation",
    slowmodeRateLimited: "Wait for the channel's slowmode interval before sending again",
    resourceLimit:
        "Remove unused items before creating more. Fluxer sets this limit, and apiError.limit holds the number when Fluxer sent it",
    missingOAuthScope: "Request the missing scope when the user authorizes the application",
    fileSizeTooLarge:
        "Send a smaller file, compress it or split it into separate uploads. Fluxer rejected the file before applying the request",
    serviceUnavailable: "Fluxer had a temporary problem. Retry later",
    serviceFailure: "Fluxer had a temporary problem. Retry later",
    featureTemporarilyDisabled:
        "Instance staff turned this off, so retrying does not help until they turn it on again. Ask the instance's administrator if the bot needs it",
    explicitContentCannotBeSent:
        "Fluxer's media check found explicit content in an attachment, and this community's explicit content filter blocks it, or the recipient of a direct message blocks sensitive media. Send different media. In a community, an admin can give the bot a role or change the filter. A discoverable community always blocks it",
    userNotInVoice:
        "Check that the member is connected to voice before moving or disconnecting them. To play a soundboard sound, the bot itself must be connected to that channel",
    voiceMoveTargetUnsupported:
        "Choose an empty channel or one whose participants use the older voice system, or ask the member to update their app. A bot can only be moved there when it joined with fluxerVoice set to true",
    voiceMovePeerToPeer:
        "Ask the member to join the channel themselves, for example by sending them its mention. Retrying does not help while everyone in the channel uses peer-to-peer voice",
    voiceMoveAgeRestricted: "Choose a channel without an age restriction for this member",
    stageChannelRequired: "Use a community stage channel for this operation",
    stageAlreadyOpen: "Read the live stage with stages.fetch or update it with stages.edit instead of starting another",
    unknownStageInstance: "Start a live stage with stages.create first, or check that the stage has not already ended",
    unknownVoiceState:
        "Check that the member is connected to voice in a channel where the bot has ViewChannel and Connect",
    userNotInStage:
        "Check that the member is currently connected to the stage channel before updating their stage voice state",
    stageSpeakersFull: "Move an existing speaker to the audience before promoting another member",
    stageRequestQueueFull: "Wait for stage moderators to clear existing speaker requests before raising a hand",
    stageFull: "Wait for participants to leave or raise the stage channel user limit",
    stagePrivacyLevelUnsupported: "Omit privacyLevel or set it to StagePrivacyLevel.GuildOnly (2)",
    unknownGuildScheduledEvent:
        "Omit guildScheduledEventId or set it to null, because Fluxer does not currently accept scheduled events on stages",
    requestToSpeakTimestampInvalid:
        "Use an ISO 8601 timestamp with timezone offset that is not more than 7 days in the future, or null to clear the request",
    cannotChangeChannelType: "Create a new channel of the desired type instead of converting this channel",
    stageChannelsUnavailable:
        "Stage channels remain unavailable until instance staff remove STAGE_CHANNELS_DISABLED from the community",
    stageClientUnsupported: "Connect a session with stage channel support before joining a stage channel",
    stageUnavailable: "Fluxer's stage service had a temporary problem. Retry later",
    nsfwContentAgeRestricted:
        "Forward age-restricted content only into an age-restricted channel or community, or forward a different message",
    singleCommunityCannotLeave:
        "Retrying does not help. On a single-community instance, ask its administrator to remove the bot instead",
    discoveryDisabled:
        "This instance has discovery turned off, so retrying does not help. ResolvedInstance.discoveryEnabled reports this before any request",
    discoveryInsufficientMembers:
        "Apply again once the community has more members. discovery.fetchStatus reports whether it is eligible",
    discoveryAlreadyApplied:
        "Read the application with discovery.fetchStatus, and change a pending one with discovery.edit instead of applying again",
    discoveryApplicationNotFound: "Apply with discovery.apply first",
    discoveryApplicationAlreadyReviewed:
        "Read the result with discovery.fetchStatus, then apply again with discovery.apply if the community should be listed",
    resourceLocked: "Fluxer is applying another change to this resource. Wait briefly, then send the change again",
    cannotExecuteOnDirectMessage: "Use this operation in a community channel",
    invitesDisabled:
        "Invites are turned off for this community, so retrying does not help unless a community administrator enables them",
    featureNotAvailableSelfHosted:
        "This self-hosted Fluxer instance does not support this feature, so retrying does not help",
    guildVerificationRequired:
        "The community's verification level blocks this request. Check the calling account's verification status before trying again",
    botIsPrivate:
        "Only the application owner can add a private bot, or enable public installation in the application's Fluxer settings",
    captchaRequired:
        "Fluxer requires interactive CAPTCHA verification, which a bot cannot complete automatically, so retrying does not help",
    invalidCaptcha:
        "Fluxer rejected the CAPTCHA verification. Request a new challenge rather than repeating the same submission",
    botAlreadyInGuild: "The bot is already a member of this community, so no action is needed",
    notBotApplication: "Use a bot application ID rather than a non-bot application",
    badRequest: "Check the request parameters and resource state against Fluxer's requirements. Nothing was applied",
    conflict: "Fetch the resource's current state and reconcile it before repeating the change",
    gone: "This resource is permanently gone, so retrying does not help",
    notImplemented: "This Fluxer server does not implement this operation, so retrying does not help",
    networkBlocked:
        "The host's public IP address is blocked, not the bot, so its permissions and token are not the cause. Run it from another network, or ask the instance's administrator to lift the block. A temporary ban ends by itself",
    accessDenied: "Check the bot's permissions, role position and access to this resource",
    forbidden: "Check the bot's permissions, role position and account eligibility for this resource",
    rateLimited: "The request was rate-limited. Wait before retrying",
    botsCannotCreateGuilds: "Bots cannot create communities on Fluxer, so retrying does not help",
    botsCannotSendFriendRequests: "Bots cannot send friend requests on Fluxer, so retrying does not help",
    callAlreadyExists: "Use the existing active call instead of starting a new one",
    cannotTransferOwnershipToBot: "Transfer community ownership to a user account rather than a bot account",
    deletionFailed: "Verify the target resource state and retry later if the failure was transient",
    discoveryNotDiscoverable: "Apply for discovery and wait for approval before updating a public discovery listing",
    generalError: "Check the request parameters and resource state before retrying",
    groupDmMatureContentIneligible:
        "Remove nsfw or check whether this group direct message qualifies for age-restricted content",
    groupDmRecipientsNotAddable:
        "Open the group again without the refused accounts. The error's apiError.refusedRecipients lists each one with the reason",
    guildTemplateInvalid: "Check the community template data before trying again",
    invalidChannelTypeForCall: "Use a voice or private conversation channel that supports calls",
    invalidPermissionsInteger: "Supply a valid integer permission bitfield",
    invalidPermissionsNegative: "Supply a nonnegative permission bitfield",
    invalidRequest: "Check the request parameters and payload before retrying",
    invalidThreadNotificationSettings: "Supply valid thread notification flags",
    invalidTimestamp: "Supply a valid ISO 8601 timestamp with timezone",
    mediaMetadataError: "Verify the submitted file format and media metadata before uploading again",
    methodNotAllowed: "Check the HTTP method used for this route",
    newConversationsLimited: "Wait before opening additional direct message conversations",
    noActiveCall: "Start a call before performing call-specific actions",
    processingFailed: "Fluxer failed while processing the request. Retry later if appropriate",
    responseValidationError: "Fluxer failed to validate its own response. Retry later",
    searchIndexNotReady: "Wait briefly while Fluxer builds the community search index, then search again",
    singleCommunityCannotCreateGuilds: "Retrying does not help because this instance runs as a single community",
    singleCommunityCannotDelete: "Retrying does not help because this instance's single community cannot be deleted",
    temporaryInviteRequiresPresence: "Adjust the invite settings to match Fluxer's temporary invite rules",
    updateFailed: "Fetch the resource's current state and retry if the update is still needed",
    userBannedFromGuild: "Unban the user before attempting this action",
    userIpBannedFromGuild: "Lift the community IP ban before attempting this action",
    voiceChannelFull: "Wait for a participant to leave or raise the voice channel user limit",
    webhookForumTargetConflict: "Supply either threadId for an existing post or threadName for a new post, not both",
    webhookServiceForumUnsupported: "Use the standard Fluxer webhook format for forum and media channels",
}))()

/** Suggested fixes for the standard OAuth error codes that the SDK keeps in oauthError */
const oauthErrorHints: Readonly<Record<string, string>> = {
    invalid_grant:
        "Check the authorization code or refresh token for expiry, prior use and the correct redirect URI. For a code exchange, pass the original codeVerifier that produced the authorization request's codeChallenge. Also check whether the authorizing user's account is closed or temporarily banned. A new token or repeated authorization does not fix an account-standing rejection. The rejection alone does not identify the cause",
    invalid_client: "Check the configured OAuth client ID and client secret",
    invalid_request: "Check the request parameters, such as the code and redirectUri",
    invalid_scope: "Request only scopes that the application may use",
    unauthorized_client: "This application may not use this grant type. Check its OAuth settings",
    unsupported_grant_type: "Use a grant type that Fluxer supports",
}

/** The suggested fix for a standard OAuth error code, when the SDK has one */
function oauthErrorHint(oauthError: string | null): string | undefined {
    return oauthError !== null && Object.hasOwn(oauthErrorHints, oauthError) ? oauthErrorHints[oauthError] : undefined
}

/** Suggested fixes for rejections without a recognized code, by HTTP status */
const statusHints: Readonly<Record<number, string | undefined>> = /* @__PURE__ */ (() => ({
    400: "Check the request parameters and body against Fluxer's requirements. Nothing was applied",
    401: apiErrorHints.unauthorized,
    403: "Check the bot's permissions and role position for this resource",
    404: apiErrorHints.unknownResource,
    405: "Check the HTTP method for this route",
    408: "The server timed out waiting for the request. Retry later",
    409: "Fetch the resource's current state and reconcile it before repeating the change",
    410: "This resource is permanently gone, so retrying does not help",
    413: "Send a smaller request body or file",
    415: "Check the request Content-Type and body format",
    422: "Check the request fields against Fluxer's validation rules",
    // Fluxer sends GENERAL_ERROR with HTTP 423 and Retry-After 2 while it holds a lock on the resource, such as a role or
    // channel reorder or a community settings update (fluxer_common/js/fluxer-errors/src/domains/core/ResourceLockedError.ts)
    423: "Fluxer is applying another change to this resource, such as a role or channel reorder. Wait briefly, then send the change again",
    500: "Fluxer had a temporary server problem. Retry later",
    501: "This Fluxer server does not implement this operation, so retrying does not help",
    502: "Fluxer had a temporary server problem. Retry later",
    503: "Fluxer had a temporary server problem. Retry later",
    504: "Fluxer had a temporary server problem. Retry later",
}))()

/**
 * @internal The credential a request sent: The bot token, a webhook token, the OAuth client ID and secret, or an OAuth
 * user access token. A rejected credential needs a different fix for each
 */
export type RequestCredential = "bot" | "webhook" | "oauthClient" | "oauthUser"

/** The fix when Fluxer refuses a token-authenticated webhook request for a missing permission */
const webhookMessageHint = "Use a message this webhook sent. A webhook can only read, edit or delete its own messages"

/** Fluxer hides messages from a bot without Read Message History behind the same answer as a deleted message
 * (fluxer_api/src/api/channel/services/interaction/MessageInteractionGuards.ts:17-28 at dceea4e2)
 */
const unknownMessageHint = /* @__PURE__ */ (() =>
    `Check the message and channel IDs, and that the bot's role has ${label("ReadMessageHistory")} in this channel. Without it, Fluxer answers replies, reactions and message reads like this, even for a message that exists. The message may also be deleted`)()

/** Suggested fixes for a rejected credential other than the bot token */
const credentialHints: Readonly<Record<Exclude<RequestCredential, "bot">, string>> = {
    webhook: "Check the webhook ID and token, or recreate the webhook and use its new token",
    oauthClient: "Check the configured OAuth client ID and client secret",
    oauthUser:
        "Refresh the user's access token, or ask the user to authorize the application again. If a fresh token is also rejected, the user's account may be closed or temporarily banned, which a new token does not fix",
}

/**
 * What a rejected REST route does, so a logged missing-permission hint names what that route needs. Operation errors
 * name the permissions of their operation instead
 *
 * @internal
 */
export type RequestAction =
    "message" | "moderation" | "memberRole" | "unban" | "setOverwrite" | "removeOverwrite" | "other"

/** Missing-permission fixes for actions whose needs are known */
const missingPermissionHints: Readonly<Record<Exclude<RequestAction, "other">, string>> = /* @__PURE__ */ (() => ({
    message: `Grant the bot's role ${label("SendMessages")} in this channel, plus ${label("EmbedLinks")} or ${label("AttachFiles")} when the message has them, in the community settings or the channel's permission overrides. ${threadSend}`,
    moderation:
        "Grant the bot's role the permission this operation needs in the community settings, and move the bot's highest role above the highest role of the member it acts on",
    // Fluxer compares the bot's highest role with the role granted or removed, not with the member's roles
    memberRole: requiredPermissionsHint(permissionRequirement("members.addRole")!),
    // A refused unban and refused overwrite writes share the text of their operations, so one place owns what these routes need
    unban: requiredPermissionsHint(permissionRequirement("members.unban")!),
    setOverwrite: requiredPermissionsHint(permissionRequirement("channels.setPermissionOverwrite")!),
    removeOverwrite: requiredPermissionsHint(permissionRequirement("channels.removePermissionOverwrite")!),
}))()

/** @internal The action of a REST route template and HTTP method, such as GET /channels/:id/messages or DELETE /guilds/:id/bans/:id */
export function routeAction(template: string, method: string): RequestAction {
    if (template === "/channels/:id/permissions/:id") {
        if (method === "PUT") return "setOverwrite"
        if (method === "DELETE") return "removeOverwrite"
        return "other"
    }
    // Only routes whose needs are certain get a specific fix. Reads, pins, reactions, bulk deletes and role edits need
    // other permissions, so they keep the general missing-permission hint
    if (method === "POST" && template === "/channels/:id/messages") return "message"
    if (method === "DELETE" && template === "/guilds/:id/bans/:id") return "unban"
    if ((method === "PUT" || method === "DELETE") && template === "/guilds/:id/members/:id/roles/:id")
        return "memberRole"
    const memberWrite =
        ((method === "PATCH" || method === "DELETE") && template === "/guilds/:id/members/:id") ||
        (method === "PUT" && template === "/guilds/:id/bans/:id")
    return memberWrite ? "moderation" : "other"
}

/**
 * Whether Fluxer refused a token-authenticated webhook request because its ID and token do not match. Fluxer answers a
 * wrong or deleted webhook token with UNKNOWN_WEBHOOK and HTTP 404, not with 401
 *
 * @internal
 */
export function rejectedWebhookToken(apiError: ApiErrorDetail | null): boolean {
    return apiError?.providerCode === "UNKNOWN_WEBHOOK"
}

/** Wait-specific hint formatters when Fluxer supplied a concrete retryAfterMs delay */
const retryAfterFormatters: Readonly<Partial<Record<ApiErrorCode, (ms: number) => string>>> = {
    messageCrosspostRateLimited: (ms) => `Wait at least ${ms} ms before publishing another message in this channel`,
    publishedMessageEditRateLimited: (ms) => `Wait at least ${ms} ms before editing this published message again`,
    slowmodeRateLimited: (ms) => `Wait at least ${ms} ms for the channel's slowmode interval before sending again`,
    rateLimited: (ms) => `The request was rate-limited. Wait at least ${ms} ms before retrying`,
    resourceLocked: (ms) =>
        `Fluxer is applying another change to this resource. Wait at least ${ms} ms, then send the change again`,
}

/** Wait-specific fix when Fluxer supplied a concrete retryAfterMs delay */
function retryAfterHint(
    apiError: ApiErrorDetail | null,
    status: number | null,
    retryAfterMs: number | null,
): string | undefined {
    if (retryAfterMs === null || retryAfterMs <= 0) return undefined
    const formatter = apiError === null ? undefined : retryAfterFormatters[apiError.code]
    if (formatter !== undefined) return formatter(retryAfterMs)
    return (apiError === null || apiError.code === "generalError") && status === 423
        ? `Fluxer is applying another change to this resource, such as a role or channel reorder. Wait at least ${retryAfterMs} ms, then send the change again`
        : undefined
}

/**
 * The suggested fix for a Fluxer rejection, from its recognized category or else its HTTP status. A rejected
 * credential is described for the credential the request sent, which defaults to the bot token, and a missing
 * permission for the action the request tried
 *
 * @internal
 */
export function apiErrorHint(
    apiError: ApiErrorDetail | null,
    status: number | null,
    credential: RequestCredential = "bot",
    actionOrOptions:
        RequestAction | { readonly action?: RequestAction; readonly retryAfterMs?: number | null } = "other",
): string | undefined {
    const action = typeof actionOrOptions === "string" ? actionOrOptions : (actionOrOptions.action ?? "other")
    const retryAfterMs = typeof actionOrOptions === "string" ? null : (actionOrOptions.retryAfterMs ?? null)
    if (credential !== "bot" && (apiError === null ? status === 401 : apiError.code === "unauthorized"))
        return credentialHints[credential]
    if (credential === "webhook" && rejectedWebhookToken(apiError)) return credentialHints.webhook
    // Older Fluxer instances return 403 MISSING_PERMISSIONS when a webhook targets a message it did not send,
    // while Fluxer at 303b2e973f returns 404 UNKNOWN_MESSAGE instead
    if (credential === "webhook" && apiError?.code === "missingPermissions") return webhookMessageHint
    if (apiError?.code === "missingPermissions" && action !== "other") return missingPermissionHints[action]
    if (credential === "bot" && apiError?.providerCode === "UNKNOWN_MESSAGE") return unknownMessageHint
    if (apiError?.code === "invalidFormBody" && (apiError.validationErrors?.length ?? 0) === 0)
        return "Check the request fields against Fluxer's constraints, because Fluxer rejected the form body without naming individual fields"
    const waited = retryAfterHint(apiError, status, retryAfterMs)
    if (waited !== undefined) return waited
    if (apiError?.code === "generalError" && status === 423) return statusHints[423]
    const categoryHint = apiError === null ? undefined : apiErrorHints[apiError.code]
    return categoryHint ?? (status === null ? undefined : statusHints[status])
}

/** @internal Safe response facts that extend an operation-error message */
export interface OperationMessageFacts {
    /** Unrecognized Fluxer error code that matched the safe code shape */
    readonly providerCode?: string | null | undefined
    /** Response field path or named check that failed, for reason response */
    readonly responseField?: string | null | undefined
    /** Whether the request only read data, so an unknown outcome needs no mention */
    readonly read?: boolean | undefined
}

/** What each failure reason means when neither Fluxer nor local validation supplied a more specific explanation */
const reasonExplanations: Readonly<Record<string, string>> = {
    input: "The input is invalid",
    busy: "Too many requests of this kind are already pending in this client",
    network: "A network error interrupted the request",
    notFound: "Fluxer could not find the requested resource",
    rateLimit: "The request was rate-limited, and the SDK could not wait and retry it",
    rejected: "Fluxer rejected the request",
    response: "Fluxer's answer did not have the expected format",
    timeout: "The operation did not finish within its timeout",
    tooLarge: "The response is larger than the maxBytes limit",
    untrustedUrl: "The attachment URL is not on this Fluxer instance's media or API attachment path",
    notConnected: "The client is not connected to the gateway for this community",
    connectionLost: "The gateway connection was lost before Fluxer answered",
    overflow: "Unread member batches exceeded the maxPendingBytes limit",
    filter: "The selection filter threw or returned a value that is not a boolean",
    closed: "The client shut down",
}

/** Readable text for the named response checks, which are not field paths */
const responseChecks: Readonly<Record<string, string>> = {
    body: "The response body has the wrong type",
    status: "It answered with a different success status than the operation expects",
    tooMany: "It returned more items than requested",
    order: "Its items are out of order",
    channelMismatch: "The returned message belongs to a different channel",
    idMismatch: "The returned message has a different ID",
    targetMismatch: "It describes a different resource than the one requested",
}

/** @internal Describe the response field path or named check that failed, for messages and log records */
export function responseFieldText(responseField: string): string {
    return Object.hasOwn(responseChecks, responseField)
        ? (responseChecks[responseField] as string)
        : `Field ${responseField} is missing or has the wrong type`
}

/**
 * Build an operation-error message from SDK-written facts, without copying server text or unreviewed response data.
 * The message leads with the failed operation and what happened, puts Fluxer's code, the HTTP status and the retry wait
 * in parentheses, then lists rejected fields and says when a write may have been applied
 */
export function operationErrorMessage(input: {
    /** Resource or workflow named first, such as "Message cleanup" */
    readonly subject: string
    readonly operation: string
    readonly reason: string
    readonly outcome: string
    readonly status?: number | null
    readonly apiError?: ApiErrorDetail | null
    /** Explanation of a local input rejection, used when Fluxer supplied no detail */
    readonly inputExplanation?: string | null
    readonly retryAfterMs?: number | null
    readonly facts?: OperationMessageFacts
}): string {
    const { subject, operation, reason, outcome, facts = {} } = input
    const status = input.status ?? null
    const apiError = input.apiError ?? null
    const inputExplanation = input.inputExplanation ?? null
    const retryAfterMs = input.retryAfterMs ?? null
    const fallback = reasonExplanations[reason] ?? `The operation failed with reason ${reason}`
    const providerCode = facts.providerCode ?? null
    const responseField = facts.responseField ?? null
    const detail =
        apiError !== null && reason !== "rateLimit"
            ? apiError.explanation
            : providerCode !== null
              ? `Fluxer returned ${providerCode}, a code this SDK version does not describe yet`
              : reason === "response" && responseField !== null
                ? `${fallback}. ${responseFieldText(responseField)}`
                : (inputExplanation ?? fallback)
    const validation = (apiError?.validationErrors ?? []).map((error) => {
        const text =
            error.providerCode === ""
                ? error.explanation
                : Object.hasOwn(validationErrorMappings, error.providerCode)
                  ? `${error.explanation} (${error.providerCode})`
                  : `Fluxer returned ${error.providerCode}, a code this SDK version does not describe yet`
        return error.path === undefined ? text : `Field ${error.path}: ${text}`
    })
    const parts = [
        apiError?.providerCode ?? null,
        status === null ? null : `HTTP ${status}`,
        retryAfterMs === null ? null : `retry after ${retryAfterMs} ms`,
    ].filter((part): part is string => part !== null && part !== "")
    const label = operation.includes(".") ? `${subject} operation ${operation}` : `${subject} ${operation}`
    return [
        `${label} failed: ${detail}${parts.length ? ` (${parts.join(", ")})` : ""}`,
        ...validation,
        ...(outcome === "unknown" && facts.read !== true ? ["The change may still have been applied"] : []),
    ].join(". ")
}

/**
 * @internal The suggested next step for an operation failure: A possibly applied write first, then Fluxer's rejection
 * category or HTTP status, then the failure reason. An input failure names the rejected path when known, and a
 * missing permission names the permissions of a supplied requirement
 */
export function operationFailureHint(input: {
    readonly operation?: string
    readonly reason: string
    readonly outcome: string
    readonly status?: number | null
    readonly retryAfterMs?: number | null
    readonly apiError?: ApiErrorDetail | null
    readonly read?: boolean
    readonly streamUsed?: boolean
    readonly uploadSlotsBusy?: boolean
    readonly inputPath?: string | null | undefined
    readonly oauthError?: string | null
    readonly credential?: RequestCredential
    /** What the failed operation requires, supplied only for a missing-permission rejection */
    readonly requirement?: PermissionRequirement | undefined
}): string | undefined {
    const { reason, outcome } = input
    const read = input.read === true
    const retryAfterMs = input.retryAfterMs ?? null
    const general = operationHint(reason, outcome, retryAfterMs, {
        read,
        streamUsed: input.streamUsed === true,
    })
    if (reason === "rateLimit") {
        if (
            input.streamUsed !== true &&
            (input.apiError?.code === "messageCrosspostRateLimited" ||
                input.apiError?.code === "publishedMessageEditRateLimited" ||
                input.apiError?.code === "slowmodeRateLimited")
        )
            return apiErrorHint(input.apiError, input.status ?? null, input.credential, { retryAfterMs })
        return general
    }
    if (outcome === "unknown" && !read) return general
    // Fluxer's busy upload slots answer applied nothing and asks for another try later
    if (input.uploadSlotsBusy === true) {
        const wait = retryAfterMs !== null && retryAfterMs > 0 ? `Wait at least ${retryAfterMs} ms` : "Wait briefly"
        return input.streamUsed === true
            ? `Fluxer's upload slots were busy and nothing was applied. ${wait}, then send it again with a new stream or with the file as bytes`
            : `Fluxer's upload slots were busy and nothing was applied. ${wait}, then send it again`
    }
    // A missing sound, community or channel has its own code, so the bare one means that the soundboard is off, for the
    // instance or the community, or that someone in the call is not on Fluxer's new voice system
    // (fluxer_api/src/api/voice/soundboard/SoundboardSwitch.ts:46-65 and SoundboardSendService.ts:119 at 9309afd1)
    if (input.operation?.startsWith("soundboard.") === true && input.apiError?.providerCode === "NOT_FOUND")
        return input.operation === "soundboard.play"
            ? "Fluxer plays sounds only in a call where everyone, the bot included, is on its new voice system, and while the instance has its soundboard on. Join with fluxerVoice set to true, and read soundboard from client.instance.resolve"
            : input.operation === "soundboard.fetchDefaults"
              ? "The soundboard is switched off for the whole Fluxer instance. Read soundboard from client.instance.resolve before using it"
              : "The soundboard is switched off for this community or for the whole Fluxer instance. Read soundboard from client.instance.resolve and from the community's guildCreate event before using it"
    if (reason === "rejected" || reason === "notFound")
        return (
            (input.requirement === undefined ? undefined : requiredPermissionsHint(input.requirement)) ??
            oauthErrorHint(input.oauthError ?? null) ??
            apiErrorHint(input.apiError ?? null, input.status ?? null, input.credential, { retryAfterMs }) ??
            (reason === "notFound" ? apiErrorHints.unknownResource : undefined)
        )
    if (reason === "input" && input.inputPath) return `Correct ${input.inputPath}. Nothing was sent to Fluxer`
    return general
}

/** @internal Normalized operation-error fields with null defaults */
export interface OperationErrorFields<
    Operation extends string,
    Reason extends string,
    Outcome extends string = OperationOutcome,
> {
    readonly operation: Operation
    readonly reason: Reason
    readonly outcome: Outcome
    readonly status: number | null
    readonly retryAfterMs: number | null
    readonly apiError: ApiErrorDetail | null
    readonly inputValidation: InputValidationDetail | null
    readonly read: boolean
    readonly streamUsed: boolean
    readonly uploadSlotsBusy: boolean
    readonly providerCode: string | null
    readonly responseField: string | null
}

/**
 * @internal Facts a composed operation keeps when it reports a failed step under its own operation name: The
 * unrecognized Fluxer code, the failing response field, the read marker and the step's error as the cause
 */
export function composedStepFacts(error: {
    readonly details: Readonly<Record<string, unknown>>
}): Pick<OperationErrorOptions<string>, "providerCode" | "responseField" | "read" | "cause"> {
    const { providerCode, responseField, read } = error.details
    return {
        providerCode: typeof providerCode === "string" ? providerCode : null,
        responseField: typeof responseField === "string" ? responseField : null,
        read: read === true,
        cause: error,
    }
}

/** @internal An unrecognized Fluxer code with the safe shape, or null. A recognized apiError wins over it */
export function safeProviderCode(apiError: ApiErrorDetail | null, providerCode: string | null): string | null {
    return apiError === null && providerCode !== null && providerCodePattern.test(providerCode) ? providerCode : null
}

/** @internal A response field path or check name with the safe shape, or null */
export function safeResponseField(responseField: string | null): string | null {
    return responseField !== null && /^[A-Za-z0-9_.]{1,128}$/.test(responseField) ? responseField : null
}

/** @internal Apply null defaults to operation-error options, keeping only safe code and field shapes */
export function operationErrorFields<Operation extends string, Reason extends string>(
    options: OperationErrorOptions<Operation, Reason>,
): OperationErrorFields<Operation, Reason> {
    const apiError = options.apiError ?? null
    const providerCode = options.providerCode ?? null
    const responseField = options.responseField ?? null
    return {
        operation: options.operation,
        reason: options.reason,
        outcome: options.outcome,
        status: options.status ?? null,
        retryAfterMs: options.retryAfterMs ?? null,
        apiError,
        inputValidation: options.inputValidation ?? null,
        read: options.read === true,
        streamUsed: options.streamUsed === true,
        uploadSlotsBusy: options.uploadSlotsBusy === true,
        providerCode: safeProviderCode(apiError, providerCode),
        responseField: safeResponseField(responseField),
    }
}

/**
 * What to say about a rejection the SDK decided itself, which Fluxer never saw. Only an operation with a local permission
 * check has an entry, so the shared text cannot claim that Fluxer rejected a request that was not sent
 */
const localRejections: Readonly<
    Record<
        string,
        {
            readonly explanation: string
            readonly hint: string
            readonly requiredPermissions?: readonly PermissionName[]
        }
    >
> = /* @__PURE__ */ (() => ({
    "members.search": {
        explanation: `The bot needs ${label("ManageGuild")} to search by join source or invite code. The search was not sent`,
        hint: `Grant ${label("ManageGuild")} to the bot, or remove joinSourceTypes and sourceInviteCodes from this search`,
        requiredPermissions: Object.freeze(["ManageGuild"]),
    },
}))()

function localRejection(fields: OperationErrorFields<string, string, string>) {
    return fields.reason === "rejected" &&
        fields.outcome === "notDispatched" &&
        fields.apiError === null &&
        Object.hasOwn(localRejections, fields.operation)
        ? localRejections[fields.operation]
        : undefined
}

/** @internal The readable message for a resource operation error */
export function operationErrorText(subject: string, fields: OperationErrorFields<string, string, string>): string {
    return operationErrorMessage({
        subject,
        operation: fields.operation,
        reason: fields.reason,
        outcome: fields.outcome,
        status: fields.status,
        apiError: fields.apiError,
        inputExplanation: fields.inputValidation?.explanation ?? localRejection(fields)?.explanation ?? null,
        retryAfterMs: fields.retryAfterMs,
        facts: fields,
    })
}

/**
 * @internal Code, hint, cause and safe details for a resource operation error. A missing-permission rejection of an
 * operation with a known requirement names its permissions in the hint and in details.requiredPermissions
 */
export function operationErrorSettings(
    prefix: string,
    fields: OperationErrorFields<string, string, string>,
    cause: unknown,
    credential: RequestCredential = "bot",
): FluxerlyErrorOptions {
    const local = localRejection(fields)
    const requirement =
        fields.apiError?.code === "missingPermissions" ? permissionRequirement(fields.operation) : undefined
    return {
        code: `${prefix}.${fields.reason}`,
        hint:
            local?.hint ??
            operationFailureHint({
                ...fields,
                inputPath: fields.inputValidation?.path ?? null,
                credential,
                requirement,
            }),
        cause,
        details: operationDetails({
            operation: fields.operation,
            reason: fields.reason,
            outcome: fields.outcome,
            status: fields.status,
            retryAfterMs: fields.retryAfterMs,
            apiError: fields.apiError?.providerCode,
            apiCode: fields.apiError?.code,
            providerCode: fields.providerCode,
            responseField: fields.responseField,
            inputPath: fields.inputValidation?.path,
            inputConstraint: fields.inputValidation?.constraint,
            read: fields.read || undefined,
            streamUsed: fields.streamUsed || undefined,
            uploadSlotsBusy: fields.uploadSlotsBusy || undefined,
            requiredPermissions:
                local?.requiredPermissions ??
                (requirement === undefined ? undefined : refusablePermissions(requirement)),
        }),
    }
}
