import type { AttachmentInput } from "./attachments.js"
import type {
    Embed,
    EmbedAuthor,
    EmbedAuthorInput,
    EmbedChild,
    EmbedFieldInput,
    EmbedFooter,
    EmbedFooterInput,
    EmbedInput,
    EmbedMedia,
    EmbedMediaInput,
} from "./embeds.js"
import {
    MessageFlags,
    type AllowedMentions,
    type MessageInput,
    type PollInput,
    type MessageNonce,
    type MessageReference,
} from "./messages.js"
import { colors, type ColorInput } from "./colors.js"
import { ConfigurationError } from "./errors.js"
import { HelperError } from "./helpers.js"

/**
 * Display settings for one field added with EmbedBuilder.field
 *
 * @category Builders and formatting
 */
export interface EmbedFieldOptions {
    /** Request side-by-side display with neighboring inline fields. Omit or use false for a full-width field */
    readonly inline?: boolean
}

/**
 * Assemble an embed by chaining methods, then pass the builder or `build()`'s plain object in a message operation's embeds.
 * A message operation builds a supplied builder once when it reads its input, so later changes do not affect that operation.
 * Setters change this builder and return it so calls can be chained. Later setters replace earlier values, while field methods append.
 * Every build returns a fresh object, including copied author, footer, media and field objects.
 * The builder reads supported properties by name, including inherited properties and getters that do not appear in normal key lists.
 * Server-generated read-only fields on a received Embed and its nested author, footer and media objects are omitted so a received embed can be edited or resent, while non-object values and other unknown own enumerable fields remain for the message operation to validate.
 * Building sends nothing. Only color and timestamp convert their input, throwing HelperError for input they cannot convert.
 * The field method throws ConfigurationError for options that are not an object with an optional boolean inline, and EmbedBuilder.from throws ConfigurationError for non-object input or non-array fields.
 * Message operations check lengths, URLs and server limits
 *
 * @category Builders and formatting
 */
export class EmbedBuilder {
    private titleValue: string | undefined
    private descriptionValue: string | undefined
    private urlValue: string | undefined
    private colorValue: EmbedInput["color"]
    private timestampValue: number | string | undefined
    private authorValue: EmbedAuthorInput | undefined
    private footerValue: EmbedFooterInput | undefined
    private imageValue: EmbedMediaInput | undefined
    private thumbnailValue: EmbedMediaInput | undefined
    private readonly fieldValues: EmbedFieldInput[] = []
    private extraFields: Record<PropertyKey, unknown> | undefined

    /**
     * Create a new mutable EmbedBuilder by deep-copying an existing EmbedInput object, received Embed, EmbedChild or EmbedBuilder.
     * Server-generated read-only fields from a received Embed, such as `type`, `provider`, `proxyIconUrl` and media
     * metadata, are omitted so the built embed passes message validation on send or edit.
     * A decimal color string is copied unchanged for the message operation to convert.
     * Later changes to the source or the returned builder do not affect each other.
     * Non-object input or a non-array fields property throws ConfigurationError
     */
    static from(embed: EmbedInput | Embed | EmbedChild | EmbedBuilder): EmbedBuilder {
        if (embed instanceof EmbedBuilder) return embed.clone()
        if (!structuralRecord(embed))
            throw new ConfigurationError("embed", "EmbedBuilder.from requires an embed object or EmbedBuilder")
        const source = copyReceivedEmbed(embed)
        if (source.fields !== undefined && !Array.isArray(source.fields))
            throw new ConfigurationError("embed", "EmbedBuilder.from fields must be an array")
        const builder = new EmbedBuilder()
        if (source.title !== undefined) builder.titleValue = source.title
        if (source.description !== undefined) builder.descriptionValue = source.description
        if (source.url !== undefined) builder.urlValue = source.url
        if (source.color !== undefined) builder.colorValue = source.color
        if (source.timestamp !== undefined) builder.timestampValue = source.timestamp
        if (source.author !== undefined) builder.authorValue = source.author
        if (source.footer !== undefined) builder.footerValue = source.footer
        if (source.image !== undefined) builder.imageValue = source.image
        if (source.thumbnail !== undefined) builder.thumbnailValue = source.thumbnail
        if (source.fields !== undefined) builder.fieldValues.push(...source.fields)
        const extra = copyOwnProperties(source, embedInputKeys)
        if (extra !== undefined) builder.extraFields = extra
        return builder
    }

