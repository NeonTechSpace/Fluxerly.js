/**
 * Static checks never import the bot or read its token. Only an explicit script opts into loading
 * the caller's project in the simulator, with the same trust requirements as fluxerly simulate
 */
import { resolveEntryFile } from "./cli-entry.js"
import { resolve } from "node:path"
import { directoryFlag, isHelpFlag, readOptionValue, splitOption } from "./cli-args.js"
import { countLabel, cliJson, createCliErrorWriter, createCliTheme, wrapCliText } from "./cli-theme.js"
import { maskText } from "./masking.js"
import { replayLocation } from "./simulate-report.js"
import { projectReport, type DoctorEnvironment, type DoctorJsonReport } from "./doctor-command.js"
import { inspectBotPermissions } from "./invite-command.js"
import { simulationWait, readStepTimeout, runSimulateCommand, type SimulateEnvironment } from "./simulate-command.js"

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
    const waiting = simulationWait(environment.errorOutput, timeoutMs)
    const code = await runSimulateCommand([entry, "--script", script, "--strict", "--json", ...timeout], {
        ...environment,
        onReport: (report) => reports.push(report),
    }).finally(() => clearTimeout(waiting))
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

function auditFailures({ doctor, permissions, simulation }: AuditReport) {
    const failed = doctor.checks.filter((check) => check.status !== "pass").map((check) => check.id)
    if (!permissions.ok) failed.push("permissions")
    if (simulation && !simulation.ok) failed.push("simulation")
    return failed
}

const auditError = (report: AuditReport) => `Audit failed: ${auditFailures(report).join(", ")}`

/** The verdict once, then each part of the check with what it found */
function formatReport(report: AuditReport, requested: boolean) {
    const { doctor, permissions, simulation } = report
    const failures = auditFailures(report)
    const lines = [report.ok ? "Audit passed" : `Audit failed   ${failures.join(", ")}`, ""]
    const problems = doctor.checks.filter((check) => check.status !== "pass")
    lines.push(
        `Setup         ${problems.length ? "" : `${countLabel(doctor.checks.length, "check")} passed`}`.trimEnd(),
    )
    for (const { status, message, fix } of problems)
        lines.push(
            `  ${status === "fail" ? "FAIL" : "WARN"}  ${message}`,
            ...(fix && fix !== message ? [`        ${fix}`] : []),
        )
    if (problems.length && problems.every((check) => check.status === "warn"))
        lines.push("  An audit counts warnings too, so nothing slips through in CI")
    if ("error" in permissions) {
        lines.push("Permissions", `  FAIL  ${permissions.error}`, `        ${permissions.hint}`)
        if (requested) lines.push("Simulation    skipped, because there is no bot to run")
        return finish(lines)
    }
    lines.push(`Permissions   ${permissions.permissions.join(", ") || "none"}`)
    for (const warning of permissions.warnings) lines.push(`  WARN  ${warning}`)
    if (!simulation) lines.push("Simulation    not run, --script <file> replays messages through the bot")
    else {
        const { attempts, delivered, expectedFailures, unconfirmedWrites } = simulation.summary
        const sent =
            attempts === delivered
                ? countLabel(delivered, "answer")
                : `${delivered} of ${countLabel(attempts, "answer")} delivered`
        const planned = expectedFailures ? `, ${expectedFailures} refused on purpose` : ""
        lines.push(`Simulation    ${countLabel(simulation.summary.steps, "step")}, ${sent}${planned}`)
        if (unconfirmedWrites) lines.push(`  WARN  ${countLabel(unconfirmedWrites, "write")} without a confirmation`)
        const at = (line: number | null) => (line === null ? "" : `${replayLocation(simulation.script, line)}   `)
        for (const item of [...simulation.errors, ...simulation.failures.filter((f) => !f.expected)]) {
            lines.push(`  FAIL  ${at(item.line)}${item.message}`)
            if ("source" in item && item.source) lines.push(`        The handler is at ${item.source}`)
        }
        const undeclared = (line: number | null, { missingPermissions }: { missingPermissions: readonly string[] }) =>
            lines.push(`  FAIL  ${at(line)}Permissions the bot does not ask for: ${missingPermissions.join(", ")}`)
        for (const violation of simulation.lifecycle?.capabilityViolations ?? []) undeclared(null, violation)
        for (const step of simulation.steps) {
            for (const warning of step.warnings ?? []) lines.push(`  WARN  ${at(step.line)}${warning.message}`)
            for (const violation of step.capabilityViolations ?? []) undeclared(step.line, violation)
        }
    }
    return finish(lines)
}

const finish = (lines: readonly string[]) => lines.map((line) => maskText(line)).join("\n") + "\n"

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
    const doctor = projectReport(project, environment, true, {
        mode: "offline",
        ...(parsed.dir && { dir: parsed.dir }),
        ...(parsed.entry && { entry: parsed.entry }),
    })
    const entry = resolveEntryFile(project, parsed.entry, "audit", directoryFlag(parsed.dir, environment.platform))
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
    const theme = createCliTheme(environment.output, { env: environment.env, platform: environment.platform })
    environment.output.write(
        parsed.json
            ? cliJson(result, result.ok ? undefined : "error" in permissions ? permissions.error : auditError(result))
            : wrapCliText(
                  theme.report(formatReport(result, parsed.script !== undefined), result.ok ? "pass" : "fail"),
                  environment.output,
              ),
    )
    return result.ok ? 0 : 1
}
