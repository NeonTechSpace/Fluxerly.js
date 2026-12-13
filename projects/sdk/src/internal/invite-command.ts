/**
 * Runs `fluxerly invite <applicationId> [--permissions <names-or-decimal>] [--from <bot-file>] [--instance <url>]`:
 * Builds a Fluxer bot installation URL offline using the SDK's own link and permission-bit helpers
 */

import { readFileSync, statSync } from "node:fs"
import { basename, resolve } from "node:path"
import { Permissions } from "../guilds.js"
import { createInstanceLinks, HelperError, links, permissionBits, type PermissionName } from "../helpers.js"
import { isHelpFlag, readOptionValue, splitOption } from "./cli-args.js"
import { createCliErrorWriter, createCliTheme, type CliStreamLike } from "./cli-theme.js"
import { closestMatch } from "./suggest.js"

export interface InviteEnvironment {
    readonly output: NodeJS.WritableStream & CliStreamLike
    readonly errorOutput: NodeJS.WritableStream & CliStreamLike
    readonly project?: string
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly platform?: NodeJS.Platform
}

/** Result of inspecting a bot file for least-privilege invite permissions */
export interface InspectedBotPermissions {
    readonly source: "capabilities" | "guards" | "inferred"
    readonly permissions: readonly PermissionName[]
    readonly bits: bigint
}

const starterDefaultPermissions: readonly PermissionName[] = ["ViewChannel", "SendMessages", "ReadMessageHistory"]

const methodPermissionMap: Readonly<Record<string, Readonly<Record<string, readonly PermissionName[]>>>> = {
    guilds: {
        setSelfAssignableRoles: ["ManageGuild", "ManageRoles"],
        applySelfAssignableRoles: ["ManageGuild", "ManageRoles"],
    },
    members: {
        kick: ["KickMembers"],
        ban: ["BanMembers"],
        unban: ["BanMembers"],
        fetchBan: ["BanMembers"],
        fetchBans: ["BanMembers"],
        timeout: ["ModerateMembers"],
        clearTimeout: ["ModerateMembers"],
        setNickname: ["ManageNicknames"],
        setMute: ["MuteMembers"],
        setDeaf: ["DeafenMembers"],
        move: ["MoveMembers"],
        disconnect: ["MoveMembers"],
        addRole: ["ManageRoles"],
        removeRole: ["ManageRoles"],
        setRoles: ["ManageRoles"],
    },
    roles: {
        create: ["ManageRoles"],
        edit: ["ManageRoles"],
        delete: ["ManageRoles"],
        reorder: ["ManageRoles"],
        setHoistPositions: ["ManageRoles"],
        resetHoistPositions: ["ManageRoles"],
    },
    messages: {
        deleteMany: ["ManageMessages"],
        cleanup: ["ManageMessages"],
        clearReaction: ["ManageMessages"],
        clearReactions: ["ManageMessages"],
        removeUserReaction: ["ManageMessages"],
        pin: ["PinMessages"],
        unpin: ["PinMessages"],
        addReaction: ["AddReactions"],
    },
    channels: {
        create: ["ManageChannels"],
        edit: ["ManageChannels"],
        delete: ["ManageChannels"],
        reorder: ["ManageChannels"],
        createForumTag: ["ManageChannels"],
        editForumTag: ["ManageChannels"],
        deleteForumTag: ["ManageChannels"],
        setPermissionOverwrite: ["ManageRoles"],
        removePermissionOverwrite: ["ManageRoles"],
    },
    webhooks: {
        create: ["ManageWebhooks"],
        edit: ["ManageWebhooks"],
        delete: ["ManageWebhooks"],
        fetchForChannel: ["ManageWebhooks"],
        fetchForGuild: ["ManageWebhooks"],
    },
    invites: {
        create: ["CreateInstantInvite"],
    },
    auditLogs: {
        fetchPage: ["ViewAuditLog"],
    },
    threads: {
        create: ["CreatePublicThreads"],
        createFromMessage: ["CreatePublicThreads"],
        edit: ["ManageThreads"],
        removeMember: ["ManageThreads"],
    },
    stages: {
        create: ["ModerateStage"],
        edit: ["ModerateStage"],
        delete: ["ModerateStage"],
    },
}

