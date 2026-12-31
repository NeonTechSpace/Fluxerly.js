/**
 * Runs `fluxerly doctor [--dir <folder>] [--json] [--strict] [--offline | --launch]`: A project verifier for
 * Fluxerly bots. Checks Node.js version, ESM module setup, installed SDK/TypeScript/Effect versions, tsconfig.json,
 * static imports, agent instructions, .gitignore protection and .env key presence and permissions without exposing
 * secret values or contacting Fluxer
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { checkCopilotInstructions, checkAgentsSection, checkCursorRule, checkSkillFile } from "./agents-section.js"
import { directoryFlag, quoteFolder, isHelpFlag, readOptionValue, splitOption } from "./cli-args.js"
import { readCliFile } from "./cli-files.js"
import { crashAge, recentCrash } from "./crash-files.js"
import { maskText } from "./masking.js"
import { resolveEntryFile } from "./cli-entry.js"
import { walkInviteSources } from "./invite-files.js"
import {
    countLabel,
    cliJson,
    wrapCliText,
    createCliErrorWriter,
    createCliTheme,
    type CliStreamLike,
} from "./cli-theme.js"
import { pinnedFluxerCommit } from "./fluxer-pin.js"
import { isSupportedNodeVersion, nodeEngineRange } from "./node-support.js"

export type DoctorStatus = "pass" | "warn" | "fail"

export interface DoctorCheck {
    readonly id: string
    readonly status: DoctorStatus
    readonly message: string
    readonly fix?: string
}

export interface DoctorReport {
    readonly ok: boolean
    readonly checks: readonly DoctorCheck[]
}

export interface DoctorSummary {
    readonly pass: number
    readonly warn: number
    readonly fail: number
}

export interface DoctorVersions {
    readonly cli: string | null
    readonly installedSdk: string | null
    readonly node: string
    readonly pinnedFluxerCommit: string
}

export interface DoctorJsonReport extends DoctorReport {
    readonly mode: "default" | "offline" | "launch"
    readonly strict: boolean
    readonly schemaVersion: 1
    readonly summary: DoctorSummary
    readonly versions: DoctorVersions
}

export interface ProjectFacts {
    readonly cliVersion: string | undefined
    readonly cliFluxerCommit: string
    readonly installedSdkVersion: string | undefined
    readonly installedSdkFluxerCommit: string | undefined
    readonly installedSdkPath: string | undefined
    readonly installedSdkSourcePath: string | undefined
    readonly installedAgentsGuidePath: string | undefined
    readonly installedEffectVersion: string | undefined
    readonly installedTypeScriptVersion: string | undefined
    readonly installedTypesNodeVersion: string | undefined
    readonly packageManager: "pnpm" | "bun" | "npm"
    readonly hasTsConfig: boolean
    readonly doctor: DoctorReport
}

export interface DoctorInspectOptions {
    readonly mode?: "offline" | "launch"
    readonly readEnvFile?: boolean
    readonly cwd?: string
    readonly dir?: string
    readonly entry?: string
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly platform?: NodeJS.Platform
}

export interface DoctorEnvironment {
    readonly project: string
    readonly packageRoot: string
    readonly nodeVersion?: string
    readonly output: NodeJS.WritableStream & CliStreamLike
    readonly errorOutput: NodeJS.WritableStream & CliStreamLike
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly platform?: NodeJS.Platform
    readonly homedir?: string
}

interface SemverVersion {
    readonly major: number
    readonly minor: number
    readonly patch: number
    readonly hasMinor: boolean
    readonly hasPatch: boolean
    readonly prerelease: string | undefined
}

interface SemverTriple {
    readonly major: number
    readonly minor: number
    readonly patch: number
}

const defaultEffectPeerRange = "^4.1.2"
const defaultEffectPeerFloor: SemverTriple = { major: 4, minor: 1, patch: 2 }

function compareSemver(left: SemverTriple, right: SemverTriple): number {
    if (left.major !== right.major) return left.major - right.major
    if (left.minor !== right.minor) return left.minor - right.minor
    return left.patch - right.patch
}

function parseSemverPart(raw: string): SemverVersion | undefined {
    const match = /^v?(\d+)(?:\.(\d+|x|X|\*))?(?:\.(\d+|x|X|\*))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
        raw.trim(),
    )
    if (!match) return undefined
    const major = Number(match[1])
    const rawMinor = match[2]
    const rawPatch = match[3]
    const hasMinor = rawMinor !== undefined && /^\d+$/.test(rawMinor)
    const hasPatch = rawPatch !== undefined && /^\d+$/.test(rawPatch)
    const minor = hasMinor ? Number(rawMinor) : 0
    const patch = hasPatch ? Number(rawPatch) : 0
    if (!Number.isInteger(major) || !Number.isInteger(minor) || !Number.isInteger(patch)) return undefined
    return { major, minor, patch, hasMinor, hasPatch, prerelease: match[4] }
}

function parseConcreteSemver(raw: string): SemverVersion | undefined {
    const parsed = parseSemverPart(raw)
    if (!parsed || !parsed.hasMinor || !parsed.hasPatch) return undefined
    return parsed
}

function normalizeSpecifierRange(raw: string): string | undefined {
    const trimmed = raw.trim()
    if (!trimmed) return "*"
    if (/^(?:workspace|catalog|file|link|portal|patch|git|git\+|https?|github):/i.test(trimmed)) return undefined
    if (/^(?:latest|next|canary|beta|alpha)$/i.test(trimmed)) return undefined
    if (trimmed.startsWith("npm:")) {
        const atIndex = trimmed.lastIndexOf("@")
        if (atIndex <= 4) return undefined
        return normalizeSpecifierRange(trimmed.slice(atIndex + 1))
    }
    return trimmed
}

function parsePeerFloor(peerRange: string): SemverTriple {
    const cleaned = peerRange.trim().replace(/^[v^~>=<\s]+/, "")
    const parsed = parseSemverPart(cleaned.split(/\s+/)[0] ?? "")
    if (!parsed) return defaultEffectPeerFloor
    return { major: parsed.major, minor: parsed.minor, patch: parsed.patch }
}

function splitComparatorTokens(branch: string): readonly string[] {
    const spaced = branch.trim().replace(/(<=|>=|<|>|=|\^|~)\s+/g, "$1")
    return spaced.split(/\s+/).filter(Boolean)
}

function parseComparatorToken(
    token: string,
): { readonly operator: string; readonly version: SemverVersion } | undefined {
    const match = /^(<=|>=|<|>|=|\^|~)?(.+)$/.exec(token.trim())
    if (!match) return undefined
    const version = parseSemverPart(match[2] ?? "")
    if (!version) return undefined
    return { operator: match[1] ?? "", version }
}

interface SemverBounds {
    readonly lower: SemverTriple | undefined
    readonly upper: SemverTriple | undefined
    readonly hasPrerelease: boolean
    readonly parsedAny: boolean
}

function nextExclusiveUpper(version: SemverVersion): SemverTriple {
    if (version.hasPatch) return { major: version.major, minor: version.minor, patch: version.patch + 1 }
    if (version.hasMinor) return { major: version.major, minor: version.minor + 1, patch: 0 }
    return { major: version.major + 1, minor: 0, patch: 0 }
}

function comparatorBounds(
    operator: string,
    version: SemverVersion,
): { readonly lower: SemverTriple | undefined; readonly upper: SemverTriple | undefined } {
    const triple: SemverTriple = { major: version.major, minor: version.minor, patch: version.patch }
    if (operator === "<") return { lower: undefined, upper: triple }
    if (operator === "<=") return { lower: undefined, upper: nextExclusiveUpper(version) }
    if (operator === ">=") return { lower: triple, upper: undefined }
    if (operator === ">") return { lower: nextExclusiveUpper(version), upper: undefined }
    if (operator === "^") {
        const upper: SemverTriple =
            version.major > 0
                ? { major: version.major + 1, minor: 0, patch: 0 }
                : version.hasMinor && version.minor > 0
                  ? { major: 0, minor: version.minor + 1, patch: 0 }
                  : version.hasPatch
                    ? { major: 0, minor: 0, patch: version.patch + 1 }
                    : version.hasMinor
                      ? { major: 0, minor: 1, patch: 0 }
                      : { major: 1, minor: 0, patch: 0 }
        return { lower: triple, upper }
    }
    if (operator === "~") {
        const upper: SemverTriple = version.hasMinor
            ? { major: version.major, minor: version.minor + 1, patch: 0 }
            : { major: version.major + 1, minor: 0, patch: 0 }
        return { lower: triple, upper }
    }
    return { lower: triple, upper: nextExclusiveUpper(version) }
}

const zeroSemver: SemverTriple = { major: 0, minor: 0, patch: 0 }

function isWildcardPart(part: string): boolean {
    return /^(?:\*|x|X)(?:\.(?:\*|x|X)){0,2}$/.test(part.trim())
}

function computeBranchBounds(branch: string): SemverBounds {
    const hyphen = branch.split(/\s+-\s+/)
    if (hyphen.length === 2) {
        const lowWild = isWildcardPart(hyphen[0]!)
        const highWild = isWildcardPart(hyphen[1]!)
        const low = lowWild ? undefined : parseSemverPart(hyphen[0]!)
        const high = highWild ? undefined : parseSemverPart(hyphen[1]!)
        return {
            lower: low ? comparatorBounds(">=", low).lower : lowWild ? zeroSemver : undefined,
            upper: high ? comparatorBounds("<=", high).upper : undefined,
            hasPrerelease: low?.prerelease !== undefined || high?.prerelease !== undefined,
            parsedAny: low !== undefined || high !== undefined || lowWild || highWild,
        }
    }
    let lower: SemverTriple | undefined
    let upper: SemverTriple | undefined
    let hasPrerelease = false
    let parsedAny = false
    for (const token of splitComparatorTokens(branch)) {
        const wildcard = /^(<=|>=|<|>|=|\^|~)?(?:\*|x|X)(?:\.(?:\*|x|X)){0,2}$/.exec(token)
        if (wildcard) {
            parsedAny = true
            const operator = wildcard[1] ?? ""
            lower = lower === undefined || compareSemver(zeroSemver, lower) > 0 ? zeroSemver : lower
            if (operator === "<" || operator === ">") upper = zeroSemver
            continue
        }
        const parsed = parseComparatorToken(token)
        if (!parsed) continue
        parsedAny = true
        if (parsed.version.prerelease !== undefined && !(parsed.operator === "<" && parsed.version.prerelease === "0"))
            hasPrerelease = true
        const bounds = comparatorBounds(parsed.operator, parsed.version)
        if (bounds.lower !== undefined) {
            lower = lower === undefined || compareSemver(bounds.lower, lower) > 0 ? bounds.lower : lower
        }
        if (bounds.upper !== undefined) {
            upper = upper === undefined || compareSemver(bounds.upper, upper) < 0 ? bounds.upper : upper
        }
    }
    return { lower, upper, hasPrerelease, parsedAny }
}

/** Compare only concrete versions and understood ranges. Tags, URLs and workspace aliases are not ranges */
function declaredVersionCheck(id: string, label: string, actual: string, declared: string): DoctorCheck | undefined {
    const version = parseConcreteSemver(actual)
    const range = normalizeSpecifierRange(declared)
    if (!version || !range) return undefined
    const alternatives = range.split("||").map((branch) => branch.trim())
    let matches = false
    for (const branch of alternatives) {
        const exact = parseConcreteSemver(branch.replace(/^=\s*/, ""))
        if (exact) {
            matches ||= compareSemver(version, exact) === 0 && version.prerelease === exact.prerelease
            continue
        }
        const tokens = splitComparatorTokens(branch.replace(/\s+-\s+/, " "))
        if (!tokens.length || tokens.some((token) => !isWildcardPart(token) && !parseComparatorToken(token)))
            return undefined
        const { lower, upper, hasPrerelease } = computeBranchBounds(branch)
        if (hasPrerelease) return undefined
        matches ||=
            !version.prerelease &&
            (!lower || compareSemver(version, lower) >= 0) &&
            (!upper || compareSemver(version, upper) < 0)
    }
    return {
        id,
        status: matches ? "pass" : "fail",
        message: `${label} ${actual} ${matches ? "matches" : "does not match"} ${declared} in package.json`,
        ...(matches
            ? {}
            : {
                  fix:
                      id === "node-engine"
                          ? "Use a Node.js release allowed by the project and the SDK"
                          : "Install the SDK version declared in package.json",
              }),
    }
}

