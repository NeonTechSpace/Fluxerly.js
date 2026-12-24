// A trip: One message or event with everything it set off, its requests, the reply and the lines in the log. The channel and
// the inspector both show a trip by its number, so what belongs together reads as one thing wherever it stands
import type { SandboxLogEntry, SandboxRestEntry } from "../playground-runtime/protocol"

/** From is the first position that belongs, to the first that no longer does */
export interface TripSpan {
    readonly from: number
    readonly to: number
}

export interface PlaygroundTrip {
    /** 1 for the first message since the bot started */
    readonly id: number
    readonly label: string
    readonly state: "open" | "done" | "failed"
    readonly retried: boolean
    readonly requests: TripSpan
    readonly logs: TripSpan
    readonly console: TripSpan
    /** The requests it sent, oldest first */
    readonly sent: readonly SandboxRestEntry[]
    /** The line of the log that says most about it */
    readonly line?: SandboxLogEntry
}

const maxTrips = 60

const sameLine = (a: SandboxLogEntry | undefined, b: SandboxLogEntry | undefined) =>
    a === b ||
    (a !== undefined && b !== undefined && a.time === b.time && a.code === b.code && a.requestId === b.requestId && a.message === b.message)

/** How many lines at the end of next came after prev. The sandbox sends only its newest lines, so positions alone can't tell */
export function freshLogs(prev: readonly SandboxLogEntry[], next: readonly SandboxLogEntry[]): number {
    if (prev.length === 0) return next.length
    for (let index = next.length - 1; index >= 0; index -= 1) {
        if (sameLine(prev.at(-1), next[index]) && (index === 0 || prev.length === 1 || sameLine(prev.at(-2), next[index - 1]))) {
            return next.length - 1 - index
        }
    }
    return next.length
}

const weight = (line: SandboxLogEntry) =>
    ({ fatal: 5, error: 4, warn: 3, info: 2, debug: 1 })[line.level] ?? 0

/** The most serious line, and the newest of those */
export function tellingLine(lines: readonly SandboxLogEntry[]): SandboxLogEntry | undefined {
    return lines.reduce<SandboxLogEntry | undefined>((best, line) => (best && weight(best) > weight(line) ? best : line), undefined)
}

export function openTrip(
    trips: readonly PlaygroundTrip[],
    start: { readonly id: number; readonly label: string; readonly request: number; readonly log: number; readonly console: number },
): readonly PlaygroundTrip[] {
    const open = (from: number): TripSpan => ({ from, to: Number.POSITIVE_INFINITY })
    return [
        ...trips.slice(-(maxTrips - 1)),
        {
            id: start.id,
            label: start.label,
            state: "open",
            retried: false,
            requests: open(start.request),
            logs: open(start.log),
            console: open(start.console),
            sent: [],
        },
    ]
}

export function closeTrip(
    trips: readonly PlaygroundTrip[],
    id: number,
    end: {
        readonly failed: boolean
        readonly retried: boolean
        readonly request: number
        readonly log: number
        readonly console: number
        readonly sent: readonly SandboxRestEntry[]
        readonly lines: readonly SandboxLogEntry[]
    },
): readonly PlaygroundTrip[] {
    return trips.map((trip) => {
        if (trip.id !== id) return trip
        const line = tellingLine(end.lines)
        return {
            ...trip,
            state: end.failed ? "failed" : "done",
            retried: end.retried,
            requests: { ...trip.requests, to: end.request },
            logs: { ...trip.logs, to: end.log },
            console: { ...trip.console, to: end.console },
            sent: end.sent,
            ...(line ? { line } : {}),
        }
    })
}

export function tripAt(
    trips: readonly PlaygroundTrip[],
    kind: "requests" | "logs" | "console",
    position: number,
): PlaygroundTrip | undefined {
    return trips.findLast((trip) => position >= trip[kind].from && position < trip[kind].to)
}

/** Consecutive items of the same trip, in the order they came. An item without a trip stands alone */
export function groupByTrip<T extends { readonly id: number; readonly trip?: number }>(
    items: readonly T[],
): readonly { readonly key: string; readonly trip?: number; readonly items: readonly T[] }[] {
    const groups: { key: string; trip?: number; items: T[] }[] = []
    for (const item of items) {
        const last = groups.at(-1)
        if (last && item.trip !== undefined && last.trip === item.trip) last.items.push(item)
        else groups.push({ key: `${item.trip ?? "alone"}-${item.id}`, ...(item.trip === undefined ? {} : { trip: item.trip }), items: [item] })
    }
    return groups
}

/** A request's address with its long IDs left out, short enough for one line of the channel */
export function shortPath(path: string): string {
    return path.replace(/\?.*$/, "").replace(/\/\d{6,}/g, "/…").replace(/\/reactions\/[^/]+/, "/reactions/…")
}