type SourceToken =
    | { readonly kind: "ident"; readonly value: string }
    | { readonly kind: "string"; readonly value: string }
    | { readonly kind: "punct"; readonly value: string }
    | { readonly kind: "template" }
    | { readonly kind: "regex" }
    | { readonly kind: "number" }

const regexPrecedingKeywords = new Set([
    "return",
    "case",
    "throw",
    "delete",
    "void",
    "typeof",
    "yield",
    "await",
    "in",
    "instanceof",
    "of",
    "new",
    "else",
    "do",
    "export",
    "default",
])
const controlParenKeywords = new Set(["if", "while", "for", "with"])

function isMemberDot(token: SourceToken | undefined): boolean {
    return token?.kind === "punct" && (token.value === "." || token.value === "?.")
}

function skipLineComment(source: string, start: number): number {
    let index = start + 2
    while (index < source.length && source[index] !== "\n") index += 1
    return index
}

function skipBlockComment(source: string, start: number): number {
    let index = start + 2
    while (index < source.length) {
        if (source[index] === "*" && source[index + 1] === "/") return index + 2
        index += 1
    }
    return index
}

function skipQuotedString(source: string, start: number): { readonly value: string; readonly nextIndex: number } {
    const quote = source[start]!
    let index = start + 1
    let value = ""
    while (index < source.length) {
        const ch = source[index]!
        if (ch === "\n" || ch === "\r") return { value, nextIndex: index }
        if (ch === "\\") {
            if (index + 1 < source.length) value += source[index + 1]!
            index += 2
            continue
        }
        if (ch === quote) return { value, nextIndex: index + 1 }
        value += ch
        index += 1
    }
    return { value, nextIndex: index }
}

function skipNumberLiteral(source: string, start: number): number {
    let index = start
    const isRadix =
        source[index] === "0" &&
        (source[index + 1] === "x" ||
            source[index + 1] === "X" ||
            source[index + 1] === "b" ||
            source[index + 1] === "B" ||
            source[index + 1] === "o" ||
            source[index + 1] === "O")
    if (isRadix) index += 2
    while (index < source.length) {
        const ch = source[index]!
        if (!isRadix && (ch === "e" || ch === "E") && (source[index + 1] === "+" || source[index + 1] === "-")) {
            index += 2
            continue
        }
        if (/[0-9A-Za-z._]/.test(ch)) {
            index += 1
            continue
        }
        break
    }
    return index
}

