/**
 * Supervisor option validation, restart policies, Identify settings and environment snapshots
 */
import { isAbsolute } from "node:path"
import { fileURLToPath } from "node:url"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import { ConfigurationError } from "#sdk/errors"
import { maximumTimerMs } from "#sdk/internal/clock"
import { normalizeToken } from "#sdk/internal/configuration"
import { record, safeInteger, snapshotArray } from "#sdk/internal/decode/primitives"
import { callerFields, readCaller } from "#sdk/internal/defects"
import { loggingConfiguration, type ClientLogger } from "#sdk/internal/logging"
import { maximumShardCount } from "#sdk/internal/sharding"
import { unsupportedKeyHint } from "#sdk/internal/suggest"
import {
    countingOptions,
    processSplit,
    splitShards,
    type AutomaticPlan,
    type ChildConfiguration,
    type ProcessSplit,
} from "./assignments.js"
import { defaultDiagnosticsIntervalMs, hasExactKeys, parseAssignmentShards, positiveTimer } from "./protocol.js"

const maximumAttempts = 100
const maximumChildEnvironmentEntries = 64
const maximumArgumentEntries = 64
const maximumArgumentLength = 4_096
const maximumChildIdLength = 128
const defaultStartupTimeoutMs = 30_000
const defaultShutdownTimeoutMs = 5_000

export interface RestartConfiguration {
    readonly maxAttempts: number
    readonly minDelayMs: number
    readonly maxDelayMs: number
    /** Running time after readiness that restores a child's full restart budget at its next exit */
    readonly healthyResetMs: number
}

/** The documented restart defaults, used when the restart option is omitted */
const defaultRestart: RestartConfiguration = Object.freeze({
    maxAttempts: 3,
    minDelayMs: 1_000,
    maxDelayMs: 30_000,
    healthyResetMs: 60_000,
})

/** Bound permit function of an application identify coordinator */
export type CoordinatorPermit = (shardId: number, totalShards: number, signal: AbortSignal) => unknown

export interface SupervisorConfiguration {
    readonly entry: string
    /** Known assignments, empty until start has counted an automatic plan */
    readonly children: readonly ChildConfiguration[]
    readonly automatic: AutomaticPlan | undefined
    readonly restart: RestartConfiguration | undefined
    readonly minimumSpacingMs: number
    readonly coordinator: CoordinatorPermit | undefined
    readonly diagnosticsIntervalMs: number
    /** Maximum milliseconds a running child may go without sending diagnostics, or undefined when disabled */
    readonly watchdogMs: number | undefined
    readonly startupTimeoutMs: number
    readonly shutdownTimeoutMs: number
    readonly environment: readonly (readonly [string, string])[]
    readonly args: readonly string[]
    readonly execArgv: readonly string[]
    /** How child standard output and error reach the parent */
    readonly childOutput: "prefix" | "inherit" | "ignore"
    /** Supervisor records for spawn, exit, crash and restart */
    readonly logger: ClientLogger
}

function childEntry(value: unknown): string | undefined {
    if (typeof value === "string") return isAbsolute(value) ? value : undefined
    // Read the URL fields outside the parse guard, so a throwing getter stays an application fault
    if (!record(value) || value.protocol !== "file:") return undefined
    const href = value.href
    if (typeof href !== "string") return undefined
    try {
        const path = fileURLToPath(href)
        return isAbsolute(path) ? path : undefined
    } catch {
        // allow-silent: An unusable entry becomes the typed ConfigurationError returned by the caller
        return undefined
    }
}

function filteredExecArguments(values: readonly string[]): string[] {
    const result: string[] = []
    for (let index = 0; index < values.length; index += 1) {
        const argument = values[index]!
        // Child processes resolve the shipped output, so neither Node spelling may retain the source-test condition
        if ((argument === "--conditions" || argument === "-C") && values[index + 1] === "fluxerly-source") {
            index += 1
            continue
        }
        if (argument === "--conditions=fluxerly-source") continue
        result.push(argument)
    }
    return result
}

/** Copy a caller string array once, then validate the copy. A sparse entry copies as undefined and fails */
function stringArray(value: unknown, field: string): readonly string[] | ConfigurationError {
    const copied = snapshotArray(value, maximumArgumentEntries)
    if (copied === undefined)
        return new ConfigurationError(
            field as never,
            `The supervisor option ${JSON.stringify(field)} must be an array of at most ${maximumArgumentEntries} strings`,
        )
    if (copied.some((entry) => typeof entry !== "string" || entry.length > maximumArgumentLength))
        return new ConfigurationError(
            field as never,
            `The supervisor option ${JSON.stringify(field)} must contain only strings of at most ${maximumArgumentLength.toLocaleString("en-US")} characters, with no empty slots`,
        )
    return copied as readonly string[]
}