    /** Return an independent deep copy of this builder, including copied author, footer, media and field objects */
    clone(): EmbedBuilder {
        const copy = new EmbedBuilder()
        copy.titleValue = this.titleValue
        copy.descriptionValue = this.descriptionValue
        copy.urlValue = this.urlValue
        copy.colorValue = this.colorValue
        copy.timestampValue = this.timestampValue
        if (this.authorValue !== undefined) copy.authorValue = copyEmbedAuthor(this.authorValue)
        if (this.footerValue !== undefined) copy.footerValue = copyEmbedFooter(this.footerValue)
        if (this.imageValue !== undefined) copy.imageValue = copyEmbedMedia(this.imageValue)
        if (this.thumbnailValue !== undefined) copy.thumbnailValue = copyEmbedMedia(this.thumbnailValue)
        copy.fieldValues.push(...this.fieldValues.map(copyEmbedField))
        if (this.extraFields !== undefined) copy.extraFields = copyOwnProperties(this.extraFields)
        return copy
    }

    /** Replace the title text and return this builder. Message operations enforce the 256-character limit */
    title(value: string): this {
        this.titleValue = value
        return this
    }

    /** Replace the body text and return this builder. Message operations enforce the 4096-character limit */
    description(value: string): this {
        this.descriptionValue = value
        return this
    }

    /** Replace the destination opened from the title and return this builder. The URL is not checked or fetched here */
    url(value: string): this {
        this.urlValue = value
        return this
    }

    /**
     * Replace the color and return this builder. Accepts any ColorInput, such as `0xff8800`, `"#ff8800"` or `[255, 136, 0]`,
     * converted with colors.parse. This setter reads six-digit strings as hexadecimal, even without a leading `#`.
     * Input that cannot be converted throws HelperError with operation embed.color
     */
    color(value: ColorInput): this {
        try {
            this.colorValue = colors.parse(value)
        } catch (error) {
            throw new HelperError("embed.color", "color", { cause: error })
        }
        return this
    }

    /**
     * Replace the embed's timestamp and return this builder. Accepts a Date, Unix epoch milliseconds or an ISO 8601
     * string with a timezone. A Date or number is converted with toISOString, and a string is kept for the message
     * operation to validate. An invalid Date or a number outside the Date range throws HelperError with operation embed.timestamp
     */
    timestamp(value: Date | number | string): this {
        if (typeof value === "string") {
            this.timestampValue = value
            return this
        }
        const date = value instanceof Date ? value : new Date(value)
        if (!Number.isFinite(date.getTime())) throw new HelperError("embed.timestamp", "time")
        this.timestampValue = date.toISOString()
        return this
    }

    /** Replace the author label and optional links, copy the supplied object while omitting server-only fields, then return this builder */
    author(value: EmbedAuthorInput | EmbedAuthor): this {
        this.authorValue = copyEmbedAuthor(value)
        return this
    }

    /** Replace the footer text and optional icon, then return this builder. A string sets `{ text }`, and an object is copied while omitting server-only fields */
    footer(value: string | EmbedFooterInput | EmbedFooter): this {
        this.footerValue = typeof value === "string" ? { text: value } : copyEmbedFooter(value)
        return this
    }

    /** Replace the full-size image URL and optional alternative text, then return this builder. A string sets `{ url }`, and an object is copied while omitting server-only fields. No image is uploaded or fetched */
    image(value: string | EmbedMediaInput | EmbedMedia): this {
        this.imageValue = typeof value === "string" ? { url: value } : copyEmbedMedia(value)
        return this
    }

    /** Replace the small image URL and optional alternative text, then return this builder. A string sets `{ url }`, and an object is copied while omitting server-only fields. No image is uploaded or fetched */
    thumbnail(value: string | EmbedMediaInput | EmbedMedia): this {
        this.thumbnailValue = typeof value === "string" ? { url: value } : copyEmbedMedia(value)
        return this
    }