function skipRegexLiteral(source: string, start: number): number {
    let index = start + 1
    let inCharClass = false
    while (index < source.length) {
        const ch = source[index]!
        if (ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029") return index
        if (ch === "\\") {
            const next = source[index + 1]
            if (next !== undefined && next !== "\n" && next !== "\r" && next !== "\u2028" && next !== "\u2029") {
                index += 2
                continue
            }
            return index + 1
        }
        if (inCharClass) {
            if (ch === "]") inCharClass = false
            index += 1
            continue
        }
        if (ch === "[") {
            inCharClass = true
            index += 1
            continue
        }
        if (ch === "/") {
            index += 1
            while (index < source.length && /[A-Za-z]/.test(source[index]!)) index += 1
            return index
        }
        index += 1
    }
    return index
}

function canStartRegexLiteral(
    prevToken: SourceToken | undefined,
    prevWasProperty: boolean,
    lastClosedControlParen: boolean,
): boolean {
    if (prevToken === undefined) return true
    if (prevToken.kind === "ident") return !prevWasProperty && regexPrecedingKeywords.has(prevToken.value)
    if (
        prevToken.kind === "string" ||
        prevToken.kind === "template" ||
        prevToken.kind === "regex" ||
        prevToken.kind === "number"
    )
        return false
    if (
        prevToken.value === "]" ||
        prevToken.value === "++" ||
        prevToken.value === "--" ||
        prevToken.value === "." ||
        prevToken.value === "?."
    )
        return false
    if (prevToken.value === ")") return lastClosedControlParen
    return true
}

function skipTemplateLiteral(source: string, start: number, tokens: SourceToken[]): number {
    let index = start + 1
    tokens.push({ kind: "template" })
    while (index < source.length) {
        const ch = source[index]!
        if (ch === "\\") {
            index += 2
            continue
        }
        if (ch === "`") return index + 1
        if (ch === "$" && source[index + 1] === "{") {
            index = scanCode(source, index + 2, true, tokens)
            tokens.push({ kind: "template" })
            continue
        }
        index += 1
    }
    return index
}

function matchMultiCharPunct(source: string, index: number): string | undefined {
    const ch = source[index]!
    const next = source[index + 1]
    if (
        (ch === "+" && next === "+") ||
        (ch === "-" && next === "-") ||
        (ch === "=" && next === ">") ||
        (ch === "?" && next === "." && !/[0-9]/.test(source[index + 2] ?? ""))
    ) {
        return ch + next!
    }
    return undefined
}

function createTokenTracker() {
    let prevToken: SourceToken | undefined
    let prevPrevToken: SourceToken | undefined
    let prevWasProperty = false
    let prevPrevWasProperty = false
    let lastClosedControlParen = false
    const parenControlStack: boolean[] = []

    const record = (token: SourceToken): void => {
        const wasProp = isMemberDot(prevToken)
        if (token.kind === "punct" && token.value === "(") {
            const isControl =
                (prevToken?.kind === "ident" && !prevWasProperty && controlParenKeywords.has(prevToken.value)) ||
                (prevToken?.kind === "ident" &&
                    !prevWasProperty &&
                    prevToken.value === "await" &&
                    prevPrevToken?.kind === "ident" &&
                    !prevPrevWasProperty &&
                    prevPrevToken.value === "for")
            parenControlStack.push(isControl)
            lastClosedControlParen = false
        } else if (token.kind === "punct" && token.value === ")") {
            lastClosedControlParen = parenControlStack.pop() ?? false
        } else {
            lastClosedControlParen = false
        }
        prevPrevToken = prevToken
        prevPrevWasProperty = prevWasProperty
        prevToken = token
        prevWasProperty = wasProp
    }

    const canStartRegex = (): boolean => canStartRegexLiteral(prevToken, prevWasProperty, lastClosedControlParen)

    return { record, canStartRegex }
}

function scanCode(source: string, start: number, stopAtClosingBrace: boolean, tokens: SourceToken[]): number {
    let index = start
    let braceDepth = stopAtClosingBrace ? 1 : 0
    const tracker = createTokenTracker()

    const pushToken = (token: SourceToken): void => {
        tracker.record(token)
        tokens.push(token)
    }

    while (index < source.length) {
        const ch = source[index]!
        if (/\s/.test(ch)) {
            index += 1
            continue
        }
        if (ch === "/" && source[index + 1] === "/") {
            index = skipLineComment(source, index)
            continue
        }
        if (ch === "/" && source[index + 1] === "*") {
            index = skipBlockComment(source, index)
            continue
        }
        if (ch === "/" && tracker.canStartRegex()) {
            index = skipRegexLiteral(source, index)
            pushToken({ kind: "regex" })
            continue
        }
        if (ch === '"' || ch === "'") {
            const parsed = skipQuotedString(source, index)
            pushToken({ kind: "string", value: parsed.value })
            index = parsed.nextIndex
            continue
        }
        if (ch === "`") {
            index = skipTemplateLiteral(source, index, tokens)
            tracker.record({ kind: "template" })
            continue
        }
        if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(source[index + 1] ?? ""))) {
            index = skipNumberLiteral(source, index)
            pushToken({ kind: "number" })
            continue
        }
        if (/[A-Za-z_$]/.test(ch)) {
            let end = index + 1
            while (end < source.length && /[A-Za-z0-9_$]/.test(source[end]!)) end += 1
            pushToken({ kind: "ident", value: source.slice(index, end) })
            index = end
            continue
        }
        if (stopAtClosingBrace) {
            if (ch === "{") braceDepth += 1
            else if (ch === "}") {
                braceDepth -= 1
                if (braceDepth === 0) return index + 1
            }
        }
        const multiPunct = matchMultiCharPunct(source, index)
        if (multiPunct !== undefined) {
            pushToken({ kind: "punct", value: multiPunct })
            index += 2
            continue
        }
        pushToken({ kind: "punct", value: ch })
        index += 1
    }
    return index
}

