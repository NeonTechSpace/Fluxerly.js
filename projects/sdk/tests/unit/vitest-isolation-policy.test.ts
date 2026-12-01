import { globSync, readFileSync } from "node:fs"
import { dirname, matchesGlob, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, test, vi } from "vitest"
import { parseAst } from "vitest/node"
import vitestConfig from "../../vitest.config.js"
import { installQuietOutput } from "../support/quiet-output.js"
import { installWaitDeadline } from "../support/wait-deadline.js"

const sdkRoot = fileURLToPath(new URL("../../", import.meta.url))

interface AstNode {
    readonly type: string
    readonly [key: string]: unknown
}

function isAstNode(value: unknown): value is AstNode {
    return typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string"
}

function staticString(node: unknown): string | undefined {
    if (!isAstNode(node)) return undefined
    if (node.type === "Literal" && typeof node.value === "string") return node.value
    if (node.type === "TemplateLiteral") {
        const expressions = node.expressions as unknown[] | undefined
        const quasis = node.quasis as { value?: { cooked?: string; raw?: string } }[] | undefined
        if (expressions?.length === 0 && quasis?.length === 1) return quasis[0]?.value?.cooked ?? quasis[0]?.value?.raw
    }
    return undefined
}

function memberChain(node: unknown): string[] {
    if (!isAstNode(node)) return []
    if (node.type === "Identifier" && typeof node.name === "string") return [node.name]
    if (node.type === "MemberExpression") {
        const left = memberChain(node.object)
        if (left.length === 0) return []
        if (node.computed !== true && isAstNode(node.property) && node.property.type === "Identifier") {
            return [...left, String(node.property.name)]
        }
        if (node.computed === true) {
            const prop = staticString(node.property)
            if (prop !== undefined) return [...left, prop]
        }
    }
    return []
}

const isolationViMethods = new Set([
    "mock",
    "doMock",
    "unmock",
    "doUnmock",
    "resetModules",
    "importActual",
    "importMock",
    "hoisted",
    "stubGlobal",
    "stubEnv",
    "useFakeTimers",
    "setSystemTime",
])

const globalSpyRoots = new Set([
    "process",
    "console",
    "globalThis",
    "global",
    "Date",
    "Math",
    "Buffer",
    "URL",
    "fetch",
    "Object",
    "Reflect",
    "Error",
    "Promise",
    "setTimeout",
    "setInterval",
    "clearTimeout",
    "clearInterval",
    "performance",
])

const statefulProcessMethods = new Set([
    "on",
    "once",
    "off",
    "addListener",
    "removeListener",
    "removeAllListeners",
    "prependListener",
    "prependOnceListener",
    "setMaxListeners",
    "chdir",
    "exit",
    "kill",
])

// Test support helpers that mutate globals, install spies, fake timers or register module-level state
const statefulHelperImports = new Map<string, ReadonlySet<string>>([
    ["tests/support/hosted-discovery.ts", new Set(["stubFetchWithHostedDiscovery"])],
    ["tests/support/instance.ts", new Set(["startInstance", "startHostedLoopback", "stubFetchWithHostedDiscovery"])],
    ["tests/support/client-clock.ts", new Set(["sdkClock", "fakeHostTime"])],
    ["tests/support/clock.ts", new Set(["monotonicClock"])],
    ["tests/support/ws-redirect.ts", new Set(["*"])],
    ["tests/support/built-sdk.ts", new Set(["requireBuiltSdk"])],
    ["tests/live/support/harness.js", new Set(["*"])],
    ["tests/live/run-all.js", new Set(["*"])],
])

function normalizeHelperTarget(fileRel: string, specifier: string): string | undefined {
    if (!specifier.startsWith(".")) return undefined
    const resolved = relative(sdkRoot, resolve(dirname(resolve(sdkRoot, fileRel)), specifier)).replaceAll("\\", "/")
    if (statefulHelperImports.has(resolved)) return resolved
    const asTs = resolved.replace(/\.js$/, ".ts")
    if (statefulHelperImports.has(asTs)) return asTs
    return undefined
}

