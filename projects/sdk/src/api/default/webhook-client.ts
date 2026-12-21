/// <reference lib="esnext.disposable" preserve="true" />
import {
    type IncomingWebhook,
    type WebhookTokenEdit,
    type WebhookMessageInput,
    type WebhookMessageEdit,
    type WebhookClientOptions,
    type WebhookClientUrlOptions,
    type WebhookOperationFailure,
} from "#sdk/webhooks"
import {
    makeWebhookClient,
    makeWebhookClientFromUrl,
    webhookTokenFetch,
    webhookTokenEdit,
    webhookTokenDelete,
    webhookSend,
    webhookMessageFetch,
    webhookMessageEdit,
    webhookMessageDelete,
} from "#sdk/internal/webhooks"
import * as Effect from "effect/Effect"
import { ResultAsync } from "neverthrow"
import type { MessageBuilder } from "#sdk/builders"
import { CancelledError, ConfigurationError, SdkDefect } from "#sdk/errors"
import type { Message } from "#sdk/messages"
import { type Instance } from "./instance.js"
import { executeOperation, fromExit, runShutdown } from "#sdk/internal/binding/execute"
import type { RequestOptions, WebhookMessageOperationOptions, WebhookSendOptions } from "./options.js"

/**
 * Send and manage messages with one incoming webhook's token, without a bot token or gateway.
 * Follower webhooks have no exposed token and Fluxer rejects their token-authenticated operations with UNKNOWN_WEBHOOK.
 * Create this with createWebhookClient and always await shutdown when finished
 *
 * @remarks
 * No cache or persistent token store is created, and other clients' caches are not updated.
 * Calls start immediately and return ResultAsync for expected successes and failures.
 * The default 30,000 ms total deadline includes capacity, rate-limit, retry and HTTP waits.
 * Confirmed HTTP 429 responses use this client's shared rate-limit state as described on Client.
 * Abort cancels only the operation and waits for request and body cleanup, without reversing remote changes.
 * Errors include safe categories and status, not token-bearing paths or response bodies.
 * Successful JSON is capped at 16 MiB before parsing, not total memory.
 * A failed response after sending a write leaves an uncertain result and is not retried automatically.
 * Unexpected SDK or cleanup failures reject with SdkDefect.
 * Cleanup failure stops retries and keeps safe details of any accompanying operation failure or cancellation
 *
 * @category Invites and webhooks
 */
