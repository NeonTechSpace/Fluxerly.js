// Compile-only check, run by the test typecheck (under both strict exactOptionalPropertyTypes and starter settings):
// AttachmentReference forbids upload-only fields (explicitMedia, duration, waveform), CustomStatusEmoji forbids
// combining id and name or passing a received GuildEmoji, InstanceBadgeQuery forbids combining ids with after/limit,
// WebhookMessageInput forwards forbid forum-post fields (threadName, appliedTagIds), WebhookClientOptions forbids
// combining token and revealToken, ReplyInput forbids messageReference, and iterateSearch filters forbid paging fields
import {
    createWebhookClient,
    type Attachment,
    type AttachmentReference,
    type Client,
    type CustomStatusEmoji,
    type EditMessageInput,
    type GuildEmoji,
    type InstanceBadgeQuery,
    type MemberSearchQuery,
    type MessageInput,
    type MessageSearchQuery,
    type PresenceInput,
    type ReplyInput,
    type WebhookClient,
    type WebhookClientOptions,
    type WebhookCredentials,
    type WebhookForwardReference,
    type WebhookMessageInput,
} from "../../src/index.js"
import {
    createWebhookClient as createNativeWebhookClient,
    type Client as NativeClient,
    type WebhookClient as NativeWebhookClient,
} from "../../src/effect.js"

export function attachmentReferenceMutualExclusion(
    client: Client,
    nativeClient: NativeClient,
    receivedAttachment: Attachment,
) {
    const validRef: AttachmentReference = { id: "123", description: "Alt" }
    const validEdit: EditMessageInput = {
        attachments: [
            { id: "123", description: "Alt" },
            { id: "456", title: "Renamed", description: null },
        ],
    }
    const defaultEdit = client.messages.edit({ id: "10", channelId: "20" }, validEdit)
    const nativeEdit = nativeClient.messages.edit({ id: "10", channelId: "20" }, validEdit)

    // @ts-expect-error AttachmentReference forbids explicitMedia on EditMessageInput.attachments
    const badExplicitMedia: EditMessageInput = { attachments: [{ id: "123", explicitMedia: true }] }
    // @ts-expect-error AttachmentReference forbids duration on EditMessageInput.attachments
    const badDuration: EditMessageInput = { attachments: [{ id: "123", duration: 5 }] }
    // @ts-expect-error AttachmentReference forbids waveform on EditMessageInput.attachments
    const badWaveform: EditMessageInput = { attachments: [{ id: "123", waveform: "AA==" }] }
    // @ts-expect-error Received Attachment objects carry upload-only and server fields and cannot be passed directly
    const badReceived: EditMessageInput = { attachments: [receivedAttachment] }

    const badDirectExplicit: AttachmentReference = {
        id: "123",
        // @ts-expect-error AttachmentReference forbids explicitMedia directly
        explicitMedia: true,
    }
    const badDirectDuration: AttachmentReference = {
        id: "123",
        // @ts-expect-error AttachmentReference forbids duration directly
        duration: 5,
    }
    const badDirectWaveform: AttachmentReference = {
        id: "123",
        // @ts-expect-error AttachmentReference forbids waveform directly
        waveform: "AA==",
    }

    return {
        validRef,
        defaultEdit,
        nativeEdit,
        badExplicitMedia,
        badDuration,
        badWaveform,
        badReceived,
        badDirectExplicit,
        badDirectDuration,
        badDirectWaveform,
    }
}

export function customStatusEmojiMutualExclusion(client: Client, nativeClient: NativeClient, guildEmoji: GuildEmoji) {
    const validCustom: CustomStatusEmoji = { id: "123" }
    const validUnicode: CustomStatusEmoji = { name: "party" }
    const validPresenceById: PresenceInput = { status: "online", customStatus: { emoji: { id: "123" } } }
    const validPresenceByName: PresenceInput = { status: "online", customStatus: { emoji: { name: "party" } } }

    const defaultSet = client.presence.set(validPresenceById)
    const nativeSet = nativeClient.presence.set(validPresenceByName)

    // @ts-expect-error CustomStatusEmoji cannot combine id and name
    const badCombined: CustomStatusEmoji = { id: "123", name: "party" }
    // @ts-expect-error Received GuildEmoji carries both id and name and cannot be passed as CustomStatusEmoji
    const badGuildEmoji: CustomStatusEmoji = guildEmoji
    const badPresenceCombined: PresenceInput = {
        status: "online",
        // @ts-expect-error CustomStatusInput.emoji rejects combined id and name
        customStatus: { emoji: { id: "123", name: "party" } },
    }
    const badPresenceGuildEmoji: PresenceInput = {
        status: "online",
        // @ts-expect-error CustomStatusInput.emoji rejects a received GuildEmoji object
        customStatus: { emoji: guildEmoji },
    }

    return {
        validCustom,
        validUnicode,
        defaultSet,
        nativeSet,
        badCombined,
        badGuildEmoji,
        badPresenceCombined,
        badPresenceGuildEmoji,
    }
}

