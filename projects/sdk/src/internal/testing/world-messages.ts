/**
 * Message contents of TestWorld: What a send or edit stores, and what Fluxer returns or dispatches from it.
 * Follows fluxer_api/src/api/channel/services/message/{MessageSendService,MessagePersistenceService}.ts and the response
 * builder fluxer_messages/src/shard_impl.rs at dceea4e2.
 * Invariant: A stored message holds only lasting facts. Reactions, the reply target and a started thread are read when
 * a body is built, so a fetch, a history page and a gateway event cannot disagree. Zero Node.js, Effect or Buffer
 * imports so browser bundles and default testing entry points share it.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import { MessageFlags, MessageType } from "../../messages.js"
import { inputId } from "../decode/primitives.js"
import { parseEmbedColor } from "../embed-input.js"
import { normalizeText } from "../text-normalize.js"
import type { Fixtures, WireAttachment, WireMessage, WireThread, WireUser } from "./fixtures.js"
import type { TestRequest, TestWorldReactionState } from "./types.js"
import { readContentMentions, readEmbedMentions } from "./world-mentions.js"
import { WorldRefusal } from "./world-permissions.js"

export const sendableFlags =
    MessageFlags.SuppressEmbeds | MessageFlags.SuppressNotifications | MessageFlags.VoiceMessage
/** Types a person writes. Only these can be replied to, edited, pinned or turned into a thread */
const writtenTypes: ReadonlySet<number> = new Set([MessageType.Default, MessageType.Reply])
const undeletableTypes: ReadonlySet<number> = new Set([
    MessageType.RecipientAdd,
    MessageType.RecipientRemove,
    MessageType.Call,
    MessageType.ChannelNameChange,
    MessageType.ChannelIconChange,
    MessageType.ThreadStarterMessage,
])
const attachmentBase = "https://fluxerusercontent.com/attachments"
const attachmentScheme = "attachment://"
/** Fields a gateway event adds to a message. Fluxer's REST responses never carry them */
const eventFields: ReadonlySet<string> = new Set([
    "guild_id",
    "member",
    "channel_type",
    "nicks",
    "mention_here",
    "nonce",
    "reactions",
    "referenced_message",
    "thread",
    "users",
])

/** Fluxer works a file's type out from its name unless the upload states one. Common types are enough for a test */
const fileTypes: Readonly<Record<string, string>> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    avif: "image/avif",
    apng: "image/apng",
    svg: "image/svg+xml",
    mp4: "video/mp4",
    webm: "video/webm",
    mov: "video/quicktime",
    mp3: "audio/mpeg",
    ogg: "audio/ogg",
    wav: "audio/wav",
    flac: "audio/flac",
    txt: "text/plain",
    log: "text/plain",
    md: "text/markdown",
    csv: "text/csv",
    html: "text/html",
    json: "application/json",
    pdf: "application/pdf",
    zip: "application/zip",
}
const unknownType = "application/octet-stream"
const typeOfFile = (filename: string) =>
    fileTypes[filename.slice(filename.lastIndexOf(".") + 1).toLowerCase()] ?? unknownType

/** Fluxer recognizes media by its bytes when an upload states no useful type. A test's bytes rarely are real media */
function storedType(filename: string, stated: unknown): string {
    const named = typeOfFile(filename)
    if (typeof stated !== "string" || stated === "") return named
    return stated === unknownType && /^(?:image|video|audio)\//.test(named) ? named : stated
}

export const isWritten = (message: WireMessage) => writtenTypes.has(message.type)
/** Whether a message answers another one, rather than forwarding it or pointing at a channel */
export const isReply = ({ message_reference: reference }: WireMessage) =>
    reference?.message_id != null && (reference.type ?? 0) === 0
export const isDeletable = (message: WireMessage) => !undeletableTypes.has(message.type)
/** The account behind a message. The author of a webhook message is no account, so it is never notified or looked up */
export const accountOf = (message: WireMessage) => (message.webhook_id == null ? message.author.id : undefined)

export function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** An ID from a request body, where Fluxer accepts a decimal string or an integer */
export const requestId = (value: unknown) => inputId(typeof value === "number" ? String(value) : value)

/** Creation time encoded in a snowflake, which a community's message history cutoff compares against */
export const snowflakeTime = (id: string) => Number((BigInt(id) >> 22n) + 1_420_070_400_000n)

