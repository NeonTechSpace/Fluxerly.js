/**
 * Panel queue: Runs the panel syncs of one channel one after another, so a sync that starts before an earlier one saved
 * its message ID waits, then loads that ID and edits the same message.
 * The caller's storage decides which panel a sync belongs to, so panels that share a channel need no name here and each
 * keep their own message.
 * Invariant: Syncs run in the order they were called, a failed, cancelled or abandoned one releases its place, and a sync
 * started inside a storage callback runs within the turn of that callback instead of waiting for it forever.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import { AsyncLocalStorage } from "node:async_hooks"

interface Line {
    /** Settles when every sync so far has finished. Undefined while the line is empty */
    tail: Promise<void> | undefined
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

    let lines = channels.get(owner)
    if (lines === undefined) channels.set(owner, (lines = new Map()))
    const line = held?.inner ?? lines.get(channelId) ?? { tail: undefined }
    if (held === undefined) lines.set(channelId, line)

    const ready = line.tail
    const turn: HeldTurn = { owner, channelId, inner: { tail: undefined }, outer, ended: false }
    let release!: () => void
    const finished = new Promise<void>((resolve) => {
        release = resolve
    })
    const end = async () => {
        await ready
        await finished
        // A nested sync that its callback did not wait for still belongs to this turn
        while (turn.inner.tail !== undefined) await turn.inner.tail
        turn.ended = true
    }
    const tail = end()
    line.tail = tail
    void tail.then(() => {
        if (line.tail !== tail) return
        line.tail = undefined
        if (held === undefined) lines.delete(channelId)
    })
    return {
        ready,
        callback: (run) => heldTurn.run(turn, run),
        release,
    }
}
