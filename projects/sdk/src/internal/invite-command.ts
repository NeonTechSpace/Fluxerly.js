/**
 * Runs `fluxerly invite [applicationId] [--permissions <names-or-decimal>] [--from <bot-file>] [--instance <url>] [--check] [--json]`:
 * Builds a Fluxer bot installation URL offline using the SDK's own link and permission-bit helpers
 */

import { walkInviteSources } from "./invite-files.js"
import { permissionRequirement, permissionRequirements } from "./permission-requirements.js"
import { basename, resolve } from "node:path"
import { Permissions, type MemberEdit } from "../guilds.js"
import { createInstanceLinks, HelperError, links, permissionBits, type PermissionName } from "../helpers.js"
import { isHelpFlag, readOptionValue, splitOption } from "./cli-args.js"
import { countLabel, cliJson, createCliErrorWriter, createCliTheme, type CliStreamLike } from "./cli-theme.js"
import { maskText } from "./masking.js"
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
    readonly declared: readonly PermissionName[]
    readonly inferred: readonly PermissionName[]
    readonly missingFromDeclared: readonly PermissionName[]
    readonly optional: Readonly<Record<string, readonly PermissionName[]>>
    readonly reasons: Readonly<Partial<Record<PermissionName, readonly string[]>>>
    readonly warnings: readonly string[]
    readonly filesScanned: readonly string[]
    readonly ok: boolean
}

const starterDefaultPermissions: readonly PermissionName[] = ["ViewChannel", "SendMessages", "ReadMessageHistory"]