const minimumTypeScriptVersion: SemverTriple = { major: 7, minor: 0, patch: 0 }

function checkTypeScriptRange(
    rawRange: string,
): { readonly ok: true } | { readonly ok: false; readonly major?: number } {
    const normalized = normalizeSpecifierRange(rawRange)
    if (!normalized) return { ok: true }
    for (const rawBranch of normalized.split("||")) {
        const branch = rawBranch.trim() || "*"
        const { lower, upper, parsedAny } = computeBranchBounds(branch)
        if (!parsedAny) continue
        if (lower === undefined) {
            if (upper !== undefined && compareSemver(upper, minimumTypeScriptVersion) <= 0) {
                const maxMajor = upper.minor === 0 && upper.patch === 0 ? Math.max(0, upper.major - 1) : upper.major
                return { ok: false, major: maxMajor }
            }
            return { ok: false }
        }
        if (compareSemver(lower, minimumTypeScriptVersion) < 0) return { ok: false, major: lower.major }
        if (upper !== undefined && compareSemver(lower, upper) >= 0) return { ok: false }
    }
    return { ok: true }
}

type EffectCompatibilityFailure = "prerelease" | "major" | "below-floor"

function checkEffectRange(
    rawRange: string,
    floor: SemverTriple,
): { readonly ok: true } | { readonly ok: false; readonly reason: EffectCompatibilityFailure } {
    const normalized = normalizeSpecifierRange(rawRange)
    if (!normalized) return { ok: true }
    const ceiling: SemverTriple = { major: floor.major + 1, minor: 0, patch: 0 }
    for (const rawBranch of normalized.split("||")) {
        const branch = rawBranch.trim() || "*"
        const { lower, upper, hasPrerelease, parsedAny } = computeBranchBounds(branch)
        if (!parsedAny) continue
        if (hasPrerelease) return { ok: false, reason: "prerelease" }
        if (upper === undefined || compareSemver(upper, ceiling) > 0) return { ok: false, reason: "major" }
        if (lower === undefined || lower.major !== floor.major) return { ok: false, reason: "major" }
        if (compareSemver(lower, floor) < 0) return { ok: false, reason: "below-floor" }
        if (compareSemver(lower, upper) >= 0)
            return { ok: false, reason: upper.major < floor.major ? "major" : "below-floor" }
    }
    return { ok: true }
}

function checkInstalledEffectVersion(
    version: string,
    floor: SemverTriple,
): { readonly ok: true } | { readonly ok: false; readonly reason: EffectCompatibilityFailure } {
    const parsed = parseConcreteSemver(version)
    if (!parsed) return { ok: true }
    if (parsed.prerelease !== undefined) return { ok: false, reason: "prerelease" }
    if (parsed.major !== floor.major) return { ok: false, reason: "major" }
    if (compareSemver(parsed, floor) < 0) return { ok: false, reason: "below-floor" }
    return { ok: true }
}

function readJson(path: string): Record<string, unknown> | undefined {
    try {
        const parsed: unknown = JSON.parse(readFileSync(path, "utf8"))
        return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : undefined
    } catch {
        // allow-silent: Doctor reports unreadable or malformed JSON through its own structured check
        return undefined
    }
}

function stripJsoncComments(raw: string): string | undefined {
    let output = ""
    let inString = false
    let escaped = false
    for (let index = 0; index < raw.length; index += 1) {
        const ch = raw[index]!
        const next = raw[index + 1]
        if (inString) {
            output += ch
            if (escaped) escaped = false
            else if (ch === "\\") escaped = true
            else if (ch === '"') inString = false
            continue
        }
        if (ch === '"') {
            inString = true
            output += ch
            continue
        }
        if (ch === "/" && next === "/") {
            index += 2
            while (index < raw.length && raw[index] !== "\n" && raw[index] !== "\r") index += 1
            if (index < raw.length) output += raw[index]!
            continue
        }
        if (ch === "/" && next === "*") {
            index += 2
            let closed = false
            while (index < raw.length) {
                if (raw[index] === "*" && raw[index + 1] === "/") {
                    index += 1
                    closed = true
                    break
                }
                index += 1
            }
            if (!closed) return undefined
            output += " "
            continue
        }
        output += ch
    }
    return output
}

function stripJsoncTrailingCommas(text: string): string {
    let output = ""
    let inString = false
    let escaped = false
    for (let index = 0; index < text.length; index += 1) {
        const ch = text[index]!
        if (inString) {
            output += ch
            if (escaped) escaped = false
            else if (ch === "\\") escaped = true
            else if (ch === '"') inString = false
            continue
        }
        if (ch === '"') {
            inString = true
            output += ch
            continue
        }
        if (ch === ",") {
            let lookahead = index + 1
            while (lookahead < text.length && /\s/.test(text[lookahead]!)) lookahead += 1
            const following = text[lookahead]
            if (following === "}" || following === "]") continue
        }
        output += ch
    }
    return output
}

/** Parse JSON with // or /* comments and trailing commas (used by tsconfig.json) without altering string contents */
export function readJsonc(path: string): Record<string, unknown> | undefined {
    try {
        const raw = readFileSync(path, "utf8").replace(/^\uFEFF/, "")
        const withoutComments = stripJsoncComments(raw)
        if (withoutComments === undefined) return undefined
        const withoutTrailingCommas = stripJsoncTrailingCommas(withoutComments)
        const parsed: unknown = JSON.parse(withoutTrailingCommas)
        return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : undefined
    } catch {
        // allow-silent: Doctor reports malformed tsconfig.json through its own check
        return undefined
    }
}

/** Resolve an installed package folder by walking `project` and its ancestor `node_modules` directories */
function findInstalledPackageDir(project: string, packageName: string): string | undefined {
    const segments = packageName.split("/")
    let current = resolve(project)
    for (;;) {
        const candidate = join(current, "node_modules", ...segments)
        if (existsSync(join(candidate, "package.json"))) return candidate
        const parent = dirname(current)
        if (parent === current) return undefined
        current = parent
    }
}

function installedPackageVersion(project: string, packageName: string): string | undefined {
    const packageDir = findInstalledPackageDir(project, packageName)
    if (!packageDir) return undefined
    const manifest = readJson(join(packageDir, "package.json"))
    return typeof manifest?.version === "string" ? manifest.version : undefined
}

function isWorkspaceRootDir(dir: string): boolean {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return true
    const manifest = readJson(join(dir, "package.json"))
    return manifest?.workspaces !== undefined
}

function hasGitMarker(dir: string): boolean {
    return existsSync(join(dir, ".git"))
}

/**
 * Locate the nearest ancestor workspace root (pnpm-workspace.yaml or package.json with workspaces)
 * or git repository root (.git), returning undefined for standalone projects
 */
export function findWorkspaceRoot(project: string): string | undefined {
    const start = resolve(project)
    if (hasGitMarker(start)) return undefined
    let current = dirname(start)
    for (;;) {
        if (isWorkspaceRootDir(current) || hasGitMarker(current)) return current
        const parent = dirname(current)
        if (parent === current) return undefined
        current = parent
    }
}

/** Walk ancestor directories up to the repository root (.git) or workspace root in nearest-first order */
function findRepoOrWorkspaceAncestors(project: string): readonly string[] {
    const start = resolve(project)
    if (hasGitMarker(start)) return []
    const ancestors: string[] = []
    let workspaceIdx = -1
    let gitIdx = -1
    let current = dirname(start)
    for (;;) {
        ancestors.push(current)
        if (workspaceIdx === -1 && isWorkspaceRootDir(current)) workspaceIdx = ancestors.length - 1
        if (hasGitMarker(current)) {
            gitIdx = ancestors.length - 1
            break
        }
        const parent = dirname(current)
        if (parent === current) break
        current = parent
    }
    const stopIdx = gitIdx !== -1 ? gitIdx : workspaceIdx
    return stopIdx === -1 ? [] : ancestors.slice(0, stopIdx + 1)
}

/** Unique ancestor workspace and repository root directories in nearest-first order */
function findWorkspaceCheckRoots(project: string): readonly string[] {
    const ancestors = findRepoOrWorkspaceAncestors(project)
    if (ancestors.length === 0) return []
    const roots: string[] = []
    for (const dir of ancestors) {
        if (isWorkspaceRootDir(dir) || hasGitMarker(dir)) roots.push(dir)
    }
    return roots
}

function hasWorkspaceNodeModules(project: string): boolean {
    const start = resolve(project)
    if (hasGitMarker(start)) return false
    let current = dirname(start)
    for (;;) {
        if (isWorkspaceRootDir(current) && existsSync(join(current, "node_modules"))) return true
        if (hasGitMarker(current)) return false
        const parent = dirname(current)
        if (parent === current) return false
        current = parent
    }
}

function detectPackageManager(project: string): "pnpm" | "bun" | "npm" {
    let current = resolve(project)
    for (;;) {
        if (existsSync(join(current, "pnpm-lock.yaml"))) return "pnpm"
        if (existsSync(join(current, "bun.lock")) || existsSync(join(current, "bun.lockb"))) return "bun"
        if (existsSync(join(current, "package-lock.json"))) return "npm"
        const parent = dirname(current)
        if (parent === current) return "npm"
        current = parent
    }
}

function localCliPrefix(project: string): string {
    const pm = detectPackageManager(project)
    if (pm === "pnpm") return "pnpm exec fluxerly"
    if (pm === "bun") return "bunx --no-install fluxerly"
    return "npx --no fluxerly"
}

/** Look up a declared dependency range across dependencies, devDependencies and peerDependencies */
export function dependencyRange(manifest: Record<string, unknown>, name: string): string | undefined {
    for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
        const group = manifest[field]
        if (typeof group === "object" && group !== null && !Array.isArray(group)) {
            const value = (group as Record<string, unknown>)[name]
            if (typeof value === "string") return value
        }
    }
    return undefined
}

function resolveEffectPeerRange(
    installedSdkManifest: Record<string, unknown> | undefined,
    cliSdkManifest: Record<string, unknown> | undefined,
): string {
    for (const manifest of [installedSdkManifest, cliSdkManifest]) {
        const peers = manifest?.peerDependencies
        if (typeof peers === "object" && peers !== null && !Array.isArray(peers)) {
            const value = (peers as Record<string, unknown>).effect
            if (typeof value === "string" && value.trim().length > 0) return value.trim()
        }
    }
    return defaultEffectPeerRange
}

function hasTypeScriptSources(project: string, sourceFiles: readonly string[]): boolean {
    if (existsSync(join(project, "tsconfig.json"))) return true
    if (sourceFiles.some((file) => /\.(?:[cm]?ts)$/.test(file) && !/\.d\.(?:[cm]?ts)$/.test(file))) return true
    const srcDir = join(project, "src")
    if (!existsSync(srcDir)) return false
    try {
        return readdirSync(srcDir).some((name) => /\.(?:[cm]?ts)$/.test(name) && !/\.d\.(?:[cm]?ts)$/.test(name))
    } catch {
        // allow-silent: Unreadable src folder is skipped during best-effort TypeScript detection
        return false
    }
}

function parseDotEnvValue(raw: string): string {
    const trimmed = raw.trim()
    if (trimmed.length === 0) return ""
    const quote = trimmed[0]
    if (quote === '"' || quote === "'" || quote === "`") {
        let out = ""
        let escaped = false
        for (let index = 1; index < trimmed.length; index += 1) {
            const ch = trimmed[index]!
            if (quote === '"' && escaped) {
                out += ch
                escaped = false
                continue
            }
            if (quote === '"' && ch === "\\") {
                escaped = true
                continue
            }
            if (ch === quote) return out.trim()
            out += ch
        }
        return out.trim()
    }
    const hashIndex = trimmed.indexOf("#")
    const withoutComment = hashIndex === -1 ? trimmed : trimmed.slice(0, hashIndex)
    return withoutComment.trim()
}

function hasControlCharacters(value: string): boolean {
    for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index)
        if (code <= 0x1f || code === 0x7f) return true
    }
    return false
}

/** Shared validation for trimmed raw tokens from the shell and project settings */
export function tokenState(value: string): "empty" | "scheme" | "control" | "set" {
    if (!value) return "empty"
    if (/^(?:bot|bearer)\s+/i.test(value)) return "scheme"
    return hasControlCharacters(value) ? "control" : "set"
}

