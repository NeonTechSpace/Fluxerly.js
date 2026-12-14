/**
 * Attachment encoding and projection: Message attachment inputs, their file sources and received attachment metadata.
 * Invariant: Byte inputs are copied before any wait, while sized files and finite streams stay caller-owned until a transfer
 * reader is acquired. Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import type { Attachment, AttachmentFileSource, AttachmentStreamSource } from "#sdk/attachments"
import { InputValidationFailure, inputValidationFailure, unsupportedKeyFailure } from "#sdk/input-validation"
import { fieldsOnce, identifier, inputId, record } from "./decode/primitives.js"
import { normalizedText } from "./field-text.js"

/** Fluxer's attachment flag bits a caller sets: IS_SPOILER and CONTAINS_EXPLICIT_MEDIA (fluxer_common/js/fluxer-constants/src/ChannelConstants.ts) */
const spoilerFlag = 8
const explicitMediaFlag = 16

export type FileSource =
    | { readonly kind: "bytes"; readonly data: Uint8Array }
    | { readonly kind: "file"; readonly file: AttachmentFileSource }
    | { readonly kind: "stream"; readonly stream: AttachmentStreamSource }

export type FilePart = {
    id: number
    filename: string
    contentType: string
    size: number
    source: FileSource
}
export type EncodedBody = { json: string; files: FilePart[] }

function filename(value: unknown): value is string {
    // oxlint-disable-next-line no-control-regex -- rejects control characters in attachment filenames
    return typeof value === "string" && value.length >= 1 && value.length <= 255 && !/[\x00-\x1f\x7f/\\]/.test(value)
}

/** A content type of printable ASCII that holds 1 through 255 UTF-16 code units after Fluxer's normalization, which
 * trims it, so a blank one fails (fluxer_common/js/fluxer-schema/src/domains/message/AttachmentSchemas.ts:35, 45). It is
 * sent as given
 */
function contentType(value: unknown): value is string {
    return typeof value === "string" && /^[\x20-\x7e]*$/.test(value) && normalizedText(value, 1, 255)
}

function metadata(
    field: (key: string) => unknown,
    id: number,
    values: Record<string, unknown>[],
    waveformTarget: WaveformTarget,
): string | InputValidationFailure {
    const acceptedFilename = field("filename")
    if (!filename(acceptedFilename))
        return inputValidationFailure(
            "attachments[].filename",
            "format",
            "Attachment filenames must contain 1 through 255 UTF-16 code units without slashes, backslashes, or control characters",
        )
    const providedContentType = field("contentType")
    if (providedContentType !== undefined && !contentType(providedContentType))
        return inputValidationFailure(
            "attachments[].contentType",
            "format",
            "Attachment content types must contain only printable ASCII characters, 1 through 255 of them after Fluxer trims surrounding whitespace, so a blank one fails",
        )
    // A new attachment's title, description, duration and waveform may be null, which Fluxer stores as none
    // (fluxer_common/js/fluxer-schema/src/domains/message/AttachmentSchemas.ts:16-30). A webhook send's files are always
    // multipart, whose own metadata schema also reads description, duration and waveform without null, so there only the
    // title may be null (fluxer_common/js/fluxer-schema/src/domains/webhook/WebhookRequestSchemas.ts:69-87,
    // fluxer_api/src/api/webhook/WebhookController.ts:108-140)
    const nullAllowed = (key: "title" | "description" | "duration" | "waveform") =>
        key === "title" || waveformTarget !== "webhook"
    for (const [key, max] of [
        ["title", 1024],
        ["description", 4096],
    ] as const)
        if (
            field(key) !== undefined &&
            !(field(key) === null && nullAllowed(key)) &&
            !normalizedText(field(key), 1, max)
        )
            return inputValidationFailure(
                `attachments[].${key}`,
                "length",
                nullAllowed(key)
                    ? `Attachment ${key} must be null or contain 1 through ${max} UTF-16 code units after Fluxer's normalization`
                    : `Webhook attachment ${key} must contain 1 through ${max} UTF-16 code units after Fluxer's normalization, as Fluxer's multipart webhook schema refuses null`,
            )
    const spoiler = field("spoiler")
    if (spoiler !== undefined && typeof spoiler !== "boolean")
        return inputValidationFailure("attachments[].spoiler", "type", "Attachment spoiler must be a boolean")
    const explicitMedia = field("explicitMedia")
    if (explicitMedia !== undefined && typeof explicitMedia !== "boolean")
        return inputValidationFailure(
            "attachments[].explicitMedia",
            "type",
            "Attachment explicitMedia must be a boolean",
        )
    const duration = field("duration")
    const waveform = field("waveform")
    // Fluxer reads duration as a 32-bit integer of seconds and waveform as 1 through 4,096 characters after its string
    // normalization (fluxer_common/js/fluxer-schema/src/domains/message/AttachmentSchemas.ts). A negative length is refused here
    if (
        duration !== undefined &&
        !(duration === null && nullAllowed("duration")) &&
        (typeof duration !== "number" || !Number.isInteger(duration) || duration < 0 || duration > 2_147_483_647)
    )
        return inputValidationFailure(
            "attachments[].duration",
            "range",
            nullAllowed("duration")
                ? "Attachment duration must be null or a whole number of seconds from 0 through 2,147,483,647"
                : "Webhook attachment duration must be a whole number of seconds from 0 through 2,147,483,647",
        )
    if (
        waveform !== undefined &&
        !(waveform === null && nullAllowed("waveform")) &&
        !normalizedText(waveform, 1, waveformLimits[waveformTarget])
    )
        return inputValidationFailure(
            "attachments[].waveform",
            "length",
            waveformTarget === "webhook"
                ? "Webhook voice notes support a waveform of 1 through 256 UTF-16 code units after Fluxer's normalization. A voiceWaveform result fits for audio up to 19.2 seconds"
                : "Attachment waveform must be null or a string of 1 through 4,096 UTF-16 code units after Fluxer's normalization",
        )
    values.push({
        id,
        filename: acceptedFilename,
        ...(providedContentType === undefined ? {} : { content_type: providedContentType }),
        ...(field("title") === undefined ? {} : { title: field("title") }),
        ...(field("description") === undefined ? {} : { description: field("description") }),
        flags: (spoiler === true ? spoilerFlag : 0) | (explicitMedia === true ? explicitMediaFlag : 0),
        ...(duration === undefined ? {} : { duration }),
        ...(waveform === undefined ? {} : { waveform }),
    })
    return providedContentType ?? "application/octet-stream"
}

