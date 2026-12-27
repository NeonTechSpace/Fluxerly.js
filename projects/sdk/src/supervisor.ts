import { FluxerlyError, operationDetails } from "./errors.js"
import type { ClientDiagnostics, ConnectionState, OperationSignal } from "./client.js"
import type { InstanceOptions } from "./instance.js"
import type { TransportOptions } from "./rest.js"
import type { IdentifyCoordinator, SessionStore } from "./sharding.js"

/**
 * Gateway connections assigned to one child process by its parent supervisor.
 * A shard is one gateway connection responsible for a portion of the bot's community events.
 * The helper copies and freezes this assignment before creating the child client
 *
 * @category Sharding and supervision
 */
export interface SupervisorAssignment {
    /** Immutable total shard count used by this supervisor */
    readonly totalShards: number
    /** Fixed shard IDs owned by this child, in configured order. Shards outside this list are not owned by this child */
    readonly shardIds: readonly number[]
}

/**
 * Name and shard IDs for one Node process that the supervisor starts and stops.
 * Unknown option keys fail with ConfigurationError, with a suggested name when one is close
 *
 * @category Sharding and supervision
 */
export interface SupervisorAssignmentOptions {
    /** Unique nonblank local identifier, at most 128 characters, shown in lifecycle failures and status snapshots */
    readonly id: string
    /** One or more unique shard IDs from zero through totalShards minus one */
    readonly shardIds: readonly number[]
}

/**
 * File URL identifying the JavaScript module to run in each child process.
 * A Node URL object satisfies this interface without requiring DOM types in default-API TypeScript consumers
 *
 * @category Sharding and supervision
 */
export interface SupervisorFileUrl {
    /** Complete file URL string */
    readonly href: string
    /** URL protocol, which must be `file:` */
    readonly protocol: string
}

/**
 * Restart a child process after it exits, unless the supervisor has begun shutdown or failed.
 * Restart is on by default with the defaults below. The supervisor option restart set to false turns it off.
 * Each child has its own budget of consecutive restarts. A child that ran for healthyResetMs after finishing
 * configuration gets its full budget and the first delay back at its next exit, so only a crash loop exhausts the budget.
 * Delays double after each replacement, up to maxDelayMs. Replacement starts only after the previous process exits.
 * This starts a new process. It does not reconnect the client's gateway or recover its session
 *
 * @category Sharding and supervision
 */
export interface SupervisorRestartOptions {
    /** Maximum replacement attempts per child, an integer from 0 through 100. Zero permits no replacement
     * @defaultValue 3
     */
    readonly maxAttempts?: number
    /** First replacement delay in milliseconds, a positive safe integer no greater than maxDelayMs
     * @defaultValue 1000
     */
    readonly minDelayMs?: number
    /** Maximum exponential replacement delay in milliseconds, a positive safe integer no greater than 2,147,483,647
     * @defaultValue 30000
     */
    readonly maxDelayMs?: number
    /** Milliseconds a child must run after finishing configuration for its next exit to start a fresh restart budget,
     * a positive safe integer no greater than 2,147,483,647. The supervisor.restart record then has fields.budgetReset true
     * @defaultValue 60000
     */
    readonly healthyResetMs?: number
}

/**
 * Space out new gateway session starts across the children owned by one supervisor.
 * A new gateway Identify command starts a session. Resuming an existing session does not use this spacing.
 * A child asks for a permit before the shard opens its connection and sends Identify as soon as that connection is ready.
 * The parent waits for a child to confirm its permit before granting the next one.
 * Without a coordinator this does not coordinate another supervisor or an application-owned client.
 * Unknown option keys fail with ConfigurationError, with a suggested name when one is close
 *
 * @category Sharding and supervision
 */
