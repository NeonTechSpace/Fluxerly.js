/** A simulator listens only while delivering one message. No second prefix, parser or guard call */
type RouteDecision = { reason: string; suggestion?: string }
type Listener = (messageId: string, decision: RouteDecision) => void
const listeners = new WeakMap<object, Listener>()

export function commandTrace(logger: object | undefined) {
    return logger && listeners.get(logger)
}

export async function traceMessage<T>(
    logger: object,
    deliver: (remember: (message: { id: string; channel_id: string }) => void) => Promise<T>,
) {
    const recorded = new Map<string, RouteDecision[]>()
    const input: { message?: { id: string; channel_id: string } } = {}
    listeners.set(logger, (id, decision) => {
        const list = recorded.get(id) ?? []
        list.push(decision)
        recorded.set(id, list)
    })
    try {
        const replies = await deliver((message) => {
            input.message = message
        })
        const { message } = input
        return { replies, channelId: message?.channel_id, decisions: message ? (recorded.get(message.id) ?? []) : [] }
    } finally {
        listeners.delete(logger)
    }
}