function childEnvironment(value: unknown): readonly (readonly [string, string])[] | ConfigurationError {
    if (value === undefined) return Object.freeze([])
    if (!record(value) || Object.getOwnPropertySymbols(value).length > 0)
        return new ConfigurationError(
            "childEnvironment",
            'The supervisor option "childEnvironment" must be an object of environment variable names and string values',
        )
    const entries = Object.entries(value)
    if (entries.length > maximumChildEnvironmentEntries)
        return new ConfigurationError(
            "childEnvironment",
            `The supervisor option "childEnvironment" can have at most ${maximumChildEnvironmentEntries} entries`,
        )
    const copied: (readonly [string, string])[] = []
    for (const [key, current] of entries) {
        if (
            !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ||
            typeof current !== "string" ||
            current.length > maximumArgumentLength
        )
            return new ConfigurationError(
                "childEnvironment",
                `The supervisor option "childEnvironment" must use names of letters, digits and underscores that do not start with a digit, and string values of at most ${maximumArgumentLength.toLocaleString("en-US")} characters`,
            )
        copied.push(Object.freeze([key, current]))
    }
    return Object.freeze(copied)
}

const supervisorOptionKeys: readonly string[] = [
    "entry",
    "totalShards",
    "assignments",
    "processes",
    "shardsPerProcess",
    "token",
    "instance",
    "transport",
    "restart",
    "identify",
    "diagnosticsIntervalMs",
    "watchdogMs",
    "startupTimeoutMs",
    "shutdownTimeoutMs",
    "childEnvironment",
    "args",
    "execArgv",
    "childOutput",
    "logging",
]

/** Reject malformed supervisor option objects and suggest supported names before their values are read */
export function supervisorOptionError(
    options: unknown,
    supported: readonly string[],
    field: ConfigurationError["field"],
    label: string,
): ConfigurationError | undefined {
    if (!record(options)) return new ConfigurationError(field, `${label} must be an object`)
    const unsupported = Object.keys(options).find((key) => !supported.includes(key))
    return unsupported === undefined
        ? undefined
        : new ConfigurationError(
              field,
              `Unsupported option ${JSON.stringify(unsupported)} in the ${label.charAt(0).toLowerCase()}${label.slice(1)}`,
              {
                  hint: unsupportedKeyHint(unsupported, supported),
              },
          )
}

function shardTotal(value: unknown): value is number {
    return safeInteger(value) && value >= 1 && value <= maximumShardCount
}

/** The restart policy of the restart option, where false turns restarts off */
function readRestart(restart: unknown): RestartConfiguration | undefined | ConfigurationError {
    if (restart === false) return undefined
    if (restart === undefined) return defaultRestart
    return readCaller(() => restartSettings(restart))
}

/** The environment of each child: This process's variables, replaced by the caller's overrides */
function mergedEnvironment(overrides: Iterable<readonly [string, string]>): Map<string, string> {
    const environment = new Map<string, string>()
    for (const [key, value] of Object.entries(process.env)) {
        if (typeof value === "string") environment.set(key, value)
    }
    for (const [key, value] of overrides) environment.set(key, value)
    return environment
}

function childOutputMode(value: unknown): value is "prefix" | "inherit" | "ignore" {
    return value === "prefix" || value === "inherit" || value === "ignore"
}

function registerAutomaticToken(logger: ClientLogger, automatic: AutomaticPlan | undefined): void {
    if (automatic === undefined) return
    const token = normalizeToken(automatic.clientOptions.token)
    if (typeof token === "string") logger.addSecret(token)
}

function readAutomaticPlan(
    field: (key: string) => unknown,
    totalShards: number | "auto",
    split: ProcessSplit | undefined,
    native: boolean,
): AutomaticPlan | undefined | ConfigurationError {
    const rawToken = field("token")
    const rawInstance = field("instance")
    const rawTransport = field("transport")
    if (totalShards !== "auto") {
        const supplied = (
            [
                ["token", rawToken],
                ["instance", rawInstance],
                ["transport", rawTransport],
            ] as const
        ).find(([, value]) => value !== undefined)
        return supplied === undefined
            ? undefined
            : new ConfigurationError(
                  supplied[0],
                  `The supervisor option ${JSON.stringify(supplied[0])} is used only to read the recommended shard count when totalShards is "auto"`,
                  { hint: 'Remove it, or set totalShards to "auto" to size the plan at start' },
              )
    }
    const unwrappedToken = native && Redacted.isRedacted(rawToken) ? Redacted.value(rawToken) : rawToken
    return countingOptions(
        [
            ["token", unwrappedToken],
            ["instance", rawInstance],
            ["transport", rawTransport],
        ],
        field("logging"),
        split as ProcessSplit,
        native,
    )
}

