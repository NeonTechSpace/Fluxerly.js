/**
 * Failure reporter: Routes application failures to onError hooks or Error records.
 * Invariant: Hooks run one at a time, in order, through a bounded queue owned by the client, subscription or command router, with
 * one worker in the owner's context, so a failure only enqueues its report and never holds a handler slot. Overflowing reports and
 * hook failures are logged with the original failure and counted, and a failing hook is never invoked recursively. Shutdown
 * interrupts running hooks, waits a bounded time and logs the interrupted and queued reports. Reporting never throws: An
 * indescribable value still produces a record, and a fault while reporting counts as a log output failure. Implements [SDK contracts: User-handler failures](/docs/SDK-CONTRACTS.md#user-handler-failures)
 */
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Queue from "effect/Queue"
import { ClientClosedError, expectedSdkError } from "#sdk/errors"
import type { EventName } from "#sdk/events"
import type { FailureKind, FailureMessageReference, FailureReport } from "#sdk/failures"
import type { LogCategory } from "#sdk/logging"
import { ownCleanup } from "./cleanup-owner.js"
import { supportsTerminalColor } from "./cli-theme.js"
import { withOwnedWorker, withoutOwnedWorker } from "./client/ownership.js"
import { errorInfo, errorText, otherFailures, type ClientLogger, type LogInput } from "./logging.js"
import { maskedMessage, maskText } from "./masking.js"
import { applicationMarked } from "./defects.js"
import type { LogCode } from "./code-catalogue.js"
import { fiberRejectionScope, withoutRejectionScope } from "./rejection-scope.js"

/** A failure report with the native Cause retained for Effect hooks */
export interface InternalReport extends FailureReport {
    readonly cause: Cause.Cause<unknown>
}

export interface ReportInput {
    readonly kind: FailureKind
    readonly error?: unknown
    readonly cause?: Cause.Cause<unknown> | undefined
    readonly event?: EventName | undefined
    readonly command?: string | undefined
    readonly subscriptionId?: string | undefined
    readonly taskName?: string | undefined
    readonly message?: FailureMessageReference | undefined
}

/**
 * The fault a defect report names: The first defect the application raised or that is not an expected SDK error, since
 * Effect turns a typed failure beside a defect into a defect too, otherwise the first defect
 */
export function primaryFault(cause: Cause.Cause<unknown>): unknown {
    const dies = cause.reasons.filter((reason) => reason._tag === "Die")
    const fault = dies.find((reason) => applicationMarked(reason) || !expectedSdkError(reason.defect)) ?? dies[0]
    return fault === undefined ? Cause.squash(cause) : fault.defect
}

/** The value a failure report exposes: The first typed failure, otherwise the first defect */
export function primaryError(cause: Cause.Cause<unknown>): unknown {
    const fail = cause.reasons.find((reason) => reason._tag === "Fail")
    if (fail?._tag === "Fail") return fail.error
    const die = cause.reasons.find((reason) => reason._tag === "Die")
    if (die?._tag === "Die") return die.defect
    return Cause.squash(cause)
}

/** Keep only IDs from a message-like payload */
export function messageReference(value: unknown): FailureMessageReference | undefined {
    if (typeof value !== "object" || value === null) return undefined
    const candidate = value as { id?: unknown; channelId?: unknown; guildId?: unknown; content?: unknown }
    if (typeof candidate.id !== "string" || typeof candidate.channelId !== "string" || !("content" in candidate))
        return undefined
    return Object.freeze({
        id: candidate.id,
        channelId: candidate.channelId,
        ...(typeof candidate.guildId === "string" ? { guildId: candidate.guildId } : {}),
    })
}

/** IDs of a known message, without its content */
export function messageIds(message: {
    readonly id: string
    readonly channelId: string
    readonly guildId?: string | undefined
}): FailureMessageReference {
    return Object.freeze({
        id: message.id,
        channelId: message.channelId,
        ...(message.guildId === undefined ? {} : { guildId: message.guildId }),
    })
}

/** What failed, as a sentence start that never begins with an identifier */
const kindText: Record<FailureKind, string> = {
    handler: "A handler failed",
    overflow: "A subscription overflowed",
    collector: "A collector callback failed",
    filter: "A collector filter failed",
    progress: "A cleanup progress callback failed",
    cache: "A cache callback failed",
    observer: "A state observer failed",
    task: "A scheduled task failed",
}