const customMarkupPattern = /^<(a)?:([A-Za-z0-9_-]{1,32}):(0|[1-9][0-9]*)>$/
const customColonPattern = /^([A-Za-z0-9_-]{1,32}):(0|[1-9][0-9]*)$/

/** Parsed reaction emoji ready for gateway dispatches and canonical world reaction storage */
export interface ParsedTestReactionEmoji {
    /** Canonical key used in REST paths and world reaction maps, such as "👍" or "fire:123" */
    readonly key: string
    /** Wire emoji object carried by MESSAGE_REACTION_ADD and MESSAGE_REACTION_REMOVE */
    readonly wire: {
        readonly name: string
        readonly id?: string
        readonly animated?: boolean
    }
}

/**
 * Parse a Unicode emoji, "name:id", "<:name:id>" or "<a:name:id>" string into a canonical key and wire emoji object.
 * A Unicode emoji keeps its variation selector, because Fluxer counts the two spellings as separate reactions.
 * Returns undefined for invalid or malformed inputs
 */
export function parseTestReactionEmoji(raw: string): ParsedTestReactionEmoji | undefined {
    if (typeof raw !== "string") return undefined
    const trimmed = raw.trim()
    if (trimmed.length === 0) return undefined
    const markup = customMarkupPattern.exec(trimmed)
    if (markup) {
        const animated = markup[1] === "a"
        const name = markup[2]!
        const id = markup[3]!
        return { key: `${name}:${id}`, wire: { name, id, animated } }
    }
    const colon = customColonPattern.exec(trimmed)
    if (colon) {
        const name = colon[1]!
        const id = colon[2]!
        return { key: `${name}:${id}`, wire: { name, id } }
    }
    const normalized = normalizeText(raw)
    if (
        normalized.length === 0 ||
        normalized.length > 64 ||
        !normalized.isWellFormed() ||
        // oxlint-disable-next-line no-control-regex -- rejects control characters and spaces in emoji names
        /[\x00-\x20\x7f]/.test(normalized) ||
        /[%/:<>"']/.test(normalized)
    )
        return undefined
    return { key: normalized, wire: { name: normalized } }
}

/** Raw REST calls can send decimal color strings. Convert these before storing any message or returning a reply.
 * Undefined signals an invalid embed list or color
 */
export function echoedEmbeds(input: unknown): readonly unknown[] | undefined {
    if (input === undefined) return []
    if (!Array.isArray(input)) return undefined
    const withDefaults = (value: unknown, defaults: object) =>
        typeof value === "object" && value !== null ? { ...defaults, ...value } : value
    const embeds = []
    for (const embed of input) {
        if (!isPlainObject(embed)) return undefined
        const { image, thumbnail, fields, color, timestamp, ...rest } = embed
        // Fluxer stores an omitted or null custom color as zero (fluxer_api/src/api/infrastructure/EmbedService.ts:302)
        const parsed = color == null ? 0 : parseEmbedColor(color)
        if (parsed === undefined) return undefined
        // Fluxer stores an instant, whatever accepted form names it, and returns it in UTC with milliseconds
        // (epoch_millis_to_iso in fluxer_messages/src/shard_impl.rs at dceea4e2)
        const time = timestamp == null || timestamp === "" ? undefined : new Date(timestamp as number | string)
        if (time !== undefined && Number.isNaN(time.getTime())) return undefined
        embeds.push({
            type: "rich",
            ...rest,
            color: parsed,
            ...(time === undefined ? {} : { timestamp: time.toISOString() }),
            ...(image === undefined ? {} : { image: withDefaults(image, { flags: 0 }) }),
            ...(thumbnail === undefined ? {} : { thumbnail: withDefaults(thumbnail, { flags: 0 }) }),
            ...(Array.isArray(fields) ? { fields: fields.map((field) => withDefaults(field, { inline: false })) } : {}),
        })
    }
    return embeds
}

/** The parts of a world that message bodies are read from */
export interface MessageSource {
    readonly fixtures: Fixtures
    readonly botUser: WireUser
    readonly users: ReadonlyMap<string, WireUser>
    readonly messages: ReadonlyMap<string, WireMessage>
    readonly reactions: (messageId: string) => readonly TestWorldReactionState[]
    readonly startedThread: (message: WireMessage) => WireThread | undefined
}

/** Fields shared by every response and event of one message, without the parts that only some of them carry */
export function messageBody(source: MessageSource, stored: WireMessage): WireMessage {
    const lasting = Object.fromEntries(Object.entries(stored).filter(([key]) => !eventFields.has(key)))
    const mentioned = new Set(stored.mentions.map((user) => user.id))
    // Accounts the text names without notifying them, so a client can still show who is meant
    const named = [...readContentMentions(stored.content).users, ...readEmbedMentions(stored.embeds)]
    const users = [...new Set(named)]
        .filter((id) => !mentioned.has(id))
        .map((id) => source.users.get(id))
        .filter((user) => user !== undefined)
    return {
        ...(lasting as unknown as WireMessage),
        ...((stored.flags & MessageFlags.SuppressEmbeds) !== 0 ? { embeds: [] } : {}),
        ...(users.length > 0 ? { users } : {}),
    }
}

/** The reply target: The current message, null once it is gone, or nothing when this message is not a reply */
function replyTarget(source: MessageSource, stored: WireMessage): Pick<WireMessage, "referenced_message"> {
    const reference = stored.message_reference
    if (!isReply(stored) || !reference) return {}
    const target = source.messages.get(reference.message_id!)
    if (target?.channel_id === reference.channel_id) return { referenced_message: messageBody(source, target) }
    // A test can hand over a target the world never stored
    return { referenced_message: stored.referenced_message ?? null }
}

function reactionTotals(source: MessageSource, stored: WireMessage): Pick<WireMessage, "reactions"> {
    const seeded = stored.reactions ?? []
    const live = source.reactions(stored.id)
    if (seeded.length + live.length === 0) return {}
    const totals = new Map(
        seeded.map((entry) => [entry.emoji.id ? `${entry.emoji.name}:${entry.emoji.id}` : entry.emoji.name, entry]),
    )
    for (const { emoji, count, byBot } of live) {
        const before = totals.get(emoji)
        totals.set(emoji, {
            emoji: before?.emoji ?? parseTestReactionEmoji(emoji)?.wire ?? { name: emoji },
            count: count + (before?.count ?? 0),
            me: byBot || before?.me === true,
        })
    }
    return { reactions: Object.freeze([...totals.values()].map((entry) => Object.freeze(entry))) }
}

/** The body Fluxer returns for a send, an edit, a fetch or an entry of a history page */
export function messageResponse(
    source: MessageSource,
    stored: WireMessage,
    sent: Pick<WireMessage, "nonce"> & { readonly tts?: boolean } = {},
): WireMessage {
    const thread = source.startedThread(stored)
    return Object.freeze({
        ...messageBody(source, stored),
        ...replyTarget(source, stored),
        ...reactionTotals(source, stored),
        ...(thread ? { thread } : {}),
        ...sent,
    })
}

/**
 * The body a webhook receives for its own message. No reaction is ever its own, and Fluxer leaves out a reply target by
 * another author together with the mention of that author
 */
export function webhookMessageResponse(source: MessageSource, stored: WireMessage): WireMessage {
    const { thread: _, referenced_message: target, ...rest } = messageResponse(source, stored)
    const foreign = stored.message_reference != null && target?.webhook_id !== stored.webhook_id
    const named = readContentMentions(stored.content).users
    return Object.freeze({
        ...rest,
        ...(rest.reactions ? { reactions: rest.reactions.map((entry) => ({ ...entry, me: false })) } : {}),
        ...(foreign ? { mentions: rest.mentions.filter((user) => named.has(user.id)) } : {}),
        ...(foreign || target === undefined ? {} : { referenced_message: target }),
    })
}

/** The message part of a MESSAGE_CREATE or MESSAGE_UPDATE event, which never carries reactions */
export function messageEvent(source: MessageSource, stored: WireMessage): WireMessage {
    return { ...messageBody(source, stored), ...replyTarget(source, stored) }
}

/** A pinned message as the pin list returns it, without reactions or a reply target */
export function pinnedResponse(source: MessageSource, stored: WireMessage): WireMessage {
    return Object.freeze({ ...messageBody(source, stored), pinned: true })
}

export interface MessageParts {
    /** Undefined when an edit leaves the text alone */
    readonly content: string | undefined
    readonly embeds: readonly unknown[] | undefined
    readonly attachments: readonly unknown[] | undefined
    readonly flags: number | undefined
}

/** Read the text, embeds, files and flags of a send or edit, and refuse what Fluxer refuses before storing it */
export function readMessageParts(
    fixtures: Fixtures,
    request: TestRequest,
    input: {
        readonly channelId: string
        readonly body: Record<string, unknown>
        readonly previous?: WireMessage | undefined
    },
): MessageParts {
    const { channelId, body, previous } = input
    const content =
        body.content === null ? "" : typeof body.content === "string" ? normalizeText(body.content) : undefined
    const echoed = body.embeds === undefined ? undefined : echoedEmbeds(body.embeds)
    if (body.embeds !== undefined && echoed === undefined) throw new WorldRefusal(400, "INVALID_FORM_BODY")
    const attachments = readAttachments(fixtures, request, { channelId, listed: body.attachments, previous })
    const flags = typeof body.flags === "number" ? body.flags & sendableFlags : undefined
    const hasStickers = Array.isArray(body.sticker_ids) && body.sticker_ids.length > 0
    if (
        !content &&
        !echoed?.length &&
        !attachments?.length &&
        !hasStickers &&
        body.poll == null &&
        (!previous || flags === undefined)
    )
        throw new WorldRefusal(400, "CANNOT_SEND_EMPTY_MESSAGE")
    const available = attachments ?? (previous?.attachments as readonly WireAttachment[] | undefined) ?? []
    const resolved = echoed === undefined ? undefined : placeAttachments(echoed, available)
    return {
        content,
        embeds: resolved?.embeds,
        // A file shown inside an embed no longer appears as a separate attachment
        attachments:
            resolved === undefined || (attachments === undefined && resolved.placed.size === 0)
                ? attachments
                : Object.freeze(available.filter((file) => !resolved.placed.has(file.filename))),
        flags,
    }
}

/** Uploaded files in order, after the attachments an edit keeps. Undefined leaves the current attachments alone */
function readAttachments(
    fixtures: Fixtures,
    request: TestRequest,
    input: { readonly channelId: string; readonly listed: unknown; readonly previous: WireMessage | undefined },
): readonly WireAttachment[] | undefined {
    const { channelId, previous } = input
    const listed: readonly unknown[] = Array.isArray(input.listed) ? input.listed : []
    if (!Array.isArray(input.listed) && request.files.length === 0) return undefined
    const files = new Map(
        request.files.flatMap((file) => {
            const index = /^files\[(\d+)\]$/.exec(file.field)?.[1]
            return index === undefined ? [] : [[Number(index), file] as const]
        }),
    )
    const metadata = new Map<number, Record<string, unknown>>()
    const current = (previous?.attachments ?? []) as readonly WireAttachment[]
    const kept: WireAttachment[] = []
    for (const item of listed) {
        if (!isPlainObject(item)) throw new WorldRefusal(400, "INVALID_FORM_BODY")
        const index = Number(item.id)
        if (files.has(index)) {
            if (metadata.has(index)) throw WorldRefusal.field("attachments", "DUPLICATE_ATTACHMENT_IDS_NOT_ALLOWED")
            metadata.set(index, item)
            continue
        }
        if (item.filename !== undefined) throw WorldRefusal.field("attachments", "NO_FILE_FOR_ATTACHMENT_METADATA")
        const id = requestId(item.id)
        const existing = current.find((attachment) => attachment.id === id) ?? current[index]
        if (existing)
            kept.push(
                Object.freeze({
                    ...existing,
                    ...(item.title === undefined ? {} : { title: item.title as string | null }),
                    ...(item.description === undefined ? {} : { description: item.description as string | null }),
                }),
            )
    }
    const uploaded = [...files]
        .sort(([left], [right]) => left - right)
        .map(([index, file]) => {
            const details = metadata.get(index) ?? {}
            const id = fixtures.nextId()
            const filename = typeof details.filename === "string" ? details.filename : file.filename
            const url = `${attachmentBase}/${channelId}/${id}/${encodeURIComponent(filename)}`
            return Object.freeze({
                id,
                filename,
                title: typeof details.title === "string" ? details.title : null,
                description: typeof details.description === "string" ? details.description : null,
                content_type: storedType(filename, details.content_type),
                size: file.size,
                url,
                proxy_url: url,
                flags: typeof details.flags === "number" ? details.flags : 0,
                ...(typeof details.duration === "number" ? { duration: details.duration } : {}),
                ...(typeof details.waveform === "string" ? { waveform: details.waveform } : {}),
            })
        })
    return Object.freeze([...kept, ...uploaded])
}

/** Point attachment:// images at their uploaded files, reporting which files the embeds now show */
function placeAttachments(embeds: readonly unknown[], attachments: readonly WireAttachment[]) {
    const placed = new Set<string>()
    const resolve = (embed: Record<string, unknown>, key: "image" | "thumbnail", index: number) => {
        const media = embed[key]
        if (!isPlainObject(media) || typeof media.url !== "string" || !media.url.startsWith(attachmentScheme)) return {}
        const filename = media.url.slice(attachmentScheme.length)
        const file = attachments.find((attachment) => attachment.filename === filename)
        if (attachments.length === 0)
            throw WorldRefusal.field("embeds", "CANNOT_REFERENCE_ATTACHMENTS_WITHOUT_ATTACHMENTS")
        if (!file) throw WorldRefusal.field(`embeds[${index}].${key}.url`, "REFERENCED_ATTACHMENT_NOT_FOUND")
        if (!/^(?:image|video)\//.test(typeOfFile(filename)))
            throw WorldRefusal.field(`embeds[${index}].${key}.url`, "ATTACHMENT_MUST_BE_IMAGE")
        placed.add(filename)
        return { [key]: { ...media, url: file.url, proxy_url: file.proxy_url } }
    }
    return {
        placed,
        embeds: Object.freeze(
            embeds.map((embed, index) =>
                isPlainObject(embed)
                    ? { ...embed, ...resolve(embed, "image", index), ...resolve(embed, "thumbnail", index) }
                    : embed,
            ),
        ),
    }
}

/** Fluxer resolves sticker names on its side. The world knows only the IDs a send names */
export function sentStickers(body: Record<string, unknown>): readonly unknown[] {
    const ids = Array.isArray(body.sticker_ids) ? body.sticker_ids.map(requestId) : []
    return Object.freeze(
        ids.filter((id) => id !== undefined).map((id) => Object.freeze({ id, name: `sticker-${id}`, animated: false })),
    )
}

/** Copy a message into the snapshot a forward carries, keeping only the chosen media when the request names any */
export function forwardSnapshot(
    source: WireMessage,
    reference: Record<string, unknown>,
    fixtures: Fixtures,
    channelId: string,
): Record<string, unknown> {
    const attachmentIds = Array.isArray(reference.attachment_ids) ? reference.attachment_ids.map(requestId) : []
    const embedIndexes: readonly unknown[] = Array.isArray(reference.embed_indices) ? reference.embed_indices : []
    const chosen = attachmentIds.length + embedIndexes.length > 0
    // Forwarding a forward copies the original it already carries
    const original = (source.message_snapshots?.[0] ?? source) as WireMessage
    const files = (original.attachments ?? []) as readonly WireAttachment[]
    const attachments = chosen ? files.filter((file) => attachmentIds.includes(file.id)) : files
    if (attachmentIds.length > 0 && attachments.length !== new Set(attachmentIds).size)
        throw WorldRefusal.field("message_reference.attachment_ids", "REFERENCED_ATTACHMENT_NOT_FOUND")
    const visible = (original.flags & MessageFlags.SuppressEmbeds) === 0 ? (original.embeds ?? []) : []
    if (embedIndexes.some((index) => typeof index !== "number" || visible[index] === undefined))
        throw WorldRefusal.field("message_reference.embed_indices", "EMBED_INDEX_OUT_OF_BOUNDS")
    const embeds = chosen ? visible.filter((_, index) => embedIndexes.includes(index)) : visible
    return Object.freeze({
        content: chosen ? null : original.content,
        timestamp: original.timestamp,
        edited_timestamp: chosen ? null : (original.edited_timestamp ?? null),
        mentions: chosen
            ? []
            : (original.mentions as readonly (WireUser | string)[]).map((user) =>
                  typeof user === "string" ? user : user.id,
              ),
        mention_roles: chosen ? [] : original.mention_roles,
        embeds,
        attachments: attachments.map((file) => {
            const id = fixtures.nextId()
            const url = `${attachmentBase}/${channelId}/${id}/${encodeURIComponent(file.filename)}`
            return Object.freeze({ ...file, id, url, proxy_url: url })
        }),
        stickers: chosen ? [] : original.stickers,
        type: original.type,
        flags: original.flags & sendableFlags,
    })
}

/** Embeds that survive a changed text: Those the author supplied, not previews of the old text's links */
export function embedsKeptOnTextChange(message: WireMessage): readonly unknown[] {
    if ((message.flags & MessageFlags.EmbedsFromLinks) !== 0) return []
    return message.embeds.filter((embed) => !isPlainObject(embed) || embed.type === undefined || embed.type === "rich")
}
