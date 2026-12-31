/**
 * Generates standalone runnable node:test files from recorded `fluxerly simulate` sessions, in either Default or Effect
 * API style with symbolic reply references for `:react last`, exact reply assertions and checks for unexpected failures
 */
import { basename, dirname, extname, isAbsolute, relative } from "node:path"
import { pathToFileURL } from "node:url"
import type { TestRequest } from "./testing/types.js"
import type { RecordedEffect } from "./testing/recorded-effects.js"
export { recordedEffects } from "./testing/recorded-effects.js"

/** API style for a simulated bot session and its exported test */
export type SimulateMode = "default" | "effect"

/** How the simulated bot entry module exports its bot definition */
export type SimulateBotExportKind = "named" | "default"

/** Record how the entry supplied its fixtures, never the values or functions themselves */
export interface SimulateFixtures {
    readonly botPermissions?: string
    readonly seed?: {
        readonly source: "bot" | "simulateWorld" | "factory"
        readonly kind: "world" | "options" | "default"
    }
    readonly configure: boolean
    readonly replacement?: {
        readonly source: "direct" | "nested"
        readonly kind: "world" | "options"
    }
    readonly bot: boolean
    readonly rest: boolean
}

/** Target syntax for a generated `node:test` file */
export type SimulateExportSyntax = "ts" | "js"

const jsExportExtensions = new Set([".js", ".mjs", ".cjs"])

/** Infer whether an exported test should emit JavaScript or TypeScript syntax from a file path */
export function inferSimulateExportSyntax(filePath: string): SimulateExportSyntax {
    return jsExportExtensions.has(extname(filePath).toLowerCase()) ? "js" : "ts"
}

/** Target recorded for a `:react` step, preferring a symbolic reference to an earlier reply when available */
export type SimulateReactionTargetRecord =
    | { readonly kind: "symbolic"; readonly stepVar: string; readonly index: number }
    | { readonly kind: "literal"; readonly messageId: string }

interface RecordedDelivery {
    readonly replies: readonly string[]
    readonly effects?: readonly RecordedEffect[]
    readonly attempts?: number
    readonly roleRequests?: readonly string[]
}

/** Keep send attempts and role mutations separate from confirmed replies, including turns with no reply */
export function recordedRequests(requests: readonly TestRequest[]) {
    const attempts = requests.filter(
        (request) => request.method === "POST" && /^\/channels\/[^/]+\/messages$/.test(request.path),
    ).length
    const roleRequests = requests
        .filter(
            (request) =>
                /^(PUT|DELETE)$/.test(request.method) && /^\/guilds\/\d+\/members\/\d+\/roles\/\d+$/.test(request.path),
        )
        .map((request) => `${request.method} ${request.path}`)
    return { attempts, roleRequests }
}

/** Find the creation request ordinal for a channel selected later in the session */
export function recordedChannelRef(
    requests: readonly Pick<TestRequest, "method" | "path" | "responseId">[],
    channelId: string,
): number | undefined {
    let index = 0
    for (const request of requests) {
        if (request.method !== "POST" || !/^\/guilds\/\d+\/channels$/.test(request.path) || !request.responseId)
            continue
        if (request.responseId === channelId) return index
        index++
    }
    return undefined
}

/** One recorded action from a `fluxerly simulate` session */
export type SimulateRecordedStep =
    | (RecordedDelivery & {
          readonly kind: "say"
          readonly expectedReply?: string
          readonly stepVar: string
          readonly persona: string
          readonly channelId?: string | undefined
          readonly channelRef?: number | undefined
          readonly content: string
      })
    | (RecordedDelivery & {
          readonly kind: "react"
          readonly stepVar: string
          readonly persona: string
          readonly target: SimulateReactionTargetRecord
          readonly emoji: string
          readonly action: "add" | "remove"
      })
    | (RecordedDelivery & {
          readonly kind: "emit"
          readonly stepVar: string
          readonly type: string
          readonly payload: unknown
      })
    | (RecordedDelivery & {
          readonly kind: "clock"
          readonly stepVar: string
          readonly ms: number
      })
    | {
          readonly kind: "fault"
          readonly fault: "429" | "403" | "disconnect" | "clear"
          readonly routeVar?: string | undefined
          readonly clearedRouteVar?: string | undefined
      }
    | {
          readonly kind: "fault"
          readonly fault: "http"
          readonly status: number
          readonly matcher: string
          readonly routeVar?: string | undefined
      }

