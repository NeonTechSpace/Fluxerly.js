import { globSync, readFileSync } from "node:fs"
import { dirname, matchesGlob, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, test, vi } from "vitest"
import { parseAst, BaseSequencer, type TestSpecification, type Vitest } from "vitest/node"
import vitestConfig, { SlowestFirstSequencer } from "../../vitest.config.js"
import { installQuietOutput } from "../support/quiet-output.js"
import {
    assertCleanGlobals,
    captureGlobalBaseline,
    installGlobalBaseline,
    resetAndVerifyGlobals,
    type GlobalRuntime,
} from "../support/reset-globals.js"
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

const hardViMethods = new Set([
    "mock",
    "doMock",
    "unmock",
    "doUnmock",
    "resetModules",
    "importActual",
    "importMock",
    "hoisted",
])

const resettableViMethods = new Set(["stubGlobal", "stubEnv", "useFakeTimers", "setSystemTime"])

const isolationViMethods = new Set([...hardViMethods, ...resettableViMethods])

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

const hardModules = new Set([
    "child_process",
    "node:child_process",
    "worker_threads",
    "node:worker_threads",
    "http",
    "node:http",
    "https",
    "node:https",
    "net",
    "node:net",
    "tls",
    "node:tls",
    "dgram",
    "node:dgram",
    "ws",
    "v8",
    "node:v8",
    "vm",
    "node:vm",
])

// Test support helpers that mutate globals, install spies, fake timers or register module-level state
const statefulHelperImports = new Map<string, ReadonlySet<string>>([
    ["tests/support/hosted-discovery.ts", new Set(["stubFetchWithHostedDiscovery"])],
    ["tests/support/instance.ts", new Set(["startInstance", "startHostedLoopback", "stubFetchWithHostedDiscovery"])],
    ["tests/support/client-clock.ts", new Set(["sdkClock", "fakeHostTime"])],
    ["tests/support/clock.ts", new Set(["monotonicClock"])],
    ["tests/support/ws-redirect.ts", new Set(["*"])],
    ["tests/support/gateway-server.ts", new Set(["*"])],
    ["tests/support/messages-gateway.ts", new Set(["*"])],
    ["tests/support/transport/server.ts", new Set(["*"])],
    ["tests/support/rest-server.ts", new Set(["startRestServer"])],
    ["tests/support/built-sdk.ts", new Set(["requireBuiltSdk"])],
    ["tests/live/support/harness.js", new Set(["*"])],
    ["tests/live/run-all.js", new Set(["*"])],
])

// Support helpers that bind servers, patch module graphs or leave non-resettable global state
const hardHelperImports = new Map<string, ReadonlySet<string>>([
    ["tests/support/ws-redirect.ts", new Set(["*"])],
    ["tests/support/gateway-server.ts", new Set(["*"])],
    ["tests/support/messages-gateway.ts", new Set(["*"])],
    ["tests/support/transport/server.ts", new Set(["*"])],
    ["tests/support/instance.ts", new Set(["startInstance", "startHostedLoopback"])],
    ["tests/support/rest-server.ts", new Set(["startRestServer"])],
    ["tests/support/built-sdk.ts", new Set(["requireBuiltSdk"])],
    ["tests/live/support/harness.js", new Set(["*"])],
    ["tests/live/run-all.js", new Set(["*"])],
])

function normalizeHelperTarget(
    fileRel: string,
    specifier: string,
    table: ReadonlyMap<string, ReadonlySet<string>>,
): string | undefined {
    if (!specifier.startsWith(".")) return undefined
    const resolved = relative(sdkRoot, resolve(dirname(resolve(sdkRoot, fileRel)), specifier)).replaceAll("\\", "/")
    if (table.has(resolved)) return resolved
    const asTs = resolved.replace(/\.js$/, ".ts")
    if (table.has(asTs)) return asTs
    return undefined
}