export interface SupervisorIdentifyOptions {
    /** Minimum interval between child-confirmed permits for new sessions in milliseconds, an integer from 1,000 through 2,147,483,647.
     * Cannot be combined with coordinator
     * @defaultValue 1000
     */
    readonly minimumSpacingMs?: number
    /**
     * Share Fluxer's Identify budget with other supervisors and clients, for example across several hosts, through the
     * same IdentifyCoordinator a client accepts in sharding.identify.
     * Before each grant the parent calls permit with the child's shard ID, the supervisor's total shard count and a
     * signal, and grants the child only after the promise resolves. The coordinator then owns pacing, so the parent adds
     * no spacing of its own. The signal aborts when the child no longer needs the permit, for example when its startup
     * times out, it exits or the supervisor stops.
     * The parent waits for one permit at a time, so a slow one delays every child. One that has not settled after two
     * minutes counts as failed, and its signal aborts.
     * A rejection or thrown error is logged in full at Error with code supervisor.identifyPermitFailed, and the child
     * retries its connection attempt as after a network failure.
     * Creation copies the permit function, bound to its object
     */
    readonly coordinator?: IdentifyCoordinator
}

/**
 * Plan for running bot gateway connections in separate local Node processes.
 * The supervisor is a parent process that starts, monitors and stops its child processes.
 * Use it when separate processes are needed. A client can own multiple shards without a supervisor.
 * Each child module must call supervisor.child.run from its chosen public entry point.
 * Creation validates and copies the launch settings without starting a process.
 * Default-API creation runs immediately. Native creation copies settings when its Effect runs
 *
 * Choose the child processes with exactly one of assignments, processes or shardsPerProcess.
 * With processes, the supervisor divides shards into contiguous blocks whose sizes differ by at most one. With
 * shardsPerProcess, each child owns that many consecutive shards and the last owns the remainder. Children are named
 * process-0, process-1 and so on.
 * With totalShards set to "auto" the supervisor sizes the plan at start as a client with sharding "auto" does, from the
 * shard count Fluxer recommends for the bot.
 * Assignments stay fixed across replacements. Without an identify coordinator, this supervisor does not coordinate other parents.
 * Its children share a global rate-limit pause and the count of member requests through it, while per-route REST rate
 * limits stay per child unless a shared rest.rateLimitCoordinator is configured
 *
 * @category Sharding and supervision
 */