export type DotEnvTokenResult =
    | { readonly state: "missing" | "unreadable" | "empty" | "scheme" | "control" }
    | { readonly state: "set"; readonly value: string }

/** Parse FLUXER_BOT_TOKEN from `<project>/.env` using last-wins semantics without throwing */
export function readDotEnvToken(project: string): DotEnvTokenResult {
    const envPath = join(project, ".env")
    if (!existsSync(envPath)) return { state: "missing" }
    let text: string
    try {
        text = readFileSync(envPath, "utf8")
    } catch {
        // allow-silent: Unreadable .env is reported through structured doctor or verify output instead of crashing
        return { state: "unreadable" }
    }
    let lastValue: string | undefined
    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim()
        if (!line || line.startsWith("#")) continue
        const match = /^(?:export\s+)?FLUXER_BOT_TOKEN\s*=\s*(.*)$/.exec(line)
        if (!match) continue
        lastValue = parseDotEnvValue(match[1] ?? "")
    }
    const value = lastValue ?? ""
    const state = tokenState(value)
    return state === "set" ? { state, value } : { state }
}

// Starter templates use blank assignments for required settings, comments for optional ones.
// Only report setting names. In particular, never put a token or a user-supplied ID into a diagnostic.
function launchSettings(project: string, env: Readonly<Record<string, string | undefined>>): DoctorCheck[] {
    const required = new Set(["FLUXER_BOT_TOKEN"])
    const settings = new Map<string, string>()
    for (const file of [".env.example", ".env"]) {
        const path = join(project, file)
        if (!existsSync(path)) continue
        let text: string
        try {
            text = readFileSync(path, "utf8")
        } catch {
            // allow-silent: Report the filename without including the file contents or the OS error
            return [{ id: "launch-settings", status: "fail", message: `Cannot read ${file} for launch checks` }]
        }
        for (const line of text.split(/\r?\n/)) {
            const entry = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z_0-9]*)\s*=\s*(.*)$/.exec(line)
            if (!entry) continue
            const key = entry[1]!
            const value = parseDotEnvValue(entry[2]!)
            if (file === ".env") settings.set(key, value)
            else if (!value) required.add(key)
        }
    }
    const checks: DoctorCheck[] = []
    for (const key of required) {
        const value = (env[key] ?? settings.get(key))?.trim()
        const id = key === "FLUXER_BOT_TOKEN" ? "env-token" : `launch-${key}`
        const state = key === "FLUXER_BOT_TOKEN" ? tokenState(value ?? "") : undefined
        if (!value) checks.push({ id, status: "fail", message: `Set ${key} before starting the bot` })
        else if (state === "control")
            checks.push({
                id,
                status: "fail",
                message: "Remove line breaks or control characters from FLUXER_BOT_TOKEN",
            })
        else if (state === "scheme")
            checks.push({ id, status: "fail", message: "Use the raw FLUXER_BOT_TOKEN without an authorization prefix" })
        else if (key.endsWith("_ID") && !/^[1-9]\d*$/.test(value))
            checks.push({ id, status: "fail", message: `Set ${key} to a positive decimal ID` })
        else checks.push({ id, status: "pass", message: `${key} is set` })
    }
    return checks
}

function checkEnvPermissions(project: string, platform: NodeJS.Platform, dir?: string): DoctorCheck | undefined {
    if (platform === "win32") return undefined
    const envPath = join(project, ".env")
    if (!existsSync(envPath)) return undefined
    try {
        const stats = statSync(envPath)
        if (!stats.isFile() || (stats.mode & 0o077) === 0) return undefined
        const modeOctal = `0${(stats.mode & 0o777).toString(8).padStart(3, "0")}`
        return {
            id: "env-permissions",
            status: "warn",
            message: `The .env file permissions (${modeOctal}) allow group or other users to read it`,
            fix: `Run chmod 600 ${quoteFolder(join(dir ?? ".", ".env"), platform)} so only the owner can read bot secrets`,
        }
    } catch {
        // allow-silent: Unreadable .env metadata is handled by the env-token check
        return undefined
    }
}

function checkEnvToken(project: string, options: DoctorInspectOptions | undefined): readonly DoctorCheck[] {
    const checks: DoctorCheck[] = []
    const platform = options?.platform ?? process.platform
    const envPath = join(project, ".env")

    if (options?.readEnvFile === false) {
        const present = existsSync(envPath)
        checks.push({
            id: "env-file",
            status: "pass",
            message: `The optional .env file is ${present ? "present" : "absent"}. Credentials were not checked`,
        })
    } else {
        const fileState = readDotEnvToken(project).state
        const shellState = tokenState(options?.env?.FLUXER_BOT_TOKEN?.trim() ?? "")
        if (fileState === "control" || shellState === "control")
            checks.push({
                id: "env-token",
                status: "fail",
                message: "Remove line breaks or control characters from FLUXER_BOT_TOKEN",
            })
        else if (fileState === "scheme")
            checks.push({
                id: "env-token",
                status: "fail",
                message: 'FLUXER_BOT_TOKEN in .env starts with a "Bot " or "Bearer " prefix',
                fix: "Store only the raw bot token in .env without a Bot or Bearer prefix",
            })
        else if (shellState === "scheme")
            checks.push({
                id: "env-token",
                status: "fail",
                message: 'FLUXER_BOT_TOKEN in the environment starts with a "Bot " or "Bearer " prefix',
                fix: "Store only the raw bot token in FLUXER_BOT_TOKEN without a Bot or Bearer prefix",
            })
        else if (fileState === "set")
            checks.push({ id: "env-token", status: "pass", message: "FLUXER_BOT_TOKEN is set in .env" })
        else if (shellState === "set")
            checks.push({ id: "env-token", status: "pass", message: "FLUXER_BOT_TOKEN is set in the environment" })
        else if (fileState === "unreadable")
            checks.push({
                id: "env-token",
                status: "warn",
                message: "The .env file could not be read",
                fix: "Check permissions on .env or set FLUXER_BOT_TOKEN in the environment",
            })
        else if (fileState === "missing")
            checks.push({
                id: "env-token",
                status: "warn",
                message: "No FLUXER_BOT_TOKEN was found in the environment or a project .env file",
                fix: "Set FLUXER_BOT_TOKEN in the project .env file or in the environment",
            })
        else
            checks.push({
                id: "env-token",
                status: "warn",
                message: "FLUXER_BOT_TOKEN is empty in .env. Tests run without it, going online needs it",
                fix: "Set FLUXER_BOT_TOKEN in .env before running the bot against Fluxer",
            })
    }

    const permissionCheck = checkEnvPermissions(project, platform, options?.dir)
    if (permissionCheck) checks.push(permissionCheck)
    return checks
}

function checkNode(nodeVersion: string): DoctorCheck {
    const supported = isSupportedNodeVersion(nodeVersion)
    if (supported === undefined)
        return {
            id: "node",
            status: "warn",
            message: `Could not parse Node.js version ${nodeVersion}`,
            fix: `Verify node -v reports a version matching ${nodeEngineRange}`,
        }
    if (supported)
        return {
            id: "node",
            status: "pass",
            message: `Node.js ${nodeVersion} meets ${nodeEngineRange}`,
        }
    return {
        id: "node",
        status: "fail",
        message: `Node.js ${nodeVersion} does not meet ${nodeEngineRange}`,
        fix: "Install the latest Node.js LTS from https://nodejs.org",
    }
}

function workspaceDependencyRange(workspaceRoots: readonly string[], name: string): string | undefined {
    for (const root of workspaceRoots) {
        const rootManifest = readJson(join(root, "package.json"))
        if (!rootManifest) continue
        const found = dependencyRange(rootManifest, name)
        if (found !== undefined) return found
    }
    return undefined
}

function checkTypeScriptDependency(
    project: string,
    manifest: Record<string, unknown>,
    workspaceRoots: readonly string[],
): DoctorCheck {
    const tsRange = dependencyRange(manifest, "typescript")
    if (tsRange !== undefined) {
        const result = checkTypeScriptRange(tsRange)
        if (!result.ok)
            return {
                id: "typescript",
                status: "fail",
                message: `TypeScript range ${tsRange} targets TypeScript ${result.major ?? "below 7"}, while Fluxerly requires TypeScript 7`,
                fix: "Upgrade typescript to TypeScript 7",
            }
        return { id: "typescript", status: "pass", message: `TypeScript ${tsRange} is declared` }
    }

    const workspaceTsRange = workspaceDependencyRange(workspaceRoots, "typescript")
    if (workspaceTsRange !== undefined) {
        const result = checkTypeScriptRange(workspaceTsRange)
        if (!result.ok)
            return {
                id: "typescript",
                status: "fail",
                message: `TypeScript range ${workspaceTsRange} in workspace package.json targets TypeScript ${result.major ?? "below 7"}, while Fluxerly requires TypeScript 7`,
                fix: "Upgrade typescript to TypeScript 7 in the workspace root",
            }
        return {
            id: "typescript",
            status: "pass",
            message: `TypeScript ${workspaceTsRange} is declared in workspace package.json`,
        }
    }

    const installedTs = installedPackageVersion(project, "typescript")
    if (installedTs !== undefined) {
        const parsedTs = parseConcreteSemver(installedTs)
        if (parsedTs !== undefined && parsedTs.major < 7)
            return {
                id: "typescript",
                status: "fail",
                message: `Installed TypeScript ${installedTs} is below TypeScript 7, while Fluxerly requires TypeScript 7`,
                fix: "Upgrade typescript to TypeScript 7",
            }
        return { id: "typescript", status: "pass", message: `TypeScript ${installedTs} is available in node_modules` }
    }

    return {
        id: "typescript",
        status: "warn",
        message:
            "TypeScript is not listed in package.json (Node.js runs .ts files, but type checking needs TypeScript 7)",
        fix: "Install typescript@7 and @types/node as development dependencies",
    }
}

function checkTypesNodeDependency(
    project: string,
    manifest: Record<string, unknown>,
    workspaceRoots: readonly string[],
): DoctorCheck {
    const typesNode = dependencyRange(manifest, "@types/node")
    if (typesNode !== undefined)
        return {
            id: "types-node",
            status: "pass",
            message: `The @types/node package (${typesNode}) is declared`,
        }

    const workspaceTypesNode = workspaceDependencyRange(workspaceRoots, "@types/node")
    if (workspaceTypesNode !== undefined)
        return {
            id: "types-node",
            status: "pass",
            message: `The @types/node package (${workspaceTypesNode}) is declared in workspace package.json`,
        }

    const installedTypesNode = installedPackageVersion(project, "@types/node")
    if (installedTypesNode !== undefined)
        return {
            id: "types-node",
            status: "pass",
            message: `The @types/node package (${installedTypesNode}) is available in node_modules`,
        }

    return {
        id: "types-node",
        status: "fail",
        message:
            "The @types/node package is missing from package.json (required for AbortSignal and AsyncDisposable in SDK types)",
        fix: "Install @types/node as a development dependency",
    }
}

function checkTypeScript(
    project: string,
    manifest: Record<string, unknown>,
    sourceFiles: readonly string[],
): readonly DoctorCheck[] {
    if (!hasTypeScriptSources(project, sourceFiles)) return []
    const workspaceRoots = findWorkspaceCheckRoots(project)
    return [
        checkTypeScriptDependency(project, manifest, workspaceRoots),
        checkTypesNodeDependency(project, manifest, workspaceRoots),
    ]
}

const nonEsmTsModules = new Set(["commonjs", "amd", "umd", "system"])
const legacyModuleResolutions = new Set(["node", "node10", "classic"])
const maxTsConfigExtendsDepth = 16

function isExistingFile(path: string): boolean {
    try {
        return statSync(path).isFile()
    } catch {
        // allow-silent: Missing or inaccessible candidate tsconfig file is treated as not found
        return false
    }
}

function tryResolveTsConfigFile(candidate: string): string | undefined {
    if (isExistingFile(candidate)) return candidate
    if (!candidate.endsWith(".json") && isExistingFile(`${candidate}.json`)) return `${candidate}.json`
    const nested = join(candidate, "tsconfig.json")
    if (isExistingFile(nested)) return nested
    return undefined
}

