import { spawn } from "node:child_process"
import {
    copyFileSync,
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
import { fileURLToPath } from "node:url"
import { expect, test, vi } from "vitest"
import { copyHarnessSupport } from "./support/fixture-root.js"
import { jsonLines } from "./support/json-lines.js"
import { recoveredOnlyExitCode } from "./support/reporting.js"

const childTimeoutMs = 60_000
// Allow every sequential child its own limit, plus one child limit for fixture setup and cleanup
vi.setConfig({ testTimeout: (2 + 1) * childTimeoutMs })

const parent = realpathSync(tmpdir())
const sdkRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..")

function removeRoot(root: string): void {
    const target = realpathSync(root)
    expect(dirname(target)).toBe(parent)
    expect(resolve(target)).toBe(resolve(root))
    rmSync(target, { recursive: true })
}

interface ChildResult {
    readonly status: number | null
    readonly signal: NodeJS.Signals | null
    readonly stdout: string
    readonly stderr: string
    readonly error?: Error
}

function runNodeChild(root: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<ChildResult> {
    return new Promise((resolvePromise) => {
        const child = spawn(process.execPath, args, {
            cwd: root,
            env,
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
        })
        const stdoutChunks: Buffer[] = []
        const stderrChunks: Buffer[] = []
        let settled = false
        let timedOut = false
        const timer = setTimeout(() => {
            if (settled) return
            timedOut = true
            child.kill()
            setTimeout(() => {
                if (!settled) child.kill("SIGKILL")
            }, 5_000).unref()
        }, childTimeoutMs)
        const finish = (result: ChildResult) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            resolvePromise(result)
        }
        child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk))
        child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk))
        child.on("error", (error) => {
            finish({
                status: null,
                signal: null,
                stdout: Buffer.concat(stdoutChunks).toString("utf8"),
                stderr: Buffer.concat(stderrChunks).toString("utf8"),
                error,
            })
        })
        child.on("close", (status, signal) => {
            const stdout = Buffer.concat(stdoutChunks).toString("utf8")
            const stderr = Buffer.concat(stderrChunks).toString("utf8")
            if (timedOut) {
                finish({
                    status,
                    signal,
                    stdout,
                    stderr,
                    error: Object.assign(new Error(`Child process timed out after ${childTimeoutMs} ms`), {
                        code: "ETIMEDOUT",
                    }),
                })
                return
            }
            finish({ status, signal, stdout, stderr })
        })
    })
}

function fixture() {
    const root = mkdtempSync(join(parent, "fluxerly-users-live-"))
    mkdirSync(join(root, "tests/live"), { recursive: true })
    copyFileSync(join(sdkRoot, "tests/live/users.js"), join(root, "tests/live/users.mjs"))
    copyFileSync(join(sdkRoot, "tests/live/sdk.js"), join(root, "tests/live/sdk.mjs"))
    copyHarnessSupport(root)
    mkdirSync(join(root, "node_modules"))
    for (const dependency of ["effect", "ws"])
        symlinkSync(join(sdkRoot, "node_modules", dependency), join(root, "node_modules", dependency), "junction")
    writeFileSync(
        join(root, ".env.test.local"),
        [
            "FLUXER_TEST_GUILD_ID=100",
            "FLUXER_TEST_APPLICATION_ID=200",
            "FLUXER_TEST_BOT_TOKEN=fixture-not-a-credential",
            "FLUXER_TEST_DM_USER_ID=499",
            "FLUXER_TEST_GROUP_DM_ID=599",
            "FLUXER_TEST_GROUP_EXTRA_USER_ID=600",
        ].join("\n"),
    )
    writeFileSync(
        join(root, "trap.mjs"),
        'globalThis.fetch = () => { console.log("HTTP_ATTEMPT"); throw Error("Forbidden request") }',
    )
    return root
}

function run(
    root: string,
    script: "users.mjs" | "sdk.mjs",
    args: string[],
    environment: Record<string, string | undefined> = {},
) {
    const env = { ...process.env, ...environment }
    for (const name of ["FLUXER_TEST_DM_USER_ID", "FLUXER_TEST_GROUP_DM_ID", "FLUXER_TEST_GROUP_EXTRA_USER_ID"])
        if (!(name in environment)) delete env[name]
    return runNodeChild(root, ["--import", "./trap.mjs", `tests/live/${script}`, ...args], env)
}