export interface SupervisorOptions {
    /** Absolute module path string or file-URL object passed to every Node child-process fork. A file-URL string is not accepted */
    readonly entry: string | SupervisorFileUrl
    /**
     * Total gateway shard count for this bot, an integer from 1 through 16,384. Other processes serving it must use the same total.
     * The value "auto" uses the shard count Fluxer recommends for the bot, from 1 through 16,384, which the supervisor reads
     * once, at start, from GET /gateway/bot within startupTimeoutMs. Fluxer recommends one shard per 1,000 communities. The
     * read needs the token option, and it works only with processes or shardsPerProcess, because fixed assignments need a
     * known total.
     * A failed read fails start with SupervisorError reason shardCount, whose cause is the AuthenticationError,
     * RateLimitError, ConnectionTimeoutError or ConnectionError of the read. Until the read completes, status lists no children.
     * Restarts keep the plan. When Fluxer closes a child's shard with 4011 (sharding required) because the bot outgrew
     * the plan, the supervisor stops every child, reads the count again and starts children for a larger plan, as a client
     * with sharding "auto" does, logging a supervisor.resharded Warn record. Events sent during the move are missed.
     * After 3 moves within an hour, or at 16,384 shards, a further 4011 fails the supervisor with reason closed instead
     */
    readonly totalShards: number | "auto"
    /** One to totalShards fixed child assignments, with unique IDs and no overlapping shard IDs. Unassigned shards remain application-owned.
     * Cannot be combined with processes or shardsPerProcess
     */
    readonly assignments?: readonly SupervisorAssignmentOptions[]
    /** Number of child processes that share every shard, an integer from 1 through 16,384.
     * With a numeric totalShards it can be at most totalShards. With "auto", a plan with fewer shards than processes
     * starts one process per shard
     */
    readonly processes?: number
    /** Shards per child process, an integer from 1 through 16,384. The last process owns the remainder when the total
     * does not divide evenly
     */
    readonly shardsPerProcess?: number
    /** Bot token used only to read the recommended shard count when totalShards is "auto", such as `process.env.FLUXER_BOT_TOKEN`.
     * Children still receive their own token through supervisor.child.run. Required with "auto" and rejected otherwise
     */
    readonly token?: string | undefined
    /** Fluxer instance for reading the recommended shard count when totalShards is "auto", as the client option instance. Rejected otherwise */
    readonly instance?: InstanceOptions
    /** HTTP implementation and User-Agent for reading the recommended shard count when totalShards is "auto", as the client option transport.
     * Rejected otherwise
     */
    readonly transport?: TransportOptions
    /** Replacement policy for unexpected local child exits. Omit it to restart with the defaults of
     * SupervisorRestartOptions, or set false so that one unexpected exit stops the whole supervisor
     */
    readonly restart?: SupervisorRestartOptions | false
    /** Parent-side fresh-Identify pacing shared by these children, or a coordinator shared with other processes */
    readonly identify?: SupervisorIdentifyOptions
    /** How often each running child sends its client diagnostics to the parent, in milliseconds, an integer from 1,000
     * through 2,147,483,647. A child also sends one snapshot as soon as it finishes configuration. See SupervisorChildStatus
     * @defaultValue 5000
     */
    readonly diagnosticsIntervalMs?: number
    /** Maximum milliseconds a running child may go without sending a diagnostics snapshot before the supervisor logs
     * supervisor.watchdogTimeout and stops it for restart, or false to disable the watchdog.
     * When set to a number, it must be an integer at least twice diagnosticsIntervalMs and no greater than 2,147,483,647
     * @defaultValue false
     */
    readonly watchdogMs?: number | false
    /** Time allowed for each child to receive its assignment and finish configure, in milliseconds, including replacement children.
     * This does not wait for the gateway READY event that establishes a connected session.
     * The parent's Identify queue counts against each child's connection.startupTimeoutMs instead. With many shards, set it in the child's clientOptions to at least 55,000 ms, which covers Fluxer's 25-second session start, plus the total shard count times identify.minimumSpacingMs.
     * With totalShards "auto" the read of the recommended shard count before the first child starts has its own deadline of the same length.
     * A positive safe integer no greater than 2,147,483,647. Timeout fails the supervisor, which stops its children and awaits their exit
     * @defaultValue 30000
     */
    readonly startupTimeoutMs?: number
    /** Time allowed for an owned child to exit after a stop request, in milliseconds, before the parent force-terminates it.
     * A positive safe integer no greater than 2,147,483,647. Shutdown still awaits the process exit, which can take longer.
     * A stopping child first lets running handlers and REST requests finish for up to this time minus one second, as
     * the client shutdown option drainMs does, and keeps that second to close its connections.
     * IPC is Node's parent-child message channel. If a current child loses IPC, it has this long to exit naturally.
     * If that window expires, the supervisor fails with closed and force-terminates that child without a second grace period.
     * Other owned children receive their normal stop request and grace period
     * @defaultValue 5000
     */
    readonly shutdownTimeoutMs?: number
    /** Up to 64 explicit string environment overrides copied over the inherited environment at creation.
     * Keys use ASCII letters, digits and underscores, starting with a letter or underscore.
     * Values have at most 4,096 characters.
     * The parent retains this launch snapshot, including any credentials supplied there, until owned children exit. Status and errors do not contain these settings
     */
    readonly childEnvironment?: Readonly<Record<string, string>>
    /** Program arguments for every owned child, at most 64 strings of at most 4,096 characters each
     * @defaultValue []
     */
    readonly args?: readonly string[]
    /** Node executable arguments for every owned child. Omit to copy the parent's process.execArgv.
     * At most 64 strings of at most 4,096 characters each. The SDK's development-only fluxerly-source condition is removed
     */
    readonly execArgv?: readonly string[]
    /** How child standard output and error reach this process
     *
     * The default, prefix, forwards each child line through this process in the format of the stream it goes to.
     * Default-API children log JSON with no color, unless FLUXERLY_LOG_FORMAT or FLUXERLY_LOG_COLOR is set in the child environment.
     * An Effect API child sends its records to Effect's logger unless its logging.format option is set, so set that option to json to forward structured records.
     * In pretty format each SDK record prints as a readable line and each line gets a label: [shard N] for a child owning
     * one shard, otherwise [child id]. Other text keeps its content behind the label.
     * In json format the output stays valid JSON Lines: A child's SDK record gains a fields.child entry, another JSON
     * object passes through unchanged, and other text becomes a supervisor.childOutput record.
     * Each stream decides on its own, so with a terminal on standard output and standard error redirected to a file,
     * standard output shows readable lines and the file receives the child's records with their level, code and fields.
     * Lines longer than 262,144 characters are truncated with a marker, and child output pauses while this process's
     * output applies backpressure. Exit handling waits up to one second after a child exits for its output to drain.
     * A failed read of a child stream logs supervisor.outputFailed at Warn and stops forwarding that stream
     *
     * The value inherit shares this process's streams without labels, and ignore discards child output
     * @defaultValue "prefix"
     */
    readonly childOutput?: "prefix" | "inherit" | "ignore"
    /** Records for the automatic plan, child spawn, exit with code and signal, crash, restart and refused Identify permits, in the supervisor log category.
     * A missed startup deadline, a forced termination and an unconfirmed Identify grant are each logged before the supervisor acts on them.
     * Accepts the same settings as client logging. Default output prints these records at Info and higher.
     * The native supervisor sends them to the Effect logger of the context that creates it unless a sink or format is set
     */
    readonly logging?: import("./logging.js").LoggingOptions
}