export function instanceBadgeQueryMutualExclusion(client: Client, nativeClient: NativeClient) {
    const validIds: InstanceBadgeQuery = { ids: ["1"] }
    const validPage: InstanceBadgeQuery = { after: "cursor", limit: 10 }
    const validAfterOnly: InstanceBadgeQuery = { after: "cursor" }
    const validLimitOnly: InstanceBadgeQuery = { limit: 10 }
    const validEmptyPage: InstanceBadgeQuery = {}

    const defaultFetchIds = client.instance.fetchBadges({ ids: ["1"] })
    const nativeFetchPage = nativeClient.instance.fetchBadges({ after: "cursor", limit: 10 })

    // @ts-expect-error InstanceBadgeQuery cannot combine ids and limit
    const badIdsLimit: InstanceBadgeQuery = { ids: ["1"], limit: 10 }
    // @ts-expect-error InstanceBadgeQuery cannot combine ids and after
    const badIdsAfter: InstanceBadgeQuery = { ids: ["1"], after: "cursor" }
    // @ts-expect-error InstanceBadgeQuery cannot combine ids, after and limit
    const badAllThree: InstanceBadgeQuery = { ids: ["1"], after: "cursor", limit: 10 }

    // @ts-expect-error fetchBadges rejects combined ids and limit
    const badCallIdsLimit = client.instance.fetchBadges({ ids: ["1"], limit: 10 })
    // @ts-expect-error fetchBadges rejects combined ids and after
    const badCallIdsAfter = nativeClient.instance.fetchBadges({ ids: ["1"], after: "cursor" })

    return {
        validIds,
        validPage,
        validAfterOnly,
        validLimitOnly,
        validEmptyPage,
        defaultFetchIds,
        nativeFetchPage,
        badIdsLimit,
        badIdsAfter,
        badAllThree,
        badCallIdsLimit,
        badCallIdsAfter,
    }
}

export function webhookMessageForwardMutualExclusion(webhook: WebhookClient, nativeWebhook: NativeWebhookClient) {
    const forward: WebhookForwardReference = {
        type: "forward",
        source: { source: { id: "1", channelId: "2" } },
    }
    const validForumPost: WebhookMessageInput = {
        content: "Release notes",
        threadName: "Release 1.2",
        appliedTagIds: ["70"],
    }
    const validForward: WebhookMessageInput = {
        messageReference: forward,
        threadId: "500",
    }
    const defaultSend = webhook.send(validForward)
    const nativeSend = nativeWebhook.send(validForumPost)

    // @ts-expect-error WebhookMessageInput forward variant forbids threadName
    const badForwardThreadName: WebhookMessageInput = { messageReference: forward, threadName: "Post" }
    // @ts-expect-error WebhookMessageInput forward variant forbids appliedTagIds
    const badForwardAppliedTags: WebhookMessageInput = { messageReference: forward, appliedTagIds: ["70"] }
    // @ts-expect-error WebhookMessageInput forward variant forbids threadName and appliedTagIds together
    const badForwardBoth: WebhookMessageInput = {
        messageReference: forward,
        threadName: "Post",
        appliedTagIds: ["70"],
    }

    // @ts-expect-error webhook.send rejects threadName on a forward
    const badDefaultCall = webhook.send({ messageReference: forward, threadName: "Post" })
    // @ts-expect-error native webhook.send rejects appliedTagIds on a forward
    const badNativeCall = nativeWebhook.send({ messageReference: forward, appliedTagIds: ["70"] })

    return {
        validForumPost,
        validForward,
        defaultSend,
        nativeSend,
        badForwardThreadName,
        badForwardAppliedTags,
        badForwardBoth,
        badDefaultCall,
        badNativeCall,
    }
}

