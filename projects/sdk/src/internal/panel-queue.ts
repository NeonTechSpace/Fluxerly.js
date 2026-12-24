/**
 * Panel queue: Runs the panel syncs of one channel one after another, so a sync that starts before an earlier one saved
 * its message ID waits, then loads that ID and edits the same message.
 * The caller's storage decides which panel a sync belongs to, so panels that share a channel need no name here and each
 * keep their own message.
 * Invariant: Syncs run in the order they were called, a failed, cancelled or abandoned one releases its place, and a sync
 * started inside a storage callback runs within the turn of that callback instead of waiting for it forever. A turn holds
 * up a waiting sync for at most turnLimitMs, so a storage callback that never settles cannot block its channel. The next
 * sync then overlaps it, while those behind keep their order.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import { AsyncLocalStorage } from "node:async_hooks"

/** Longest time a sync waits for the turn before it, the default deadline of a REST request */
const turnLimitMs = 30_000

interface Line {
    /** How to start each sync in the line, in call order. The first one has started already */
    readonly places: (() => void)[]
    /** Ends the first turn early. Runs only while another sync waits, so it never keeps the process alive for nothing */
    limit: ReturnType<typeof setTimeout> | undefined
    /** Called when the last sync left */
    readonly emptied: () => void
}

/** Give the first turn a limit while another sync waits for it */
function guard(line: Line) {
    if (line.places.length > 1) line.limit ??= setTimeout(() => leave(line, line.places[0]!), turnLimitMs)
    else {
        clearTimeout(line.limit)
        line.limit = undefined
    }
}

/** Take a sync out of the line and start the next one when it was the first. A turn past its limit has left already */
function leave(line: Line, place: () => void) {
    const index = line.places.indexOf(place)
    if (index === -1) return
    line.places.splice(index, 1)
    if (index === 0) {
        clearTimeout(line.limit)
        line.limit = undefined
        line.places[0]?.()
    }
    guard(line)
    if (line.places.length === 0) line.emptied()
}

/** The turn whose storage callback is running, with the line for syncs started inside it */
interface HeldTurn {
    readonly owner: object
    readonly channelId: string
    readonly inner: Line
    readonly outer: HeldTurn | undefined
    /** Work that a callback started, such as a timer, keeps this turn as its context long after the turn ended */
    ended: boolean
}

const channels = new WeakMap<object, Map<string, Line>>()
const heldTurn = new AsyncLocalStorage<HeldTurn | undefined>()

export interface PanelTurn {
    /** Settles when the turn starts, without ever rejecting. Undefined when it starts at once */
    readonly ready: Promise<void> | undefined
    /** Run a storage callback of this sync */
    readonly callback: <A>(run: () => A) => A
    /** End the turn, or leave the line when it has not started */
    readonly release: () => void
}

/** Take the next place in a channel's line. The owner is the message API of the client that the syncs share */
export function joinPanelQueue(owner: object, channelId: string): PanelTurn {
    const outer = heldTurn.getStore()
    let held = outer
    while (held !== undefined && (held.ended || held.owner !== owner || held.channelId !== channelId)) held = held.outer

    let line = held?.inner
    if (line === undefined) {
        const lines = channels.get(owner) ?? new Map<string, Line>()
        channels.set(owner, lines)
        line = lines.get(channelId) ?? { places: [], limit: undefined, emptied: () => void lines.delete(channelId) }
        lines.set(channelId, line)
    }
    const joined = line

    const { promise: started, resolve: start } = Promise.withResolvers<void>()
    const ready = joined.places.length === 0 ? undefined : started
    let released = false
    // A nested sync that its callback did not wait for still belongs to this turn
    const end = () => {
        if (!released || turn.inner.places.length > 0) return
        turn.ended = true
        leave(joined, start)
    }
    const turn: HeldTurn = {
        owner,
        channelId,
        inner: { places: [], limit: undefined, emptied: end },
        outer,
        ended: false,
    }
    joined.places.push(start)
    guard(joined)
    return {
        ready,
        callback: (run) => heldTurn.run(turn, run),
        release: () => {
            released = true
            end()
        },
    }
}