/** Report every isolation-requiring construct found in one test source file */
function scanIsolationRequirements(source: string, fileRel: string): string[] {
    const lang = fileRel.endsWith(".ts") || fileRel.endsWith(".mts") ? "ts" : "js"
    const program = parseAst(source, { lang }) as unknown as AstNode
    const reasons = new Set<string>()
    const importedBindings = new Set<string>()

    const recordModuleSpecifier = (specifier: string, specifiers?: readonly AstNode[]) => {
        if (
            specifier === "child_process" ||
            specifier === "node:child_process" ||
            specifier === "worker_threads" ||
            specifier === "node:worker_threads"
        ) {
            reasons.add(`import ${specifier}`)
        }
        const helper = normalizeHelperTarget(fileRel, specifier)
        if (helper !== undefined) {
            const blocked = statefulHelperImports.get(helper)!
            if (blocked.has("*") || specifiers === undefined) {
                reasons.add(`stateful helper ${helper}`)
            } else {
                for (const spec of specifiers) {
                    if (spec.type === "ImportNamespaceSpecifier" || spec.type === "ImportDefaultSpecifier") {
                        reasons.add(`stateful helper ${helper}`)
                    } else if (spec.type === "ImportSpecifier" && isAstNode(spec.imported)) {
                        const importedName =
                            spec.imported.type === "Identifier"
                                ? String(spec.imported.name)
                                : staticString(spec.imported)
                        if (importedName !== undefined && blocked.has(importedName)) {
                            reasons.add(`stateful helper ${helper}#${importedName}`)
                        }
                    }
                }
            }
        }
    }

    const walk = (node: AstNode) => {
        if (
            (node.type === "ImportDeclaration" ||
                node.type === "ExportNamedDeclaration" ||
                node.type === "ExportAllDeclaration") &&
            node.source
        ) {
            const specifier = staticString(node.source)
            const specifiers =
                node.type === "ImportDeclaration" ? ((node.specifiers as AstNode[] | undefined) ?? []) : undefined
            if (specifiers !== undefined) {
                for (const spec of specifiers) {
                    if (isAstNode(spec.local) && spec.local.type === "Identifier") {
                        importedBindings.add(String(spec.local.name))
                    }
                }
            }
            if (specifier !== undefined) recordModuleSpecifier(specifier, specifiers)
        }

        if (node.type === "ImportExpression") {
            const specifier = staticString(node.source)
            if (specifier !== undefined) recordModuleSpecifier(specifier)
        }

        if (node.type === "CallExpression") {
            const chain = memberChain(node.callee)
            const args = (node.arguments as unknown[] | undefined) ?? []
            if (chain[0] === "vi" && chain[1] !== undefined) {
                if (isolationViMethods.has(chain[1])) reasons.add(`vi.${chain[1]}`)
                if (chain[1] === "spyOn") {
                    const target = memberChain(args[0])
                    if (
                        target.length > 0 &&
                        (globalSpyRoots.has(target[0]!) ||
                            target.includes("prototype") ||
                            importedBindings.has(target[0]!))
                    ) {
                        reasons.add(`vi.spyOn(${target.join(".")})`)
                    }
                }
            }
            if (chain[0] === "process" && chain[1] !== undefined && statefulProcessMethods.has(chain[1])) {
                reasons.add(`process.${chain[1]}`)
            }
            const full = chain.join(".")
            if (
                full === "Object.defineProperty" ||
                full === "Object.defineProperties" ||
                full === "Reflect.defineProperty"
            ) {
                const target = memberChain(args[0]).join(".")
                if (
                    target === "globalThis" ||
                    target === "global" ||
                    target === "process" ||
                    target.startsWith("process.") ||
                    target === "console" ||
                    target.includes("prototype")
                ) {
                    reasons.add(`${full}(${target})`)
                }
            }
            if (full === "Object.assign") {
                const target = memberChain(args[0]).join(".")
                if (
                    target === "process.env" ||
                    target === "globalThis" ||
                    target === "global" ||
                    target === "process"
                ) {
                    reasons.add(`Object.assign(${target})`)
                }
            }
        }

        if (node.type === "AssignmentExpression") {
            const left = memberChain(node.left)
            if (left[0] === "process" || left[0] === "globalThis" || left[0] === "global" || left[0] === "console") {
                reasons.add(`assign ${left.slice(0, 2).join(".")}`)
            } else if (left.includes("prototype")) {
                reasons.add(`assign ${left.join(".")}`)
            }
        }

        if (node.type === "UnaryExpression" && node.operator === "delete") {
            const target = memberChain(node.argument)
            if (target[0] === "process" || target[0] === "globalThis" || target[0] === "global") {
                reasons.add(`delete ${target.slice(0, 2).join(".")}`)
            }
        }

        for (const [key, value] of Object.entries(node)) {
            if (key === "start" || key === "end") continue
            if (Array.isArray(value)) {
                for (const item of value) if (isAstNode(item)) walk(item)
            } else if (isAstNode(value)) {
                walk(value)
            }
        }
    }

    walk(program)
    return [...reasons].sort()
}

