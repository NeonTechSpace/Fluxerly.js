/**
 * Zero-dependency adaptive card renderer (embed vs plain text) and form-friendly message validator.
 * Invariant: Card rendering automatically splits oversized field values, spills excess fields or total embed characters
 * across multiple embeds and messages, and defaults allowedMentions to AllowedMentions.none. Validation collects every
 * issue matching Fluxer's exact limits without throwing or importing Effect or Node modules.
 * Implements [SDK contracts: Validation requirements](/docs/SDK-CONTRACTS.md#validation-requirements)
 */
import { encodePoll } from "./polls.js"
import { embedColorExplanation, parseEmbedColor } from "./embed-input.js"
import { InputValidationFailure } from "#sdk/input-validation"
import { EmbedBuilder, MessageBuilder } from "#sdk/builders"
import { colors, type ColorInput } from "#sdk/colors"
import {
    EmbedLimits,
    type EmbedAuthorInput,
    type EmbedFieldInput,
    type EmbedFooterInput,
    type EmbedInput,
    type EmbedMediaInput,
} from "#sdk/embeds"
import { ConfigurationError } from "#sdk/errors"
import { AllowedMentions, MessageFlags, MessageLimits, type MessageInput } from "#sdk/messages"
import { splitMarkdownToSend, text } from "#sdk/text"
import { inputId, record } from "./decode/primitives.js"
import { embedTimestamp, embedTimestampExplanation } from "./decode/timestamp.js"
import { normalizeText } from "./text-normalize.js"