/** Inputs required to render a standalone `node:test` file from a recorded simulator session */
export interface SimulateExportInput {
    readonly mode: SimulateMode
    readonly botImportPath: string
    readonly botExportKind: SimulateBotExportKind
    readonly fixtures?: SimulateFixtures
    readonly steps: readonly SimulateRecordedStep[]
    readonly failureCodes: readonly string[]
    readonly failureStatuses?: readonly (number | null)[]
    readonly testName?: string | undefined
    readonly testingImportSpecifier?: string | undefined
    readonly syntax?: SimulateExportSyntax | undefined
}

/** Compute the ESM import specifier from an exported test file to the simulated bot entry, relative where possible */
export function relativeBotImportPath(entryPath: string, outputFilePath?: string): string {
    if (outputFilePath === undefined) return `./${basename(entryPath)}`
    const path = relative(dirname(outputFilePath), entryPath)
    // Windows has no relative path from one drive to another, and an import takes an absolute path only as a URL
    if (isAbsolute(path)) return pathToFileURL(path).href
    const raw = path.replaceAll("\\", "/")
    if (raw === "") return `./${basename(entryPath)}`
    return raw.startsWith("./") || raw.startsWith("../") ? raw : `./${raw}`
}

function formatJson(value: unknown, indent: string): string {
    const serialized = JSON.stringify(value, null, 4) ?? "null"
    return serialized.replaceAll("\n", `\n${indent}`)
}

function pushReplyAssertion(lines: string[], indent: string, variable: string, replies: readonly string[]): void {
    lines.push(
        `${indent}assert.deepEqual(`,
        `${indent}    ${variable}.map((message) => message.content),`,
        `${indent}    ${JSON.stringify(replies)},`,
        `${indent})`,
    )
}

interface RenderContext {
    readonly indent: string
    readonly mode: SimulateMode
    readonly clearedVars: ReadonlySet<string>
    readonly hasClockSteps: boolean
    disconnectSeq: number
}

function pushHttpFaultResponseLines(lines: string[], indent: string, status: number): void {
    if (status === 429) {
        lines.push(
            `${indent}    status: 429,`,
            `${indent}    headers: { "retry-after": "0.35" },`,
            `${indent}    body: { code: "RATE_LIMITED", message: "You are being rate limited", retry_after: 0.35 },`,
        )
        return
    }
    if (status === 403) {
        lines.push(
            `${indent}    status: 403,`,
            `${indent}    body: { code: "MISSING_PERMISSIONS", message: "Missing Permissions" },`,
        )
        return
    }
    if (status === 401) {
        lines.push(`${indent}    status: 401,`, `${indent}    body: { code: "UNAUTHORIZED", message: "Unauthorized" },`)
        return
    }
    if (status === 404) {
        lines.push(
            `${indent}    status: 404,`,
            `${indent}    body: { code: "UNKNOWN_RESOURCE", message: "Not Found" },`,
        )
        return
    }
    if (status === 400) {
        lines.push(
            `${indent}    status: 400,`,
            `${indent}    body: { code: "INVALID_REQUEST", message: "Bad Request" },`,
        )
        return
    }
    const code = status >= 500 ? "INTERNAL_SERVER_ERROR" : `HTTP_${status}`
    lines.push(
        `${indent}    status: ${status},`,
        `${indent}    body: { code: ${JSON.stringify(code)}, message: ${JSON.stringify(`HTTP ${status} simulated fault`)} },`,
    )
}