    /** Add a named section after existing fields and return this builder.
     * Set options.inline to true to request side-by-side display. It defaults to false when the message is sent.
     * Options that are not an object, or an inline value that is not a boolean, throw ConfigurationError
     */
    field(name: string, value: string, options?: EmbedFieldOptions): this {
        // A boolean third argument is the removed field(name, value, inline) form, which would otherwise drop inline
        if (options !== undefined && (typeof options !== "object" || options === null || Array.isArray(options)))
            throw new ConfigurationError("embedField", "EmbedBuilder.field options must be an object", {
                hint: "Pass display settings as an object, such as field(name, value, { inline: true })",
            })
        const inline = (options as { readonly inline?: unknown } | undefined)?.inline
        if (inline !== undefined && typeof inline !== "boolean")
            throw new ConfigurationError("embedField", "EmbedBuilder.field options.inline must be a boolean", {
                hint: "Pass display settings as an object, such as field(name, value, { inline: true })",
            })
        this.fieldValues.push(inline === undefined ? { name, value } : { name, value, inline })
        return this
    }

    /** Add field objects after existing fields in argument order and return this builder. Copies each object, passing no arguments adds nothing */
    addFields(...values: readonly EmbedFieldInput[]): this {
        this.fieldValues.push(...values.map(copyEmbedField))
        return this
    }

    /**
     * Return a fresh plain input snapshot for `messages.send`, `messages.reply` or `messages.edit`.
     * This method performs no URL, length, attachment or provider-limit validation
     */
    build(): EmbedInput {
        return {
            ...(this.extraFields === undefined ? {} : (copyOwnProperties(this.extraFields) ?? {})),
            ...(this.titleValue === undefined ? {} : { title: this.titleValue }),
            ...(this.descriptionValue === undefined ? {} : { description: this.descriptionValue }),
            ...(this.urlValue === undefined ? {} : { url: this.urlValue }),
            ...(this.colorValue === undefined ? {} : { color: this.colorValue }),
            ...(this.timestampValue === undefined ? {} : { timestamp: this.timestampValue }),
            ...(this.authorValue === undefined ? {} : { author: copyEmbedAuthor(this.authorValue) }),
            ...(this.footerValue === undefined ? {} : { footer: copyEmbedFooter(this.footerValue) }),
            ...(this.imageValue === undefined ? {} : { image: copyEmbedMedia(this.imageValue) }),
            ...(this.thumbnailValue === undefined ? {} : { thumbnail: copyEmbedMedia(this.thumbnailValue) }),
            ...(this.fieldValues.length === 0 ? {} : { fields: this.fieldValues.map(copyEmbedField) }),
        }
    }
}

/**
 * Assemble a message by chaining methods, then pass the builder directly to send or reply operations or send the plain object returned by `build()`.
 * A send or reply operation builds a supplied builder once when it reads its input, so later changes do not affect that operation.
 * Methods change the same builder. Content and settings replace earlier values, while embeds, attachments and stickers append.
 * The builder reads supported properties by name, including inherited properties and getters that do not appear in normal key lists.
 * Copy a received Embed with `EmbedBuilder.from` before passing it to `embed` or `addEmbeds`. Non-object values and unknown own enumerable fields remain for the message operation to validate.
 * Building does not send or validate a message. The tts, suppressEmbeds and suppressNotifications methods throw ConfigurationError for non-boolean arguments. In TypeScript, select content, an embed, an attachment or a sticker before passing the builder or calling build.
 * JavaScript can pass or build an empty builder, but message operations reject it. The HasBody type parameter tracks whether a body was selected, not whether its content is valid
 *
 * @category Builders and formatting
 */
export class MessageBuilder<HasBody extends boolean = false> {
    // oxlint-disable-next-line no-unused-private-class-members -- keeps empty and sendable builders distinct at compile time
    declare private readonly hasBodyState: HasBody
    private contentValue: string | null | undefined
    private readonly embedValues: EmbedInput[] = []
    private readonly attachmentValues: AttachmentInput[] = []
    private readonly stickerValues: string[] = []
    private pollValue?: MessageInput["poll"]
    private allowedMentionsValue: AllowedMentions | undefined
    private messageReferenceValue: MessageReference | undefined
    private flagsValue: number | undefined
    private nonceValue: MessageNonce | undefined
    private ttsValue: boolean | undefined
    private extraFields: Record<PropertyKey, unknown> | undefined

