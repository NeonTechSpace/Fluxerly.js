// One route's rate limit and the client in front of it. The limit frees one send a second up to its size, and the client
// follows what each answer reports: It lets through what is free and keeps the rest in its queue, so none of them is refused.
// A 429 pauses the limit for the time Fluxer asks for, then the refused send goes again. tests/feature-models.test.ts
// runs the same sends through the SDK

export interface Send {
    readonly id: number
    state: "waiting" | "refused" | "sent"
    attempts: number
}

export interface Gate {
    readonly size: number
    /** Sends that may leave now, whole ones only */
    free: number
    /** Seconds until the next one is freed */
    refill: number
    /** Seconds the client still waits after a 429 */
    pause: number
    armed: boolean
    readonly queue: Send[]
    attempts: number
    delivered: number
}

export interface GateEvent {
    readonly type: "attempt" | "delivered" | "refused"
    readonly send: Send
}

export const retryAfterSeconds = 3

export const createGate = (size = 5): Gate => ({ size, free: size, refill: 1, pause: 0, armed: false, queue: [], attempts: 0, delivered: 0 })

let ids = 0
export function press(gate: Gate): Send {
    const send: Send = { id: ids++, state: "waiting", attempts: 0 }
    gate.queue.push(send)
    return send
}

/** Let time pass, then send whatever may go. Steps are at most a second long */
export function pass(gate: Gate, seconds: number): GateEvent[] {
    const events: GateEvent[] = []
    if (gate.pause > 0) {
        gate.pause = Math.max(0, gate.pause - seconds)
        if (gate.pause > 0) return events
    }
    if (gate.free < gate.size) {
        gate.refill -= seconds
        if (gate.refill <= 1e-9) {
            gate.free++
            gate.refill += 1
        }
    } else gate.refill = 1
    while (gate.free > 0 && gate.queue.length > 0 && gate.pause === 0) {
        const send = gate.queue[0]!
        gate.free--
        gate.attempts++
        send.attempts++
        events.push({ type: "attempt", send })
        if (gate.armed) {
            gate.armed = false
            gate.pause = retryAfterSeconds
            send.state = "refused"
            events.push({ type: "refused", send })
        } else {
            gate.queue.shift()
            gate.delivered++
            send.state = "sent"
            events.push({ type: "delivered", send })
        }
    }
    return events
}

/** The record the client logs for the pause */
export const waitRecord = {
    level: "WARN",
    category: "ratelimit",
    code: "ratelimit.wait",
    message: `POST /channels/:id/messages was rate-limited, so it waits ${retryAfterSeconds * 1000} ms before retrying`,
} as const