/** Tokenize JS/TS source into code, string, template, regex and number tokens while stripping comments */
function tokenizeSource(source: string): readonly SourceToken[] {
    const tokens: SourceToken[] = []
    scanCode(source, 0, false, tokens)
    return tokens
}

/** Extract the interior tokens of a balanced delimiter pair starting at openIndex */
function extractBalancedTokens(
    tokens: readonly SourceToken[],
    openIndex: number,
    openPunct: "{" | "[" | "(",
    closePunct: "}" | "]" | ")",
): readonly SourceToken[] | undefined {
    const first = tokens[openIndex]
    if (first?.kind !== "punct" || first.value !== openPunct) return undefined
    let depth = 0
    for (let index = openIndex; index < tokens.length; index += 1) {
        const token = tokens[index]!
        if (token.kind === "punct") {
            if (token.value === openPunct) depth += 1
            else if (token.value === closePunct) {
                depth -= 1
                if (depth === 0) return tokens.slice(openIndex + 1, index)
            }
        }
    }
    return undefined
}

function extractPermissionLiterals(tokens: readonly SourceToken[], target: Set<PermissionName>): void {
    for (let index = 0; index < tokens.length; index += 1) {
        const token = tokens[index]!
        if (token.kind === "string") {
            if (Object.hasOwn(Permissions, token.value)) target.add(token.value as PermissionName)
            continue
        }
        if (
            token.kind === "ident" &&
            token.value === "Permissions" &&
            !isMemberDot(tokens[index - 1]) &&
            isMemberDot(tokens[index + 1]) &&
            tokens[index + 2]?.kind === "ident"
        ) {
            const candidate = (tokens[index + 2] as { readonly kind: "ident"; readonly value: string }).value
            if (Object.hasOwn(Permissions, candidate)) target.add(candidate as PermissionName)
        }
    }
}

function punct(token: SourceToken | undefined, value: string): boolean {
    return token?.kind === "punct" && token.value === value
}

function ident(token: SourceToken | undefined, value: string): boolean {
    return token?.kind === "ident" && token.value === value
}

/** Skip one argument or property, ignoring commas inside nested calls, objects and arrays */
function itemEnd(tokens: readonly SourceToken[], start: number): number {
    let depth = 0
    for (let index = start; index < tokens.length; index += 1) {
        const token = tokens[index]!
        if (token.kind !== "punct") continue
        if (token.value === "," && depth === 0) return index
        if ("([{".includes(token.value)) depth += 1
        if (")]}".includes(token.value)) {
            if (depth === 0) return index
            depth -= 1
        }
    }
    return tokens.length
}

/** Follow only the inline message builder's own method chain, skipping calls inside its arguments */
function buildsPoll(tokens: readonly SourceToken[], start: number): boolean {
    const construct = ident(tokens[start], "new")
    if (!construct && !(ident(tokens[start], "builders") && isMemberDot(tokens[start + 1]))) return false
    let method = start + (construct ? 1 : 2)
    if (!ident(tokens[method], construct ? "MessageBuilder" : "message")) return false
    while (punct(tokens[method + 1], "(")) {
        if (ident(tokens[method], "poll")) return true
        const args = extractBalancedTokens(tokens, method + 1, "(", ")")
        if (!args) return false
        const dot = method + args.length + 3
        if (!isMemberDot(tokens[dot])) return false
        method = dot + 1
    }
    return false
}

