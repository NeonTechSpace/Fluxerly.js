/** Local evidence readers never import application code, inspect a project or start a session */
import { stripAnsi } from "./cli-theme.js"
import { maskText } from "./masking.js"
import type { PreflightProblem } from "#sdk/preflight"
import type { DetectedSdkCode } from "./triage-command.js"

function record(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function json(raw: string): unknown {
    try {
        return JSON.parse(raw)
    } catch {
        // allow-silent: A log may mix structured records and plain text
        return undefined
    }
}

function count(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function describeEvent(code: string, fields: Record<string, unknown>, level: unknown) {
    if (count(fields.repeated) && fields.repeated > 0)
        return `The last record again, ${fields.repeated === 1 ? "once" : `${fields.repeated} times`}, as a summary`
    if (code === "supervisor.exit") {
        const reason = count(fields.exitCode)
            ? ` with code ${fields.exitCode}`
            : typeof fields.signal === "string" && /^SIG[A-Z0-9]+$/.test(fields.signal)
              ? ` after ${fields.signal}`
              : ""
        return `Exited${level === "warn" ? " unexpectedly" : ""}${reason}`
    }
    if (code === "supervisor.restart")
        return `Restart${count(fields.restarts) ? " " + fields.restarts : ""}${count(fields.delayMs) ? ` in ${fields.delayMs < 1000 ? `${fields.delayMs} ms` : `${fields.delayMs / 1000} s`}` : ""}`
    if (code === "supervisor.spawn")
        return `Child started${count(fields.generation) ? ` (generation ${fields.generation})` : ""}`
    if (code === "supervisor.crash")
        return count(fields.restarts) ? `Out of restarts after ${fields.restarts}` : "Gave up after the crash"
    return undefined
}

const readableRecord =
    /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d\.\d{3}) (?:\S )?(INFO|WARN|ERROR) +supervisor +\[(supervisor\.\w+)\] (.*)$/

/** A line of the SDK's readable log as the record it came from. Its time carries no zone, since the log names none */
function readable(line: string) {
    const [, date, time, level, code, rest] = readableRecord.exec(stripAnsi(line)) ?? []
    if (rest === undefined) return undefined
    const facts = [...rest.matchAll(/(?<= )(\w+)=("[^"]*"|\S+)/g)].map(([, key, value]) => [
        key,
        /^\d+$/.test(value!) && key !== "shards" && key !== "child" ? Number(value) : value!.replaceAll('"', ""),
    ])
    return { time: `${date}T${time}`, level: level!.toLowerCase(), code, fields: Object.fromEntries(facts) }
}

function event(line: string) {
    const entry = line.startsWith("{") ? json(line) : readable(line)
    if (!record(entry) || typeof entry.code !== "string" || !entry.code.startsWith("supervisor.")) return undefined
    const fields = record(entry.fields) ? entry.fields : {}
    const description = describeEvent(entry.code, fields, entry.level)
    if (!description) return undefined
    const child =
        typeof fields.child === "string" && fields.child.length <= 128 && !/[\r\n]/.test(fields.child)
            ? maskText(stripAnsi(fields.child))
            : null
    const shards = typeof fields.shards === "string" && /^\d+(?:,\d+)*$/.test(fields.shards) ? fields.shards : null
    const time =
        typeof entry.time === "string" &&
        /^\d{4}-\d\d-\d\dT/.test(entry.time) &&
        Number.isFinite(Date.parse(entry.time))
            ? /[zZ]$|[+-]\d\d:\d\d$/.test(entry.time)
                ? new Date(entry.time).toISOString()
                : entry.time
            : null
    return {
        code: entry.code,
        time,
        child,
        shards,
        description,
        summary: count(fields.repeated) && fields.repeated > 0,
    }
}

/** The level and code of a record in the SDK's readable log */
const logLine = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3} (?:\S )?([A-Z]+) +\w+ +\[([\w.]+)\] /

/** A stack line with the file as seen from the project, such as bot.js:7:38 */
function shortFrame(frame: string, project: string) {
    const folder = project.replaceAll("\\", "/")
    for (const start of [`file://${folder}/`, `file:///${folder}/`, `${folder}/`, `${project}\\`])
        if (frame.includes(start)) return frame.replace(start, "")
    return frame
}

/** The error at the end of a crash file, with the first stack line outside Node.js. The project is its folder as the
 * text names it, so with the home folder hidden
 */
