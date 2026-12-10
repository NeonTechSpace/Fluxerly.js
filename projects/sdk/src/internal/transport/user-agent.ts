/**
 * The SDK's default User-Agent: Product token, installed version and homepage resolved lazily at runtime.
 * Invariant: Reads package.json on first use via globalThis.process?.getBuiltinModule?.("node:fs") with zero static or
 * dynamic node:* imports so edge runtimes, Workers and browsers bundle cleanly and fall back to unknown version plus
 * SDK_HOMEPAGE when unavailable or malformed.
 * Implements [SDK contracts: Connection and recovery](/docs/SDK-CONTRACTS.md#connection-and-recovery)
 */
import { SDK_HOMEPAGE } from "../sdk-version.js"

/** Longest caller-supplied User-Agent */
export const userAgentMaxLength = 512

const sdkPackageName = "@neontechspace/fluxerly"

interface PackageMetadata {
    readonly version: string
    readonly homepage: string | undefined
}

interface FsBuiltin {
    readonly readFileSync?: (path: URL, encoding: "utf8") => string
}

interface ProcessWithBuiltin {
    readonly getBuiltinModule?: (id: string) => unknown
}

let cached: string | undefined

function validVersion(value: unknown): value is string {
    return typeof value === "string" && /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(value)
}

function validHomepage(value: unknown): value is string {
    return typeof value === "string" && /^https:\/\/[\x21-\x7e]+$/.test(value) && !/[()\\]/.test(value)
}

function formatUserAgent(version: string, homepage: string | undefined): string {
    return `Fluxerly.js/${version}${homepage === undefined ? "" : ` (+${homepage})`}`
}

/** Read version and homepage lazily from package.json via process.getBuiltinModule("node:fs") when available */
function readPackageMetadata(): PackageMetadata {
    const fallbackHomepage = validHomepage(SDK_HOMEPAGE) ? SDK_HOMEPAGE : undefined
    try {
        const proc = (globalThis as { readonly process?: ProcessWithBuiltin }).process
        const fsModule = proc?.getBuiltinModule?.("node:fs") as FsBuiltin | undefined
        if (typeof fsModule?.readFileSync !== "function") {
            return { version: "unknown", homepage: fallbackHomepage }
        }
        const raw = fsModule.readFileSync(new URL("../../../package.json", import.meta.url), "utf8")
        const parsed = JSON.parse(raw) as unknown
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            return { version: "unknown", homepage: fallbackHomepage }
        }
        const manifest = parsed as { readonly name?: unknown; readonly version?: unknown; readonly homepage?: unknown }
        if (manifest.name !== sdkPackageName) {
            return { version: "unknown", homepage: fallbackHomepage }
        }
        return {
            version: validVersion(manifest.version) ? manifest.version : "unknown",
            homepage: validHomepage(manifest.homepage) ? manifest.homepage : fallbackHomepage,
        }
    } catch {
        // allow-silent: Edge runtimes or a missing or malformed manifest fall back to unknown version and SDK_HOMEPAGE
        return { version: "unknown", homepage: fallbackHomepage }
    }
}

/** Format `Fluxerly.js/<version> (+<homepage>)` directly from the current runtime environment without caching */
export function resolveDefaultUserAgent(): string {
    const fallbackHomepage = validHomepage(SDK_HOMEPAGE) ? SDK_HOMEPAGE : undefined
    const { version, homepage } = readPackageMetadata()
    const candidate = formatUserAgent(version, homepage)
    if (validUserAgent(candidate)) return candidate
    const withFallbackHomepage = formatUserAgent(version, fallbackHomepage)
    if (validUserAgent(withFallbackHomepage)) return withFallbackHomepage
    const fallback = formatUserAgent("unknown", fallbackHomepage)
    return validUserAgent(fallback) ? fallback : "Fluxerly.js/unknown"
}

/** `Fluxerly.js/<version> (+<homepage>)`, formatted once lazily from the runtime package manifest */
export function defaultUserAgent(): string {
    if (cached !== undefined) return cached
    cached = resolveDefaultUserAgent()
    return cached
}

/** Whether a caller value is a usable User-Agent: Printable ASCII, bounded, without surrounding spaces */
export function validUserAgent(value: unknown): value is string {
    return (
        typeof value === "string" &&
        value.length >= 1 &&
        value.length <= userAgentMaxLength &&
        /^[\x20-\x7e]+$/.test(value) &&
        value.trim() === value
    )
}