function importsRequireBuiltSdk(source: string, fileRel: string): boolean {
    const lang = fileRel.endsWith(".ts") || fileRel.endsWith(".mts") ? "ts" : "js"
    const program = parseAst(source, { lang }) as unknown as AstNode
    for (const statement of (program.body as AstNode[] | undefined) ?? []) {
        if (statement.type !== "ImportDeclaration") continue
        const specifier = staticString(statement.source)
        if (specifier === undefined || normalizeHelperTarget(fileRel, specifier) !== "tests/support/built-sdk.ts") {
            continue
        }
        for (const spec of (statement.specifiers as AstNode[] | undefined) ?? []) {
            if (
                spec.type === "ImportSpecifier" &&
                isAstNode(spec.imported) &&
                spec.imported.type === "Identifier" &&
                spec.imported.name === "requireBuiltSdk"
            ) {
                return true
            }
        }
    }
    return false
}

interface ProjectConfig {
    readonly test: {
        readonly name: string
        readonly pool?: string
        readonly isolate?: boolean
        readonly include?: readonly string[]
        readonly exclude?: readonly string[]
    }
}

const projects = vitestConfig.test.projects as readonly ProjectConfig[]
const defaultInclude = ["**/*.{test,spec}.?(c|m)[jt]s?(x)"]

function matchesProject(file: string, project: ProjectConfig): boolean {
    const include = project.test.include ?? defaultInclude
    const exclude = project.test.exclude ?? vitestConfig.test.exclude
    return (
        include.some((pattern) => matchesGlob(file, pattern)) && !exclude.some((pattern) => matchesGlob(file, pattern))
    )
}

function allSdkTestFiles(): string[] {
    return globSync("tests/**/*.{test,spec}.{ts,js,mts,mjs}", { cwd: sdkRoot })
        .map((file) => file.replaceAll("\\", "/"))
        .filter((file) => !file.startsWith("tests/packaging/") && !file.startsWith("tests/types/"))
        .sort()
}