function subject(report: ReportInput) {
    if (report.command !== undefined) return `Command ${report.command} failed`
    if (report.event !== undefined && report.kind === "handler") return `The ${report.event} handler failed`
    if (report.event !== undefined && report.kind === "overflow") return `The ${report.event} subscription overflowed`
    if (report.taskName !== undefined && report.kind === "task")
        return `The scheduled task ${JSON.stringify(report.taskName)} failed`
    return kindText[report.kind]
}

/** The subject of a log record. A collector reports at most one callback or filter failure, so a record names its
 * message and channel, which keeps equal failures of different collectors apart when records are deduplicated
 */
function recordSubject(report: ReportInput) {
    const message = report.kind === "collector" || report.kind === "filter" ? report.message : undefined
    return message === undefined
        ? subject(report)
        : `${subject(report)} on message ${message.id} in channel ${message.channelId}`
}

/** The subject in mid-sentence. Only the leading article or noun is lowercased, never an identifier */
function lowerFirst(text: string) {
    return `${text[0]!.toLowerCase()}${text.slice(1)}`
}

function context(report: ReportInput) {
    const parts = [
        report.subscriptionId === undefined ? undefined : `subscription ${report.subscriptionId}`,
        report.message === undefined
            ? undefined
            : `message ${report.message.id} in channel ${report.message.channelId}`,
    ].filter((part) => part !== undefined)
    return parts.length ? ` (${parts.join(", ")})` : ""
}

/** Build a frozen report. The describe method masks the client's credentials and credential patterns in its whole text,
 * including a task name in the subject, while the report's fields keep their original values
 */
export function makeReport(input: ReportInput, secrets: readonly string[] = []): InternalReport {
    const cause = input.cause ?? Cause.fail(input.error)
    const error = input.cause !== undefined && !("error" in input) ? primaryError(input.cause) : input.error
    const origin = input.kind === "overflow" ? "sdk" : "application"
    return Object.freeze({
        kind: input.kind,
        error,
        cause,
        ...(input.event === undefined ? {} : { event: input.event }),
        ...(input.command === undefined ? {} : { command: input.command }),
        ...(input.subscriptionId === undefined ? {} : { subscriptionId: input.subscriptionId }),
        ...(input.taskName === undefined ? {} : { taskName: input.taskName }),
        ...(input.message === undefined ? {} : { message: input.message }),
        describe: (options?: { readonly color?: boolean | "auto" }) => {
            const color = options?.color === "auto" ? supportsTerminalColor(process.stderr) : options?.color === true
            return [
                maskText(`${subject(input)}${context(input)}`, secrets),
                errorText(errorInfo(error, origin, secrets), "  ", true, "", color, secrets),
                ...otherFailures(cause, error).map((other) =>
                    errorText(errorInfo(other, origin, secrets), "  ", true, "Also failed: ", color, secrets),
                ),
            ].join("\n")
        },
    })
}

const categories: Record<FailureKind, LogCategory> = {
    handler: "events",
    overflow: "events",
    collector: "collectors",
    filter: "collectors",
    progress: "sdk",
    cache: "cache",
    observer: "lifecycle",
    task: "lifecycle",
}

const codes: Record<FailureKind, LogCode> = {
    handler: "events.handlerFailed",
    overflow: "events.overflow",
    collector: "collectors.callbackFailed",
    filter: "collectors.filterFailed",
    progress: "cleanup.progressFailed",
    cache: "cache.policyFailed",
    observer: "lifecycle.observerFailed",
    task: "lifecycle.taskFailed",
}

/** Why a report was logged instead of reaching its hook, recorded as fields.reportOutcome */
type ReportOutcome = "queueFull" | "interrupted" | "clientClosed" | "subscriptionClosed"

/** Notes appended to the message of a report logged instead of reaching its hook */
const reportNotes: Record<ReportOutcome, string> = {
    queueFull: " (onError queue is full, so this report was logged instead)",
    interrupted: " (interrupted before onError finished)",
    clientClosed: " (the client closed before onError received it)",
    subscriptionClosed: " (the subscription closed before onError received it)",
}

/** Log a report at Error, or Debug when a hook already received it. Never throws: A fault while logging is counted
 * in sinkFailures and described once on standard error
 */
