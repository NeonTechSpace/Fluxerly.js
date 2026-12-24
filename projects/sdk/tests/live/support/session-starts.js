// Fluxer lets one bot start at most 6 gateway sessions per shard in any 60 seconds and closes the next connection with
// code 4008 (fluxer_gateway/src/fluxer_gateway/gateway/start_limit.gleam at dceea4e2). Checks on several lanes share
// the bot, so the runner holds a command back while the last minute leaves too little room for it
import { setTimeout as sleep } from "node:timers/promises"

export const sessionStartLimit = 6
export const sessionStartWindowMs = 60_000
// Fluxer counts arrival times, so this covers a difference in network delay between two starts
const arrivalMarginMs = 1_000
/** Starts a command may need: Its own, and two more for a check that opens a second client or reconnects anew */
const roomPerCommand = 3

/**
 * Track the session starts of a run. Call `reserve()` before a command starts. It waits until the window has room and
 * counts one start for the command right away, so another lane sees it. Pass the command's output lines to the returned
 * `onLine`, which counts what the client logs, and call `end()` afterwards to give an unused reservation back
 */
export function createSessionStarts({ now = Date.now, wait = sleep } = {}) {
    const span = sessionStartWindowMs + arrivalMarginMs
    let starts = []
    const recent = () => {
        const current = now()
        starts = starts.filter((start) => current - start.at < span)
        return starts.toSorted((a, b) => a.at - b.at)
    }
    return {
        async reserve() {
            for (;;) {
                const counted = recent()
                const excess = counted.length - (sessionStartLimit - roomPerCommand)
                if (excess <= 0) break
                // Enough starts have left the window once this one has
                await wait(counted[excess - 1].at + span - now())
            }
            const own = { at: now() }
            starts.push(own)
            let used = false
            return {
                onLine(line) {
                    if (!line.includes("lifecycle.starting")) return
                    if (used) starts.push({ at: now() })
                    else own.at = now()
                    used = true
                },
                end() {
                    if (!used) starts = starts.filter((start) => start !== own)
                },
            }
        },
    }
}