/**
 * Sharding settings a supervised child may add to the shards its parent assigns
 *
 * @category Sharding and supervision
 */
export interface SupervisorChildSharding {
    /**
     * Keep this child's resumable sessions across process restarts, as the client option sharding.sessions does.
     * A deploy that stops the supervisor and starts it again within Fluxer's 60-second resume window can then resume each
     * shard instead of starting a new session, as long as the shard count and gateway stay the same. Resumable snapshots are saved only when the child shuts down normally, so a
     * restart after a crash starts new sessions. The child saves while it shuts down, so saves must finish within the
     * supervisor option shutdownTimeoutMs, after which the parent force-terminates the child. See SessionStore
     */
    readonly sessions?: SessionStore
    /**
     * Whether a shard that resumes a session loaded from sessions refills the enabled caches through REST, default true.
     * See the client option sharding.refillCaches
     * @defaultValue true
     */
    readonly refillCaches?: boolean
}

/**
 * Cancel one default-API waitForReady call without stopping or restarting the supervisor.
 * Unknown option keys return ConfigurationError before observation, with a suggested name when one is close
 *
 * @category Sharding and supervision
 */
export interface SupervisorWaitOptions {
    /** Cancels only this wait. An already-aborted signal cancels without starting, stopping or restarting any child */
    readonly signal?: OperationSignal
}

/**
 * Local parent-process lifetime state, not the bot's gateway readiness.
 * Running means the children acknowledged their assignment and configuration.
 * Failed can still include live children while cleanup waits for their exit
 *
 * @category Sharding and supervision
 */
export type SupervisorState = "idle" | "starting" | "running" | "stopping" | "closed" | "failed"

/**
 * Local process state for a fixed child assignment, not its gateway connection state.
 * Running means the child finished configuration. Restarting means a replacement delay is pending
 *
 * @category Sharding and supervision
 */
export type SupervisorChildState = "idle" | "starting" | "running" | "restarting" | "stopping" | "closed" | "failed"

/**
 * Frozen snapshot of one child assignment and its current process, without launch settings or child output
 *
 * @category Sharding and supervision
 */
export interface SupervisorChildStatus {
    /** Stable child identifier from the original assignment */
    readonly id: string
    /** Immutable assignment retained by this supervisor */
    readonly assignment: SupervisorAssignment
    /** Fork attempts for this assignment, starting at zero before startup and incrementing even if a fork fails */
    readonly generation: number
    /** Current owned child process ID, or null before a process starts or after verified exit */
    readonly pid: number | null
    /** Replacement attempts used from this child's current budget, including a replacement waiting for its delay.
     * A restart that follows a healthy run of healthyResetMs counts from one again
     */
    readonly restarts: number
    /** Current local lifecycle state */
    readonly state: SupervisorChildState
    /** Last aggregate gateway connection state reported by the current child process after configuration.
     * Null before its first accepted report, after exit or when IPC is unavailable. Reports from different children are not simultaneous
     */
    readonly connectionState: ConnectionState | null
    /** Latest client diagnostics the current child process sent, or null before its first snapshot, after exit or when IPC is
     * unavailable. A running child sends one when it finishes configuration and then every diagnosticsIntervalMs
     */
    readonly diagnostics: SupervisorChildDiagnostics | null
}

