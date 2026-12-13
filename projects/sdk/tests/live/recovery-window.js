// Gateway recovery over an observation window of at least 165 seconds, with three interruptions of this process's own
// authenticated socket, one with a locally delayed Hello frame, each followed by fresh self and member-stream reads.
// The --session-restart scenario instead checks saved-session shutdown and a new client's Resume.
// Creates no journal and no remote resources, and changes no server content
import assert from "node:assert/strict"
import { setTimeout as sleep } from "node:timers/promises"
import { Effect, Exit, Scope, Stream } from "effect"
import WebSocket from "ws"
import { acquireLock, finalizeOwned, loadSandboxEnvironment, sandboxBotId } from "./support/harness.js"
import { createFailureClassifier, createReporter } from "./support/reporting.js"
import { fromExit, settle as value } from "./support/results.js"
import { createMemberRequestPacing } from "./support/member-request-pacing.js"
import { readSandbox } from "./support/sandbox-api.js"
import { harnessWatchdogMs, pacedDeadlineMs } from "./support/watchdogs.js"
import { observeConnections } from "./support/connection-diagnostics.js"

const mode = process.argv[2]
const sessionRestart = process.argv[3] === "--session-restart"
const savedSessions = new Map()
const sessions = {
    load: async (shardId) => savedSessions.get(shardId),
    save: async (shardId, snapshot) => {
        savedSessions.set(shardId, snapshot)
    },
}
const cycleOffsetsMs = [0, 55_000, 110_000]
const observationWindowMs = 165_000
const recoveryTimeoutMs = 50_000
const delayedHelloMs = 750
const report = createReporter({ mode }, { passed: true })
// Keeps this check and others that request members within Fluxer's member request limit, which drops an extra request
// without a reply
const reserveMemberRequest = createMemberRequestPacing()
let stage = "configuration"
let lock
let client
let driver
let probe
let connectionDiagnostics
let token
let guildId
let botId
let recoveryTransitions = 0

// Reconnect observations run synchronously while the established client is Recovering, before its new connection
const observe = (observation) => {
    if (observation.type === "reconnect" && client.state === "Recovering") recoveryTransitions++
}

const api = (path) => readSandbox(path, token, { exact: true })

const safeFailure = createFailureClassifier({
    tags: [
        "ConfigurationError",
        "ConnectionError",
        "ConnectionTimeoutError",
        "MemberChunkError",
        "ClientClosedError",
        "TestInterrupted",
    ],
})

async function waitUntil(target, observationStarted) {
    while (performance.now() - observationStarted < target) {
        assert.equal(client.state, "Connected")
        probe.verifyHealthy()
        await sleep(250)
    }
}