/** Only the payload itself counts. A poll on a reply target or an overwrite list on a channel read grants nothing */
function hasPayloadField(
    tokens: readonly SourceToken[],
    start: number,
    field: "poll" | "permissionOverwrites",
    ignoreEmpty = false,
): boolean {
    if (!punct(tokens[start], "{")) return field === "poll" && buildsPoll(tokens, start)
    for (let index = start + 1; index < tokens.length;) {
        const key = tokens[index]!
        if ((key.kind === "ident" || key.kind === "string") && key.value === field) {
            const next = tokens[index + 1]
            if (punct(next, ",") || punct(next, "}")) return true
            if (punct(next, ":")) {
                const value = tokens[index + 2]
                if (value?.kind === "ident" && (value.value === "null" || value.value === "undefined")) return false
                // An empty list clears existing overwrites on edit, but creates no overwrites on a new channel
                return !(ignoreEmpty && punct(value, "[") && punct(tokens[index + 3], "]"))
            }
        }
        const end = itemEnd(tokens, index)
        if (!punct(tokens[end], ",")) break
        index = end + 1
    }
    return false
}

/** The command reply helper takes its payload first. Client methods take the target first */
function collectPayloadPermissions(
    tokens: readonly SourceToken[],
    index: number,
    resource: string | undefined,
    target: Set<PermissionName>,
): void {
    let payload = index + 2
    if (resource === "channels" || resource === "messages") {
        const end = itemEnd(tokens, payload)
        if (!punct(tokens[end], ",")) return
        payload = end + 1
    }
    if (resource === "channels") {
        if (hasPayloadField(tokens, payload, "permissionOverwrites", ident(tokens[index], "create")))
            target.add("ManageRoles")
    } else if (hasPayloadField(tokens, payload, "poll")) target.add("SendPolls")
}

/** Add operation-specific permissions and report whether a guard-based invite also needs basic messaging access */
function collectOperationPermissions(tokens: readonly SourceToken[], target: Set<PermissionName>): boolean {
    let sendsMessages = false
    for (let index = 0; index < tokens.length; index += 1) {
        const token = tokens[index]!
        if (token.kind !== "ident") continue
        if (token.value === "EmbedBuilder") {
            target.add("EmbedLinks")
            continue
        }
        const next = tokens[index + 1]
        if (punct(next, ":")) {
            if (token.value === "embeds") target.add("EmbedLinks")
            else if (token.value === "files" || token.value === "attachments") target.add("AttachFiles")
        }
        const receiver = isMemberDot(tokens[index - 1]) ? tokens[index - 2] : undefined
        const resource = receiver?.kind === "ident" ? receiver.value : undefined
        const channel =
            resource === "channels" && (token.value === "create" || token.value === "edit") && punct(next, "(")
        if (resource && (channel || isMemberDot(tokens[index - 3])) && Object.hasOwn(methodPermissionMap, resource)) {
            const methods = methodPermissionMap[resource]!
            if (Object.hasOwn(methods, token.value)) for (const name of methods[token.value]!) target.add(name)
        }
        if (!punct(next, "(")) continue
        const message = token.value === "reply" || (resource === "messages" && token.value === "send")
        if (message || token.value === "sendHelp") sendsMessages = true
        if (message || channel) collectPayloadPermissions(tokens, index, resource, target)
    }
    return sendsMessages
}

