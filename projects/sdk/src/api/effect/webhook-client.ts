import {
    type IncomingWebhook,
    type WebhookTokenEdit,
    type WebhookMessageInput,
    type WebhookMessageEdit,
    type WebhookClientUrlOptions,
    type WebhookCredentials,
    type WebhookOperationFailure,
    type WebhookMessageOperationOptions,
    type WebhookSendOptions,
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
import type * as Redacted from "effect/Redacted"
import * as Scope from "effect/Scope"
import type { MessageBuilder } from "#sdk/builders"
import type { Message } from "#sdk/messages"
import { type ResolvedInstance, effectInstance, type Instance } from "./instance.js"
import type { RequestOptions } from "#sdk/client"

/**
 * Credentials and limits for the Effect API's `createWebhookClient`.
 * Accepts a plain token string, a `Redacted.Redacted<string>` token, or `WebhookCredentials` from `webhooks.create`
 *
 * @category Invites and webhooks
 */
export type WebhookClientOptions = (
    | {
          /** Decimal ID of the webhook to use */
          readonly id: string
          /** Webhook secret token as plain text or Effect Redacted, of 1 through 256 letters, digits, underscores or hyphens */
          readonly token: string | Redacted.Redacted<string>
          /** Do not combine a token with WebhookCredentials */
          readonly revealToken?: never
      }
    | (WebhookCredentials & {
          /** Do not combine WebhookCredentials with a token */
          readonly token?: never
      })
) &
    WebhookClientUrlOptions

/** Send and manage one incoming webhook's messages using its webhook token.
 * Follower webhooks have no exposed token and Fluxer rejects their token-authenticated operations with UNKNOWN_WEBHOOK.
 * This client does not use a bot token, connect the gateway, cache resources or store tokens persistently
 *
 * Operations start when executed and preserve unexpected faults/interruption.
 * Cleanup defects stop retries and preserve any operation failure or interruption alongside the defect in Cause
 *
 * Requests default to a 30-second total deadline across queue waits, rate-limit waits, retries and HTTP.
 * Confirmed HTTP 429 responses use this client's shared rate-limit state as described on Client.
 * Cancellation interrupts only that operation and awaits request/body cleanup, without rolling back remote effects
 *
 * Errors contain only safe categories and status, never credential-bearing paths or upstream bodies
 *
 * Successful JSON bodies are capped at 16 MiB of response-body bytes before parsing, not total heap usage. Oversized successes fail with reason response.
 * A response failure after a mutation request was sent leaves an unknown outcome and never retries automatically
 *
 * Other client caches are not updated by this token-only client
 *
 * @category Invites and webhooks
 */
export interface WebhookClient {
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
    fetch(options?: RequestOptions): Effect.Effect<IncomingWebhook, WebhookOperationFailure>
    /**
     * Change this webhook's name or avatar using its token and return metadata without credentials.
     * To move it to another channel, use a bot client's webhooks.edit.
     * A failed or cancelled write can still have applied.
     * This method does not close the client
     */
    edit(input: WebhookTokenEdit, options?: RequestOptions): Effect.Effect<IncomingWebhook, WebhookOperationFailure>
    /**
     * Delete this webhook remotely using its token, succeeding after HTTP 204.
     * This does not close the client or release its local credential reference.
     * Later requests normally fail with notFound because the token was revoked.
     * Call shutdown separately to release the client's local resources
     */
    delete(options?: RequestOptions): Effect.Effect<void, WebhookOperationFailure>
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
    ): Effect.Effect<Message, WebhookOperationFailure>
    /**
     * Send a webhook message with wait=false, succeeding with void after HTTP 204 without returning the created message
     */
    send(
        input: WebhookMessageInput | MessageBuilder<true> | string,
        options: WebhookSendOptions & { readonly wait: false },
    ): Effect.Effect<void, WebhookOperationFailure>
    /**
     * Send a webhook message with a dynamic wait option, returning Message when wait is true or omitted and void when wait is false
     */
    send(
        input: WebhookMessageInput | MessageBuilder<true> | string,
        options?: WebhookSendOptions,
    ): Effect.Effect<Message | void, WebhookOperationFailure>
    /**
     * Fetch a message authored by this webhook in its current channel, using a decimal message ID.
     * Targeting a message authored by another account fails with notFound (UNKNOWN_MESSAGE).
     * For a message in a thread, including a forum post, set options.threadId to the thread's ID.
     * Eligible transient read failures have bounded retries
     */
    fetchMessage(
        messageId: string,
        options?: WebhookMessageOperationOptions,
    ): Effect.Effect<Message, WebhookOperationFailure>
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
    ): Effect.Effect<Message, WebhookOperationFailure>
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
    ): Effect.Effect<void, WebhookOperationFailure>
    /**
     * Permanently stop this local client, reject new work, cancel active work and await transport cleanup.
     * The client drops its token reference, but its logger keeps a copy to mask it while the client object is reachable.
     * Drop the client object to release it. The remote webhook and caller-held credentials remain.
     * Concurrent calls wait for the same pending cleanup.
     * No expected failure is returned
     *
     * @remarks
     * Cleanup defects remain in the Cause
     */
    shutdown(): Effect.Effect<void>
}