function logReport(
    logger: ClientLogger,
    report: InternalReport,
    options: {
        readonly handled?: boolean
        readonly outcome?: ReportOutcome
        readonly context?: Context.Context<never> | undefined
        /** The community or channel of a claimed rest.rejected record, which the failure then names in its place */
        readonly target?: RejectionTarget
    } = {},
) {
    try {
        const error = report.error
        const errorMessage = maskedMessage(error)
        logger.log(
            {
                level: options.handled ? "debug" : "error",
                category: report.command === undefined ? categories[report.kind] : "commands",
                code: report.command === undefined ? codes[report.kind] : "commands.failed",
                message: `${recordSubject(report)}${options.handled ? " and was passed to onError" : `: ${errorMessage}`}${options.outcome === undefined ? "" : reportNotes[options.outcome]}`,
                event: report.event,
                command: report.command,
                subscriptionId: report.subscriptionId,
                // Undefined fields are omitted from the record
                fields: {
                    task: report.taskName,
                    messageId: report.message?.id,
                    channelId: report.message?.channelId ?? options.target?.channelId,
                    guildId: report.message?.guildId ?? options.target?.guildId,
                    reportOutcome: options.outcome,
                },
                ...(options.handled ? {} : { error, cause: report.cause }),
                origin: report.kind === "overflow" ? "sdk" : "application",
            },
            options.context,
        )
    } catch (fault) {
        logger.outputFailure(fault)
    }
}

/** The community and channel IDs a handler failure names */
type RejectionTarget = { guildId?: string | undefined; channelId?: string | undefined }

/**
 * Log a report that no hook receives. A handler failure caused by a rejected token or permission claims the held
 * rest.rejected record of its invocation by identity, directly or in its cause chain, if the record is still held, and
 * names the record's community or channel in its own fields. A record whose target differs from one the failure already
 * names stays held, so its Warn still shows that target. The rejection is logged once unless the handler fails more than
 * one second later. Never throws
 */
export function logHandlerReport(
    logger: ClientLogger,
    report: InternalReport,
    context: Context.Context<never> | undefined,
) {
    const target: RejectionTarget = { guildId: report.message?.guildId, channelId: report.message?.channelId }
    // Keep a record whose target cannot be copied, because another target already fills that field
    const keep = (input: LogInput) => {
        for (const key of ["guildId", "channelId"] as const) {
            const id = input.fields?.[key]
            if (typeof id !== "string") continue
            target[key] ??= id
            if (target[key] !== id) return true
        }
        return false
    }
    if (report.kind === "handler" && context !== undefined) fiberRejectionScope(context)?.claim(report.error, keep)
    logReport(logger, report, { context, target })
}

/** Log a failed hook together with the original failure it was reporting. Never throws */
function logHookFailure(
    logger: ClientLogger,
    report: InternalReport,
    hookCause: Cause.Cause<unknown>,
    context?: Context.Context<never>,
) {
    logger.count("hookFailures")
    try {
        const hookError = primaryError(hookCause)
        logger.log(
            {
                level: "error",
                category: "events",
                code: "events.hookFailed",
                message: `The onError hook failed while reporting that ${lowerFirst(recordSubject(report))}: ${maskedMessage(hookError)}`,
                event: report.event,
                command: report.command,
                subscriptionId: report.subscriptionId,
                error: hookError,
                cause: hookCause,
                origin: "application",
            },
            context,
        )
    } catch (fault) {
        logger.outputFailure(fault)
    }
    logReport(logger, report, { context })
}

/**
 * One bounded, sequential onError queue. Offering a report only enqueues it. A single worker fiber, forked lazily
 * from the owner's context, calls the hook one report at a time in order and exits when the queue is empty.
 * A full queue logs the report at Error and counts it in reportsDropped. Closing interrupts a running hook without
 * waiting for it and logs the interrupted report and every queued one, so no report disappears
 */
export class HookQueue {
    readonly #queue: Queue.Queue<InternalReport>
    #worker: Fiber.Fiber<void> | undefined
    #current: InternalReport | undefined
    readonly #cleanupDefects: Cause.Die[] = []
    #closed = false
    /** Set when the running hook itself starts client shutdown, so later queued reports never invoke it */
    #shuttingDown = false

    constructor(
        private readonly logger: () => ClientLogger | undefined,
        private readonly hook: (report: InternalReport) => Effect.Effect<unknown, unknown>,
        private readonly context: () => Context.Context<never> | undefined,
        capacity: number,
        private readonly closedOutcome: "clientClosed" | "subscriptionClosed",
        private readonly track: { add(queue: HookQueue): void; delete(queue: HookQueue): void; closed(): boolean },
        private readonly owner?: FailureReporter | undefined,
    ) {
        this.#queue = Effect.runSync(Queue.bounded<InternalReport>(capacity))
    }

