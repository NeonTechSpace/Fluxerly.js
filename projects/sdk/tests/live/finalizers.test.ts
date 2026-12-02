import { spawnSync } from "node:child_process"
import {
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { Cause, Effect, Exit, Scope } from "effect"
import { afterEach, expect, test, vi } from "vitest"
import { copyHarnessSupport, lockFiles } from "./support/fixture-root.js"
import { acquireLock, finalizeOwned, shutdownDefaultClient } from "./support/harness.js"
import { closeScenarioScope } from "./support/scenario-scope.js"

const parent = realpathSync(tmpdir())
const roots: string[] = []
const timers: ReturnType<typeof setTimeout>[] = []

afterEach(() => {
    vi.restoreAllMocks()
    for (const timer of timers.splice(0)) clearTimeout(timer)
    for (const root of roots.splice(0)) {
        const target = realpathSync(root)
        expect(dirname(target)).toBe(parent)
        expect(resolve(target)).toBe(resolve(root))
        rmSync(target, { recursive: true })
    }
})

function fixture() {
    const root = mkdtempSync(join(parent, "fluxerly-live-finalizers-"))
    roots.push(root)
    const lockPath = join(root, ".env.test.local.lock")
    const watchdog = setTimeout(() => undefined, 60_000)
    timers.push(watchdog)
    const cleared = vi.spyOn(globalThis, "clearTimeout")
    const events: string[] = []
    const failures: string[] = []
    const step =
        (name: string, fails = false) =>
        async () => {
            events.push(name)
            if (fails) throw Error("fixture-private-finalizer-detail")
        }
    return {
        lock: acquireLock({ path: lockPath, check: { lockClass: "shared-state", key: "fixture" } }),
        lockPath,
        watchdog,
        events,
        failures,
        step,
        onFailure: (finalizer: string) => failures.push(finalizer),
        watchdogCleared: () => cleared.mock.calls.some(([timer]) => timer === watchdog),
    }
}

test("every owned writer closes after another fails, and an unproven run keeps its lock, journal and deadline", async () => {
    const run = fixture()
    const quiescent = await finalizeOwned({
        writers: [
            ["webhook_client_shutdown", run.step("webhook_client_shutdown", true)],
            ["client_shutdown", run.step("client_shutdown")],
            ["scope_close", run.step("scope_close")],
        ],
        checks: [["client_state", run.step("client_state")]],
        cleanup: run.step("remote_cleanup"),
        lock: run.lock,
        watchdog: run.watchdog,
        onFailure: run.onFailure,
    })
    expect(quiescent).toBe(false)
    expect(run.events).toEqual(["webhook_client_shutdown", "client_shutdown", "scope_close"])
    expect(run.failures).toEqual(["webhook_client_shutdown"])
    expect(run.lock.held).toBe(true)
    expect(readFileSync(run.lockPath, "utf8")).toBe(String(process.pid))
    expect(run.watchdogCleared()).toBe(false)
    expect(run.lock.release()).toBe(true)
})

test("a quiescent run checks, cleans up, then releases the lock and clears its deadline", async () => {
    const run = fixture()
    const quiescent = await finalizeOwned({
        writers: [
            ["client_shutdown", run.step("client_shutdown")],
            ["scope_close", run.step("scope_close")],
        ],
        checks: [["client_state", run.step("client_state")]],
        cleanup: async () => {
            expect(run.lock.held).toBe(true)
            await run.step("remote_cleanup")()
        },
        lock: run.lock,
        watchdog: run.watchdog,
        onFailure: run.onFailure,
    })
    expect(quiescent).toBe(true)
    expect(run.events).toEqual(["client_shutdown", "scope_close", "client_state", "remote_cleanup"])
    expect(run.failures).toEqual([])
    expect(existsSync(run.lockPath)).toBe(false)
    expect(run.watchdogCleared()).toBe(true)
})

test("a failed post-close check stops later checks and keeps the lock", async () => {
    const run = fixture()
    const quiescent = await finalizeOwned({
        writers: [["client_shutdown", run.step("client_shutdown")]],
        checks: [
            ["socket_verification", run.step("socket_verification", true)],
            ["client_state", run.step("client_state")],
        ],
        cleanup: run.step("remote_cleanup"),
        lock: run.lock,
        watchdog: run.watchdog,
        onFailure: run.onFailure,
    })
    expect(quiescent).toBe(false)
    expect(run.events).toEqual(["client_shutdown", "socket_verification"])
    expect(run.failures).toEqual(["socket_verification"])
    expect(run.lock.held).toBe(true)
    expect(run.watchdogCleared()).toBe(false)
    expect(run.lock.release()).toBe(true)
})

test("a failed remote cleanup keeps its journal but releases the lock once no writer remains", async () => {
    const run = fixture()
    const quiescent = await finalizeOwned({
        writers: [["client_shutdown", run.step("client_shutdown")]],
        cleanup: run.step("remote_cleanup", true),
        lock: run.lock,
        watchdog: run.watchdog,
        onFailure: run.onFailure,
    })
    expect(quiescent).toBe(true)
    expect(run.failures).toEqual(["cleanup"])
    expect(existsSync(run.lockPath)).toBe(false)
    expect(run.watchdogCleared()).toBe(true)
})

test("preflight finalization with no acquired owners releases the lock", async () => {
    const run = fixture()
    const supervisor = undefined
    expect(
        await finalizeOwned({
            writers: [supervisor && ["supervisor_shutdown", run.step("supervisor_shutdown")], false, null],
            lock: run.lock,
            watchdog: run.watchdog,
            onFailure: run.onFailure,
        }),
    ).toBe(true)
    expect(run.events).toEqual([])
    expect(existsSync(run.lockPath)).toBe(false)
})

test("a lock that another run replaced is reported and kept", async () => {
    const run = fixture()
    writeFileSync(run.lockPath, "another-run")
    await finalizeOwned({ writers: [], lock: run.lock, onFailure: run.onFailure })
    expect(run.failures).toEqual(["sandbox_lock"])
    expect(readFileSync(run.lockPath, "utf8")).toBe("another-run")
})

test.each([
    ["an Err result", async () => ({ isOk: () => false })],
    ["a rejection", async () => Promise.reject(Error("fixture-private-finalizer-detail"))],
])("default client shutdown with %s is unproven but still closes the state observer", async (_name, shutdown) => {
    let observerClosed = false
    expect(await shutdownDefaultClient({ shutdown }, () => (observerClosed = true))).toBe(false)
    expect(observerClosed).toBe(true)
})

test("a successful default client shutdown is proven", async () => {
    expect(await shutdownDefaultClient({ shutdown: async () => ({ isOk: () => true }) })).toBe(true)
})

async function scopeClosingWith(failure: boolean) {
    const scope = Scope.makeUnsafe()
    const closedWith: Exit.Exit<unknown, unknown>[] = []
    await Effect.runPromise(
        Effect.addFinalizer((exit) =>
            Effect.suspend(() => {
                closedWith.push(exit)
                return failure ? Effect.die("fixture scope defect") : Effect.void
            }),
        ).pipe(Effect.provideService(Scope.Scope, scope)),
    )
    return { scope, closedWith }
}

test("a native scope-close failure replaces a successful scenario exit", async () => {
    const { scope, closedWith } = await scopeClosingWith(true)
    const closed = await closeScenarioScope(scope, Exit.void)
    expect(closedWith).toEqual([Exit.void])
    expect(closed.closed).toBe(false)
    expect(Exit.isFailure(closed.exit) && Cause.hasDies(closed.exit.cause)).toBe(true)
})

test("a native scenario failure is kept after a successful scope close", async () => {
    const { scope, closedWith } = await scopeClosingWith(false)
    const scenario = Exit.fail("fixture scenario failure")
    const closed = await closeScenarioScope(scope, scenario)
    expect(closedWith).toEqual([scenario])
    expect(closed).toEqual({ exit: scenario, closed: true })
})

test("a native scope-close failure preserves the scenario failure alongside it", async () => {
    const { scope } = await scopeClosingWith(true)
    const closed = await closeScenarioScope(scope, Exit.fail("fixture scenario failure"))
    expect(closed.closed).toBe(false)
    expect(Exit.isFailure(closed.exit)).toBe(true)
    if (Exit.isFailure(closed.exit)) {
        expect(Cause.hasFails(closed.exit.cause)).toBe(true)
        expect(Cause.hasDies(closed.exit.cause)).toBe(true)
    }
})

/**
 * Builds an offline fixture root copying a real gateway-observing harness alongside fake `ws`, fake
 * `@neontechspace/fluxerly`, and an in-memory `fetch` preload so no live network traffic can occur
 */
function runOfflineGatewayHarness(
    harness: "sharding.js" | "presence.js" | "recovery-window.js" | "member-chunks.js",
    scenario: { readonly closeSocketsOnShutdown: boolean; readonly triggerProtocolErrorBeforeTrack: boolean },
) {
    const root = mkdtempSync(join(parent, "fluxerly-live-gateway-finalizer-"))
    roots.push(root)
    copyHarnessSupport(root)
    copyFileSync(new URL(`./${harness}`, import.meta.url), join(root, "tests/live", harness))
    writeFileSync(
        join(root, ".env.test.local"),
        [
            "FLUXER_TEST_BOT_TOKEN=111111111111111111.synthetic.token",
            "FLUXER_TEST_GUILD_ID=222222222222222222",
            "FLUXER_TEST_APPLICATION_ID=111111111111111111",
        ].join("\n"),
    )

    mkdirSync(join(root, "node_modules/ws"), { recursive: true })
    writeFileSync(
        join(root, "node_modules/ws/package.json"),
        JSON.stringify({ name: "ws", type: "module", exports: "./index.js" }),
    )
    writeFileSync(
        join(root, "node_modules/ws/index.js"),
        `
        import { EventEmitter } from "node:events"
        export default class FakeWebSocket extends EventEmitter {
            static OPEN = 1
            static CLOSED = 3
            constructor(url) {
                super()
                this.url = url
                this.readyState = FakeWebSocket.OPEN
            }
            send() {}
            close() {
                this.readyState = FakeWebSocket.CLOSED
                this.removeAllListeners()
            }
            terminate() {
                this.close()
            }
        }
        `,
    )

    mkdirSync(join(root, "node_modules/@neontechspace/fluxerly"), { recursive: true })
    writeFileSync(
        join(root, "node_modules/@neontechspace/fluxerly/package.json"),
        JSON.stringify({ name: "@neontechspace/fluxerly", type: "module", exports: "./index.js" }),
    )
    writeFileSync(
        join(root, "node_modules/@neontechspace/fluxerly/index.js"),
        `
        import WebSocket from "ws"
        const closeOnShutdown = ${JSON.stringify(scenario.closeSocketsOnShutdown)}
        const badUrl = ${JSON.stringify(scenario.triggerProtocolErrorBeforeTrack)}
        export function createClient({ token }) {
            const opened = []
            const client = {
                state: "Disconnected",
                shards: [
                    Object.freeze({ shardId: 0, state: "Connected" }),
                    Object.freeze({ shardId: 1, state: "Connected" }),
                ],
                on() {},
                presence: { setMembers: () => ({ isErr: () => false, value: undefined }) },
                async connect() {
                    // Use an unexpected host or malformed command to trigger the harness's protocol assertion
                    const url = badUrl ? "ws://unexpected.example.invalid" : "wss://gateway.fluxer.com"
                    const socket = new WebSocket(url)
                    opened.push(socket)
                    socket.on("message", () => {})
                    socket.emit("open")
                    socket.send(JSON.stringify({ op: 99, d: { token } }))
                    if (!badUrl) socket.send("not-json")
                    client.state = "Connected"
                    return { isErr: () => false, value: undefined }
                },
                async shutdown() {
                    client.state = "Closed"
                    if (closeOnShutdown) {
                        for (const socket of opened) socket.close()
                    }
                    return { isErr: () => false, value: undefined }
                },
            }
            return client
        }
        `,
    )

    symlinkSync(
        fileURLToPath(new URL("../../node_modules/effect", import.meta.url)),
        join(root, "node_modules/effect"),
        "junction",
    )

    const preloadPath = join(root, "offline-fetch.mjs")
    writeFileSync(
        preloadPath,
        `
        const guildId = "222222222222222222"
        const appId = "111111111111111111"
        const botId = "333333333333333333"
        const targetId = "444444444444444444"
        globalThis.fetch = async (input) => {
            const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url)
            if (url.pathname === "/api/v1/oauth2/applications/@me" || url.pathname === "/api/v1/applications/@me")
                return Response.json({ id: appId, bot: { id: botId } })
            if (url.pathname === "/api/v1/users/@me")
                return Response.json({ id: botId, bot: true, username: "bot" })
            if (url.pathname === "/api/v1/guilds/" + guildId)
                return Response.json({ id: guildId, name: "sandbox" })
            if (url.pathname === "/api/v1/guilds/" + guildId + "/members/" + botId)
                return Response.json({ user: { id: botId, username: "bot", bot: true }, roles: [] })
            if (url.pathname === "/api/v1/guilds/" + guildId + "/members/" + targetId)
                return Response.json({ user: { id: targetId, username: "person", bot: false }, roles: [] })
            if (url.pathname === "/api/v1/guilds/" + guildId + "/members")
                return Response.json([{ user: { id: botId, username: "bot", bot: true }, roles: [] }])
            throw new Error("Unexpected offline fetch path: " + url.pathname)
        }
        `,
    )

    const env: NodeJS.ProcessEnv = {
        ...process.env,
        FLUXERLY_LIVE_PACE_MS: "1",
        ...(harness === "presence.js" ? { FLUXER_TEST_PRESENCE_USER_ID: "444444444444444444" } : {}),
    }
    const child = spawnSync(
        process.execPath,
        ["--import", pathToFileURL(preloadPath).href, join("tests/live", harness), "default"],
        {
            cwd: root,
            env,
            encoding: "utf8",
            timeout: 15_000,
            windowsHide: true,
        },
    )
    expect(child.error).toBeUndefined()
    expect(child.signal).toBeNull()
    return { status: child.status, locks: lockFiles(root), stdout: child.stdout, stderr: child.stderr }
}

test.each(["sharding.js", "presence.js", "recovery-window.js", "member-chunks.js"] as const)(
    "%s releases its lock on a protocol assertion failure when sockets close, and retains it when a socket stays open",
    (harness) => {
        // Protocol failure (wrong host / unexpected command) with closed sockets exits 1 AND releases the sandbox lock
        const released = runOfflineGatewayHarness(harness, {
            closeSocketsOnShutdown: true,
            triggerProtocolErrorBeforeTrack: true,
        })
        expect(released.status, `${harness} released: ${released.stdout}${released.stderr}`).toBe(1)
        expect(released.locks, `${harness} must release lock when sockets closed`).toEqual([])

        // Even when a protocol assertion fails on the socket's first event/send, the socket is already tracked so an
        // unclosed socket fails quiescence verification and retains the lock
        const retained = runOfflineGatewayHarness(harness, {
            closeSocketsOnShutdown: false,
            triggerProtocolErrorBeforeTrack: true,
        })
        expect(retained.status, `${harness} retained: ${retained.stdout}${retained.stderr}`).toBe(1)
        expect(retained.locks.length, `${harness} must retain lock when socket remains open`).toBe(1)
    },
)

test("run-all.js stops remaining checks and reports exclusiveLockRetained only when the exclusive lock remains", () => {
    const setupRunnerRoot = (lockFilename: string) => {
        const root = mkdtempSync(join(parent, "fluxerly-live-lock-stop-"))
        roots.push(root)
        mkdirSync(join(root, "tests/live"), { recursive: true })
        copyHarnessSupport(root)
        copyFileSync(new URL("./run-all.js", import.meta.url), join(root, "tests/live/run-all.js"))
        mkdirSync(join(root, "src"))
        writeFileSync(join(root, "src/index.ts"), "export const fixture = 1\n")
        writeFileSync(
            join(root, "tsconfig.json"),
            JSON.stringify({
                compilerOptions: {
                    target: "ES2024",
                    module: "NodeNext",
                    strict: true,
                    rootDir: "src",
                    outDir: "dist",
                    types: [],
                },
                include: ["src/**/*.ts"],
            }),
        )
        symlinkSync(
            fileURLToPath(new URL("../../node_modules", import.meta.url)),
            join(root, "node_modules"),
            "junction",
        )
        writeFileSync(
            join(root, "package.json"),
            JSON.stringify({
                type: "module",
                scripts: {
                    build: "node --eval 0",
                    // sharding is shared-state (runs first in exclusive phase), webhooks is test-owned (runs second)
                    "test:live:first": "pnpm run build && node tests/live/sharding.js default",
                    "test:live:second": "pnpm run build && node tests/live/webhooks.js default",
                },
            }),
        )
        writeFileSync(
            join(root, "tests/live/sharding.js"),
            `
            import { writeFileSync } from "node:fs"
            import { stateRoot } from "./support/state-root.js"
            writeFileSync(new URL(${JSON.stringify(lockFilename)}, stateRoot), String(process.pid))
            console.log(JSON.stringify({ mode: "default", check: "retained_lock", passed: false }))
            process.exitCode = 1
            `,
        )
        writeFileSync(
            join(root, "tests/live/webhooks.js"),
            `
            import { appendFileSync } from "node:fs"
            import { stateRoot } from "./support/state-root.js"
            appendFileSync(new URL("second-ran.log", stateRoot), "ran\\n")
            console.log(JSON.stringify({ mode: "default", check: "second", passed: true }))
            `,
        )
        return root
    }

    // 1. Exclusive lock (.env.test.local.lock) stops remaining checks and reports exclusiveLockRetained
    const exclusiveRoot = setupRunnerRoot(".env.test.local.lock")
    const exclusiveOut = join(exclusiveRoot, "out")
    const exclusiveChild = spawnSync(
        process.execPath,
        ["tests/live/run-all.js", "--concurrency", "1", "--out", exclusiveOut, "first", "second"],
        { cwd: exclusiveRoot, encoding: "utf8", timeout: 60_000, windowsHide: true },
    )
    expect(exclusiveChild.error).toBeUndefined()
    expect(exclusiveChild.status).toBe(1)
    const exclusiveSummary = readFileSync(join(exclusiveOut, "summary.txt"), "utf8")
    expect(exclusiveSummary).toContain("exclusiveLockRetained")
    expect(exclusiveSummary).toMatch(/^skipped +test-owned .* second$/m)
    expect(existsSync(join(exclusiveRoot, "second-ran.log"))).toBe(false)

    // 2. Shared lock (.env.test.local.lock.<key>) must NOT stop independent checks or report exclusiveLockRetained
    const sharedRoot = setupRunnerRoot(".env.test.local.lock.other-check")
    const sharedOut = join(sharedRoot, "out")
    const sharedChild = spawnSync(
        process.execPath,
        ["tests/live/run-all.js", "--concurrency", "1", "--out", sharedOut, "first", "second"],
        { cwd: sharedRoot, encoding: "utf8", timeout: 60_000, windowsHide: true },
    )
    expect(sharedChild.error).toBeUndefined()
    expect(sharedChild.status).toBe(1)
    const sharedSummary = readFileSync(join(sharedOut, "summary.txt"), "utf8")
    expect(sharedSummary).not.toContain("exclusiveLockRetained")
    expect(sharedSummary).toMatch(/^pass +test-owned .* second$/m)
    expect(existsSync(join(sharedRoot, "second-ran.log"))).toBe(true)
})