function pushFaultLines(
    lines: string[],
    step: Extract<SimulateRecordedStep, { readonly kind: "fault" }>,
    context: RenderContext,
): void {
    const { indent, mode, clearedVars, hasClockSteps } = context
    const prefix = mode === "effect" ? "yield* " : ""
    if (step.fault === "disconnect") {
        const seq = ++context.disconnectSeq
        const beforeVar = `disconnectBefore${seq}`
        const deadlineVar = `disconnectDeadline${seq}`
        const sleepExpr = hasClockSteps
            ? mode === "effect"
                ? 'yield* TestClock.adjust("500 millis")'
                : "await testBot.advance(500)"
            : mode === "effect"
              ? "yield* Effect.promise(() => new Promise((resolve) => { setTimeout(() => resolve(undefined), 25) }))"
              : "await new Promise((resolve) => { setTimeout(() => resolve(undefined), 25) })"
        lines.push(
            `${indent}const ${beforeVar} = testBot.counters()`,
            `${indent}${prefix}testBot.disconnect({ code: 4000 })`,
            `${indent}const ${deadlineVar} = Date.now() + 15_000`,
            `${indent}while (`,
            `${indent}    (testBot.counters().resumes === ${beforeVar}.resumes &&`,
            `${indent}        testBot.counters().reconnects === ${beforeVar}.reconnects) ||`,
            `${indent}    testBot.client.state !== "Connected"`,
            `${indent}) {`,
            `${indent}    assert.ok(Date.now() < ${deadlineVar}, "Timed out waiting for gateway reconnection")`,
            `${indent}    ${sleepExpr}`,
            `${indent}}`,
            `${indent}${mode === "effect" ? (hasClockSteps ? "yield* runWithBackoffs(testBot.idle())" : "yield* testBot.idle()") : "await testBot.idle()"}`,
        )
        return
    }
    if (step.fault === "clear") {
        if (step.clearedRouteVar !== undefined) lines.push(`${indent}${step.clearedRouteVar}.remove()`)
        return
    }
    const assign = step.routeVar !== undefined && clearedVars.has(step.routeVar) ? `const ${step.routeVar} = ` : ""
    const matcher = step.fault === "http" ? step.matcher : "POST /channels/:id/messages"
    const status = step.fault === "http" ? step.status : Number(step.fault)
    lines.push(
        `${indent}${assign}testBot.rest.respondOnce(${JSON.stringify(matcher)}, () => {`,
        `${indent}    const response = {`,
    )
    pushHttpFaultResponseLines(lines, indent + "    ", status)
    lines.push(
        `${indent}    }`,
        `${indent}    injected = { status: response.status, code: response.body.code }`,
        `${indent}    return response`,
        `${indent}})`,
    )
}

function pushDeliveryAssertions(
    lines: string[],
    step: Exclude<SimulateRecordedStep, { kind: "fault" }>,
    indent: string,
) {
    const variable = step.stepVar
    const expected = step.kind === "say" ? step.expectedReply : undefined
    if (expected !== undefined) pushReplyAssertion(lines, indent, variable, [expected])
    if (step.effects) {
        // An expectation replaces observed text. Keep every other action, including failed writes.
        const observed = step.effects.filter((effect) => effect.kind === "reply")
        const omitReplies = expected !== undefined && observed.length !== 1
        const effects =
            expected === undefined
                ? step.effects
                : omitReplies
                  ? step.effects.filter((effect) => effect.kind !== "reply")
                  : step.effects.map((effect) =>
                        effect.kind === "reply" ? { ...effect, data: { ...effect.data, content: expected } } : effect,
                    )
        lines.push(
            `${indent}assert.deepEqual(`,
            `${indent}    recordedEffects(world, ${variable}Requests, ${variable}, {`,
            `${indent}        previousRequests: testBot.requests().slice(0, ${variable}Start), secrets,`,
            `${indent}    })${omitReplies ? '.filter(effect => effect.kind !== "reply")' : ""},`,
            `${indent}    ${formatJson(effects, indent + "    ")},`,
            `${indent})`,
        )
    } else if (expected === undefined) pushReplyAssertion(lines, indent, variable, step.replies)
}