    /** Start with no content or settings. TypeScript callers must use a body-selection method before build, not choose HasBody themselves */
    constructor(..._empty: [HasBody] extends [false] ? ([false] extends [HasBody] ? [] : [never]) : [never]) {}

    /**
     * Create a new mutable MessageBuilder by deep-copying an existing MessageBuilder, preserving its HasBody state.
     * Later changes to the source or the returned builder do not affect each other
     */
    static from<B extends boolean>(input: MessageBuilder<B>): MessageBuilder<B>
    /**
     * Create a new mutable MessageBuilder by deep-copying a text string or plain MessageInput object.
     * Embeds, polls, allowedMentions, messageReference, stickerIds and attachment metadata are copied, while attachment byte,
     * file and stream sources stay shared just as with `attachment`.
     * Non-object input or non-array embeds, attachments or stickerIds throws ConfigurationError
     */
    static from(input: string | MessageInput): MessageBuilder<true>
    static from(
        input: string | MessageInput | MessageBuilder<boolean>,
    ): MessageBuilder<true> | MessageBuilder<boolean> {
        if (input instanceof MessageBuilder) return input.clone()
        if (typeof input === "string") return new MessageBuilder().content(input)
        if (!structuralRecord(input))
            throw new ConfigurationError(
                "message",
                "MessageBuilder.from requires a string, message input object or MessageBuilder",
            )
        const source = input as Record<string, unknown>
        const embeds = source.embeds
        if (embeds !== undefined && !Array.isArray(embeds))
            throw new ConfigurationError("message", "MessageBuilder.from embeds must be an array")
        const attachments = source.attachments
        if (attachments !== undefined && !Array.isArray(attachments))
            throw new ConfigurationError("message", "MessageBuilder.from attachments must be an array")
        const stickerIds = source.stickerIds
        if (stickerIds !== undefined && !Array.isArray(stickerIds))
            throw new ConfigurationError("message", "MessageBuilder.from stickerIds must be an array")
        const builder = new MessageBuilder() as unknown as MessageBuilder<true>
        if (source.content !== undefined) builder.contentValue = source.content as string | null
        if (embeds !== undefined)
            builder.embedValues.push(
                ...(embeds as readonly (EmbedInput | EmbedBuilder)[]).map((value) =>
                    copyEmbedInput(value instanceof EmbedBuilder ? value.build() : value),
                ),
            )
        if (attachments !== undefined)
            builder.attachmentValues.push(...(attachments as readonly AttachmentInput[]).map(copyAttachment))
        if (stickerIds !== undefined) builder.stickerValues.push(...(stickerIds as readonly string[]))
        if (source.poll !== undefined) builder.pollValue = structuredClone(source.poll as MessageInput["poll"])
        if (source.allowedMentions !== undefined)
            builder.allowedMentionsValue = copyAllowedMentions(source.allowedMentions as AllowedMentions)
        if (source.messageReference !== undefined)
            builder.messageReferenceValue = copyMessageReference(source.messageReference as MessageReference)
        if (source.flags !== undefined) builder.flagsValue = source.flags as number
        if (source.nonce !== undefined) builder.nonceValue = source.nonce as MessageNonce
        if (source.tts !== undefined) builder.ttsValue = source.tts as boolean
        const extra = copyOwnProperties(source, messageInputKeys)
        if (extra !== undefined) builder.extraFields = extra
        return builder
    }

    /** Return an independent deep copy of this builder, preserving its HasBody state */
    clone(): MessageBuilder<HasBody> {
        const copy = new MessageBuilder() as unknown as MessageBuilder<HasBody>
        copy.contentValue = this.contentValue
        copy.embedValues.push(...this.embedValues.map(copyEmbedInput))
        copy.attachmentValues.push(...this.attachmentValues.map(copyAttachment))
        copy.stickerValues.push(...this.stickerValues)
        if (this.pollValue !== undefined) copy.pollValue = structuredClone(this.pollValue)
        if (this.allowedMentionsValue !== undefined)
            copy.allowedMentionsValue = copyAllowedMentions(this.allowedMentionsValue)
        if (this.messageReferenceValue !== undefined)
            copy.messageReferenceValue = copyMessageReference(this.messageReferenceValue)
        copy.flagsValue = this.flagsValue
        copy.nonceValue = this.nonceValue
        copy.ttsValue = this.ttsValue
        if (this.extraFields !== undefined) copy.extraFields = copyOwnProperties(this.extraFields)
        return copy
    }

