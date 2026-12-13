/** Session diagnostics survive :reset and :reload even when the replay history starts over */
import type { FailureReport } from "#sdk/failures"
import type { Observation, RestObservation } from "#sdk/observer"
import { errorInfo } from "./logging.js"
import type { LogRecord } from "#sdk/logging"
import type { SimulateMode } from "./simulate-export.js"
import type { TestPersonaName, TestRequest } from "./testing/types.js"
import type { WireMessage } from "./testing/fixtures.js"
import { maskText } from "./masking.js"

interface SimulateStep {
    readonly line: number
    readonly kind: string
    readonly persona: TestPersonaName
    attempts: number
    delivered: { id: string; channelId: string; content: string }[]
    roleRequests: readonly string[]
    readonly requests: Pick<RestObservation, "method" | "route" | "status" | "attempt">[]
    injected?: { status: number; method: string; path: string } | { disconnect: true }
    armed?: { status: number; matcher: string }
}

interface SimulateFailure {
    readonly line: number | null
    readonly code: string
    readonly errorCode?: string
    readonly message: string
    readonly expected: boolean
    readonly status?: number
}

export class SimulationReport {
    mode: SimulateMode | undefined
    readonly steps: SimulateStep[] = []
    readonly errors: { line: number | null; message: string; hint?: string }[] = []
    readonly failures: SimulateFailure[] = []
    #current: SimulateStep | undefined
    #secrets: string[] = []
    #expected: { status: number; providerCode: string } | undefined
    #line = 0

    setBot(mode: SimulateMode, options: Readonly<Record<string, unknown>>) {
        this.mode = mode
        if (typeof options.token === "string") this.#secrets.push(options.token)
    }

    /** Preserve application observers and error hooks. Handled reports are absent from TestBot.failures() */
    track(options: Record<string, unknown>) {
        const { observe, onError } = options
        if (observe === undefined || typeof observe === "function") {
            options.observe = (observation: Observation) => {
                if (observation.type === "rest" && this.#current) {
                    const { method, route, status, attempt } = observation
                    this.#current.requests.push({ method, route, status, attempt })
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

    begin(input: string, persona: TestPersonaName, line = this.#line + 1) {
        this.#line = line
        const kind = input.startsWith(":") ? input.slice(1).split(/\s/, 1)[0]!.toLowerCase() : "say"
        this.#current = {
            line,
            kind: maskText(kind, this.#secrets),
            persona,
            attempts: 0,
            delivered: [],
            roleRequests: [],
            requests: [],
        }
        this.steps.push(this.#current)
    }

    end() {
        this.#current = undefined
        this.#expected = undefined
    }

    error(message: string, hint?: string) {
        const error = {
            line: this.#current?.line ?? null,
            message: maskText(message, this.#secrets),
            ...(hint === undefined ? {} : { hint: maskText(hint, this.#secrets) }),
        }
        this.errors.push(error)
        return error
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
        this.failures.push({
            line: this.#current?.line ?? null,
            code: record.code,
            ...(typeof status === "number" ? { status } : {}),
            ...(record.error?.code === undefined ? {} : { errorCode: maskText(record.error.code, this.#secrets) }),
            message: maskText(record.message, this.#secrets),
            expected,
        })
        return expected
    }

    delivery(attempts: number, replies: readonly WireMessage[], roleRequests: readonly string[]) {
        const step = this.#current
        if (!step) return
        step.attempts = attempts
        step.delivered = replies.map(({ id, channel_id, content }) => ({
            id,
            channelId: channel_id,
            content: maskText(content, this.#secrets),
        }))
        step.roleRequests = roleRequests
    }

    result() {
        const unexpectedFailures = this.failures.filter((failure) => !failure.expected).length
        return {
            schemaVersion: 1,
            ok: this.errors.length === 0 && unexpectedFailures === 0,
            mode: this.mode ?? null,
            summary: {
                steps: this.steps.length,
                attempts: this.steps.reduce((total, step) => total + step.attempts, 0),
                delivered: this.steps.reduce((total, step) => total + step.delivered.length, 0),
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