export interface WebhookClient extends AsyncDisposable {
    /**
     * The webhook's decimal ID, without its token or a token-bearing URL
     */
    readonly id: string
    /**
     * Resolve this webhook client's selected instance and get pure URL helpers for it
     */
    readonly instance: Pick<Instance, "resolve">
    /**
     * Fetch this incoming webhook's current metadata using its token, not bot authentication.
     * Creator and private fields are not retained
     */
    fetch(
        options?: RequestOptions,
    ): ResultAsync<IncomingWebhook, WebhookOperationFailure | CancelledError | ConfigurationError>
    /**
     * Change this webhook's name or avatar using its token and return metadata without credentials.
     * To move it to another channel, use a bot client's webhooks.edit.
     * A failed or cancelled write can still have applied.
     * This method does not close the client
     */
    edit(
        input: WebhookTokenEdit,
        options?: RequestOptions,
    ): ResultAsync<IncomingWebhook, WebhookOperationFailure | CancelledError | ConfigurationError>
    /**
     * Delete this webhook remotely using its token, succeeding after HTTP 204.
     * This does not close the client or release its local credential reference.
     * Later requests normally fail with notFound because the token was revoked.
     * Call shutdown separately to release the client's local resources
     */
    delete(options?: RequestOptions): ResultAsync<void, WebhookOperationFailure | CancelledError | ConfigurationError>
    /**
     * Send a webhook message and return the created message after Fluxer's HTTP response, or void when options.wait is false.
     * A plain string sends only that text, as shorthand for `{ content }`, and a ready MessageBuilder can be passed directly.
     * The wait option defaults to true (wait=true, HTTP 200), while wait: false sends wait=false (HTTP 204), and mentions are disabled by default.
     * A supplied nonce requests best-effort duplicate suppression for five minutes, not exactly-once delivery. It is shared across all channels for this webhook, and repeating it with threadName fails, as WebhookForumPostOptions explains.
     * Without a nonce, none is sent unless a forward source supplies one, and a nonce on both the message and its forward source fails before dispatch.
     * Reply references can include files. When replying to a message authored by another account, Fluxer omits referencedMessage from the returned message and keeps only users mentioned in content in mentions.
     * Forward references preserve only the source snapshot and reject new content or uploads, and forwarding a message authored by another account fails with notFound (UNKNOWN_MESSAGE). Null, empty or blank content, empty embed, upload and sticker lists and null stickers count as none, as in Fluxer
     *
     * Set threadId to post into an existing thread. In a forum or media channel, set threadName, with optional
     * appliedTagIds, to start a new post instead. The result is then the post's first message, whose channelId is the
     * new post's ID. See WebhookMessageInput for the rules that the SDK checks before dispatch
     *
     * Each attachment supplies data bytes, a sized Blob or File source, or a finite stream with its exact size.
     * Metadata and data bytes are copied when execution starts, before waiting.
     * File and stream sources are read when the multipart upload begins, without copying or spooling.
     * Keep file data stable, and supply a fresh stream for each operation because a stream is consumed at most once and must deliver exactly its declared size.
     * Cleanup cancels unfinished readers and awaits lock release, without closing caller paths or FileHandles.
     * Multipart file uploads are streamed and share the configured upload-byte budget.
     * Fluxer decides how large each file may be from the limits of the webhook's creator. A larger file fails with reason rejected and an apiError with code fileSizeTooLarge.
     * When the upload runs more than 64 MiB over that limit, Fluxer may close the connection instead, which fails with reason network.
     * An attachment:// image or thumbnail URL must match one new upload whose filename maps to an image or video MIME type.
     * The flags input accepts MessageFlags.SuppressEmbeds, MessageFlags.SuppressNotifications and MessageFlags.VoiceMessage.
     * A voice note needs one new attachment with duration and waveform and no visible content, embeds or stickers, and its waveform may hold at most 256 characters, the limit of Fluxer's multipart webhook schema.
     * A forward accepts only MessageFlags.SuppressEmbeds and MessageFlags.SuppressNotifications.
     * Crossposted, IsCrosspost and SourceMessageDeleted are server-managed and fail locally before dispatch
     *
     * A failure with an unknown outcome can leave the message posted and is never replayed automatically.
     * A confirmed inline HTTP 429 can replay copied data bytes, but file and stream inputs fail with rateLimit without being reopened or reread
     */
    send(
        input: WebhookMessageInput | MessageBuilder<true> | string,
        options?: WebhookSendOptions & { readonly wait?: true },
    ): ResultAsync<Message, WebhookOperationFailure | CancelledError | ConfigurationError>
    /**
     * Send a webhook message with wait=false, succeeding with void after HTTP 204 without returning the created message
     */
    send(
        input: WebhookMessageInput | MessageBuilder<true> | string,
        options: WebhookSendOptions & { readonly wait: false },
    ): ResultAsync<void, WebhookOperationFailure | CancelledError | ConfigurationError>
    /**
     * Send a webhook message with a dynamic wait option, returning Message when wait is true or omitted and void when wait is false
     */
    send(
        input: WebhookMessageInput | MessageBuilder<true> | string,
        options?: WebhookSendOptions,
    ): ResultAsync<Message | void, WebhookOperationFailure | CancelledError | ConfigurationError>
    /**
     * Fetch a message authored by this webhook in its current channel, using a decimal message ID.
     * Targeting a message authored by another account fails with notFound (UNKNOWN_MESSAGE).
     * For a message in a thread, including a forum post, set options.threadId to the thread's ID.
     * Eligible transient read failures have bounded retries
     */
    fetchMessage(
        messageId: string,
        options?: WebhookMessageOperationOptions,
    ): ResultAsync<Message, WebhookOperationFailure | CancelledError | ConfigurationError>
    /**
     * Change this webhook's message and return its updated snapshot.
     * A plain string replaces only the text, as shorthand for `{ content }`.
     * Omitted content, embeds and flags stay unchanged. Attachments cannot be replaced.
     * Fluxer recalculates mentions without notifying anyone. The SDK sends an empty selection unless allowedMentions
     * is supplied. Combining everyone with listed users or roles fails before dispatch with reason input
     * Supplied flags, including 0, replace the writable flags MessageFlags.SuppressEmbeds and MessageFlags.SuppressNotifications
     * and clear MessageFlags.VoiceMessage, which an edit cannot set again. Omit flags to preserve an existing voice note.
     * Crossposted, IsCrosspost and SourceMessageDeleted are server-managed.
     * Those bits and VoiceMessage fail locally before dispatch.
     * An embed image or thumbnail may use attachment://filename for a file the message already has, which Fluxer moves into the embed and refuses with reason rejected when no such file exists.
     * Fluxer reads empty content as null here, and null content clears the text. As for channel message edits, Fluxer
     * refuses an edit without flags that has no visible content and no embed, so such an edit fails locally with reason input.
     * Fluxer treats empty embed text as absent here, unlike on sends, so an author, footer, image or thumbnail with empty required text is dropped, and an embed left with nothing fails locally with reason input, as EmbedInput describes.
     * Targeting a message authored by another account fails with notFound (UNKNOWN_MESSAGE).
     * For a message in a thread, including a forum post, set options.threadId to the thread's ID
     */
    editMessage(
        messageId: string,
        input: WebhookMessageEdit | string,
        options?: WebhookMessageOperationOptions,
    ): ResultAsync<Message, WebhookOperationFailure | CancelledError | ConfigurationError>
    /**
     * Delete this webhook's message, succeeding with no value after HTTP 204.
     * Targeting a message authored by another account fails with notFound (UNKNOWN_MESSAGE).
     * For a message in a thread, including a forum post, set options.threadId to the thread's ID.
     * Success does not prove the message previously existed.
     * A failure with an unknown outcome can leave the message deleted
     */
    deleteMessage(
        messageId: string,
        options?: WebhookMessageOperationOptions,
    ): ResultAsync<void, WebhookOperationFailure | CancelledError | ConfigurationError>
    /**
     * Permanently stop this local client, reject new work, cancel active work and await transport cleanup.
     * The client drops its token reference, but its logger keeps a copy to mask it while the client object is reachable.
     * Drop the client object to release it. The remote webhook and caller-held credentials remain.
     * Concurrent calls wait for the same pending cleanup.
     * No expected failure is returned
     *
     * @remarks
     * Unexpected cleanup failures reject with SdkDefect
     */
    shutdown(): ResultAsync<void, never>
    /**
     * Shut down this client and wait for cleanup, as `await using` does on Node.js 24 and newer.
     * Unexpected cleanup failures reject with SdkDefect, as shutdown does
     */
    [Symbol.asyncDispose](): Promise<void>
}