function collectDeclaredPermissions(tokens: readonly SourceToken[]): {
    readonly declaredCapabilities: Set<PermissionName>
    readonly guardPermissions: Set<PermissionName>
} {
    const declaredCapabilities = new Set<PermissionName>()
    const guardPermissions = new Set<PermissionName>()
    for (let index = 0; index < tokens.length; index += 1) {
        const token = tokens[index]!
        if (token.kind !== "ident") continue
        const next = tokens[index + 1]
        if (token.value === "defineCapabilities" && next?.kind === "punct" && next.value === "(") {
            const block = extractBalancedTokens(tokens, index + 1, "(", ")")
            if (block !== undefined) extractPermissionLiterals(block, declaredCapabilities)
            continue
        }
        if (token.value === "capabilities" && next?.kind === "punct" && (next.value === ":" || next.value === "=")) {
            const opener = tokens[index + 2]
            if (opener?.kind === "punct" && opener.value === "[") {
                const block = extractBalancedTokens(tokens, index + 2, "[", "]")
                if (block !== undefined) extractPermissionLiterals(block, declaredCapabilities)
            } else if (opener?.kind === "punct" && opener.value === "{") {
                const block = extractBalancedTokens(tokens, index + 2, "{", "}")
                if (block !== undefined) extractPermissionLiterals(block, declaredCapabilities)
            }
            continue
        }
        if (token.value === "requireBotPermissions" && next?.kind === "punct" && next.value === "(") {
            const block = extractBalancedTokens(tokens, index + 1, "(", ")")
            if (block !== undefined) extractPermissionLiterals(block, guardPermissions)
        }
    }
    return { declaredCapabilities, guardPermissions }
}

/** Inspect a bot entry file offline to compute least-privilege permissions from capabilities, guards or SDK calls */
export function inspectBotPermissions(filePath: string): InspectedBotPermissions | PermissionParseError {
    let stats
    try {
        stats = statSync(filePath)
    } catch {
        // allow-silent: Missing or inaccessible --from file is reported as a structured error
        return {
            error: `Bot file not found: ${filePath}`,
            hint: "Pass a valid JavaScript or TypeScript bot file path with --from <file>",
        }
    }
    if (!stats.isFile()) {
        return {
            error: `Bot path "${filePath}" is not a file`,
            hint: "Pass a JavaScript or TypeScript bot file path with --from <file>",
        }
    }
    let rawSource: string
    try {
        rawSource = readFileSync(filePath, "utf8")
    } catch {
        // allow-silent: Unreadable --from file is reported as a structured error
        return {
            error: `Could not read bot file: ${filePath}`,
            hint: "Check file permissions and pass a readable JavaScript or TypeScript bot file",
        }
    }
    const tokens = tokenizeSource(rawSource)
    const { declaredCapabilities, guardPermissions } = collectDeclaredPermissions(tokens)

    if (declaredCapabilities.size > 0) {
        const combined = new Set<PermissionName>([...declaredCapabilities, ...guardPermissions])
        const permissions = [...combined]
        return { source: "capabilities", permissions, bits: permissionBits.from(permissions) }
    }

    if (guardPermissions.size > 0) {
        const combined = new Set<PermissionName>()
        const operations = new Set<PermissionName>()
        if (collectOperationPermissions(tokens, operations)) {
            combined.add("ViewChannel")
            combined.add("SendMessages")
        }
        for (const name of guardPermissions) combined.add(name)
        for (const name of operations) combined.add(name)
        const permissions = [...combined]
        return { source: "guards", permissions, bits: permissionBits.from(permissions) }
    }

    const inferred = new Set<PermissionName>(starterDefaultPermissions)
    collectOperationPermissions(tokens, inferred)
    const permissions = [...inferred]
    return { source: "inferred", permissions, bits: permissionBits.from(permissions) }
}

const permissionCandidates: readonly (readonly [string, string])[] = Object.keys(Permissions).map(
    (name) => [name.toLowerCase(), name] as const,
)

interface PermissionParseError {
    readonly error: string
    readonly hint: string
}

