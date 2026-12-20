/**
 * Runs `fluxerly doctor [--dir <folder>] [--json] [--strict] [--offline | --launch]`: A project verifier for
 * Fluxerly bots. Checks Node.js version, ESM module setup, installed SDK/TypeScript/Effect versions, tsconfig.json,
 * static imports, agent instructions, .gitignore protection and .env key presence and permissions without exposing
 * secret values or contacting Fluxer
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { checkAgentsSection, checkCursorRule, checkSkillFile } from "./agents-section.js"
import { isHelpFlag, readOptionValue, splitOption } from "./cli-args.js"
import { createCliErrorWriter, createCliTheme, type CliStreamLike, type CliTheme } from "./cli-theme.js"
import { pinnedFluxerCommit } from "./fluxer-pin.js"
import { isSupportedNodeVersion, minimumNode } from "./node-version.js"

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

type EnvFileTokenState = "missing" | "unreadable" | "empty" | "scheme" | "set"

export type DotEnvTokenResult =
    | { readonly state: "missing" | "unreadable" | "empty" | "scheme" }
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
    if (lastValue === undefined || lastValue.length === 0) return { state: "empty" }
    if (/^(?:bot|bearer)\s+/i.test(lastValue)) return { state: "scheme" }
    return { state: "set", value: lastValue }
}

function readEnvFileTokenState(project: string): EnvFileTokenState {
    return readDotEnvToken(project).state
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
        if (!value) checks.push({ id, status: "fail", message: `Set ${key} before starting the bot` })
        else if (key === "FLUXER_BOT_TOKEN" && /^(?:bot|bearer)\s+/i.test(value))
            checks.push({ id, status: "fail", message: "Use the raw FLUXER_BOT_TOKEN without an authorization prefix" })
        else if (key.endsWith("_ID") && !/^[1-9]\d*$/.test(value))
            checks.push({ id, status: "fail", message: `Set ${key} to a positive decimal ID` })
        else checks.push({ id, status: "pass", message: `${key} is set` })
    }
    return checks
}

function readShellTokenState(
    env: Readonly<Record<string, string | undefined>> | undefined,
): "unset" | "scheme" | "set" {
    const raw = env?.FLUXER_BOT_TOKEN?.trim()
    if (!raw) return "unset"
    if (/^(?:bot|bearer)\s+/i.test(raw)) return "scheme"
    return "set"
}

function checkEnvPermissions(project: string, platform: NodeJS.Platform): DoctorCheck | undefined {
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
            fix: "Run chmod 600 .env so only the owner can read bot secrets",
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
        if (existsSync(envPath))
            checks.push({
                id: "env-token",
                status: "pass",
                message: "The .env file is present (contents not read by triage)",
            })
        else
            checks.push({
                id: "env-token",
                status: "warn",
                message: "The .env file was not found (not needed for createTestBot tests, required to connect)",
                fix: "Create .env with FLUXER_BOT_TOKEN=... and run with node --env-file=.env",
            })
    } else {
        const fileState = readEnvFileTokenState(project)
        const shellState = readShellTokenState(options?.env)
        if (fileState === "scheme")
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
                message: "The .env file was not found (not needed for createTestBot tests, required to connect)",
                fix: "Create .env with FLUXER_BOT_TOKEN=... and run with node --env-file=.env, or set FLUXER_BOT_TOKEN in the environment",
            })
        else
            checks.push({
                id: "env-token",
                status: "warn",
                message: "FLUXER_BOT_TOKEN is empty in .env (not needed for createTestBot tests, required to connect)",
                fix: "Set FLUXER_BOT_TOKEN in .env before running the bot against Fluxer",
            })
    }

    const permissionCheck = checkEnvPermissions(project, platform)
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
            fix: `Verify node -v reports Node.js ${minimumNode.major}.${minimumNode.minor}.0 or newer`,
        }
    if (supported)
        return {
            id: "node",
            status: "pass",
            message: `Node.js ${nodeVersion} meets >=${minimumNode.major}.${minimumNode.minor}.0`,
        }
    return {
        id: "node",
        status: "fail",
        message: `Node.js ${nodeVersion} is below the required ${minimumNode.major}.${minimumNode.minor}.0`,
        fix: `Install Node.js ${minimumNode.major}.${minimumNode.minor} or newer from https://nodejs.org`,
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
    readonly manifest: Record<string, unknown>
    readonly cliSdkManifest: Record<string, unknown> | undefined
    readonly installedSdkDir: string | undefined
    readonly installedSdkManifest: Record<string, unknown> | undefined
    readonly peerRange: string
}): readonly DoctorCheck[] {
    const { project, manifest, cliSdkManifest, installedSdkDir, installedSdkManifest, peerRange } = options
    const checks: DoctorCheck[] = []
    const declaresSdk = dependencyRange(manifest, "@neontechspace/fluxerly") !== undefined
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
                    fix: `Run ${pm} install to populate node_modules/@neontechspace/fluxerly`,
                })
            else
                checks.push({
                    id: "installed-sdk",
                    status: "warn",
                    message: "Dependencies are not installed in node_modules yet",
                    fix: `Run ${pm} install before running or type-checking the bot`,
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
            fix: `Run ${pm} install to populate node_modules/@neontechspace/fluxerly`,
        })
    }

    const cliVersion = typeof cliSdkManifest?.version === "string" ? cliSdkManifest.version : undefined
    if (cliVersion !== undefined && installedSdkVersion !== undefined && cliVersion !== installedSdkVersion) {
        checks.push({
            id: "sdk-version-drift",
            status: "warn",
            message: `Running CLI version ${cliVersion} differs from installed @neontechspace/fluxerly ${installedSdkVersion}`,
            fix: `Run ${localCliPrefix(project)} doctor or align the installed @neontechspace/fluxerly version`,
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

function scanSourceImports(content: string): SourceImportScan {
    const tokens = tokenizeSource(content)
    let hasRequireSdk = false
    let hasDeepImport = false
    let hasEffectSubpath = false

    const recordImportSpecifier = (specifier: string) => {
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

function collectProjectSourceFiles(root: string, maxFiles = 100): readonly string[] {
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
            if (found.length >= maxFiles) break
            if (entry.isDirectory()) {
                if (current.depth < 3 && !skippedSourceDirs.has(entry.name) && !entry.name.startsWith("."))
                    queue.push({ dir: join(current.dir, entry.name), depth: current.depth + 1 })
                continue
            }
            if (entry.isFile() && sourceFilePattern.test(entry.name)) found.push(join(current.dir, entry.name))
        }
    }
    return found
}

function checkSourceImports(
    project: string,
    sourceFiles: readonly string[],
    manifest: Record<string, unknown> | undefined,
    peerRange: string,
): readonly DoctorCheck[] {
    const requireMatches: string[] = []
    const deepMatches: string[] = []
    const effectMatches: string[] = []
    for (const file of sourceFiles) {
        let content: string
        try {
            if (statSync(file).size > 256_000) continue
            content = readFileSync(file, "utf8")
        } catch {
            // allow-silent: Unreadable files are skipped during best-effort static import scan
            continue
        }
        if (content.length > 256_000 || !content.includes("@neontechspace/fluxerly")) continue
        const rel = file.startsWith(project) ? file.slice(project.length).replace(/^[/\\]/, "") : file
        const scanned = scanSourceImports(content)
        if (scanned.hasRequireSdk) requireMatches.push(rel)
        if (scanned.hasDeepImport) deepMatches.push(rel)
        if (scanned.hasEffectSubpath) effectMatches.push(rel)
    }
    const checks: DoctorCheck[] = []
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
            fix: 'Import only from "@neontechspace/fluxerly", "@neontechspace/fluxerly/effect", "@neontechspace/fluxerly/testing" or "@neontechspace/fluxerly/effect/testing"',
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
    command: string,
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
                    fix: `Repair the ${fluxerlyStartMarker} and ${fluxerlyEndMarker} markers and run ${command} --dir <workspace-root>`,
                }
            return {
                id: "agents",
                status: "warn",
                message: "Workspace AGENTS.md Fluxerly section is out of date",
                fix: `Run ${command} --dir <workspace-root> to sync the installed SDK's rules into AGENTS.md`,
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
    command: string,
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
                fix: `Repair the ${fluxerlyStartMarker} and ${fluxerlyEndMarker} markers and run ${command}`,
            }
        if (status === "missing") {
            const inherited = checkWorkspaceAgentsSection(workspaceRoots, agentsSdkRoot, command)
            if (inherited) return inherited
            return {
                id: "agents",
                status: "warn",
                message: "AGENTS.md has no Fluxerly section",
                fix: `Run ${command} to sync the installed SDK's rules into AGENTS.md`,
            }
        }
        return {
            id: "agents",
            status: "warn",
            message: "AGENTS.md Fluxerly section is out of date",
            fix: `Run ${command} to sync the installed SDK's rules into AGENTS.md`,
        }
    } catch {
        // allow-silent: Unreadable AGENTS.md is reported as a doctor warning instead of crashing
        return {
            id: "agents",
            status: "warn",
            message: "The AGENTS.md file could not be read",
            fix: `Check permissions on AGENTS.md and run ${command}`,
        }
    }
}

function checkAgents(
    project: string,
    packageRoot: string,
    installedSdkDir: string | undefined,
): readonly DoctorCheck[] {
    const checks: DoctorCheck[] = []
    const agentsSdkRoot = installedSdkDir && hasValidAgentsGuide(installedSdkDir) ? installedSdkDir : packageRoot
    const command = `${localCliPrefix(project)} agents`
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
                const dirFlag = foundDir !== project ? " --dir <workspace-root>" : ""
                checks.push({
                    id,
                    status: "warn",
                    message: `${fileName} does not reference AGENTS.md`,
                    fix: `Run ${command}${dirFlag} --target ${target} or ${manualFix}`,
                })
            }
        } catch {
            // allow-silent: Skip unreadable optional tool instruction files
        }
    }

    for (const dir of candidateDirs) {
        try {
            const skillStatus = checkSkillFile(dir, agentsSdkRoot)
            if (skillStatus === "missing") continue
            if (skillStatus === "stale") {
                const dirFlag = dir !== project ? " --dir <workspace-root>" : ""
                checks.push({
                    id: "agents-skill",
                    status: "warn",
                    message: "The .agents/skills/fluxerly/SKILL.md file is out of date",
                    fix: `Run ${command}${dirFlag} --target skill to refresh the installed SDK's agent skill`,
                })
            }
            break
        } catch {
            // allow-silent: Skip unreadable optional skill file
        }
    }

    for (const dir of candidateDirs) {
        try {
            const cursorStatus = checkCursorRule(dir, agentsSdkRoot)
            if (cursorStatus === "missing") continue
            if (cursorStatus === "stale") {
                const dirFlag = dir !== project ? " --dir <workspace-root>" : ""
                checks.push({
                    id: "agents-cursor",
                    status: "warn",
                    message: "The .cursor/rules/fluxerly.mdc file is out of date",
                    fix: `Run ${command}${dirFlag} --target cursor to refresh the installed SDK's Cursor rule`,
                })
            }
            break
        } catch {
            // allow-silent: Skip unreadable optional Cursor rule file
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
    const sourceFiles = collectProjectSourceFiles(project)

    if (!existsSync(manifestPath))
        checks.push({
            id: "package-json",
            status: "fail",
            message: "The package.json file was not found in the project folder",
            fix: 'Run fluxerly init or create a package.json with "type": "module"',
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

        checks.push(...checkTypeScript(project, manifest, sourceFiles))
        checks.push(...checkTsConfig(project))
        const effectCheck = checkEffectPeer(manifest, peerRange)
        if (effectCheck) checks.push(effectCheck)
        checks.push(
            ...checkInstalledVersions({
                project,
                manifest,
                cliSdkManifest,
                installedSdkDir,
                installedSdkManifest,
                peerRange,
            }),
        )
    }

    checks.push(...checkSourceImports(project, sourceFiles, manifest, peerRange))
    checks.push(...checkAgents(project, packageRoot, installedSdkDir))
    checks.push(checkGitignore(project))
    if (options?.mode) {
        if (options.mode === "launch") checks.push(...launchSettings(project, options.env ?? process.env))
        const permissions = checkEnvPermissions(project, options.platform ?? process.platform)
        if (permissions) checks.push(permissions)
    } else checks.push(...checkEnvToken(project, options))

    return { ok: checks.every((check) => check.status !== "fail"), checks }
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

type DoctorSectionTitle = "Runtime and packages" | "TypeScript and imports" | "Project hygiene"

const runtimeSectionIds = new Set([
    "node",
    "package-json",
    "esm",
    "sdk-dependency",
    "installed-sdk",
    "sdk-version-drift",
    "effect",
    "installed-effect",
])

const typeScriptSectionIds = new Set([
    "typescript",
    "types-node",
    "installed-typescript",
    "tsconfig",
    "tsconfig-module",
    "tsconfig-module-resolution",
    "tsconfig-types",
    "tsconfig-strict",
    "tsconfig-erasable",
    "tsconfig-verbatim-module-syntax",
    "source-require",
    "source-deep-import",
    "source-effect-peer",
])

function groupChecksBySection(
    checks: readonly DoctorCheck[],
): readonly { readonly title: DoctorSectionTitle; readonly checks: readonly DoctorCheck[] }[] {
    const runtime: DoctorCheck[] = []
    const typeScript: DoctorCheck[] = []
    const hygiene: DoctorCheck[] = []
    for (const check of checks) {
        if (runtimeSectionIds.has(check.id)) runtime.push(check)
        else if (typeScriptSectionIds.has(check.id)) typeScript.push(check)
        else hygiene.push(check)
    }
    return (
        [
            { title: "Runtime and packages", checks: runtime },
            { title: "TypeScript and imports", checks: typeScript },
            { title: "Project hygiene", checks: hygiene },
        ] as const
    ).filter((section) => section.checks.length > 0)
}

function parseDoctorArguments(args: readonly string[]):
    | {
          readonly asJson: boolean
          readonly strict: boolean
          readonly dir: string | undefined
          readonly mode: DoctorInspectOptions["mode"]
      }
    | "help"
    | { readonly error: string } {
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
    return { asJson, strict, dir, mode }
}

function writePlainDoctorReport(
    output: NodeJS.WritableStream,
    checks: readonly DoctorCheck[],
    summary: DoctorSummary,
    strict: boolean,
): void {
    const labels: Record<DoctorStatus, string> = { pass: "OK  ", warn: "WARN", fail: "FAIL" }
    for (const check of checks) {
        output.write(`[${labels[check.status]}] (${check.id}) ${check.message}\n`)
        if (check.fix) output.write(`       Fix: ${check.fix}\n`)
    }
    const summaryLine = `${summary.pass} passed, ${summary.warn} warning${summary.warn === 1 ? "" : "s"}, ${summary.fail} failed`
    const strictNote = strict && summary.fail === 0 && summary.warn > 0 ? " (strict mode)" : ""
    output.write(`\n${summaryLine}${strictNote}\n`)
    if (summary.fail > 0) output.write("Next: Run fluxerly triage to investigate failures with a coding agent\n")
}

interface TtyDoctorRenderOptions {
    readonly output: NodeJS.WritableStream & CliStreamLike
    readonly theme: CliTheme
    readonly checks: readonly DoctorCheck[]
    readonly summary: DoctorSummary
    readonly strict: boolean
    readonly cliVersion: string | undefined
    readonly targetProject: string
    readonly home: string
}

function writeTtyDoctorReport(options: TtyDoctorRenderOptions): void {
    const { output, theme, checks, summary, strict, cliVersion, targetProject, home } = options
    const banner = theme.renderBanner({
        version: cliVersion,
        subtitle: "Offline project check",
        detail: redactHomePath(targetProject, home),
        hint: "Offline only. No network calls and secrets stay hidden",
    })
    if (banner) output.write(`${banner}\n`)

    const badges: Record<DoctorStatus, string> = {
        pass: theme.success(`${theme.symbols.pass} OK  `),
        warn: theme.gold(`${theme.symbols.warn} WARN`),
        fail: theme.error(`${theme.symbols.fail} FAIL`),
    }
    const sections = groupChecksBySection(checks)
    const idWidth = Math.min(
        18,
        checks.reduce((max, check) => Math.max(max, check.id.length), 0),
    )
    sections.forEach((section, sectionIndex) => {
        if (sectionIndex > 0) output.write("\n")
        output.write(`${theme.bold(theme.violet(section.title))}\n`)
        for (const check of section.checks) {
            const idLabel = check.id.length < idWidth ? check.id.padEnd(idWidth) : check.id
            output.write(`${badges[check.status]}  ${theme.faint(idLabel)}  ${check.message}\n`)
            if (check.fix) output.write(`        ${theme.faint("Fix:")} ${theme.muted(check.fix)}\n`)
        }
    })

    const summaryParts = [
        theme.success(`${summary.pass} passed`),
        summary.warn > 0
            ? theme.gold(`${summary.warn} warning${summary.warn === 1 ? "" : "s"}`)
            : theme.faint("0 warnings"),
        summary.fail > 0 ? theme.error(`${summary.fail} failed`) : theme.faint("0 failed"),
    ]
    if (strict && summary.fail === 0 && summary.warn > 0) summaryParts.push(theme.gold("(strict mode)"))
    output.write(`\n${summaryParts.join(theme.faint("  "))}\n`)
    if (summary.fail > 0)
        output.write(
            `${theme.cyan(theme.symbols.pointer)} ${theme.muted("Next: Run")} ${theme.cyanLight("fluxerly triage")} ${theme.muted("to investigate failures with a coding agent")}\n`,
        )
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
    mode?: DoctorInspectOptions["mode"],
): DoctorJsonReport {
    const nodeVersion = environment.nodeVersion ?? process.versions.node
    const report = inspectProject(targetProject, environment.packageRoot, nodeVersion, {
        ...(mode === undefined ? {} : { mode }),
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

    const payload = projectReport(targetProject, environment, strict, mode)
    const { summary, ok } = payload
    if (asJson) {
        environment.output.write(`${JSON.stringify(payload, null, 2)}\n`)
        return ok ? 0 : 1
    }

    const theme = createCliTheme(environment.output, { env: environment.env, platform: environment.platform })
    if (theme.capabilities.color === "none") {
        writePlainDoctorReport(environment.output, payload.checks, summary, strict)
        return ok ? 0 : 1
    }

    writeTtyDoctorReport({
        output: environment.output,
        theme,
        checks: payload.checks,
        summary,
        strict,
        cliVersion: payload.versions.cli ?? undefined,
        targetProject,
        home: environment.homedir ?? homedir(),
    })
    return ok ? 0 : 1
}