function buildWebhookClient(ownerEffect: ReturnType<typeof makeWebhookClient>): WebhookClient {
    const result = fromExit(Effect.runSyncExit(ownerEffect), "createWebhookClient")
    if (result.isErr()) {
        if (result.error instanceof ConfigurationError) throw result.error
        throw new SdkDefect("createWebhookClient", [{ kind: "Failure", failure: result.error }])
    }
    const owner = result.value
    const shutdown = () => runShutdown(owner.shutdown())
    return Object.freeze({
        id: owner.id,
        instance: Object.freeze({
            resolve: (options?: RequestOptions) =>
                executeOperation(owner.instance.resolveInfo(options), "instance.resolve", options),
        }),
        fetch: (options?: RequestOptions) =>
            executeOperation(
                owner.run("webhooks.fetchToken", () => webhookTokenFetch(owner.id), options),
                "webhooks.fetchToken",
                options,
            ),
        edit: (input: WebhookTokenEdit, options?: RequestOptions) =>
            executeOperation(
                owner.run("webhooks.editToken", () => webhookTokenEdit(owner.id, input), options),
                "webhooks.editToken",
                options,
            ),
        delete: (options?: RequestOptions) =>
            executeOperation(
                owner.run("webhooks.deleteToken", () => webhookTokenDelete(owner.id), options),
                "webhooks.deleteToken",
                options,
            ),
        send: ((input: WebhookMessageInput | MessageBuilder<true> | string, options?: WebhookSendOptions) =>
            executeOperation(
                owner.run("webhooks.send", () => webhookSend(owner.id, input, options), options),
                "webhooks.send",
                options,
            )) as WebhookClient["send"],
        fetchMessage: (id: string, options?: WebhookMessageOperationOptions) =>
            executeOperation(
                owner.run("webhooks.fetchMessage", () => webhookMessageFetch(owner.id, id, options), options),
                "webhooks.fetchMessage",
                options,
            ),
        editMessage: (id: string, input: WebhookMessageEdit | string, options?: WebhookMessageOperationOptions) =>
            executeOperation(
                owner.run("webhooks.editMessage", () => webhookMessageEdit(owner.id, id, input, options), options),
                "webhooks.editMessage",
                options,
            ),
        deleteMessage: (id: string, options?: WebhookMessageOperationOptions) =>
            executeOperation(
                owner.run("webhooks.deleteMessage", () => webhookMessageDelete(owner.id, id, options), options),
                "webhooks.deleteMessage",
                options,
            ),
        shutdown,
        [Symbol.asyncDispose]: async () => {
            await shutdown()
        },
    })
}

