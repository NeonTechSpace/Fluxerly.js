/** Session diagnostics survive :reset and :reload even when the replay history starts over */
import { realpathSync } from "node:fs"
import { basename, isAbsolute, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import type { FailureReport } from "#sdk/failures"
import type { Observation, RestObservation, RestOperationObservation } from "#sdk/observer"
import { errorInfo } from "./logging.js"
import type { LogRecord } from "#sdk/logging"
import type { SimulateMode } from "./simulate-export.js"
import type { TestWorld, TestWorldCapabilityViolation, TestRequest } from "./testing/types.js"
import type { WireMessage } from "./testing/fixtures.js"
import { maskDetails, maskText } from "./masking.js"
import type { SimulationPermissions } from "./simulation-world.js"
import type { RecordedEffect } from "./testing/recorded-effects.js"
import { profileRestTurn, type RestCostWarning } from "./rest-profile.js"

/** What a step that ran into its time limit was still waiting for */
export interface StuckStep {
    readonly line: number
    /** The limit it ran into, in milliseconds of real time */
    readonly limitMs: number
    /** The handlers and commands that stopping the bot had to cancel */
    readonly handlers: { event: string; command?: string }[]
    readonly waitingEvents: number
    readonly scheduledTasks: number
    /** The requests that still had no result */
    readonly requests: readonly { method: string; path: string }[]
}

interface PermissionViolation extends Omit<TestWorldCapabilityViolation, "requiredBits" | "declaredBits"> {
    readonly requiredBits: string
    readonly declaredBits: string
}

interface SimulateStep {
    explanation?: string
    expectation?: { reply: string; passed: boolean }
    readonly line: number
    readonly kind: string
    persona: string
    channelId?: string
    channels?: readonly { id: string; name: string }[]
    roles?: readonly string[]
    readonly operations: Pick<RestOperationObservation, "method" | "route" | "outcome">[]
    effects?: readonly RecordedEffect[]
    warnings?: readonly RestCostWarning[]
    capabilityViolations?: readonly PermissionViolation[]
    attempts: number
    delivered: { id: string; channelId: string; content: string }[]
    roleRequests: readonly string[]
    readonly requests: Pick<RestObservation, "method" | "route" | "status" | "attempt">[]
    injected?: { status: number; method: string; path: string } | { disconnect: true }
    armed?: { status: number; matcher: string }
    stuck?: Omit<StuckStep, "line">
}

interface SimulateFailure {
    readonly source?: string
    readonly line: number | null
    readonly code: string
    readonly errorCode?: string
    readonly message: string
    readonly expected: boolean
    readonly status?: number
}

function projectPath(root: string, file: string): string | undefined {
    const path = relative(root, file)
    if (!path || isAbsolute(path) || path.split(sep).some((part) => part === ".." || part === "node_modules"))
        return undefined
    return path.split(sep).join("/")
}

/** A project reached through a link, such as one below /tmp on macOS, and the folder behind it, which is the one a stack names */
function projectFolders(project: string): readonly string[] {
    try {
        const real = realpathSync(project)
        return real === project ? [project] : [project, real]
    } catch {
        // allow-silent: A folder that is gone by now has no other name, and the given one still finds its frames
        return [project]
    }
}

// Only a project frame can identify a handler. Never include a raw stack, loader URL or parent directory.
function applicationFrame(root: string, error: LogRecord["error"]): string | undefined {
    const folders = projectFolders(root)
    for (let info = error; info; info = info.cause) {
        for (const frame of info.stack?.split("\n").slice(1) ?? []) {
            const match = /^\s*at (?:.*? \()?(?:async )?(file:\/\/.*|\/.*|[a-zA-Z]:[\\/].*):(\d+):\d+\)?$/.exec(frame)
            if (!match) continue
            try {
                const file = match[1]!.startsWith("file:") ? fileURLToPath(match[1]!) : match[1]!
                for (const folder of folders) {
                    const name = projectPath(folder, file)
                    if (name) return `${name}:${match[2]}`
                }
            } catch {
                // allow-silent: Ignore malformed file URLs supplied in application stacks
            }
        }
    }
    return undefined
}

export function replayLocation(script: string | undefined, line: number): string {
    return script ? `${script}:${line}` : `Line ${line}`
}

export class SimulationReport {
    mode: SimulateMode | undefined
    #project: string | undefined
    script: string | undefined

    setProject(project: string, script?: string) {
        this.#project = project
        if (script) this.script = this.displayFile(script)
    }

    displayFile(file: string): string {
        const path = this.#project && projectPath(this.#project, resolve(this.#project, file))
        return maskText(path ?? basename(file), this.#secrets)
    }

    readonly steps: SimulateStep[] = []
    readonly errors: { line: number | null; message: string; hint?: string }[] = []
    readonly failures: SimulateFailure[] = []
    #current: SimulateStep | undefined
    #secrets: string[] = []
    #expected: { status: number; providerCode: string } | undefined
    #line = 0
    #permissions: SimulationPermissions | undefined
    #recordedViolations = new WeakMap<TestWorld, number>()
    #lifecycle: { capabilityViolations: PermissionViolation[]; unconfirmedWrites: SimulateStep["operations"] } = {
        capabilityViolations: [],
        unconfirmedWrites: [],
    }
    #unconfirmedWrites = 0
    #stuck: StuckStep | undefined

    /** Only for plain JSON records. Never serialize a request, error or a world wholesale */
    scrub<T>(value: T): T {
        return maskDetails({ value }, this.#secrets).value as T
    }

    setPermissions(permissions: SimulationPermissions) {
        if (this.#permissions?.enforced === false && permissions.enforced) {
            this.#permissions = this.scrub({
                ...permissions,
                enforced: false,
                complete: false,
                warnings: [...permissions.warnings, "An earlier world disabled permission enforcement"],
            })
        } else this.#permissions = this.scrub(permissions)
    }

    setBot(mode: SimulateMode, options: Readonly<Record<string, unknown>>) {
        this.mode = mode
        this.rememberToken(options)
    }

    rememberToken(options: Readonly<Record<string, unknown>>) {
        if (typeof options.token === "string" && !this.#secrets.includes(options.token))
            this.#secrets.push(options.token)
    }

    /** Preserve application observers and error hooks. Handled reports are absent from TestBot.failures() */
    track(options: Record<string, unknown>) {
        const { observe, onError } = options
        if (observe === undefined || typeof observe === "function") {
            options.observe = (observation: Observation) => {
                if (observation.type === "rest" && this.#current) {
                    const { method, route, status, attempt } = observation
                    this.#current.requests.push({ method, route: maskText(route, this.#secrets), status, attempt })
                } else if (observation.type === "restOperation") {
                    const { method, route, outcome } = observation
                    const operation = { method, route: maskText(route, this.#secrets), outcome }
                    this.#current?.operations.push(operation)
                    if (
                        method !== "GET" &&
                        (outcome === "unknown" || outcome === "cancelled" || outcome === "timeout")
                    ) {
                        this.#unconfirmedWrites++
                        if (!this.#current) this.#lifecycle.unconfirmedWrites.push(operation)
                    }
                } else if (observation.type === "handler" && observation.outcome === "cancelled") {
                    // Only a cancelled handler names itself, so a stuck step learns what ran when the bot stops
                    const { event, command } = observation
                    this.#stuck?.handlers.push({
                        event,
                        ...(command !== undefined && { command: maskText(command, this.#secrets) }),
                    })
                }
                return observe?.(observation)
            }
        }
        if (typeof onError === "function") {
            options.onError = (report: FailureReport) => {
                const error = errorInfo(report.error, "application", this.#secrets)
                this.failure({ code: report.kind, message: error.message, error })
                return onError(report)
            }
        }
    }

    begin(input: string, persona: string, line = this.#line + 1, channelId?: string) {
        this.#line = line
        const kind = input.startsWith(":") ? input.slice(1).split(/\s/, 1)[0]!.toLowerCase() : "say"
        this.#current = {
            line,
            kind: maskText(kind, this.#secrets),
            persona: maskText(persona, this.#secrets),
            ...(channelId !== undefined && { channelId: maskText(channelId, this.#secrets) }),
            operations: [],
            attempts: 0,
            delivered: [],
            roleRequests: [],
            requests: [],
        }
        this.steps.push(this.#current)
    }

    location(
        persona: string,
        channelId: string,
        channels: readonly { id: string; name: string }[],
        roles: readonly string[],
    ) {
        if (this.#current) Object.assign(this.#current, this.scrub({ persona, channelId, channels, roles }))
    }

    /** Include writes from setup and teardown. A reload can keep the same world's violation history */
    collectViolations(world: TestWorld) {
        const all = world.capabilityViolations()
        const previous = this.#recordedViolations.get(world) ?? 0
        this.#recordedViolations.set(world, all.length)
        if (all.length === previous) return []
        const violations = this.scrub(
            all.slice(previous).map((violation) => ({
                ...violation,
                declaredBits: String(violation.declaredBits),
                requiredBits: String(violation.requiredBits),
            })),
        )
        if (this.#current)
            this.#current.capabilityViolations = [...(this.#current.capabilityViolations ?? []), ...violations]
        else for (const violation of violations) this.#lifecycle.capabilityViolations.push(violation)
        return violations
    }

    end() {
        this.#current = undefined
        this.#expected = undefined
    }

    /** Mark the current step as stuck. Its handlers follow once the bot stops */
    stuck(limitMs: number, work: Pick<StuckStep, "waitingEvents" | "scheduledTasks" | "requests">): StuckStep {
        const details = { limitMs, handlers: [], ...this.scrub(work) }
        this.#stuck = { line: this.#line, ...details }
        if (this.#current) this.#current.stuck = details
        return this.#stuck
    }

    error(message: string, hint?: string, line = this.#current?.line ?? null) {
        const error = {
            line,
            message: maskText(message, this.#secrets),
            ...(hint === undefined ? {} : { hint: maskText(hint, this.#secrets) }),
        }
        this.errors.push(error)
        return error
    }

    explain(text: string) {
        if (this.#current) this.#current.explanation = maskText(text, this.#secrets)
    }

    expectReply(reply: string, passed: boolean) {
        if (this.#current) this.#current.expectation = { reply: maskText(reply, this.#secrets), passed }
    }

    arm(status: number, matcher: string) {
        if (this.#current) this.#current.armed = { status, matcher: maskText(matcher, this.#secrets) }
    }

    disconnect() {
        if (this.#current) this.#current.injected = { disconnect: true }
    }

    /** Only the responder that actually fired can account for a failure, at most once in this step */
    inject(status: number, providerCode: string, request: TestRequest) {
        if (!this.#current) return
        this.#expected = { status, providerCode }
        this.#current.injected = { status, method: request.method, path: maskText(request.path, this.#secrets) }
    }

    failure(record: Pick<LogRecord, "code" | "message" | "error" | "otherErrors">) {
        const details = record.error?.details
        const status = details?.status
        const expected =
            this.#expected !== undefined &&
            status === this.#expected.status &&
            (details?.apiError ?? details?.providerCode) === this.#expected.providerCode &&
            this.#current?.requests.filter((request) => request.status === status).length === 1 &&
            !record.otherErrors?.length
        if (expected) this.#expected = undefined
        const source = this.#project && applicationFrame(this.#project, record.error)
        const failure: SimulateFailure = {
            ...(source && { source: maskText(source, this.#secrets) }),
            line: this.#current?.line ?? null,
            code: record.code,
            ...(typeof status === "number" ? { status } : {}),
            ...(record.error?.code === undefined ? {} : { errorCode: maskText(record.error.code, this.#secrets) }),
            message: maskText(record.message, this.#secrets),
            expected,
        }
        this.failures.push(failure)
        return failure
    }

    delivery({
        attempts,
        replies,
        roleRequests,
        effects,
        requests,
    }: {
        readonly attempts: number
        readonly replies: readonly WireMessage[]
        readonly roleRequests: readonly string[]
        readonly effects: readonly RecordedEffect[]
        readonly requests: readonly TestRequest[]
    }): readonly RestCostWarning[] {
        const step = this.#current
        if (!step) return []
        step.attempts = attempts
        step.delivered = replies.map(({ id, channel_id, content }) => ({
            id: maskText(id, this.#secrets),
            channelId: maskText(channel_id, this.#secrets),
            content: maskText(content, this.#secrets),
        }))
        step.roleRequests = this.scrub(roleRequests)
        step.effects = this.scrub(effects)
        const { warnings } = profileRestTurn(step.line, step.kind, requests, { secrets: this.#secrets })
        if (warnings.length) step.warnings = warnings
        return warnings
    }

    result() {
        const unexpectedFailures = this.failures.filter((failure) => !failure.expected).length
        const capabilityViolations = this.steps.reduce(
            (total, step) => total + (step.capabilityViolations?.length ?? 0),
            this.#lifecycle.capabilityViolations.length,
        )
        const unconfirmedWrites = this.#unconfirmedWrites
        const hasLifecycleFailures =
            this.#lifecycle.capabilityViolations.length > 0 || this.#lifecycle.unconfirmedWrites.length > 0
        return {
            schemaVersion: 1,
            ...(this.script && { script: this.script }),
            ok:
                this.errors.length === 0 &&
                unexpectedFailures === 0 &&
                capabilityViolations === 0 &&
                unconfirmedWrites === 0,
            mode: this.mode ?? null,
            permissions: this.#permissions ?? null,
            ...(hasLifecycleFailures && { lifecycle: this.#lifecycle }),
            summary: {
                steps: this.steps.length,
                attempts: this.steps.reduce((total, step) => total + step.attempts, 0),
                delivered: this.steps.reduce((total, step) => total + step.delivered.length, 0),
                warnings: this.steps.reduce((total, step) => total + (step.warnings?.length ?? 0), 0),
                capabilityViolations,
                unconfirmedWrites,
                injectedFaults: this.steps.filter((step) => step.injected).length,
                expectedFailures: this.failures.length - unexpectedFailures,
                unexpectedFailures,
                errors: this.errors.length,
            },
            steps: this.steps,
            failures: this.failures,
            errors: this.errors,
        }
    }
}