function observeGateway() {
    const emitDescriptor = Object.getOwnPropertyDescriptor(WebSocket.prototype, "emit")
    const sendDescriptor = Object.getOwnPropertyDescriptor(WebSocket.prototype, "send")
    const originalEmit = WebSocket.prototype.emit
    const originalSend = WebSocket.prototype.send
    const sockets = new Map()
    const delayedFrames = new Set()
    let initialRateLimits = 0
    let malformed = false
    let delayRequest

    const recordFor = (socket) => {
        let record = sockets.get(socket)
        if (!record) {
            record = {
                identifies: 0,
                resumes: 0,
                ready: 0,
                resumed: 0,
                heartbeatAcks: 0,
                delayedHello: false,
                delayedHelloDelivered: false,
            }
            sockets.set(socket, record)
        }
        return record
    }

    const verifySocket = (socket) => {
        const url = new URL(socket.url)
        assert.equal(url.protocol, "wss:")
        assert.equal(url.host, "gateway.fluxer.com")
    }

    WebSocket.prototype.send = function (data, ...args) {
        const record = recordFor(this)
        try {
            const frame = JSON.parse(data.toString())
            if ((frame.op === 2 || frame.op === 6) && frame?.d?.token === token) {
                verifySocket(this)
                if (frame.op === 2) record.identifies++
                else record.resumes++
            }
        } catch {
            malformed = true
        }
        return Reflect.apply(originalSend, this, [data, ...args])
    }

    WebSocket.prototype.emit = function (event, ...args) {
        if (["open", "message", "error", "close"].includes(event)) recordFor(this)
        const record = sockets.get(this)
        if (record && event === "close") record.closeCode = args[0]
        if (record && event === "message") {
            let frame
            try {
                // Retain protocol counters only, never credentials, session IDs or event bodies
                frame = JSON.parse(args[0].toString())
                if (frame.op === 0 && frame.t === "READY") record.ready++
                if (frame.op === 0 && frame.t === "RESUMED") record.resumed++
                if (frame.op === 11) record.heartbeatAcks++
            } catch {
                malformed = true
            }
            if (frame?.op === 10 && delayRequest && delayRequest.previous !== this) {
                const request = delayRequest
                delayRequest = undefined
                record.delayedHello = true
                const deferred = Promise.withResolvers()
                const pending = { deferred, timer: undefined }
                pending.timer = setTimeout(() => {
                    delayedFrames.delete(pending)
                    try {
                        Reflect.apply(originalEmit, this, [event, ...args])
                        record.delayedHelloDelivered = true
                    } finally {
                        deferred.resolve(undefined)
                    }
                }, delayedHelloMs)
                delayedFrames.add(pending)
                request.deferred.resolve(record)
                return true
            }
        }
        return Reflect.apply(originalEmit, this, [event, ...args])
    }

    const authenticated = () => [...sockets.entries()].filter(([, record]) => record.identifies + record.resumes === 1)

    return {
        initialSocket() {
            assert.ok(!malformed)
            // Identify is only an attempt. A pre-Ready 4008 did not create a session.
            // Keep every socket for cleanup, and count all connections after this baseline
            const entries = authenticated().filter(([socket, record]) => {
                if (record.closeCode !== 4008 || record.identifies !== 1 || record.ready || record.resumed) return true
                assert.equal(socket.readyState, WebSocket.CLOSED)
                initialRateLimits++
                return false
            })
            assert.equal(entries.length, 1)
            assert.equal(sockets.size, initialRateLimits + 1)
            const [socket, record] = entries[0]
            assert.equal(record.identifies, 1)
            assert.equal(record.ready, 1)
            assert.equal(record.resumes, 0)
            assert.equal(socket.readyState, WebSocket.OPEN)
            return socket
        },
        armHelloDelay(previous) {
            assert.equal(delayRequest, undefined)
            const deferred = Promise.withResolvers()
            delayRequest = { deferred, previous }
            return deferred.promise
        },
        recoveryAfter(previous, expectedSocketCount) {
            assert.ok(!malformed)
            assert.ok(sockets.size <= expectedSocketCount + initialRateLimits)
            const entries = authenticated().filter(
                ([socket]) => socket !== previous && socket.readyState === WebSocket.OPEN,
            )
            assert.equal(entries.length <= 1, true)
            if (entries.length === 0) return undefined
            const [socket, record] = entries[0]
            const ready =
                (record.resumes === 1 && record.resumed === 1 && record.identifies === 0 && record.ready === 0) ||
                (record.identifies === 1 && record.ready === 1 && record.resumes === 0 && record.resumed === 0)
            return { heartbeatObserved: record.heartbeatAcks > 0, ready, record, socket }
        },
        verifyHealthy(expectedSocketCount) {
            assert.ok(!malformed)
            assert.equal(delayRequest, undefined)
            if (expectedSocketCount !== undefined) assert.equal(sockets.size, expectedSocketCount + initialRateLimits)
            const open = authenticated().filter(([socket]) => socket.readyState === WebSocket.OPEN)
            assert.equal(open.length, 1)
        },
        async settleDelays() {
            await Promise.all([...delayedFrames].map((pending) => pending.deferred.promise))
            assert.equal(delayedFrames.size, 0)
            assert.equal(delayRequest, undefined)
        },
        cancelDelays() {
            delayRequest?.deferred.resolve(undefined)
            delayRequest = undefined
            for (const pending of delayedFrames) {
                clearTimeout(pending.timer)
                pending.deferred.resolve(undefined)
            }
            delayedFrames.clear()
        },
        assertValid() {
            assert.ok(!malformed)
        },
        verifySocketsClosed() {
            for (const socket of sockets.keys()) {
                assert.equal(socket.readyState, WebSocket.CLOSED)
                for (const event of ["open", "message", "error", "close"]) assert.equal(socket.listenerCount(event), 0)
            }
        },
        restore() {
            if (emitDescriptor) Object.defineProperty(WebSocket.prototype, "emit", emitDescriptor)
            else delete WebSocket.prototype.emit
            if (sendDescriptor) Object.defineProperty(WebSocket.prototype, "send", sendDescriptor)
            else delete WebSocket.prototype.send
            sockets.clear()
        },
    }
}

