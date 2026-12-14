/**
 * Embed encoding and projection.
 * Invariant: Input tables validate every supported field, and response projection ignores unknown wire properties.
 * Implements [SDK contracts: Validation requirements](/docs/SDK-CONTRACTS.md#validation-requirements)
 */
import type { Embed } from "#sdk/embeds"
import {
    InputValidationFailure,
    inputValidationFailure,
    unsupportedKeyFailure,
    type InputValidationConstraint,
} from "#sdk/input-validation"
import { timestamp as isoTimestamp } from "./decode/timestamp.js"
import { fluxerHttpUrl, normalizeText, normalizedText } from "./field-text.js"
import { count, record as object } from "./decode/primitives.js"

type Reader = (value: unknown, construct?: boolean) => unknown
type Property = readonly [
    wire: string,
    read: Reader,
    required?: boolean,
    validation?: readonly [constraint: InputValidationConstraint, explanation: string],
]
type Shape = Record<string, Property>
const string: Reader = (value) => (typeof value === "string" ? value : undefined)
const boolean: Reader = (value) => (typeof value === "boolean" ? value : undefined)
const integer: Reader = (value) => (count(value) ? value : undefined)
const length =
    (min: number, max: number): Reader =>
    (value) =>
        normalizedText(value, min, max) ? value : undefined
/** The input-only URL reader, which checks Fluxer's URLType through fluxerHttpUrl and keeps the caller's raw value.
 * Responses keep their strings as received, so the output tables use string, not this
 */
const inputUrl = (value: unknown): string | undefined => (fluxerHttpUrl(value) ? value : undefined)
/** Optional embed URL fields preprocess an exact empty string to undefined through Fluxer's omitEmptyString
 * (fluxer_common/js/fluxer-schema/src/domains/message/MessageRequestSchemas.ts:50-108)
 */
const inputUrlOrEmpty: Reader = (value) => (value === "" ? value : inputUrl(value))
// Fluxer's MessageHelpers.getContentType uses mime 4.1.0 standard and other image/video mappings,
// with ContentTypeUtils overriding .ts to text/plain. Starred MIME aliases do not resolve extensions
const attachmentMediaExtensions: ReadonlySet<string> = Object.freeze(
    new Set(
        (
            "3ds 3g2 3gp 3gpp apng asf asx avci avcs avi avif azv b16 bmp btf btif cgm cmx dds dib djv djvu dng dpx drle " +
            "dvb dwg dxf emf exr f4v facti fbs fh fh4 fh5 fh7 fhc fits fli flv fpx fst fvt g3 gif h261 h263 h264 heic heics " +
            "heif heifs hej2 ico ief jaii jais jfif jhc jls jng jp2 jpe jpeg jpf jpg jpg2 jpgm jpgv jph jpm jpx jxl jxr jxra " +
            "jxrs jxs jxsc jxsi jxss ktx ktx2 m1v m2t m2ts m2v m4s m4u m4v mdi mj2 mjp2 mk3d mks mkv mmr mng mov movie " +
            "mp4 mp4v mpe mpeg mpg mpg4 mts mxu npx ogv pbm pct pcx pgm pic png pnm ppm psd pti pyv qt ras rgb rlc sgi sid " +
            "smv svg svgz t38 tap tfx tga tif tiff uvg uvh uvi uvm uvp uvs uvu uvv uvvg uvvh uvvi uvvm uvvp uvvs uvvu uvvv " +
            "viv vob vtf wbmp wdp webm webp wm wmf wmv wmx wvx xbm xif xpm xwd"
        ).split(" "),
    ),
)
/** The files an attachment:// URL may name: The new uploads of a send or edit, or "existing" for an edit that sends no
 * attachments list, where Fluxer resolves the URL against the files the message already has
 * (fluxer_api/src/api/channel/services/message/MessageEmbedAttachmentResolver.ts:49-58, MessageEditService.ts:119-123
 * at 0098958f). The SDK does not look those files up, so Fluxer checks that the name exists
 */