function expectNoHttp(result: ChildResult) {
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(1)
    const output = result.stdout + result.stderr
    expect(output).not.toContain("HTTP_ATTEMPT")
    expect(output).not.toContain("fixture-not-a-credential")
    return output
}

const marker = `fluxerly-dm-${"a".repeat(32)}`

function recoveryFixture(journal: object, state: object) {
    const root = fixture()
    writeFileSync(join(root, ".env.test.users.local"), JSON.stringify(journal))
    writeFileSync(join(root, "state.json"), JSON.stringify({ requests: [], deleted: [], ...state }))
    writeFileSync(
        join(root, "trap.mjs"),
        `import { readFileSync, writeFileSync } from "node:fs"
const statePath = new URL("./state.json", import.meta.url)
const state = JSON.parse(readFileSync(statePath, "utf8"))
const reply = (status, data = null) =>
    new Response(data === null ? null : JSON.stringify(data), { status, headers: { "content-type": "application/json" } })
const privateChannels = () => (state.privateChannels ??= [{ id: "500", type: 1, recipients: [{ id: "400" }] }])
globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input))
    const method = init.method ?? "GET"
    state.requests.push(method + " " + url.pathname + url.search)
    // Hosted API paths start with /api/v1. Anything else matches no route below
    const parts = url.pathname.startsWith("/api/") ? url.pathname.slice("/api".length).split("/").filter(Boolean) : []
    const loseCloseResponse =
        state.loseCloseResponse === true && parts[0] === "v1" && parts[1] === "channels" && parts.length === 3 && method === "DELETE"
    if (state.failPrivateList === true && method === "GET" && url.pathname === "/api/v1/users/@me/channels") {
        writeFileSync(statePath, JSON.stringify(state))
        throw new TypeError("Test-owned private-list response loss")
    }
    let response
    if (method === "GET" && url.pathname === "/api/v1/applications/@me")
        response = reply(200, { id: "200", bot: { id: "300" } })
    else if (method === "GET" && url.pathname === "/api/v1/users/@me") response = reply(200, { id: "300", bot: true })
    else if (method === "GET" && url.pathname === "/api/v1/users/@me/channels") response = reply(200, privateChannels())
    else if (method === "GET" && url.pathname === "/api/v1/guilds/100") response = reply(200, { id: "100" })
    else if (method === "GET" && url.pathname === "/api/v1/guilds/100/members/400")
        response = reply(200, { user: { id: "400" } })
    else if (
        parts[0] === "v1" && parts[1] === "channels" && parts[3] === "messages" && parts.length === 4 && method === "GET"
    ) {
        const key = url.searchParams.get("before") ?? "first"
        response = reply(200, state.history?.[key] ?? [])
    } else if (
        parts[0] === "v1" && parts[1] === "channels" && parts[3] === "messages" && parts.length === 5 && method === "GET"
    ) {
        response = state.messages?.[parts[4]] === undefined ? reply(404) : reply(200, state.messages[parts[4]])
    } else if (
        parts[0] === "v1" && parts[1] === "channels" && parts[3] === "messages" && parts.length === 5 && method === "DELETE"
    ) {
        if (state.messages?.[parts[4]] === undefined) response = reply(404)
        else {
            delete state.messages[parts[4]]
            state.deleted.push(parts[4])
            response = reply(204)
        }
    } else if (parts[0] === "v1" && parts[1] === "channels" && parts.length === 3 && method === "DELETE") {
        state.privateChannels = privateChannels().filter((channel) => channel.id !== parts[2])
        if (loseCloseResponse) state.failPrivateList = true
        response = reply(204)
    } else response = reply(500, { error: "unexpected" })
    writeFileSync(statePath, JSON.stringify(state))
    if (loseCloseResponse) throw new TypeError("Test-owned close response loss")
    return response
}
`,
    )
    return root
}

function runRecovery(root: string) {
    return run(root, "users.mjs", ["default"], { FLUXER_TEST_DM_USER_ID: "400" })
}

function recoveryJournal(changes: Record<string, unknown> = {}) {
    return {
        version: 2,
        guildId: "100",
        botId: "300",
        recipient: "400",
        marker,
        dm: { id: "500", wasOpen: true },
        messages: [],
        pendingSends: {},
        ...changes,
    }
}