function resolveTsConfigExtendsPath(fromFile: string, specifier: string): string | undefined {
    const trimmed = specifier.trim()
    if (!trimmed) return undefined
    const baseDir = dirname(fromFile)
    if (isAbsolute(trimmed) || trimmed.startsWith(".")) return tryResolveTsConfigFile(resolve(baseDir, trimmed))

    const parts = trimmed.split("/")
    const packageName = trimmed.startsWith("@") ? (parts.length >= 2 ? `${parts[0]}/${parts[1]}` : undefined) : parts[0]
    if (!packageName) return undefined
    const subpath = trimmed.startsWith("@") ? parts.slice(2).join("/") : parts.slice(1).join("/")
    const packageDir = findInstalledPackageDir(baseDir, packageName)
    if (!packageDir) return undefined
    return tryResolveTsConfigFile(subpath ? join(packageDir, subpath) : join(packageDir, "tsconfig.json"))
}

type TsConfigLoadResult =
    | { readonly kind: "invalid"; readonly file: string }
    | { readonly kind: "cycle"; readonly file: string }
    | {
          readonly kind: "ok"
          readonly compilerOptions: Record<string, unknown>
          readonly hasCompilerOptions: boolean
          readonly hasExtends: boolean
          readonly hasUnresolvedExtends: boolean
      }

function readExtendsSpecifiers(parsed: Record<string, unknown>): readonly string[] {
    if (typeof parsed.extends === "string") return [parsed.extends]
    if (Array.isArray(parsed.extends))
        return parsed.extends.filter((entry): entry is string => typeof entry === "string")
    return []
}

function loadMergedTsConfig(configPath: string, activeStack: Set<string>, depth: number): TsConfigLoadResult {
    const canonical = resolve(configPath)
    if (activeStack.has(canonical) || depth > maxTsConfigExtendsDepth) return { kind: "cycle", file: canonical }
    const parsed = readJsonc(canonical)
    if (!parsed) return { kind: "invalid", file: canonical }

    const extendsList = readExtendsSpecifiers(parsed)
    const ownOptions =
        typeof parsed.compilerOptions === "object" &&
        parsed.compilerOptions !== null &&
        !Array.isArray(parsed.compilerOptions)
            ? (parsed.compilerOptions as Record<string, unknown>)
            : undefined

    activeStack.add(canonical)
    try {
        const merged: Record<string, unknown> = {}
        let hasCompilerOptions = false
        let hasUnresolvedExtends = false
        for (const specifier of extendsList) {
            const resolvedParent = resolveTsConfigExtendsPath(canonical, specifier)
            if (!resolvedParent) {
                hasUnresolvedExtends = true
                continue
            }
            const parentResult = loadMergedTsConfig(resolvedParent, activeStack, depth + 1)
            if (parentResult.kind !== "ok") return parentResult
            if (parentResult.hasCompilerOptions) {
                Object.assign(merged, parentResult.compilerOptions)
                hasCompilerOptions = true
            }
            if (parentResult.hasUnresolvedExtends) hasUnresolvedExtends = true
        }
        if (ownOptions) {
            Object.assign(merged, ownOptions)
            hasCompilerOptions = true
        }
        return {
            kind: "ok",
            compilerOptions: merged,
            hasCompilerOptions,
            hasExtends: extendsList.length > 0,
            hasUnresolvedExtends,
        }
    } finally {
        activeStack.delete(canonical)
    }
}

function checkTsConfig(project: string): readonly DoctorCheck[] {
    const tsConfigPath = join(project, "tsconfig.json")
    if (!existsSync(tsConfigPath)) return []
    const loaded = loadMergedTsConfig(tsConfigPath, new Set(), 0)
    if (loaded.kind === "cycle")
        return [
            {
                id: "tsconfig",
                status: "fail",
                message: "The tsconfig.json file has a circular extends chain",
                fix: "Break the circular extends reference in tsconfig.json",
            },
        ]
    if (loaded.kind === "invalid") {
        const isRoot = resolve(loaded.file) === resolve(tsConfigPath)
        return [
            {
                id: "tsconfig",
                status: "fail",
                message: isRoot
                    ? "The tsconfig.json file could not be parsed as JSON"
                    : "An extended tsconfig file could not be parsed as JSON",
                fix: "Fix the syntax errors in tsconfig.json",
            },
        ]
    }
    if (!loaded.hasCompilerOptions) {
        if (loaded.hasUnresolvedExtends)
            return [
                {
                    id: "tsconfig",
                    status: "pass",
                    message:
                        "The tsconfig.json file inherits compilerOptions via extends (inherited settings were not expanded)",
                },
            ]
        return []
    }

    const options = loaded.compilerOptions
    const unresolved = loaded.hasUnresolvedExtends
    const checks: DoctorCheck[] = []
    if (typeof options.module === "string" && nonEsmTsModules.has(options.module.toLowerCase()))
        checks.push({
            id: "tsconfig-module",
            status: "fail",
            message: `The tsconfig.json file sets compilerOptions.module to "${options.module}", while Fluxerly is ESM-only`,
            fix: 'Set compilerOptions.module to "NodeNext" in tsconfig.json',
        })
    if (
        typeof options.moduleResolution === "string" &&
        legacyModuleResolutions.has(options.moduleResolution.toLowerCase())
    )
        checks.push({
            id: "tsconfig-module-resolution",
            status: "fail",
            message: `The tsconfig.json file sets compilerOptions.moduleResolution to "${options.moduleResolution}", which breaks package exports subpaths`,
            fix: 'Set compilerOptions.moduleResolution to "NodeNext" or "Bundler" in tsconfig.json',
        })
    if (Array.isArray(options.types) && !options.types.includes("node"))
        checks.push({
            id: "tsconfig-types",
            status: "fail",
            message: 'The tsconfig.json file sets compilerOptions.types without "node"',
            fix: 'Include "node" in compilerOptions.types so AbortSignal and AsyncDisposable resolve',
        })
    if (options.strict === false || (options.strict !== true && !unresolved))
        checks.push({
            id: "tsconfig-strict",
            status: "warn",
            message: "The tsconfig.json file does not enable compilerOptions.strict",
            fix: 'Set "strict": true in tsconfig.json so Result and Effect failure narrowing stays sound',
        })
    if (options.noEmit === true) {
        if (options.erasableSyntaxOnly === false || (options.erasableSyntaxOnly !== true && !unresolved))
            checks.push({
                id: "tsconfig-erasable",
                status: "warn",
                message:
                    "The tsconfig.json file does not enable compilerOptions.erasableSyntaxOnly for direct Node.js TypeScript runs",
                fix: 'Set "erasableSyntaxOnly": true in tsconfig.json',
            })
        if (options.verbatimModuleSyntax === false || (options.verbatimModuleSyntax !== true && !unresolved))
            checks.push({
                id: "tsconfig-verbatim-module-syntax",
                status: "warn",
                message:
                    "The tsconfig.json file does not enable compilerOptions.verbatimModuleSyntax for direct Node.js TypeScript runs",
                fix: 'Set "verbatimModuleSyntax": true in tsconfig.json so type-only imports are erased cleanly',
            })
    }
    if (checks.length === 0)
        checks.push({
            id: "tsconfig",
            status: "pass",
            message: unresolved
                ? "The tsconfig.json settings match Fluxerly's ESM and Node.js defaults (inherited settings from extends were not expanded)"
                : loaded.hasExtends
                  ? "The tsconfig.json settings (including extends) match Fluxerly's ESM and Node.js defaults"
                  : "The tsconfig.json settings match Fluxerly's ESM and Node.js defaults",
        })
    return checks
}

function effectFailureMessage(
    subject: string,
    reason: EffectCompatibilityFailure,
    peerRange: string,
    floor: SemverTriple,
): string {
    if (reason === "prerelease")
        return `${subject} uses a prerelease version, which is not supported by Fluxerly's Effect ${floor.major} peer range (${peerRange})`
    if (reason === "below-floor") return `${subject} is below Fluxerly's minimum Effect peer requirement (${peerRange})`
    return `${subject} does not match Fluxerly's Effect ${floor.major} peer requirement (${peerRange})`
}

function checkInstalledVersions(options: {
    readonly project: string
    readonly dirFlag: string
    readonly folder: string
    readonly manifest: Record<string, unknown>
    readonly cliSdkManifest: Record<string, unknown> | undefined
    readonly installedSdkDir: string | undefined
    readonly installedSdkManifest: Record<string, unknown> | undefined
    readonly peerRange: string
}): readonly DoctorCheck[] {
    const { project, manifest, cliSdkManifest, installedSdkDir, installedSdkManifest, peerRange } = options
    const checks: DoctorCheck[] = []
    const sdkRange = dependencyRange(manifest, "@neontechspace/fluxerly")
    const declaresSdk = sdkRange !== undefined
    const installedSdkVersion =
        typeof installedSdkManifest?.version === "string" ? installedSdkManifest.version : undefined
    const installedEffect = installedPackageVersion(project, "effect")
    const installedTs = installedPackageVersion(project, "typescript")
    const hasLocalModules = existsSync(join(project, "node_modules"))
    const hasModules =
        hasLocalModules || installedSdkDir !== undefined || installedEffect !== undefined || installedTs !== undefined

    if (!hasModules) {
        if (declaresSdk) {
            const pm = detectPackageManager(project)
            if (hasWorkspaceNodeModules(project))
                checks.push({
                    id: "installed-sdk",
                    status: "fail",
                    message:
                        "The @neontechspace/fluxerly package is declared in package.json but missing from node_modules",
                    fix: `Run ${options.folder}${pm} install to populate node_modules/@neontechspace/fluxerly`,
                })
            else
                checks.push({
                    id: "installed-sdk",
                    status: "warn",
                    message: "Dependencies are not installed in node_modules yet",
                    fix: `Run ${options.folder}${pm} install before running or type-checking the bot`,
                })
        }
        return checks
    }

    if (declaresSdk && installedSdkVersion === undefined) {
        const pm = detectPackageManager(project)
        checks.push({
            id: "installed-sdk",
            status: "fail",
            message: "The @neontechspace/fluxerly package is declared in package.json but missing from node_modules",
            fix: `Run ${options.folder}${pm} install to populate node_modules/@neontechspace/fluxerly`,
        })
    }

    if (declaresSdk && installedSdkVersion) {
        const check = declaredVersionCheck("sdk-version", "Installed Fluxerly", installedSdkVersion, sdkRange)
        if (check) checks.push(check)
    }
    const cliVersion = typeof cliSdkManifest?.version === "string" ? cliSdkManifest.version : undefined
    if (cliVersion !== undefined && installedSdkVersion !== undefined && cliVersion !== installedSdkVersion) {
        checks.push({
            id: "sdk-version-drift",
            status: "warn",
            message: `Running CLI version ${cliVersion} differs from installed @neontechspace/fluxerly ${installedSdkVersion}`,
            fix: `Run ${localCliPrefix(project)} doctor${options.dirFlag} or align the installed @neontechspace/fluxerly version`,
        })
    }

    if (installedEffect !== undefined) {
        const floor = parsePeerFloor(peerRange)
        const effectResult = checkInstalledEffectVersion(installedEffect, floor)
        if (!effectResult.ok)
            checks.push({
                id: "installed-effect",
                status: "fail",
                message: effectFailureMessage(
                    `Installed node_modules/effect ${installedEffect}`,
                    effectResult.reason,
                    peerRange,
                    floor,
                ),
                fix: `Install a stable effect release matching ${peerRange} and refresh node_modules`,
            })
    }

    if (installedTs !== undefined) {
        const parsedTs = parseConcreteSemver(installedTs)
        if (parsedTs !== undefined && parsedTs.major < 7)
            checks.push({
                id: "installed-typescript",
                status: "fail",
                message: `Installed node_modules/typescript is ${installedTs}, while Fluxerly requires TypeScript 7`,
                fix: "Upgrade typescript to TypeScript 7 and reinstall dependencies",
            })
    }
    return checks
}

const skippedSourceDirs = new Set(["node_modules", ".git", "dist", "build", "coverage", ".astro", ".next"])
const sourceFilePattern = /\.(?:[cm]?[jt]s)$/
const deepSdkSpecifierPattern = /^@neontechspace\/fluxerly\/(?:dist|src)\//
const regexPrecedingKeywords = new Set([
    "return",
    "throw",
    "case",
    "in",
    "of",
    "typeof",
    "void",
    "delete",
    "yield",
    "await",
    "new",
    "do",
    "else",
])
const regexPrecedingPunct = new Set([
    "(",
    "[",
    "{",
    ",",
    ";",
    ":",
    "=",
    "!",
    "?",
    "&",
    "|",
    "^",
    "~",
    "+",
    "-",
    "*",
    "%",
    "<",
    ">",
])