function readWatchdogMs(input: unknown, diagnosticsIntervalMs: number): number | undefined | ConfigurationError {
    if (input === undefined || input === false) return undefined
    const minimumWatchdogMs = diagnosticsIntervalMs * 2
    if (!positiveTimer(input) || input < minimumWatchdogMs)
        return new ConfigurationError(
            "watchdogMs",
            minimumWatchdogMs > maximumTimerMs
                ? 'The supervisor option "watchdogMs" cannot be enabled when twice diagnosticsIntervalMs exceeds 2,147,483,647 milliseconds'
                : `The supervisor option "watchdogMs" must be false or an integer from ${minimumWatchdogMs.toLocaleString("en-US")} through 2,147,483,647 milliseconds`,
            {
                hint: "Set watchdogMs to false to disable it, or to an integer at least twice diagnosticsIntervalMs",
            },
        )
    return input
}

/**
 * Validate and snapshot supervisor configuration without creating a child process. Each caller field is read once, and
 * only the reads of the options are marked as application input, so a fault in the surrounding validation or logger
 * creation stays an SDK fault
 */
export function supervisorSettings(
    options: unknown,
    native: boolean,
): Effect.Effect<SupervisorConfiguration, ConfigurationError> {
    if (!record(options))
        return Effect.fail(new ConfigurationError("supervisor", "Supervisor settings must be an object"))
    const unsupported = readCaller(() => Object.keys(options)).find((key) => !supervisorOptionKeys.includes(key))
    if (unsupported !== undefined)
        return Effect.fail(
            new ConfigurationError("supervisor", `Unsupported supervisor option ${JSON.stringify(unsupported)}`, {
                hint: unsupportedKeyHint(unsupported, supervisorOptionKeys),
            }),
        )
    const field = callerFields(options)
    const entry = readCaller(() => childEntry(field("entry")))
    if (!entry)
        return Effect.fail(
            new ConfigurationError("entry", 'The supervisor option "entry" must be an absolute path or a file URL', {
                hint: 'Pass an absolute file path or file URL, such as new URL("./worker.js", import.meta.url) or fileURLToPath(new URL("./worker.js", import.meta.url))',
            }),
        )
    const totalShards = field("totalShards")
    if (totalShards !== "auto" && !shardTotal(totalShards))
        return Effect.fail(
            new ConfigurationError(
                "totalShards",
                'The supervisor option "totalShards" must be an integer from 1 through 16,384, or "auto"',
            ),
        )
    const split = processSplit(field("assignments"), field("processes"), field("shardsPerProcess"), totalShards)
    if (split instanceof ConfigurationError) return Effect.fail(split)
    const automatic = readAutomaticPlan(field, totalShards, split, native)
    if (automatic instanceof ConfigurationError) return Effect.fail(automatic)
    const children =
        totalShards === "auto"
            ? Object.freeze([])
            : split === undefined
              ? readCaller(() => fixedAssignments(field("assignments"), totalShards))
              : splitShards(totalShards, split)
    if (children instanceof ConfigurationError) return Effect.fail(children)
    const restartConfiguration = readRestart(field("restart"))
    if (restartConfiguration instanceof ConfigurationError) return Effect.fail(restartConfiguration)
    const identify = readCaller(() => identifySettings(field("identify")))
    if (identify instanceof ConfigurationError) return Effect.fail(identify)
    const diagnosticsInput = field("diagnosticsIntervalMs")
    const diagnosticsIntervalMs = diagnosticsInput === undefined ? defaultDiagnosticsIntervalMs : diagnosticsInput
    if (!positiveTimer(diagnosticsIntervalMs) || diagnosticsIntervalMs < 1_000)
        return Effect.fail(
            new ConfigurationError(
                "diagnosticsIntervalMs",
                'The supervisor option "diagnosticsIntervalMs" must be an integer from 1,000 through 2,147,483,647 milliseconds',
            ),
        )
    const watchdogMs = readWatchdogMs(field("watchdogMs"), diagnosticsIntervalMs)
    if (watchdogMs instanceof ConfigurationError) return Effect.fail(watchdogMs)
    const startupInput = field("startupTimeoutMs")
    const startupTimeoutMs = startupInput === undefined ? defaultStartupTimeoutMs : startupInput
    if (!positiveTimer(startupTimeoutMs))
        return Effect.fail(
            new ConfigurationError(
                "startupTimeoutMs",
                'The supervisor option "startupTimeoutMs" must be an integer from 1 through 2,147,483,647 milliseconds',
            ),
        )
    const shutdownInput = field("shutdownTimeoutMs")
    const shutdownTimeoutMs = shutdownInput === undefined ? defaultShutdownTimeoutMs : shutdownInput
    if (!positiveTimer(shutdownTimeoutMs))
        return Effect.fail(
            new ConfigurationError(
                "shutdownTimeoutMs",
                'The supervisor option "shutdownTimeoutMs" must be an integer from 1 through 2,147,483,647 milliseconds',
            ),
        )
    const childEnvironmentOverrides = readCaller(() => childEnvironment(field("childEnvironment")))
    if (childEnvironmentOverrides instanceof ConfigurationError) return Effect.fail(childEnvironmentOverrides)
    const environment = mergedEnvironment(childEnvironmentOverrides)
    const argsInput = field("args")
    const args = argsInput === undefined ? Object.freeze([]) : readCaller(() => stringArray(argsInput, "args"))
    if (args instanceof ConfigurationError) return Effect.fail(args)
    const execArgvOption = field("execArgv")
    const execArgv = readCaller(() =>
        stringArray(execArgvOption === undefined ? process.execArgv : execArgvOption, "execArgv"),
    )
    if (execArgv instanceof ConfigurationError) return Effect.fail(execArgv)
    const childOutputInput = field("childOutput")
    const childOutput = childOutputInput === undefined ? "prefix" : childOutputInput
    if (!childOutputMode(childOutput))
        return Effect.fail(
            new ConfigurationError(
                "childOutput",
                'The supervisor option "childOutput" must be "prefix", "inherit" or "ignore"',
            ),
        )
    const logger = loggingConfiguration(field("logging"), native)
    if (logger instanceof ConfigurationError) return Effect.fail(logger)
    registerAutomaticToken(logger, automatic)
    return Effect.succeed(
        Object.freeze({
            entry,
            children,
            automatic,
            restart: restartConfiguration,
            minimumSpacingMs: identify.minimumSpacingMs,
            coordinator: identify.coordinator,
            diagnosticsIntervalMs,
            watchdogMs,
            startupTimeoutMs,
            shutdownTimeoutMs,
            environment: Object.freeze([...environment].map((entry) => Object.freeze(entry))),
            args,
            execArgv: Object.freeze(filteredExecArguments(execArgv)),
            childOutput,
            logger,
        }),
    )
}