function buildNativeWebhookClient(
    ownerEffect: ReturnType<typeof makeWebhookClient>,
): Effect.Effect<WebhookClient, never, Scope.Scope> {
    return Effect.gen(function* () {
        const owner = yield* ownerEffect.pipe(Effect.orDie)
        yield* Effect.addFinalizer(() => owner.shutdown())
        let instance: ResolvedInstance | undefined
        return Object.freeze({
            id: owner.id,
            instance: Object.freeze({
                resolve: (options?: RequestOptions) =>
                    owner.instance
                        .resolveInfo(options)
                        .pipe(Effect.map((value) => (instance ??= effectInstance(value)))),
            }),
            fetch: (options?: RequestOptions) =>
                owner.run("webhooks.fetchToken", () => webhookTokenFetch(owner.id), options),
            edit: (input: WebhookTokenEdit, options?: RequestOptions) =>
                owner.run("webhooks.editToken", () => webhookTokenEdit(owner.id, input), options),
            delete: (options?: RequestOptions) =>
                owner.run("webhooks.deleteToken", () => webhookTokenDelete(owner.id), options),
            send: ((input: WebhookMessageInput | MessageBuilder<true> | string, options?: WebhookSendOptions) =>
                owner.run(
                    "webhooks.send",
                    () => webhookSend(owner.id, input, options),
                    options,
                )) as WebhookClient["send"],
            fetchMessage: (id: string, options?: WebhookMessageOperationOptions) =>
                owner.run("webhooks.fetchMessage", () => webhookMessageFetch(owner.id, id, options), options),
            editMessage: (id: string, input: WebhookMessageEdit | string, options?: WebhookMessageOperationOptions) =>
                owner.run("webhooks.editMessage", () => webhookMessageEdit(owner.id, id, input, options), options),
            deleteMessage: (id: string, options?: WebhookMessageOperationOptions) =>
                owner.run("webhooks.deleteMessage", () => webhookMessageDelete(owner.id, id, options), options),
            shutdown: () => owner.shutdown(),
        })
    })
}

/**
 * Factory for Effect-API webhook clients, callable with credentials options or through `fromUrl`
 *
 * @category Invites and webhooks
 */
export interface CreateWebhookClient {
    (options: WebhookClientOptions): Effect.Effect<WebhookClient, never, Scope.Scope>
    /**
     * Parse a Fluxer incoming webhook URL (or a Redacted URL string) and create a scoped webhook client when run.
     * Extracts the decimal ID, secret token and self-hosted `instance` origin when the URL does not target hosted Fluxer.
     * Invalid URLs or conflicting credential keys die with ConfigurationError without quoting the URL or token
     */
    fromUrl(
        url: string | URL | Redacted.Redacted<string>,
        options?: WebhookClientUrlOptions,
    ): Effect.Effect<WebhookClient, never, Scope.Scope>
}

/**
 * Create a webhook-only client for hosted Fluxer or an explicitly selected self-hosted instance, from `{ id, token }`
 * (plain or Redacted), redacted creation credentials, or `createWebhookClient.fromUrl`.
 * Validate the inputs locally without requests. The client copies the credential into its own redacted reference.
 * Creation starts when the Effect executes. Closing its Scope shuts down the client.
 * The Effect Clock available when creation executes owns this client's request queue and deadlines. Providing a
 * different Clock around a later operation does not replace that owner Clock.
 * The SDK does not persist the token, connect a gateway or authenticate as a bot. Reuse one client per credential to share request slots, queue limits and rate-limit waits.
 * Invalid configuration is misuse and dies with ConfigurationError, and other defects retain their Cause
 * @example
 * ```ts
 * import { Effect } from "effect"
 * import { createWebhookClient } from "@neontechspace/fluxerly/effect"
 * export const webhookExample = (id: string, token: string) => Effect.scoped(Effect.gen(function* () {
 *     const webhook = yield* createWebhookClient({ id, token })
 *     const message = yield* webhook.send({ content: "Deploying…" })
 *     return yield* webhook.editMessage(message.id, { content: "Deployed" })
 * }))
 * ```
 *
 * @category Invites and webhooks
 */
export const createWebhookClient: CreateWebhookClient = Object.assign(
    function createWebhookClient(options: WebhookClientOptions): Effect.Effect<WebhookClient, never, Scope.Scope> {
        return buildNativeWebhookClient(makeWebhookClient(options, true))
    },
    {
        fromUrl(
            url: string | URL | Redacted.Redacted<string>,
            options?: WebhookClientUrlOptions,
        ): Effect.Effect<WebhookClient, never, Scope.Scope> {
            return buildNativeWebhookClient(makeWebhookClientFromUrl(url, options, true))
        },
    },
)