type SourceToken =
    | { readonly kind: "ident"; readonly value: string }
    | { readonly kind: "string"; readonly value: string }
    | { readonly kind: "punct"; readonly value: string }
    | { readonly kind: "other" }

function readQuotedString(
    source: string,
    start: number,
    quote: string,
): { readonly value: string; readonly next: number } {
    let value = ""
    let index = start + 1
    while (index < source.length) {
        const ch = source[index]!
        if (ch === "\\") {
            if (index + 1 < source.length) {
                value += source[index + 1]!
                index += 2
                continue
            }
            return { value, next: source.length }
        }
        if (ch === quote) return { value, next: index + 1 }
        if (ch === "\n" || ch === "\r") return { value, next: index }
        value += ch
        index += 1
    }
    return { value, next: source.length }
}

function skipRegexLiteral(source: string, start: number): number {
    let index = start + 1
    let inClass = false
    while (index < source.length) {
        const ch = source[index]!
        if (ch === "\\") {
            index += 2
            continue
        }
        if (ch === "[") inClass = true
        else if (ch === "]") inClass = false
        else if (ch === "/" && !inClass) {
            index += 1
            while (index < source.length && /[a-z]/i.test(source[index]!)) index += 1
            return index
        } else if (ch === "\n" || ch === "\r") {
            return index
        }
        index += 1
    }
    return source.length
}

function canStartRegex(previous: SourceToken | undefined): boolean {
    if (previous === undefined) return true
    if (previous.kind === "ident") return regexPrecedingKeywords.has(previous.value)
    if (previous.kind === "punct") return regexPrecedingPunct.has(previous.value)
    return false
}

/** Tokenize JS/TS source while stripping comments, regexes and non-code template text */
function tokenizeSource(source: string): readonly SourceToken[] {
    const tokens: SourceToken[] = []
    const templateBraceDepths: number[] = []
    let index = 0
    const lastToken = (): SourceToken | undefined => tokens.at(-1)

    const consumeTemplateTail = (startIndex: number, isContinuation: boolean): number => {
        let cursor = startIndex
        let staticText = ""
        let hadExpression = isContinuation
        while (cursor < source.length) {
            const ch = source[cursor]!
            if (ch === "\\") {
                if (cursor + 1 < source.length) {
                    staticText += source[cursor + 1]!
                    cursor += 2
                    continue
                }
                return source.length
            }
            if (ch === "`") {
                tokens.push(hadExpression ? { kind: "other" } : { kind: "string", value: staticText })
                return cursor + 1
            }
            if (ch === "$" && source[cursor + 1] === "{") {
                hadExpression = true
                templateBraceDepths.push(0)
                tokens.push({ kind: "other" })
                return cursor + 2
            }
            staticText += ch
            cursor += 1
        }
        return source.length
    }

    while (index < source.length) {
        const ch = source[index]!
        const next = source[index + 1]
        if (/\s/.test(ch)) {
            index += 1
            continue
        }
        if (ch === "/" && next === "/") {
            index += 2
            while (index < source.length && source[index] !== "\n" && source[index] !== "\r") index += 1
            continue
        }
        if (ch === "/" && next === "*") {
            index += 2
            while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) index += 1
            index += 2
            continue
        }
        if (ch === '"' || ch === "'") {
            const parsed = readQuotedString(source, index, ch)
            tokens.push({ kind: "string", value: parsed.value })
            index = parsed.next
            continue
        }
        if (ch === "`") {
            index = consumeTemplateTail(index + 1, false)
            continue
        }
        if (ch === "/" && canStartRegex(lastToken())) {
            index = skipRegexLiteral(source, index)
            tokens.push({ kind: "other" })
            continue
        }
        if (ch === "{" && templateBraceDepths.length > 0) {
            templateBraceDepths[templateBraceDepths.length - 1] = templateBraceDepths.at(-1)! + 1
            tokens.push({ kind: "punct", value: "{" })
            index += 1
            continue
        }
        if (ch === "}" && templateBraceDepths.length > 0) {
            const depth = templateBraceDepths.at(-1)!
            if (depth === 0) {
                templateBraceDepths.pop()
                index = consumeTemplateTail(index + 1, true)
                continue
            }
            templateBraceDepths[templateBraceDepths.length - 1] = depth - 1
            tokens.push({ kind: "punct", value: "}" })
            index += 1
            continue
        }
        if (/[A-Za-z_$]/.test(ch)) {
            let end = index + 1
            while (end < source.length && /[A-Za-z0-9_$]/.test(source[end]!)) end += 1
            tokens.push({ kind: "ident", value: source.slice(index, end) })
            index = end
            continue
        }
        if (/\d/.test(ch)) {
            let end = index + 1
            while (end < source.length && /[0-9A-Za-z_.]/.test(source[end]!)) end += 1
            tokens.push({ kind: "other" })
            index = end
            continue
        }
        tokens.push({ kind: "punct", value: ch })
        index += 1
    }
    return tokens
}

interface SourceImportScan {
    readonly hasRequireSdk: boolean
    readonly hasDeepImport: boolean
    readonly hasEffectSubpath: boolean
}

function isFluxerlySpecifier(specifier: string): boolean {
    return specifier === "@neontechspace/fluxerly" || specifier.startsWith("@neontechspace/fluxerly/")
}

function isEffectSubpathSpecifier(specifier: string): boolean {
    return specifier === "@neontechspace/fluxerly/effect" || specifier.startsWith("@neontechspace/fluxerly/effect/")
}

function isPunct(token: SourceToken | undefined, value: string): boolean {
    return token?.kind === "punct" && token.value === value
}

function readSingleStringArg(tokens: readonly SourceToken[], index: number, allowComma: boolean): string | undefined {
    const open = tokens[index + 1]
    const arg = tokens[index + 2]
    const close = tokens[index + 3]
    if (!isPunct(open, "(") || arg?.kind !== "string") return undefined
    if (isPunct(close, ")") || (allowComma && isPunct(close, ","))) return arg.value
    return undefined
}

function canPrecedeFromSpecifier(token: SourceToken | undefined): boolean {
    if (token === undefined) return false
    return token.kind === "ident" || isPunct(token, "}") || isPunct(token, "*")
}

function scanSourceImports(content: string, follow?: (specifier: string) => void): SourceImportScan {
    const tokens = tokenizeSource(content)
    let hasRequireSdk = false
    let hasDeepImport = false
    let hasEffectSubpath = false

    const recordImportSpecifier = (specifier: string) => {
        follow?.(specifier)
        if (deepSdkSpecifierPattern.test(specifier)) hasDeepImport = true
        if (isEffectSubpathSpecifier(specifier)) hasEffectSubpath = true
    }

    for (let index = 0; index < tokens.length; index += 1) {
        const token = tokens[index]!
        const prev = tokens[index - 1]
        if (token.kind !== "ident" || isPunct(prev, ".")) continue

        if (token.value === "require") {
            const specifier = readSingleStringArg(tokens, index, false)
            if (specifier !== undefined) {
                if (isFluxerlySpecifier(specifier)) hasRequireSdk = true
                recordImportSpecifier(specifier)
            }
            continue
        }

        if (token.value === "import") {
            const next = tokens[index + 1]
            if (next?.kind === "string") {
                recordImportSpecifier(next.value)
                continue
            }
            const dynamicSpecifier = readSingleStringArg(tokens, index, true)
            if (dynamicSpecifier !== undefined) recordImportSpecifier(dynamicSpecifier)
            continue
        }

        if (token.value === "from" && canPrecedeFromSpecifier(prev)) {
            const next = tokens[index + 1]
            if (next?.kind === "string") recordImportSpecifier(next.value)
        }
    }

    return { hasRequireSdk, hasDeepImport, hasEffectSubpath }
}

function collectProjectSourceFiles(root: string, maxFiles = 100) {
    const limits = new Set<string>()
    const found: string[] = []
    const queue: { readonly dir: string; readonly depth: number }[] = [{ dir: root, depth: 0 }]
    while (queue.length > 0 && found.length < maxFiles) {
        const current = queue.shift()!
        let entries
        try {
            entries = readdirSync(current.dir, { withFileTypes: true })
        } catch {
            // allow-silent: Unreadable folders are skipped during best-effort static import scan
            continue
        }
        for (const entry of entries) {
            if (entry.isDirectory()) {
                if (skippedSourceDirs.has(entry.name) || entry.name.startsWith(".")) continue
                if (current.depth >= 3) limits.add("Depth limit of 3 directory levels")
                else queue.push({ dir: join(current.dir, entry.name), depth: current.depth + 1 })
                continue
            }
            if (entry.isFile() && sourceFilePattern.test(entry.name)) {
                if (found.length >= maxFiles) {
                    limits.add(`File limit of ${maxFiles} files`)
                    break
                }
                found.push(join(current.dir, entry.name))
            }
        }
    }
    if (queue.length) limits.add(`File limit of ${maxFiles} files`)
    return { sourceFiles: found, limits }
}

function checkSourceImports(
    project: string,
    { sourceFiles, limits }: ReturnType<typeof collectProjectSourceFiles>,
    {
        entry,
        manifest,
        peerRange,
    }: {
        entry: string | undefined
        manifest: Record<string, unknown> | undefined
        peerRange: string
    },
): readonly DoctorCheck[] {
    const requireMatches: string[] = []
    const deepMatches: string[] = []
    const effectMatches: string[] = []
    const visited = new Set<string>()
    const inspect = (content: string, rel: string, follow?: (specifier: string) => void) => {
        visited.add(rel)
        if (!follow && !content.includes("@neontechspace/fluxerly")) return
        const scanned = scanSourceImports(content, follow)
        if (scanned.hasRequireSdk) requireMatches.push(rel)
        if (scanned.hasDeepImport) deepMatches.push(rel)
        if (scanned.hasEffectSubpath) effectMatches.push(rel)
    }
    // A broad directory scan can miss a deeply nested entry or handler. Prioritize its bounded local graph.
    const bot = resolveEntryFile(project, entry)
    if (typeof bot === "string" && (limits.size || !sourceFiles.includes(bot))) {
        const graph = walkInviteSources(bot, project, (source, name, _warn, follow) => {
            if (Buffer.byteLength(source) > 256_000) limits.add("Size limit of 256000 bytes per file")
            else inspect(source, name, follow)
        })
        if ("error" in graph) limits.add(graph.error)
        else for (const warning of graph.warnings) limits.add(warning)
    }
    for (const file of sourceFiles) {
        const rel = relative(project, file).replaceAll("\\", "/")
        if (visited.has(rel)) continue
        try {
            if (statSync(file).size > 256_000) {
                limits.add("Size limit of 256000 bytes per file")
                continue
            }
            inspect(readFileSync(file, "utf8"), rel)
        } catch {
            // allow-silent: Unreadable files are skipped during best-effort static import scan
        }
    }
    const checks: DoctorCheck[] = []
    if (limits.size)
        checks.push({
            id: "source-scan",
            status: "warn",
            message: `Source scan incomplete: ${[...limits].slice(0, 4).join(", ")}`,
            fix: "Review imports in files outside the scan limits",
        })
    if (requireMatches.length > 0)
        checks.push({
            id: "source-require",
            status: "fail",
            message: `CommonJS require("@neontechspace/fluxerly") found in ${requireMatches.slice(0, 3).join(", ")} (Fluxerly is ESM-only)`,
            fix: 'Replace require() with import from "@neontechspace/fluxerly"',
        })
    if (deepMatches.length > 0)
        checks.push({
            id: "source-deep-import",
            status: "fail",
            message: `Deep internal SDK import (/dist/ or /src/) found in ${deepMatches.slice(0, 3).join(", ")}`,
            fix: 'Import from "@neontechspace/fluxerly" or one of its documented entry points, such as "@neontechspace/fluxerly/effect", "@neontechspace/fluxerly/testing" or "@neontechspace/fluxerly/panels"',
        })
    if (effectMatches.length > 0 && manifest !== undefined && dependencyRange(manifest, "effect") === undefined)
        checks.push({
            id: "source-effect-peer",
            status: "fail",
            message: `Effect subpath import found in ${effectMatches.slice(0, 3).join(", ")}, but effect is missing from package.json`,
            fix: `Install effect matching ${peerRange} so @neontechspace/fluxerly/effect can resolve its peer dependency`,
        })
    return checks
}