    /** Replace the message text and return this builder, now buildable in TypeScript. Empty or invalid text is still checked by the message operation */
    content(value: string): MessageBuilder<true> {
        this.contentValue = value
        return this as unknown as MessageBuilder<true>
    }

    /** Add one embed and return this builder, now buildable in TypeScript.
     * Copies the embed's nested objects and fields now. Later changes to the supplied embed or EmbedBuilder do not change this message
     */
    embed(value: EmbedInput | EmbedBuilder): MessageBuilder<true> {
        this.embedValues.push(copyEmbedInput(value instanceof EmbedBuilder ? value.build() : value))
        return this as unknown as MessageBuilder<true>
    }

    /** Add one or more embeds in argument order and return this builder, now buildable in TypeScript, copying each just as `embed` does. Message operations check the final count */
    addEmbeds(
        ...values: [first: EmbedInput | EmbedBuilder, ...rest: (EmbedInput | EmbedBuilder)[]]
    ): MessageBuilder<true>
    /** Add zero or more embeds from a dynamic array in argument order and return this builder, keeping its current buildable state and copying each just as `embed` does. Message operations check the final count */
    addEmbeds(...values: readonly (EmbedInput | EmbedBuilder)[]): MessageBuilder<HasBody>
    addEmbeds(...values: readonly (EmbedInput | EmbedBuilder)[]): MessageBuilder<true> | MessageBuilder<HasBody> {
        this.embedValues.push(
            ...values.map((value) => copyEmbedInput(value instanceof EmbedBuilder ? value.build() : value)),
        )
        return this as unknown as MessageBuilder<true>
    }

    /**
     * Add one attachment, copying its metadata while keeping the original bytes, file or stream source.
     * Return this builder, now buildable in TypeScript. File, stream and byte references are not copied or read here.
     * The builder and its outputs retain those references. Sending does not clear the builder, and direct operations own copying or consuming their inputs
     */
    attachment(value: AttachmentInput): MessageBuilder<true> {
        this.attachmentValues.push(copyAttachment(value))
        return this as unknown as MessageBuilder<true>
    }

    /** Add one or more attachments in argument order and return this builder, now buildable in TypeScript. Metadata is copied, but bytes, file and stream sources stay shared just as with `attachment` */
    addAttachments(...values: [first: AttachmentInput, ...rest: AttachmentInput[]]): MessageBuilder<true>
    /** Add zero or more attachments from a dynamic array in argument order and return this builder, keeping its current buildable state. Metadata is copied, but bytes, file and stream sources stay shared just as with `attachment` */
    addAttachments(...values: readonly AttachmentInput[]): MessageBuilder<HasBody>
    addAttachments(...values: readonly AttachmentInput[]): MessageBuilder<true> | MessageBuilder<HasBody> {
        this.attachmentValues.push(...values.map(copyAttachment))
        return this as unknown as MessageBuilder<true>
    }

    /** Replace the poll with an independent copy. The message operation checks the poll before sending */
    poll(value: PollInput): MessageBuilder<true> {
        this.pollValue = structuredClone(value)
        return this as unknown as MessageBuilder<true>
    }

    /** Add a decimal sticker ID after existing stickers and return this builder. The ID and final sticker count are checked when sending */
    sticker(value: string): MessageBuilder<true> {
        this.stickerValues.push(value)
        return this as unknown as MessageBuilder<true>
    }

    /** Add one or more decimal sticker IDs in argument order and return this builder, now buildable in TypeScript. This does not look up or validate the stickers */
    addStickers(...values: [first: string, ...rest: string[]]): MessageBuilder<true>
    /** Add zero or more decimal sticker IDs from a dynamic array in argument order and return this builder, keeping its current buildable state. This does not look up or validate the stickers */
    addStickers(...values: readonly string[]): MessageBuilder<HasBody>
    addStickers(...values: readonly string[]): MessageBuilder<true> | MessageBuilder<HasBody> {
        this.stickerValues.push(...values)
        return this as unknown as MessageBuilder<true>
    }