async function selectedBotStream() {
    await reserveMemberRequest()
    const batches = []
    const accept = (chunk) => {
        assert.equal(chunk.guildId, guildId)
        assert.equal(chunk.index, 0)
        assert.equal(chunk.count, 1)
        assert.ok(Object.isFrozen(chunk) && Object.isFrozen(chunk.members))
        assert.equal(chunk.members.length, 1)
        assert.equal(chunk.members[0].userId, botId)
        assert.ok(Object.isFrozen(chunk.members[0]))
        assert.deepEqual(chunk.omittedUserIds, [])
        batches.push(chunk)
    }
    const query = { userIds: [botId] }
    const options = { timeoutMs: 10_000 }
    if (mode === "default") {
        for await (const result of client.members.iterateChunks(guildId, query, options)) {
            if (result.isErr()) throw result.error
            accept(result.value)
        }
    } else
        fromExit(
            await Effect.runPromiseExit(
                client.members
                    .iterateChunks(guildId, query, options)
                    .pipe(Stream.runForEach((chunk) => Effect.sync(() => accept(chunk)))),
            ),
        )
    assert.equal(batches.length, 1)
}

async function verifyPostRecovery(cycle) {
    stage = `cycle_${cycle}_self_read`
    const self = await value(client.users.fetchSelf({ timeoutMs: pacedDeadlineMs(10_000, 1) }))
    assert.equal(self.id, botId)
    assert.equal(self.isBot, true)
    report(stage, { freshRead: true })

    stage = `cycle_${cycle}_member_stream`
    await selectedBotStream()
    report(stage, { selectedBotOnly: true })
}

async function createDriver(sdk) {
    const options = {
        token,
        observe,
        // Startup includes the client's discovery and its paced slot
        connection: { startupTimeoutMs: pacedDeadlineMs(45_000, 1, { clients: 1 }), maxStartupAttempts: 3 },
        ...(sessionRestart ? { sharding: { totalShards: 1, sessions } } : {}),
    }
    if (mode === "default") {
        client = sdk.createClient(options)
        return {
            connect: () => value(client.connect()),
            close: () => value(client.shutdown()),
        }
    }

    const scope = Scope.makeUnsafe()
    try {
        client = await value(sdk.createClient(options).pipe(Scope.provide(scope)))
    } catch (error) {
        await Effect.runPromise(Scope.close(scope, Exit.void))
        throw error
    }
    return {
        connect: () => value(client.connect()),
        async close() {
            try {
                if (client.state !== "Closed") await value(client.shutdown())
            } finally {
                await Effect.runPromise(Scope.close(scope, Exit.void))
            }
        },
    }
}

const watchdog = setTimeout(() => {
    console.log(
        JSON.stringify({
            mode,
            check: stage,
            passed: false,
            category: "process_timeout",
            lockRetained: lock !== undefined,
        }),
    )
    process.exit(1)
}, harnessWatchdogMs()).unref()