export type EmbedAttachmentFiles = readonly string[] | "existing" | undefined

/** Fluxer stores an upload under this name, which an attachment:// reference must equal
 * (fluxer_common/js/fluxer-schema/src/primitives/FileValidators.ts:12-14, 50-66).
 * Note: FileValidators.ts retains URI sub-delimiters and brackets (! $ & ' ( ) + , ; = @ [ ] ~) in stored upload
 * filenames, whereas fluxer_common/js/fluxer-schema/src/primitives/UrlValidators.ts:9 still restricts attachment:// URLs to
 * /^[\p{L}\p{N}\p{M}_.-]+$/u. Keeping both rules exact here ensures the SDK does not fabricate an attachment:// match
 * for a filename whose stored name Fluxer's attachment:// parser rejects
 */
const reservedNames = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)/i
function uploadedFilename(value: string): string {
    let normalized = normalizeText(value)
    normalized = normalized.replaceAll(String.fromCharCode(0), "")
    normalized = normalized.replace(/[/\\]/g, "_")
    normalized = normalized.replace(/\.{2,}/g, ".")
    normalized = normalized.replace(/[<>:"|?*]/g, "")
    if (reservedNames.test(normalized)) normalized = `_${normalized}`
    normalized = normalized.replace(/\s+/g, "_")
    normalized = normalized.replace(/[^\p{L}\p{N}\p{M}_.\-!$&'()+,;=@[\]~]/gu, "")
    normalized = normalized.replace(/\.\./g, "_")
    if (!normalized || /^[._]+$/.test(normalized)) normalized = "unnamed"
    return normalized
}

const attachmentUrl = (value: unknown, uploadedFilenames: EmbedAttachmentFiles): string | undefined => {
    if (typeof value !== "string") return undefined
    // Fluxer checks the prefix and the filename on the normalized value
    // (fluxer_common/js/fluxer-schema/src/primitives/UrlValidators.ts:81-95)
    const normalized = normalizeText(value)
    if (normalized.length < 1 || normalized.length > 2048) return undefined
    if (!normalized.startsWith("attachment://")) return inputUrl(value)
    const filename = normalized.slice("attachment://".length)
    const extension = filename.split(".").pop()?.toLowerCase()
    // The resolver looks the filename up in the set of the uploads' stored names, and when several uploads share it, the
    // last one goes into the embed (fluxer_api/src/api/channel/services/message/MessageEmbedAttachmentResolver.ts:49-58,
    // 124-143 at 0098958f)
    const matches =
        uploadedFilenames === "existing"
            ? 1
            : (uploadedFilenames?.filter((uploaded) => uploadedFilename(uploaded) === filename).length ?? 0)
    return /^[\p{L}\p{N}\p{M}_.-]+$/u.test(filename) &&
        matches >= 1 &&
        extension !== undefined &&
        attachmentMediaExtensions.has(extension)
        ? value
        : undefined
}
const timestamp: Reader = (value) => (isoTimestamp(value) ? value : undefined)

// The tables own only response projection, which ignores unknown wire properties
function project(value: unknown, shape: Shape, construct = true): Record<string, unknown> | true | undefined {
    if (!object(value)) return undefined
    const result: Record<string, unknown> | undefined = construct ? {} : undefined
    for (const [key, [wire, read, required]] of Object.entries(shape)) {
        const item = value[wire]
        if (item === undefined || item === null) {
            if (required) return undefined
            continue
        }
        const decoded = read(item, construct)
        if (decoded === undefined) return undefined
        if (result) result[key] = decoded
    }
    return result ? Object.freeze(result) : true
}

// Names each input path in explanations, so a failure reads without knowing the path syntax
const subjects: Readonly<Record<string, string>> = {
    embeds: "Embeds",
    "embeds[]": "Each embed",
    "embeds[].author": "Embed author",
    "embeds[].footer": "Embed footer",
    "embeds[].image": "Embed image",
    "embeds[].thumbnail": "Embed thumbnail",
    "embeds[].fields": "Embed fields",
    "embeds[].fields[]": "Each embed field",
}

type ProjectInputOptions = {
    readonly emptyIsAbsent?: boolean
    readonly omitWhenRequiredEmpty?: boolean
    readonly readOnlyKeys?: readonly string[]
}

/** On all message routes, Fluxer drops an embed author, footer or media object whose required field is an empty string
 * without reading its other values (omitEmbedObjectWithoutRequiredField in
 * fluxer_common/js/fluxer-schema/src/domains/message/MessageRequestSchemas.ts:39-89), so omitWhenRequiredEmpty sends that
 * object's string fields unchecked. Fluxer also omits an exact empty string on optional embed URL and description
 * fields through omitEmptyString, while timestamp is omitted only with emptyIsAbsent on Fluxer's webhook message edit
 * route, the only message route whose body passes through Validator('json')
 * (fluxer_api/src/api/webhook/WebhookController.ts and fluxer_api/src/api/Validator.ts). On other message routes, an
 * empty timestamp is still checked like any other value
 */
function projectInput(
    value: unknown,
    shape: Shape,
    path: string,
    { emptyIsAbsent = false, omitWhenRequiredEmpty = false, readOnlyKeys = [] }: ProjectInputOptions = {},
): Record<string, unknown> | InputValidationFailure {
    const subject = subjects[path] ?? "Embed input"
    if (!object(value)) return inputValidationFailure(path, "type", `${subject} must be an object`)
    const supportedKeys = Object.keys(shape)
    const container = path.endsWith("[]")
        ? `an ${subject.slice("Each ".length).toLowerCase()}`
        : `the ${subject.toLowerCase()}`
    const unknownKey = Object.keys(value).find(
        (candidate) => !supportedKeys.includes(candidate) && !readOnlyKeys.includes(candidate),
    )
    if (unknownKey !== undefined) {
        const failure = unsupportedKeyFailure({ [unknownKey]: undefined }, supportedKeys, path, container)
        if (failure) return failure
    }
    // Read-only keys declared as ?: never compile with explicit undefined without exactOptionalPropertyTypes,
    // so read each once and reject it only when its value is defined
    const disallowed = readOnlyKeys.find((key) => value[key] !== undefined)
    if (disallowed !== undefined) {
        const failure = unsupportedKeyFailure({ [disallowed]: undefined }, supportedKeys, path, container)
        if (failure) return failure
    }
    // Each property is read once, so the value validated is the value sent
    const items = Object.entries(shape).map(([key, property]) => [key, property, value[key]] as const)
    const dropped =
        (omitWhenRequiredEmpty || emptyIsAbsent) &&
        items.some(([, [, , required], item]) => required === true && item === "")
    const result: Record<string, unknown> = {}
    for (const [key, [wire, read, required, validation], item] of items) {
        if ((emptyIsAbsent && item === "") || (dropped && typeof item === "string")) {
            result[wire] = item
            continue
        }
        if (item === undefined) {
            if (required)
                return inputValidationFailure(
                    `${path}.${key}`,
                    "required",
                    validation?.[1] ?? "Required embed field is missing",
                )
            continue
        }
        const decoded = read(item)
        if (decoded instanceof InputValidationFailure) return decoded
        if (decoded === undefined)
            return inputValidationFailure(
                `${path}.${key}`,
                validation?.[0] ?? "format",
                validation?.[1] ?? "Embed field has an invalid format",
            )
        result[wire] = decoded
    }
    return Object.freeze(result)
}

function list(value: unknown, read: Reader, max = Infinity, construct = true): readonly unknown[] | true | undefined {
    if (!Array.isArray(value)) return undefined
    const count = value.length
    if (count > max) return undefined
    const result: unknown[] | undefined = construct ? [] : undefined
    for (let index = 0; index < count; index += 1) {
        const item = value[index]
        const decoded = read(item, construct)
        if (decoded === undefined) return undefined
        result?.push(decoded)
    }
    return result ? Object.freeze(result) : true
}

function inputList(
    value: unknown,
    read: Reader,
    maximum: number,
    path: string,
): readonly unknown[] | InputValidationFailure {
    if (!Array.isArray(value))
        return inputValidationFailure(path, "type", `${subjects[path] ?? "Embed input"} must be an array`)
    const count = value.length
    if (count > maximum)
        return inputValidationFailure(
            path,
            "length",
            `${subjects[path] ?? "Embed input"} may contain at most ${maximum} entries`,
        )
    const result: unknown[] = []
    for (let index = 0; index < count; index += 1) {
        const item = value[index]
        const decoded = read(item)
        if (decoded instanceof InputValidationFailure) return decoded
        if (decoded === undefined) return inputValidationFailure(`${path}[]`, "format", "Embed entry is invalid")
        result.push(decoded)
    }
    return Object.freeze(result)
}

const authorReadOnlyKeys = ["proxyIconUrl"] as const
const footerReadOnlyKeys = ["proxyIconUrl"] as const
const mediaReadOnlyKeys = [
    "proxyUrl",
    "contentType",
    "contentHash",
    "width",
    "height",
    "placeholder",
    "duration",
    "flags",
] as const
const embedReadOnlyKeys = [
    "type",
    "provider",
    "video",
    "audio",
    "html",
    "htmlWidth",
    "htmlHeight",
    "nsfw",
    "children",
] as const

const inputAuthor: Shape = {
    name: [
        "name",
        length(1, 256),
        true,
        ["length", "Embed author name must contain 1 through 256 UTF-16 code units after Fluxer's normalization"],
    ],
    url: [
        "url",
        inputUrlOrEmpty,
        false,
        [
            "format",
            "Embed author URL must be empty or an HTTP or HTTPS URL without credentials whose host is an IP address or a domain name, with a top-level domain on hosted Fluxer, of 1 through 2,048 characters after Fluxer's normalization",
        ],
    ],
    iconUrl: [
        "icon_url",
        inputUrlOrEmpty,
        false,
        [
            "format",
            "Embed author iconUrl must be empty or an HTTP or HTTPS URL without credentials whose host is an IP address or a domain name, with a top-level domain on hosted Fluxer, of 1 through 2,048 characters after Fluxer's normalization",
        ],
    ],
}
const inputFooter: Shape = {
    text: [
        "text",
        length(1, 2048),
        true,
        ["length", "Embed footer text must contain 1 through 2,048 UTF-16 code units after Fluxer's normalization"],
    ],
    iconUrl: [
        "icon_url",
        inputUrlOrEmpty,
        false,
        [
            "format",
            "Embed footer iconUrl must be empty or an HTTP or HTTPS URL without credentials whose host is an IP address or a domain name, with a top-level domain on hosted Fluxer, of 1 through 2,048 characters after Fluxer's normalization",
        ],
    ],
}
const inputMedia = (uploadedFilenames: EmbedAttachmentFiles): Shape => ({
    url: [
        "url",
        (value) => attachmentUrl(value, uploadedFilenames),
        true,
        [
            "format",
            "Embed media URL must be an HTTP or HTTPS URL without credentials whose host is an IP address or a domain name, with a top-level domain on hosted Fluxer, or attachment://<filename> naming an uploaded file by the name Fluxer stores it under, or in an edit without attachments a file the message has, whose filename maps to an image or video MIME type, all of 1 through 2,048 characters after Fluxer's normalization",
        ],
    ],
    description: [
        "description",
        (value) => (value === "" ? value : length(1, 4096)(value)),
        false,
        [
            "length",
            "Embed media description must be empty or contain 1 through 4,096 UTF-16 code units after Fluxer's normalization",
        ],
    ],
})
// Fluxer's documents and server disagree on field names: fluxer_docs/src/content/docs/http-api/messages.mdx:551 says
// "1-256 characters", but fluxer_common/js/fluxer-schema/src/domains/message/MessageRequestSchemas.ts:93-103 accepts 0 to 256 and keeps
// an empty name. The server decides, so an empty name is sent. Hosted Fluxer stored "" in the live embeds
// check. Narrow this again only if Fluxer's server starts refusing empty names
const inputField: Shape = {
    name: [
        "name",
        length(0, 256),
        true,
        ["length", "Embed field name must contain at most 256 UTF-16 code units after Fluxer's normalization"],
    ],
    value: [
        "value",
        length(0, 1024),
        true,
        ["length", "Embed field value must contain at most 1,024 UTF-16 code units after Fluxer's normalization"],
    ],
    inline: ["inline", boolean, false, ["type", "Embed field inline must be a boolean"]],
}
const inputEmbed = (uploadedFilenames: EmbedAttachmentFiles, emptyIsAbsent: boolean): Shape => ({
    title: [
        "title",
        length(0, 256),
        false,
        ["length", "Embed title must contain at most 256 UTF-16 code units after Fluxer's normalization"],
    ],
    description: [
        "description",
        (value) => (value === "" ? value : length(1, 4096)(value)),
        false,
        [
            "length",
            "Embed description must be empty or contain 1 through 4,096 UTF-16 code units after Fluxer's normalization",
        ],
    ],
    url: [
        "url",
        inputUrlOrEmpty,
        false,
        [
            "format",
            "Embed URL must be empty or an HTTP or HTTPS URL without credentials whose host is an IP address or a domain name, with a top-level domain on hosted Fluxer, of 1 through 2,048 characters after Fluxer's normalization",
        ],
    ],
    color: [
        "color",
        (value) => (integer(value) !== undefined && (value as number) <= 0xffffff ? value : undefined),
        false,
        ["range", "Embed color must be an integer from 0 through 16,777,215"],
    ],
    timestamp: [
        "timestamp",
        timestamp,
        false,
        ["format", "Embed timestamp must be an ISO 8601 timestamp with timezone"],
    ],
    author: [
        "author",
        (value) =>
            projectInput(value, inputAuthor, "embeds[].author", {
                emptyIsAbsent,
                omitWhenRequiredEmpty: true,
                readOnlyKeys: authorReadOnlyKeys,
            }),
    ],
    footer: [
        "footer",
        (value) =>
            projectInput(value, inputFooter, "embeds[].footer", {
                emptyIsAbsent,
                omitWhenRequiredEmpty: true,
                readOnlyKeys: footerReadOnlyKeys,
            }),
    ],
    image: [
        "image",
        (value) =>
            projectInput(value, inputMedia(uploadedFilenames), "embeds[].image", {
                emptyIsAbsent,
                omitWhenRequiredEmpty: true,
                readOnlyKeys: mediaReadOnlyKeys,
            }),
    ],
    thumbnail: [
        "thumbnail",
        (value) =>
            projectInput(value, inputMedia(uploadedFilenames), "embeds[].thumbnail", {
                emptyIsAbsent,
                omitWhenRequiredEmpty: true,
                readOnlyKeys: mediaReadOnlyKeys,
            }),
    ],
    fields: [
        "fields",
        (value) =>
            inputList(value, (field) => projectInput(field, inputField, "embeds[].fields[]"), 25, "embeds[].fields"),
    ],
})

const outputAuthor: Shape = {
    name: ["name", string, true],
    url: ["url", string],
    iconUrl: ["icon_url", string],
    proxyIconUrl: ["proxy_icon_url", string],
}
const outputProvider: Shape = {
    name: ["name", string, true],
    url: ["url", string],
}
const outputFooter: Shape = {
    text: ["text", string, true],
    iconUrl: ["icon_url", string],
    proxyIconUrl: ["proxy_icon_url", string],
}
const outputMedia: Shape = {
    url: ["url", string, true],
    proxyUrl: ["proxy_url", string],
    contentType: ["content_type", string],
    contentHash: ["content_hash", string],
    width: ["width", integer],
    height: ["height", integer],
    description: ["description", string],
    placeholder: ["placeholder", string],
    duration: ["duration", integer],
    flags: ["flags", integer],
}
/** Fluxer leaves flags out of embed media stored without them (fluxer_messages/src/types.rs:312-313 and
 * shard_impl.rs:1672-1674 at 0098958f), which means no flags, so a missing value reads as 0
 */
const media = (value: unknown, construct = true) => {
    const projected = project(value, outputMedia, construct)
    if (projected === undefined || projected === true || projected.flags !== undefined) return projected
    return Object.freeze({ ...projected, flags: 0 })
}
const outputField: Shape = {
    name: ["name", string, true],
    value: ["value", string, true],
    inline: ["inline", boolean, true],
}
const outputChild: Shape = {
    type: ["type", string, true],
    title: ["title", string],
    description: ["description", string],
    url: ["url", string],
    color: ["color", integer],
    timestamp: ["timestamp", timestamp],
    author: ["author", (value, construct) => project(value, outputAuthor, construct)],
    footer: ["footer", (value, construct) => project(value, outputFooter, construct)],
    image: ["image", media],
    thumbnail: ["thumbnail", media],
    fields: [
        "fields",
        (value, construct) => list(value, (field, build) => project(field, outputField, build), Infinity, construct),
    ],
    provider: ["provider", (value, construct) => project(value, outputProvider, construct)],
    video: ["video", media],
    audio: ["audio", media],
    html: ["html", string],
    htmlWidth: ["html_width", integer],
    htmlHeight: ["html_height", integer],
    nsfw: ["nsfw", boolean],
}
const outputEmbed: Shape = {
    ...outputChild,
    children: [
        "children",
        (value, construct) => list(value, (child, build) => project(child, outputChild, build), 1, construct),
    ],
}

/** Media targets using attachment:// need an unambiguous new upload in this request, or, for an edit that sends no
 * attachments list, name a file the message already has, which Fluxer checks. Retained IDs never imply a filename lookup.
 * EmptyIsAbsent applies Fluxer's empty-string handling of the webhook message edit route, see projectInput
 */
export const encodeEmbeds = (value: unknown, uploadedFilenames?: EmbedAttachmentFiles, emptyIsAbsent = false) =>
    inputList(
        value,
        (embed) => {
            const projected = projectInput(embed, inputEmbed(uploadedFilenames, emptyIsAbsent), "embeds[]", {
                emptyIsAbsent,
                readOnlyKeys: embedReadOnlyKeys,
            })
            return emptyIsAbsent ? keptEmbed(projected) : projected
        },
        Infinity,
        "embeds",
    )

/** Whether Fluxer reads a value as absent where empty strings count as absent: An empty string, or an object, such as
 * an embed, author or footer, whose values are all absent. Lists, numbers and booleans are kept, even an empty list
 */
const absent = (value: unknown): boolean => value === "" || (object(value) && Object.values(value).every(absent))

/** Where empty strings count as absent, Fluxer turns an embed whose values are all absent into null and then refuses
 * it (fluxer_api/src/api/Validator.ts:68-78 and fluxer_common/js/fluxer-schema/src/domains/webhook/WebhookRequestSchemas.ts:170), so such an embed fails locally
 */
const keptEmbed = (embed: Record<string, unknown> | InputValidationFailure) =>
    embed instanceof InputValidationFailure || !absent(embed)
        ? embed
        : inputValidationFailure(
              "embeds[]",
              "required",
              "Each embed in a webhook message edit needs a nonempty value, as Fluxer treats empty text there as absent and refuses an embed with none",
          )

export function decodeEmbeds(value: unknown): readonly Embed[] | undefined
export function decodeEmbeds(value: unknown, construct: boolean): readonly Embed[] | true | undefined
/** False validates the same response shape without constructing a projection. The value true is the validation-only success marker */
export function decodeEmbeds(value: unknown, construct = true): readonly Embed[] | true | undefined {
    if (value === undefined || value === null) return construct ? Object.freeze([]) : true
    // Each public property is checked and copied by the response tables, with no input objects retained
    return list(value, (embed, build) => project(embed, outputEmbed, build), Infinity, construct) as
        readonly Embed[] | true | undefined
}