export function webhookClientOptionsMutualExclusion(credentials: WebhookCredentials) {
    const validPair: WebhookClientOptions = { id: "100", token: "secret" }
    const validCredentials: WebhookClientOptions = credentials
    const validCredentialsWithOptions: WebhookClientOptions = { ...credentials, uploadMaxBytes: 1_024 }
    const defaultFromPair = createWebhookClient(validPair)
    const defaultFromCredentials = createWebhookClient(validCredentials)
    const nativeFromCredentials = createNativeWebhookClient(validCredentialsWithOptions)

    // @ts-expect-error WebhookClientOptions forbids combining token and revealToken
    const badBoth: WebhookClientOptions = { id: "100", token: "secret", revealToken: () => "secret" }
    // @ts-expect-error WebhookClientOptions forbids spreading WebhookCredentials alongside token
    const badSpread: WebhookClientOptions = { ...credentials, token: "secret" }
    // @ts-expect-error createWebhookClient rejects combined token and revealToken
    const badDefaultCall = createWebhookClient({ id: "100", token: "secret", revealToken: () => "secret" })
    // @ts-expect-error Native createWebhookClient rejects WebhookCredentials combined with token
    const badNativeCall = createNativeWebhookClient({ ...credentials, token: "secret" })

    return {
        validPair,
        validCredentials,
        validCredentialsWithOptions,
        defaultFromPair,
        defaultFromCredentials,
        nativeFromCredentials,
        badBoth,
        badSpread,
        badDefaultCall,
        badNativeCall,
    }
}

export function replyAndIterateSearchExclusions(
    client: Client,
    nativeClient: NativeClient,
    messageInput: MessageInput,
    messageSearchQuery: MessageSearchQuery,
    memberSearchQuery: MemberSearchQuery,
) {
    const target = { id: "10", channelId: "20" } as const
    const validReply: ReplyInput = { content: "Reply" }
    const defaultReply = client.messages.reply(target, validReply)
    const nativeReply = nativeClient.messages.reply(target, validReply)

    // @ts-expect-error ReplyInput forbids messageReference
    const badReply: ReplyInput = { content: "Reply", messageReference: target }
    // @ts-expect-error ReplyInput rejects MessageInput which may carry messageReference
    const badReplyFromMessageInput: ReplyInput = messageInput
    // @ts-expect-error messages.reply rejects messageReference inline
    const badDefaultReply = client.messages.reply(target, { content: "Reply", messageReference: target })
    // @ts-expect-error Native messages.reply rejects MessageInput
    const badNativeReply = nativeClient.messages.reply(target, messageInput)

    const validMessageIter = client.messages.iterateSearch({ channelId: "20" }, { content: "todo" }, { maxItems: 10 })
    const validNativeMessageIter = nativeClient.messages.iterateSearch(
        { channelId: "20" },
        { content: "todo" },
        { maxItems: 10 },
    )
    const badMessageLimit = client.messages.iterateSearch(
        { channelId: "20" },
        // @ts-expect-error messages.iterateSearch forbids filters.limit
        { content: "todo", limit: 10 },
        { maxItems: 10 },
    )
    const badMessagePage = nativeClient.messages.iterateSearch(
        { channelId: "20" },
        // @ts-expect-error messages.iterateSearch forbids filters.page
        { content: "todo", page: 2 },
        { maxItems: 10 },
    )
    const badMessageQueryVar = client.messages.iterateSearch(
        { channelId: "20" },
        // @ts-expect-error messages.iterateSearch rejects MessageSearchQuery which may carry limit or page
        messageSearchQuery,
        { maxItems: 10 },
    )

    const validMemberIter = client.members.iterateSearch("200", { isBot: false }, { maxItems: 10 })
    const validNativeMemberIter = nativeClient.members.iterateSearch("200", { isBot: false }, { maxItems: 10 })
    const badMemberLimit = client.members.iterateSearch(
        "200",
        // @ts-expect-error members.iterateSearch forbids filters.limit
        { isBot: false, limit: 10 },
        { maxItems: 10 },
    )
    const badNativeMemberQueryVar = nativeClient.members.iterateSearch(
        "200",
        // @ts-expect-error members.iterateSearch rejects MemberSearchQuery which may carry limit
        memberSearchQuery,
        { maxItems: 10 },
    )

    return {
        validReply,
        defaultReply,
        nativeReply,
        badReply,
        badReplyFromMessageInput,
        badDefaultReply,
        badNativeReply,
        validMessageIter,
        validNativeMessageIter,
        badMessageLimit,
        badMessagePage,
        badMessageQueryVar,
        validMemberIter,
        validNativeMemberIter,
        badMemberLimit,
        badNativeMemberQueryVar,
    }
}
