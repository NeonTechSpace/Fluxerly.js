// Two-shard connection, a selected member stream, interruption and recovery of this process's own socket for the
// shard that owns the sandbox guild, a count request routed to that shard, and cancellation of a partially ready
// startup.
// Creates no journal and no remote resources, and changes no server content
import assert from "node:assert/strict"
import { setTimeout as sleep } from "node:timers/promises"
import { Cause, Effect, Exit, Scope, Stream } from "effect"
import WebSocket from "ws"
import { acquireLock, finalizeOwned, loadSandboxEnvironment, sandboxBotId } from "./support/harness.js"
import { createFailureClassifier, createOutcomeReporter } from "./support/reporting.js"
import { fromExit, settle as value } from "./support/results.js"
import { createMemberRequestPacing } from "./support/member-request-pacing.js"
import { readSandbox } from "./support/sandbox-api.js"
import { waitForPartialStartup } from "./support/startup.js"
import { harnessWatchdogMs, pacedDeadlineMs } from "./support/watchdogs.js"

const mode = process.argv[2]
const totalShards = 2
const report = createOutcomeReporter({ mode })
// Keeps this check and others that request members within Fluxer's member request limit, which drops an extra request
// without a reply
const reserveMemberRequest = createMemberRequestPacing()
let stage = "configuration"
let lock
let client
let scope
let probe
let token
let guildId
let botId

// Cache lookups return the guild or undefined directly in the default API and as a never-failing Effect natively
function cachedGuild() {
    return mode === "default" ? client.guilds.get(guildId) : Effect.runPromise(client.guilds.get(guildId))
}

const api = (path) => readSandbox(path, token, { exact: true })

const safeFailure = createFailureClassifier({
    tags: [
        "ConfigurationError",
        "ConnectionError",
        "ConnectionTimeoutError",
        "ShardConnectionError",
        "MemberChunkError",
        "ClientClosedError",
        "TestInterrupted",
    ],
})

function shardForGuild(id) {
    return Number((BigInt(id) >> 22n) % BigInt(totalShards))
}

function stateForShard(shardId) {
    const state = client.shards.find((shard) => shard.shardId === shardId)
    assert.ok(state)
    return state.state
}

async function waitFor(predicate, timeoutMs, pollMs = 25) {
    const deadline = performance.now() + timeoutMs
    while (!predicate()) {
        assert.ok(performance.now() < deadline)
        await sleep(pollMs)
    }
}