/**
 * One diagnostics snapshot a child sent to its parent: Gateway latency and shard states, REST queue use, cache use and
 * running counters, as its client's diagnostics method returns them
 *
 * @category Sharding and supervision
 */
export interface SupervisorChildDiagnostics {
    /** Parent wall-clock time the snapshot arrived, in Unix epoch milliseconds. An old value means the child stopped reporting */
    readonly receivedAt: number
    /** The child client's diagnostics at the time it sent them. See ClientDiagnostics */
    readonly client: ClientDiagnostics
}

/**
 * Immutable safe local snapshot without child paths, arguments, environment or stdio
 *
 * @category Sharding and supervision
 */
export interface SupervisorStatus {
    /** Current supervisor lifecycle state */
    readonly state: SupervisorState
    /** One snapshot per child assignment, in assignment order, including children with no current process.
     * Empty with totalShards "auto" until start has counted the plan
     */
    readonly children: readonly SupervisorChildStatus[]
}

/**
 * Parent-process lifecycle failure, not the child's original client or configuration error.
 * The message and details exclude child output, environment, arguments and operating-system error text.
 * A spawn failure keeps the original operating-system error as cause, which can name the entry path.
 * A failing start or waitForClose settles only after owned child processes exit
 *
 * @category Errors
 */
export class SupervisorError extends FluxerlyError {
    /** Discriminator for this SDK failure */
    readonly _tag = "SupervisorError"

    /** Construct a lifecycle failure from a safe child identifier and category */
    constructor(
        /** Child whose local lifecycle failed, when one is applicable */
        readonly childId: string | null,
        /** The reason `closed` means the lifetime ended or coordination was lost. The reason `spawn` means a launch or IPC-send failure.
         * The reason `protocol` means invalid coordination data. The reason `restartLimit` means the child exhausted its replacement budget.
         * The reason `startupTimeout` means a child did not acknowledge assignment and configuration within its startup budget.
         * The reason `shardCount` means reading the recommended shard count for totalShards "auto" failed, with that failure as the cause
         */
        readonly reason: "closed" | "spawn" | "protocol" | "restartLimit" | "startupTimeout" | "shardCount",
        /** Optional underlying failure retained as the error's cause */
        options?: { readonly cause?: unknown },
    ) {
        const child = childId === null ? "A supervisor child" : `Supervisor child ${JSON.stringify(childId)}`
        super(
            childId === null && reason === "closed"
                ? "The supervisor is not running"
                : reason === "shardCount"
                  ? `The supervisor ${supervisorFailures.shardCount.text}`
                  : `${child} ${supervisorFailures[reason].text}`,
            {
                code: `supervisor.${reason}`,
                hint:
                    childId === null && reason === "closed"
                        ? "Call start first if this supervisor has not started. A supervisor that already stopped cannot start again, so create a new one"
                        : supervisorFailures[reason].hint,
                cause: options?.cause,
                details: operationDetails({ childId, reason }),
            },
        )
        this.name = this._tag
    }
}

/** Readable text and next step for each SupervisorError reason about one child */
const supervisorFailures: Record<SupervisorError["reason"], { readonly text: string; readonly hint: string }> = {
    closed: {
        text: "stopped or lost contact with the supervisor",
        hint: "Check the child's own output and log records for the reason. Omit the restart option, or set it to an object, to restart stopped children",
    },
    spawn: {
        text: "could not be started, or the supervisor could not send it a message",
        hint: "For a start failure, check that entry points to a file Node can run. For a message failure, read the child's earlier output and log records. The cause holds the operating-system error when there is one",
    },
    protocol: {
        text: "sent invalid coordination messages to the supervisor",
        hint: "Use the same Fluxerly version in the parent and the child entry, and do not send other messages with process.send from the child",
    },
    restartLimit: {
        text: "kept stopping and used all its restarts",
        hint: "Check the child's output for the reason it stops, or raise restart.maxAttempts",
    },
    startupTimeout: {
        text: "did not become ready before the supervisor option startupTimeoutMs ran out",
        hint: "Check the child's output for errors, or raise the supervisor option startupTimeoutMs",
    },
    shardCount: {
        text: "could not read how many shards Fluxer recommends for the bot to size its shard plan",
        hint: 'Read the cause. Check that the supervisor option token is the bot token, or set totalShards to a number instead of "auto"',
    },
}

