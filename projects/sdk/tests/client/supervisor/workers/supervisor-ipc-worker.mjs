import { appendFileSync } from "node:fs"

let generation = 0
let assignment = null
let diagnosticsTimer = null
let ignoreShutdown = false
let nextForwardId = 1
const pendingForwards = new Map()

const sampleDiagnostics = {
    state: "Connected",
    gatewayLatencyMs: 15,
    shards: [],
    rest: { queued: 0, inFlight: 0, queuedBytes: 0, rateLimitHold: null },
    uploads: { reservedBytes: 0 },
    gatewayRequests: { inFlight: 0 },
    events: { subscriptions: 0, pending: 0, pendingBytes: 0 },
    caches: {},
    counters: {},
}

function send(frame) {
    if (process.connected && typeof process.send === "function") process.send(frame)
}

function sendForward(target, topic, payload, timeoutMs) {
    return new Promise((resolve) => {
        const requestId = nextForwardId++
        pendingForwards.set(requestId, resolve)
        const frame = {
            type: "ipcForward",
            generation,
            requestId,
            target,
            topic,
            ...(payload === undefined ? {} : { payload }),
            ...(timeoutMs === undefined ? {} : { timeoutMs }),
        }
        send(frame)
    })
}

async function handleIpcRequest(message) {
    const { requestId, topic } = message
    const payload = "payload" in message ? message.payload : undefined

    if (topic === "info") {
        send({
            type: "ipcResponse",
            generation,
            requestId,
            ok: true,
            value: {
                pid: process.pid,
                generation,
                shardIds: assignment.shardIds,
                totalShards: assignment.totalShards,
                payload: payload === undefined ? "__undefined__" : payload,
            },
        })
        return
    }

    if (topic === "void") {
        send({ type: "ipcResponse", generation, requestId, ok: true })
        return
    }

    if (topic === "throwOnShard") {
        if (assignment.shardIds.includes(payload?.shardId)) {
            send({
                type: "ipcResponse",
                generation,
                requestId,
                ok: false,
                error: {
                    name: "RangeError",
                    message: `Intentional failure on shard ${payload.shardId}`,
                    code: "E_SHARD_FAIL",
                },
            })
            return
        }
        send({ type: "ipcResponse", generation, requestId, ok: true, value: { shardIds: assignment.shardIds } })
        return
    }

    if (topic === "oversizedOnShard") {
        if (assignment.shardIds.includes(payload?.shardId)) {
            send({
                type: "ipcResponse",
                generation,
                requestId,
                ok: false,
                error: {
                    name: "SupervisorIpcError",
                    message: "The child IPC response exceeded the 262,144-byte JSON size limit",
                    code: "supervisor.ipc.payloadTooLarge",
                },
            })
            return
        }
        send({ type: "ipcResponse", generation, requestId, ok: true, value: { ok: true } })
        return
    }

    if (topic === "crashOnShard") {
        if (assignment.shardIds.includes(payload?.shardId)) {
            process.exit(1)
        }
        send({ type: "ipcResponse", generation, requestId, ok: true, value: { survived: assignment.shardIds } })
        return
    }

    if (topic === "slowOnShard") {
        if (assignment.shardIds.includes(payload?.shardId)) {
            setTimeout(() => {
                send({ type: "ipcResponse", generation, requestId, ok: true, value: "slow-done" })
            }, payload.delayMs ?? 1_000)
            return
        }
        send({ type: "ipcResponse", generation, requestId, ok: true, value: "fast-done" })
        return
    }

    if (topic === "forwardBroadcast") {
        const answer = await sendForward({ kind: "all" }, payload.topic, payload.payload, payload.timeoutMs)
        send({ type: "ipcResponse", generation, requestId, ok: true, value: answer })
        return
    }

    if (topic === "forwardGuild") {
        const answer = await sendForward(
            { kind: "guild", guildId: payload.guildId },
            payload.topic,
            payload.payload,
            payload.timeoutMs,
        )
        send({ type: "ipcResponse", generation, requestId, ok: true, value: answer })
        return
    }

    if (topic === "stallDiagnostics") {
        if (diagnosticsTimer) {
            clearInterval(diagnosticsTimer)
            diagnosticsTimer = null
        }
        if (payload?.ignoreShutdown === true) ignoreShutdown = true
        send({ type: "ipcResponse", generation, requestId, ok: true, value: { stalledPid: process.pid } })
        return
    }

    send({
        type: "ipcResponse",
        generation,
        requestId,
        ok: false,
        error: {
            name: "SupervisorIpcError",
            message: `No IPC handler is registered for topic ${JSON.stringify(topic)}`,
            code: "supervisor.ipc.handlerFailed",
        },
    })
}

process.on("message", (message) => {
    if (!message || typeof message !== "object") return
    if (message.type === "assignment") {
        generation = message.generation
        assignment = message.assignment
        send({ type: "ready", generation })
        send({ type: "state", generation, state: "Connected" })
        send({ type: "diagnostics", generation, diagnostics: sampleDiagnostics })
        diagnosticsTimer = setInterval(() => {
            send({ type: "diagnostics", generation, diagnostics: sampleDiagnostics })
        }, message.diagnosticsIntervalMs)
        diagnosticsTimer.unref()
        return
    }
    if (message.type === "ipcRequest") {
        void handleIpcRequest(message)
        return
    }
    if (message.type === "ipcForwardResponse") {
        const resolve = pendingForwards.get(message.requestId)
        if (!resolve) return
        pendingForwards.delete(message.requestId)
        resolve(message.ok ? { ok: true, value: message.value } : { ok: false, error: message.error })
        return
    }
    if (message.type === "shutdown") {
        if (ignoreShutdown) return
        if (diagnosticsTimer) clearInterval(diagnosticsTimer)
        if (process.env.FLUXERLY_SHUTDOWN_LOG) {
            appendFileSync(
                process.env.FLUXERLY_SHUTDOWN_LOG,
                `${JSON.stringify({ pid: process.pid, generation, shardIds: assignment?.shardIds })}\n`,
            )
        }
        send({ type: "closed", generation })
        process.exit(0)
    }
})

send({ type: "hello" })