function observeGateway() {
    const emitDescriptor = Object.getOwnPropertyDescriptor(WebSocket.prototype, "emit")
    const sendDescriptor = Object.getOwnPropertyDescriptor(WebSocket.prototype, "send")
    const originalEmit = WebSocket.prototype.emit
    const originalSend = WebSocket.prototype.send
    const sockets = new Map()
    let invalid = false

    const ensureTracked = (socket) => {
        let entry = sockets.get(socket)
        if (!entry) {
            entry = { shardId: undefined, identifies: 0, resumes: 0 }
            sockets.set(socket, entry)
        }
        return entry
    }

    const track = (socket, data) => {
        let frame
        try {
            frame = JSON.parse(data.toString())
        } catch {
            return
        }
        if (frame?.d?.token !== token) return

        const url = new URL(socket.url)
        assert.equal(url.protocol, "wss:")
        assert.equal(url.host, "gateway.fluxer.com")
        assert.deepEqual(Object.keys(frame).sort(), ["d", "op"])

        if (frame.op === 2) {
            assert.deepEqual(Object.keys(frame.d).sort(), ["flags", "properties", "shard", "token"])
            assert.equal(frame.d.flags, 16)
            assert.equal(typeof frame.d.properties, "object")
            assert.ok(Array.isArray(frame.d.shard))
            assert.equal(frame.d.shard.length, 2)
            const [shardId, shardTotal] = frame.d.shard
            assert.ok(Number.isSafeInteger(shardId) && shardId >= 0 && shardId < totalShards)
            assert.equal(shardTotal, totalShards)
            const entry = ensureTracked(socket)
            assert.equal(entry.identifies, 0)
            assert.equal(entry.resumes, 0)
            entry.shardId = shardId
            entry.identifies = 1
        } else if (frame.op === 6) {
            assert.deepEqual(Object.keys(frame.d).sort(), ["seq", "session_id", "token"])
            assert.equal(typeof frame.d.session_id, "string")
            assert.ok(Number.isSafeInteger(frame.d.seq) && frame.d.seq >= 0)
            const entry = ensureTracked(socket)
            entry.resumes++
        } else throw Error("Unexpected authenticated gateway command")
    }

    WebSocket.prototype.emit = function (event, ...args) {
        if (["open", "message", "error", "close"].includes(event)) ensureTracked(this)
        return Reflect.apply(originalEmit, this, [event, ...args])
    }

    WebSocket.prototype.send = function (data, ...args) {
        ensureTracked(this)
        try {
            track(this, data)
        } catch {
            invalid = true
        }
        return Reflect.apply(originalSend, this, [data, ...args])
    }

    const identified = () =>
        [...sockets.entries()]
            .filter(([, entry]) => entry.identifies === 1)
            .map(([socket, entry]) => ({ socket, shardId: entry.shardId }))

    return {
        assertValid() {
            assert.ok(!invalid)
        },
        initialShards() {
            assert.ok(!invalid)
            const entries = identified()
            assert.equal(entries.length, totalShards)
            return entries.map((entry) => entry.shardId).sort((left, right) => left - right)
        },
        identifyCount() {
            assert.ok(!invalid)
            return identified().length
        },
        socketForShard(shardId) {
            assert.ok(!invalid)
            const entries = identified().filter((entry) => entry.shardId === shardId)
            assert.equal(entries.length, 1)
            return entries[0].socket
        },
        recoveryBaseline() {
            assert.ok(!invalid)
            return {
                identifies: [...sockets.values()].reduce((total, entry) => total + entry.identifies, 0),
                resumes: [...sockets.values()].reduce((total, entry) => total + entry.resumes, 0),
            }
        },
        recoverySince(baseline) {
            assert.ok(!invalid)
            const identifies = [...sockets.values()].reduce((total, entry) => total + entry.identifies, 0)
            const resumes = [...sockets.values()].reduce((total, entry) => total + entry.resumes, 0)
            return { resumed: resumes > baseline.resumes, reidentified: identifies > baseline.identifies }
        },
        verifySocketsClosed() {
            assert.ok([...sockets.keys()].every((socket) => socket.readyState === WebSocket.CLOSED))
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

async function selectedMemberStream() {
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

async function createDriver(sdk, options) {
    if (mode === "default") {
        client = sdk.createClient(options)
        return {
            connect: (signal) => client.connect(signal ? { signal } : undefined),
            close: () => value(client.shutdown()),
        }
    }

    scope = Scope.makeUnsafe()
    try {
        client = await value(sdk.createClient(options).pipe(Scope.provide(scope)))
    } catch (error) {
        const currentScope = scope
        scope = undefined
        await Effect.runPromise(Scope.close(currentScope, Exit.void))
        throw error
    }
    return {
        connect: () => client.connect(),
        async close() {
            try {
                if (client.state !== "Closed") await value(client.shutdown())
            } finally {
                if (scope) {
                    const currentScope = scope
                    scope = undefined
                    await Effect.runPromise(Scope.close(currentScope, Exit.void))
                }
            }
        },
    }
}

const watchdog = setTimeout(() => {
    report(stage, false, { category: "process_timeout", lockRetained: lock !== undefined })
    process.exit(1)
}, harnessWatchdogMs()).unref()

let driver
try {
    assert.ok(mode === "default" || mode === "effect")
    assert.equal(process.argv.length, 3)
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
    report(stage, true, { clientSecretUsed: false, serverMutations: false })

    probe = observeGateway()
    const sdk = await import(mode === "default" ? "@neontechspace/fluxerly" : "@neontechspace/fluxerly/effect")
    driver = await createDriver(sdk, {
        token,
        // Startup includes the client's discovery and its paced slot
        connection: { startupTimeoutMs: pacedDeadlineMs(45_000, 1, { clients: 1 }), maxStartupAttempts: 3 },
        sharding: { totalShards },
    })
    assert.equal(client.state, "Disconnected")

    stage = "two_shard_connection"
    await value(driver.connect())
    assert.equal(client.state, "Connected")
    assert.ok(Object.isFrozen(client.shards))
    assert.deepEqual(
        client.shards.map((shard) => shard.shardId).sort((left, right) => left - right),
        [0, 1],
    )
    assert.ok(client.shards.every((shard) => Object.isFrozen(shard) && shard.state === "Connected"))
    assert.deepEqual(probe.initialShards(), [0, 1])
    report(stage, true, { publicShardsConnected: true })

    const targetShard = shardForGuild(guildId)
    const otherShard = [0, 1].find((shard) => shard !== targetShard)
    assert.ok(otherShard !== undefined)
    assert.equal(stateForShard(targetShard), "Connected")
    assert.equal(stateForShard(otherShard), "Connected")

    stage = "selected_member_stream"
    await selectedMemberStream()
    report(stage, true, { selectedBotOnly: true })

    stage = "target_shard_interruption"
    const baseline = probe.recoveryBaseline()
    const targetSocket = probe.socketForShard(targetShard)
    assert.equal(targetSocket.readyState, WebSocket.OPEN)
    // Terminate only this process's authenticated socket for the shard that owns the verified sandbox guild
    targetSocket.terminate()
    let targetRecoveringObserved = false
    await waitFor(() => {
        targetRecoveringObserved ||= stateForShard(targetShard) === "Recovering"
        assert.equal(stateForShard(otherShard), "Connected")
        const recovery = probe.recoverySince(baseline)
        return recovery.resumed || recovery.reidentified
    }, 45_000)
    report(stage, true, { otherShardHealthy: true, targetRecoveryStateObserved: targetRecoveringObserved })

    stage = "target_shard_recovery"
    await waitFor(() => {
        assert.equal(stateForShard(otherShard), "Connected")
        return client.state === "Connected" && stateForShard(targetShard) === "Connected"
    }, 45_000)
    const recovery = probe.recoverySince(baseline)
    assert.ok(recovery.resumed || recovery.reidentified)
    report(stage, true, { resumeObserved: recovery.resumed, reidentifyObserved: recovery.reidentified })

    stage = "recovered_member_stream"
    await selectedMemberStream()
    report(stage, true, { selectedBotOnly: true })

    stage = "count_request_owner"
    // Read-only count request that the SDK must route to the shard owning the sandbox guild
    const counted = await value(client.guilds.fetchCounts([guildId], { timeoutMs: 10_000 }))
    assert.ok(Object.isFrozen(counted) && Object.isFrozen(counted.counts))
    assert.equal(counted.counts.length, 1)
    assert.ok(Object.isFrozen(counted.counts[0]))
    assert.equal(counted.counts[0].guildId, guildId)
    for (const count of [counted.counts[0].memberCount, counted.counts[0].onlineCount])
        assert.ok(Number.isSafeInteger(count) && count >= 0)
    assert.deepEqual(counted.omittedGuildIds, [])
    report(stage, true, { ownerShardId: targetShard, counts: 1, omitted: 0 })

    stage = "first_client_cleanup"
    await driver.close()
    assert.equal(client.state, "Closed")
    probe.assertValid()
    probe.verifySocketsClosed()
    report(stage, true, { clientClosed: true, socketsClosed: true })
    probe.restore()
    probe = undefined
    driver = undefined
    client = undefined

    stage = "partial_startup_cancellation"
    probe = observeGateway()
    // The shard that asks first may Identify, and the other shard's permit stays pending until cancellation, so the
    // partial state does not depend on how fast Fluxer answers the first Identify
    let firstShard, heldPermit
    const identify = {
        permit(shardId, _total, signal) {
            firstShard ??= shardId
            if (shardId === firstShard) return Promise.resolve()
            heldPermit = signal
            return new Promise((_resolve, reject) =>
                signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
            )
        },
    }
    // Startup includes the second client's discovery and its paced slot
    const startupTimeoutMs = pacedDeadlineMs(45_000, 1, { clients: 1 })
    driver = await createDriver(sdk, {
        token,
        cache: { guilds: true },
        connection: { startupTimeoutMs, maxStartupAttempts: 3 },
        sharding: { totalShards, shardIds: [targetShard, otherShard], identify },
    })
    const controller = new AbortController()
    const pending =
        mode === "default"
            ? driver.connect(controller.signal)
            : Effect.runPromiseExit(driver.connect(), { signal: controller.signal })
    try {
        await waitForPartialStartup(
            pending.then((outcome) => (mode === "default" ? value(outcome) : fromExit(outcome))),
            () => {
                const partialReady = client.shards.some((shard) => shard.state === "Connected")
                const stillStarting =
                    client.state === "Connecting" && client.shards.some((shard) => shard.state === "Connecting")
                return heldPermit !== undefined && probe.identifyCount() === 1 && partialReady && stillStarting
            },
        )
        const cachedBeforeCancellation = await cachedGuild()
        controller.abort()
        if (mode === "default") {
            const result = await pending
            assert.ok(result.isErr())
            assert.equal(result.error._tag, "CancelledError")
        } else {
            const exit = await pending
            assert.ok(Exit.isFailure(exit))
            assert.ok(Cause.hasInterruptsOnly(exit.cause))
        }
        await waitFor(() => client.state === "Disconnected", 5_000)
        assert.ok(client.shards.every((shard) => shard.state === "Disconnected"))
        const cachedAfterCancellation = await cachedGuild()
        assert.equal(cachedAfterCancellation, undefined)
        probe.assertValid()
        probe.verifySocketsClosed()
        // The coordinator contract promises that cancellation aborts the permit the second shard still waits for
        assert.equal(heldPermit.aborted, true)
        report(stage, true, {
            partialReadyObserved: true,
            aggregateConnectingObserved: true,
            heldPermitAborted: true,
            reusableDisconnected: true,
            socketsClosed: true,
            cacheSnapshotObserved: cachedBeforeCancellation !== undefined,
            preGapSnapshotCleared: cachedBeforeCancellation === undefined ? null : true,
        })
    } finally {
        controller.abort()
        await pending
    }
} catch (error) {
    report(stage, false, safeFailure(error))
    process.exitCode = 1
} finally {
    let lockFailed = false
    try {
        const quiescent = await finalizeOwned({
            writers: [
                driver
                    ? ["client_cleanup", () => driver.close()]
                    : scope && [
                          "client_cleanup",
                          async () => {
                              const currentScope = scope
                              scope = undefined
                              await Effect.runPromise(Scope.close(currentScope, Exit.void))
                          },
                      ],
            ],
            checks: [
                client && [
                    "client_cleanup",
                    () => {
                        assert.equal(client.state, "Closed")
                        probe?.verifySocketsClosed()
                        report("client_cleanup", true, { clientClosed: true, socketsClosed: true })
                    },
                ],
                !client && probe && ["socket_verification", () => probe.verifySocketsClosed()],
            ],
            lock,
            watchdog,
            onFailure: (finalizer) => {
                if (finalizer === "sandbox_lock") {
                    lockFailed = true
                    report("sandbox_lock_cleanup", false, { lockVerified: false })
                } else {
                    report(finalizer, false)
                }
                process.exitCode = 1
            },
        })
        if (lock !== undefined) {
            if (quiescent && !lockFailed) report("sandbox_lock_released", true, { lockVerified: true })
            else if (!quiescent) report("sandbox_lock_retained", false, { reason: "cleanup_unverified" })
        }
    } finally {
        probe?.restore()
    }
}