/** Copy and validate explicit assignments for a numeric total */
function fixedAssignments(value: unknown, totalShards: number): readonly ChildConfiguration[] | ConfigurationError {
    const assignments = snapshotArray(value, totalShards)
    if (assignments === undefined || assignments.length === 0)
        return new ConfigurationError(
            "assignments",
            `The supervisor option "assignments" must be a non-empty array with at most ${totalShards} entries, one per child`,
        )
    const seenIds = new Set<string>()
    const seenShards = new Set<number>()
    const children: ChildConfiguration[] = []
    for (const current of assignments) {
        if (!record(current))
            return new ConfigurationError(
                "assignments",
                "Each supervisor assignment must be an object with id and shardIds",
            )
        const invalidKeys = supervisorOptionError(
            current,
            ["id", "shardIds"],
            "assignments",
            "Supervisor assignment options",
        )
        if (invalidKeys) return invalidKeys
        if (!hasExactKeys(current, ["id", "shardIds"]))
            return new ConfigurationError(
                "assignments",
                "Each supervisor assignment must contain exactly id and shardIds",
                { hint: 'Pass { id: "worker-0", shardIds: [0] } for each supervisor assignment' },
            )
        const id = current.id
        if (typeof id === "string" && seenIds.has(id))
            return new ConfigurationError(
                "childId",
                `Supervisor assignment ID ${JSON.stringify(id)} is used more than once`,
            )
        if (typeof id !== "string" || id.trim().length === 0 || id.length > maximumChildIdLength)
            return new ConfigurationError(
                "childId",
                `Supervisor assignment IDs must be non-blank strings of at most ${maximumChildIdLength} characters`,
            )
        const shardIds = parseAssignmentShards(current.shardIds, totalShards)
        if (!shardIds)
            return new ConfigurationError(
                "shardIds",
                `The shardIds of supervisor assignment ${JSON.stringify(id)} must be a non-empty array of unique integers from 0 through ${totalShards - 1}`,
            )
        for (const shardId of shardIds) {
            if (seenShards.has(shardId))
                return new ConfigurationError(
                    "shardIds",
                    `Shard ${shardId} is assigned to more than one supervisor child`,
                )
            seenShards.add(shardId)
        }
        seenIds.add(id)
        children.push(
            Object.freeze({ id, assignment: Object.freeze({ totalShards, shardIds: Object.freeze([...shardIds]) }) }),
        )
    }
    return Object.freeze(children)
}

