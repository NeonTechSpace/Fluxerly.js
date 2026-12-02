/**
 * Generates standalone runnable node:test files from recorded `fluxerly simulate` sessions, in either Default or Effect
 * API style with symbolic reply references for `:react last`, exact reply assertions and unhandled-failure checks
 */
import { basename, dirname, relative } from "node:path"
import type { TestPersonaName } from "./testing/types.js"

/** API style for a simulated bot session and its exported test */
export type SimulateMode = "default" | "effect"

/** How the simulated bot entry module exports its bot definition */
export type SimulateBotExportKind = "named" | "default"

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
          readonly kind: "fault"
          readonly fault: "429" | "403" | "disconnect" | "clear"
          readonly routeVar?: string | undefined
          readonly clearedRouteVar?: string | undefined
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
    disconnectSeq: number
}

function pushFaultLines(
    lines: string[],
    step: Extract<SimulateRecordedStep, { readonly kind: "fault" }>,
    context: RenderContext,
): void {
    const { indent, mode, clearedVars } = context
    const prefix = mode === "effect" ? "yield* " : ""
    if (step.fault === "disconnect") {
        const seq = ++context.disconnectSeq
        const beforeVar = `disconnectBefore${seq}`
        const deadlineVar = `disconnectDeadline${seq}`
        const sleepExpr =
            mode === "effect"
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
            `${indent}${mode === "effect" ? "yield* " : "await "}testBot.idle()`,
        )
        return
    }
    if (step.fault === "clear") {
        if (step.clearedRouteVar !== undefined) lines.push(`${indent}${step.clearedRouteVar}.remove()`)
        return
    }
    const assign = step.routeVar !== undefined && clearedVars.has(step.routeVar) ? `const ${step.routeVar} = ` : ""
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
    const { indent, mode } = context
    const waitPrefix = mode === "effect" ? "yield* " : "await "
    if (step.kind === "say") {
        lines.push(
            `${indent}const ${step.stepVar} = ${waitPrefix}testBot.say(${JSON.stringify(step.content)}, { persona: ${JSON.stringify(step.persona)} })`,
        )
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
        lines.push(
            `${indent}const ${step.stepVar} = ${waitPrefix}testBot.react(${targetExpr}, ${JSON.stringify(step.emoji)}, ${optionsLiteral})`,
        )
        pushReplyAssertion(lines, indent, step.stepVar, step.replies)
        return
    }
    if (step.kind === "emit") {
        const beforeVar = `${step.stepVar}Before`
        lines.push(`${indent}const ${beforeVar} = testBot.requests().length`)
        lines.push(
            `${indent}${mode === "effect" ? "yield* " : ""}testBot.emit(${JSON.stringify(step.type)}, ${formatJson(step.payload, indent)})`,
        )
        lines.push(`${indent}${waitPrefix}testBot.idle()`)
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
    pushFaultLines(lines, step, context)
}

function pushOfflineBotSetupLines(lines: string[], indent: string, mode: SimulateMode): void {
    lines.push(
        `${indent}const {`,
        `${indent}    instance: _instance,`,
        `${indent}    transport: _transport,`,
        `${indent}    sharding: _sharding,`,
        `${indent}    rest,`,
        `${indent}    cache,`,
        `${indent}    ...botConfig`,
        `${indent}} = bot`,
        `${indent}const offlineRest =`,
        `${indent}    typeof rest === "object" && rest !== null && !Array.isArray(rest)`,
        `${indent}        ? Object.fromEntries(Object.entries(rest).filter(([key]) => key !== "rateLimitCoordinator"))`,
        `${indent}        : rest`,
        `${indent}const offlineCache =`,
        `${indent}    typeof cache === "object" && cache !== null && !Array.isArray(cache)`,
        `${indent}        ? Object.fromEntries(Object.entries(cache).filter(([key]) => key !== "snapshotStore"))`,
        `${indent}        : cache`,
    )
    const createPrefix = mode === "effect" ? "const testBot = yield* " : "await using testBot = "
    const readyPrefix = mode === "effect" ? "yield* " : "await "
    lines.push(
        `${indent}${createPrefix}createTestBot({`,
        `${indent}    ...botConfig,`,
        `${indent}    ...(offlineRest !== undefined ? { rest: offlineRest } : {}),`,
        `${indent}    ...(offlineCache !== undefined ? { cache: offlineCache } : {}),`,
        `${indent}    world: true,`,
        `${indent}})`,
        `${indent}${readyPrefix}testBot.ready()`,
    )
}

/** Generate a standalone, runnable `node:test` file replaying the recorded simulation session */
export function generateSimulateTest(input: SimulateExportInput): string {
    const testName = input.testName ?? "simulated bot session"
    const testingImport =
        input.testingImportSpecifier ??
        (input.mode === "effect" ? "@neontechspace/fluxerly/effect/testing" : "@neontechspace/fluxerly/testing")
    const botImport =
        input.botExportKind === "default"
            ? `import bot from ${JSON.stringify(input.botImportPath)}`
            : `import { bot } from ${JSON.stringify(input.botImportPath)}`

    const clearedVars = new Set<string>()
    for (const step of input.steps) {
        if (step.kind === "fault" && step.fault === "clear" && step.clearedRouteVar !== undefined)
            clearedVars.add(step.clearedRouteVar)
    }

    const lines: string[] = [
        'import assert from "node:assert/strict"',
        'import { test } from "node:test"',
        ...(input.mode === "effect" ? ['import { Effect } from "effect"'] : []),
        `import { createTestBot } from ${JSON.stringify(testingImport)}`,
        botImport,
        "",
        `test(${JSON.stringify(testName)}, async () => {`,
    ]

    const indent = input.mode === "effect" ? "            " : "    "
    if (input.mode === "effect") {
        lines.push("    await Effect.runPromise(", "        Effect.scoped(", "            Effect.gen(function* () {")
    }
    pushOfflineBotSetupLines(lines, indent, input.mode)

    const renderContext: RenderContext = { indent, mode: input.mode, clearedVars, disconnectSeq: 0 }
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

    if (input.mode === "effect") lines.push("            }),", "        ),", "    )")
    lines.push("})", "")
    return lines.join("\n")
}