function checkEffectPeer(manifest: Record<string, unknown>, peerRange: string): DoctorCheck | undefined {
    const effectRange = dependencyRange(manifest, "effect")
    if (effectRange === undefined) return undefined
    const floor = parsePeerFloor(peerRange)
    const result = checkEffectRange(effectRange, floor)
    if (!result.ok)
        return {
            id: "effect",
            status: "fail",
            message: effectFailureMessage(`Effect range ${effectRange}`, result.reason, peerRange, floor),
            fix: `Install a stable effect release matching ${peerRange}`,
        }
    return { id: "effect", status: "pass", message: `Effect ${effectRange} is declared` }
}

const nodeModulesIgnorePattern = /^(?:\*\*\/|\/)?node_modules(?:\/(?:\*{1,2})?)?$/
const envIgnorePattern = /^(?:\*\*\/|\/)?(?:\*\.env|\\?\.env\*?)$/
const ancestorNodeModulesIgnorePattern = /^(?:\*\*\/)?node_modules(?:\/(?:\*{1,2})?)?$/
const ancestorEnvIgnorePattern = /^(?:\*\*\/)?(?:\*\.env|\\?\.env\*?)$/

type GlobToken =
    | { readonly kind: "star" }
    | { readonly kind: "any" }
    | { readonly kind: "literal"; readonly char: string }
    | { readonly kind: "class"; readonly negated: boolean; readonly body: string }

function parseGlobSegment(pattern: string): readonly GlobToken[] | undefined {
    const tokens: GlobToken[] = []
    for (let index = 0; index < pattern.length; index += 1) {
        const ch = pattern[index]!
        if (ch === "\\") {
            const escaped = pattern[index + 1]
            if (escaped === undefined) return undefined
            tokens.push({ kind: "literal", char: escaped })
            index += 1
        } else if (ch === "/") {
            return undefined
        } else if (ch === "*") {
            if (tokens.at(-1)?.kind !== "star") tokens.push({ kind: "star" })
        } else if (ch === "?") {
            tokens.push({ kind: "any" })
        } else if (ch === "[") {
            let end = index + 1
            const negated = pattern[end] === "!" || pattern[end] === "^"
            if (negated) end += 1
            if (pattern[end] === "]") end += 1
            while (end < pattern.length && pattern[end] !== "]") end += 1
            if (end >= pattern.length) {
                tokens.push({ kind: "literal", char: "[" })
            } else {
                const startBody = index + 1 + (negated ? 1 : 0)
                tokens.push({ kind: "class", negated, body: pattern.slice(startBody, end) })
                index = end
            }
        } else {
            tokens.push({ kind: "literal", char: ch })
        }
    }
    return tokens
}

function matchesCharClass(body: string, negated: boolean, char: string): boolean {
    let matched = false
    for (let index = 0; index < body.length; index += 1) {
        const current = body[index]!
        if (index + 2 < body.length && body[index + 1] === "-") {
            const end = body[index + 2]!
            if (char >= current && char <= end) matched = true
            index += 2
        } else if (char === current) {
            matched = true
        }
    }
    return negated ? !matched : matched
}

function matchesGlobSegment(pattern: string, target: string): boolean {
    const tokens = parseGlobSegment(pattern)
    if (!tokens) return false
    const dp = Array.from({ length: target.length + 1 }, () => false)
    dp[0] = true
    for (const token of tokens) {
        if (token.kind === "star") {
            for (let col = 1; col <= target.length; col += 1) {
                if (dp[col - 1]) dp[col] = true
            }
            continue
        }
        for (let col = target.length; col >= 1; col -= 1) {
            if (!dp[col - 1]) {
                dp[col] = false
                continue
            }
            const ch = target[col - 1]!
            dp[col] =
                token.kind === "any" ||
                (token.kind === "literal" && ch === token.char) ||
                (token.kind === "class" && matchesCharClass(token.body, token.negated, ch))
        }
        dp[0] = false
    }
    return dp[target.length] === true
}

function reincludesGitignoreTarget(line: string, target: string, isDirectory: boolean, isAncestor = false): boolean {
    if (!line.startsWith("!")) return false
    let pattern = line.slice(1)
    if (pattern.startsWith("**/")) pattern = pattern.slice(3)
    else if (pattern.startsWith("/")) {
        if (isAncestor) return false
        pattern = pattern.slice(1)
    }
    if (pattern.endsWith("/")) {
        if (!isDirectory) return false
        pattern = pattern.slice(0, -1)
    } else if (isDirectory) {
        pattern = pattern.replace(/\/\*{1,2}$/, "")
    }
    if (pattern.length === 0) return false
    return matchesGlobSegment(pattern, target)
}

function applyGitignoreText(
    text: string,
    state: { ignoresNodeModules: boolean; ignoresEnv: boolean },
    isAncestor: boolean,
): void {
    const nmPattern = isAncestor ? ancestorNodeModulesIgnorePattern : nodeModulesIgnorePattern
    const envPattern = isAncestor ? ancestorEnvIgnorePattern : envIgnorePattern
    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trimEnd()
        if (line.length === 0 || line.startsWith("#")) continue
        if (line.startsWith("!")) {
            if (reincludesGitignoreTarget(line, "node_modules", true, isAncestor)) state.ignoresNodeModules = false
            if (reincludesGitignoreTarget(line, ".env", false, isAncestor)) state.ignoresEnv = false
            continue
        }
        if (nmPattern.test(line)) state.ignoresNodeModules = true
        if (envPattern.test(line)) state.ignoresEnv = true
    }
}

function checkGitignore(project: string): DoctorCheck {
    const projectDir = resolve(project)
    const gitignorePath = join(projectDir, ".gitignore")
    let localText: string | undefined
    if (existsSync(gitignorePath)) {
        try {
            localText = readFileSync(gitignorePath, "utf8")
        } catch {
            // allow-silent: Unreadable .gitignore is reported as a doctor warning instead of crashing
            return {
                id: "gitignore",
                status: "warn",
                message: "The .gitignore file could not be read",
                fix: "Check permissions on .gitignore and ensure node_modules and .env are ignored",
            }
        }
    }

    const ancestorTexts: string[] = []
    for (const ancestorDir of [...findRepoOrWorkspaceAncestors(projectDir)].reverse()) {
        const ancestorPath = join(ancestorDir, ".gitignore")
        if (!existsSync(ancestorPath)) continue
        try {
            ancestorTexts.push(readFileSync(ancestorPath, "utf8"))
        } catch {
            // allow-silent: Unreadable ancestor .gitignore is skipped during monorepo ignore check
        }
    }

    if (localText === undefined && ancestorTexts.length === 0)
        return {
            id: "gitignore",
            status: "warn",
            message: "The .gitignore file is missing",
            fix: "Add node_modules and .env to .gitignore so secrets stay out of version control",
        }

    const state = { ignoresNodeModules: false, ignoresEnv: false }
    for (const text of ancestorTexts) applyGitignoreText(text, state, true)
    const coveredByAncestor = state.ignoresNodeModules || state.ignoresEnv
    if (localText !== undefined) applyGitignoreText(localText, state, false)

    const missing: string[] = []
    if (!state.ignoresNodeModules) missing.push("node_modules")
    if (!state.ignoresEnv) missing.push(".env")
    if (missing.length > 0)
        return {
            id: "gitignore",
            status: "warn",
            message: `The .gitignore file does not cover ${missing.join(" and ")}`,
            fix: `Add ${missing.join(" and ")} to .gitignore`,
        }
    if (localText !== undefined) {
        const localOnly = { ignoresNodeModules: false, ignoresEnv: false }
        applyGitignoreText(localText, localOnly, false)
        if (localOnly.ignoresNodeModules && localOnly.ignoresEnv)
            return { id: "gitignore", status: "pass", message: "The .gitignore file covers node_modules and .env" }
    }
    return {
        id: "gitignore",
        status: "pass",
        message: coveredByAncestor
            ? "The .gitignore rules (including ancestor .gitignore) cover node_modules and .env"
            : "The .gitignore file covers node_modules and .env",
    }
}

const fluxerlyStartMarker = "<!-- fluxerly:start -->"
const fluxerlyEndMarker = "<!-- fluxerly:end -->"
const rulesStartMarker = "<!-- fluxerly-rules:start -->"
const rulesEndMarker = "<!-- fluxerly-rules:end -->"

function hasValidAgentsGuide(sdkDir: string): boolean {
    const guidePath = join(sdkDir, "agents", "AGENTS.md")
    const manifestPath = join(sdkDir, "package.json")
    if (!existsSync(guidePath) || !existsSync(manifestPath)) return false
    try {
        const guide = readFileSync(guidePath, "utf8")
        const manifest = readJson(manifestPath)
        return (
            typeof manifest?.version === "string" && guide.includes(rulesStartMarker) && guide.includes(rulesEndMarker)
        )
    } catch {
        // allow-silent: Fall back to CLI packageRoot when installed SDK agent guide cannot be read
        return false
    }
}

function checkWorkspaceAgentsSection(
    workspaceRoots: readonly string[],
    agentsSdkRoot: string,
    command: (dir: string) => string,
): DoctorCheck | undefined {
    for (const root of workspaceRoots) {
        try {
            const status = checkAgentsSection(root, agentsSdkRoot)
            if (status === "missing") continue
            if (status === "current")
                return {
                    id: "agents",
                    status: "pass",
                    message: "AGENTS.md Fluxerly section is current (inherited from workspace root)",
                }
            if (status === "broken")
                return {
                    id: "agents",
                    status: "fail",
                    message: "Workspace AGENTS.md has malformed Fluxerly markers",
                    fix: `Repair the ${fluxerlyStartMarker} and ${fluxerlyEndMarker} markers and run ${command(root)}`,
                }
            return {
                id: "agents",
                status: "warn",
                message: "Workspace AGENTS.md Fluxerly section is out of date",
                fix: `Run ${command(root)}`,
            }
        } catch {
            // allow-silent: Unreadable workspace AGENTS.md is skipped when searching ancestor roots
        }
    }
    return undefined
}

function checkPrimaryAgentsSection(
    project: string,
    workspaceRoots: readonly string[],
    agentsSdkRoot: string,
    command: (dir: string) => string,
): DoctorCheck {
    try {
        const status = checkAgentsSection(project, agentsSdkRoot)
        if (status === "current")
            return { id: "agents", status: "pass", message: "AGENTS.md Fluxerly section is current" }
        if (status === "broken")
            return {
                id: "agents",
                status: "fail",
                message: "AGENTS.md has malformed Fluxerly markers",
                fix: `Repair the ${fluxerlyStartMarker} and ${fluxerlyEndMarker} markers and run ${command(project)}`,
            }
        if (status === "missing") {
            const inherited = checkWorkspaceAgentsSection(workspaceRoots, agentsSdkRoot, command)
            if (inherited) return inherited
            return {
                id: "agents",
                status: "warn",
                message: "AGENTS.md has no Fluxerly section",
                fix: `Run ${command(project)}`,
            }
        }
        return {
            id: "agents",
            status: "warn",
            message: "AGENTS.md Fluxerly section is out of date",
            fix: `Run ${command(project)}`,
        }
    } catch {
        // allow-silent: Unreadable AGENTS.md is reported as a doctor warning instead of crashing
        return {
            id: "agents",
            status: "warn",
            message: "The AGENTS.md file could not be read",
            fix: `Check permissions on AGENTS.md and run ${command(project)}`,
        }
    }
}