function pushStepLines(lines: string[], step: SimulateRecordedStep, context: RenderContext): void {
    const { indent, mode, hasClockSteps } = context
    const waitPrefix = mode === "effect" ? "yield* " : "await "
    if (step.kind === "fault") {
        pushFaultLines(lines, step, context)
        return
    }

    const variable = step.stepVar
    const manual = hasClockSteps && mode === "default"
    const run = (action: string) =>
        hasClockSteps && mode === "effect" ? `yield* runWithBackoffs(${action})` : `${waitPrefix}${action}`
    const checkAttempts = step.attempts !== undefined && step.attempts !== step.replies.length
    const checkRoles = !step.effects && step.roleRequests !== undefined && step.roleRequests.length > 0
    lines.push(`${indent}const ${variable}Start = testBot.requests().length`)
    if (manual && step.kind !== "clock") lines.push(`${indent}const ${variable}Counters = testBot.counters()`)
    if (step.kind === "say") {
        let channel = JSON.stringify(step.channelId)
        if (step.channelRef !== undefined) {
            channel = variable + "Channel"
            lines.push(
                `${indent}const ${channel} = testBot.requests().filter(`,
                `${indent}    (request) => request.method === "POST" && /^\\/guilds\\/\\d+\\/channels$/.test(request.path) && request.responseId,`,
                `${indent})[${step.channelRef}]?.responseId`,
                `${indent}assert.ok(${channel})`,
            )
        }
        const override = channel === undefined ? "" : `, message: { channel_id: ${channel} }`
        lines.push(
            `${indent}${run(`testBot.say(${JSON.stringify(step.content)}, { persona: ${JSON.stringify(step.persona)}${override} })`)}`,
        )
    } else if (step.kind === "react") {
        const optionParts = [`persona: ${JSON.stringify(step.persona)}`]
        if (step.action === "remove") optionParts.push('action: "remove"')
        let targetExpr: string
        if (step.target.kind === "symbolic") {
            targetExpr = `${variable}Target`
            lines.push(
                `${indent}const ${targetExpr} = ${step.target.stepVar}[${step.target.index}]`,
                `${indent}assert.ok(${targetExpr})`,
            )
        } else {
            targetExpr = JSON.stringify(step.target.messageId)
        }
        lines.push(
            `${indent}${run(`testBot.react(${targetExpr}, ${JSON.stringify(step.emoji)}, { ${optionParts.join(", ")} })`)}`,
        )
    } else if (step.kind === "emit") {
        lines.push(
            `${indent}${mode === "effect" ? "yield* " : ""}testBot.emit(${JSON.stringify(step.type)}, ${formatJson(step.payload, indent)})`,
            `${indent}${run(manual ? "testBot.advance(0)" : "testBot.idle()")}`,
        )
    } else if (mode === "effect") {
        lines.push(
            `${indent}yield* TestClock.adjust(${JSON.stringify(`${step.ms} millis`)})`,
            `${indent}${run("testBot.idle()")}`,
        )
    } else {
        lines.push(`${indent}await testBot.advance(${step.ms})`)
    }
    if (manual && step.kind !== "clock") lines.push(`${indent}await drainBackoffs(${variable}Counters)`)
    lines.push(
        `${indent}const ${variable}Requests = testBot.requests().slice(${variable}Start)`,
        `${indent}const ${variable} = ${variable}Requests.flatMap((request) => request.sentMessage ?? [])`,
    )
    pushDeliveryAssertions(lines, step, indent)
    if (checkAttempts)
        lines.push(
            `${indent}assert.equal(testBot.requests().slice(${variable}Start).filter(`,
            `${indent}    (request) => request.method === "POST" && /^\\/channels\\/[^/]+\\/messages$/.test(request.path),`,
            `${indent}).length, ${step.attempts})`,
        )
    if (checkRoles)
        lines.push(
            `${indent}assert.deepEqual(testBot.requests().slice(${variable}Start)`,
            `${indent}    .filter((request) => /^(PUT|DELETE)$/.test(request.method) && /^\\/guilds\\/\\d+\\/members\\/\\d+\\/roles\\/\\d+$/.test(request.path))`,
            `${indent}    .map((request) => request.method + " " + request.path), ${JSON.stringify(step.roleRequests)})`,
        )
}