    /** Replace who may be notified by mention text, copy user/role arrays, and preserve other values for message-operation validation.
     * If omitted, message operations keep notifications disabled. This method alone neither inserts mention text nor notifies anyone
     */
    allowedMentions(value: AllowedMentions): this {
        this.allowedMentionsValue = copyAllowedMentions(value)
        return this
    }

    /** Choose the message to reply to when using `messages.send`, copy its reference, then return this builder. No message is fetched */
    reference(value: MessageReference): this {
        this.messageReferenceValue = copyMessageReference(value)
        return this
    }

    /** Replace the numeric message flags and return this builder, without validating the value.
     * Message sends and replies accept MessageFlags.SuppressEmbeds, MessageFlags.SuppressNotifications and MessageFlags.VoiceMessage. A voice note requires exactly one audio attachment with duration and waveform and no visible content, embeds or stickers
     */
    flags(value: number): this {
        this.flagsValue = value
        return this
    }

    /** Set or clear MessageFlags.SuppressEmbeds on this builder's flags and return this builder. Defaults to true when omitted.
     * Preserves other bits already set through flags or suppressNotifications. A non-boolean value throws ConfigurationError
     */
    suppressEmbeds(value = true): this {
        if (typeof value !== "boolean")
            throw new ConfigurationError("flags", "MessageBuilder.suppressEmbeds value must be a boolean")
        this.flagsValue = value
            ? (this.flagsValue ?? 0) | MessageFlags.SuppressEmbeds
            : (this.flagsValue ?? 0) & ~MessageFlags.SuppressEmbeds
        return this
    }

    /** Set or clear MessageFlags.SuppressNotifications on this builder's flags and return this builder. Defaults to true when omitted.
     * Preserves other bits already set through flags or suppressEmbeds. A non-boolean value throws ConfigurationError
     */
    suppressNotifications(value = true): this {
        if (typeof value !== "boolean")
            throw new ConfigurationError("flags", "MessageBuilder.suppressNotifications value must be a boolean")
        this.flagsValue = value
            ? (this.flagsValue ?? 0) | MessageFlags.SuppressNotifications
            : (this.flagsValue ?? 0) & ~MessageFlags.SuppressNotifications
        return this
    }

    /** Request text-to-speech delivery and return this builder. Defaults to true when omitted.
     * A non-boolean value throws ConfigurationError. Fluxer sends a normal message when the bot lacks Send TTS Messages
     */
    tts(value = true): this {
        if (typeof value !== "boolean")
            throw new ConfigurationError("tts", "MessageBuilder.tts value must be a boolean")
        this.ttsValue = value
        return this
    }

    /** Replace the correlation nonce and return this builder, without validating the value.
     * Message operations check length, blank text and integer range, and generate a nonce when omitted
     */
    nonce(value: MessageNonce): this {
        this.nonceValue = value
        return this
    }

    /**
     * Return a fresh plain `MessageInput` after selecting content, an embed, an attachment, a sticker or a poll.
     * Before a body is selected, TypeScript rejects the call with an error naming selectContentEmbedAttachmentOrStickerBeforeBuild.
     * Sending or replying checks empty text, arrays, attachments and server limits, not this method.
     * JavaScript can call this on an empty builder and receive `{}`, which message operations reject locally
     */
    readonly build = (() => {
        return {
            ...(this.extraFields === undefined ? {} : (copyOwnProperties(this.extraFields) ?? {})),
            ...(this.contentValue === undefined ? {} : { content: this.contentValue }),
            ...(this.embedValues.length === 0 ? {} : { embeds: this.embedValues.map(copyEmbedInput) }),
            ...(this.attachmentValues.length === 0 ? {} : { attachments: this.attachmentValues.map(copyAttachment) }),
            ...(this.stickerValues.length === 0 ? {} : { stickerIds: [...this.stickerValues] }),
            ...(this.pollValue === undefined ? {} : { poll: structuredClone(this.pollValue) }),
            ...(this.allowedMentionsValue === undefined
                ? {}
                : { allowedMentions: copyAllowedMentions(this.allowedMentionsValue) }),
            ...(this.messageReferenceValue === undefined
                ? {}
                : { messageReference: copyMessageReference(this.messageReferenceValue) }),
            ...(this.flagsValue === undefined ? {} : { flags: this.flagsValue }),
            ...(this.nonceValue === undefined ? {} : { nonce: this.nonceValue }),
            ...(this.ttsValue === undefined ? {} : { tts: this.ttsValue }),
        } as MessageInput
    }) as [HasBody] extends [true]
        ? [true] extends [HasBody]
            ? () => MessageInput
            : MissingMessageBody
        : MissingMessageBody
}