/** Validate a supplied restart object, filling each omitted setting with its default */
function restartSettings(restart: unknown): RestartConfiguration | ConfigurationError {
    if (!record(restart))
        return new ConfigurationError("restart", 'The supervisor option "restart" must be an object or false')
    const restartKeys = ["maxAttempts", "minDelayMs", "maxDelayMs", "healthyResetMs"]
    const unsupportedRestart = Object.keys(restart).find((key) => !restartKeys.includes(key))
    if (unsupportedRestart !== undefined)
        return new ConfigurationError("restart", `Unsupported restart setting ${JSON.stringify(unsupportedRestart)}`, {
            hint: unsupportedKeyHint(unsupportedRestart, restartKeys, "settings"),
        })
    const restartField = callerFields(restart)
    const orDefault = (key: keyof RestartConfiguration) => {
        const value = restartField(key)
        return value === undefined ? defaultRestart[key] : value
    }
    const maxAttempts = orDefault("maxAttempts")
    const minDelayMs = orDefault("minDelayMs")
    const maxDelayMs = orDefault("maxDelayMs")
    const healthyResetMs = orDefault("healthyResetMs")
    if (!safeInteger(maxAttempts) || maxAttempts < 0 || maxAttempts > maximumAttempts)
        return new ConfigurationError(
            "maxAttempts",
            `The supervisor option "restart.maxAttempts" must be an integer from 0 through ${maximumAttempts}`,
        )
    if (!positiveTimer(minDelayMs) || !positiveTimer(maxDelayMs) || minDelayMs > maxDelayMs)
        return new ConfigurationError(
            "restart",
            'The supervisor options "restart.minDelayMs" and "restart.maxDelayMs" must be integers from 1 through 2,147,483,647 milliseconds, with minDelayMs no larger than maxDelayMs',
        )
    if (!positiveTimer(healthyResetMs))
        return new ConfigurationError(
            "healthyResetMs",
            'The supervisor option "restart.healthyResetMs" must be an integer from 1 through 2,147,483,647 milliseconds',
        )
    return Object.freeze({ maxAttempts, minDelayMs, maxDelayMs, healthyResetMs })
}

/** Validate Identify pacing: Parent spacing, or an application coordinator that replaces it */
function identifySettings(
    identify: unknown,
): { readonly minimumSpacingMs: number; readonly coordinator: CoordinatorPermit | undefined } | ConfigurationError {
    if (identify !== undefined && !record(identify))
        return new ConfigurationError("identify", "Supervisor Identify options must be an object")
    if (identify !== undefined) {
        const invalidKeys = supervisorOptionError(
            identify,
            ["minimumSpacingMs", "coordinator"],
            "identify",
            "Supervisor Identify options",
        )
        if (invalidKeys) return invalidKeys
    }
    const spacing = identify?.minimumSpacingMs
    const coordinator = identify?.coordinator
    if (coordinator !== undefined) {
        if (spacing !== undefined)
            return new ConfigurationError(
                "identify",
                'The supervisor options "identify.minimumSpacingMs" and "identify.coordinator" cannot be combined, because the coordinator owns Identify pacing',
                { hint: "Space the permits inside the coordinator instead" },
            )
        const permit = record(coordinator) ? coordinator.permit : undefined
        if (typeof permit !== "function")
            return new ConfigurationError(
                "identify",
                'The supervisor option "identify.coordinator" must be an object with a permit function',
            )
        return { minimumSpacingMs: 0, coordinator: permit.bind(coordinator) as CoordinatorPermit }
    }
    const minimumSpacingMs = spacing === undefined ? 1_000 : spacing
    if (!positiveTimer(minimumSpacingMs) || minimumSpacingMs < 1_000)
        return new ConfigurationError(
            "minimumSpacingMs",
            'The supervisor option "identify.minimumSpacingMs" must be an integer from 1,000 through 2,147,483,647 milliseconds',
        )
    return { minimumSpacingMs, coordinator: undefined }
}