function pushBackoffHelperLines(options: {
    readonly lines: string[]
    readonly indent: string
    readonly mode: SimulateMode
    readonly syntax: SimulateExportSyntax
    readonly steps: readonly SimulateRecordedStep[]
}): void {
    const { lines, indent, mode, syntax, steps } = options
    const isJs = syntax === "js"
    if (mode === "effect") {
        lines.push(
            isJs
                ? `${indent}const runWithBackoffs = (action) =>`
                : `${indent}const runWithBackoffs = <A, E>(action: Effect.Effect<A, E>) =>`,
            `${indent}    Effect.gen(function* () {`,
            `${indent}        const beforeWaits = testBot.counters().rateLimitWaits`,
            `${indent}        const beforeRetries = testBot.counters().restRetries`,
            `${indent}        const fiber = yield* Effect.forkChild(action)`,
            `${indent}        while (fiber.pollUnsafe() === undefined) {`,
            `${indent}            const diag = testBot.client.diagnostics().rest`,
            `${indent}            const counters = testBot.counters()`,
            `${indent}            const waitingForBackoff =`,
            `${indent}                diag.rateLimitHold !== null ||`,
            `${indent}                ((counters.rateLimitWaits > beforeWaits || counters.restRetries > beforeRetries) &&`,
            `${indent}                    (diag.activeRequests > 0 || diag.queuedRequests > 0))`,
            `${indent}            if (waitingForBackoff) {`,
            `${indent}                const stepMs =`,
            `${indent}                    diag.rateLimitHold !== null`,
            `${indent}                        ? Math.max(100, Math.ceil(diag.rateLimitHold.waitMs) + 10)`,
            `${indent}                        : 100`,
            `${indent}                yield* TestClock.adjust(\`\${stepMs} millis\`)`,
            `${indent}            }`,
            `${indent}            yield* Effect.promise(`,
            `${indent}                () =>`,
            isJs
                ? `${indent}                    new Promise((resolve) => {`
                : `${indent}                    new Promise<void>((resolve) => {`,
            `${indent}                        setTimeout(resolve, 5)`,
            `${indent}                    }),`,
            `${indent}            )`,
            `${indent}        }`,
            `${indent}        return yield* Fiber.join(fiber)`,
            `${indent}    })`,
        )
        return
    }
    if (!steps.some((step) => step.kind === "say" || step.kind === "react" || step.kind === "emit")) return
    lines.push(
        isJs
            ? `${indent}const drainBackoffs = async (before) => {`
            : `${indent}const drainBackoffs = async (before: ReturnType<typeof testBot.counters>) => {`,
        `${indent}    for (let step = 0; step < 12; step++) {`,
        `${indent}        const diag = testBot.client.diagnostics().rest`,
        `${indent}        const counters = testBot.counters()`,
        `${indent}        const pendingRest = diag.activeRequests > 0 || diag.queuedRequests > 0`,
        `${indent}        const waitingForBackoff =`,
        `${indent}            diag.rateLimitHold !== null ||`,
        `${indent}            ((counters.rateLimitWaits > before.rateLimitWaits || counters.restRetries > before.restRetries) && pendingRest)`,
        `${indent}        if (!waitingForBackoff) break`,
        `${indent}        const stepMs = Math.max(1, (diag.rateLimitHold?.waitMs ?? 1_500) + 10)`,
        `${indent}        await testBot.advance(stepMs)`,
        `${indent}    }`,
        `${indent}}`,
    )
}

function fixtureCall(mode: SimulateMode, fn: string, ...args: string[]): string {
    const call = `fixture(${fn}, ${args.join(", ")})`
    return mode === "effect" ? `yield* Effect.promise(async () => ${call})` : `await ${call}`
}

function pushFixtureLines(
    lines: string[],
    indent: string,
    syntax: SimulateExportSyntax,
    { fixtures, mode }: SimulateExportInput,
): void {
    const { seed, configure, replacement, bot, rest } = fixtures ?? {}
    if (configure || seed?.source === "factory") {
        // A hook can declare fewer parameters than the simulator supplies, even no parameters at all.
        lines.push(
            syntax === "js"
                ? `${indent}const fixture = (fn, ...args) => fn(...args)`
                : `${indent}const fixture = <Args extends unknown[], A>(fn: (...args: NoInfer<Args>) => A, ...args: Args) => fn(...args)`,
        )
    }
    const permissions = fixtures?.botPermissions
    let initial =
        permissions === undefined
            ? "createTestWorld()"
            : `createTestWorld({ botPermissions: ${JSON.stringify(permissions)}, enforceCapabilities: { permissions: BigInt(${JSON.stringify(permissions)}), mode: "record" } })`
    if (seed) {
        const source =
            seed.source === "bot"
                ? bot
                    ? "entryBot.world"
                    : "bot.world"
                : seed.source === "factory"
                  ? fixtureCall(mode, "simulateWorld", "{ createTestWorld }")
                  : "simulateWorld"
        if (seed.kind === "default") lines.push(`${indent}${source}`)
        else initial = seed.kind === "options" ? `createTestWorld(${source})` : source
    }
    if (!configure) {
        lines.push(`${indent}const world = ${initial}`)
        return
    }
    lines.push(
        `${indent}const simulate = { world: ${initial}, createTestWorld, preserved: false }`,
        `${indent}${bot || rest || replacement ? "const configured = " : ""}${fixtureCall(mode, "configureSimulate", "simulate")}`,
    )
    if (bot) lines.push(`${indent}const bot = configured.bot`)
    if (replacement) {
        const source = replacement.source === "direct" ? "configured" : "configured.world"
        lines.push(`${indent}const world = ${replacement.kind === "options" ? `createTestWorld(${source})` : source}`)
    } else {
        lines.push(`${indent}const world = simulate.world`)
    }
}