function checkAgents(
    project: string,
    packageRoot: string,
    installedSdkDir: string | undefined,
    options?: DoctorInspectOptions,
): readonly DoctorCheck[] {
    const checks: DoctorCheck[] = []
    const agentsSdkRoot = installedSdkDir && hasValidAgentsGuide(installedSdkDir) ? installedSdkDir : packageRoot
    const command = (dir: string) => {
        const path = dir === project ? options?.dir : relative(options?.cwd ?? project, dir)
        return `${localCliPrefix(project)} agents${directoryFlag(path, options?.platform)}`
    }
    const workspaceRoots = findWorkspaceCheckRoots(project)
    const candidateDirs = [project, ...workspaceRoots]

    checks.push(checkPrimaryAgentsSection(project, workspaceRoots, agentsSdkRoot, command))

    for (const [id, fileName, target, manualFix] of [
        ["agents-claude", "CLAUDE.md", "claude", "add @AGENTS.md to CLAUDE.md"],
        ["agents-gemini", "GEMINI.md", "gemini", "reference AGENTS.md from GEMINI.md"],
    ] as const) {
        const foundDir = candidateDirs.find((dir) => existsSync(join(dir, fileName)))
        if (!foundDir) continue
        try {
            if (!readFileSync(join(foundDir, fileName), "utf8").includes("AGENTS.md")) {
                checks.push({
                    id,
                    status: "warn",
                    message: `${fileName} does not reference AGENTS.md`,
                    fix: `Run ${command(foundDir)} --target ${target} or ${manualFix}`,
                })
            }
        } catch {
            // allow-silent: Skip unreadable optional tool instruction files
        }
    }

    for (const [target, file, check] of [
        ["skill", ".agents/skills/fluxerly/SKILL.md", checkSkillFile],
        ["cursor", ".cursor/rules/fluxerly.mdc", checkCursorRule],
        ["copilot", ".github/copilot-instructions.md", checkCopilotInstructions],
    ] as const) {
        for (const dir of candidateDirs) {
            if (!existsSync(join(dir, file))) continue
            try {
                const status = check(dir, agentsSdkRoot)
                if (status !== "current") {
                    const broken = status === "broken"
                    checks.push({
                        id: `agents-${target}`,
                        status: broken ? "fail" : "warn",
                        message: `The ${file} file ${broken ? "has malformed Fluxerly markers" : status === "missing" ? "has no Fluxerly section" : "is out of date"}`,
                        fix: `${broken ? "Repair the Fluxerly markers and run" : "Run"} ${command(dir)} --target ${target}`,
                    })
                }
                break
            } catch {
                // allow-silent: Skip unreadable optional instruction files
            }
        }
    }

    return checks
}

/** Collect all offline doctor checks for one project folder */
export function inspectProject(
    project: string,
    packageRoot: string,
    nodeVersion = process.versions.node,
    options?: DoctorInspectOptions,
): DoctorReport {
    const checks: DoctorCheck[] = [checkNode(nodeVersion)]
    const cliSdkManifest = readJson(join(packageRoot, "package.json"))
    const installedSdkDir = findInstalledPackageDir(project, "@neontechspace/fluxerly")
    const installedSdkManifest = installedSdkDir ? readJson(join(installedSdkDir, "package.json")) : undefined
    const peerRange = resolveEffectPeerRange(installedSdkManifest, cliSdkManifest)
    const manifestPath = join(project, "package.json")
    const manifest = existsSync(manifestPath) ? readJson(manifestPath) : undefined
    const sources = collectProjectSourceFiles(project)
    const dirFlag = directoryFlag(options?.dir, options?.platform)
    const folder = options?.dir ? `cd ${quoteFolder(options.dir, options.platform)} && ` : ""

    if (!existsSync(manifestPath))
        checks.push({
            id: "package-json",
            status: "fail",
            message: "The package.json file was not found in the project folder",
            fix: `Run fluxerly init${dirFlag} or add an ESM package.json`,
        })
    else if (!manifest)
        checks.push({
            id: "package-json",
            status: "fail",
            message: "The package.json file could not be parsed as a JSON object",
            fix: "Fix the JSON syntax in package.json",
        })
    else {
        if (manifest.type === "module")
            checks.push({ id: "esm", status: "pass", message: 'The package.json file enables ESM ("type": "module")' })
        else
            checks.push({
                id: "esm",
                status: "fail",
                message: 'The package.json file does not set "type": "module" (Fluxerly is ESM-only)',
                fix: 'Set "type": "module" in package.json',
            })

        const engines = manifest.engines
        if (engines && typeof engines === "object" && "node" in engines && typeof engines.node === "string") {
            const check = declaredVersionCheck("node-engine", "Node.js", nodeVersion, engines.node)
            if (check) checks.push(check)
        }
        const sdkRange = dependencyRange(manifest, "@neontechspace/fluxerly")
        if (sdkRange === undefined)
            checks.push({
                id: "sdk-dependency",
                status: "warn",
                message: "The @neontechspace/fluxerly package is not listed in package.json",
                fix: "Install @neontechspace/fluxerly in this project",
            })
        else
            checks.push({
                id: "sdk-dependency",
                status: "pass",
                message: `The @neontechspace/fluxerly package (${sdkRange}) is declared`,
            })

        checks.push(...checkTypeScript(project, manifest, sources.sourceFiles))
        checks.push(...checkTsConfig(project))
        const effectCheck = checkEffectPeer(manifest, peerRange)
        if (effectCheck) checks.push(effectCheck)
        checks.push(
            ...checkInstalledVersions({
                project,
                dirFlag,
                folder,
                manifest,
                cliSdkManifest,
                installedSdkDir,
                installedSdkManifest,
                peerRange,
            }),
        )
    }

    checks.push(...checkSourceImports(project, sources, { entry: options?.entry, manifest, peerRange }))
    checks.push(...checkAgents(project, packageRoot, installedSdkDir, options))
    checks.push(checkGitignore(project))
    if (options?.mode) {
        if (options.mode === "launch") checks.push(...launchSettings(project, options.env ?? process.env))
        const permissions = checkEnvPermissions(project, options.platform ?? process.platform, options.dir)
        if (permissions) checks.push(permissions)
    } else checks.push(...checkEnvToken(project, options))

    return {
        ok: checks.every((check) => check.status !== "fail"),
        checks: checks.map((check) => ({
            ...check,
            message: maskText(check.message),
            ...(check.fix ? { fix: maskText(check.fix) } : {}),
        })),
    }
}

