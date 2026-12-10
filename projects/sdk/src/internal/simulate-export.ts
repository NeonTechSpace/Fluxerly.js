/**
 * Generates standalone runnable node:test files from recorded `fluxerly simulate` sessions, in either Default or Effect
 * API style with symbolic reply references for `:react last`, exact reply assertions and unhandled-failure checks
 */
import { basename, dirname, extname, relative } from "node:path"
import type { TestPersonaName } from "./testing/types.js"

/** API style for a simulated bot session and its exported test */
export type SimulateMode = "default" | "effect"

/** How the simulated bot entry module exports its bot definition */
export type SimulateBotExportKind = "named" | "default"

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

/** One recorded action from a `fluxerly simulate` session */
export type SimulateRecordedStep =
    | {
          readonly kind: "say"
          readonly stepVar: string
          readonly persona: TestPersonaName
          readonly content: string
          readonly replies: readonly string[]
      }
    | {
          readonly kind: "react"
          readonly stepVar: string
          readonly persona: TestPersonaName
          readonly target: SimulateReactionTargetRecord
          readonly emoji: string
          readonly action: "add" | "remove"
          readonly replies: readonly string[]
      }
    | {
          readonly kind: "emit"
          readonly stepVar: string
          readonly type: string
          readonly payload: unknown
          readonly replies: readonly string[]
      }
    | {
          readonly kind: "clock"
          readonly stepVar: string
          readonly ms: number
          readonly replies: readonly string[]
      }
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
    readonly steps: readonly SimulateRecordedStep[]
    readonly failureCodes: readonly string[]
    readonly testName?: string | undefined
    readonly testingImportSpecifier?: string | undefined
    readonly syntax?: SimulateExportSyntax | undefined
}

/** Compute an ESM relative import path from an exported test file to the simulated bot entry */
export function relativeBotImportPath(entryPath: string, outputFilePath?: string): string {
    if (outputFilePath === undefined) return `./${basename(entryPath)}`
    const raw = relative(dirname(outputFilePath), entryPath).replaceAll("\\", "/")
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
    if (step.fault === "http") {
        lines.push(`${indent}${assign}testBot.rest.respondOnce(${JSON.stringify(step.matcher)}, {`)
        pushHttpFaultResponseLines(lines, indent, step.status)
        lines.push(`${indent}})`)
        return
    }
    if (step.fault === "429") {
        lines.push(
            `${indent}${assign}testBot.rest.respondOnce("POST /channels/:id/messages", {`,
            `${indent}    status: 429,`,
            `${indent}    headers: { "retry-after": "0.35" },`,
            `${indent}    body: { code: "RATE_LIMITED", message: "You are being rate limited", retry_after: 0.35 },`,
            `${indent}})`,
        )
        return
    }
    lines.push(
        `${indent}${assign}testBot.rest.respondOnce("POST /channels/:id/messages", {`,
        `${indent}    status: 403,`,
        `${indent}    body: { code: "MISSING_PERMISSIONS", message: "Missing Permissions" },`,
        `${indent}})`,
    )
}