function scanPolicy(source: string, fileRel: string, tier: "pure" | "shared-reset"): string[] {
    const lang = fileRel.endsWith(".ts") || fileRel.endsWith(".mts") ? "ts" : "js"
    const program = parseAst(source, { lang }) as unknown as AstNode
    const reasons = new Set<string>()
    const importedBindings = new Set<string>()
    const prototypeBindings = new Set<string>()
    const helperTable = tier === "pure" ? statefulHelperImports : hardHelperImports
    const blockedViMethods = tier === "pure" ? isolationViMethods : hardViMethods

    const recordModuleSpecifier = (specifier: string, specifiers?: readonly AstNode[]) => {
        if (hardModules.has(specifier)) {
            reasons.add(`import ${specifier}`)
        }
        const helper = normalizeHelperTarget(fileRel, specifier, helperTable)
        if (helper !== undefined) {
            const blocked = helperTable.get(helper)!
            const prefix = tier === "pure" ? "stateful helper" : "hard helper"
            if (blocked.has("*") || specifiers === undefined) {
                reasons.add(`${prefix} ${helper}`)
            } else {
                for (const spec of specifiers) {
                    if (spec.type === "ImportNamespaceSpecifier" || spec.type === "ImportDefaultSpecifier") {
                        reasons.add(`${prefix} ${helper}`)
                    } else if (spec.type === "ImportSpecifier" && isAstNode(spec.imported)) {
                        const importedName =
                            spec.imported.type === "Identifier"
                                ? String(spec.imported.name)
                                : staticString(spec.imported)
                        if (importedName !== undefined && blocked.has(importedName)) {
                            reasons.add(`${prefix} ${helper}#${importedName}`)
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

        if (
            node.type === "VariableDeclarator" &&
            isAstNode(node.id) &&
            node.id.type === "Identifier" &&
            isAstNode(node.init)
        ) {
            if (node.init.type === "CallExpression") {
                const call = memberChain(node.init.callee).join(".")
                if (call === "Object.getPrototypeOf" || call === "Reflect.getPrototypeOf") {
                    prototypeBindings.add(String(node.id.name))
                }
            } else if (memberChain(node.init).includes("prototype")) {
                prototypeBindings.add(String(node.id.name))
            }
        }

        if (node.type === "CallExpression") {
            const chain = memberChain(node.callee)
            const args = (node.arguments as unknown[] | undefined) ?? []
            if (chain[0] === "vi" && chain[1] !== undefined) {
                if (blockedViMethods.has(chain[1])) reasons.add(`vi.${chain[1]}`)
                if (chain[1] === "spyOn") {
                    const firstArg = args[0]
                    const target = memberChain(firstArg)
                    const directProtoCall =
                        isAstNode(firstArg) &&
                        firstArg.type === "CallExpression" &&
                        ["Object.getPrototypeOf", "Reflect.getPrototypeOf"].includes(
                            memberChain(firstArg.callee).join("."),
                        )
                    const isPrototypeOrModuleSpy =
                        directProtoCall ||
                        (target.length > 0 &&
                            (target.includes("prototype") ||
                                prototypeBindings.has(target[0]!) ||
                                importedBindings.has(target[0]!)))
                    const isGlobalSpy = target.length > 0 && globalSpyRoots.has(target[0]!)
                    if (isPrototypeOrModuleSpy || (tier === "pure" && isGlobalSpy)) {
                        reasons.add(`vi.spyOn(${directProtoCall ? "prototype" : target.join(".")})`)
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
                full === "Reflect.defineProperty" ||
                full === "Reflect.set" ||
                full === "Reflect.deleteProperty" ||
                full === "Object.setPrototypeOf" ||
                full === "Reflect.setPrototypeOf"
            ) {
                const target = memberChain(args[0]).join(".")
                if (
                    target === "globalThis" ||
                    target === "global" ||
                    target === "process" ||
                    target.startsWith("process.") ||
                    target === "console" ||
                    target.includes("prototype") ||
                    prototypeBindings.has(target)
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
                    target === "process" ||
                    target.includes("prototype") ||
                    prototypeBindings.has(target)
                ) {
                    reasons.add(`Object.assign(${target})`)
                }
            }
        }

        if (node.type === "AssignmentExpression") {
            const left = memberChain(node.left)
            if (left[0] === "process" || left[0] === "globalThis" || left[0] === "global" || left[0] === "console") {
                reasons.add(`assign ${left.slice(0, 2).join(".")}`)
            } else if (left.includes("prototype") || (left[0] !== undefined && prototypeBindings.has(left[0]))) {
                reasons.add(`assign ${left.join(".")}`)
            }
        }

        if (node.type === "UnaryExpression" && node.operator === "delete") {
            const target = memberChain(node.argument)
            if (
                target[0] === "process" ||
                target[0] === "globalThis" ||
                target[0] === "global" ||
                target.includes("prototype") ||
                (target[0] !== undefined && prototypeBindings.has(target[0]))
            ) {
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

/** Report every isolation-requiring construct found in one test source file for the pure sdk tier */
function scanIsolationRequirements(source: string, fileRel: string): string[] {
    return scanPolicy(source, fileRel, "pure")
}

/** Report every hard-isolation construct forbidden in the sdk-shared-reset tier */
function scanHardIsolationRequirements(source: string, fileRel: string): string[] {
    return scanPolicy(source, fileRel, "shared-reset")
}

interface ProjectConfig {
    readonly test: {
        readonly name: string
        readonly pool?: string
        readonly isolate?: boolean
        readonly setupFiles?: readonly string[]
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

function makeFakeRuntime(): {
    runtime: GlobalRuntime
    globals: Record<string, unknown> & {
        Date: { now: unknown }
        performance: { now: unknown }
        Math: { random: unknown }
        console: Record<string, unknown>
    }
    env: Record<string, string | undefined>
    hrtime: { bigint: unknown }
} {
    const globals = {
        fetch: () => Promise.resolve(new Response()),
        WebSocket: class {},
        setTimeout: () => 0,
        clearTimeout: () => {},
        setInterval: () => 0,
        clearInterval: () => {},
        Date: { now: () => 1 },
        performance: { now: () => 1 },
        Math: { random: () => 0.5 },
        console: {
            log: () => {},
            info: () => {},
            warn: () => {},
            error: () => {},
            debug: () => {},
        },
    }
    const env: Record<string, string | undefined> = { BASELINE_KEY: "original", KEEP_KEY: "same" }
    const hrtime = { bigint: () => 1n }
    const runtime: GlobalRuntime = {
        globals: globals as unknown as GlobalRuntime["globals"],
        process: {
            env,
            hrtime,
            stdout: { write: () => true },
            stderr: { write: () => true },
        },
        clock: {
            monotonicTimeNanosUnsafe: () => 1n,
            currentTimeMillisUnsafe: () => 1,
            sleep: () => undefined,
        },
    }
    return { runtime, globals, env, hrtime }
}

function makeSpec(projectName: string, file: string, groupOrder = 0, isolate = false): TestSpecification {
    return {
        moduleId: resolve(sdkRoot, file),
        project: {
            name: projectName,
            config: {
                isolate,
                sequence: { groupOrder },
            },
        },
    } as unknown as TestSpecification
}

describe("Vitest project split and isolation policy", () => {
    test("isolation scanner detects mocks, global stubs, fake timers, global spies and stateful helpers", () => {
        const flaggedPureSamples = [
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
        for (const [sample, file] of flaggedPureSamples) {
            expect(scanIsolationRequirements(sample, file), sample).not.toEqual([])
        }

        const cleanPureSamples = [
            ["const fn = vi.fn()\nawait vi.waitFor(() => expect(fn).toBeDefined())", "tests/unit/sample.test.ts"],
            ['const response = new Response(null)\nvi.spyOn(response, "body", "get")', "tests/unit/sample.test.ts"],
            ["const seed = process.env.FLUXERLY_FUZZ_SEED", "tests/unit/sample.test.ts"],
            ['import { hostedDiscoveryDocument } from "../support/hosted-discovery.js"', "tests/unit/sample.test.ts"],
            ['import { builtSdkProblem } from "../support/built-sdk.js"', "tests/unit/sample.test.ts"],
        ] as const
        for (const [sample, file] of cleanPureSamples) {
            expect(scanIsolationRequirements(sample, file), sample).toEqual([])
        }

        const flaggedHardSamples = [
            ['vi.mock("ws", () => ({}))', "tests/unit/sample.test.ts"],
            ['vi.doMock("ws", () => ({}))', "tests/unit/sample.test.ts"],
            ["vi.resetModules()", "tests/unit/sample.test.ts"],
            ["vi.hoisted(() => ({}))", "tests/unit/sample.test.ts"],
            ['import { wsTarget } from "../support/ws-redirect.js"', "tests/unit/sample.test.ts"],
            ['import { startInstance } from "../support/instance.js"', "tests/unit/sample.test.ts"],
            ['import { startHostedLoopback } from "../support/instance.js"', "tests/unit/sample.test.ts"],
            ['import { startRestServer } from "../support/rest-server.js"', "tests/unit/sample.test.ts"],
            ['process.on("unhandledRejection", () => {})', "tests/unit/sample.test.ts"],
            ['process.once("SIGTERM", () => {})', "tests/unit/sample.test.ts"],
            ['process.prependListener("SIGINT", () => {})', "tests/unit/sample.test.ts"],
            ['process.removeAllListeners("SIGINT")', "tests/unit/sample.test.ts"],
            ["process.exitCode = 1", "tests/unit/sample.test.ts"],
            ['process.chdir("/tmp")', "tests/unit/sample.test.ts"],
            ['process.env.FLUXER_TEST = "1"', "tests/unit/sample.test.ts"],
            ["delete process.env.FLUXER_TEST", "tests/unit/sample.test.ts"],
            ['Object.defineProperty(globalThis, "fetch", { value: fn })', "tests/unit/sample.test.ts"],
            ['Object.defineProperty(Response.prototype, "x", { value: 1 })', "tests/unit/sample.test.ts"],
            ['vi.spyOn(Map.prototype, "set")', "tests/unit/sample.test.ts"],
            ['const proto = Object.getPrototypeOf({})\nvi.spyOn(proto, "toString")', "tests/unit/sample.test.ts"],
            ["globalThis.fetch = customFetch", "tests/unit/sample.test.ts"],
            ["global.fetch = customFetch", "tests/unit/sample.test.ts"],
            ['import { spawn } from "node:child_process"', "tests/unit/sample.test.ts"],
            ['import { Worker } from "node:worker_threads"', "tests/unit/sample.test.ts"],
            ['import { createServer } from "node:http"', "tests/unit/sample.test.ts"],
            ['import { createServer } from "node:net"', "tests/unit/sample.test.ts"],
            ['import { setFlagsFromString } from "node:v8"', "tests/unit/sample.test.ts"],
        ] as const
        for (const [sample, file] of flaggedHardSamples) {
            expect(scanHardIsolationRequirements(sample, file), sample).not.toEqual([])
        }

        const cleanSharedResetSamples = [
            [
                'import { stubFetchWithHostedDiscovery } from "../support/hosted-discovery.js"',
                "tests/unit/sample.test.ts",
            ],
            ['import { sdkClock, fakeHostTime } from "../support/client-clock.js"', "tests/unit/sample.test.ts"],
            ['import { monotonicClock } from "../support/clock.js"', "tests/unit/sample.test.ts"],
            ['import { rateLimitHeaders } from "../support/rest-server.js"', "tests/unit/sample.test.ts"],
            ['vi.stubGlobal("fetch", vi.fn())', "tests/unit/sample.test.ts"],
            ['vi.stubEnv("FLUXERLY_DEBUG", "rest")', "tests/unit/sample.test.ts"],
            ["vi.useFakeTimers()", "tests/unit/sample.test.ts"],
            ['vi.spyOn(Date, "now")', "tests/unit/sample.test.ts"],
            ['vi.spyOn(Math, "random")', "tests/unit/sample.test.ts"],
            ['vi.spyOn(performance, "now")', "tests/unit/sample.test.ts"],
            ['vi.spyOn(process.stderr, "write")', "tests/unit/sample.test.ts"],
        ] as const
        for (const [sample, file] of cleanSharedResetSamples) {
            expect(scanHardIsolationRequirements(sample, file), sample).toEqual([])
        }
    })

    test("every Vitest test file belongs to exactly one project, every explicit entry exists and new files default to sdk-isolated", () => {
        const shared = projects.find((project) => project.test.name === "sdk")
        const sharedReset = projects.find((project) => project.test.name === "sdk-shared-reset")
        const isolated = projects.find((project) => project.test.name === "sdk-isolated")
        const processes = projects.find((project) => project.test.name === "processes")

        expect(shared?.test).toMatchObject({ pool: "threads", isolate: false })
        expect(sharedReset?.test).toMatchObject({
            pool: "threads",
            isolate: false,
            setupFiles: ["./tests/support/reset-globals.ts"],
        })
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

        for (const project of [shared!, sharedReset!, processes!]) {
            const stale = (project.test.include ?? []).filter(
                (pattern) => !files.some((file) => matchesGlob(file, pattern)),
            )
            expect(stale, `${project.test.name} has stale include patterns`).toEqual([])
        }

        // Newly added unit tests stay strictly isolated until explicitly vetted for a shared tier
        const unvetted = "tests/unit/new-unvetted-feature.test.ts"
        expect(
            projects.filter((project) => matchesProject(unvetted, project)).map((project) => project.test.name),
        ).toEqual(["sdk-isolated"])
    })

    test("every file in sdk is pure and every file in sdk-shared-reset has zero hard-isolation constructs", () => {
        const files = allSdkTestFiles()
        const pureProject = projects.find((project) => project.test.name === "sdk")!
        const resetProject = projects.find((project) => project.test.name === "sdk-shared-reset")!

        const pureViolations: string[] = []
        const resetViolations: string[] = []
        for (const file of files) {
            if (matchesProject(file, pureProject)) {
                const source = readFileSync(resolve(sdkRoot, file), "utf8")
                const reasons = scanIsolationRequirements(source, file)
                if (reasons.length > 0) pureViolations.push(`${file}: ${reasons.join(", ")}`)
            } else if (matchesProject(file, resetProject)) {
                const source = readFileSync(resolve(sdkRoot, file), "utf8")
                const reasons = scanHardIsolationRequirements(source, file)
                if (reasons.length > 0) resetViolations.push(`${file}: ${reasons.join(", ")}`)
            }
        }
        expect(pureViolations).toEqual([])
        expect(resetViolations).toEqual([])
    })

    test("unit test projects never require the built SDK in dist or race with dist declarations", () => {
        const files = allSdkTestFiles()
        const unitProjects = projects.filter((project) => project.test.name !== "processes")
        const builtSdkInUnit: string[] = []
        for (const file of files) {
            if (!unitProjects.some((project) => matchesProject(file, project))) continue
            const source = readFileSync(resolve(sdkRoot, file), "utf8")
            if (
                source.includes("built-sdk") &&
                scanIsolationRequirements(source, file).some((reason) =>
                    reason.startsWith("stateful helper tests/support/built-sdk.ts"),
                )
            )
                builtSdkInUnit.push(file)
        }
        expect(builtSdkInUnit).toEqual([])

        // Agent snippet typechecking must stay deterministic in source mode and avoid blocking spawnSync calls
        const snippetTestSource = readFileSync(resolve(sdkRoot, "tests/contract/agent-docs-snippets.test.ts"), "utf8")
        expect(snippetTestSource).not.toContain("hasCompleteDistDeclarations")
        expect(snippetTestSource).not.toContain("spawnSync")
    })

    test("reset-globals resets Vitest stubs and fails closed when a global or process.env entry leaks", () => {
        const workerBaseline = installGlobalBaseline()
        expect(installGlobalBaseline()).toBe(workerBaseline)

        // Resettable Vitest stubs, timers and spies restore cleanly back to the worker baseline
        vi.useFakeTimers()
        vi.stubGlobal(
            "fetch",
            vi.fn(() => Promise.resolve(new Response())),
        )
        vi.stubEnv("FLUXERLY_RESET_PROBE", "temporary")
        vi.spyOn(Date, "now").mockReturnValue(123)
        vi.spyOn(Math, "random").mockReturnValue(0.25)
        expect(() => resetAndVerifyGlobals(workerBaseline)).not.toThrow()
        expect(process.env.FLUXERLY_RESET_PROBE).toBeUndefined()

        // Mutating a tracked global reference fails closed and names the exact leaked global
        const fake = makeFakeRuntime()
        const fakeBaseline = captureGlobalBaseline(fake.runtime)
        expect(() => assertCleanGlobals(fakeBaseline, fake.runtime)).not.toThrow()

        fake.globals.fetch = () => Promise.resolve(new Response("leaked"))
        fake.globals.Date.now = () => 999
        fake.hrtime.bigint = () => 999n
        expect(() => assertCleanGlobals(fakeBaseline, fake.runtime)).toThrow(
            /globalThis\.fetch.*Date\.now.*process\.hrtime\.bigint/,
        )

        // Added, changed and deleted process.env entries fail closed and name each leaked key
        const envFake = makeFakeRuntime()
        const envBaseline = captureGlobalBaseline(envFake.runtime)
        envFake.env.LEAKED_EXTRA = "1"
        envFake.env.BASELINE_KEY = "mutated"
        delete envFake.env.KEEP_KEY
        expect(() => assertCleanGlobals(envBaseline, envFake.runtime)).toThrow(
            /process\.env\.BASELINE_KEY \(changed\).*process\.env\.KEEP_KEY \(deleted\).*process\.env\.LEAKED_EXTRA \(added\)/,
        )

        // Real host baseline check also catches a mismatch against live globalThis.fetch without mutating globals
        const mismatchedHostRefs = new Map(workerBaseline.refs)
        mismatchedHostRefs.set("globalThis.fetch", () => Promise.resolve(new Response()))
        expect(() => assertCleanGlobals({ refs: mismatchedHostRefs, env: workerBaseline.env })).toThrow(
            /globalThis\.fetch/,
        )
    })

    test("SlowestFirstSequencer prioritizes heavy suites while keeping shared projects contiguous and honoring shuffle", async () => {
        const makeContext = (shuffle: boolean) =>
            ({
                config: { sequence: { shuffle } },
                cache: { getTestSpecificationResult: () => undefined },
            }) as unknown as Vitest

        const specs = [
            makeSpec("sdk", "tests/unit/decode.test.ts", 0, false),
            makeSpec("sdk", "tests/contract/conformance-fields-inventory.test.ts", 0, false),
            makeSpec("sdk-shared-reset", "tests/unit/helpers.test.ts", 0, false),
            makeSpec("sdk-shared-reset", "tests/logging/masking-surfaces.test.ts", 0, false),
            makeSpec("sdk-isolated", "tests/unit/cli.test.ts", 0, true),
            makeSpec("sdk-isolated", "tests/contract/typecheck-complexity.test.ts", 0, true),
            makeSpec("sdk-isolated", "tests/contract/agent-docs-snippets.test.ts", 0, true),
            makeSpec("processes", "tests/unit/init-command.test.ts", 1, true),
        ]

        const sequencer = new SlowestFirstSequencer(makeContext(false))
        const ordered = await sequencer.sort(specs)
        const names = ordered.map(
            (spec) => `${spec.project.name}:${relative(sdkRoot, spec.moduleId).replaceAll("\\", "/")}`,
        )

        expect(names.slice(0, 2)).toEqual([
            "sdk-isolated:tests/contract/typecheck-complexity.test.ts",
            "sdk-isolated:tests/contract/agent-docs-snippets.test.ts",
        ])
        expect(names.slice(2, 4)).toEqual([
            "sdk-shared-reset:tests/logging/masking-surfaces.test.ts",
            "sdk-shared-reset:tests/unit/helpers.test.ts",
        ])
        expect(names.slice(4, 6)).toEqual([
            "sdk:tests/contract/conformance-fields-inventory.test.ts",
            "sdk:tests/unit/decode.test.ts",
        ])
        expect(names.slice(6)).toEqual([
            "sdk-isolated:tests/unit/cli.test.ts",
            "processes:tests/unit/init-command.test.ts",
        ])

        // When shuffle is enabled on ctx.config.sequence, SlowestFirstSequencer delegates directly to BaseSequencer.sort
        const shuffleContext = makeContext(true)
        const shuffledOrder = await new SlowestFirstSequencer(shuffleContext).sort(specs)
        const baseOrder = await new BaseSequencer(shuffleContext).sort(specs)
        expect(shuffledOrder).toEqual(baseOrder)
        expect(shuffledOrder).not.toEqual(ordered)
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

    test("wait-deadline polls quickly under real timers and keeps 50 ms steps under fake timers", async () => {
        let ready = false
        let attempts = 0
        const realStart = performance.now()
        const settled = await vi.waitFor(() => {
            attempts += 1
            if (attempts === 1) setImmediate(() => (ready = true))
            if (!ready) throw new Error("not ready yet")
            return "fast-real-ok"
        })
        const realElapsed = performance.now() - realStart
        expect(settled).toBe("fast-real-ok")
        expect(attempts).toBe(2)
        expect(realElapsed).toBeLessThan(20)

        vi.useFakeTimers()
        try {
            let fakeAttempts = 0
            const advancedMs: number[] = []
            const fakeStart = Date.now()
            const fakeSettled = await vi.waitFor(() => {
                fakeAttempts += 1
                advancedMs.push(Date.now() - fakeStart)
                if (fakeAttempts < 2) throw new Error("waiting for next fake tick")
                return "fake-step-ok"
            })
            expect(fakeSettled).toBe("fake-step-ok")
            expect(advancedMs).toEqual([50, 100])
        } finally {
            vi.useRealTimers()
        }
    })

    test("SDK Prettier scripts isolate their cache from Prettier's default .prettier-cache path", () => {
        const manifest = JSON.parse(readFileSync(resolve(sdkRoot, "package.json"), "utf8")) as {
            scripts: Record<string, string>
        }
        for (const name of ["format", "format:check"] as const) {
            const script = manifest.scripts[name] ?? ""
            expect(script, name).toMatch(/(?:^|\s)--cache(?:\s|$)/)
            expect(script, name).toMatch(/--cache-location\s+\S+/)
            expect(script, name).not.toContain(".prettier-cache")
        }
    })
})