function pushOfflineBotSetupLines(options: {
    readonly explicitWorld: boolean
    readonly installRest: boolean
    readonly hasHttpFaults: boolean
    readonly lines: string[]
    readonly indent: string
    readonly mode: SimulateMode
    readonly syntax: SimulateExportSyntax
    readonly hasClockSteps: boolean
    readonly steps: readonly SimulateRecordedStep[]
}): void {
    const { lines, indent, mode, syntax, hasClockSteps, steps } = options
    const isJs = syntax === "js"
    if (steps.some((step) => step.kind !== "fault" && step.effects !== undefined))
        lines.push(`${indent}const secrets = "token" in bot && typeof bot.token === "string" ? [bot.token] : []`)
    if (options.hasHttpFaults) {
        lines.push(
            `${indent}let injected${isJs ? "" : ": { status: number, code: string } | undefined"}`,
            `${indent}const consumeFault = (error${isJs ? "" : ": unknown"}) => {`,
            isJs
                ? `${indent}    const details = error?.details`
                : `${indent}    const details = (error as { details?: Record<string, unknown> } | undefined)?.details`,
            `${indent}    if (!injected || details?.status !== injected.status ||`,
            `${indent}        (details.apiError ?? details.providerCode) !== injected.code) return false`,
            `${indent}    injected = undefined`,
            `${indent}    return true`,
            `${indent}}`,
        )
    }
    lines.push(
        `${indent}const unexpected${isJs ? "" : ": string[]"} = []`,
        `${indent}const onError = "onError" in bot ? bot.onError : undefined`,
        `${indent}const observe = "observe" in bot ? bot.observe : undefined`,
        isJs
            ? `${indent}const botRest = "rest" in bot ? bot.rest : undefined`
            : `${indent}const botRest: unknown = "rest" in bot ? bot.rest : undefined`,
        isJs
            ? `${indent}const botCache = "cache" in bot ? bot.cache : undefined`
            : `${indent}const botCache: unknown = "cache" in bot ? bot.cache : undefined`,
        `${indent}const {`,
        `${indent}    token: _token,`,
        ...(mode === "default" ? [`${indent}    layer: _layer,`] : []),
        `${indent}    instance: _instance,`,
        `${indent}    transport: _transport,`,
        `${indent}    sharding: _sharding,`,
        `${indent}    signal: _signal,`,
        `${indent}    processSignals: _processSignals,`,
        `${indent}    reportFailure: _reportFailure,`,
        `${indent}    drainMs: _drainMs,`,
        `${indent}    world: _world,`,
        `${indent}    rest: _rest,`,
        `${indent}    cache: _cache,`,
        `${indent}    ...botConfig`,
        `${indent}} = {`,
        `${indent}    ...bot,`,
        `${indent}    token: undefined,`,
        ...(mode === "default" ? [`${indent}    layer: undefined,`] : []),
        `${indent}    instance: undefined,`,
        `${indent}    transport: undefined,`,
        `${indent}    sharding: undefined,`,
        `${indent}    signal: undefined,`,
        `${indent}    processSignals: undefined,`,
        `${indent}    reportFailure: undefined,`,
        `${indent}    drainMs: undefined,`,
        `${indent}    world: undefined,`,
        `${indent}    rest: undefined,`,
        `${indent}    cache: undefined,`,
        `${indent}}`,
        ...(isJs
            ? [
                  `${indent}const offlineRest =`,
                  `${indent}    typeof botRest === "object" && botRest !== null && !Array.isArray(botRest)`,
                  `${indent}        ? Object.fromEntries(Object.entries(botRest).filter(([key]) => key !== "rateLimitCoordinator"))`,
                  `${indent}        : botRest`,
                  `${indent}const offlineCache =`,
                  `${indent}    typeof botCache === "object" && botCache !== null && !Array.isArray(botCache)`,
                  `${indent}        ? Object.fromEntries(Object.entries(botCache).filter(([key]) => key !== "snapshotStore"))`,
                  `${indent}        : botCache`,
              ]
            : [
                  `${indent}const offlineRest = (`,
                  `${indent}    typeof botRest === "object" && botRest !== null && !Array.isArray(botRest)`,
                  `${indent}        ? Object.fromEntries(Object.entries(botRest).filter(([key]) => key !== "rateLimitCoordinator"))`,
                  `${indent}        : botRest`,
                  `${indent}) as Parameters<typeof createTestBot>[0]["rest"]`,
                  `${indent}const offlineCache = (`,
                  `${indent}    typeof botCache === "object" && botCache !== null && !Array.isArray(botCache)`,
                  `${indent}        ? Object.fromEntries(Object.entries(botCache).filter(([key]) => key !== "snapshotStore"))`,
                  `${indent}        : botCache`,
                  `${indent}) as`,
                  `${indent}    | Exclude<Parameters<typeof createTestBot>[0]["cache"], object>`,
                  `${indent}    | Omit<Extract<Parameters<typeof createTestBot>[0]["cache"], object>, "messages">`,
              ]),
    )
    const createPrefix = mode === "effect" ? "yield* " : ""
    const readyPrefix = mode === "effect" ? "yield* " : "await "
    lines.push(
        `${indent}const testBot = ${createPrefix}createTestBot({`,
        `${indent}    ...botConfig,`,
        `${indent}    observe(event) {`,
        `${indent}        if (event.type === "restOperation" && event.method !== "GET" &&`,
        `${indent}            (event.outcome === "unknown" || event.outcome === "timeout" || event.outcome === "cancelled"))`,
        `${indent}            unexpected.push(event.method + " " + event.route + " " + event.outcome)`,
        `${indent}        if (typeof observe === "function") return observe(event)`,
        `${indent}    },`,
        `${indent}    ...(typeof onError === "function" ? {`,
        `${indent}        onError(report) {`,
        `${indent}            ${options.hasHttpFaults ? "if (!(report.error instanceof Error && consumeFault(report.error))) " : ""}unexpected.push(report.describe())`,
        `${indent}            return onError(report)`,
        `${indent}        },`,
        `${indent}    } : {}),`,
        `${indent}    ...(offlineRest !== undefined ? { rest: offlineRest } : {}),`,
        `${indent}    ...(offlineCache !== undefined ? { cache: offlineCache } : {}),`,
        ...(mode === "default" && hasClockSteps ? [`${indent}    clock: "manual",`] : []),
        ...(hasClockSteps ? [`${indent}    heartbeatIntervalMs: 86_400_000,`] : []),
        options.explicitWorld ? `${indent}    world,` : `${indent}    world: true,`,
        `${indent}})`,
        ...(mode === "default" ? [`${indent}t.after(() => testBot.shutdown())`] : []),
        ...(options.installRest ? [`${indent}${fixtureCall(mode, "configured.rest", "testBot.rest", "world")}`] : []),
        `${indent}${readyPrefix}testBot.ready()`,
    )
    if (options.hasHttpFaults) {
        lines.push(
            `${indent}let checked = 0`,
            `${indent}const finishStep = () => {`,
            `${indent}    const failures = testBot.failures()`,
            `${indent}    for (const record of failures.slice(checked)) {`,
            `${indent}        assert.ok(!record.otherErrors?.length && consumeFault(record.error), record.message)`,
            `${indent}    }`,
            `${indent}    checked = failures.length`,
            `${indent}    injected = undefined`,
            `${indent}}`,
            `${indent}finishStep()`,
        )
    }
    if (hasClockSteps) pushBackoffHelperLines({ lines, indent, mode, syntax, steps })
}