    /** Whether this queue's worker is the given fiber, so a hook that requests shutdown does not join itself */
    owns(fiberId: number) {
        return this.#worker?.id === fiberId
    }

    /** Queue a report for the hook. Never runs the hook inline and never throws */
    offer(report: InternalReport) {
        const logger = this.logger()
        try {
            if (this.#closed || this.#shuttingDown || this.track.closed()) {
                if (logger) logReport(logger, report, { outcome: this.closedOutcome })
                return
            }
            if (!Queue.offerUnsafe(this.#queue, report)) {
                logger?.count("reportsDropped")
                if (logger) logReport(logger, report, { outcome: "queueFull" })
                return
            }
            this.#start()
        } catch (fault) {
            logger?.outputFailure(fault)
        }
    }

    #beginShutdown() {
        this.#shuttingDown = true
    }

    #start() {
        if (this.#worker || this.#closed || this.#shuttingDown) return
        const owner = this
        const work = Effect.withFiber((fiber) =>
            Effect.uninterruptibleMask((restore) =>
                Effect.gen(function* () {
                    // Because runFork can start synchronously, yield so the worker is recorded before a hook can ask for shutdown
                    yield* restore(Effect.yieldNow)
                    while (!owner.#closed && !owner.#shuttingDown) {
                        const next = Queue.takeUnsafe(owner.#queue)
                        if (next === undefined || Exit.isFailure(next)) return
                        const report = next.value
                        owner.#current = report
                        const invoke = Effect.suspend(() => owner.hook(report))
                        const guarded =
                            owner.owner === undefined
                                ? withoutOwnedWorker(invoke)
                                : withOwnedWorker(invoke, {
                                      kind: "hook",
                                      owner: owner.owner,
                                      fiber,
                                      onSelfShutdown: () => owner.#beginShutdown(),
                                  })
                        const exit = yield* Effect.exit(restore(guarded))
                        // The close() call already logged a report whose hook it interrupted. A defect raised while the hook
                        // cleaned up is a cleanup fault, which shutdown returns
                        if (owner.#current !== report || owner.#shuttingDown) {
                            if (Exit.isFailure(exit)) owner.#keepCleanupDefects(exit.cause)
                            if (owner.#current === report) {
                                owner.#current = undefined
                                const logger = owner.logger()
                                if (logger) logReport(logger, report, { outcome: "interrupted" })
                            }
                            return
                        }
                        owner.#current = undefined
                        owner.#settle(report, exit)
                    }
                }),
            ),
        )
        const context = this.context()
        this.track.add(this)
        const fiber = (context ? Effect.runForkWith(context) : Effect.runFork)(
            work.pipe(
                Effect.ensuring(
                    Effect.sync(() => {
                        if (owner.#worker !== fiber) return
                        owner.#worker = undefined
                        // Stay tracked while shutting down so FailureReporter.shutdown drains queued reports and cleanup defects
                        if (!owner.#shuttingDown) owner.track.delete(owner)
                        // A report offered while this worker was finishing starts a new one
                        if (!owner.#closed && !owner.#shuttingDown && Queue.sizeUnsafe(owner.#queue) > 0) owner.#start()
                    }),
                ),
            ),
        )
        this.#worker = fiber
    }

    /** Defects raised while a hook that close() interrupted cleaned up, each once */
    #keepCleanupDefects(cause: Cause.Cause<unknown>) {
        for (const reason of cause.reasons)
            if (Cause.isDieReason(reason) && !this.#cleanupDefects.some((kept) => kept.defect === reason.defect))
                this.#cleanupDefects.push(ownCleanup(reason, { subject: "an onError hook" }))
    }

    /** Take and clear defects raised while hooks that close() interrupted cleaned up, including those in the worker's own exit */
    cleanupDefects(workerExit: Exit.Exit<unknown, unknown> | undefined): readonly Cause.Die[] {
        if (workerExit !== undefined && Exit.isFailure(workerExit)) this.#keepCleanupDefects(workerExit.cause)
        return this.#cleanupDefects.splice(0)
    }

    #settle(report: InternalReport, exit: Exit.Exit<unknown, unknown>) {
        const logger = this.logger()
        if (!logger) return
        if (Exit.isSuccess(exit)) logReport(logger, report, { handled: true })
        else if (!Cause.hasInterruptsOnly(exit.cause)) logHookFailure(logger, report, exit.cause)
        // The hook interrupted itself: It did not finish, so the report is logged and the next one continues
        else logReport(logger, report, { outcome: "interrupted" })
    }

    /** Stop delivery and interrupt a running hook without waiting for it. The interrupted report and queued reports
     * are logged. Returns the interrupted worker so a caller can allow it a bounded time to finish its cleanup
     */
    close(): Fiber.Fiber<void> | undefined {
        if (this.#closed) return undefined
        this.#closed = true
        const worker = this.#worker
        const current = this.#current
        this.#worker = undefined
        this.#current = undefined
        this.track.delete(this)
        worker?.interruptUnsafe()
        const logger = this.logger()
        if (logger) {
            if (current) logReport(logger, current, { outcome: "interrupted" })
            while (true) {
                const next = Queue.takeUnsafe(this.#queue)
                if (next === undefined || Exit.isFailure(next)) break
                logReport(logger, next.value, { outcome: this.closedOutcome })
            }
        }
        return worker
    }
}

const clientCapacity = 256
/** Longest time shutdown waits for interrupted hooks to finish their cleanup */
const hookInterruptGraceMs = 1_000

/** A wall-clock delay independent of the Effect clock, so a test clock cannot hold shutdown open */
function wallDelay(milliseconds: number): Effect.Effect<void> {
    return Effect.callback<void>((resume) => {
        const timer = setTimeout(() => resume(Effect.void), milliseconds)
        return Effect.sync(() => clearTimeout(timer))
    })
}
/** Reports that wait for one subscription's or command router's onError hook */
const subscriptionHookCapacity = 64

/** Client-wide failure reporting: The client-level onError queue, plus every active subscription hook queue so that
 * shutdown can stop them all without waiting for a hook that never finishes
 */
export class FailureReporter {
    readonly #client: HookQueue | undefined
    readonly #active = new Set<HookQueue>()
    readonly #refusals = new WeakSet<object>()
    #closed = false
    readonly #tracker = {
        add: (queue: HookQueue) => void this.#active.add(queue),
        delete: (queue: HookQueue) => void this.#active.delete(queue),
        closed: () => this.#closed,
    }

    constructor(
        private readonly logger: ClientLogger,
        hook: ((report: InternalReport) => Effect.Effect<unknown, unknown>) | undefined,
        context: () => Context.Context<never> | undefined,
    ) {
        this.#client =
            hook && new HookQueue(() => logger, hook, context, clientCapacity, "clientClosed", this.#tracker, this)
    }

    get hasHook() {
        return this.#client !== undefined
    }

    /**
     * The error for work that this client refuses because it is draining, such as a question that no reply can answer
     * anymore. A handler that fails with it was ended by the shutdown, see endedByShutdown
     */
    refusal(): ClientClosedError {
        const error = new ClientClosedError()
        this.#refusals.add(error)
        return error
    }

    /**
     * Whether a handler failed only because this client refused its work during a drain. Such a handler counts as
     * interrupted, like one that is still waiting when the drain ends. A ClientClosedError from another client, or one
     * that the application raised, remains the handler's own failure
     */
    endedByShutdown(cause: Cause.Cause<unknown>): boolean {
        return (
            cause.reasons.length > 0 &&
            cause.reasons.every((reason) => {
                const error = reason._tag === "Fail" ? reason.error : reason._tag === "Die" ? reason.defect : undefined
                return typeof error === "object" && error !== null && this.#refusals.has(error)
            })
        )
    }

    /** Whether the fiber delivers reports to any client or subscription hook */
    owns(fiberId: number) {
        for (const queue of this.#active) if (queue.owns(fiberId)) return true
        return false
    }

    /** A bounded queue for one subscription's own hook, stopped with the client */
    subscriptionQueue(
        hook: (report: InternalReport) => Effect.Effect<unknown, unknown>,
        context: Context.Context<never> | undefined,
    ): HookQueue {
        return new HookQueue(
            () => this.logger,
            hook,
            () => context,
            subscriptionHookCapacity,
            "subscriptionClosed",
            this.#tracker,
            this,
        )
    }

    /** Send a report to the client-level hook, or log it. Never throws, so a reporting fault cannot alter the work
     * that failed. The context of the failed handler lets its logged failure replace a held rejection record
     */
    report(input: ReportInput | InternalReport, context?: Context.Context<never>) {
        try {
            const report = "describe" in input ? input : makeReport(input, this.logger.secrets)
            if (report.kind === "handler") this.logger.count("handlerFailures")
            if (!this.#client) logHandlerReport(this.logger, report, context)
            else this.#client.offer(report)
        } catch (fault) {
            this.logger.outputFailure(fault)
        }
    }

    /** Stop hook delivery and interrupt running hooks. Interrupted and queued reports are logged. An interruptible hook
     * gets up to hookInterruptGraceMs to run its cleanup, and a hook that ignores interruption is not awaited
     */
    shutdown(): Effect.Effect<void> {
        return Effect.suspend(() => {
            this.#closed = true
            const queues = new Set<HookQueue>()
            if (this.#client) queues.add(this.#client)
            for (const queue of this.#active) queues.add(queue)
            const closing: { readonly queue: HookQueue; readonly worker: Fiber.Fiber<void> }[] = []
            const finishedDefects: Cause.Die[] = []
            for (const queue of queues) {
                const worker = queue.close()
                if (worker !== undefined) closing.push({ queue, worker })
                else finishedDefects.push(...queue.cleanupDefects(undefined))
            }
            if (closing.length === 0)
                return finishedDefects.length
                    ? Effect.failCause(Cause.fromReasons<never>(finishedDefects))
                    : Effect.void
            // A defect raised while an interrupted hook cleaned up fails shutdown, as other cleanup faults do
            const finished = Fiber.awaitAll(closing.map(({ worker }) => worker)).pipe(
                Effect.flatMap((exits) => {
                    const defects = [
                        ...finishedDefects,
                        ...closing.flatMap(({ queue }, index) => queue.cleanupDefects(exits[index])),
                    ]
                    return defects.length ? Effect.failCause(Cause.fromReasons<never>(defects)) : Effect.void
                }),
            )
            const timedOut = wallDelay(hookInterruptGraceMs).pipe(
                Effect.andThen(
                    finishedDefects.length ? Effect.failCause(Cause.fromReasons<never>(finishedDefects)) : Effect.void,
                ),
            )
            return Effect.raceFirst(finished, timedOut)
        })
    }
}

/** A subscription hook queue for an event bus without a client failure reporter, as in isolated bus use */
export function standaloneHookQueue(
    logger: () => ClientLogger | undefined,
    hook: (report: InternalReport) => Effect.Effect<unknown, unknown>,
    context: Context.Context<never> | undefined,
): HookQueue {
    const tracker = { add: () => undefined, delete: () => undefined, closed: () => false }
    return new HookQueue(logger, hook, () => context, subscriptionHookCapacity, "subscriptionClosed", tracker)
}

const sharedQueues = new WeakMap<object, HookQueue>()

/** Let the subscription made from this options object deliver its own reports, such as a failing partitionReady hook,
 * to an existing queue, instead of building one from an onError option. The command router uses this so that its
 * command failures and its subscription's reports share one queue, one order and one log record each
 */
export function shareReportQueue(options: object, queue: HookQueue): void {
    sharedQueues.set(options, queue)
}

/** The queue that shareReportQueue attached to these subscription options, if any */
export function sharedReportQueue(options: unknown): HookQueue | undefined {
    return typeof options === "object" && options !== null ? sharedQueues.get(options) : undefined
}

/** Adapt a default-API hook to the queue's Effect form, passing the report without its Effect Cause */
export function promiseHook(
    hook: (report: FailureReport) => unknown,
): (report: InternalReport) => Effect.Effect<unknown, unknown> {
    return (report) =>
        // @effect-diagnostics-next-line unknownInEffectCatch:off
        Effect.tryPromise({
            try: () => withoutRejectionScope(() => Promise.resolve(hook(publicReport(report))).then(throwIfErr)),
            // Keep the thrown or rejected value itself for the hook failure record
            catch: (error) => error,
        })
}

/** A default-API copy of a report without the Effect Cause */
export function publicReport(report: InternalReport): FailureReport {
    const { cause: _cause, ...rest } = report
    return Object.freeze(rest)
}

/**
 * Treat an Err result returned or resolved by an application handler like a throw of its error, so the failure is
 * reported through the same destination instead of being discarded with the handler's return value.
 * Any other returned value is ignored, as before
 */
export function throwIfErr(value: unknown): void {
    if (
        typeof value === "object" &&
        value !== null &&
        typeof (value as { isErr?: unknown }).isErr === "function" &&
        "error" in value &&
        (value as unknown as { isErr(): boolean }).isErr()
    )
        throw (value as { readonly error: unknown }).error
}