export function crashError(text: string, project: string) {
    const lines = stripAnsi(text).split(/\r?\n/)
    const at = lines.findLastIndex((line) => {
        const [, level, code] = logLine.exec(line) ?? []
        return level === "FATAL" && code === "lifecycle.crashed"
    })
    const error = at < 0 ? undefined : lines[at + 1]?.trim()
    if (!error) return undefined
    const frame = lines.slice(at + 2).find((line) => /^\s+at /.test(line) && !line.includes("node:"))
    return { error, frame: frame === undefined ? null : shortFrame(frame.trim(), project) }
}

/** The crash as text: When it was, the error, where it came from and what the log named before it */
function crashText(
    { error, frame }: NonNullable<ReturnType<typeof crashError>>,
    log: string,
    codes: readonly DetectedSdkCode[],
    file: { readonly path: string; readonly age: string } | undefined,
) {
    // Only what went wrong before the crash helps here, not the usual startup records
    const wrong = new Set<string>()
    for (const line of stripAnsi(log).split(/\r?\n/)) {
        const [, level, code] = logLine.exec(line) ?? []
        if (code !== undefined && (level === "WARN" || level === "ERROR")) wrong.add(code)
    }
    const troubles = codes.filter(({ code, kind }) => kind === "log" && wrong.has(code))
    return `${[
        file ? `The bot crashed ${file.age}` : "The bot crashed",
        "",
        error,
        ...(frame ? [frame] : []),
        ...(troubles.length ? ["", "Before that"] : []),
        ...troubles.slice(0, 8).map((code) => `${code.code}   ${code.summary}`),
        ...(file ? ["", `The whole file is ${file.path}`] : []),
        "",
        "The project was not checked, and no agent started",
    ].join("\n")}\n`
}

// Standard supervisor records carry no unique run ID. Keep every line independent, in input order.
export function localLogReport(
    text: string,
    startByte: number,
    detect: (texts: readonly string[]) => readonly DetectedSdkCode[],
    project: string,
    file?: { readonly path: string; readonly age: string },
) {
    const timeline: NonNullable<ReturnType<typeof event>>[] = []
    const evidence: string[] = []
    let summaries = 0,
        events = 0,
        crashes = 0
    for (const raw of text.split("\n")) {
        const item = event(raw.trim())
        if (item) {
            if (item.summary) summaries++
            else {
                events++
                if (item.code === "supervisor.crash") crashes++
            }
            timeline.push(item)
        }
        if (!item?.summary) evidence.push(raw)
    }
    const detectedCodes = detect([evidence.join("\n")])
    const crash = crashError(text, project) ?? null
    const unknown = crashes ? "The log does not say why it exited" : "The log alone does not show the cause"
    // Other children may exit after the one the supervisor gave up on, so its own last exit is the one to look at
    const lost = timeline.findLast((row) => row.code === "supervisor.crash")
    const lastExit = timeline.findLast(
        (row) => row.code === "supervisor.exit" && !row.summary && row.child === lost?.child,
    )
    const next = crash?.frame
        ? `Start at the line in ${crash.frame.replace(/^at /, "")}`
        : crashes
          ? `Look at what ${lost?.child ?? "the child"} wrote just before ${lastExit?.time ? clock(lastExit.time) : "it exited"}`
          : (detectedCodes.find((c) => c.action)?.action ?? "Capture structured logs around the failure")
    const data = {
        schemaVersion: 1,
        startByte,
        events,
        summaries,
        crashes,
        lost: lost ? (lost.child ?? "a child") : null,
        // A long night is told from its end, which is where the bot went
        timeline: timeline.slice(-80),
        detectedCodes,
        unknown,
        next,
        crash,
    }
    return {
        data,
        text: crash ? crashText(crash, text, detectedCodes, file) : timelineText(data),
        state: crash || crashes ? ("fail" as const) : undefined,
    }
}

const clock = (time: string) => time.slice(11, 23)