// Keep the unconditional rules in one place with the SDK's own missing-permission diagnostics.
const resources = new Set([
    "messages",
    "rest",
    ...Object.keys(permissionRequirements)
        .filter((name) => name.includes("."))
        .map((name) => name.split(".")[0]!),
])
const memberEditPermissions: Partial<Record<keyof MemberEdit, PermissionName>> = {
    nickname: "ManageNicknames",
    roleIds: "ManageRoles",
    muted: "MuteMembers",
    deafened: "DeafenMembers",
    channelId: "MoveMembers",
    communicationDisabledUntil: "ModerateMembers",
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

function identifier(token: SourceToken | undefined) {
    return token?.kind === "ident" ? token.value : undefined
}

function punct(token: SourceToken | undefined, value: string): boolean {
    return token?.kind === "punct" && token.value === value
}

function ident(token: SourceToken | undefined, value: string): boolean {
    return identifier(token) === value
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

function* items(tokens: readonly SourceToken[], opening: number) {
    let start = opening + 1
    while (start < tokens.length) {
        const end = itemEnd(tokens, start)
        if (end > start) yield start
        if (!punct(tokens[end], ",")) break
        start = end + 1
    }
}

type Warn = (message: string) => void

function typeOnlyBindings(tokens: readonly SourceToken[], index: number) {
    for (const i of items(tokens, index)) {
        if (!ident(tokens[i], "type") || !identifier(tokens[i + 1]) || ident(tokens[i + 1], "as")) return false
    }
    return true
}

/** Static imports and re-exports, excluding declarations erased by TypeScript */
function scanImport(tokens: readonly SourceToken[], start: number, addImport: (specifier: string) => void, warn: Warn) {
    const isImport = ident(tokens[start], "import")
    const first = tokens[start + 1]
    if (isImport && first?.kind === "string") return addImport(first.value)
    if ((isImport || ident(tokens[start], "require")) && punct(first, "(")) {
        const arg = tokens[start + 2]
        if (arg?.kind === "string" && (punct(tokens[start + 3], ")") || punct(tokens[start + 3], ",")))
            addImport(arg.value)
        else warn("A dynamic import could not be inspected")
        return
    }
    if (!isImport && !ident(tokens[start], "export")) return
    let index = start + 1
    if (isImport && first?.kind === "ident") {
        if (first.value === "type" && !ident(tokens[index + 1], "from")) return
        index++
        if (punct(tokens[index], ",")) index++
    }
    if (punct(tokens[index], "*")) index += ident(tokens[index + 1], "as") ? 3 : 1
    else if (punct(tokens[index], "{")) {
        const names = extractBalancedTokens(tokens, index, "{", "}")
        if (!names) return
        if (names.length && index === start + 1 && typeOnlyBindings(tokens, index)) return
        index += names.length + 2
    }
    const spec = tokens[index + 1]
    if (ident(tokens[index], "from") && spec?.kind === "string") addImport(spec.value)
}

/** Extract only permission lists, never display labels, role IDs or unrelated string literals */
function permissionList(tokens: readonly SourceToken[], start: number, warn: Warn) {
    const result = new Set<PermissionName>()
    if (!punct(tokens[start], "[")) {
        warn("A permission list is not a literal array")
        return result
    }
    for (const i of items(tokens, start)) {
        let token = tokens[i]
        let end = i + 1
        if (ident(token, "Permissions") && isMemberDot(tokens[i + 1])) {
            token = tokens[i + 2]
            end = i + 3
        }
        if (
            (token?.kind === "string" || (end === i + 3 && token?.kind === "ident")) &&
            Object.hasOwn(Permissions, token.value) &&
            (punct(tokens[end], ",") || punct(tokens[end], "]"))
        )
            result.add(token.value as PermissionName)
        else warn("A permission name could not be resolved")
    }
    return result
}

function keyName(token: SourceToken | undefined) {
    return token?.kind === "string" ? token.value : identifier(token)
}

function objectFields(tokens: readonly SourceToken[], start: number, warn: Warn) {
    const fields = new Map<string, number>()
    for (const i of items(tokens, start)) {
        const key = keyName(tokens[i])
        if (!key) {
            warn("A computed or spread property could not be inspected")
            continue
        }
        fields.set(key, punct(tokens[i + 1], ":") ? i + 2 : i)
    }
    return fields
}

interface ScanResult {
    capabilities: boolean
    readonly declared: Set<PermissionName>
    readonly guards: Set<PermissionName>
    readonly operations: Set<PermissionName>
    readonly optional: Map<string, Set<PermissionName>>
    readonly reasons: Map<PermissionName, Set<string>>
}

function record(result: ScanResult, permission: PermissionName, reason: string) {
    let reasons = result.reasons.get(permission)
    if (!reasons) result.reasons.set(permission, (reasons = new Set()))
    reasons.add(reason)
}

function manifestStart(tokens: readonly SourceToken[], index: number): number | undefined {
    const key = identifier(tokens[index])
    const value = index + 2
    if (key === "capabilities" && ident(tokens[index - 1], "const") && punct(tokens[index + 1], "=")) {
        if (punct(tokens[value], "[") || punct(tokens[value], "{")) return value
    }
    if (!punct(tokens[index + 1], "(")) return
    if (key === "defineCapabilities") return value
    if ((key !== "defineBot" && key !== "runBot") || !punct(tokens[value], "{")) return
    for (const i of items(tokens, value)) {
        if (keyName(tokens[i]) !== "capabilities" || !punct(tokens[i + 1], ":")) continue
        if (punct(tokens[i + 2], "[") || punct(tokens[i + 2], "{")) return i + 2
    }
}

function scanDeclarations(tokens: readonly SourceToken[], i: number, result: ScanResult, warn: Warn) {
    const key = identifier(tokens[i])
    const list = (start: number, target = result.declared) => {
        for (const permission of permissionList(tokens, start, warn)) {
            target.add(permission)
            record(result, permission, target === result.guards ? "Bot permission guard" : "Declared capability")
        }
    }
    if (key === "optionalBotPermissions" && ident(tokens[i - 1], "const") && ident(tokens[i - 2], "export")) {
        if (!punct(tokens[i + 1], "=") || !punct(tokens[i + 2], "{"))
            return warn("Optional permissions must be a literal object")
        for (const [setting, pos] of objectFields(tokens, i + 2, warn)) {
            if (!/^[A-Z_][A-Z_0-9]*$/.test(setting)) {
                warn("Invalid optional permission setting")
                continue
            }
            const values = permissionList(tokens, pos, warn)
            result.optional.set(setting, values)
            for (const permission of values) record(result, permission, "Optional for " + setting)
        }
        return
    }
    if (key === "requireBotPermissions" && punct(tokens[i + 1], "(")) return list(i + 2, result.guards)
    const start = manifestStart(tokens, i)
    if (start === undefined) return
    result.capabilities = true
    if (punct(tokens[start], "[")) return list(start)
    if (!punct(tokens[start], "{")) return warn("A capability manifest could not be inspected")
    for (const [name, value] of objectFields(tokens, start, warn)) {
        if (name === "basePermissions" || name === "permissions" || name === "channelPermissions") list(value)
        if (name !== "features") continue
        if (!punct(tokens[value], "{")) {
            warn("A capability feature could not be inspected")
            continue
        }
        for (const feature of objectFields(tokens, value, warn).values()) {
            if (!punct(tokens[feature], "{")) {
                warn("A capability feature could not be inspected")
                continue
            }
            for (const [field, pos] of objectFields(tokens, feature, warn)) {
                if (field === "permissions" || field === "channelPermissions") list(pos)
            }
        }
    }
}

type AddPermission = (permission: PermissionName) => void

/** Follow only the inline message builder's own method chain, skipping calls inside its arguments */
function scanBuilder(tokens: readonly SourceToken[], start: number, add: AddPermission): boolean {
    const construct = ident(tokens[start], "new")
    if (!construct && !(ident(tokens[start], "builders") && isMemberDot(tokens[start + 1]))) return false
    let method = start + (construct ? 1 : 2)
    if (!ident(tokens[method], construct ? "MessageBuilder" : "message")) return false
    while (punct(tokens[method + 1], "(")) {
        const name = identifier(tokens[method])
        if (name === "poll") add("SendPolls")
        if (name === "embed" || name === "addEmbeds") add("EmbedLinks")
        if (name === "attachment" || name === "addAttachments") add("AttachFiles")
        const args = extractBalancedTokens(tokens, method + 1, "(", ")")
        if (!args) return false
        const dot = method + args.length + 3
        if (!isMemberDot(tokens[dot])) return true
        method = dot + 1
    }
    return false
}

function sdkPath(name: string, aliases: ReadonlyMap<string, string>): string | undefined {
    return aliases.get(name) ?? (name === "client" || name === "bot" ? "client" : undefined)
}

function childPath(parent: string | undefined, name: string): string | undefined {
    if (name === "client") return "client"
    if (parent === "client" && resources.has(name)) return name
    if (parent && resources.has(parent)) return parent + "." + name
    return undefined
}

/** Follow simple immutable aliases and destructured client namespaces without executing a bot */
function scanAlias(tokens: readonly SourceToken[], index: number, aliases: Map<string, string>) {
    const destructured = extractBalancedTokens(tokens, index + 1, "{", "}")
    const equals = index + (destructured ? destructured.length + 3 : 2)
    if (!punct(tokens[equals], "=")) return
    const base = identifier(tokens[equals + 1])
    let path = base === "new" && ident(tokens[equals + 2], "Client") ? "client" : base && sdkPath(base, aliases)
    for (let i = equals + 2; isMemberDot(tokens[i]) && i < equals + 8; i += 2) {
        const property = identifier(tokens[i + 1])
        if (!property) return
        path = childPath(path, property)
        if (punct(tokens[i + 2], "(")) {
            path = undefined
            break
        }
    }
    const assign = (name: string | undefined, value: string | undefined) => {
        if (!name) return
        if (value) aliases.set(name, value)
        else aliases.delete(name)
    }
    if (!destructured) return assign(identifier(tokens[index + 1]), path)
    for (const i of items(tokens, index + 1)) {
        const name = keyName(tokens[i])
        if (!name) continue
        const local = punct(tokens[i + 1], ":") ? identifier(tokens[i + 2]) : name
        assign(local, childPath(path, name))
    }
}

function callName(tokens: readonly SourceToken[], i: number, aliases: Map<string, string>): string | undefined {
    const name = identifier(tokens[i])!
    if (!isMemberDot(tokens[i - 1])) {
        if (name === "reply" || name === "sendHelp" || name === "ask") return name
        return aliases.get(name)
    }
    const object = identifier(tokens[i - 2])
    if (!object) return undefined
    if ((object === "ctx" || object === "context") && (name === "reply" || name === "ask")) return name
    // A data store also has roles.delete and channels.delete. Only inspect a client's own methods.
    const resource = isMemberDot(tokens[i - 3])
        ? childPath(sdkPath(identifier(tokens[i - 4]) ?? "", aliases), object)
        : aliases.get(object)
    return resource && resources.has(resource) ? resource + "." + name : undefined
}

interface CallScan {
    readonly add: AddPermission
    readonly warn: Warn
    readonly constants: ReadonlyMap<string, number>
}

const conditionalWrites = new Set([
    "messages.delete",
    "invites.delete",
    "emojis.edit",
    "emojis.delete",
    "stickers.edit",
    "stickers.delete",
    "soundboard.edit",
    "soundboard.delete",
])
const payloadCalls = new Set([
    "reply",
    "ask",
    "messages.send",
    "messages.reply",
    "messages.ask",
    "messages.edit",
    "members.edit",
    "channels.create",
    "channels.edit",
    "threads.create",
    "threads.createPost",
    "stages.create",
])

/** The command context takes its input first. Resource methods take a target before the input */
function payloadStart(
    tokens: readonly SourceToken[],
    open: number,
    call: string,
    constants: ReadonlyMap<string, number>,
) {
    let pos = open + 1
    if (call.includes(".")) {
        const end = itemEnd(tokens, pos)
        if (!punct(tokens[end], ",")) return tokens.length
        pos = end + 1
    }
    const name = identifier(tokens[pos])
    if (name && (punct(tokens[pos + 1], ",") || punct(tokens[pos + 1], ")"))) return constants.get(name) ?? pos
    return pos
}

function scanNonObject(tokens: readonly SourceToken[], pos: number, call: string, { add, warn }: CallScan) {
    if (call.startsWith("messages.") || call === "reply" || call === "ask") {
        if (tokens[pos]?.kind === "string" || tokens[pos]?.kind === "template" || ident(tokens[pos], "help")) return
        if (scanBuilder(tokens, pos, add)) return
    }
    warn("The " + call + " payload could not be inspected")
}

function scanPayload(tokens: readonly SourceToken[], pos: number, call: string, scan: CallScan): void {
    if (!punct(tokens[pos], "{")) return scanNonObject(tokens, pos, call, scan)
    const { add, warn } = scan
    const fields = objectFields(tokens, pos, warn)
    if (call === "threads.createPost") {
        const first = fields.get("message")
        if (first === undefined) return warn("The first forum message could not be inspected")
        const value = scan.constants.get(identifier(tokens[first]) ?? "") ?? first
        return scanPayload(tokens, value, "messages.send", scan)
    }
    const has = (key: string, includeNull = false) => {
        const i = fields.get(key)
        return i !== undefined && !ident(tokens[i], "undefined") && (includeNull || !ident(tokens[i], "null"))
    }
    const nonempty = (key: string) => {
        const i = fields.get(key)
        return i !== undefined && has(key) && !(punct(tokens[i], "[") && punct(tokens[i + 1], "]"))
    }
    if (call === "members.edit") {
        for (const [field, permission] of Object.entries(memberEditPermissions)) if (has(field, true)) add(permission)
        // Moving to a voice channel checks Connect on arrival. Null and empty IDs only disconnect.
        if (has("channelId") && keyName(tokens[fields.get("channelId")!]) !== "") add("Connect")
    } else if (call === "channels.create" || call === "channels.edit") {
        // Clearing an existing channel's overwrites still changes access.
        if (call === "channels.create" ? nonempty("permissionOverwrites") : has("permissionOverwrites"))
            add("ManageRoles")
        if (call === "channels.edit" && has("rtcRegion", true)) add("UpdateRtcRegion")
    } else if (call === "stages.create") {
        if (has("sendStartNotification") && !ident(tokens[fields.get("sendStartNotification")!], "false"))
            add("MentionEveryone")
    } else if (call === "threads.create") {
        const type = fields.get("type")
        if (type !== undefined && ident(tokens[type + 2], "PrivateThread")) add("CreatePrivateThreads")
        else add("CreatePublicThreads")
    } else {
        if (nonempty("embeds")) add("EmbedLinks")
        if (nonempty("files") || nonempty("attachments")) add("AttachFiles")
        if (call !== "messages.edit" && has("poll")) add("SendPolls")
    }
}

function scanCall(tokens: readonly SourceToken[], open: number, call: string, scan: CallScan) {
    const [resource, method] = call.split(".")
    if (resource === "rest") return scan.warn("A raw REST call needs manual permission review")
    // Some writes need extra permissions only for other authors' content. Don't silently grant those.
    if (conditionalWrites.has(call)) {
        scan.warn("Check permissions for " + call + " when targeting another author's content")
        return
    }
    if (call === "members.addSelfRole" || call === "members.removeSelfRole") return
    const sends =
        call === "reply" ||
        call === "ask" ||
        call === "sendHelp" ||
        (resource === "messages" &&
            (method === "send" || method === "reply" || method === "ask" || method === "forward"))
    const operation = sends ? "send" : resource === "messages" && method !== "getOrFetch" ? method! : call
    for (const name of permissionRequirement(operation)?.permissions ?? []) {
        if (call !== "threads.create" || name !== "CreatePublicThreads") scan.add(name)
    }
    // Fluxer treats the message a reply names as unknown without this permission
    // (fluxer_api/src/api/channel/services/message/MessageSendService.ts:806-813 at dceea4e2)
    if (call === "reply" || call === "ask" || call === "messages.reply" || call === "messages.ask")
        scan.add("ReadMessageHistory")
    if (call === "messages.cleanup") scan.add("ManageMessages")
    if (call === "members.move") scan.add("Connect")
    if (payloadCalls.has(call)) scanPayload(tokens, payloadStart(tokens, open, call, scan.constants), call, scan)
}

function computedClient(tokens: readonly SourceToken[], i: number, aliases: ReadonlyMap<string, string>) {
    if (!punct(tokens[i + 1], "[") && !(isMemberDot(tokens[i + 1]) && punct(tokens[i + 2], "["))) return false
    const key = identifier(tokens[i])!
    if (key === "client" || aliases.has(key)) return true
    if (!resources.has(key) || !isMemberDot(tokens[i - 1])) return false
    const base = identifier(tokens[i - 2])
    return base === "client" || (base !== undefined && aliases.get(base) === "client")
}

// Keep malformed input out of the property scanner and bound nested walks of the same tokens.
function balanced(tokens: readonly SourceToken[]) {
    const close: string[] = []
    for (const token of tokens) {
        if (token.kind !== "punct") continue
        if (token.value === "(") close.push(")")
        else if (token.value === "{") close.push("}")
        else if (token.value === "[") close.push("]")
        else if (")]}".includes(token.value) && close.pop() !== token.value) return false
        if (close.length > 256) return false
    }
    return close.length === 0
}

function scanModule(
    tokens: readonly SourceToken[],
    result: ScanResult,
    context: {
        file: string
        warn: Warn
        addImport: (specifier: string) => void
    },
) {
    const { file, warn, addImport } = context
    if (!balanced(tokens)) return warn("Source has unbalanced delimiters or exceeds the nesting limit")
    const aliases = new Map<string, string>()
    const constants = new Map<string, number>()
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i]!
        if (token.kind !== "ident") continue
        if (
            !isMemberDot(tokens[i - 1]) &&
            (token.value === "import" || token.value === "export" || token.value === "require")
        )
            scanImport(tokens, i, addImport, warn)
        if (token.value === "const") {
            scanAlias(tokens, i, aliases)
            const name = identifier(tokens[i + 1])
            if (name && punct(tokens[i + 2], "=")) constants.set(name, i + 3)
        }
        scanDeclarations(tokens, i, result, warn)
        if (computedClient(tokens, i, aliases)) warn("A computed client property could not be inspected")
        const open = i + (isMemberDot(tokens[i + 1]) ? 2 : 1)
        if (!punct(tokens[open], "(")) continue
        const call = callName(tokens, i, aliases)
        if (!call) continue
        scanCall(tokens, open, call, {
            warn,
            constants,
            add: (permission) => {
                result.operations.add(permission)
                record(result, permission, file + " · " + call)
            },
        })
    }
}