function botImportLine({ fixtures, botExportKind, botImportPath }: SimulateExportInput): string {
    const imports: string[] = []
    const named: string[] = []
    if (!fixtures?.bot || fixtures.seed?.source === "bot") {
        if (botExportKind === "default") imports.push(fixtures?.bot ? "entryBot" : "bot")
        else named.push(fixtures?.bot ? "bot as entryBot" : "bot")
    }
    if (fixtures?.seed && fixtures.seed.source !== "bot") named.push("simulateWorld")
    if (fixtures?.configure) named.push("configureSimulate")
    if (named.length) imports.push(`{ ${named.join(", ")} }`)
    return `import ${imports.join(", ")} from ${JSON.stringify(botImportPath)}`
}

function needsWorld({ fixtures, steps }: SimulateExportInput): boolean {
    return (
        fixtures?.botPermissions !== undefined ||
        fixtures?.configure ||
        fixtures?.seed !== undefined ||
        steps.some((step) => step.kind !== "fault" && (step.kind !== "say" || step.effects !== undefined))
    )
}

function testingImportLine(input: SimulateExportInput, explicitWorld: boolean): string {
    const specifier =
        input.testingImportSpecifier ??
        (input.mode === "effect" ? "@neontechspace/fluxerly/effect/testing" : "@neontechspace/fluxerly/testing")
    const named = ["createTestBot"]
    if (explicitWorld) {
        const { seed, configure } = input.fixtures ?? {}
        if (configure || seed?.kind !== "world" || seed.source === "factory") named.push("createTestWorld")
        if (input.steps.some((step) => step.kind !== "fault" && step.effects !== undefined))
            named.push("recordedEffects")
    }
    return `import { ${named.join(", ")} } from ${JSON.stringify(specifier)}`
}