function pushStepLines(lines: string[], step: SimulateRecordedStep, context: RenderContext): void {
    const { indent, mode, hasClockSteps } = context
    const waitPrefix = mode === "effect" ? "yield* " : "await "
    if (step.kind === "say") {
        const callExpr =
            hasClockSteps && mode === "default"
                ? `await sayWithBackoffs(${JSON.stringify(step.content)}, { persona: ${JSON.stringify(step.persona)} })`
                : hasClockSteps && mode === "effect"
                  ? `yield* runWithBackoffs(testBot.say(${JSON.stringify(step.content)}, { persona: ${JSON.stringify(step.persona)} }))`
                  : `${waitPrefix}testBot.say(${JSON.stringify(step.content)}, { persona: ${JSON.stringify(step.persona)} })`
        lines.push(`${indent}const ${step.stepVar} = ${callExpr}`)
        pushReplyAssertion(lines, indent, step.stepVar, step.replies)
        return
    }
    if (step.kind === "react") {
        const optionParts = [`persona: ${JSON.stringify(step.persona)}`]
        if (step.action === "remove") optionParts.push('action: "remove"')
        const optionsLiteral = `{ ${optionParts.join(", ")} }`
        let targetExpr: string
        if (step.target.kind === "symbolic") {
            const targetVar = `${step.stepVar}Target`
            lines.push(`${indent}const ${targetVar} = ${step.target.stepVar}[${step.target.index}]`)
            lines.push(`${indent}assert.ok(${targetVar})`)
            targetExpr = targetVar
        } else {
            targetExpr = JSON.stringify(step.target.messageId)
        }
        const callExpr =
            hasClockSteps && mode === "default"
                ? `await reactWithBackoffs(${targetExpr}, ${JSON.stringify(step.emoji)}, ${optionsLiteral})`
                : hasClockSteps && mode === "effect"
                  ? `yield* runWithBackoffs(testBot.react(${targetExpr}, ${JSON.stringify(step.emoji)}, ${optionsLiteral}))`
                  : `${waitPrefix}testBot.react(${targetExpr}, ${JSON.stringify(step.emoji)}, ${optionsLiteral})`
        lines.push(`${indent}const ${step.stepVar} = ${callExpr}`)
        pushReplyAssertion(lines, indent, step.stepVar, step.replies)
        return
    }
    if (step.kind === "emit") {
        const beforeVar = `${step.stepVar}Before`
        const countersVar = `${step.stepVar}Counters`
        lines.push(`${indent}const ${beforeVar} = testBot.requests().length`)
        if (hasClockSteps && mode === "default") lines.push(`${indent}const ${countersVar} = testBot.counters()`)
        lines.push(
            `${indent}${mode === "effect" ? "yield* " : ""}testBot.emit(${JSON.stringify(step.type)}, ${formatJson(step.payload, indent)})`,
        )
        if (hasClockSteps && mode === "effect") {
            lines.push(`${indent}yield* runWithBackoffs(testBot.idle())`)
        } else {
            lines.push(`${indent}${waitPrefix}testBot.idle()`)
            if (hasClockSteps && mode === "default") {
                lines.push(
                    `${indent}await drainBackoffs(${countersVar}.rateLimitWaits, ${countersVar}.restRetries, testBot.requests().length, new Set(testBot.world?.messages.keys() ?? []))`,
                )
            }
        }
        lines.push(
            `${indent}const ${step.stepVar} = testBot`,
            `${indent}    .requests()`,
            `${indent}    .slice(${beforeVar})`,
            `${indent}    .filter((request) => request.method === "POST" && /^\\/channels\\/[^/]+\\/messages$/.test(request.path))`,
            `${indent}    .map((request) =>`,
            `${indent}        typeof request.body === "object" &&`,
            `${indent}        request.body !== null &&`,
            `${indent}        "content" in request.body &&`,
            `${indent}        typeof request.body.content === "string"`,
            `${indent}            ? request.body.content`,
            `${indent}            : "",`,
            `${indent}    )`,
            `${indent}assert.deepEqual(${step.stepVar}, ${JSON.stringify(step.replies)})`,
        )
        return
    }
    if (step.kind === "clock") {
        const beforeVar = `${step.stepVar}Before`
        lines.push(`${indent}const ${beforeVar} = new Set(testBot.world?.messages.keys() ?? [])`)
        if (mode === "effect") {
            lines.push(`${indent}yield* TestClock.adjust(${JSON.stringify(`${step.ms} millis`)})`)
            lines.push(`${indent}yield* runWithBackoffs(testBot.idle())`)
        } else {
            lines.push(`${indent}await testBot.advance(${step.ms})`)
        }
        lines.push(
            `${indent}const ${step.stepVar} = [...(testBot.world?.messages.values() ?? [])].filter(`,
            `${indent}    (message) => !${beforeVar}.has(message.id) && message.author.id === testBot.world?.botUser.id,`,
            `${indent})`,
        )
        pushReplyAssertion(lines, indent, step.stepVar, step.replies)
        return
    }
    pushFaultLines(lines, step, context)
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
    const needsSayHelper = steps.some((step) => step.kind === "say")
    const needsReactHelper = steps.some((step) => step.kind === "react")
    const needsEmitDrain = steps.some((step) => step.kind === "emit")
    if (!needsSayHelper && !needsReactHelper && !needsEmitDrain) return
    lines.push(
        isJs
            ? `${indent}const collectReplies = (fromReq, existingIds) => {`
            : `${indent}const collectReplies = (fromReq: number, existingIds: Set<string>) => {`,
        `${indent}    const added = [...(testBot.world?.messages.values() ?? [])].filter(`,
        `${indent}        (message) => !existingIds.has(message.id) && message.author.id === testBot.world?.botUser.id,`,
        `${indent}    )`,
        `${indent}    if (added.length > 0) return added`,
        `${indent}    return testBot`,
        `${indent}        .requests()`,
        `${indent}        .slice(fromReq)`,
        `${indent}        .filter((request) => request.method === "POST" && /^\\/channels\\/[^/]+\\/messages$/.test(request.path))`,
        `${indent}        .map((request) =>`,
        `${indent}            testBot.fixtures.message({`,
        `${indent}                channel_id: request.path.split("/")[2] ?? testBot.world?.channel.id ?? testBot.fixtures.ids.channel,`,
        `${indent}                author: testBot.world?.botUser ?? testBot.fixtures.botUser(),`,
        `${indent}                content:`,
        `${indent}                    typeof request.body === "object" &&`,
        `${indent}                    request.body !== null &&`,
        `${indent}                    "content" in request.body &&`,
        `${indent}                    typeof request.body.content === "string"`,
        `${indent}                        ? request.body.content`,
        `${indent}                        : "",`,
        `${indent}            }),`,
        `${indent}        )`,
        `${indent}}`,
        isJs
            ? `${indent}const drainBackoffs = async (beforeWaits, beforeRetries, afterReqs, existingIds) => {`
            : `${indent}const drainBackoffs = async (beforeWaits: number, beforeRetries: number, afterReqs: number, existingIds: Set<string>) => {`,
        isJs
            ? `${indent}    const extra = []`
            : `${indent}    const extra: ReturnType<typeof testBot.fixtures.message>[] = []`,
        `${indent}    for (let step = 0; step < 12; step++) {`,
        `${indent}        const diag = testBot.client.diagnostics().rest`,
        `${indent}        const counters = testBot.counters()`,
        `${indent}        const pendingRest = diag.activeRequests > 0 || diag.queuedRequests > 0`,
        `${indent}        const waitingForBackoff =`,
        `${indent}            diag.rateLimitHold !== null ||`,
        `${indent}            ((counters.rateLimitWaits > beforeWaits || counters.restRetries > beforeRetries) && pendingRest)`,
        `${indent}        if (!waitingForBackoff) break`,
        `${indent}        const stepMs = Math.max(1, (diag.rateLimitHold?.waitMs ?? 1_500) + 10)`,
        `${indent}        const stepStartReqs = testBot.requests().length`,
        `${indent}        await testBot.advance(stepMs)`,
        `${indent}        for (const msg of collectReplies(Math.max(afterReqs, stepStartReqs), existingIds)) {`,
        `${indent}            existingIds.add(msg.id)`,
        `${indent}            extra.push(msg)`,
        `${indent}        }`,
        `${indent}    }`,
        `${indent}    return extra`,
        `${indent}}`,
    )
    if (needsSayHelper) {
        lines.push(
            isJs
                ? `${indent}const sayWithBackoffs = async (content, options) => {`
                : `${indent}const sayWithBackoffs = async (content: string, options: Parameters<typeof testBot.say>[1]) => {`,
            `${indent}    const before = testBot.counters()`,
            `${indent}    const replies = await testBot.say(content, options)`,
            `${indent}    const existingIds = new Set(testBot.world?.messages.keys() ?? [])`,
            `${indent}    const extra = await drainBackoffs(before.rateLimitWaits, before.restRetries, testBot.requests().length, existingIds)`,
            `${indent}    return extra.length === 0 ? replies : [...replies, ...extra]`,
            `${indent}}`,
        )
    }
    if (needsReactHelper) {
        lines.push(
            ...(isJs
                ? [`${indent}const reactWithBackoffs = async (target, emoji, options) => {`]
                : [
                      `${indent}const reactWithBackoffs = async (`,
                      `${indent}    target: Parameters<typeof testBot.react>[0],`,
                      `${indent}    emoji: string,`,
                      `${indent}    options: Parameters<typeof testBot.react>[2],`,
                      `${indent}) => {`,
                  ]),
            `${indent}    const before = testBot.counters()`,
            `${indent}    const replies = await testBot.react(target, emoji, options)`,
            `${indent}    const existingIds = new Set(testBot.world?.messages.keys() ?? [])`,
            `${indent}    const extra = await drainBackoffs(before.rateLimitWaits, before.restRetries, testBot.requests().length, existingIds)`,
            `${indent}    return extra.length === 0 ? replies : [...replies, ...extra]`,
            `${indent}}`,
        )
    }
}