describe("Vitest project split and isolation policy", () => {
    test("isolation scanner detects mocks, global stubs, fake timers, global spies and stateful helpers", () => {
        const flaggedSamples = [
            ['vi.mock("ws", () => ({}))', "tests/unit/sample.test.ts"],
            ['vi.doMock("ws", () => ({}))', "tests/unit/sample.test.ts"],
            ["vi.resetModules()", "tests/unit/sample.test.ts"],
            ['vi.stubGlobal("fetch", () => {})', "tests/unit/sample.test.ts"],
            ['vi.stubEnv("NODE_ENV", "test")', "tests/unit/sample.test.ts"],
            ["vi.useFakeTimers()", "tests/unit/sample.test.ts"],
            ['vi.spyOn(globalThis, "fetch")', "tests/unit/sample.test.ts"],
            ['vi.spyOn(process.stderr, "write")', "tests/unit/sample.test.ts"],
            ['vi.spyOn(Date, "now")', "tests/unit/sample.test.ts"],
            ['import * as mod from "./x.js"\nvi.spyOn(mod, "run")', "tests/unit/sample.test.ts"],
            ['process.env.FLUXER_TEST = "1"', "tests/unit/sample.test.ts"],
            ['process.on("unhandledRejection", () => {})', "tests/unit/sample.test.ts"],
            ["globalThis.fetch = customFetch", "tests/unit/sample.test.ts"],
            ['import { spawn } from "node:child_process"', "tests/unit/sample.test.ts"],
            [
                'import { stubFetchWithHostedDiscovery } from "../support/hosted-discovery.js"',
                "tests/unit/sample.test.ts",
            ],
            ['import { sdkClock } from "../support/client-clock.js"', "tests/unit/sample.test.ts"],
            ['import { acquireLock } from "./support/harness.js"', "tests/live/sample.test.js"],
        ] as const
        for (const [sample, file] of flaggedSamples) {
            expect(scanIsolationRequirements(sample, file), sample).not.toEqual([])
        }

        const cleanSamples = [
            ["const fn = vi.fn()\nawait vi.waitFor(() => expect(fn).toBeDefined())", "tests/unit/sample.test.ts"],
            ['const response = new Response(null)\nvi.spyOn(response, "body", "get")', "tests/unit/sample.test.ts"],
            ["const seed = process.env.FLUXERLY_FUZZ_SEED", "tests/unit/sample.test.ts"],
            ['import { hostedDiscoveryDocument } from "../support/hosted-discovery.js"', "tests/unit/sample.test.ts"],
            ['import { builtSdkProblem } from "../support/built-sdk.js"', "tests/unit/sample.test.ts"],
        ] as const
        for (const [sample, file] of cleanSamples) {
            expect(scanIsolationRequirements(sample, file), sample).toEqual([])
        }
    })

    test("every Vitest test file belongs to exactly one project and every explicit entry exists", () => {
        const shared = projects.find((project) => project.test.name === "sdk")
        const isolated = projects.find((project) => project.test.name === "sdk-isolated")
        const processes = projects.find((project) => project.test.name === "processes")

        expect(shared?.test).toMatchObject({ pool: "threads", isolate: false })
        expect(isolated?.test).toMatchObject({ pool: "threads", isolate: true })
        expect(processes?.test).toMatchObject({ pool: "forks", isolate: true })

        const files = allSdkTestFiles()
        expect(files.length).toBeGreaterThan(300)

        const dropped: string[] = []
        const duplicated: string[] = []
        for (const file of files) {
            const owners = projects
                .filter((project) => matchesProject(file, project))
                .map((project) => project.test.name)
            if (owners.length === 0) dropped.push(file)
            else if (owners.length > 1) duplicated.push(`${file} -> ${owners.join(", ")}`)
        }
        expect(dropped).toEqual([])
        expect(duplicated).toEqual([])

        for (const project of [shared!, processes!]) {
            const stale = (project.test.include ?? []).filter(
                (pattern) => !files.some((file) => matchesGlob(file, pattern)),
            )
            expect(stale, `${project.test.name} has stale include patterns`).toEqual([])
        }
    })

    test("no file in an isolate: false project uses mocks, global stubs, fake timers or global mutations", () => {
        const files = allSdkTestFiles()
        const nonIsolated = projects.filter((project) => project.test.isolate === false)
        expect(nonIsolated.length).toBeGreaterThan(0)

        const violations: string[] = []
        for (const file of files) {
            const assigned = nonIsolated.filter((project) => matchesProject(file, project))
            if (assigned.length === 0) continue
            const source = readFileSync(resolve(sdkRoot, file), "utf8")
            const reasons = scanIsolationRequirements(source, file)
            if (reasons.length > 0) violations.push(`${file}: ${reasons.join(", ")}`)
        }
        expect(violations).toEqual([])
    })

    test("unit test projects never require the built SDK in dist", () => {
        const files = allSdkTestFiles()
        const unitProjects = projects.filter((project) => project.test.name !== "processes")
        const builtSdkInUnit: string[] = []
        for (const file of files) {
            if (!unitProjects.some((project) => matchesProject(file, project))) continue
            const source = readFileSync(resolve(sdkRoot, file), "utf8")
            if (source.includes("requireBuiltSdk") && importsRequireBuiltSdk(source, file)) builtSdkInUnit.push(file)
        }
        expect(builtSdkInUnit).toEqual([])
    })

    test("quiet-output and wait-deadline setup installations are idempotent", async () => {
        const stdoutWrite = process.stdout.write
        const stderrWrite = process.stderr.write
        const consoleMethods = {
            log: console.log,
            info: console.info,
            warn: console.warn,
            error: console.error,
            debug: console.debug,
        }

        const firstQuiet = installQuietOutput()
        const secondQuiet = installQuietOutput()
        expect(secondQuiet).toBe(firstQuiet)
        expect(process.stdout.write).toBe(stdoutWrite)
        expect(process.stderr.write).toBe(stderrWrite)
        expect(console.log).toBe(consoleMethods.log)
        expect(console.info).toBe(consoleMethods.info)
        expect(console.warn).toBe(consoleMethods.warn)
        expect(console.error).toBe(consoleMethods.error)
        expect(console.debug).toBe(consoleMethods.debug)

        const beforeCount = firstQuiet.captured.length
        const record =
            '{"time":"2026-12-01T00:00:00.000Z","level":"info","category":"sdk","code":"sdk.idempotency.probe"}'
        process.stdout.write(`${record}\n`)
        console.log(record)
        expect(firstQuiet.captured.slice(beforeCount)).toEqual([`${record}\n`, `${record}\n`])
        firstQuiet.captured.length = beforeCount

        const waitForBefore = vi.waitFor
        const firstWait = installWaitDeadline()
        const secondWait = installWaitDeadline()
        expect(secondWait).toBe(firstWait)
        expect(vi.waitFor).toBe(waitForBefore)
        await expect(vi.waitFor(() => "shared-ok")).resolves.toBe("shared-ok")
        await expect(vi.waitFor(() => "explicit-ok", { timeout: 100 })).resolves.toBe("explicit-ok")
    })

    test("SDK Prettier scripts isolate their cache from Prettier's default .prettier-cache path", () => {
        const manifest = JSON.parse(readFileSync(resolve(sdkRoot, "package.json"), "utf8")) as {
            scripts: Record<string, string>
        }
        for (const name of ["format", "format:check"] as const) {
            const script = manifest.scripts[name] ?? ""
            expect(script, name).toContain("--cache")
            expect(script, name).toMatch(/--cache-location\s+\S+/)
            expect(script, name).not.toContain(".prettier-cache")
        }
    })
})