/**
 * The longest waveform Fluxer reads for a new attachment, by where it is sent. Messages and forum posts use the message
 * attachment schema (fluxer_common/js/fluxer-schema/src/domains/message/AttachmentSchemas.ts:30). Webhook sends with files
 * are always multipart, whose attachment schema keeps the default string limit of 256
 * (fluxer_common/js/fluxer-schema/src/domains/webhook/WebhookRequestSchemas.ts:82 and primitives/SchemaPrimitives.ts:179)
 */
const waveformLimits = { message: 4096, webhook: 256 } as const

/** Where a new attachment is sent, which sets its longest waveform */
export type WaveformTarget = keyof typeof waveformLimits

/**
 * The validated size of a bounded file source, read once with its method checks, or undefined for another value. Fluxer
 * sets the largest file per instance and bot, so the SDK leaves that check to Fluxer
 */
function fileSourceSize(value: unknown): number | undefined {
    if (!record(value)) return undefined
    const size = value.size
    return typeof size === "number" &&
        Number.isSafeInteger(size) &&
        size >= 0 &&
        typeof value.slice === "function" &&
        typeof value.stream === "function"
        ? size
        : undefined
}

function streamSource(value: unknown): value is AttachmentStreamSource {
    return record(value) && typeof value.getReader === "function"
}

/**
 * Validate attachment structure without reading caller files or streams. Admission later snapshots byte arrays and
 * reserves exact source sizes. The list is read by index and each attachment field at most once, so the validated
 * values are the ones sent. The waveform target sets the longest waveform a new attachment may carry
 */
export function encodeAttachments(value: unknown, edit: boolean, waveformTarget: WaveformTarget = "message") {
    if (value === undefined) return { metadata: undefined, files: [] as FilePart[], uploadedFilenames: [] as string[] }
    if (!Array.isArray(value)) return inputValidationFailure("attachments", "type", "Attachments must be an array")
    const metadataValues: Record<string, unknown>[] = []
    const files: FilePart[] = []
    const uploadedFilenames: string[] = []
    const retained = new Set<string>()
    const count = value.length
    for (let index = 0; index < count; index += 1) {
        const item: unknown = value[index]
        if (!record(item)) return inputValidationFailure("attachments[]", "type", "Each attachment must be an object")
        const field = fieldsOnce(item)
        if (field("id") !== undefined) {
            const retainedMetadata = encodeRetainedAttachment(item, field, edit, retained)
            if (retainedMetadata instanceof InputValidationFailure) return retainedMetadata
            metadataValues.push(retainedMetadata)
            continue
        }
        const id = metadataValues.length
        const selected = encodeAttachmentSource(item, field)
        if (selected instanceof InputValidationFailure) return selected
        const acceptedContentType = metadata(field, id, metadataValues, waveformTarget)
        if (acceptedContentType instanceof InputValidationFailure) return acceptedContentType
        const acceptedFilename = field("filename") as string
        uploadedFilenames.push(acceptedFilename)
        files.push({
            id,
            filename: acceptedFilename,
            contentType: acceptedContentType,
            size: selected.size,
            source: selected.source,
        })
    }
    return { metadata: metadataValues, files, uploadedFilenames }
}

