// Compile-only check, run by the test typecheck (under both strict exactOptionalPropertyTypes and starter settings):
// AttachmentReference forbids upload-only fields (explicitMedia, duration, waveform), CustomStatusEmoji forbids
// combining id and name or passing a received GuildEmoji, InstanceBadgeQuery forbids combining ids with after/limit,
// and WebhookMessageInput forwards forbid forum-post fields (threadName, appliedTagIds)
import type {
    Attachment,
    AttachmentReference,
    Client,
    CustomStatusEmoji,
    EditMessageInput,
    GuildEmoji,
    InstanceBadgeQuery,
    PresenceInput,
    WebhookClient,
    WebhookForwardReference,
    WebhookMessageInput,
} from "../../src/index.js"
import type { Client as NativeClient, WebhookClient as NativeWebhookClient } from "../../src/effect.js"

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