function message(id: string, content: string, author = "300") {
    return { id, author: { id: author }, content }
}

function readState(root: string) {
    return JSON.parse(readFileSync(join(root, "state.json"), "utf8"))
}

test.concurrent.each<{ name: string; environment: Record<string, string>; variable: string }>([
    { name: "missing recipient", environment: {}, variable: "FLUXER_TEST_DM_USER_ID" },
    {
        name: "invalid recipient",
        environment: { FLUXER_TEST_DM_USER_ID: "invalid" },
        variable: "FLUXER_TEST_DM_USER_ID",
    },
    {
        name: "invalid group",
        environment: { FLUXER_TEST_DM_USER_ID: "400", FLUXER_TEST_GROUP_DM_ID: "invalid" },
        variable: "FLUXER_TEST_GROUP_DM_ID",
    },
    {
        name: "invalid participant",
        environment: { FLUXER_TEST_DM_USER_ID: "400", FLUXER_TEST_GROUP_EXTRA_USER_ID: "invalid" },
        variable: "FLUXER_TEST_GROUP_EXTRA_USER_ID",
    },
])(
    "users live script rejects $name before HTTP",
    async ({ environment, variable }) => {
        const root = fixture()
        try {
            const output = expectNoHttp(await run(root, "users.mjs", ["default"], environment))
            expect(jsonLines(output)).toContainEqual(
                expect.objectContaining({ stage: "configuration", passed: false, variable }),
            )
        } finally {
            removeRoot(root)
        }
    },
    // One process per case, with room for its existing ten-second deadline and fixture cleanup
    12_000,
)

test.concurrent("users live script ignores stored participant selections and preserves another lock", async () => {
    const root = fixture()
    try {
        writeFileSync(
            join(root, ".env.test.local"),
            [
                "FLUXER_TEST_GUILD_ID=100",
                "FLUXER_TEST_APPLICATION_ID=200",
                "FLUXER_TEST_BOT_TOKEN=fixture-not-a-credential",
                "FLUXER_TEST_DM_USER_ID=499",
                "FLUXER_TEST_GROUP_DM_ID=stale-group",
                "FLUXER_TEST_GROUP_EXTRA_USER_ID=stale-extra",
                "",
            ].join("\n"),
        )
        writeFileSync(join(root, ".env.test.local.lock"), "another-run")
        const output = expectNoHttp(await run(root, "users.mjs", ["default"], { FLUXER_TEST_DM_USER_ID: "400" }))
        // The stale stored group selections are not refused, so the run reaches the lock and the lock refuses it
        const lines = jsonLines(output)
        expect(lines).toContainEqual(
            expect.objectContaining({ stage: "configuration", passed: false, tag: "HarnessCheckError" }),
        )
        expect(lines.filter((line) => "variable" in line)).toEqual([])
        expect(readFileSync(join(root, ".env.test.local.lock"), "utf8")).toBe("another-run")
    } finally {
        removeRoot(root)
    }
})

test.concurrent("quality SDK script rejects process-only targets before identity HTTP", async () => {
    const root = fixture()
    try {
        const refused = (variable: string) =>
            expect.objectContaining({ check: "configuration", passed: false, variable })
        const [missingDm, invalidGroup] = await Promise.all([
            run(root, "sdk.mjs", ["default", "--quality"]),
            run(root, "sdk.mjs", ["default", "--quality"], {
                FLUXER_TEST_DM_USER_ID: "400",
                FLUXER_TEST_GROUP_DM_ID: "invalid",
            }),
        ])
        expect(jsonLines(expectNoHttp(missingDm))).toContainEqual(refused("FLUXER_TEST_DM_USER_ID"))
        expect(jsonLines(expectNoHttp(invalidGroup))).toContainEqual(refused("FLUXER_TEST_GROUP_DM_ID"))
    } finally {
        removeRoot(root)
    }
})

