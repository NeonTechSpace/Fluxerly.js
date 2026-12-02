// Member selection, presences and streamed failure/recovery for member chunk requests: overflow, a test-owned
// dropped reply, cancellation, one interruption of this process's own socket and client closure.
// Creates no journal and no remote resources, and changes no server content
import assert from "node:assert/strict"
import { setTimeout as sleep } from "node:timers/promises"
import { Effect, Exit, Scope, Stream } from "effect"
import WebSocket from "ws"
import { acquireLock, finalizeOwned, loadSandboxEnvironment, sandboxBotId } from "./support/harness.js"
import { createMemberRequestPacing, memberRequestMaxWaitMs } from "./support/member-request-pacing.js"
import { createFailureClassifier, createOutcomeReporter } from "./support/reporting.js"
import { fromExit, settle as value } from "./support/results.js"
import { createSandboxApi } from "./support/sandbox-api.js"
import { harnessWatchdogMs } from "./support/watchdogs.js"

const mode = process.argv[2]
const absentId = "9223372036854775807"
const report = createOutcomeReporter({ mode })
// Keeps both modes within Fluxer's member request limit, which drops an extra request without a reply
const reserveMemberRequest = createMemberRequestPacing()
let stage = "configuration"
let lock
let client
let scope
let watch
let token
let guildId
let botId

const outcome = (operation) =>
    operation.then(
        (value) => ({ ok: true, value }),
        (error) => ({ ok: false, error }),
    )
function expectFailure(result, reason, tag = "MemberChunkError") {
    assert.equal(result.ok, false)
    assert.equal(result.error?._tag, tag)
    if (reason !== undefined) assert.equal(result.error.reason, reason)
}
const sandboxApi = createSandboxApi({ fetch, token: () => token, accept: (response) => response.status === 200 })
const api = async (path) => (await sandboxApi("GET", path)).data
const safeFailure = createFailureClassifier({
    tags: ["MemberChunkError", "CancelledError", "ClientClosedError", "TestInterrupted"],
    reasons: ["input", "notConnected", "busy", "response", "overflow", "timeout", "connectionLost", "rateLimit"],
})

