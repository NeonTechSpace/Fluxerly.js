// URL hash serialization for Playground snippets and optional conversations
import type { SandboxMode } from "../playground-runtime/protocol"
import type { TsChannel } from "../playground-ts/protocol"

const maxShareTokenChars = 65_536
export const maxSharePayloadBytes = 65_536
export const maxScenarioSteps = 32

// Negative indexes point into initial messages (-1 is first), non-negative indexes trace
// replies in delivery order and input:0 identifies the first message from a person
export type ScenarioAction =
    | { readonly type: "emit" }
    | { readonly type: "clock"; readonly ms: number }
    | { readonly type: "react"; readonly target: number; readonly emoji: string; readonly action: "add" | "remove" }
    | { readonly type: "vote"; readonly target: number; readonly answerIds: readonly number[] }

export interface ScenarioMessage {
    readonly content?: string
    readonly embeds?: readonly { readonly title?: string; readonly description?: string }[]
    readonly poll?: {
        readonly question: string
        readonly answers: readonly string[]
        readonly multiple: boolean
        readonly counts: readonly number[]
        readonly closed: boolean
    }
}

export interface PlaygroundScenarioStep {
    // No version means a legacy text-only share
    readonly version?: 2
    readonly persona: string
    readonly content: string
    readonly action?: ScenarioAction
    /** Omitted for the main channel, "dm" or "#name" otherwise */
    readonly channel?: string
    readonly replies: readonly (ScenarioMessage & { readonly content: string; readonly channel?: string })[]
    readonly edits?: readonly (ScenarioMessage & { readonly target: number })[]
    readonly deleted?: readonly (number | `input:${number}`)[]
    readonly reactions?: readonly {
        readonly target: number
        readonly items: readonly { readonly emoji: string; readonly count: number; readonly byBot: boolean }[]
    }[]
    readonly channels?: readonly {
        readonly name: string
        readonly viewers: readonly string[]
        readonly writers: readonly string[]
        readonly reactors?: readonly string[]
        readonly removed?: true
    }[]
    readonly members?: readonly {
        readonly persona: string
        readonly roles: readonly string[]
        readonly banned: boolean
        readonly present: boolean
    }[]
}

// Simple chat downloads can run on older releases. Server changes need confirmed delivery
// records and per-persona permissions, introduced together in the testing helpers
export function needsServerReplay(steps: readonly PlaygroundScenarioStep[]) {
    return steps.some((step) => Boolean(step.action || step.channel || step.members || step.channels ||
        step.deleted || step.edits || step.reactions || step.replies.some((reply) => reply.poll || reply.channel)))
}

export interface PlaygroundShareInput {
    readonly preset: string
    readonly mode: SandboxMode
    readonly sdkChannel?: TsChannel
    readonly code: string
    readonly scenario?: readonly PlaygroundScenarioStep[]
}

export interface PlaygroundShareState {
    readonly preset?: string
    readonly mode?: SandboxMode
    readonly sdkChannel: TsChannel
    readonly code: string
    readonly scenario?: readonly PlaygroundScenarioStep[]
}