function readInstalledFluxerCommit(sdkDir: string): string | undefined {
    for (const candidate of [
        join(sdkDir, "src", "internal", "fluxer-pin.ts"),
        join(sdkDir, "dist", "internal", "fluxer-pin.js"),
    ]) {
        if (!existsSync(candidate)) continue
        try {
            const text = readFileSync(candidate, "utf8")
            const match = /\bpinnedFluxerCommit\s*=\s*["']([a-f0-9]{40})["']/.exec(text)
            if (match?.[1]) return match[1]
        } catch {
            // allow-silent: Fall back to undefined when installed pin metadata cannot be read
        }
    }
    return undefined
}

/** Collect redacted static project facts and doctor findings for offline checks and `fluxerly triage` */
export function collectProjectFacts(
    project: string,
    packageRoot: string,
    nodeVersion = process.versions.node,
    options?: DoctorInspectOptions,
): ProjectFacts {
    const cliManifest = readJson(join(packageRoot, "package.json"))
    const cliVersion = typeof cliManifest?.version === "string" ? cliManifest.version : undefined
    const installedSdkDir = findInstalledPackageDir(project, "@neontechspace/fluxerly")
    const installedSdkManifest = installedSdkDir ? readJson(join(installedSdkDir, "package.json")) : undefined
    const installedSdkVersion =
        typeof installedSdkManifest?.version === "string" ? installedSdkManifest.version : undefined
    const installedSdkFluxerCommit = installedSdkDir ? readInstalledFluxerCommit(installedSdkDir) : undefined
    const sdkRoot = installedSdkDir ?? packageRoot
    const sourcePath = join(sdkRoot, "src")
    const agentsPath = join(sdkRoot, "agents", "AGENTS.md")
    return {
        cliVersion,
        cliFluxerCommit: pinnedFluxerCommit,
        installedSdkVersion,
        installedSdkFluxerCommit,
        installedSdkPath: installedSdkDir,
        installedSdkSourcePath: existsSync(sourcePath) ? sourcePath : undefined,
        installedAgentsGuidePath: existsSync(agentsPath) ? agentsPath : undefined,
        installedEffectVersion: installedPackageVersion(project, "effect"),
        installedTypeScriptVersion: installedPackageVersion(project, "typescript"),
        installedTypesNodeVersion: installedPackageVersion(project, "@types/node"),
        packageManager: detectPackageManager(project),
        hasTsConfig: existsSync(join(project, "tsconfig.json")),
        doctor: inspectProject(project, packageRoot, nodeVersion, options),
    }
}

function summarizeChecks(checks: readonly DoctorCheck[]): DoctorSummary {
    let pass = 0
    let warn = 0
    let fail = 0
    for (const check of checks) {
        if (check.status === "pass") pass += 1
        else if (check.status === "warn") warn += 1
        else fail += 1
    }
    return { pass, warn, fail }
}

/** Replace the user's home directory prefix with `~` so CLI and triage output never leaks usernames */
export function redactHomePath(target: string, home: string): string {
    if (!home) return target
    const normalizedHome = home.replace(/[/\\]+$/, "")
    if (!normalizedHome || normalizedHome === "/" || /^[A-Za-z]:$/.test(normalizedHome)) return target
    if (/^[A-Za-z]:[/\\]/.test(normalizedHome)) {
        const homeLower = normalizedHome.replaceAll("\\", "/").toLowerCase()
        const targetLower = target.replaceAll("\\", "/").toLowerCase()
        if (targetLower === homeLower) return "~"
        const sep = target[normalizedHome.length]
        if (targetLower.startsWith(homeLower) && (sep === "/" || sep === "\\"))
            return `~${target.slice(normalizedHome.length)}`
        return target
    }
    if (target === normalizedHome) return "~"
    const sep = target[normalizedHome.length]
    if (target.startsWith(normalizedHome) && (sep === "/" || sep === "\\"))
        return `~${target.slice(normalizedHome.length)}`
    return target
}

function parseDoctorArguments(args: readonly string[]):
    | {
          readonly compare?: string
          readonly projects?: string
          readonly asJson: boolean
          readonly strict: boolean
          readonly dir: string | undefined
          readonly mode: DoctorInspectOptions["mode"]
      }
    | "help"
    | { readonly error: string } {
    const files: { compare?: string; projects?: string } = {}
    let asJson = false
    let strict = false
    let mode: DoctorInspectOptions["mode"]
    let dir: string | undefined
    for (let index = 0; index < args.length; index += 1) {
        const arg = args[index] ?? ""
        if (isHelpFlag(arg)) return "help"
        const { flag, inlineValue } = splitOption(arg)
        if (flag === "--json") {
            if (inlineValue !== undefined) return { error: "The --json option does not take a value" }
            if (asJson) return { error: "The --json option was passed more than once" }
            asJson = true
        } else if (flag === "--strict") {
            if (inlineValue !== undefined) return { error: "The --strict option does not take a value" }
            if (strict) return { error: "The --strict option was passed more than once" }
            strict = true
        } else if (flag === "--offline" || flag === "--launch") {
            if (inlineValue !== undefined) return { error: `The ${flag} option does not take a value` }
            if (mode !== undefined) return { error: "Choose only one of --offline and --launch" }
            mode = flag === "--offline" ? "offline" : "launch"
        } else if (flag === "--compare" || flag === "--projects") {
            const key = flag === "--compare" ? "compare" : "projects"
            const { value, nextIndex } = readOptionValue(args, index, inlineValue)
            if (files[key] !== undefined || !value?.trim() || value.startsWith("-"))
                return { error: `Pass ${flag} once with a file path` }
            files[key] = value
            index = nextIndex
        } else if (flag === "--dir") {
            if (dir !== undefined) return { error: "The --dir option was passed more than once" }
            const { value, nextIndex } = readOptionValue(args, index, inlineValue)
            if (value === undefined || value.trim() === "" || value.startsWith("-"))
                return { error: "The --dir option requires a folder path" }
            dir = value
            index = nextIndex
        } else {
            return { error: `Unknown argument "${arg}" for doctor` }
        }
    }
    if (files.projects && (files.compare || dir)) return { error: "Use --projects without --dir or --compare" }
    return { asJson, strict, dir, mode, ...files }
}

function firstFinding(report: DoctorJsonReport) {
    return report.checks.find((c) => c.status === "fail") ?? report.checks.find((c) => c.status === "warn")
}

function nextStep(report: DoctorJsonReport) {
    const first = firstFinding(report)
    if (first) return first.fix ?? first.message
    return report.mode === "launch" ? "Start the bot when ready" : "Run the project's offline tests"
}

function checkStatuses(input: unknown) {
    if (!Array.isArray(input) || !input.length) return undefined
    const map = new Map<string, DoctorStatus>()
    for (const check of input as unknown[]) {
        if (
            !check ||
            typeof check !== "object" ||
            !("id" in check) ||
            typeof check.id !== "string" ||
            !check.id.trim() ||
            map.has(check.id) ||
            !("status" in check) ||
            (check.status !== "pass" && check.status !== "fail" && check.status !== "warn")
        )
            return undefined
        map.set(check.id, check.status)
    }
    return map
}

function compareDoctor(file: string, current: DoctorJsonReport) {
    const read = readCliFile(file)
    if ("error" in read) return { skipped: read.error }
    let previous: unknown
    try {
        previous = JSON.parse(read.text)
    } catch {
        // allow-silent: A malformed baseline cannot invalidate today's result
        return { skipped: "Expected a saved doctor JSON report" }
    }
    if (
        !previous ||
        typeof previous !== "object" ||
        !("schemaVersion" in previous) ||
        previous.schemaVersion !== 1 ||
        !("mode" in previous) ||
        previous.mode !== current.mode ||
        !("strict" in previous) ||
        previous.strict !== current.strict
    )
        return { skipped: "Missing or different check mode or strictness" }
    const before = checkStatuses("checks" in previous ? previous.checks : undefined)
    const after = checkStatuses(current.checks)
    if (!before || !after) return { skipped: "Expected unique check IDs and valid statuses" }
    const changes = []
    let stillPassing = 0
    for (const id of new Set([...before.keys(), ...after.keys()])) {
        const from = before.get(id) ?? null
        const to = after.get(id) ?? null
        if (from === to) {
            if (to === "pass") stillPassing++
            continue
        }
        const kind = to === "pass" || to === null ? (from === "pass" || from === null ? "coverage" : "resolved") : "new"
        changes.push({ id, from, to, kind })
    }
    const versions = "versions" in previous ? previous.versions : null
    const previousSdk =
        versions &&
        typeof versions === "object" &&
        "installedSdk" in versions &&
        typeof versions.installedSdk === "string"
            ? maskText(versions.installedSdk)
            : null
    return { changes, stillPassing, previousSdk }
}

function comparisonLines(comparison: ReturnType<typeof compareDoctor>, report: DoctorJsonReport) {
    if (comparison.skipped) return [`Not compared: ${comparison.skipped}`]
    const before = comparison.previousSdk ?? "unknown"
    const now = report.versions.installedSdk ?? "unknown"
    const lines = [
        `Since the saved report   ${before === now ? `still Fluxerly ${now}` : `Fluxerly ${before} to ${now}`}, ${countLabel(comparison.stillPassing ?? 0, "check")} still passing`,
    ]
    for (const { kind, id, from, to } of comparison.changes ?? []) {
        const current = report.checks.find((item) => item.id === id)
        if (kind === "new") lines.push(`New       ${current?.message ?? id}`)
        else if (kind === "resolved") lines.push(`Fixed     ${passedLabels.get(id) ?? id}`)
        else
            lines.push(
                `Changed   ${passedLabels.get(id) ?? id}, ${from ?? "not checked"} before and ${to ?? "not checked"} now`,
            )
    }
    return lines
}

/** What a check stands for in a word or two, since only the ones that failed need a sentence */
const passedLabels: ReadonlyMap<string, string> = new Map([
    ["esm", "ES modules"],
    ["agents", "agent rules"],
    ["gitignore", ".gitignore"],
    ["env-token", "bot token"],
    ["env-file", ".env"],
    ["types-node", "Node.js types"],
    ["typescript", "TypeScript"],
    ["effect", "Effect"],
    ["tsconfig", "tsconfig.json"],
    ["sdk-dependency", "SDK dependency"],
])

function passedLabel({ id }: DoctorCheck, { versions }: DoctorJsonReport) {
    if (id === "node") return `Node.js ${versions.node}`
    if (id === "sdk-version") return `Fluxerly ${versions.installedSdk}`
    return passedLabels.get(id) ?? id
}

function verdict({ ok, mode, checks, summary: { pass, warn, fail } }: DoctorJsonReport) {
    const online = checks.some((check) => check.id === "env-token" && check.status === "pass")
    const ready = mode === "launch" ? "Ready to launch" : online ? "Ready" : "Ready for offline tests"
    if (ok) return warn ? `${ready}   ${countLabel(warn, "warning")}` : `${ready}   ${countLabel(pass, "check")} passed`
    const open = fail || warn
    return `${mode === "launch" ? "Not ready to launch" : "Not ready"}   ${open} of ${countLabel(pass + warn + fail, "check")} ${open === 1 ? "needs" : "need"} you${fail ? "" : ", counting warnings"}`
}

const findingLabels = { pass: "OK  ", warn: "WARN", fail: "FAIL" }

/** The verdict first, then what needs a person with its way out, and what is fine in one quiet line */
function writeDoctorReport(
    report: DoctorJsonReport,
    env: DoctorEnvironment,
    target: string,
    comparison?: ReturnType<typeof compareDoctor>,
    dir?: string,
) {
    const theme = createCliTheme(env.output, { env: env.env, platform: env.platform })
    const lines = [verdict(report)]
    if (theme.capabilities.isTTY) lines.push(theme.muted(redactHomePath(target, env.homedir ?? homedir())))
    const findings = report.checks
        .filter((check) => check.status !== "pass")
        .toSorted((one, other) => Number(other.status === "fail") - Number(one.status === "fail"))
    for (const { status, message, fix } of findings) {
        lines.push("", `${findingLabels[status]}  ${message}`)
        if (fix && fix !== message) lines.push(`      ${fix}`)
    }
    const passed = report.checks.filter((check) => check.status === "pass")
    // A declared range says nothing more once the installed version is known to fit
    const known = passed.some((check) => check.id === "sdk-version") ? ["sdk-dependency"] : []
    const labels = passed.filter(({ id }) => !known.includes(id)).map((check) => passedLabel(check, report))
    if (labels.length) lines.push("", theme.muted(`Fine  ${labels.join(", ")}`))
    if (comparison) lines.push("", ...comparisonLines(comparison, report))
    const crash = recentCrash(target)
    if (crash)
        lines.push(
            "",
            `The bot crashed ${crashAge(crash)}. Run ${localCliPrefix(target)} triage${directoryFlag(dir, env.platform)} --log-only to see why`,
        )
    if (!findings.length) lines.push("", nextStep(report))
    const state = report.ok ? "pass" : report.summary.fail ? "fail" : "warn"
    const text = lines.map((line) => maskText(line)).join("\n")
    env.output.write(wrapCliText(theme.report(`${text}\n`, state), env.output))
}

function projectBatch(
    file: string,
    env: DoctorEnvironment,
    options: { asJson: boolean; strict: boolean; mode: DoctorInspectOptions["mode"] },
) {
    const loaded = readCliFile(resolve(env.project, file))
    if ("error" in loaded) return loaded
    const paths = loaded.text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
    if (!paths.length || paths.some((path) => path.startsWith("-") || path.includes("\0")))
        return { error: "Use one valid project folder per line" }
    const projects = paths.map((path) => {
        const target = resolve(env.project, path)
        const error = validateTargetDirectory(target)
        if (error) return { path, report: { schemaVersion: 1, ok: false, error } }
        const report = projectReport(target, env, options.strict, {
            dir: path,
            ...(options.mode && { mode: options.mode }),
        })
        return { path, report: report.ok ? report : { ...report, error: firstFinding(report)?.message } }
    })
    const passed = projects.filter((item) => item.report.ok).length
    const ok = passed === projects.length
    const summary = { total: projects.length, passed, failed: projects.length - passed }
    const title = `${passed} of ${summary.total} projects passed`
    if (options.asJson)
        env.output.write(cliJson({ schemaVersion: 1, ok, summary, projects }, ok ? undefined : title, 2))
    else {
        const lines = [title, ""]
        const wide = Math.max(...projects.map(({ path }) => path.length))
        for (const { path, report } of projects) {
            const finding = "checks" in report ? firstFinding(report) : undefined
            const state = !("checks" in report) ? "FAIL" : finding ? findingLabels[finding.status] : findingLabels.pass
            // The path stands in front already
            const said =
                "checks" in report
                    ? finding?.message
                    : report.error.replace(/^Project (?:folder|path) ".*" /, "The folder ")
            lines.push(`${state}  ${path.padEnd(wide)}   ${said ?? ""}`.trimEnd())
            if (finding?.fix) lines.push(`      ${" ".repeat(wide)}   ${finding.fix}`)
        }
        if (options.strict && !ok) lines.push("", "Warnings count as failures with --strict")
        const theme = createCliTheme(env.output, { env: env.env, platform: env.platform })
        const text = lines.map((line) => maskText(line)).join("\n")
        env.output.write(wrapCliText(theme.report(`${text}\n`, ok ? "pass" : "fail"), env.output))
    }
    return { code: ok ? (0 as const) : (1 as const) }
}

function validateTargetDirectory(targetProject: string): string | undefined {
    let stats
    try {
        stats = statSync(targetProject)
    } catch {
        // allow-silent: Missing or inaccessible --dir target is returned as an error message
        return `Project folder "${targetProject}" was not found`
    }
    if (!stats.isDirectory()) return `Project path "${targetProject}" is not a directory`
    return undefined
}

/** Shared strictness and version reporting for doctor and the offline audit */
export function projectReport(
    targetProject: string,
    environment: DoctorEnvironment,
    strict: boolean,
    options: Pick<DoctorInspectOptions, "mode" | "dir" | "entry">,
): DoctorJsonReport {
    const nodeVersion = environment.nodeVersion ?? process.versions.node
    const report = inspectProject(targetProject, environment.packageRoot, nodeVersion, {
        cwd: environment.project,
        ...options,
        ...(environment.env === undefined ? {} : { env: environment.env }),
        ...(environment.platform === undefined ? {} : { platform: environment.platform }),
    })
    const summary = summarizeChecks(report.checks)
    const ok = summary.fail === 0 && (!strict || summary.warn === 0)
    const sdkManifest = readJson(join(environment.packageRoot, "package.json"))
    const cliVersion = typeof sdkManifest?.version === "string" ? sdkManifest.version : undefined

    const installedSdkVersion = installedPackageVersion(targetProject, "@neontechspace/fluxerly")
    return {
        schemaVersion: 1,
        mode: options.mode ?? "default",
        strict,
        ok,
        summary,
        versions: {
            cli: cliVersion ?? null,
            installedSdk: installedSdkVersion ?? null,
            node: nodeVersion,
            pinnedFluxerCommit,
        },
        checks: report.checks,
    }
}

/** Run `fluxerly doctor` and return its exit code, "help" or "usage" */
export function runDoctor(args: readonly string[], environment: DoctorEnvironment): 0 | 1 | "usage" | "help" {
    const writeError = createCliErrorWriter(environment.errorOutput, {
        env: environment.env,
        platform: environment.platform,
    })

    const parsed = parseDoctorArguments(args)
    if (parsed === "help") return "help"
    if ("error" in parsed) {
        writeError(parsed.error)
        return "usage"
    }
    if (parsed.projects) {
        const result = projectBatch(parsed.projects, environment, parsed)
        if ("error" in result) {
            writeError(result.error)
            return 1
        }
        return result.code
    }
    const { asJson, strict, dir, mode } = parsed
    const targetProject =
        dir !== undefined ? (isAbsolute(dir) ? dir : resolve(environment.project, dir)) : environment.project
    if (dir !== undefined) {
        const dirError = validateTargetDirectory(targetProject)
        if (dirError !== undefined) {
            writeError(dirError)
            return 1
        }
    }

    const payload = projectReport(targetProject, environment, strict, { ...(mode && { mode }), ...(dir && { dir }) })
    const comparison = parsed.compare ? compareDoctor(resolve(environment.project, parsed.compare), payload) : undefined
    if (asJson)
        environment.output.write(
            cliJson(
                { ...payload, ...(comparison && { comparison }) },
                payload.ok ? undefined : firstFinding(payload)?.message,
                2,
            ),
        )
    else writeDoctorReport(payload, environment, targetProject, comparison, dir)
    return payload.ok ? 0 : 1
}