test.concurrent(
    "recovery deletes a journaled message buried behind 100 unrelated messages without history cleanup",
    async () => {
        const root = recoveryFixture(
            recoveryJournal({ messages: [{ channelId: "500", id: "700", marker: `${marker}:dm-hello` }] }),
            {
                messages: { "700": message("700", `${marker}:dm-hello`) },
                history: {
                    first: Array.from({ length: 100 }, (_, index) =>
                        message(String(1_000 - index), "unrelated", "999"),
                    ),
                },
            },
        )
        try {
            const result = await runRecovery(root)
            expect(result.status).toBe(recoveredOnlyExitCode)
            const state = readState(root)
            expect(state.deleted).toEqual(["700"])
            expect(state.requests).toContain("GET /api/v1/channels/500/messages/700")
            expect(state.requests.some((request: string) => request.includes("/messages?limit="))).toBe(false)
            expect(() => readFileSync(join(root, ".env.test.users.local"), "utf8")).toThrow()
        } finally {
            removeRoot(root)
        }
    },
)

test.concurrent("recovery reconciles one pending DM open and restores list-visible open state", async () => {
    const root = recoveryFixture(recoveryJournal({ dm: { wasOpen: false, opening: true } }), { messages: {} })
    try {
        const result = await runRecovery(root)
        expect(result.status).toBe(recoveredOnlyExitCode)
        const state = readState(root)
        expect(state.requests).toContain("DELETE /api/v1/channels/500")
        expect(
            state.requests.filter((request: string) => request === "GET /api/v1/users/@me/channels").length,
        ).toBeGreaterThanOrEqual(3)
        expect(state.privateChannels).toEqual([])
        expect(() => readFileSync(join(root, ".env.test.users.local"), "utf8")).toThrow()
    } finally {
        removeRoot(root)
    }
})

test.concurrent("recovery accepts a test-opened DM already closed after its close response was lost", async () => {
    const root = recoveryFixture(recoveryJournal({ dm: { id: "500", wasOpen: false, closing: true } }), {
        messages: {},
        privateChannels: [],
    })
    try {
        expect((await runRecovery(root)).status).toBe(recoveredOnlyExitCode)
        const state = readState(root)
        expect(state.requests).not.toContain("DELETE /api/v1/channels/500")
        expect(() => readFileSync(join(root, ".env.test.users.local"), "utf8")).toThrow()
    } finally {
        removeRoot(root)
    }
})

test.concurrent("recovery records an uncertain close and finishes after its next list readback", async () => {
    const root = recoveryFixture(recoveryJournal({ dm: { id: "500", wasOpen: false } }), {
        messages: {},
        loseCloseResponse: true,
    })
    try {
        expect((await runRecovery(root)).status).toBe(1)
        let state = readState(root)
        expect(state.privateChannels).toEqual([])
        expect(readFileSync(join(root, ".env.test.users.local"), "utf8")).toContain('"closing":true')
        state.loseCloseResponse = false
        state.failPrivateList = false
        writeFileSync(join(root, "state.json"), JSON.stringify(state))
        expect((await runRecovery(root)).status).toBe(recoveredOnlyExitCode)
        state = readState(root)
        expect(state.requests.filter((request: string) => request === "DELETE /api/v1/channels/500")).toHaveLength(1)
        expect(() => readFileSync(join(root, ".env.test.users.local"), "utf8")).toThrow()
    } finally {
        removeRoot(root)
    }
})

test.concurrent("recovery retains a test-opened DM with no known or pending identity", async () => {
    const root = recoveryFixture(recoveryJournal({ dm: { wasOpen: false } }), { messages: {} })
    try {
        expect((await runRecovery(root)).status).toBe(1)
        expect(readState(root).deleted).toEqual([])
        expect(readFileSync(join(root, ".env.test.users.local"), "utf8")).toContain('"wasOpen":false')
    } finally {
        removeRoot(root)
    }
})

test.concurrent("recovery retains a journal in an unsupported format before any cleanup request", async () => {
    const { version: _version, ...unversioned } = recoveryJournal({
        messages: [{ channelId: "500", id: "700", marker: `${marker}:dm-hello` }],
    })
    const root = recoveryFixture(unversioned, { messages: { "700": message("700", `${marker}:dm-hello`) } })
    try {
        expect((await runRecovery(root)).status).toBe(1)
        const state = readState(root)
        expect(state.deleted).toEqual([])
        expect(state.requests.filter((request: string) => !request.startsWith("GET "))).toEqual([])
        expect(JSON.parse(readFileSync(join(root, ".env.test.users.local"), "utf8"))).toEqual(unversioned)
    } finally {
        removeRoot(root)
    }
})