const retainedAttachmentKeys = ["id", "title", "description"] as const
const byteAttachmentKeys = [
    "data",
    "filename",
    "contentType",
    "title",
    "description",
    "spoiler",
    "explicitMedia",
    "duration",
    "waveform",
] as const
const fileAttachmentKeys = [
    "file",
    "filename",
    "contentType",
    "title",
    "description",
    "spoiler",
    "explicitMedia",
    "duration",
    "waveform",
] as const
const streamAttachmentKeys = [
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
] as const
const allAttachmentKeys = [
    "id",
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
] as const

/** Reject unknown keys and any key disallowed for this attachment variant when its value is not undefined */
function attachmentKeyFailure(
    item: Record<string, unknown>,
    field: (key: string) => unknown,
    allowedKeys: readonly string[],
    subject: string,
): InputValidationFailure | undefined {
    const unknown = unsupportedKeyFailure(item, allAttachmentKeys, "attachments[]", subject)
    if (unknown) return unknown
    const disallowed = allAttachmentKeys.find((key) => !allowedKeys.includes(key) && field(key) !== undefined)
    if (disallowed === undefined) return undefined
    return unsupportedKeyFailure({ [disallowed]: undefined }, allowedKeys, "attachments[]", subject)
}

/** Validate an attachment an edit keeps by ID, recording its ID in retained, and return its metadata */
function encodeRetainedAttachment(
    item: Record<string, unknown>,
    field: (key: string) => unknown,
    edit: boolean,
    retained: Set<string>,
): Record<string, unknown> | InputValidationFailure {
    const suppliedId = field("id")
    if (!edit)
        return inputValidationFailure(
            "attachments[].id",
            "relationship",
            "Retained attachment IDs are accepted only when editing a message",
        )
    const retainedId = inputId(suppliedId)
    if (retainedId === undefined)
        return inputValidationFailure(
            "attachments[].id",
            "format",
            "Attachment IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    const unsupported = attachmentKeyFailure(item, field, retainedAttachmentKeys, "A retained attachment")
    if (unsupported) return unsupported
    if (retained.has(retainedId))
        return inputValidationFailure("attachments[].id", "unique", "Retained attachment IDs must be unique")
    for (const [key, max] of [
        ["title", 1024],
        ["description", 4096],
    ] as const)
        if (field(key) !== undefined && field(key) !== null && !normalizedText(field(key), 1, max))
            return inputValidationFailure(
                `attachments[].${key}`,
                "length",
                `Retained attachment ${key} must be null or contain 1 through ${max} UTF-16 code units after Fluxer's normalization`,
            )
    retained.add(retainedId)
    return {
        id: retainedId,
        ...(field("title") === undefined ? {} : { title: field("title") }),
        ...(field("description") === undefined ? {} : { description: field("description") }),
    }
}

type SizedSource = { readonly source: FileSource; readonly size: number }

/** Validate the one byte, file or stream source of a new attachment */
function encodeAttachmentSource(
    item: Record<string, unknown>,
    field: (key: string) => unknown,
): SizedSource | InputValidationFailure {
    const hasData = field("data") !== undefined
    const hasFile = field("file") !== undefined
    const hasStream = field("stream") !== undefined
    const sources = Number(hasData) + Number(hasFile) + Number(hasStream)
    if (sources !== 1) {
        const unknown = unsupportedKeyFailure(item, allAttachmentKeys, "attachments[]", "a new attachment")
        if (unknown) return unknown
        return inputValidationFailure(
            "attachments[]",
            sources === 0 ? "required" : "allowedFields",
            "Each new attachment must contain exactly one of data, file, or stream",
        )
    }
    if (hasData) return encodeByteSource(item, field)
    if (hasFile) return encodeFileSource(item, field)
    return encodeStreamSource(item, field)
}

function encodeByteSource(
    item: Record<string, unknown>,
    field: (key: string) => unknown,
): SizedSource | InputValidationFailure {
    const unsupported = attachmentKeyFailure(item, field, byteAttachmentKeys, "A byte attachment")
    if (unsupported) return unsupported
    const data = field("data")
    const buffer = data instanceof Uint8Array ? data.buffer : undefined
    if (!(data instanceof Uint8Array) || !(buffer instanceof ArrayBuffer))
        return inputValidationFailure(
            "attachments[].data",
            "type",
            "Attachment data must be an ArrayBuffer-backed Uint8Array",
        )
    const byteLength = data.byteLength
    try {
        new Uint8Array(buffer, data.byteOffset, byteLength)
    } catch {
        // allow-silent: A detached or invalid buffer becomes the typed input failure returned below
        return inputValidationFailure(
            "attachments[].data",
            "type",
            "Attachment data must reference an accessible ArrayBuffer range",
        )
    }
    return { source: { kind: "bytes", data }, size: byteLength }
}

function encodeFileSource(
    item: Record<string, unknown>,
    field: (key: string) => unknown,
): SizedSource | InputValidationFailure {
    const unsupported = attachmentKeyFailure(item, field, fileAttachmentKeys, "A file attachment")
    if (unsupported) return unsupported
    const file = field("file")
    const fileSize = fileSourceSize(file)
    if (fileSize === undefined)
        return inputValidationFailure(
            "attachments[].file",
            "type",
            "Attachment files must be File or Blob objects with slice and stream methods and a size that is a nonnegative safe integer",
        )
    return { source: { kind: "file", file: file as AttachmentFileSource }, size: fileSize }
}

function encodeStreamSource(
    item: Record<string, unknown>,
    field: (key: string) => unknown,
): SizedSource | InputValidationFailure {
    const unsupported = attachmentKeyFailure(item, field, streamAttachmentKeys, "A stream attachment")
    if (unsupported) return unsupported
    const stream = field("stream")
    if (!streamSource(stream))
        return inputValidationFailure(
            "attachments[].stream",
            "type",
            "Attachment streams must be ReadableStream objects with a getReader method",
        )
    const streamSize = field("size")
    if (typeof streamSize !== "number" || !Number.isSafeInteger(streamSize) || streamSize < 0)
        return inputValidationFailure(
            "attachments[].size",
            "range",
            "Attachment stream size must be a nonnegative safe integer of bytes",
        )
    return { source: { kind: "stream", stream }, size: streamSize }
}

export function decodeAttachments(value: unknown): readonly Attachment[] | undefined
export function decodeAttachments(value: unknown, construct: boolean): readonly Attachment[] | true | undefined
/** False validates metadata without constructing a projection. The value true is the validation-only success marker */
export function decodeAttachments(value: unknown, construct = true): readonly Attachment[] | true | undefined {
    if (value === undefined || value === null) return construct ? Object.freeze([]) : true
    if (!Array.isArray(value)) return undefined
    const result: Attachment[] | undefined = construct ? [] : undefined
    for (const item of value) {
        const decoded = decodeAttachment(item, construct)
        if (decoded === undefined) return undefined
        if (result && decoded !== true) result.push(decoded)
    }
    return result ? Object.freeze(result) : true
}

/** Validate one received attachment. The value true is the validation-only success marker */
function decodeAttachment(item: unknown, construct: boolean): Attachment | true | undefined {
    if (
        !record(item) ||
        !identifier(item.id) ||
        typeof item.filename !== "string" ||
        typeof item.size !== "number" ||
        !Number.isSafeInteger(item.size) ||
        item.size < 0 ||
        typeof item.flags !== "number" ||
        !Number.isSafeInteger(item.flags) ||
        item.flags < 0
    )
        return undefined
    const out: Record<string, unknown> | undefined = construct
        ? {
              id: item.id,
              filename: item.filename,
              size: item.size,
              flags: item.flags,
          }
        : undefined
    for (const [key, wire] of Object.entries({
        title: "title",
        description: "description",
        contentType: "content_type",
        contentHash: "content_hash",
        url: "url",
        proxyUrl: "proxy_url",
        placeholder: "placeholder",
        waveform: "waveform",
        expiresAt: "expires_at",
    })) {
        if (item[wire] == null) continue
        if (typeof item[wire] !== "string") return undefined
        if (out) out[key] = item[wire]
    }
    for (const key of ["width", "height", "duration"] as const) {
        if (item[key] == null) continue
        if (
            typeof item[key] !== "number" ||
            !Number.isInteger(item[key]) ||
            item[key] < -2_147_483_648 ||
            item[key] > 2_147_483_647
        )
            return undefined
        if (out) out[key] = item[key]
    }
    for (const key of ["nsfw", "expired"] as const) {
        if (item[key] == null) continue
        if (typeof item[key] !== "boolean") return undefined
        if (out) out[key] = item[key]
    }
    return out ? (Object.freeze(out) as unknown as Attachment) : true
}