function pushOfflineBotSetupLines(options: {
    readonly lines: string[]
    readonly indent: string
    readonly mode: SimulateMode
    readonly syntax: SimulateExportSyntax
    readonly hasClockSteps: boolean
    readonly steps: readonly SimulateRecordedStep[]
}): void {
    const { lines, indent, mode, syntax, hasClockSteps, steps } = options
    const isJs = syntax === "js"
    lines.push(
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
    const createPrefix = mode === "effect" ? "const testBot = yield* " : "await using testBot = "
    const readyPrefix = mode === "effect" ? "yield* " : "await "
    lines.push(
        `${indent}${createPrefix}createTestBot({`,
        `${indent}    ...botConfig,`,
        `${indent}    ...(offlineRest !== undefined ? { rest: offlineRest } : {}),`,
        `${indent}    ...(offlineCache !== undefined ? { cache: offlineCache } : {}),`,
        ...(mode === "default" && hasClockSteps ? [`${indent}    clock: "manual",`] : []),
        ...(hasClockSteps ? [`${indent}    heartbeatIntervalMs: 86_400_000,`] : []),
        `${indent}    world: true,`,
        `${indent}})`,
        `${indent}${readyPrefix}testBot.ready()`,
    )
    if (hasClockSteps) pushBackoffHelperLines({ lines, indent, mode, syntax, steps })
}

/** Generate a standalone, runnable `node:test` file replaying the recorded simulation session */
export function generateSimulateTest(input: SimulateExportInput): string {
    const testName = input.testName ?? "simulated bot session"
    const syntax: SimulateExportSyntax = input.syntax ?? inferSimulateExportSyntax(input.botImportPath)
    const testingImport =
        input.testingImportSpecifier ??
        (input.mode === "effect" ? "@neontechspace/fluxerly/effect/testing" : "@neontechspace/fluxerly/testing")
    const botImport =
        input.botExportKind === "default"
            ? `import bot from ${JSON.stringify(input.botImportPath)}`
            : `import { bot } from ${JSON.stringify(input.botImportPath)}`
    const hasClockSteps = input.steps.some((step) => step.kind === "clock")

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
        `import { createTestBot } from ${JSON.stringify(testingImport)}`,
        botImport,
        "",
        `test(${JSON.stringify(testName)}, async () => {`,
    ]

    const indent = input.mode === "effect" ? "            " : "    "
    if (input.mode === "effect") {
        lines.push("    await Effect.runPromise(", "        Effect.scoped(", "            Effect.gen(function* () {")
    }
    pushOfflineBotSetupLines({ lines, indent, mode: input.mode, syntax, hasClockSteps, steps: input.steps })

    const renderContext: RenderContext = { indent, mode: input.mode, clearedVars, hasClockSteps, disconnectSeq: 0 }
    for (const step of input.steps) {
        lines.push("")
        pushStepLines(lines, step, renderContext)
    }

    lines.push("")
    if (input.failureCodes.length === 0) {
        lines.push(`${indent}assert.deepEqual(testBot.failures(), [])`)
    } else {
        lines.push(
            `${indent}assert.deepEqual(`,
            `${indent}    testBot.failures().map((record) => record.code),`,
            `${indent}    ${JSON.stringify(input.failureCodes)},`,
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