/**
 * Settings for one supervisor inter-process request or broadcast
 *
 * @category Sharding and supervision
 */
export interface SupervisorIpcOptions {
    /** Maximum wait in milliseconds for the IPC response, an integer from 1 through 2,147,483,647
     * @defaultValue 10000
     */
    readonly timeoutMs?: number
}

/**
 * Handler registered on a supervised child to answer parent or cross-shard IPC requests for one topic
 *
 * @category Sharding and supervision
 */
export type SupervisorIpcHandler<Payload = unknown, Response = unknown> = (
    payload: Payload,
) => Response | Promise<Response>

/**
 * Outcome for one running child from a supervisor IPC broadcast.
 * Failures in one child settle only its entry without failing sibling entries or stopping the supervisor
 *
 * @category Sharding and supervision
 */
export type SupervisorBroadcastEntry<T = unknown> =
    | {
          /** Stable identifier of the child that answered */
          readonly childId: string
          /** Indicates the child handler completed with a JSON response */
          readonly ok: true
          /** Decoded JSON response returned by the child handler */
          readonly value: T
      }
    | {
          /** Stable identifier of the child whose IPC call failed */
          readonly childId: string
          /** Indicates the child IPC call failed */
          readonly ok: false
          /** Typed IPC failure for this child */
          readonly error: SupervisorIpcError
      }

/**
 * Settings for restarting one supervised child process without spending its crash-restart budget
 *
 * @category Sharding and supervision
 */
export interface SupervisorRestartChildOptions {
    /** Whether to wait until the replacement child reports gateway state Connected in addition to finishing configure
     * @defaultValue true
     */
    readonly waitForReady?: boolean
    /** Maximum milliseconds to wait for the replacement child to become ready, an integer from 1 through 2,147,483,647.
     * Defaults to the supervisor's startupTimeoutMs
     */
    readonly timeoutMs?: number
}

/**
 * Settings for restarting every supervised child in controlled waves
 *
 * @category Sharding and supervision
 */
export interface SupervisorRollingRestartOptions {
    /** Maximum number of child processes restarted at the same time in one wave, a positive safe integer
     * @defaultValue 1
     */
    readonly maxUnavailable?: number
    /** Wait in milliseconds between completed waves, an integer from 0 through 2,147,483,647
     * @defaultValue 0
     */
    readonly delayBetweenMs?: number
    /** Whether each replacement child must report gateway state Connected before the wave completes
     * @defaultValue true
     */
    readonly waitForReady?: boolean
    /** Maximum milliseconds to wait for each child replacement to become ready, an integer from 1 through 2,147,483,647.
     * Defaults to the supervisor's startupTimeoutMs
     */
    readonly timeoutMs?: number
}

/**
 * Why a supervisor inter-process request or broadcast failed
 *
 * @category Errors
 */
export type SupervisorIpcReason =
    "input" | "notOwned" | "notReady" | "timeout" | "handlerFailed" | "disconnected" | "payloadTooLarge"

/**
 * Sanitized summary of an error thrown or rejected by a child IPC handler
 *
 * @category Errors
 */
export interface SupervisorIpcRemoteError {
    /** Masked error name reported by the child handler */
    readonly name: string
    /** Masked error message reported by the child handler */
    readonly message: string
    /** Optional safe error code reported by the child handler */
    readonly code?: string
}

