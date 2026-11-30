// URL hash serialization for Playground snippets, including preset, mode, SDK release channel and code
import type { SandboxMode } from "../playground-runtime/protocol"
import type { TsChannel } from "../playground-ts/protocol"

const maxShareTokenChars = 65_536
const maxSharePayloadBytes = 65_536

export interface PlaygroundShareInput {
    readonly preset: string
    readonly mode: SandboxMode
    readonly sdkChannel?: TsChannel
    readonly code: string
}

export interface PlaygroundShareState {
    readonly preset?: string
    readonly mode?: SandboxMode
    readonly sdkChannel: TsChannel
    readonly code: string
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
    const preset = typeof record.preset === "string" ? record.preset : undefined
    const mode = record.mode === "default" || record.mode === "effect" ? record.mode : undefined
    const sdkChannel: TsChannel = record.sdkChannel === "nightly" ? "nightly" : "stable"
    return { code: record.code, sdkChannel, ...(preset ? { preset } : {}), ...(mode ? { mode } : {}) }
}

export async function encodeShareState(payload: PlaygroundShareInput): Promise<string | null> {
    const normalized = {
        preset: payload.preset,
        mode: payload.mode,
        sdkChannel: payload.sdkChannel === "nightly" ? "nightly" : "stable",
        code: payload.code,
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