/**
 * The type of MessageBuilder.build before a body is selected. Calling it fails to compile with an error that names the
 * missing argument selectContentEmbedAttachmentOrStickerBeforeBuild, which states the fix
 *
 * @category Builders and formatting
 */
export type MissingMessageBody = (selectContentEmbedAttachmentOrStickerBeforeBuild: never) => never

/** Start optional chainable builders for embed and message objects.
 * Both package entry points return builders immediately, not lazy Effects
 *
 * @category Builders and formatting
 */
export const builders: Readonly<{
    /** Return a new empty EmbedBuilder. Call build to get a plain embed object, no message is sent */
    embed: () => EmbedBuilder
    /** Return a new empty MessageBuilder. Select content, an embed, an attachment or a sticker before building */
    message: () => MessageBuilder<false>
}> = Object.freeze({
    embed: () => new EmbedBuilder(),
    message: () => new MessageBuilder(),
})

/** Writable top-level keys of MessageInput */
const messageInputKeys: ReadonlySet<PropertyKey> = new Set([
    "content",
    "embeds",
    "attachments",
    "stickerIds",
    "poll",
    "allowedMentions",
    "messageReference",
    "flags",
    "nonce",
    "tts",
])

/** Writable top-level keys of EmbedInput */
const embedInputKeys: ReadonlySet<PropertyKey> = new Set([
    "title",
    "description",
    "url",
    "color",
    "timestamp",
    "author",
    "footer",
    "image",
    "thumbnail",
    "fields",
])

/** Server-only fields present on received Embed objects that message sends and edits reject locally */
const embedReadOnlyKeys: ReadonlySet<PropertyKey> = new Set([
    "type",
    "provider",
    "video",
    "audio",
    "html",
    "htmlWidth",
    "htmlHeight",
    "nsfw",
    "children",
])
const embedAuthorReadOnlyKeys: ReadonlySet<PropertyKey> = new Set(["proxyIconUrl"])
const embedFooterReadOnlyKeys: ReadonlySet<PropertyKey> = new Set(["proxyIconUrl"])
const embedMediaReadOnlyKeys: ReadonlySet<PropertyKey> = new Set([
    "proxyUrl",
    "contentType",
    "contentHash",
    "width",
    "height",
    "placeholder",
    "duration",
    "flags",
])

const embedPropertyNames: readonly (keyof EmbedInput)[] = [
    "title",
    "description",
    "url",
    "color",
    "timestamp",
    "author",
    "footer",
    "image",
    "thumbnail",
    "fields",
]

function copyReceivedEmbed(value: EmbedInput | Embed | EmbedChild): EmbedInput {
    return copyEmbedRecord(value as EmbedInput, true)
}

function copyEmbedInput(value: EmbedInput): EmbedInput {
    return copyEmbedRecord(value, false)
}

function copyEmbedRecord(value: EmbedInput, stripReadOnly: boolean): EmbedInput {
    const copied = copyStructuralInput<EmbedInput>(
        value,
        embedPropertyNames,
        stripReadOnly ? embedReadOnlyKeys : undefined,
    )
    if (!structuralRecord(copied)) return copied
    return {
        ...copied,
        ...(copied.author === undefined ? {} : { author: copyEmbedAuthor(copied.author, stripReadOnly) }),
        ...(copied.footer === undefined ? {} : { footer: copyEmbedFooter(copied.footer, stripReadOnly) }),
        ...(copied.image === undefined ? {} : { image: copyEmbedMedia(copied.image, stripReadOnly) }),
        ...(copied.thumbnail === undefined ? {} : { thumbnail: copyEmbedMedia(copied.thumbnail, stripReadOnly) }),
        ...(Array.isArray(copied.fields) ? { fields: copied.fields.map(copyEmbedField) } : {}),
    }
}

