// Pure offline calculation, validation and formatting logic for the Fluxer bot invite link builder.
// Matches the SDK's inputId, links.installation and `fluxerly invite` CLI rules identically with zero network access
import type { PackageManager } from "./links"
import type { PermissionEntry } from "./permissions-data"

export const defaultHostedInstance = "https://fluxer.com"
export const exampleApplicationId = "1234567890123456789"
const largestSnowflake = "9223372036854775807"
const validOriginHostname =
    /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.?|\[[0-9a-f:.]+\])$/i

export type ApplicationIdValidation =
    | { readonly kind: "empty"; readonly effectiveId: string }
    | { readonly kind: "valid"; readonly id: string; readonly effectiveId: string }
    | { readonly kind: "invalid"; readonly message: string; readonly effectiveId: string }

export type InstanceUrlValidation =
    | { readonly kind: "default"; readonly origin: string }
    | { readonly kind: "custom"; readonly origin: string }
    | { readonly kind: "invalid"; readonly message: string; readonly origin: string }

const pmExecPrefix: Readonly<Record<PackageManager, string>> = {
    npm: "npx --no",
    pnpm: "pnpm exec",
    bun: "bunx --no-install",
}

function withinInt64(digits: string): boolean {
    return digits.length < 19 || (digits.length === 19 && digits <= largestSnowflake)
}

/** Validates a decimal Fluxer application ID matching the SDK's inputId rules */
export function validateApplicationId(raw: string): ApplicationIdValidation {
    const trimmed = raw.trim()
    if (!trimmed) return { kind: "empty", effectiveId: exampleApplicationId }
    if (/^\d+\./.test(trimmed)) {
        return {
            kind: "invalid",
            message: "That looks like a bot token. Paste only the numeric application ID before the dot",
            effectiveId: exampleApplicationId,
        }
    }
    if (/^0[0-9]+$/.test(trimmed)) {
        return {
            kind: "invalid",
            message: "Remove leading zeroes from the application ID",
            effectiveId: exampleApplicationId,
        }
    }
    if (!/^(?:0|[1-9][0-9]*)$/.test(trimmed)) {
        return {
            kind: "invalid",
            message: "Enter digits only for the decimal application ID",
            effectiveId: exampleApplicationId,
        }
    }
    if (!withinInt64(trimmed)) {
        return {
            kind: "invalid",
            message: "Application ID must be at most 9223372036854775807",
            effectiveId: exampleApplicationId,
        }
    }
    return { kind: "valid", id: trimmed, effectiveId: trimmed }
}