/**
 * Factory for default-API webhook clients, callable with credentials options or through `fromUrl`
 *
 * @category Invites and webhooks
 */
export interface CreateWebhookClient {
    (options: WebhookClientOptions): WebhookClient
    /**
     * Parse a Fluxer incoming webhook URL and create a webhook client for it.
     * Extracts the decimal ID, secret token and self-hosted `instance` origin when the URL does not target hosted Fluxer.
     * Invalid URLs or conflicting credential keys throw ConfigurationError without quoting the URL or token
     */
    fromUrl(url: string | URL, options?: WebhookClientUrlOptions): WebhookClient
}

/**
 * Create a client that uses one webhook's token rather than bot authentication.
 * Pass { id, token } or the credentials returned by a bot client's webhooks.create, or call `createWebhookClient.fromUrl`.
 * Creation is synchronous, validates locally and makes no request.
 * It copies the credential into a separate reference that hides the token when displayed.
 * Reuse one client per credential to share its request limits and rate waits.
 * The default instance is hosted Fluxer.
 * A self-hosted instance can be selected explicitly.
 * No token store or gateway is created.
 * Always await shutdown when finished.
 * Invalid settings throw ConfigurationError.
 * Unexpected creation failures throw SdkDefect. A throwing option getter or revealToken uses code application.defect
 * with the thrown value as its cause
 *
 * @example
 * ```ts
 * import { createWebhookClient } from "@neontechspace/fluxerly"
 * export async function webhookExample(id: string, token: string) {
 *     const webhook = createWebhookClient({ id, token })
 *     try {
 *         const message = await webhook.send({ content: "Deploying…" })
 *         return message.isErr() ? message : await webhook.editMessage(message.value.id, { content: "Deployed" })
 *     } finally {
 *         await webhook.shutdown()
 *     }
 * }
 * ```
 *
 * @category Invites and webhooks
 */
export const createWebhookClient: CreateWebhookClient = Object.assign(
    function createWebhookClient(options: WebhookClientOptions): WebhookClient {
        return buildWebhookClient(makeWebhookClient(options))
    },
    {
        fromUrl(url: string | URL, options?: WebhookClientUrlOptions): WebhookClient {
            return buildWebhookClient(makeWebhookClientFromUrl(url, options, false))
        },
    },
)