/**
 * Inspect project-local JS/TS imports without running the bot. Declared permissions and guards take
 * precedence over estimates. A dynamic or unresolved reference can leave the estimate incomplete
 */
export function inspectBotPermissions(filePath: string, root?: string): InspectedBotPermissions | PermissionParseError {
    const result: ScanResult = {
        capabilities: false,
        declared: new Set(),
        guards: new Set(),
        operations: new Set(),
        optional: new Map(),
        reasons: new Map(),
    }
    const scanned = walkInviteSources(filePath, root, (source, file, warn, addImport) =>
        scanModule(tokenizeSource(source), result, { file, warn, addImport }),
    )
    if ("error" in scanned) return scanned
    const { filesScanned, warnings } = scanned
    const declared = new Set([...result.declared, ...result.guards])
    const optional = new Set([...result.optional.values()].flatMap((values) => [...values]))
    const inferred = [...result.operations].filter((permission) => !optional.has(permission))
    const source = result.capabilities ? "capabilities" : result.guards.size ? "guards" : "inferred"
    const missingFromDeclared =
        result.capabilities && !declared.has("Administrator") ? inferred.filter((name) => !declared.has(name)) : []
    if (missingFromDeclared.length)
        warnings.push("Missing from declared permissions: " + missingFromDeclared.join(", "))
    const selected = new Set<PermissionName>()
    if (source === "inferred") {
        for (const name of starterDefaultPermissions) {
            selected.add(name)
            record(result, name, "Base messaging access")
        }
    } else if (source === "guards" && inferred.includes("SendMessages")) {
        selected.add("ViewChannel")
        selected.add("SendMessages")
    }
    for (const name of declared) selected.add(name)
    if (source !== "capabilities") for (const name of inferred) selected.add(name)
    const permissions = [...selected]
    return {
        source,
        permissions,
        bits: permissionBits.from(permissions),
        ok: !warnings.length,
        declared: [...declared],
        inferred,
        missingFromDeclared,
        optional: Object.fromEntries([...result.optional].map(([key, values]) => [key, [...values]])),
        reasons: Object.fromEntries([...result.reasons].map(([name, reasons]) => [name, [...reasons]])),
        warnings,
        filesScanned,
    }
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

interface InviteArguments {
    readonly applicationId: string | undefined
    readonly json: boolean
    readonly check: boolean
    readonly rawPermissions: string | undefined
    readonly rawFrom: string | undefined
    readonly rawInstance: string | undefined
}

const missingValue = {
    "--permissions":
        "Missing value for --permissions. Pass comma-separated permission names such as ViewChannel,SendMessages or a decimal bitfield",
    "--from": "Missing bot file path for --from",
    "--instance": "Missing value for --instance. Pass an http or https origin URL such as https://chat.example.com",
}

function parseInviteArguments(args: readonly string[]): InviteArguments | "help" | { readonly error: string } {
    let applicationId: string | undefined
    const values = new Map<string, string>()
    const flags = new Set<string>()
    for (let index = 0; index < args.length; index++) {
        const arg = args[index] ?? ""
        if (isHelpFlag(arg)) return "help"
        const { flag, inlineValue } = splitOption(arg)
        if (flags.has(flag) || values.has(flag)) return { error: `The ${flag} option was passed more than once` }
        if (flag === "--json" || flag === "--check") {
            if (inlineValue !== undefined) return { error: `The ${flag} option does not take a value` }
            flags.add(flag)
        } else if (flag === "--permissions" || flag === "--from" || flag === "--instance") {
            const { value, nextIndex } = readOptionValue(args, index, inlineValue)
            if (
                value === undefined ||
                value.startsWith("-") ||
                (inlineValue !== undefined && !value) ||
                (flag === "--from" && !value.trim())
            )
                return { error: missingValue[flag] }
            values.set(flag, value)
            index = nextIndex
        } else if (arg.startsWith("-")) return { error: `Unknown option "${arg}" for invite` }
        else if (applicationId === undefined) applicationId = arg
        else return { error: `Unexpected argument "${arg}". Pass only one <applicationId>` }
    }
    const rawFrom = values.get("--from")
    if (flags.has("--check") && rawFrom === undefined) return { error: "The --check option requires --from <bot-file>" }
    if (applicationId === undefined && (rawFrom === undefined || flags.size === 0))
        return { error: "Missing required <applicationId> argument" }
    return {
        applicationId,
        json: flags.has("--json"),
        check: flags.has("--check"),
        rawFrom,
        rawPermissions: values.get("--permissions"),
        rawInstance: values.get("--instance"),
    }
}

function inviteSummary(
    environment: InviteEnvironment,
    inspected: InspectedBotPermissions | undefined,
    names: number,
    { failed, hasUrl }: { failed: boolean; hasUrl: boolean },
) {
    if (!inspected && environment.output.isTTY)
        environment.output.write(
            `Invite ready   ${countLabel(names, "named permission")}\nReview the permissions before sharing the URL\n`,
        )
    if (inspected && (environment.output.isTTY || !hasUrl || failed)) {
        const stream = failed ? environment.errorOutput : environment.output
        stream.write(
            `Permission check ${inspected.ok ? "passed" : "incomplete"}   ${countLabel(names, "permission")}, ${countLabel(inspected.warnings.length, "warning")}\n`,
        )
        stream.write(
            `${maskText(inspected.warnings[0] ?? "Review the requested permissions before sharing the invite")}\n`,
        )
    }
    if (inspected) {
        for (const warning of inspected.warnings.slice(failed ? 1 : 0))
            environment.errorOutput.write(`Permission check: ${maskText(warning)}\n`)
    }
}

function printInvite(
    environment: InviteEnvironment,
    parsedArgs: InviteArguments,
    { url, inspected, bits }: { url: string | null; inspected: InspectedBotPermissions | undefined; bits: bigint },
): 0 | 1 {
    const outTheme = createCliTheme(environment.output, { env: environment.env, platform: environment.platform })
    const ok = inspected?.ok ?? true
    const failed = parsedArgs.check && !ok

    const inspection = permissionBits.inspect(bits)
    const names = [...new Set([...(inspected?.permissions ?? []), ...inspection.names])]
    if (parsedArgs.json) {
        environment.output.write(
            cliJson(
                {
                    schemaVersion: 1,
                    ...(inspected ?? {
                        source: "manual",
                        declared: [],
                        inferred: [],
                        missingFromDeclared: [],
                        optional: {},
                        reasons: {},
                        filesScanned: [],
                        warnings: [],
                    }),
                    ok,
                    bits: String(bits),
                    permissions: names,
                    url: failed ? null : url,
                },
                failed ? (inspected?.warnings[0] ?? "Permission check failed") : undefined,
                2,
            ),
        )
        return failed ? 1 : 0
    }
    inviteSummary(environment, inspected, names.length, { failed, hasUrl: url !== null })
    if (failed) return 1
    if (url !== null) environment.output.write(`${url}\n`)
    if (inspected !== undefined && (url === null || outTheme.capabilities.isTTY) && parsedArgs.rawFrom !== undefined) {
        const summaryText =
            inspection.unknownBits !== 0n
                ? [...names, `0x${inspection.unknownBits.toString(16)}`].join(", ")
                : names.join(", ")
        const label = `Permissions (${basename(parsedArgs.rawFrom)}, ${inspected.source}): ${summaryText}`
        environment.output.write(`${outTheme.capabilities.color === "none" ? label : outTheme.muted(label)}\n`)
        for (const [setting, optional] of Object.entries(inspected.optional)) {
            const extra = optional.filter((name) => !names.includes(name))
            if (extra.length)
                environment.output.write(`Optional for ${setting}: Add --permissions ${extra.join(",")}\n`)
        }
    }
    return 0
}

/** Run `fluxerly invite` and return its exit code, "help" for help flags, or "usage" */
export function runInvite(args: readonly string[], environment: InviteEnvironment): 0 | 1 | "usage" | "help" {
    const printError = createCliErrorWriter(environment.errorOutput, {
        env: environment.env,
        platform: environment.platform,
    })
    const writeError = (error: string, hint?: string) => {
        if (args.includes("--json")) environment.output.write(cliJson({ hint }, error))
        else printError(error, hint)
    }

    const parsedArgs = parseInviteArguments(args)
    if (parsedArgs === "help") return "help"
    if ("error" in parsedArgs) {
        writeError(parsedArgs.error)
        return args.includes("--json") ? 1 : "usage"
    }

    let permissions: bigint | undefined
    let inspected: InspectedBotPermissions | undefined
    if (parsedArgs.rawFrom !== undefined) {
        const targetFile = resolve(environment.project ?? process.cwd(), parsedArgs.rawFrom)
        const result = inspectBotPermissions(targetFile, environment.project)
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
            parsedArgs.applicationId === undefined
                ? null
                : permissions === undefined
                  ? targetLinks.installation(parsedArgs.applicationId)
                  : targetLinks.installation(parsedArgs.applicationId, { permissions })
        return printInvite(environment, parsedArgs, { url, inspected, bits: permissions ?? 0n })
    } catch (error) {
        if (!(error instanceof HelperError)) throw error
        writeError(error.message, error.hint)
        return 1
    }
}