function observeGateway() {
    const emitDescriptor = Object.getOwnPropertyDescriptor(WebSocket.prototype, "emit")
    const sendDescriptor = Object.getOwnPropertyDescriptor(WebSocket.prototype, "send")
    const emit = WebSocket.prototype.emit
    const send = WebSocket.prototype.send
    const sockets = new Map()
    let sent = 0
    let dropping
    let dropped = false
    let problem = false
    let guildSeen = false
    const trackSocket = (socket) => {
        let entry = sockets.get(socket)
        if (!entry) {
            entry = { ready: 0, resumed: 0 }
            sockets.set(socket, entry)
            assert.ok(sockets.size <= 2)
            const url = new URL(socket.url)
            assert.equal(url.protocol, "wss:")
            assert.equal(url.host, "gateway.fluxer.com")
        }
        return entry
    }
    WebSocket.prototype.emit = function (event, ...args) {
        try {
            if (["open", "message", "error", "close"].includes(event)) {
                const entry = trackSocket(this)
                if (event === "message") {
                    const frame = JSON.parse(args[0].toString())
                    if (frame.op === 0 && frame.t === "READY") entry.ready++
                    if (frame.op === 0 && frame.t === "RESUMED") entry.resumed++
                    if (frame.op === 0 && frame.t === "GUILD_CREATE" && frame.d?.id === guildId && !frame.d.unavailable)
                        guildSeen = true
                    if (
                        frame.op === 0 &&
                        frame.t === "GUILD_MEMBERS_CHUNK" &&
                        dropping?.nonce !== undefined &&
                        frame.d?.nonce === dropping.nonce
                    ) {
                        dropped = true
                        dropping = undefined
                        return true
                    }
                }
            }
        } catch {
            problem = true
        }
        return Reflect.apply(emit, this, [event, ...args])
    }
    WebSocket.prototype.send = function (data, ...args) {
        try {
            trackSocket(this)
            const frame = JSON.parse(data.toString())
            if (frame.op === 8) {
                sent++
                if (dropping) {
                    assert.equal(dropping.nonce, undefined)
                    assert.match(frame.d?.nonce ?? "", /^[a-f0-9]{32}$/)
                    dropping.nonce = frame.d.nonce
                }
            }
        } catch {
            problem = true
        }
        return Reflect.apply(send, this, [data, ...args])
    }
    const waitFor = async (predicate, timeoutMs = 15_000) => {
        const deadline = performance.now() + timeoutMs
        while (!predicate()) {
            assert.ok(!problem && performance.now() < deadline)
            await sleep(20)
        }
        assert.ok(!problem)
    }
    return {
        count: () => sent,
        drop() {
            assert.equal(dropping, undefined)
            dropped = false
            dropping = {}
        },
        clearDrop() {
            dropping = undefined
        },
        // A paced request may wait for the member request window before it is sent
        waitForDropped: () => waitFor(() => dropped, 15_000 + memberRequestMaxWaitMs),
        ready: () => waitFor(() => client.state === "Connected" && guildSeen, 35_000),
        interrupt() {
            assert.ok(!problem)
            const active = [...sockets.keys()].filter((socket) => socket.readyState === WebSocket.OPEN)
            assert.equal(active.length, 1)
            active[0].terminate()
        },
        async recovered() {
            await waitFor(() => sockets.size === 2 && client.state === "Connected", 45_000)
            assert.equal([...sockets.values()][1].ready, 0)
            assert.ok([...sockets.values()][1].resumed >= 1)
        },
        assertValid() {
            assert.ok(!problem)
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

async function consume(query, options, signal) {
    await reserveMemberRequest()
    const batches = []
    const accept = (chunk) => {
        // The verified sandbox fits one provider batch. This harness never accumulates an arbitrary live guild roster
        assert.equal(chunk.guildId, guildId)
        assert.equal(chunk.count, 1)
        assert.equal(chunk.index, 0)
        assert.ok(chunk.members.length < 1_000 && batches.length === 0)
        assert.ok(Object.isFrozen(chunk) && Object.isFrozen(chunk.members))
        batches.push(chunk)
    }
    if (mode === "default") {
        for await (const result of client.members.iterateChunks(guildId, query, {
            ...options,
            ...(signal ? { signal } : {}),
        })) {
            if (result.isErr()) throw result.error
            accept(result.value)
        }
    } else
        fromExit(
            await Effect.runPromiseExit(
                client.members
                    .iterateChunks(guildId, query, options)
                    .pipe(Stream.runForEach((chunk) => Effect.sync(() => accept(chunk)))),
                signal ? { signal } : undefined,
            ),
        )
    assert.equal(batches.length, 1)
    return batches[0]
}

const watchdog = setTimeout(() => {
    report(stage, false, { code: "process_timeout", lockRetained: lock !== undefined })
    process.exit(1)
}, harnessWatchdogMs()).unref()
try {
    assert.ok(mode === "default" || mode === "effect")
    assert.equal(process.argv.length, 3)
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
    const baseline = await api(`/guilds/${guildId}/members?limit=1000`)
    assert.ok(Array.isArray(baseline) && baseline.length > 0 && baseline.length < 1_000)
    report(stage, true, { serverMutations: false })
    const sdk = await import(mode === "default" ? "@neontechspace/fluxerly" : "@neontechspace/fluxerly/effect")
    if (mode === "default") client = sdk.createClient({ token })
    else {
        scope = Scope.makeUnsafe()
        client = await value(sdk.createClient({ token }).pipe(Scope.provide(scope)))
    }
    watch = observeGateway()
    await value(client.connect())
    await watch.ready()

    stage = "selected_members_and_presences"
    const selected = await consume({ userIds: [botId, absentId], presences: true })
    assert.deepEqual(
        selected.members.map((member) => member.userId),
        [botId],
    )
    assert.equal(selected.members[0].username, botMember.user.username)
    assert.deepEqual([...selected.members[0].roleIds].sort(), [...botMember.roles].sort())
    assert.deepEqual(selected.omittedUserIds, [absentId])
    assert.ok(
        Array.isArray(selected.presences) &&
            selected.presences.every((presence) => presence.userId === botId && presence.guildId === guildId),
    )
    report(stage, true, { visiblePresenceObserved: selected.presences.length > 0 })

    stage = "member_prefix_query"
    const name = botMember.nick ?? botMember.user.global_name ?? botMember.user.username
    assert.ok(typeof name === "string" && name.length > 0)
    const searched = await consume({ query: name, limit: 100 })
    assert.ok(searched.members.some((member) => member.userId === botId))
    assert.equal(searched.presences, undefined)
    report(stage)

    stage = "frame_above_4096_bytes"
    // Fluxer instances older than October 2026 close a frame above 4,096 bytes with 4002, which would end this connection
    const largeQuery = `${name}${"\u4e2d".repeat(1_700)}`
    assert.ok(Buffer.byteLength(largeQuery) > 4_096 && largeQuery.length <= 4_096)
    let before = watch.count()
    const large = await consume({ query: largeQuery, limit: 1 })
    assert.equal(large.members.length, 0)
    assert.equal(watch.count(), before + 1)
    assert.equal(client.state, "Connected")
    report(stage, true, { queryBytes: Buffer.byteLength(largeQuery) })

    stage = "full_list_readback"
    let full
    for (let attempt = 0; attempt < 2; attempt++) {
        const result = await outcome(consume({ all: true, presences: true }))
        if (result.ok) {
            full = result.value
            break
        }
        expectFailure(result, "rateLimit")
        assert.ok(
            attempt === 0 &&
                Number.isSafeInteger(result.error.retryAfterMs) &&
                result.error.retryAfterMs > 0 &&
                result.error.retryAfterMs <= 30_000,
        )
        // Explicit harness retry of one confirmed full-list rejection, never an SDK retry or a replay of an uncertain request
        await sleep(result.error.retryAfterMs + 100)
    }
    assert.ok(full)
    assert.deepEqual(
        full.members.map((member) => member.userId).sort(),
        baseline.map((member) => member.user.id).sort(),
    )
    report(stage, true, { visiblePresenceObserved: full.presences.length > 0, multiBatchLive: false })

    stage = "repeated_full_list_request"
    before = watch.count()
    const limited = await outcome(consume({ all: true }))
    if (limited.ok) {
        // Hosting can disable gateway rate limits. Acceptance cannot verify the confirmed-rejection path
        assert.deepEqual(
            limited.value.members.map((member) => member.userId).sort(),
            baseline.map((member) => member.user.id).sort(),
        )
    } else {
        expectFailure(limited, "rateLimit")
        assert.ok(limited.error.retryAfterMs > 0 && limited.error.retryAfterMs <= 30_000)
    }
    assert.equal(watch.count(), before + 1)
    report(stage, true, { singleDispatch: true, confirmedRateLimitObserved: !limited.ok })

    stage = "single_batch_byte_overflow"
    before = watch.count()
    expectFailure(await outcome(consume({ userIds: [botId] }, { maxPendingBytes: 1 })), "overflow")
    assert.equal(watch.count(), before + 1)
    report(stage)

    stage = "dropped_response_timeout"
    before = watch.count()
    watch.drop()
    let pending = outcome(consume({ userIds: [botId] }, { timeoutMs: 5_000 }))
    await watch.waitForDropped()
    expectFailure(await pending, "timeout")
    watch.clearDrop()
    assert.equal(watch.count(), before + 1)
    report(stage, true, { singleDispatch: true })

    stage = "pending_cancellation"
    before = watch.count()
    watch.drop()
    const controller = new AbortController()
    pending = outcome(consume({ userIds: [botId] }, undefined, controller.signal))
    await watch.waitForDropped()
    controller.abort()
    expectFailure(await pending, undefined, mode === "default" ? "CancelledError" : "TestInterrupted")
    watch.clearDrop()
    assert.equal(watch.count(), before + 1)
    report(stage, true, { singleDispatch: true })

    stage = "connection_loss_and_resumed_request"
    before = watch.count()
    watch.drop()
    pending = outcome(consume({ userIds: [botId] }))
    await watch.waitForDropped()
    watch.interrupt()
    expectFailure(await pending, "connectionLost")
    watch.clearDrop()
    await watch.recovered()
    assert.equal(watch.count(), before + 1)
    assert.equal((await consume({ userIds: [botId] })).members[0].userId, botId)
    report(stage, true, { resumed: true, failedRequestNotResent: true })

    stage = "pending_client_closure"
    watch.drop()
    pending = outcome(consume({ userIds: [botId] }))
    await watch.waitForDropped()
    await value(client.shutdown())
    expectFailure(await pending, undefined, "ClientClosedError")
    assert.equal(client.state, "Closed")
    watch.assertValid()
    watch.verifySocketsClosed()
    report(stage, true, { socketsClosed: true })
} catch (error) {
    report(stage, false, safeFailure(error))
    process.exitCode = 1
} finally {
    // Keep the lock and deadline if a failed owned finalizer may have left a writer or socket alive
    try {
        await finalizeOwned({
            writers: [
                client && client.state !== "Closed" && ["client_shutdown", () => value(client.shutdown())],
                scope && ["scope_close", () => Effect.runPromise(Scope.close(scope, Exit.void))],
            ],
            checks: [["socket_verification", () => watch?.verifySocketsClosed()]],
            lock,
            watchdog,
            onFailure: (finalizer) => {
                report("client_cleanup", false, {
                    finalizer: finalizer === "sandbox_lock" ? "sandbox_lock_cleanup" : finalizer,
                    lockRetained: lock !== undefined,
                })
                process.exitCode = 1
            },
        })
    } finally {
        watch?.restore()
    }
}