function parsePermissions(raw: string): bigint | PermissionParseError {
    const trimmed = raw.trim()
    if (!trimmed)
        return {
            error: "Permissions value cannot be empty",
            hint: "Pass comma-separated permission names such as --permissions ViewChannel,SendMessages or a decimal bitfield",
        }
    if (/^\d+$/.test(trimmed)) return BigInt(trimmed)
    const names = trimmed
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean)
    if (names.length === 0)
        return {
            error: "Permissions list cannot be empty",
            hint: "Pass comma-separated permission names such as --permissions ViewChannel,SendMessages or a decimal bitfield",
        }
    const unknown = names.filter((name) => !Object.hasOwn(Permissions, name))
    if (unknown.length > 0) {
        const suggestions = unknown.flatMap((name) => {
            const match = name.length > 64 ? undefined : closestMatch(name.toLowerCase(), permissionCandidates)
            return match ? [`${JSON.stringify(match)} for ${JSON.stringify(name)}`] : []
        })
        const closest =
            suggestions.length === 1 && unknown.length === 1
                ? `Closest match: ${suggestions[0]!.split(" for ")[0]}. `
                : suggestions.length === 1
                  ? `Closest match: ${suggestions[0]}. `
                  : suggestions.length > 1
                    ? `Closest matches: ${suggestions.join(", ")}. `
                    : ""
        return {
            error: `Unknown permission names: ${unknown.join(", ")}`,
            hint: `${closest}Example: --permissions ViewChannel,SendMessages,ReadMessageHistory`,
        }
    }
    return permissionBits.from(names as PermissionName[])
}

function parseInstanceUrl(raw: string): string | PermissionParseError {
    const trimmed = raw.trim()
    if (!trimmed)
        return {
            error: "Instance URL cannot be empty",
            hint: "Pass an http or https origin URL without a path, query or credentials, such as --instance https://chat.example.com",
        }
    try {
        const url = new URL(trimmed)
        if (
            (url.protocol !== "https:" && url.protocol !== "http:") ||
            url.username !== "" ||
            url.password !== "" ||
            url.search !== "" ||
            url.hash !== "" ||
            url.pathname !== "/"
        )
            return {
                error: "Invalid --instance URL",
                hint: "Pass an http or https origin URL without a path, query or credentials, such as --instance https://chat.example.com",
            }
        return url.origin
    } catch {
        // allow-silent: Malformed --instance input is reported directly with a structured error and hint
        return {
            error: "Invalid --instance URL",
            hint: "Pass an http or https origin URL without a path, query or credentials, such as --instance https://chat.example.com",
        }
    }
}

function parseInviteArguments(args: readonly string[]):
    | {
          readonly applicationId: string
          readonly rawPermissions?: string
          readonly rawFrom?: string
          readonly rawInstance?: string
      }
    | "help"
    | { readonly error: string } {
    let applicationId: string | undefined
    let rawPermissions: string | undefined
    let rawFrom: string | undefined
    let rawInstance: string | undefined
    for (let index = 0; index < args.length; index++) {
        const arg = args[index] ?? ""
        if (isHelpFlag(arg)) return "help"
        const { flag, inlineValue } = splitOption(arg)
        if (flag === "--permissions") {
            if (rawPermissions !== undefined) return { error: "The --permissions option was passed more than once" }
            const { value: next, nextIndex } = readOptionValue(args, index, inlineValue)
            if (next === undefined || (inlineValue !== undefined && next === ""))
                return {
                    error: "Missing value for --permissions. Pass comma-separated permission names such as ViewChannel,SendMessages or a decimal bitfield",
                }
            rawPermissions = next
            index = nextIndex
        } else if (flag === "--from") {
            if (rawFrom !== undefined) return { error: "The --from option was passed more than once" }
            const { value: next, nextIndex } = readOptionValue(args, index, inlineValue)
            if (next === undefined || next.trim() === "" || next.startsWith("-"))
                return { error: "Missing bot file path for --from" }
            rawFrom = next
            index = nextIndex
        } else if (flag === "--instance") {
            if (rawInstance !== undefined) return { error: "The --instance option was passed more than once" }
            const { value: next, nextIndex } = readOptionValue(args, index, inlineValue)
            if (next === undefined || (inlineValue !== undefined && next === ""))
                return {
                    error: "Missing value for --instance. Pass an http or https origin URL such as https://chat.example.com",
                }
            rawInstance = next
            index = nextIndex
        } else if (arg.startsWith("-")) return { error: `Unknown option "${arg}" for invite` }
        else if (applicationId === undefined) applicationId = arg
        else return { error: `Unexpected argument "${arg}". Pass only one <applicationId>` }
    }
    if (applicationId === undefined) return { error: "Missing required <applicationId> argument" }
    return {
        applicationId,
        ...(rawPermissions === undefined ? {} : { rawPermissions }),
        ...(rawFrom === undefined ? {} : { rawFrom }),
        ...(rawInstance === undefined ? {} : { rawInstance }),
    }
}

