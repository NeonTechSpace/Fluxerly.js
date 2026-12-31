/**
 * Event loop watch: Notices when this process could do nothing for a while, such as send heartbeats, and for how long.
 * Invariant: One unreferenced timer serves every running client and stops with the last one. A late timer counts only
 * when the event loop was busy through most of the gap, so a sleeping computer or a debugger is not a freeze. The cause
 * stays open, because a paused container looks like a call that waits, and the CPU time tells both from a long loop.
 * Without Node.js's event loop utilization, as in a browser, nothing is watched
 */
import type { performance as NodePerformance } from "node:perf_hooks"

/** Node.js adds this to the global performance object, which the browser type of the same name does not know */
const loop = performance as unknown as Partial<Pick<typeof NodePerformance, "eventLoopUtilization">>

const tickMs = 500
const blockedMs = 2_000
const quietMs = 60_000
/** How long after a freeze a lost connection still names it */
const relatedMs = 60_000

interface Freeze {
    readonly durationMs: number
    /** CPU time meanwhile, of the main thread where Node.js tells it apart and otherwise of the process. Near the duration it was computing, near zero it waited or was paused */
    readonly cpuMs: number
}

const watchers = new Set<(freeze: Freeze) => void>()
let timer: NodeJS.Timeout | undefined
let sampledAt = 0
let sampledCpu: NodeJS.CpuUsage | undefined
let sampledUse: ReturnType<typeof NodePerformance.eventLoopUtilization> | undefined
let last: { readonly endedAt: number; readonly durationMs: number } | undefined
let reported: { readonly at: number; readonly durationMs: number } | undefined

/** Worker threads can compute while this thread only waits, so its own time is the better evidence */
const cpuUsage = (since?: NodeJS.CpuUsage) =>
    typeof process.threadCpuUsage === "function" ? process.threadCpuUsage(since) : process.cpuUsage(since)

const debugging = () =>
    (process.getBuiltinModule("node:inspector") as { url?: () => string | undefined } | undefined)?.url?.() !==
    undefined

function sample() {
    const now = performance.now()
    const use = loop.eventLoopUtilization!()
    const lateMs = Math.round(now - sampledAt - tickMs)
    const busy = loop.eventLoopUtilization!(use, sampledUse).utilization
    const cpu = cpuUsage(sampledCpu)
    sampledAt = now
    sampledUse = use
    sampledCpu = cpuUsage()
    if (lateMs < blockedMs || busy < 0.5 || debugging()) return
    last = { endedAt: now, durationMs: lateMs }
    // A much longer freeze matters more than the quiet minute after a short one
    if (reported !== undefined && now - reported.at < quietMs && lateMs < reported.durationMs * 2) return
    reported = { at: now, durationMs: lateMs }
    for (const watcher of watchers) watcher({ durationMs: lateMs, cpuMs: Math.round((cpu.user + cpu.system) / 1000) })
}

/** Call report after each freeze of two seconds or more, at most about once a minute, until the returned function runs */
export function watchEventLoop(report: (freeze: Freeze) => void): () => void {
    if (typeof loop.eventLoopUtilization !== "function") return () => {}
    const watcher = (freeze: Freeze) => report(freeze)
    watchers.add(watcher)
    if (timer === undefined) {
        sampledAt = performance.now()
        sampledUse = loop.eventLoopUtilization()
        sampledCpu = cpuUsage()
        last = undefined
        reported = undefined
        timer = setInterval(sample, tickMs)
        timer.unref()
    }
    return () => {
        watchers.delete(watcher)
        if (watchers.size > 0) return
        clearInterval(timer)
        timer = undefined
    }
}

/** How long the process was blocked when that ended within the last minute and after since, a performance.now() reading.
 * This includes a freeze no timer has seen yet
 */
export function recentlyBlockedMs(since: number): number | undefined {
    if (timer === undefined) return undefined
    sample()
    const relevant = last !== undefined && last.endedAt >= since && performance.now() - last.endedAt < relatedMs
    return relevant ? last!.durationMs : undefined
}
