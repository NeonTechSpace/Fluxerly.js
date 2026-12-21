import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { fileURLToPath, pathToFileURL } from "node:url"
import { afterEach, expect } from "vitest"
import type { CliStreamLike } from "../../src/internal/cli-theme.js"
import { pinnedFluxerCommit } from "../../src/internal/fluxer-pin.js"

export const sdkRoot = fileURLToPath(new URL("../../", import.meta.url))
export const sdkVersion = (JSON.parse(readFileSync(join(sdkRoot, "package.json"), "utf8")) as { version: string })
    .version
const sdkAgentsGuide = readFileSync(join(sdkRoot, "agents/AGENTS.md"), "utf8")
const sdkAgentsSkill = readFileSync(join(sdkRoot, "agents/SKILL.md"), "utf8")

/** Run a single exported node:test replay against source through Vitest, including cleanup on failed assertions */
export async function runExportedTest(file: string, source: string): Promise<void> {
    const runnable = source.replace(
        'import { test } from "node:test"',
        "export const tests = []\nfunction test(_, fn) { tests.push(fn) }",
    )
    writeFileSync(file, runnable)
    type Hook = () => Promise<void>
    const { tests } = (await import(pathToFileURL(file).href)) as {
        tests: ((context: { after: (hook: Hook) => void }) => Promise<void>)[]
    }
    expect(tests).toHaveLength(1)
    const hooks: Hook[] = []
    const failures: unknown[] = []
    try {
        await tests[0]!({ after: (hook) => hooks.push(hook) })
    } catch (error) {
        failures.push(error)
    }
    try {
        for (const hook of hooks) await hook()
    } catch (error) {
        failures.push(error)
    }
    if (failures.length) throw failures[0]
}

/** Register an `afterEach` cleanup hook and return a factory for temporary test directories */
export function useTempDirs(defaultPrefix = "fluxerly-cli-test-"): (prefix?: string) => string {
    const tempDirs: string[] = []
    afterEach(() => {
        while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
    })
    return (prefix = defaultPrefix) => {
        const dir = mkdtempSync(join(tmpdir(), prefix))
        tempDirs.push(dir)
        return dir
    }
}

export interface CliStreamOverrides {
    readonly isTTY?: boolean
    readonly inputTTY?: boolean
    readonly errorTTY?: boolean
    readonly columns?: number
    readonly rows?: number
    readonly depth?: number
}

export interface CapturedCliStreams {
    readonly input: PassThrough & { isTTY?: boolean }
    readonly output: PassThrough & CliStreamLike
    readonly errorOutput: PassThrough & CliStreamLike
    readonly stdout: () => string
    readonly stderr: () => string
}

/** Create in-memory stdin, stdout and stderr streams with optional TTY capability overrides */
export function captureCliStreams(overrides: CliStreamOverrides = {}): CapturedCliStreams {
    const input = Object.assign(new PassThrough(), { isTTY: overrides.inputTTY ?? false })
    const output = new PassThrough() as PassThrough & {
        isTTY?: boolean
        columns?: number
        rows?: number
        hasColors?(): boolean
        getColorDepth?(): number
    }
    const errorOutput = new PassThrough() as PassThrough & {
        isTTY?: boolean
        hasColors?(): boolean
        getColorDepth?(): number
    }
    output.isTTY = overrides.isTTY ?? false
    if (overrides.columns !== undefined) output.columns = overrides.columns
    if (overrides.rows !== undefined) output.rows = overrides.rows
    output.hasColors = () => (overrides.depth ?? 0) >= 4
    output.getColorDepth = () => overrides.depth ?? 1
    errorOutput.isTTY = overrides.errorTTY ?? false
    errorOutput.hasColors = () => (overrides.errorTTY ? (overrides.depth ?? 0) >= 4 : false)
    errorOutput.getColorDepth = () => (overrides.errorTTY ? (overrides.depth ?? 1) : 1)
    let stdout = ""
    let stderr = ""
    output.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8")
    })
    errorOutput.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8")
    })
    return {
        input,
        output,
        errorOutput,
        stdout: () => stdout,
        stderr: () => stderr,
    }
}

export interface FakeInstalledSdkOptions {
    readonly peerEffect?: string
    readonly guide?: string
    readonly skill?: string | null
    readonly fluxerCommit?: string
}

/** Populate a fake `node_modules/@neontechspace/fluxerly` installation inside `rootDir` */
export function createFakeInstalledSdk(
    rootDir: string,
    version: string,
    options: FakeInstalledSdkOptions = {},
): string {
    const dir = join(rootDir, "node_modules/@neontechspace/fluxerly")
    mkdirSync(join(dir, "agents"), { recursive: true })
    mkdirSync(join(dir, "src/internal"), { recursive: true })
    writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
            name: "@neontechspace/fluxerly",
            version,
            ...(options.peerEffect === undefined
                ? { peerDependencies: { effect: "^4.1.2" } }
                : { peerDependencies: { effect: options.peerEffect } }),
        }),
    )
    writeFileSync(join(dir, "agents/AGENTS.md"), options.guide ?? sdkAgentsGuide)
    if (options.skill !== null) writeFileSync(join(dir, "agents/SKILL.md"), options.skill ?? sdkAgentsSkill)
    writeFileSync(
        join(dir, "src/internal/fluxer-pin.ts"),
        `export const pinnedFluxerCommit = "${options.fluxerCommit ?? pinnedFluxerCommit}" as const\n`,
    )
    return dir
}