function copyAllowedMentions(value: AllowedMentions): AllowedMentions {
    const copied = copyStructuralInput(value, ["users", "roles", "everyone", "repliedUser"])
    if (!structuralRecord(copied)) return copied
    return {
        ...copied,
        ...(Array.isArray(copied.users) ? { users: [...copied.users] } : {}),
        ...(Array.isArray(copied.roles) ? { roles: [...copied.roles] } : {}),
    }
}

function copyEmbedAuthor(value: EmbedAuthorInput | EmbedAuthor, stripReadOnly = true): EmbedAuthorInput {
    return copyStructuralInput<EmbedAuthorInput>(
        value as EmbedAuthorInput,
        ["name", "url", "iconUrl"],
        stripReadOnly ? embedAuthorReadOnlyKeys : undefined,
    )
}

function copyEmbedFooter(value: EmbedFooterInput | EmbedFooter, stripReadOnly = true): EmbedFooterInput {
    return copyStructuralInput<EmbedFooterInput>(
        value as EmbedFooterInput,
        ["text", "iconUrl"],
        stripReadOnly ? embedFooterReadOnlyKeys : undefined,
    )
}

function copyEmbedMedia(value: EmbedMediaInput | EmbedMedia, stripReadOnly = true): EmbedMediaInput {
    return copyStructuralInput<EmbedMediaInput>(
        value as EmbedMediaInput,
        ["url", "description"],
        stripReadOnly ? embedMediaReadOnlyKeys : undefined,
    )
}

function copyEmbedField(value: EmbedFieldInput): EmbedFieldInput {
    return copyStructuralInput(value, ["name", "value", "inline"])
}

function copyOwnProperties(
    source: object,
    omittedKeys?: ReadonlySet<PropertyKey>,
): Record<PropertyKey, unknown> | undefined {
    const copied: Record<PropertyKey, unknown> = {}
    let hasKeys = false
    for (const key of Reflect.ownKeys(source)) {
        if (omittedKeys?.has(key)) continue
        if (!Object.prototype.propertyIsEnumerable.call(source, key)) continue
        hasKeys = true
        const item = (source as Record<PropertyKey, unknown>)[key]
        if (key === "__proto__")
            Object.defineProperty(copied, key, { value: item, enumerable: true, writable: true, configurable: true })
        else copied[key] = item
    }
    return hasKeys ? copied : undefined
}

function copyAttachment(value: AttachmentInput): AttachmentInput {
    return copyStructuralInput(value, [
        "data",
        "file",
        "stream",
        "size",
        "filename",
        "contentType",
        "title",
        "description",
        "spoiler",
        "explicitMedia",
        "duration",
        "waveform",
    ])
}

function copyMessageReference(value: MessageReference): MessageReference {
    return copyStructuralInput(value, ["id", "channelId"])
}

/** Copy an object's enumerable own keys (skipping omitted read-only keys) and supported properties read from that object.
 * Other values remain unchanged for the message operation to validate
 */
function copyStructuralInput<Value extends object>(
    value: Value,
    properties: readonly (keyof Value)[],
    omittedKeys?: ReadonlySet<PropertyKey>,
): Value {
    if (!structuralRecord(value)) return value
    const copied: Record<PropertyKey, unknown> = {}
    for (const key of Reflect.ownKeys(value)) {
        if (omittedKeys?.has(key)) continue
        if (!Object.prototype.propertyIsEnumerable.call(value, key)) continue
        const item = (value as Record<PropertyKey, unknown>)[key]
        if (key === "__proto__")
            Object.defineProperty(copied, key, { value: item, enumerable: true, writable: true, configurable: true })
        else copied[key] = item
    }
    for (const property of properties) {
        if (Object.hasOwn(copied, property)) continue
        const item = value[property]
        if (item !== undefined) copied[property] = item
    }
    return copied as Value
}

function structuralRecord(value: unknown): value is object {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}