const defaultContinuationSuffix = " (continued)"
const writableBaseFlags = MessageFlags.SuppressEmbeds | MessageFlags.SuppressNotifications
const messageTopLevelKeys = new Set([
    "content",
    "nonce",
    "embeds",
    "attachments",
    "stickerIds",
    "poll",
    "allowedMentions",
    "messageReference",
    "flags",
    "tts",
])
const embedTopLevelKeys = new Set([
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
const authorKeys = new Set(["name", "url", "iconUrl"])
const footerKeys = new Set(["text", "iconUrl"])
const mediaKeys = new Set(["url", "description"])
const fieldKeys = new Set(["name", "value", "inline"])
const allowedMentionsKeys = new Set(["users", "roles", "everyone", "repliedUser"])

/**
 * One named section in a card passed to renderCard
 *
 * @category Builders and formatting
 */
export interface CardField {
    /** Section heading */
    readonly name: string
    /** Section body text, split into continued fields when longer than 1,024 characters. A code block that is cut stays a code block in each field */
    readonly value: string
    /** Request side-by-side layout in embed mode */
    readonly inline?: boolean
}

/**
 * Structured card content rendered into embeds or plain text by renderCard
 *
 * @category Builders and formatting
 */
export interface CardInput {
    /** Optional card heading */
    readonly title?: string
    /** Optional main body text */
    readonly description?: string
    /** Optional link URL attached to the card title */
    readonly url?: string
    /** Optional accent color accepted by colors.parse */
    readonly color?: ColorInput
    /** Optional timestamp as a Date, Unix epoch milliseconds or ISO 8601 string */
    readonly timestamp?: Date | number | string
    /** Optional author header */
    readonly author?: EmbedAuthorInput
    /** Optional footer text or footer object */
    readonly footer?: string | EmbedFooterInput
    /** Optional full-size image URL or media object */
    readonly image?: string | EmbedMediaInput
    /** Optional thumbnail URL or media object */
    readonly thumbnail?: string | EmbedMediaInput
    /** Optional ordered list of named sections */
    readonly fields?: readonly CardField[]
}

/**
 * Output format and limit settings for renderCard
 *
 * @category Builders and formatting
 */
export interface RenderCardOptions {
    /** Output mode: "embed" produces Fluxer embed messages, and "text" produces plain Markdown messages. Defaults to "embed" */
    readonly mode?: "embed" | "text"
    /** Maximum UTF-16 code units per message in text mode, such as 2,000 or 4,000. Defaults to MessageLimits.content (4,000) */
    readonly maxTextLength?: number
    /** Maximum combined embed text characters per message. Defaults to EmbedLimits.totalCharacters (6,000) */
    readonly maxEmbedCharacters?: number
    /** Maximum embeds per message. Defaults to MessageLimits.embeds (10) */
    readonly maxEmbedsPerMessage?: number
    /** Suffix appended to continuation field headings when a field value exceeds 1,024 characters. Defaults to " (continued)" */
    readonly continuationSuffix?: string
    /** Override mention notification rules on every rendered message. Defaults to AllowedMentions.none */
    readonly allowedMentions?: AllowedMentions
}

/**
 * Ready-to-send messages produced by renderCard, always carrying allowedMentions
 *
 * @category Builders and formatting
 */
export interface RenderedCard {
    /** Selected output format */
    readonly mode: "embed" | "text"
    /** Ordered message payloads ready for channel or webhook sends */
    readonly messages: readonly MessageInput[]
}

/**
 * Machine-readable validation issue code returned by validateMessageInput
 *
 * @category Messages
 */
export type MessageValidationCode =
    "type" | "required" | "length" | "range" | "format" | "allowedValue" | "relationship" | "unknownField"

/**
 * One form-friendly validation issue reported by validateMessageInput
 *
 * @category Messages
 */
export interface MessageValidationIssue {
    /** Dot and bracket path to the invalid field, such as "content" or "embeds[0].fields[1].value" */
    readonly path: string
    /** Machine-readable validation failure category */
    readonly code: MessageValidationCode
    /** Safe human-readable explanation of the violated Fluxer constraint */
    readonly message: string
}

/**
 * Optional limit overrides for validateMessageInput
 *
 * @category Messages
 */
export interface ValidateMessageOptions {
    /** Validate for a one-to-one direct message, where anonymous voting is unavailable */
    readonly directMessage?: boolean
    /** Maximum normalized poll question length in UTF-16 code units, default 300 */
    readonly maxPollQuestionLength?: number
    /** Maximum choices per poll, default 10 */
    readonly maxPollAnswers?: number
    /** Maximum normalized choice length in UTF-16 code units, default 55 */
    readonly maxPollAnswerLength?: number
    /** Maximum poll duration in whole hours, default 768 */
    readonly maxPollDurationHours?: number
    /** Maximum normalized content length. Defaults to MessageLimits.content (4,000) */
    readonly maxContentLength?: number
    /** Maximum embeds per message. Defaults to MessageLimits.embeds (10) */
    readonly maxEmbeds?: number
    /** Maximum attachments per message. Defaults to MessageLimits.attachments (10) */
    readonly maxAttachments?: number
    /** Maximum combined normalized embed characters per message. Defaults to EmbedLimits.totalCharacters (6,000) */
    readonly maxEmbedCharacters?: number
    /** Whether HTTP/HTTPS URLs require a top-level domain, as on hosted Fluxer. Defaults to true */
    readonly requireTopLevelDomain?: boolean
}

function normalizedLength(value: string | undefined): number {
    return value === undefined ? 0 : normalizeText(value).length
}

function embedCharacterCount(embed: EmbedInput): number {
    let total =
        normalizedLength(embed.title) +
        normalizedLength(embed.description) +
        normalizedLength(embed.author?.name) +
        normalizedLength(embed.footer?.text)
    if (embed.fields !== undefined) {
        for (const field of embed.fields) {
            total += normalizedLength(field.name) + normalizedLength(field.value)
        }
    }
    return total
}

function formatContinuationHeading(name: string, suffix: string): string {
    if (name.length === 0) return suffix.trim()
    const room = EmbedLimits.fieldName - suffix.length
    if (room <= 0) return text.truncate(suffix, { maxLength: EmbedLimits.fieldName, suffix: "" })
    const base = name.length <= room ? name : text.truncate(name, { maxLength: room })
    return `${base}${suffix}`
}

function splitCardFields(fields: readonly CardField[], continuationSuffix: string): readonly EmbedFieldInput[] {
    const expanded: EmbedFieldInput[] = []
    for (const field of fields) {
        if (!record(field) || typeof field.name !== "string" || typeof field.value !== "string") {
            throw new ConfigurationError("message", "Each card field must be an object with string name and value")
        }
        const safeName =
            field.name.length <= EmbedLimits.fieldName
                ? field.name
                : text.truncate(field.name, { maxLength: EmbedLimits.fieldName })
        if (field.value.length <= EmbedLimits.fieldValue) {
            expanded.push(
                Object.freeze({
                    name: safeName,
                    value: field.value,
                    ...(field.inline === undefined ? {} : { inline: field.inline }),
                }),
            )
            continue
        }
        const chunks = splitMarkdownToSend(field.value, EmbedLimits.fieldValue)
        const continuedName = formatContinuationHeading(safeName, continuationSuffix)
        for (let index = 0; index < chunks.length; index += 1) {
            const heading = index === 0 ? safeName : continuedName
            expanded.push(
                Object.freeze({
                    name: heading,
                    value: chunks[index]!,
                    ...(index === 0 && field.inline !== undefined ? { inline: field.inline } : {}),
                }),
            )
        }
    }
    return expanded
}

function resolveCardTimestamp(value: Date | number | string | undefined): string | undefined {
    if (value === undefined) return undefined
    if (typeof value === "string") return value
    if (!(value instanceof Date) && (typeof value !== "number" || !Number.isFinite(value))) {
        throw new ConfigurationError("message", "Card timestamp must be a valid Date, epoch milliseconds or ISO string")
    }
    const date = value instanceof Date ? value : new Date(value)
    if (!Number.isFinite(date.getTime())) {
        throw new ConfigurationError("message", "Card timestamp must be a valid Date, epoch milliseconds or ISO string")
    }
    return date.toISOString()
}

function assertOptionalString(value: unknown, label: string): void {
    if (value !== undefined && typeof value !== "string") {
        throw new ConfigurationError("message", `${label} must be a string`)
    }
}

function validateCardMedia(value: unknown, label: "image" | "thumbnail"): void {
    if (value === undefined || typeof value === "string") return
    if (!record(value) || typeof value.url !== "string") {
        throw new ConfigurationError("message", `Card ${label} must be a URL string or an object with a string url`)
    }
    assertOptionalString(value.description, `Card ${label} description`)
}

function validateCardFields(fields: unknown): void {
    if (fields === undefined) return
    if (!Array.isArray(fields)) {
        throw new ConfigurationError("message", "Card fields must be an array")
    }
    for (let index = 0; index < fields.length; index += 1) {
        if (!Object.hasOwn(fields, index)) {
            throw new ConfigurationError("message", "Each card field must be an object with string name and value")
        }
        const field = fields[index]
        if (
            !record(field) ||
            typeof field.name !== "string" ||
            typeof field.value !== "string" ||
            (field.inline !== undefined && typeof field.inline !== "boolean")
        ) {
            throw new ConfigurationError("message", "Each card field must be an object with string name and value")
        }
    }
}

function validateCardInput(card: CardInput): void {
    assertOptionalString(card.title, "Card title")
    assertOptionalString(card.description, "Card description")
    assertOptionalString(card.url, "Card url")
    if (card.timestamp !== undefined) resolveCardTimestamp(card.timestamp)
    if (card.author !== undefined) {
        if (!record(card.author) || typeof card.author.name !== "string") {
            throw new ConfigurationError("message", "Card author must be an object with a string name")
        }
        assertOptionalString(card.author.url, "Card author url")
        assertOptionalString(card.author.iconUrl, "Card author iconUrl")
    }
    if (card.footer !== undefined && typeof card.footer !== "string") {
        if (!record(card.footer) || typeof card.footer.text !== "string") {
            throw new ConfigurationError("message", "Card footer must be a string or an object with a string text")
        }
        assertOptionalString(card.footer.iconUrl, "Card footer iconUrl")
    }
    validateCardMedia(card.image, "image")
    validateCardMedia(card.thumbnail, "thumbnail")
    validateCardFields(card.fields)
}

function safeCardMarkdownUrl(value: unknown): string | undefined {
    if (typeof value !== "string" || value.length === 0) return undefined
    // oxlint-disable-next-line no-control-regex -- rejects ASCII control characters, whitespace, backslashes and link delimiters
    if (/[\u0000-\u001f\u007f\s()<>\\`"]/.test(value)) return undefined
    let parsed: URL
    try {
        parsed = new URL(value)
    } catch {
        // allow-silent: Unsafe or malformed card URLs omit Markdown link wrapping in text mode
        return undefined
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined
    if (parsed.hostname.length === 0 || parsed.username !== "" || parsed.password !== "") return undefined
    const href = parsed.href
    // oxlint-disable-next-line no-control-regex -- verifies normalized href keeps no control, whitespace or delimiter characters
    if (/[\u0000-\u001f\u007f\s()<>\\`"]/.test(href)) return undefined
    return href
}

function escapeMarkdownLinkLabel(value: string): string {
    return value.replace(/[\r\n]+/g, " ").replace(/[\\[\]]/g, "\\$&")
}

function renderCardAsText(card: CardInput, maxTextLength: number, allowedMentions: AllowedMentions): RenderedCard {
    const sections: string[] = []
    if (card.author?.name) sections.push(`_${card.author.name}_`)
    if (card.title) {
        const safeUrl = safeCardMarkdownUrl(card.url)
        sections.push(safeUrl ? `[**${escapeMarkdownLinkLabel(card.title)}**](${safeUrl})` : `**${card.title}**`)
    }
    if (card.description) sections.push(card.description)
    if (card.fields !== undefined) {
        for (const field of card.fields) {
            if (field.name.length > 0 && field.value.length > 0) sections.push(`**${field.name}**\n${field.value}`)
            else if (field.name.length > 0) sections.push(`**${field.name}**`)
            else if (field.value.length > 0) sections.push(field.value)
        }
    }
    const imageUrl = safeCardMarkdownUrl(typeof card.image === "string" ? card.image : card.image?.url)
    if (imageUrl !== undefined) sections.push(imageUrl)
    const footerText = typeof card.footer === "string" ? card.footer : card.footer?.text
    if (footerText) sections.push(`_${footerText}_`)

    const combined = sections.join("\n\n").trim()
    if (combined.length === 0) {
        throw new ConfigurationError(
            "message",
            "Card must contain a title, description, author, footer, image or at least one field",
        )
    }
    const chunks = splitMarkdownToSend(combined, maxTextLength)
    const messages: MessageInput[] = chunks.map((content) => Object.freeze({ content, allowedMentions }))
    return Object.freeze({ mode: "text", messages: Object.freeze(messages) })
}

interface MutableEmbedDraft {
    title?: string
    description?: string
    url?: string
    color?: number
    timestamp?: string
    author?: EmbedAuthorInput
    footer?: EmbedFooterInput
    image?: EmbedMediaInput
    thumbnail?: EmbedMediaInput
    fields: EmbedFieldInput[]
    chars: number
}

function freezeDraft(draft: MutableEmbedDraft): EmbedInput {
    return Object.freeze({
        ...(draft.title === undefined ? {} : { title: draft.title }),
        ...(draft.description === undefined ? {} : { description: draft.description }),
        ...(draft.url === undefined ? {} : { url: draft.url }),
        ...(draft.color === undefined ? {} : { color: draft.color }),
        ...(draft.timestamp === undefined ? {} : { timestamp: draft.timestamp }),
        ...(draft.author === undefined ? {} : { author: Object.freeze({ ...draft.author }) }),
        ...(draft.footer === undefined ? {} : { footer: Object.freeze({ ...draft.footer }) }),
        ...(draft.image === undefined ? {} : { image: Object.freeze({ ...draft.image }) }),
        ...(draft.thumbnail === undefined ? {} : { thumbnail: Object.freeze({ ...draft.thumbnail }) }),
        ...(draft.fields.length === 0 ? {} : { fields: Object.freeze([...draft.fields]) }),
    })
}

function draftHasBody(draft: MutableEmbedDraft): boolean {
    return (
        draft.title !== undefined ||
        draft.description !== undefined ||
        draft.author !== undefined ||
        draft.footer !== undefined ||
        draft.image !== undefined ||
        draft.thumbnail !== undefined ||
        draft.fields.length > 0
    )
}

function packEmbedsIntoMessages(
    embeds: readonly EmbedInput[],
    maxEmbedCharacters: number,
    maxEmbedsPerMessage: number,
    allowedMentions: AllowedMentions,
): readonly MessageInput[] {
    const messages: MessageInput[] = []
    let batch: EmbedInput[] = []
    let batchChars = 0
    for (const embed of embeds) {
        const chars = embedCharacterCount(embed)
        const exceedsCount = batch.length >= maxEmbedsPerMessage
        const exceedsChars = batch.length > 0 && batchChars + chars > maxEmbedCharacters
        if (exceedsCount || exceedsChars) {
            messages.push(Object.freeze({ embeds: Object.freeze(batch), allowedMentions }))
            batch = []
            batchChars = 0
        }
        batch.push(embed)
        batchChars += chars
    }
    if (batch.length > 0) messages.push(Object.freeze({ embeds: Object.freeze(batch), allowedMentions }))
    return Object.freeze(messages)
}

function truncateIfNeeded(value: string, maxLength: number): string {
    return value.length <= maxLength ? value : text.truncate(value, { maxLength })
}

function prepareCardHeaderParts(card: CardInput) {
    const color = card.color === undefined ? undefined : colors.parse(card.color)
    const resolvedTimestamp = resolveCardTimestamp(card.timestamp)
    const title = card.title === undefined ? undefined : truncateIfNeeded(card.title, EmbedLimits.title)
    const author: EmbedAuthorInput | undefined =
        card.author === undefined
            ? undefined
            : { ...card.author, name: truncateIfNeeded(card.author.name, EmbedLimits.authorName) }
    const footer: EmbedFooterInput | undefined =
        card.footer === undefined
            ? undefined
            : typeof card.footer === "string"
              ? { text: truncateIfNeeded(card.footer, EmbedLimits.footerText) }
              : { ...card.footer, text: truncateIfNeeded(card.footer.text, EmbedLimits.footerText) }
    const image: EmbedMediaInput | undefined = typeof card.image === "string" ? { url: card.image } : card.image
    const thumbnail: EmbedMediaInput | undefined =
        typeof card.thumbnail === "string" ? { url: card.thumbnail } : card.thumbnail
    return { color, resolvedTimestamp, title, author, footer, image, thumbnail }
}

function renderCardAsEmbeds(
    card: CardInput,
    options: {
        readonly maxEmbedCharacters: number
        readonly maxEmbedsPerMessage: number
        readonly continuationSuffix: string
        readonly allowedMentions: AllowedMentions
    },
): RenderedCard {
    const { color, resolvedTimestamp, title, author, footer, image, thumbnail } = prepareCardHeaderParts(card)
    const descriptionChunks =
        card.description === undefined || card.description.length === 0
            ? []
            : splitMarkdownToSend(card.description, EmbedLimits.description)
    const expandedFields = card.fields === undefined ? [] : splitCardFields(card.fields, options.continuationSuffix)

    const drafts: MutableEmbedDraft[] = []
    const newDraft = (): MutableEmbedDraft => ({
        ...(color === undefined ? {} : { color }),
        fields: [],
        chars: 0,
    })

    let current = newDraft()
    if (title !== undefined) {
        current.title = title
        current.chars += normalizedLength(title)
    }
    if (card.url !== undefined) current.url = card.url
    if (author !== undefined) {
        current.author = author
        current.chars += normalizedLength(author.name)
    }
    if (thumbnail !== undefined) current.thumbnail = thumbnail
    if (image !== undefined) current.image = image

    for (let index = 0; index < descriptionChunks.length; index += 1) {
        const chunk = descriptionChunks[index]!
        const chunkChars = normalizedLength(chunk)
        if (index === 0 && current.chars + chunkChars <= options.maxEmbedCharacters) {
            current.description = chunk
            current.chars += chunkChars
        } else {
            if (draftHasBody(current)) drafts.push(current)
            current = newDraft()
            current.description = chunk
            current.chars += chunkChars
        }
    }

    for (const field of expandedFields) {
        const fieldChars = normalizedLength(field.name) + normalizedLength(field.value)
        if (
            current.fields.length >= EmbedLimits.fields ||
            (draftHasBody(current) && current.chars + fieldChars > options.maxEmbedCharacters)
        ) {
            drafts.push(current)
            current = newDraft()
        }
        current.fields.push(field)
        current.chars += fieldChars
    }

    const footerChars = normalizedLength(footer?.text)
    if (footer !== undefined || resolvedTimestamp !== undefined) {
        if (draftHasBody(current) && footerChars > 0 && current.chars + footerChars > options.maxEmbedCharacters) {
            drafts.push(current)
            current = newDraft()
        }
        if (footer !== undefined) {
            current.footer = footer
            current.chars += footerChars
        }
        if (resolvedTimestamp !== undefined) current.timestamp = resolvedTimestamp
    }

    if (draftHasBody(current)) drafts.push(current)
    if (drafts.length === 0) {
        throw new ConfigurationError(
            "message",
            "Card must contain a title, description, author, footer, image, thumbnail or at least one field",
        )
    }

    const embeds = drafts.map(freezeDraft)
    const messages = packEmbedsIntoMessages(
        embeds,
        options.maxEmbedCharacters,
        options.maxEmbedsPerMessage,
        options.allowedMentions,
    )
    return Object.freeze({ mode: "embed", messages })
}

function parseCardLimit(value: unknown, fallback: number, minimum: number, message: string): number {
    const resolved = value ?? fallback
    if (typeof resolved !== "number" || !Number.isSafeInteger(resolved) || resolved < minimum) {
        throw new ConfigurationError("limit", message)
    }
    return resolved
}

/**
 * Render a structured card into one or more Fluxer message payloads using either rich embeds or plain Markdown text.
 * Embed mode automatically splits field values over 1,024 characters into continued fields and spills excess fields or
 * combined embed text beyond 6,000 characters across multiple embeds and messages.
 * Text mode formats sections as plain Markdown and splits cleanly at the configured character ceiling.
 * A code block that has to be cut closes in one part and opens again in the next, so every part still shows code.
 * Every rendered message defaults allowedMentions to AllowedMentions.none
 *
 * @category Builders and formatting
 */
export function renderCard(card: CardInput, options?: RenderCardOptions): RenderedCard {
    if (!record(card)) throw new ConfigurationError("message", "Card input must be an object")
    validateCardInput(card)
    if (options !== undefined && !record(options)) {
        throw new ConfigurationError("configuration", "Card render options must be an object")
    }
    const mode = options?.mode ?? "embed"
    if (mode !== "embed" && mode !== "text") {
        throw new ConfigurationError("configuration", 'Card render mode must be "embed" or "text"')
    }
    const maxTextLength = parseCardLimit(
        options?.maxTextLength,
        MessageLimits.content,
        2,
        "Card maxTextLength must be a safe integer of at least 2",
    )
    const maxEmbedCharacters = parseCardLimit(
        options?.maxEmbedCharacters,
        EmbedLimits.totalCharacters,
        1,
        "Card maxEmbedCharacters must be a positive safe integer",
    )
    const maxEmbedsPerMessage = parseCardLimit(
        options?.maxEmbedsPerMessage,
        MessageLimits.embeds,
        1,
        "Card maxEmbedsPerMessage must be a positive safe integer",
    )
    const continuationSuffix = options?.continuationSuffix ?? defaultContinuationSuffix
    if (typeof continuationSuffix !== "string" || continuationSuffix.length >= EmbedLimits.fieldName) {
        throw new ConfigurationError(
            "configuration",
            "Card continuationSuffix must be a string shorter than 256 characters",
        )
    }
    if (options?.allowedMentions !== undefined && !record(options.allowedMentions)) {
        throw new ConfigurationError("configuration", "Card allowedMentions must be an object")
    }
    const allowedMentions = options?.allowedMentions ?? AllowedMentions.none
    if (mode === "text") return renderCardAsText(card, maxTextLength, allowedMentions)
    return renderCardAsEmbeds(card, {
        maxEmbedCharacters,
        maxEmbedsPerMessage,
        continuationSuffix,
        allowedMentions,
    })
}

function invisibleCodePoint(codePoint: number): boolean {
    return (
        codePoint === 0x0000 ||
        codePoint === 0x00ad ||
        codePoint === 0x034f ||
        codePoint === 0x061c ||
        codePoint === 0x115f ||
        codePoint === 0x1160 ||
        codePoint === 0x17b4 ||
        codePoint === 0x17b5 ||
        codePoint === 0x180e ||
        (codePoint >= 0x200b && codePoint <= 0x200f) ||
        (codePoint >= 0x202a && codePoint <= 0x202e) ||
        (codePoint >= 0x2060 && codePoint <= 0x2069) ||
        codePoint === 0x2800 ||
        codePoint === 0x3164 ||
        (codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
        codePoint === 0xfeff ||
        codePoint === 0xffa0 ||
        (codePoint >= 0xe0100 && codePoint <= 0xe01ef)
    )
}

function hasVisibleContent(content: unknown): boolean {
    if (typeof content !== "string") return false
    for (const character of content) {
        if (character.trim().length > 0 && !invisibleCodePoint(character.codePointAt(0)!)) return true
    }
    return false
}

const ipv4Pattern =
    /^(?:(?:[0-9]|[1-9][0-9]|1[0-9][0-9]|2[0-4][0-9]|25[0-5])\.){3}(?:[0-9]|[1-9][0-9]|1[0-9][0-9]|2[0-4][0-9]|25[0-5])$/

function isValidHttpUrl(value: unknown, requireTld: boolean): boolean {
    if (typeof value !== "string") return false
    const normalized = normalizeText(value)
    if (normalized.length < 1 || normalized.length > EmbedLimits.url) return false
    if (!normalized.startsWith("http://") && !normalized.startsWith("https://")) return false
    if (/[\s<>]/.test(normalized)) return false
    const authority = normalized
        .split("#", 1)[0]!
        .split("?", 1)[0]!
        .slice(normalized.indexOf("//") + 2)
        .split("/", 1)[0]!
    if (authority.length === 0 || authority.includes("@")) return false
    let parsed: URL
    try {
        parsed = new URL(normalized)
    } catch {
        // allow-silent: Invalid URLs are collected as format issues by the caller
        return false
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false
    const host = parsed.hostname
    if (host.length === 0) return false
    if (host.startsWith("[") && host.endsWith("]")) return true
    if (ipv4Pattern.test(host)) return true
    const parts = host.split(".")
    const tld = parts.at(-1)!
    if (requireTld && (parts.length < 2 || !/^(?:[a-z]{2,}|xn--[a-z0-9-]+)$/i.test(tld))) return false
    if (/^\d+$/.test(tld)) return false
    return parts.every((part) => part.length > 0 && part.length <= 63 && !part.startsWith("-") && !part.endsWith("-"))
}

function isValidMediaUrl(value: unknown, requireTld: boolean): boolean {
    if (typeof value !== "string") return false
    const normalized = normalizeText(value)
    if (normalized.length > EmbedLimits.url) return false
    if (normalized.startsWith("attachment://")) {
        const filename = normalized.slice("attachment://".length)
        return filename.length > 0 && /^[\p{L}\p{N}\p{M}_.-]+$/u.test(filename)
    }
    return isValidHttpUrl(value, requireTld)
}

function addIssue(issues: MessageValidationIssue[], path: string, code: MessageValidationCode, message: string): void {
    issues.push(Object.freeze({ path, code, message }))
}

function checkUnknownKeys(
    issues: MessageValidationIssue[],
    target: Record<string, unknown>,
    allowed: ReadonlySet<string>,
    prefix: string,
): void {
    for (const key of Object.keys(target)) {
        if (!allowed.has(key)) {
            const path = prefix.length > 0 ? `${prefix}.${key}` : key
            addIssue(issues, path, "unknownField", `Unsupported field ${JSON.stringify(key)}`)
        }
    }
}

/** Whether text Fluxer requires is not empty as written but holds nothing after Fluxer's normalization, which it refuses.
 * Exactly empty text is accepted instead, because Fluxer then leaves out the field or the object that needs it
 */
const blankText = (value: string): boolean => value !== "" && normalizeText(value) === ""

function validateEmbedUrlField(
    issues: MessageValidationIssue[],
    value: unknown,
    path: string,
    requireTld: boolean,
): void {
    if (value === undefined) return
    if (typeof value !== "string") {
        addIssue(issues, path, "type", "Embed URL must be a string")
        return
    }
    if (value !== "" && !isValidHttpUrl(value, requireTld)) {
        addIssue(
            issues,
            path,
            "format",
            `Embed URL must be an http:// or https:// URL of 1 through ${EmbedLimits.url} normalized characters without credentials`,
        )
    }
}

function validateEmbedSection(
    issues: MessageValidationIssue[],
    rawEmbed: unknown,
    index: number,
    requireTld: boolean,
): number {
    const prefix = `embeds[${index}]`
    const value = rawEmbed instanceof EmbedBuilder ? rawEmbed.build() : rawEmbed
    if (!record(value)) {
        addIssue(issues, prefix, "type", "Each embed must be an object or EmbedBuilder")
        return 0
    }
    checkUnknownKeys(issues, value, embedTopLevelKeys, prefix)
    let totalChars = 0

    if (value.title !== undefined) {
        if (typeof value.title !== "string") addIssue(issues, `${prefix}.title`, "type", "Embed title must be a string")
        else {
            const len = normalizeText(value.title).length
            totalChars += len
            if (len > EmbedLimits.title) {
                addIssue(
                    issues,
                    `${prefix}.title`,
                    "length",
                    `Embed title must contain at most ${EmbedLimits.title} normalized characters`,
                )
            }
        }
    }

    if (value.description !== undefined) {
        if (typeof value.description !== "string") {
            addIssue(issues, `${prefix}.description`, "type", "Embed description must be a string")
        } else {
            const len = normalizeText(value.description).length
            totalChars += len
            if (len > EmbedLimits.description || blankText(value.description)) {
                addIssue(
                    issues,
                    `${prefix}.description`,
                    "length",
                    `Embed description must be empty or contain 1 through ${EmbedLimits.description} normalized characters`,
                )
            }
        }
    }

    validateEmbedUrlField(issues, value.url, `${prefix}.url`, requireTld)

    const color = value.color
    if (color !== undefined && parseEmbedColor(color) === undefined)
        addIssue(issues, `${prefix}.color`, "range", embedColorExplanation)

    if (value.timestamp !== undefined && !embedTimestamp(value.timestamp))
        addIssue(issues, `${prefix}.timestamp`, "format", embedTimestampExplanation)

    totalChars += validateEmbedAuthorAndFooter(issues, value, prefix, requireTld)
    validateEmbedMediaObjects(issues, value, prefix, requireTld)
    totalChars += validateEmbedFields(issues, value.fields, `${prefix}.fields`)
    return totalChars
}

function validateEmbedAuthorAndFooter(
    issues: MessageValidationIssue[],
    embed: Record<string, unknown>,
    prefix: string,
    requireTld: boolean,
): number {
    let chars = 0
    if (embed.author !== undefined) {
        const authorPath = `${prefix}.author`
        if (!record(embed.author)) {
            addIssue(issues, authorPath, "type", "Embed author must be an object")
        } else {
            checkUnknownKeys(issues, embed.author, authorKeys, authorPath)
            if (typeof embed.author.name !== "string") {
                addIssue(issues, `${authorPath}.name`, "type", "Embed author name must be a string")
            } else {
                const len = normalizeText(embed.author.name).length
                chars += len
                if (len > EmbedLimits.authorName || blankText(embed.author.name)) {
                    addIssue(
                        issues,
                        `${authorPath}.name`,
                        "length",
                        `Embed author name must be empty or contain 1 through ${EmbedLimits.authorName} normalized characters`,
                    )
                }
            }
            validateEmbedUrlField(issues, embed.author.url, `${authorPath}.url`, requireTld)
            validateEmbedUrlField(issues, embed.author.iconUrl, `${authorPath}.iconUrl`, requireTld)
        }
    }
    if (embed.footer !== undefined) {
        const footerPath = `${prefix}.footer`
        if (!record(embed.footer)) {
            addIssue(issues, footerPath, "type", "Embed footer must be an object")
        } else {
            checkUnknownKeys(issues, embed.footer, footerKeys, footerPath)
            if (typeof embed.footer.text !== "string") {
                addIssue(issues, `${footerPath}.text`, "type", "Embed footer text must be a string")
            } else {
                const len = normalizeText(embed.footer.text).length
                chars += len
                if (len > EmbedLimits.footerText || blankText(embed.footer.text)) {
                    addIssue(
                        issues,
                        `${footerPath}.text`,
                        "length",
                        `Embed footer text must be empty or contain 1 through ${EmbedLimits.footerText} normalized characters`,
                    )
                }
            }
            validateEmbedUrlField(issues, embed.footer.iconUrl, `${footerPath}.iconUrl`, requireTld)
        }
    }
    return chars
}

function validateEmbedMediaObjects(
    issues: MessageValidationIssue[],
    embed: Record<string, unknown>,
    prefix: string,
    requireTld: boolean,
): void {
    for (const key of ["image", "thumbnail"] as const) {
        const media = embed[key]
        if (media === undefined) continue
        const mediaPath = `${prefix}.${key}`
        if (!record(media)) {
            addIssue(issues, mediaPath, "type", `Embed ${key} must be an object`)
            continue
        }
        checkUnknownKeys(issues, media, mediaKeys, mediaPath)
        if (typeof media.url !== "string") {
            addIssue(issues, `${mediaPath}.url`, "type", `Embed ${key} url must be a string`)
        } else if (media.url !== "" && !isValidMediaUrl(media.url, requireTld)) {
            addIssue(
                issues,
                `${mediaPath}.url`,
                "format",
                `Embed ${key} url must be an http://, https:// or attachment:// URL of at most ${EmbedLimits.url} characters`,
            )
        }
        if (media.description !== undefined) {
            if (typeof media.description !== "string") {
                addIssue(issues, `${mediaPath}.description`, "type", `Embed ${key} description must be a string`)
            } else if (
                normalizeText(media.description).length > EmbedLimits.mediaDescription ||
                blankText(media.description)
            ) {
                addIssue(
                    issues,
                    `${mediaPath}.description`,
                    "length",
                    `Embed ${key} description must be empty or contain 1 through ${EmbedLimits.mediaDescription} normalized characters`,
                )
            }
        }
    }
}

function validateEmbedFields(issues: MessageValidationIssue[], rawFields: unknown, path: string): number {
    if (rawFields === undefined) return 0
    if (!Array.isArray(rawFields)) {
        addIssue(issues, path, "type", "Embed fields must be an array")
        return 0
    }
    if (rawFields.length > EmbedLimits.fields) {
        addIssue(issues, path, "length", `An embed may contain at most ${EmbedLimits.fields} fields`)
    }
    let total = 0
    for (let index = 0; index < rawFields.length; index += 1) {
        const item = rawFields[index]
        const itemPath = `${path}[${index}]`
        if (!record(item)) {
            addIssue(issues, itemPath, "type", "Each embed field must be an object")
            continue
        }
        checkUnknownKeys(issues, item, fieldKeys, itemPath)
        if (typeof item.name !== "string") {
            addIssue(issues, `${itemPath}.name`, "type", "Embed field name must be a string")
        } else {
            const len = normalizeText(item.name).length
            total += len
            if (len > EmbedLimits.fieldName) {
                addIssue(
                    issues,
                    `${itemPath}.name`,
                    "length",
                    `Embed field name must contain at most ${EmbedLimits.fieldName} normalized characters`,
                )
            }
        }
        if (typeof item.value !== "string") {
            addIssue(issues, `${itemPath}.value`, "type", "Embed field value must be a string")
        } else {
            const len = normalizeText(item.value).length
            total += len
            if (len > EmbedLimits.fieldValue) {
                addIssue(
                    issues,
                    `${itemPath}.value`,
                    "length",
                    `Embed field value must contain at most ${EmbedLimits.fieldValue} normalized characters`,
                )
            }
        }
        if (item.inline !== undefined && typeof item.inline !== "boolean") {
            addIssue(issues, `${itemPath}.inline`, "type", "Embed field inline must be a boolean")
        }
    }
    return total
}

function validateAttachmentsList(
    issues: MessageValidationIssue[],
    rawAttachments: unknown,
    maxAttachments: number,
): { readonly count: number; readonly firstHasVoiceMeta: boolean } {
    if (rawAttachments === undefined) return { count: 0, firstHasVoiceMeta: false }
    if (!Array.isArray(rawAttachments)) {
        addIssue(issues, "attachments", "type", "Message attachments must be an array")
        return { count: 0, firstHasVoiceMeta: false }
    }
    if (rawAttachments.length > maxAttachments) {
        addIssue(issues, "attachments", "length", `A message may contain at most ${maxAttachments} attachments`)
    }
    let firstHasVoiceMeta = false
    for (let index = 0; index < rawAttachments.length; index += 1) {
        const item = rawAttachments[index]
        const itemPath = `attachments[${index}]`
        if (!record(item)) {
            addIssue(issues, itemPath, "type", "Each attachment must be an object")
            continue
        }
        if (item.filename !== undefined) {
            if (typeof item.filename !== "string" || item.filename.length === 0) {
                addIssue(issues, `${itemPath}.filename`, "format", "Attachment filename must be a non-empty string")
            } else if (item.filename.length > MessageLimits.attachmentFilename) {
                addIssue(
                    issues,
                    `${itemPath}.filename`,
                    "length",
                    `Attachment filename must contain at most ${MessageLimits.attachmentFilename} characters`,
                )
            }
        }
        if (item.title !== undefined && typeof item.title === "string") {
            if (normalizeText(item.title).length > MessageLimits.attachmentTitle) {
                addIssue(
                    issues,
                    `${itemPath}.title`,
                    "length",
                    `Attachment title must contain at most ${MessageLimits.attachmentTitle} normalized characters`,
                )
            }
        }
        if (item.description !== undefined && typeof item.description === "string") {
            if (normalizeText(item.description).length > MessageLimits.attachmentDescription) {
                addIssue(
                    issues,
                    `${itemPath}.description`,
                    "length",
                    `Attachment description must contain at most ${MessageLimits.attachmentDescription} normalized characters`,
                )
            }
        }
        if (item.waveform !== undefined && typeof item.waveform === "string") {
            if (normalizeText(item.waveform).length > MessageLimits.voiceWaveform) {
                addIssue(
                    issues,
                    `${itemPath}.waveform`,
                    "length",
                    `Attachment waveform must contain at most ${MessageLimits.voiceWaveform} normalized characters`,
                )
            }
        }
        if (item.duration !== undefined) {
            if (typeof item.duration !== "number" || !Number.isFinite(item.duration) || item.duration <= 0) {
                addIssue(
                    issues,
                    `${itemPath}.duration`,
                    "range",
                    "Attachment duration must be a positive finite number",
                )
            }
        }
        if (index === 0) {
            firstHasVoiceMeta =
                typeof item.waveform === "string" &&
                item.waveform.length > 0 &&
                typeof item.duration === "number" &&
                Number.isFinite(item.duration) &&
                item.duration > 0
        }
    }
    return { count: rawAttachments.length, firstHasVoiceMeta }
}

function validateAllowedMentionsInput(
    issues: MessageValidationIssue[],
    rawMentions: unknown,
    mixedChecked: boolean,
): void {
    if (rawMentions === undefined) return
    if (!record(rawMentions)) {
        addIssue(issues, "allowedMentions", "type", "Allowed mentions must be an object")
        return
    }
    checkUnknownKeys(issues, rawMentions, allowedMentionsKeys, "allowedMentions")
    let listedCount = 0
    let wholeCategory = rawMentions.everyone === true
    for (const [key, limit] of [
        ["users", MessageLimits.mentionUsers],
        ["roles", MessageLimits.mentionRoles],
    ] as const) {
        const list = rawMentions[key]
        if (list === undefined) continue
        if (list === "all") {
            wholeCategory = true
            continue
        }
        if (!Array.isArray(list)) {
            addIssue(
                issues,
                `allowedMentions.${key}`,
                "type",
                `Allowed mentions ${key} must be an array of IDs or "all"`,
            )
            continue
        }
        listedCount += list.length
        if (list.length > limit) {
            addIssue(
                issues,
                `allowedMentions.${key}`,
                "length",
                `Allowed mentions ${key} may contain at most ${limit} IDs`,
            )
        }
        for (let index = 0; index < list.length; index += 1) {
            if (inputId(list[index]) === undefined) {
                addIssue(
                    issues,
                    `allowedMentions.${key}[${index}]`,
                    "format",
                    "Mention selection IDs must be decimal snowflake strings",
                )
            }
        }
    }
    for (const key of ["everyone", "repliedUser"] as const) {
        if (rawMentions[key] !== undefined && typeof rawMentions[key] !== "boolean") {
            addIssue(issues, `allowedMentions.${key}`, "type", `Allowed mentions ${key} must be a boolean`)
        }
    }
    if (mixedChecked && wholeCategory && listedCount > 0) {
        addIssue(
            issues,
            "allowedMentions",
            "relationship",
            'Allowed mentions cannot combine listed user or role IDs with everyone or "all"',
        )
    }
}

function validateStickersField(issues: MessageValidationIssue[], rawStickers: unknown): number {
    if (rawStickers === undefined || rawStickers === null) return 0
    if (!Array.isArray(rawStickers)) {
        addIssue(issues, "stickerIds", "type", "Sticker IDs must be an array or null")
        return 0
    }
    const stickerCount = rawStickers.length
    if (stickerCount > MessageLimits.stickers) {
        addIssue(issues, "stickerIds", "length", `A message may contain at most ${MessageLimits.stickers} sticker IDs`)
    }
    for (let index = 0; index < stickerCount; index += 1) {
        if (inputId(rawStickers[index]) === undefined) {
            addIssue(issues, `stickerIds[${index}]`, "format", "Sticker IDs must be decimal snowflake strings")
        }
    }
    return stickerCount
}

function validateNonceField(issues: MessageValidationIssue[], rawNonce: unknown): void {
    if (rawNonce === undefined) return
    if (typeof rawNonce === "string") {
        const len = normalizeText(rawNonce).length
        if (len < 1 || len > MessageLimits.nonce) {
            addIssue(
                issues,
                "nonce",
                "length",
                `Message nonce must contain 1 through ${MessageLimits.nonce} normalized characters`,
            )
        }
        return
    }
    if (typeof rawNonce === "number") {
        if (!Number.isSafeInteger(rawNonce) || rawNonce < 0) {
            addIssue(issues, "nonce", "range", "Numeric message nonce must be a nonnegative safe integer")
        }
        return
    }
    addIssue(issues, "nonce", "type", "Message nonce must be a string or nonnegative safe integer")
}

function validateStickersNonceAndFlags(
    issues: MessageValidationIssue[],
    value: Record<string, unknown>,
    summary: {
        readonly visibleText: boolean
        readonly embedCount: number
        readonly attachmentCount: number
        readonly firstHasVoiceMeta: boolean
    },
): number {
    const stickerCount = validateStickersField(issues, value.stickerIds)
    validateNonceField(issues, value.nonce)

    if (value.flags !== undefined) {
        const flags = value.flags
        const validInt =
            typeof flags === "number" && Number.isSafeInteger(flags) && flags >= 0 && flags <= 2_147_483_647
        const isVoice = validInt && (flags & MessageFlags.VoiceMessage) !== 0
        const remainder = validInt ? (isVoice ? flags & ~MessageFlags.VoiceMessage : flags) : -1
        if (!validInt || (remainder & ~writableBaseFlags) !== 0) {
            addIssue(
                issues,
                "flags",
                "allowedValue",
                "Message flags support only SuppressEmbeds, SuppressNotifications and VoiceMessage",
            )
        } else if (isVoice) {
            if (value.poll != null) addIssue(issues, "poll", "relationship", "A voice note cannot have a poll")
            if (summary.visibleText) {
                addIssue(issues, "content", "relationship", "A voice note cannot have visible message content")
            }
            if (summary.embedCount > 0) {
                addIssue(issues, "embeds", "relationship", "A voice note cannot have embeds")
            }
            if (stickerCount > 0) {
                addIssue(issues, "stickerIds", "relationship", "A voice note cannot have stickers")
            }
            if (summary.attachmentCount !== 1) {
                addIssue(issues, "attachments", "length", "A voice note needs exactly one attachment")
            } else if (!summary.firstHasVoiceMeta) {
                addIssue(
                    issues,
                    "attachments[0]",
                    "required",
                    "A voice note attachment requires both waveform and duration",
                )
            }
        }
    }

    if (value.tts !== undefined && typeof value.tts !== "boolean") {
        addIssue(issues, "tts", "type", "Message tts must be a boolean")
    }

    if (value.messageReference !== undefined) {
        if (
            !record(value.messageReference) ||
            inputId(value.messageReference.id) === undefined ||
            inputId(value.messageReference.channelId) === undefined
        ) {
            addIssue(
                issues,
                "messageReference",
                "format",
                "Message reference requires decimal id and channelId strings",
            )
        }
    }
    return stickerCount
}

// Preview configurable limits here. Actual sends use only hard schema constraints
// because different guilds and instances can have higher limits
function checkPollLimits(
    issues: MessageValidationIssue[],
    poll: Exclude<ReturnType<typeof encodePoll>, InputValidationFailure | null | undefined>,
    options?: ValidateMessageOptions,
) {
    const question = options?.maxPollQuestionLength ?? MessageLimits.pollQuestion
    const count = options?.maxPollAnswers ?? MessageLimits.pollAnswers
    const answer = options?.maxPollAnswerLength ?? MessageLimits.pollAnswer
    const duration = options?.maxPollDurationHours ?? MessageLimits.pollDurationHours
    if (normalizedLength(poll.question.text) > question)
        addIssue(
            issues,
            "poll.question",
            "length",
            "Poll questions may contain at most " + question + " normalized characters",
        )
    if (poll.answers.length > count)
        addIssue(issues, "poll.answers", "length", "A poll may contain at most " + count + " choices")
    poll.answers.forEach((item, index) => {
        if (normalizedLength(item.poll_media.text) > answer)
            addIssue(
                issues,
                "poll.answers[" + index + "].text",
                "length",
                "Poll answers may contain at most " + answer + " normalized characters",
            )
    })
    if ((poll.duration ?? 24) > duration)
        addIssue(issues, "poll.durationHours", "range", "Poll duration must be at most " + duration + " hours")
    if (options?.directMessage && poll.anonymous_voting)
        addIssue(
            issues,
            "poll.anonymousVoting",
            "relationship",
            "A one-to-one conversation cannot contain an anonymous poll",
        )
}

/**
 * Validate a message string, MessageBuilder or MessageInput against Fluxer's exact local and default server limits.
 * Returns a frozen array of structured `{ path, code, message }` issues so forms and preview tools can display every
 * problem at once without throwing. Returns an empty array when the input is valid
 *
 * @category Messages
 */
export function validateMessageInput(
    input: unknown,
    options?: ValidateMessageOptions,
): readonly MessageValidationIssue[] {
    const maxContentLength = options?.maxContentLength ?? MessageLimits.content
    const maxEmbeds = options?.maxEmbeds ?? MessageLimits.embeds
    const maxAttachments = options?.maxAttachments ?? MessageLimits.attachments
    const maxEmbedCharacters = options?.maxEmbedCharacters ?? EmbedLimits.totalCharacters
    const requireTld = options?.requireTopLevelDomain ?? true

    const issues: MessageValidationIssue[] = []
    const normalized =
        typeof input === "string"
            ? { content: input }
            : input instanceof MessageBuilder
              ? (input.build() as unknown)
              : input
    if (!record(normalized)) {
        addIssue(issues, "input", "type", "Message input must be a string, MessageBuilder or plain object")
        return Object.freeze(issues)
    }

    checkUnknownKeys(issues, normalized, messageTopLevelKeys, "")

    if (normalized.content !== undefined && normalized.content !== null) {
        if (typeof normalized.content !== "string") {
            addIssue(issues, "content", "type", "Message content must be a string or null")
        } else {
            if (!normalized.content.isWellFormed()) {
                addIssue(
                    issues,
                    "content",
                    "format",
                    "Message content must be well-formed UTF-16 without lone surrogates",
                )
            }
            if (normalizeText(normalized.content).length > maxContentLength) {
                addIssue(
                    issues,
                    "content",
                    "length",
                    `Message content must contain at most ${maxContentLength} normalized characters`,
                )
            }
        }
    }

    let embedCount = 0
    if (normalized.embeds !== undefined) {
        if (!Array.isArray(normalized.embeds)) {
            addIssue(issues, "embeds", "type", "Message embeds must be an array")
        } else {
            embedCount = normalized.embeds.length
            if (embedCount > maxEmbeds) {
                addIssue(issues, "embeds", "length", `A message may contain at most ${maxEmbeds} embeds`)
            }
            let totalEmbedChars = 0
            for (let index = 0; index < embedCount; index += 1) {
                totalEmbedChars += validateEmbedSection(issues, normalized.embeds[index], index, requireTld)
            }
            if (totalEmbedChars > maxEmbedCharacters) {
                addIssue(
                    issues,
                    "embeds",
                    "length",
                    `Combined embed text must contain at most ${maxEmbedCharacters} normalized characters`,
                )
            }
        }
    }

    const attachmentSummary = validateAttachmentsList(issues, normalized.attachments, maxAttachments)
    const visibleText = hasVisibleContent(normalized.content)
    const stickerCount = validateStickersNonceAndFlags(issues, normalized, {
        visibleText,
        embedCount,
        attachmentCount: attachmentSummary.count,
        firstHasVoiceMeta: attachmentSummary.firstHasVoiceMeta,
    })

    validateAllowedMentionsInput(
        issues,
        normalized.allowedMentions,
        normalized.content !== undefined || normalized.messageReference !== undefined,
    )

    const poll = encodePoll(normalized.poll)
    if (poll instanceof InputValidationFailure) {
        const { path, constraint, explanation } = poll.detail
        addIssue(
            issues,
            path,
            constraint === "allowedFields"
                ? "unknownField"
                : constraint === "unique" || constraint === "size"
                  ? "length"
                  : constraint,
            explanation,
        )
    } else if (poll) checkPollLimits(issues, poll, options)
    if (!poll && !visibleText && embedCount === 0 && attachmentSummary.count === 0 && stickerCount === 0) {
        addIssue(
            issues,
            "input",
            "required",
            "A message must contain visible content, an embed, an attachment, a sticker or a poll",
        )
    }

    return Object.freeze(issues)
}