/** Validates an optional self-hosted Fluxer origin URL matching `fluxerly invite --instance` */
export function validateInstanceUrl(raw: string): InstanceUrlValidation {
    const trimmed = raw.trim()
    if (!trimmed) return { kind: "default", origin: defaultHostedInstance }
    try {
        const parsed = new URL(trimmed)
        if (
            (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
            !validOriginHostname.test(parsed.hostname) ||
            parsed.username !== "" ||
            parsed.password !== "" ||
            parsed.search !== "" ||
            parsed.hash !== "" ||
            parsed.pathname !== "/"
        ) {
            return {
                kind: "invalid",
                message: "Use an http or https origin with a valid hostname and no path, query or credentials, such as https://chat.example.com",
                origin: defaultHostedInstance,
            }
        }
        if (parsed.origin === defaultHostedInstance) return { kind: "default", origin: defaultHostedInstance }
        return { kind: "custom", origin: parsed.origin }
    } catch {
        return {
            kind: "invalid",
            message: "Enter a full http or https origin such as https://chat.example.com",
            origin: defaultHostedInstance,
        }
    }
}

export interface ComputedPermissions {
    readonly bits: bigint
    readonly decimal: string
    readonly orderedNames: readonly string[]
}

/** Combines selected permission names into an exact 64-bit bigint bitfield in SDK declaration order */
export function computePermissionBits(
    selected: ReadonlySet<string> | readonly string[],
    catalog: readonly PermissionEntry[],
): ComputedPermissions {
    const chosen = selected instanceof Set ? selected : new Set(selected)
    let bits = 0n
    const orderedNames: string[] = []
    for (const entry of catalog) {
        if (!chosen.has(entry.name)) continue
        bits |= BigInt(entry.value)
        orderedNames.push(entry.name)
    }
    return { bits, decimal: bits.toString(), orderedNames }
}

/** Builds a Fluxer OAuth2 bot installation URL matching links.installation */
export function buildInstallationUrl({
    applicationId,
    permissionsDecimal,
    hasPermissions,
    instanceOrigin = defaultHostedInstance,
}: {
    readonly applicationId: string
    readonly permissionsDecimal: string
    readonly hasPermissions: boolean
    readonly instanceOrigin?: string
}): string {
    const query = new URLSearchParams({ client_id: applicationId, scope: "bot" })
    if (hasPermissions) query.set("permissions", permissionsDecimal)
    return `${instanceOrigin}/oauth2/authorize?${query.toString()}`
}

function quoteShellArgument(value: string): string {
    if (!/[$`"!\\]/.test(value)) return `"${value}"`
    return `'${value.replaceAll("'", "'\\''")}'`
}

/** Formats the `fluxerly invite` CLI command synced with the active package manager */
export function buildInviteCliCommand({
    applicationId,
    orderedNames,
    instanceOrigin = defaultHostedInstance,
    packageManager = "npm",
}: {
    readonly applicationId: string
    readonly orderedNames: readonly string[]
    readonly instanceOrigin?: string
    readonly packageManager?: PackageManager
}): string {
    const parts = [pmExecPrefix[packageManager], "fluxerly", "invite", applicationId]
    if (orderedNames.length > 0) parts.push("--permissions", orderedNames.join(","))
    if (instanceOrigin !== defaultHostedInstance) parts.push("--instance", quoteShellArgument(instanceOrigin))
    return parts.join(" ")
}

/** Returns true only when the application ID is valid and the optional instance URL is not invalid */
export function canCopyInviteOutputs(
    idState: ApplicationIdValidation,
    instanceState: InstanceUrlValidation,
): boolean {
    return idState.kind === "valid" && instanceState.kind !== "invalid"
}

/** Splits URLs and comma-separated CLI flags after delimiter boundaries so narrow viewports wrap cleanly without mid-token splits */
export function splitBreakableTokens(value: string): readonly string[] {
    if (!value) return []
    return value.split(/(?<=[?&,]|(?<![:/])\/(?!\/))/).filter(Boolean)
}

/** Formats the exact TypeScript snippet using links.installation and permissionBits.from */
export function buildInviteCodeSnippet({
    applicationId,
    orderedNames,
    instanceOrigin = defaultHostedInstance,
}: {
    readonly applicationId: string
    readonly orderedNames: readonly string[]
    readonly instanceOrigin?: string
}): string {
    const quotedId = JSON.stringify(applicationId)
    const namesList = orderedNames.map((name) => JSON.stringify(name)).join(", ")
    if (instanceOrigin !== defaultHostedInstance) {
        const instanceConfig = instanceOrigin.startsWith("http://")
            ? `{ url: ${JSON.stringify(instanceOrigin)}, allowInsecure: true }`
            : `{ url: ${JSON.stringify(instanceOrigin)} }`
        if (orderedNames.length === 0) {
            return [
                'import { createClient, orThrow } from "@neontechspace/fluxerly"',
                "",
                `await using client = createClient({ token: process.env.FLUXER_BOT_TOKEN, instance: ${instanceConfig} })`,
                "const instance = orThrow(await client.instance.resolve())",
                `const url = instance.links.installation(${quotedId})`,
            ].join("\n")
        }
        return [
            'import { createClient, orThrow, permissionBits } from "@neontechspace/fluxerly"',
            "",
            `await using client = createClient({ token: process.env.FLUXER_BOT_TOKEN, instance: ${instanceConfig} })`,
            "const instance = orThrow(await client.instance.resolve())",
            `const permissions = permissionBits.from([${namesList}])`,
            `const url = instance.links.installation(${quotedId}, { permissions })`,
        ].join("\n")
    }
    if (orderedNames.length === 0) {
        return [
            'import { links } from "@neontechspace/fluxerly"',
            "",
            `const url = links.installation(${quotedId})`,
        ].join("\n")
    }
    return [
        'import { links, permissionBits } from "@neontechspace/fluxerly"',
        "",
        `const permissions = permissionBits.from([${namesList}])`,
        `const url = links.installation(${quotedId}, { permissions })`,
    ].join("\n")
}