/** Generate a standalone, runnable `node:test` file replaying the recorded simulation session */
export function generateSimulateTest(input: SimulateExportInput): string {
    const testName =
        input.testName ??
        (input.steps.some((step) => step.kind !== "fault") ? "simulated bot session" : "bot startup only")
    const syntax: SimulateExportSyntax = input.syntax ?? inferSimulateExportSyntax(input.botImportPath)
    const hasClockSteps = input.steps.some((step) => step.kind === "clock")
    const explicitWorld = needsWorld(input)
    const hasHttpFaults = input.steps.some(
        (step) => step.kind === "fault" && step.fault !== "clear" && step.fault !== "disconnect",
    )

    const clearedVars = new Set<string>()
    for (const step of input.steps) {
        if (step.kind === "fault" && step.fault === "clear" && step.clearedRouteVar !== undefined)
            clearedVars.add(step.clearedRouteVar)
    }

    const lines: string[] = [
        'import assert from "node:assert/strict"',
        'import { test } from "node:test"',
        ...(input.mode === "effect"
            ? [hasClockSteps ? 'import { Effect, Fiber } from "effect"' : 'import { Effect } from "effect"']
            : []),
        ...(input.mode === "effect" && hasClockSteps ? ['import { TestClock } from "effect/testing"'] : []),
        testingImportLine(input, explicitWorld),
        botImportLine(input),
        "",
        `test(${JSON.stringify(testName)}, async (${input.mode === "effect" ? "" : "t"}) => {`,
    ]

    const indent = input.mode === "effect" ? "            " : "    "
    if (input.mode === "effect") {
        lines.push("    await Effect.runPromise(", "        Effect.scoped(", "            Effect.gen(function* () {")
    }
    if (explicitWorld) pushFixtureLines(lines, indent, syntax, input)
    pushOfflineBotSetupLines({
        explicitWorld,
        installRest: input.fixtures?.rest === true,
        hasHttpFaults,
        lines,
        indent,
        mode: input.mode,
        syntax,
        hasClockSteps,
        steps: input.steps,
    })

    const renderContext: RenderContext = { indent, mode: input.mode, clearedVars, hasClockSteps, disconnectSeq: 0 }
    for (const step of input.steps) {
        lines.push("")
        pushStepLines(lines, step, renderContext)
        if (hasHttpFaults && (step.kind !== "fault" || step.fault === "disconnect")) lines.push(`${indent}finishStep()`)
    }

    lines.push("")
    lines.push(`${indent}assert.deepEqual(unexpected, [])`)
    if (explicitWorld) lines.push(`${indent}assert.deepEqual(world.capabilityViolations(), [])`)
    if (!hasHttpFaults || input.failureCodes.length === 0) {
        lines.push(`${indent}assert.deepEqual(testBot.failures(), [])`)
    } else {
        lines.push(
            `${indent}assert.deepEqual(`,
            `${indent}    testBot.failures().map((record) => record.code),`,
            `${indent}    ${JSON.stringify(input.failureCodes)},`,
            `${indent})`,
        )
        if (input.failureStatuses?.some((status) => status !== null))
            lines.push(
                `${indent}assert.deepEqual(`,
                `${indent}    testBot.failures().map((record) => record.error?.details?.status ?? null),`,
                `${indent}    ${JSON.stringify(input.failureStatuses)},`,
                `${indent})`,
            )
    }

    if (input.mode === "effect") {
        if (hasClockSteps) lines.push("            }),", "        ).pipe(Effect.provide(TestClock.layer())),", "    )")
        else lines.push("            }),", "        ),", "    )")
    }
    lines.push("})", "")
    return lines.join("\n")
}