/** Run `fluxerly invite` and return its exit code, "help" for help flags, or "usage" */
export function runInvite(args: readonly string[], environment: InviteEnvironment): 0 | 1 | "usage" | "help" {
    const outTheme = createCliTheme(environment.output, { env: environment.env, platform: environment.platform })
    const writeError = createCliErrorWriter(environment.errorOutput, {
        env: environment.env,
        platform: environment.platform,
    })

    const parsedArgs = parseInviteArguments(args)
    if (parsedArgs === "help") return "help"
    if ("error" in parsedArgs) {
        writeError(parsedArgs.error)
        return "usage"
    }

    let permissions: bigint | undefined
    let inspected: InspectedBotPermissions | undefined
    if (parsedArgs.rawFrom !== undefined) {
        const targetFile = resolve(environment.project ?? process.cwd(), parsedArgs.rawFrom)
        const result = inspectBotPermissions(targetFile)
        if ("error" in result) {
            writeError(result.error, result.hint)
            return 1
        }
        inspected = result
        permissions = result.bits
    }

    if (parsedArgs.rawPermissions !== undefined) {
        const parsed = parsePermissions(parsedArgs.rawPermissions)
        if (typeof parsed !== "bigint") {
            writeError(parsed.error, parsed.hint)
            return 1
        }
        permissions = permissions === undefined ? parsed : permissions | parsed
    }

    let instanceOrigin: string | undefined
    if (parsedArgs.rawInstance !== undefined) {
        const parsed = parseInstanceUrl(parsedArgs.rawInstance)
        if (typeof parsed !== "string") {
            writeError(parsed.error, parsed.hint)
            return 1
        }
        instanceOrigin = parsed
    }

    try {
        const targetLinks = instanceOrigin === undefined ? links : createInstanceLinks(instanceOrigin)
        const url =
            permissions === undefined
                ? targetLinks.installation(parsedArgs.applicationId)
                : targetLinks.installation(parsedArgs.applicationId, { permissions })
        environment.output.write(`${outTheme.capabilities.color === "none" ? url : outTheme.cyan(url)}\n`)
        if (inspected !== undefined && outTheme.capabilities.isTTY && parsedArgs.rawFrom !== undefined) {
            let summaryText: string
            if (permissions !== undefined && permissions !== inspected.bits) {
                const inspection = permissionBits.inspect(permissions)
                const mergedNames = [...new Set([...inspected.permissions, ...inspection.names])]
                summaryText =
                    inspection.unknownBits !== 0n
                        ? [...mergedNames, `0x${inspection.unknownBits.toString(16)}`].join(", ")
                        : mergedNames.join(", ")
            } else {
                summaryText = inspected.permissions.join(", ")
            }
            const label = `Permissions (${basename(parsedArgs.rawFrom)}, ${inspected.source}): ${summaryText}`
            environment.output.write(`${outTheme.capabilities.color === "none" ? label : outTheme.muted(label)}\n`)
        }
        return 0
    } catch (error) {
        if (!(error instanceof HelperError)) throw error
        writeError(error.message, error.hint)
        return 1
    }
}