// Reject likely credentials instead of changing the bot or what its test asserts
export function containsPlaygroundSecret(text: string): boolean {
    return (
        /\b\d{15,21}\.[\w-]{40,}|\/webhooks\/\d+\/[^/\s?"']+|-----BEGIN [\w ]*PRIVATE KEY-----/.test(text) ||
        /\beyJ[\w-]{8,}\.[\w-]+|:\/\/[^\s/?#:]+:[^\s/?#]+@/.test(text) ||
        /\bBearer\s+[\w./+=-]+|\bBasic\s+[\w/+=]{12,}|\bBot\s+[\w.-]{20,}/i.test(text) ||
        /(?:token|secret|password|passwd|(?:api|private)[-_]?key|authorization|cookie)["']?\s*[:=]\s*(?:["'`][^"'\s`]|(?!process\.env\b|import\.meta\.env\b)[\w.-]+)/i.test(text)
    )
}

function onlyKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
    return (
        typeof value === "object" &&
        value !== null &&
        !Array.isArray(value) &&
        Object.keys(value).every((key) => keys.includes(key))
    )
}

function safeText(value: unknown): value is string {
    return typeof value === "string" && value.length <= maxSharePayloadBytes && !containsPlaygroundSecret(value)
}

function validEmbed(value: unknown): boolean {
    return (
        onlyKeys(value, ["title", "description"]) &&
        (value.title === undefined || safeText(value.title)) &&
        (value.description === undefined || safeText(value.description))
    )
}

function list(value: unknown, limit: number, valid: (item: unknown) => boolean): value is unknown[] {
    return Array.isArray(value) && value.length <= limit && value.every(valid)
}

const aPerson = (value: unknown) => value === "owner" || value === "moderator" || value === "member"
const persona = (value: unknown) => aPerson(value) || value === "outsider" || value === "dm"
const boundedInt = (value: unknown, min: number, max: number): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max
const reference = (value: unknown) => boundedInt(value, -128, maxScenarioSteps * 16 - 1)
const safeName = (value: unknown): value is string =>
    safeText(value) && value.length > 0 && value.length <= 256 && !/\p{Cc}/u.test(value)
const destination = (value: unknown) =>
    value === undefined || value === "dm" || (safeName(value) && value.startsWith("#") && value.length > 1)

function validAction(value: unknown): boolean {
    if (!onlyKeys(value, ["type", "target", "emoji", "action", "ms", "answerIds"])) return false
    switch (value.type) {
        case "emit":
            return onlyKeys(value, ["type"])
        case "clock":
            return onlyKeys(value, ["type", "ms"]) && boundedInt(value.ms, 1, 86_400_000)
        case "react":
            return onlyKeys(value, ["type", "target", "emoji", "action"]) && reference(value.target) &&
                safeName(value.emoji) && (value.action === "add" || value.action === "remove")
        case "vote":
            return onlyKeys(value, ["type", "target", "answerIds"]) && reference(value.target) &&
                list(value.answerIds, 10, (id) => boundedInt(id, 1, 10)) && new Set(value.answerIds).size === value.answerIds.length
        default:
            return false
    }
}

function validPoll(value: unknown): boolean {
    return onlyKeys(value, ["question", "answers", "multiple", "closed", "counts"]) &&
        safeText(value.question) && typeof value.multiple === "boolean" && typeof value.closed === "boolean" &&
        list(value.answers, 10, safeText) && value.answers.length >= 2 &&
        list(value.counts, 10, (n) => boundedInt(n, 0, 1_000_000)) && value.answers.length === value.counts.length
}

function validMessage(value: Record<string, unknown>): boolean {
    return (value.embeds === undefined || list(value.embeds, 10, validEmbed)) &&
        (value.poll === undefined || validPoll(value.poll))
}

function validChanges(value: Record<string, unknown>): boolean {
    return (value.edits === undefined || list(value.edits, 32, (item) =>
        onlyKeys(item, ["target", "content", "embeds", "poll"]) && reference(item.target) &&
        (item.content === undefined || safeText(item.content)) && validMessage(item) &&
        (item.content !== undefined || item.embeds !== undefined || item.poll !== undefined))) &&
        (value.deleted === undefined || list(value.deleted, 32, (item) => reference(item) ||
            (typeof item === "string" && /^input:(?:0|[1-9]\d?)$/.test(item)))) &&
        (value.reactions === undefined || list(value.reactions, 32, (item) =>
            onlyKeys(item, ["target", "items"]) && reference(item.target) &&
            list(item.items, 32, (entry) => onlyKeys(entry, ["emoji", "count", "byBot"]) &&
                safeName(entry.emoji) && boundedInt(entry.count, 1, 1_000_000) && typeof entry.byBot === "boolean"))) &&
        (value.channels === undefined || list(value.channels, 32, (ch) =>
            onlyKeys(ch, ["name", "viewers", "writers", "reactors", "removed"]) && safeName(ch.name) &&
            list(ch.viewers, 5, persona) && list(ch.writers, 5, persona) &&
            (ch.reactors === undefined || list(ch.reactors, 5, persona)) && (ch.removed === undefined || ch.removed === true))) &&
        (value.members === undefined || list(value.members, 5, (m) =>
            onlyKeys(m, ["persona", "roles", "banned", "present"]) && persona(m.persona) &&
            typeof m.banned === "boolean" && typeof m.present === "boolean" && list(m.roles, 64, safeName)))
}

export function isScenarioStep(value: unknown): value is PlaygroundScenarioStep {
    if (!onlyKeys(value, ["version", "persona", "content", "channel", "action", "replies", "edits", "deleted", "reactions", "members", "channels"])) return false
    const legacy = value.version === undefined
    if (legacy && (!onlyKeys(value, ["persona", "content", "replies"]) || !aPerson(value.persona))) return false
    if (!legacy && (value.version !== 2 || !persona(value.persona) || !destination(value.channel) ||
        (value.action !== undefined && !validAction(value.action)) || !validChanges(value))) return false
    return safeText(value.content) && value.content.trim() !== "" &&
        list(value.replies, 16, (reply) => onlyKeys(reply, legacy ? ["content", "embeds"] : ["content", "embeds", "channel", "poll"]) &&
            safeText(reply.content) && destination(reply.channel) && validMessage(reply))
}

export function isScenario(value: unknown): value is readonly PlaygroundScenarioStep[] {
    if (!Array.isArray(value) || !value.length || value.length > maxScenarioSteps) return false
    let delivered = 0
    let inputs = 0
    return value.every((step) => {
        if (!isScenarioStep(step)) return false
        if (step.action && "target" in step.action && step.action.target >= delivered) return false
        if (!step.action) inputs++
        delivered += step.replies.length
        return !step.deleted?.some((index) => typeof index === "number" ? index >= delivered : Number(index.slice(6)) >= inputs) &&
            !step.edits?.some(({ target }) => target >= delivered) && !step.reactions?.some(({ target }) => target >= delivered)
    })
}

function toBase64Url(bytes: Uint8Array): string {
    let binary = ""
    for (let index = 0; index < bytes.length; index++) binary += String.fromCharCode(bytes[index]!)
    return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
}

function fromBase64Url(value: string): Uint8Array {
    const normalized = value.replaceAll("-", "+").replaceAll("_", "/")
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4)
    const binary = atob(padded)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
    return bytes
}

async function readStreamWithByteCap(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<Uint8Array | null> {
    const reader = stream.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
        while (true) {
            const { done, value } = await reader.read()
            if (done) break
            if (!value) continue
            total += value.byteLength
            if (total > maxBytes) {
                await reader.cancel().catch(() => {})
                return null
            }
            chunks.push(value)
        }
    } finally {
        reader.releaseLock()
    }
    const merged = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
        merged.set(chunk, offset)
        offset += chunk.byteLength
    }
    return merged
}

export function parseSharePayload(value: unknown): PlaygroundShareState | null {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null
    const record = value as Record<string, unknown>
    if (typeof record.code !== "string") return null
    const scenario = record.scenario
    if (scenario !== undefined && (!isScenario(scenario) || containsPlaygroundSecret(record.code))) return null
    const preset = typeof record.preset === "string" ? record.preset : undefined
    const mode = record.mode === "default" || record.mode === "effect" ? record.mode : undefined
    const sdkChannel: TsChannel = record.sdkChannel === "nightly" ? "nightly" : "stable"
    return {
        code: record.code,
        sdkChannel,
        ...(preset ? { preset } : {}),
        ...(mode ? { mode } : {}),
        ...(scenario ? { scenario } : {}),
    }
}

export async function encodeShareState(payload: PlaygroundShareInput): Promise<string | null> {
    if (containsPlaygroundSecret(payload.preset) || containsPlaygroundSecret(payload.code) || (payload.scenario !== undefined && !isScenario(payload.scenario))) {
        return null
    }
    const normalized = {
        preset: payload.preset,
        mode: payload.mode,
        sdkChannel: payload.sdkChannel === "nightly" ? "nightly" : "stable",
        code: payload.code,
        scenario: payload.scenario,
    }
    const raw = new TextEncoder().encode(JSON.stringify(normalized))
    if (raw.byteLength > maxSharePayloadBytes) return null
    let token: string
    if (typeof CompressionStream === "function") {
        const stream = new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate-raw"))
        const compressed = new Uint8Array(await new Response(stream).arrayBuffer())
        token = `z.${toBase64Url(compressed)}`
    } else {
        token = `r.${toBase64Url(raw)}`
    }
    if (token.length > maxShareTokenChars) return null
    return token
}

export async function decodeShareState(token: string): Promise<PlaygroundShareState | null> {
    if (token.length > maxShareTokenChars) return null
    try {
        if (token.startsWith("z.") && typeof DecompressionStream === "function") {
            const bytes = new Uint8Array(fromBase64Url(token.slice(2)))
            if (bytes.byteLength > maxSharePayloadBytes) return null
            const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"))
            const raw = await readStreamWithByteCap(stream, maxSharePayloadBytes)
            if (!raw) return null
            return parseSharePayload(JSON.parse(new TextDecoder().decode(raw)))
        }
        if (token.startsWith("r.")) {
            const bytes = fromBase64Url(token.slice(2))
            if (bytes.byteLength > maxSharePayloadBytes) return null
            return parseSharePayload(JSON.parse(new TextDecoder().decode(bytes)))
        }
    } catch {
        return null
    }
    return null
}
