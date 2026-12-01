/**
 * Supervisor child stdout and stderr forwarding: Pretty and JSON Lines formatting, bounded line truncation and
 * backpressure-safe drain management
 */
import type { Readable, Writable } from "node:stream"
import type { LogRecord } from "#sdk/logging"
import { record } from "#sdk/internal/decode/primitives"
import { markSdkErrors, prettyLine, type ClientLogger } from "#sdk/internal/logging"
import { maskDetails, maskPayload, maskText } from "#sdk/internal/masking"
import type { ChildConfiguration } from "./assignments.js"

/** Longest wait after a child exits for its forwarded output streams to close */
export const outputDrainGraceMs = 1_000
/** Longest forwarded line in characters. Longer lines are cut with a marker so one child cannot grow parent memory */
export const maximumForwardedLineLength = 262_144
const truncationMarker = " … [line truncated by the supervisor]"

/** Label for one child's forwarded output lines, naming its shard when it owns exactly one */
function outputLabel(configuration: ChildConfiguration) {
    const shards = configuration.assignment.shardIds
    return shards.length === 1 ? `[shard ${shards[0]}]` : `[child ${configuration.id}]`
}

/** Whether a parsed child line is an SDK record, meaning an object with string time, level, code, category and message */
function sdkRecord(value: unknown): value is Record<string, unknown> {
    return (
        record(value) &&
        typeof value.time === "string" &&
        typeof value.level === "string" &&
        typeof value.code === "string" &&
        typeof value.category === "string" &&
        typeof value.message === "string"
    )
}

/** One child line in the parent's JSON Lines output. An SDK record is masked and gains a fields.child entry, another
 * JSON object passes through masked, and any other text becomes a supervisor.childOutput record, so the output stays
 * valid
 */
function jsonOutputLine(
    line: string,
    configuration: ChildConfiguration,
    stream: "stdout" | "stderr",
    secrets: readonly string[],
): string {
    try {
        const value = JSON.parse(line) as unknown
        if (record(value)) {
            if (!sdkRecord(value)) return maskPayload(value, secrets, Number.POSITIVE_INFINITY)
            const masked = maskDetails(value, secrets)
            const fields = record(masked.fields) ? masked.fields : {}
            return JSON.stringify({ ...masked, fields: { ...fields, child: configuration.id } })
        }
    } catch {
        // allow-silent: A line that is not JSON is wrapped as a supervisor.childOutput record below
    }
    return JSON.stringify({
        time: new Date().toISOString(),
        level: stream === "stderr" ? "warn" : "info",
        category: "supervisor",
        code: "supervisor.childOutput",
        message: maskText(line, secrets),
        fields: { child: configuration.id, shards: configuration.assignment.shardIds.join(","), stream },
    })
}

/** One child line in the parent's pretty output. An SDK record is masked and prints as the parent would print its own
 * record, another JSON object passes through masked, and any other text keeps its masked content. Every printed line
 * carries the label
 */
function prettyOutputLine(line: string, label: string, color: boolean, secrets: readonly string[]): string {
    try {
        const value = JSON.parse(line) as unknown
        if (record(value)) {
            if (!sdkRecord(value)) return `${label} ${maskPayload(value, secrets, Number.POSITIVE_INFINITY)}`
            const masked = maskDetails(value, secrets)
            if (sdkRecord(masked)) {
                const entry = masked as unknown as LogRecord
                markSdkErrors(entry.error)
                if (Array.isArray(entry.otherErrors)) for (const other of entry.otherErrors) markSdkErrors(other)
                return prettyLine(entry, color, secrets)
                    .split("\n")
                    .map((part) => `${label} ${part}`)
                    .join("\n")
            }
        }
    } catch {
        // allow-silent: A line that is not JSON is forwarded as plain text below
    }
    return `${label} ${maskText(line, secrets)}`
}

export interface ForwardLinesOptions {
    readonly stream: Readable | null
    readonly target: Writable
    readonly name: "stdout" | "stderr"
    readonly configuration: ChildConfiguration
    readonly logger: ClientLogger
    readonly done: () => void
}

/**
 * Forward each line from a child stream in the parent's format for that stream: Labelled readable lines for pretty
 * output, or JSON Lines for json output. Lines longer than maximumForwardedLineLength are truncated with a marker, the child
 * stream pauses while the parent stream applies backpressure, and a partial final line is forwarded at the end.
 * The done callback runs once the child stream has ended or closed
 */
export function forwardLines(options: ForwardLinesOptions): () => void {
    const { stream, target, name, configuration, logger, done } = options
    if (!stream) {
        done()
        return () => undefined
    }
    const label = outputLabel(configuration)
    const { format, color } = logger.consoleFormat(name)
    let pending = ""
    let skipping = false
    let finished = false
    let waitingDrain = false
    const onDrain = () => {
        waitingDrain = false
        if (!finished) stream.resume()
    }
    const emit = (line: string) => {
        const text =
            format === "json"
                ? jsonOutputLine(line, configuration, name, logger.secrets)
                : prettyOutputLine(line, label, color, logger.secrets)
        if (!target.write(`${text}\n`) && !finished && !stream.isPaused()) {
            stream.pause()
            if (!waitingDrain) {
                waitingDrain = true
                target.once("drain", onDrain)
            }
        }
    }
    const onData = (chunk: string) => {
        let start = 0
        while (start < chunk.length) {
            const end = chunk.indexOf("\n", start)
            const piece = chunk.slice(start, end === -1 ? chunk.length : end)
            start = end === -1 ? chunk.length : end + 1
            if (!skipping) {
                pending += piece
                if (pending.length > maximumForwardedLineLength) {
                    emit(`${pending.slice(0, maximumForwardedLineLength)}${truncationMarker}`)
                    pending = ""
                    skipping = true
                }
            }
            if (end !== -1) {
                if (!skipping) emit(pending.endsWith("\r") ? pending.slice(0, -1) : pending)
                pending = ""
                skipping = false
            }
        }
    }
    const finish = () => {
        if (finished) return
        finished = true
        if (waitingDrain) {
            waitingDrain = false
            target.off("drain", onDrain)
        }
        stream.off("data", onData)
        stream.off("end", finish)
        stream.off("close", finish)
        if (pending !== "" && !skipping) emit(pending)
        pending = ""
        done()
    }
    const onError = (error: unknown) => {
        if (finished) return
        logger.log({
            level: "warn",
            category: "supervisor",
            code: "supervisor.outputFailed",
            message: `Reading the ${name === "stdout" ? "standard output" : "standard error"} of child ${configuration.id} failed, so the supervisor stops forwarding it`,
            error,
            fields: { child: configuration.id, shards: configuration.assignment.shardIds.join(","), stream: name },
        })
        finish()
    }
    stream.setEncoding("utf8")
    stream.on("data", onData)
    stream.once("end", finish)
    stream.once("close", finish)
    // A read error ends forwarding of this stream while the child can keep running, so the error is recorded. The child's
    // exit is still observed and logged separately
    stream.on("error", onError)
    return finish
}
