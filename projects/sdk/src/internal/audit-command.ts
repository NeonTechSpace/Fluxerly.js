/**
 * Static checks never import the bot or read its token. Only an explicit script opts into loading
 * the caller's project in the simulator, with the same trust requirements as fluxerly simulate
 */
import { resolve } from "node:path"
import { isHelpFlag, readOptionValue, splitOption } from "./cli-args.js"
import { createCliErrorWriter } from "./cli-theme.js"
import { projectReport, type DoctorEnvironment, type DoctorJsonReport } from "./doctor-command.js"
import { inspectBotPermissions } from "./invite-command.js"
import { readStepTimeout, resolveEntryFile, runSimulateCommand, type SimulateEnvironment } from "./simulate-command.js"

interface AuditArgs {
    entry?: string
    dir?: string
    script?: string
    timeoutMs?: number
    json: boolean
}

function parseArgs(args: readonly string[]): AuditArgs | { error: string } | "help" {
    const parsed: AuditArgs = { json: false }
    for (let index = 0; index < args.length; index++) {
        const arg = args[index]!
        if (isHelpFlag(arg)) return "help"
        const { flag, inlineValue } = splitOption(arg)
        if (flag === "--json") {
            if (parsed.json || inlineValue !== undefined) return { error: "Pass --json once, without a value" }
            parsed.json = true
        } else if (flag === "--dir" || flag === "--script") {
            const key = flag === "--dir" ? "dir" : "script"
            if (parsed[key] !== undefined) return { error: `The ${flag} option was passed more than once` }
            const { value, nextIndex } = readOptionValue(args, index, inlineValue)
            if (!value?.trim() || value.startsWith("-")) return { error: `The ${flag} option requires a path` }
            parsed[key] = value
            index = nextIndex
        } else if (flag === "--timeout") {
            const read = readStepTimeout({ current: parsed.timeoutMs, args, index, inlineValue })
            if ("error" in read) return read
            parsed.timeoutMs = read.value
            index = read.nextIndex
        } else if (arg.startsWith("-") || !arg.trim() || parsed.entry !== undefined) {
            return { error: `Unexpected argument "${arg}" for audit` }
        } else parsed.entry = arg
    }
    if (parsed.timeoutMs !== undefined && !parsed.script) return { error: "The --timeout option requires --script" }
    return parsed
}

type Simulation = Parameters<NonNullable<SimulateEnvironment["onReport"]>>[0]

async function simulate(
    entry: string,
    { script, timeoutMs }: { readonly script: string; readonly timeoutMs: number | undefined },
    environment: DoctorEnvironment,
) {
    const reports: Simulation[] = []
    const timeout = timeoutMs === undefined ? [] : ["--timeout", String(timeoutMs)]
    const code = await runSimulateCommand([entry, "--script", script, "--strict", "--json", ...timeout], {
        ...environment,
        onReport: (report) => reports.push(report),
    })
    const report = reports[0]
    if (!report) throw new Error("Missing simulator report")
    const exercised = report.steps.some((step) => ["say", "emit", "react", "clock"].includes(step.kind))
    const errors = [...report.errors]
    if (!exercised && !errors.length) {
        errors.push({ line: null, message: "Include at least one message, reaction, event or clock advance" })
    }
    if (report.permissions?.enforced === false) {
        errors.push({ line: null, message: "Enable simulated permission checks before auditing this bot" })
    }
    return {
        ...report,
        errors,
        summary: { ...report.summary, errors: errors.length },
        exercised,
        ok: code === 0 && report.ok && !errors.length && report.permissions?.enforced === true,
    }
}

function inspect(project: string, entry: ReturnType<typeof resolveEntryFile>) {
    const result = typeof entry === "string" ? inspectBotPermissions(entry, project) : entry
    if ("error" in result) return { ...result, ok: false as const }
    return { ...result, bits: String(result.bits) }
}

interface AuditReport {
    readonly schemaVersion: 1
    readonly ok: boolean
    readonly doctor: DoctorJsonReport
    readonly permissions: ReturnType<typeof inspect>
    readonly simulation: Awaited<ReturnType<typeof simulate>> | null
}

function formatReport({ doctor, permissions, simulation }: AuditReport) {
    const lines = [doctor.ok ? "Offline setup passed" : "Offline setup needs attention"]
    for (const check of doctor.checks) {
        if (check.status !== "pass") lines.push(check.message, ...(check.fix ? [check.fix] : []))
    }
    if ("error" in permissions) lines.push(permissions.error, permissions.hint)
    else {
        lines.push(`Bot permissions: ${permissions.permissions.join(", ") || "None"}`, ...permissions.warnings)
    }
    if (!simulation) lines.push("Static checks only. Pass --script <file> to run a trusted bot locally")
    else {
        const { steps, attempts, delivered, unconfirmedWrites } = simulation.summary
        lines.push(
            `Simulation ${simulation.ok ? "passed" : "failed"}: ${steps} steps, ${attempts} attempted sends, ${delivered} confirmed`,
        )
        if (unconfirmedWrites) lines.push(`Unconfirmed writes: ${unconfirmedWrites}`)
        for (const item of [...simulation.errors, ...simulation.failures.filter((f) => !f.expected)]) {
            lines.push(item.line === null ? item.message : `Line ${item.line}: ${item.message}`)
        }
        for (const violation of simulation.lifecycle?.capabilityViolations ?? []) {
            lines.push(`Outside script steps: Undeclared permissions: ${violation.missingPermissions.join(", ")}`)
        }
        for (const step of simulation.steps) {
            for (const warning of step.warnings ?? []) lines.push(`Line ${step.line}: ${warning.message}`)
            for (const violation of step.capabilityViolations ?? []) {
                lines.push(`Line ${step.line}: Undeclared permissions: ${violation.missingPermissions.join(", ")}`)
            }
        }
    }
    return lines.join("\n") + "\n"
}

/** Return a single report even when a check fails, so a tool can explain each failure in one pass */
export async function runAudit(
    args: readonly string[],
    environment: DoctorEnvironment,
): Promise<0 | 1 | "usage" | "help"> {
    const parsed = parseArgs(args)
    if (parsed === "help") return "help"
    if ("error" in parsed) {
        createCliErrorWriter(environment.errorOutput, { env: environment.env, platform: environment.platform })(
            parsed.error,
        )
        return "usage"
    }
    const project = resolve(environment.project, parsed.dir ?? ".")
    const doctor = projectReport(project, environment, true, "offline")
    const entry = resolveEntryFile(project, parsed.entry, "audit")
    const permissions = inspect(project, entry)
    const simulation =
        parsed.script && typeof entry === "string" && !("error" in permissions)
            ? await simulate(entry, { script: parsed.script, timeoutMs: parsed.timeoutMs }, { ...environment, project })
            : null
    const result: AuditReport = {
        schemaVersion: 1,
        ok: doctor.ok && permissions.ok && (simulation?.ok ?? parsed.script === undefined),
        doctor,
        permissions,
        simulation,
    }
    environment.output.write(parsed.json ? JSON.stringify(result) + "\n" : formatReport(result))
    return result.ok ? 0 : 1
}