test.concurrent(
    "recovery rejects an unverified journaled message channel before any message read or deletion",
    async () => {
        const entry = { channelId: "600", id: "700", marker: `${marker}:dm-hello` }
        const root = recoveryFixture(recoveryJournal({ messages: [entry] }), {
            messages: { "700": message("700", entry.marker) },
        })
        try {
            expect((await runRecovery(root)).status).toBe(1)
            const state = readState(root)
            expect(state.deleted).toEqual([])
            expect(state.requests).not.toContain("GET /api/v1/channels/600/messages/700")
            expect(readFileSync(join(root, ".env.test.users.local"), "utf8")).toContain('"600"')
        } finally {
            removeRoot(root)
        }
    },
)

test.concurrent("recovery retains a completed message entry without its journaled ID", async () => {
    const root = recoveryFixture(recoveryJournal({ messages: [{ channelId: "500", marker: `${marker}:dm-hello` }] }), {
        messages: {},
    })
    try {
        expect((await runRecovery(root)).status).toBe(1)
        const state = readState(root)
        expect(state.deleted).toEqual([])
        expect(state.requests).not.toContain("GET /api/v1/channels/500/messages/undefined")
        expect(readFileSync(join(root, ".env.test.users.local"), "utf8")).toContain(":dm-hello")
    } finally {
        removeRoot(root)
    }
})

test.concurrent("recovery finds one pending lost-response send with bounded backwards history", async () => {
    const pending = `${marker}:dm-lost`
    const root = recoveryFixture(
        recoveryJournal({ pendingSends: { "dm-lost": { channelId: "500", marker: pending } } }),
        {
            messages: { "900": message("900", pending) },
            history: {
                first: Array.from({ length: 100 }, (_, index) => message(String(1_000 - index), "unrelated", "999")),
                "901": [message("900", pending)],
            },
        },
    )
    try {
        const result = await runRecovery(root)
        expect(result.status).toBe(recoveredOnlyExitCode)
        const state = readState(root)
        expect(state.requests).toContain("GET /api/v1/channels/500/messages?limit=100")
        expect(state.requests).toContain("GET /api/v1/channels/500/messages?limit=100&before=901")
        expect(state.deleted).toEqual(["900"])
    } finally {
        removeRoot(root)
    }
})

test.concurrent("recovery preserves a journal when an uncertain send exceeds the 500-message cap", async () => {
    const page = (start: number) =>
        Array.from({ length: 100 }, (_, index) => message(String(start - index), "unrelated", "999"))
    const root = recoveryFixture(
        recoveryJournal({ pendingSends: { "dm-lost": { channelId: "500", marker: `${marker}:dm-lost` } } }),
        {
            messages: {},
            history: { first: page(1_000), "901": page(900), "801": page(800), "701": page(700), "601": page(600) },
        },
    )
    try {
        const result = await runRecovery(root)
        expect(result.status).toBe(1)
        expect(readState(root).deleted).toEqual([])
        expect(readFileSync(join(root, ".env.test.users.local"), "utf8")).toContain('"pendingSends"')
    } finally {
        removeRoot(root)
    }
})

test.concurrent("recovery preserves an ownership mismatch and succeeds on a later verified rerun", async () => {
    const entry = { channelId: "500", id: "700", marker: `${marker}:dm-hello` }
    const root = recoveryFixture(recoveryJournal({ messages: [entry] }), {
        messages: { "700": message("700", entry.marker, "999") },
    })
    try {
        expect((await runRecovery(root)).status).toBe(1)
        expect(readState(root).deleted).toEqual([])
        expect(readFileSync(join(root, ".env.test.users.local"), "utf8")).toContain('"700"')
        const state = readState(root)
        state.messages["700"] = message("700", entry.marker)
        writeFileSync(join(root, "state.json"), JSON.stringify(state))
        expect((await runRecovery(root)).status).toBe(recoveredOnlyExitCode)
        expect(readState(root).deleted).toEqual(["700"])
        expect(() => readFileSync(join(root, ".env.test.users.local"), "utf8")).toThrow()
    } finally {
        removeRoot(root)
    }
})