try {
    assert.ok(mode === "default" || mode === "effect")
    assert.equal(process.argv.length, sessionRestart ? 4 : 3)
    stage = "sandbox_lock"
    lock = acquireLock()

    const sandbox = loadSandboxEnvironment()
    token = sandbox.token
    guildId = sandbox.guildId

    stage = "sandbox_identity"
    botId = await sandboxBotId(api, {
        ...sandbox,
        applicationPath: "/oauth2/applications/@me",
        concurrent: true,
    })
    assert.match(botId, /^[1-9][0-9]*$/)
    const botMember = await api(`/guilds/${guildId}/members/${botId}`)
    assert.equal(botMember.user?.id, botId)
    report(stage, { clientSecretUsed: false, serverMutations: false })

    connectionDiagnostics = observeConnections(WebSocket, (record) =>
        console.log(JSON.stringify({ mode, check: "gateway_diagnostic", ...record })),
    )
    probe = observeGateway()
    const sdk = await import(mode === "default" ? "@neontechspace/fluxerly" : "@neontechspace/fluxerly/effect")
    driver = await createDriver(sdk)
    assert.equal(client.state, "Disconnected")

    stage = "connected_baseline"
    await driver.connect()
    assert.equal(client.state, "Connected")
    let activeSocket = probe.initialSocket()
    report(stage, { authenticatedSocketCount: 1 })

    if (sessionRestart) {
        stage = "session_saved_shutdown"
        await driver.close()
        assert.equal(client.state, "Closed")
        probe.assertValid()
        probe.verifySocketsClosed()
        assert.equal(savedSessions.size, 1)
        const savedAt = savedSessions.get(0)?.savedAt
        assert.ok(Number.isSafeInteger(savedAt))
        report(stage, { savedSessionCount: 1, socketsClosed: true })

        stage = "saved_session_restart"
        driver = await createDriver(sdk)
        assert.ok(Date.now() - savedAt < 60_000)
        await driver.connect()
        assert.equal(client.state, "Connected")
        const restarted = probe.recoveryAfter(activeSocket, 2)
        assert.ok(restarted?.ready)
        assert.equal(restarted.record.resumes, 1)
        assert.equal(restarted.record.resumed, 1)
        assert.equal(restarted.record.identifies, 0)
        assert.equal(restarted.record.ready, 0)
        probe.verifyHealthy(2)
        report(stage, { resumed: true, reidentified: false, serverMutations: false })
    } else {
        const observationStarted = performance.now()
        for (let index = 0; index < cycleOffsetsMs.length; index++) {
            const cycle = index + 1
            await waitUntil(cycleOffsetsMs[index], observationStarted)
            stage = `cycle_${cycle}_owned_socket_loss`
            assert.equal(activeSocket.readyState, WebSocket.OPEN)
            const delayed = cycle === 2 ? probe.armHelloDelay(activeSocket) : undefined
            const transitionsBefore = recoveryTransitions
            activeSocket.terminate()
            report(stage, { testOwnedSocketOnly: true })

            stage = `cycle_${cycle}_recovery`
            const deadline = performance.now() + recoveryTimeoutMs
            let recovered
            while (performance.now() < deadline) {
                assert.notEqual(client.state, "Closed")
                recovered = probe.recoveryAfter(activeSocket, cycle + 1)
                if (recovered?.ready && recovered.heartbeatObserved && client.state === "Connected") break
                await sleep(5)
            }
            assert.ok(recovered?.ready && recovered.heartbeatObserved)
            assert.ok(recoveryTransitions > transitionsBefore)
            assert.notEqual(recovered.socket, activeSocket)
            assert.equal(activeSocket.readyState, WebSocket.CLOSED)
            assert.ok(Number.isFinite(client.gatewayLatencyMs) && client.gatewayLatencyMs >= 0)
            if (delayed) {
                assert.equal(await delayed, recovered.record)
                await probe.settleDelays()
                assert.equal(recovered.record.delayedHello, true)
                assert.equal(recovered.record.delayedHelloDelivered, true)
            }
            activeSocket = recovered.socket
            probe.verifyHealthy(cycle + 1)
            report(stage, {
                cycle,
                helloDelayMs: cycle === 2 ? delayedHelloMs : 0,
                heartbeatAckObserved: true,
                latencyAvailable: true,
                reidentified: recovered.record.identifies === 1,
                resumed: recovered.record.resumes === 1,
            })
            await verifyPostRecovery(cycle)
        }

        stage = "minimum_observation_window"
        await waitUntil(observationWindowMs, observationStarted)
        assert.ok(performance.now() - observationStarted >= observationWindowMs)
        probe.verifyHealthy(cycleOffsetsMs.length + 1)
        report(stage, { cycles: cycleOffsetsMs.length, minimumElapsedMs: observationWindowMs })
    }
    probe.assertValid()
} catch (error) {
    console.log(JSON.stringify({ mode, check: stage, passed: false, ...safeFailure(error) }))
    process.exitCode = 1
} finally {
    let lockFailed = false
    try {
        probe?.cancelDelays()
        const quiescent = await finalizeOwned({
            writers: [driver && ["client_cleanup", () => driver.close()]],
            checks: [
                client && [
                    "client_cleanup",
                    () => {
                        assert.equal(client.state, "Closed")
                        probe?.verifySocketsClosed()
                        report("client_cleanup", { clientClosed: true, socketsClosed: true, listenersReleased: true })
                    },
                ],
                !client && probe && ["socket_verification", () => probe.verifySocketsClosed()],
            ],
            lock,
            watchdog,
            onFailure: (finalizer) => {
                if (finalizer === "sandbox_lock") {
                    lockFailed = true
                    console.log(JSON.stringify({ mode, check: "sandbox_lock_cleanup", passed: false }))
                } else {
                    console.log(JSON.stringify({ mode, check: finalizer, passed: false, category: "cleanup" }))
                }
                process.exitCode = 1
            },
        })
        if (lock !== undefined) {
            if (quiescent && !lockFailed) report("sandbox_lock_released", { lockVerified: true })
            else if (!quiescent)
                console.log(
                    JSON.stringify({
                        mode,
                        check: "sandbox_lock_retained",
                        passed: false,
                        reason: "cleanup_unverified",
                    }),
                )
        }
    } finally {
        probe?.restore()
        if (connectionDiagnostics) {
            console.log(JSON.stringify({ mode, check: "gateway_diagnostics", ...connectionDiagnostics.snapshot() }))
            connectionDiagnostics.restore()
        }
    }
}