/** The story of the log: What ended, when, and what is still open */
function timelineText({
    startByte,
    events,
    summaries,
    lost,
    timeline,
    detectedCodes,
    unknown,
    next,
}: {
    startByte: number
    events: number
    summaries: number
    lost: string | null
    timeline: readonly NonNullable<ReturnType<typeof event>>[]
    detectedCodes: readonly DetectedSdkCode[]
    unknown: string
    next: string
}) {
    const lines = [
        lost
            ? `The supervisor gave up on ${lost}`
            : detectedCodes.length
              ? `${detectedCodes.length} Fluxerly code${detectedCodes.length === 1 ? "" : "s"} in this log`
              : "No Fluxerly codes in this log",
    ]
    let day = "",
        who = ""
    const shown = timeline.slice(-24)
    const earlier = events + summaries - shown.length
    if (earlier) lines.push("", `${earlier} earlier record${earlier === 1 ? "" : "s"} left out`)
    for (const row of shown) {
        const date = row.time?.slice(0, 10) ?? "Time unknown"
        const child = `${row.child ?? "An unknown child"}${row.shards ? `, ${row.shards.includes(",") ? "shards" : "shard"} ${row.shards.replaceAll(",", ", ")}` : ""}`
        if (date !== day || child !== who)
            lines.push(
                "",
                `${child}   ${date}${row.time ? (row.time.endsWith("Z") ? ", times in UTC" : ", times as logged") : ""}`,
            )
        day = date
        who = child
        lines.push(`${row.time ? clock(row.time) : "            "}   ${row.description}`)
    }
    // The timeline already tells the supervisor's own codes
    const others = detectedCodes.filter((code) => !code.code.startsWith("supervisor."))
    if (others.length) lines.push("", ...others.slice(0, 8).map((code) => `${code.code}   ${code.summary}`))
    lines.push("", unknown, next, "")
    if (startByte) lines.push("Only the end of the log was read, because it is larger than 1 MiB")
    lines.push("The project was not checked, and no agent started")
    return lines.join("\n") + "\n"
}

function id(value: unknown): value is string {
    return typeof value === "string" && /^\d+$/.test(value)
}

function problem(value: unknown, permissions: object): value is PreflightProblem {
    if (!record(value) || !(value.feature === null || typeof value.feature === "string")) return false
    const names = (list: unknown) =>
        Array.isArray(list) &&
        list.length > 0 &&
        list.every((name) => typeof name === "string" && Object.hasOwn(permissions, name))
    switch (value.kind) {
        case "missingGuildPermissions":
            return names(value.missingPermissions)
        case "missingChannelPermissions":
            return (
                value.feature !== null &&
                id(value.channelId) &&
                (value.parentChannelId === undefined || id(value.parentChannelId)) &&
                names(value.missingPermissions)
            )
        case "missingChannel":
            return (
                value.feature !== null &&
                id(value.channelId) &&
                (value.parentOfThreadId === undefined || id(value.parentOfThreadId))
            )
        case "unmanageableRole":
            return (
                id(value.roleId) &&
                typeof value.hierarchyBlocked === "boolean" &&
                typeof value.missingManageRoles === "boolean" &&
                (value.roleName === undefined || typeof value.roleName === "string")
            )
        case "missingRole":
            return id(value.roleId)
        case "selfLockoutRisk":
            return (
                value.feature !== null &&
                (value.channelId === undefined || id(value.channelId)) &&
                names(value.atRiskPermissions)
            )
        default:
            return false
    }
}

export async function savedAccessReport(raw: string, display: (value: string) => string) {
    const value = json(raw)
    if (
        !record(value) ||
        !id(value.guildId) ||
        !Array.isArray(value.problems) ||
        value.ok !== (value.problems.length === 0) ||
        !Array.isArray(value.missingPermissions) ||
        !Array.isArray(value.unmanageableRoleIds) ||
        !value.unmanageableRoleIds.every(id)
    )
        return undefined
    const { Permissions } = await import("#sdk/guilds")
    const { formatPreflightFix } = await import("#sdk/preflight")
    if (!value.missingPermissions.every((name) => typeof name === "string" && Object.hasOwn(Permissions, name)))
        return undefined
    const findings = []
    for (const item of value.problems) {
        if (!problem(item, Permissions)) return undefined
        const fix = display(formatPreflightFix(item, { useMentions: false })).replace(/\s+/g, " ")
        const channelId = "channelId" in item ? item.channelId : undefined
        const missing = "missingPermissions" in item ? item.missingPermissions : []
        findings.push({ kind: item.kind, channelId, missing, fix })
    }
    const data = { schemaVersion: 1, guildId: value.guildId, findings, currentPermissionsChecked: false }
    const lines = [
        findings.length
            ? `${findings.length} permission problem${findings.length === 1 ? "" : "s"} in community ${value.guildId}`
            : `No permission problems in community ${value.guildId}`,
        ...findings.flatMap((item) => [
            "",
            item.fix,
            ...(item.missing.length ? [`Missing   ${item.missing.join(", ")}`] : []),
        ]),
        "",
        "This is the saved report. The permissions may have changed since",
    ]
    return { data, text: lines.join("\n") + "\n", state: findings.length ? ("fail" as const) : ("pass" as const) }
}