/** Readable text and next step for each SupervisorIpcError reason */
const supervisorIpcFailures: Record<SupervisorIpcReason, { readonly text: string; readonly hint: string }> = {
    input: {
        text: "The supervisor IPC request input is invalid",
        hint: "Pass a non-blank topic of at most 128 characters, a JSON-serializable payload, valid options and a decimal community ID for guild requests",
    },
    notOwned: {
        text: "No supervisor child owns the shard for the requested community",
        hint: "Check that the supervisor shard plan assigns the community's shard",
    },
    notReady: {
        text: "The owning supervisor child is not ready to handle IPC requests",
        hint: "Wait for the supervisor and owning child to be running before sending IPC requests",
    },
    timeout: {
        text: "The supervisor IPC request timed out before the child answered",
        hint: "Make the child IPC handler finish sooner, or raise timeoutMs",
    },
    handlerFailed: {
        text: "The child IPC handler failed",
        hint: "Handle expected errors inside the registered child IPC handler",
    },
    disconnected: {
        text: "The supervisor IPC channel disconnected before the request completed",
        hint: "Keep the supervisor and child running, and retry after a child replacement if needed",
    },
    payloadTooLarge: {
        text: "The supervisor IPC payload or response exceeded the 262,144-byte JSON size limit",
        hint: "Send smaller JSON payloads and return compact responses from IPC handlers",
    },
}

/**
 * Failure of a typed JSON inter-process request or broadcast between a supervisor parent and its children.
 * Includes the failure reason, topic, child identifier when scoped to one child, and sanitized remote error details
 * when a child handler failed
 *
 * @category Errors
 */
export class SupervisorIpcError extends FluxerlyError {
    /** Discriminator for this SDK failure */
    readonly _tag = "SupervisorIpcError"
    /** Topic of the IPC request when available, otherwise null */
    readonly topic: string | null
    /** Child identifier when the failure belongs to one child, otherwise null */
    readonly childId: string | null
    /** Sanitized summary of the child handler failure for reason handlerFailed, otherwise null */
    readonly remoteError: SupervisorIpcRemoteError | null

    /** Construct a supervisor IPC failure from its reason and optional safe context */
    constructor(
        /** Category of the IPC failure */
        readonly reason: SupervisorIpcReason,
        /** Optional topic, child identifier, explanation, sanitized remote error and cause */
        options?: {
            readonly topic?: string | null | undefined
            readonly childId?: string | null | undefined
            readonly detail?: string | undefined
            readonly remoteError?: SupervisorIpcRemoteError | null | undefined
            readonly cause?: unknown
        },
    ) {
        const topic = options?.topic ?? null
        const childId = options?.childId ?? null
        const remoteError = options?.remoteError
            ? Object.freeze({
                  name: options.remoteError.name,
                  message: options.remoteError.message,
                  ...(options.remoteError.code === undefined ? {} : { code: options.remoteError.code }),
              })
            : null
        const fallback =
            reason === "handlerFailed" && remoteError !== null
                ? `The child IPC handler failed with ${remoteError.name} (${remoteError.message})`
                : supervisorIpcFailures[reason].text
        super(options?.detail ?? fallback, {
            code: `supervisor.ipc.${reason}`,
            hint: supervisorIpcFailures[reason].hint,
            cause: options?.cause,
            details: operationDetails({ reason, topic, childId, remoteError }),
        })
        this.topic = topic
        this.childId = childId
        this.remoteError = remoteError
        this.name = this._tag
    }
}

/**
 * Child-helper failure because the parent's message channel is unavailable or carries invalid coordination data
 *
 * @category Errors
 */
export class SupervisorChildError extends FluxerlyError {
    /** Discriminator for this SDK failure */
    readonly _tag = "SupervisorChildError"

    /** Construct a child coordination failure without retaining message contents */
    constructor(
        /** Whether the parent disconnected or sent malformed internal coordination data */
        readonly reason: "disconnected" | "protocol",
        /** Optional underlying failure retained as the error's cause */
        options?: { readonly cause?: unknown },
    ) {
        super(
            reason === "disconnected"
                ? "This process has no connection to a supervisor parent process"
                : "This process received invalid coordination messages from its supervisor parent process",
            {
                code: `supervisor.child.${reason}`,
                hint:
                    reason === "disconnected"
                        ? "Start this entry through a supervisor, not directly with node, and keep the parent running"
                        : "Use the same Fluxerly version in the supervisor parent and its child entry",
                cause: options?.cause,
                details: operationDetails({ reason }),
            },
        )
        this.name = this._tag
    }
}
