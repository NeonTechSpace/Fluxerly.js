import { spawnSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { createConnection } from "node:net"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { describe, expect, test } from "vitest"
import {
    normalizeRestRoute,
    profileRestTurn,
    runDevCommand,
    type DevServerInfo,
    type RestTurnProfile,
} from "../../src/internal/dev-command.js"
import type { TestRequest } from "../../src/internal/testing/types.js"
import { captureCliStreams, sdkRoot, useTempDirs } from "../support/cli-harness.js"
import { fixtureHost } from "../support/loopback.js"

const temporaryDir = useTempDirs("fluxerly-dev-test-")
const defaultEntryHref = pathToFileURL(join(sdkRoot, "src/index.ts")).href
const defaultTestingHref = pathToFileURL(join(sdkRoot, "src/testing.ts")).href

function sendRawHttp(host: string, port: number, payload: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const socket = createConnection({ host, port })
        const chunks: Buffer[] = []
        socket.on("connect", () => {
            socket.write(payload)
        })
        socket.on("data", (chunk) => {
            chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk)
        })
        socket.on("close", () => resolve(Buffer.concat(chunks).toString("utf8")))
        socket.on("error", reject)
    })
}

function fakeRequest(method: string, path: string, query: Record<string, string> = {}): TestRequest {
    return {
        method,
        url: `https://api.fluxer.app/v1${path}`,
        path,
        query,
        headers: {},
        body: undefined,
        files: [],
        matched: true,
    }
}

describe("fluxerly dev REST cost profiler", () => {
    test("flags excessive requests (>=5), duplicate GETs and N+1 route patterns without false positives", () => {
        expect(normalizeRestRoute("/channels/12345/messages/67890")).toBe("/channels/:id/messages/:id")

        const clean = profileRestTurn(1, "!ping", [fakeRequest("POST", "/channels/20/messages")])
        expect(clean.totalRequests).toBe(1)
        expect(clean.warnings).toEqual([])

        const noisy = profileRestTurn(2, "!audit", [
            fakeRequest("GET", "/guilds/10"),
            fakeRequest("GET", "/guilds/10"),
            fakeRequest("GET", "/users/101"),
            fakeRequest("GET", "/users/102"),
            fakeRequest("GET", "/users/103"),
        ])
        expect(noisy.totalRequests).toBe(5)
        expect(noisy.warnings.map((w) => w.kind)).toEqual(
            expect.arrayContaining(["excessive_requests", "duplicate_get", "n_plus_one"]),
        )

        const customSecret = "custom-profiler-secret-987654"
        const maskedProfile = profileRestTurn(
            3,
            `!lookup ${customSecret}`,
            [
                fakeRequest("GET", `/custom/${customSecret}`, { tag: customSecret }),
                fakeRequest("GET", `/custom/${customSecret}`, { tag: customSecret }),
            ],
            { secrets: [customSecret] },
        )
        const serialized = JSON.stringify(maskedProfile)
        expect(serialized).not.toContain(customSecret)
        expect(maskedProfile.trigger).toContain("[redacted]")
        expect(maskedProfile.warnings.some((w) => w.kind === "duplicate_get" && w.route?.includes("[redacted]"))).toBe(
            true,
        )
    })
})

describe("fluxerly dev argument validation and visual playground server", () => {
    test("handles --help and rejects invalid CLI flags cleanly", async () => {
        const dir = temporaryDir()
        expect(await runDevCommand(["--help"], { ...captureCliStreams(), project: dir })).toBe("help")
        for (const args of [
            ["--port", "not-a-port"],
            ["--port=70000"],
            ["--mode=rust"],
            ["--persona=admin"],
            ["--no-open=yes"],
            ["--debug=1"],
            ["a.ts", "b.ts"],
        ]) {
            const streams = captureCliStreams()
            expect(await runDevCommand(args, { ...streams, project: dir }), args.join(" ")).toBe("usage")
            expect(streams.stderr()).not.toBe("")
        }
    })

    test("serves dark-mode Playground UI, SSE stream, chat/persona/react/fault/clock/export APIs, hot reload and REST profiler", async () => {
        const dir = temporaryDir()
        const entry = join(dir, "bot.ts")
        writeFileSync(
            entry,
            `import { EmbedBuilder, defineBot } from ${JSON.stringify(defaultEntryHref)}

export const simulateWorld = {
    guild: { name: "Playground Guild" },
}

export const bot = defineBot({
    commands: {
        prefix: "!",
        commands: {
            ping: { execute: ({ reply }) => reply("Dev Pong v1") },
            card: {
                execute: ({ reply }) =>
                    reply({
                        content: "Card ready",
                        embeds: [new EmbedBuilder().title("Status").description("All systems green").color(0x46e3ef)],
                    }),
            },
            cool: {
                cooldown: { durationMs: 25_000, per: "user" },
                execute: ({ reply }) => reply("Cooldown OK"),
            },
            spam: {
                execute: async ({ client, message, reply }) => {
                    await client.guilds.fetch(message.guildId!)
                    await client.guilds.fetch(message.guildId!)
                    await client.channels.fetch(message.channelId)
                    await client.channels.fetch(message.channelId)
                    return reply("Done")
                },
            },
        },
    },
    events: {
        messageReactionAdd: ({ event, client }) =>
            client.messages.send(event.channelId, { content: \`rx:\${event.emoji.name}\` }),
    },
})
`,
            "utf8",
        )

        const streams = captureCliStreams()
        const host = await fixtureHost()
        const openedUrls: string[] = []
        let readyInfo!: DevServerInfo
        const readyPromise = new Promise<DevServerInfo>((resolve) => {
            void runDevCommand(["bot.ts", "--port", "0", "--no-open"], {
                ...streams,
                project: dir,
                host,
                env: {},
                platform: "linux",
                testingImportSpecifier: defaultTestingHref,
                watchDebounceMs: 30,
                openBrowser: (url) => openedUrls.push(url),
                onReady: (info) => {
                    readyInfo = info
                    resolve(info)
                },
            })
        })

        const info = await readyPromise
        const postHeaders = {
            "content-type": "application/json",
            "x-fluxerly-dev-token": info.token,
        }
        try {
            expect(info.host).toBe(host)
            expect(info.port).toBeGreaterThan(0)
            expect(info.token.length).toBeGreaterThanOrEqual(32)
            expect(openedUrls).toEqual([])

            // 1. Serves self-contained dark-mode HTML playground
            const htmlRes = await fetch(`${info.url}/`)
            expect(htmlRes.status).toBe(200)
            const html = await htmlRes.text()
            expect(html).toContain("Fluxerly Dev")
            expect(html).toContain("/api/events")
            expect(html).toContain("Export node:test")
            expect(html).toContain(info.token)

            // 2. Opens live SSE stream and verifies initial snapshot event
            const sseAbort = new AbortController()
            const sseRes = await fetch(`${info.url}/api/events`, { signal: sseAbort.signal })
            expect(sseRes.status).toBe(200)
            expect(sseRes.headers.get("content-type")).toContain("text/event-stream")
            const reader = sseRes.body!.getReader()
            const decoder = new TextDecoder()
            const firstChunk = await reader.read()
            const initialSse = decoder.decode(firstChunk.value)
            expect(initialSse).toContain("event: snapshot")
            expect(initialSse).toContain("Playground Guild")

            // 3. Send message, embed reply, switch persona, react
            const sayRes = await fetch(`${info.url}/api/say`, {
                method: "POST",
                headers: postHeaders,
                body: JSON.stringify({ content: "!card" }),
            })
            const sayJson = (await sayRes.json()) as {
                ok: boolean
                state: { messages: { id: string; kind: string; content: string; embeds: { title: string | null }[] }[] }
            }
            expect(sayJson.ok).toBe(true)
            const botMsg = sayJson.state.messages.find((m) => m.kind === "bot" && m.content === "Card ready")
            expect(botMsg).toBeDefined()
            expect(botMsg?.embeds[0]?.title).toBe("Status")

            const reactRes = await fetch(`${info.url}/api/react`, {
                method: "POST",
                headers: postHeaders,
                body: JSON.stringify({ messageId: botMsg!.id, emoji: "👍" }),
            })
            const reactJson = (await reactRes.json()) as {
                ok: boolean
                state: { messages: { content: string }[] }
            }
            expect(reactJson.ok).toBe(true)
            expect(reactJson.state.messages.some((m) => m.content === "rx:👍")).toBe(true)

            const personaRes = await fetch(`${info.url}/api/persona`, {
                method: "POST",
                headers: postHeaders,
                body: JSON.stringify({ persona: "moderator" }),
            })
            expect(((await personaRes.json()) as { state: { persona: string } }).state.persona).toBe("moderator")

            // 4. Cooldown + simulated clock advance (+30s)
            const cool1 = (await (
                await fetch(`${info.url}/api/say`, {
                    method: "POST",
                    headers: postHeaders,
                    body: JSON.stringify({ content: "!cool" }),
                })
            ).json()) as { replyCount: number }
            expect(cool1.replyCount).toBe(1)

            const coolBlocked = (await (
                await fetch(`${info.url}/api/say`, {
                    method: "POST",
                    headers: postHeaders,
                    body: JSON.stringify({ content: "!cool" }),
                })
            ).json()) as { replyCount: number }
            expect(coolBlocked.replyCount).toBe(1)

            const clockRes = await fetch(`${info.url}/api/clock`, {
                method: "POST",
                headers: postHeaders,
                body: JSON.stringify({ duration: "+30s" }),
            })
            expect(
                (await clockRes.json()) as { advancedMs: number; state: { clockOffsetLabel: string } },
            ).toMatchObject({
                advancedMs: 30_000,
                state: { clockOffsetLabel: "+30s" },
            })

            const coolAfter = (await (
                await fetch(`${info.url}/api/say`, {
                    method: "POST",
                    headers: postHeaders,
                    body: JSON.stringify({ content: "!cool" }),
                })
            ).json()) as { state: { messages: { content: string }[] } }
            expect(coolAfter.state.messages.filter((m) => m.content === "Cooldown OK").length).toBe(2)

            // 5. Built-in REST Cost Profiler flags >=5 requests & duplicate GETs in UI and terminal
            const spamRes = await fetch(`${info.url}/api/say`, {
                method: "POST",
                headers: postHeaders,
                body: JSON.stringify({ content: "!spam" }),
            })
            const spamJson = (await spamRes.json()) as { profile: RestTurnProfile }
            expect(spamJson.profile.totalRequests).toBeGreaterThanOrEqual(5)
            expect(spamJson.profile.warnings.map((w) => w.kind)).toEqual(
                expect.arrayContaining(["excessive_requests", "duplicate_get"]),
            )
            expect(streams.stdout()).toContain("[rest-profiler]")

            // 6. Fault injection (403) + clear
            await fetch(`${info.url}/api/fault`, {
                method: "POST",
                headers: postHeaders,
                body: JSON.stringify({ action: "403" }),
            })
            const armedState = (await (await fetch(`${info.url}/api/state`)).json()) as { activeFault: string | null }
            expect(armedState.activeFault).toBe("403")
            await fetch(`${info.url}/api/fault`, {
                method: "POST",
                headers: postHeaders,
                body: JSON.stringify({ action: "clear" }),
            })
            const clearedState = (await (await fetch(`${info.url}/api/state`)).json()) as { activeFault: string | null }
            expect(clearedState.activeFault).toBeNull()

            await fetch(`${info.url}/api/fault`, {
                method: "POST",
                headers: postHeaders,
                body: JSON.stringify({ action: "403" }),
            })
            const rejected = (await (
                await fetch(`${info.url}/api/say`, {
                    method: "POST",
                    headers: postHeaders,
                    body: JSON.stringify({ content: "!ping" }),
                })
            ).json()) as { replyCount: number; state: { messages: { kind: string; content: string }[] } }
            expect(rejected.replyCount).toBe(0)
            expect(rejected.state.messages.some((m) => m.kind === "bot" && m.content === "Dev Pong v1")).toBe(false)

            // 7. Hot reload preserves TestWorld message count & updates bot code
            const beforeReloadState = (await (await fetch(`${info.url}/api/state`)).json()) as {
                world: { messageCount: number }
            }
            const beforeMessageCount = beforeReloadState.world.messageCount
            expect(beforeMessageCount).toBeGreaterThan(0)

            writeFileSync(entry, readFileSync(entry, "utf8").replace("Dev Pong v1", "Dev Pong v2"), "utf8")
            const reloadOutcome = await readyInfo.reload(false)
            expect(reloadOutcome.ok).toBe(true)

            const pingAfterReload = (await (
                await fetch(`${info.url}/api/say`, {
                    method: "POST",
                    headers: postHeaders,
                    body: JSON.stringify({ content: "!ping" }),
                })
            ).json()) as {
                state: { reloadCount: number; world: { messageCount: number }; messages: { content: string }[] }
            }
            expect(pingAfterReload.state.reloadCount).toBeGreaterThanOrEqual(1)
            expect(pingAfterReload.state.world.messageCount).toBeGreaterThan(beforeMessageCount)
            expect(pingAfterReload.state.messages.some((m) => m.content === "Dev Pong v2")).toBe(true)

            // 8. 1-click export produces standalone node:test source
            const exportJson = (await (await fetch(`${info.url}/api/export`)).json()) as {
                filename: string
                source: string
            }
            expect(exportJson.filename).toBe("bot.session.test.ts")
            expect(exportJson.source).toContain('import { test } from "node:test"')
            expect(exportJson.source).toContain("!card")
            expect(exportJson.source).toContain("testBot.advance(30000)")

            sseAbort.abort()
        } finally {
            await info.close()
        }
    })

    test("hardens HTTP headers, Host count, cross-site GET /api/*, malformed URLs, secret masking and clock jump limits", async () => {
        const dir = temporaryDir()
        const entry = join(dir, "bot.ts")
        const fakeBotToken = "123456789012345678.AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcdefg"
        const secretPassword = "super-secret-password-value"
        writeFileSync(
            entry,
            `import { EmbedBuilder, defineBot } from ${JSON.stringify(defaultEntryHref)}

export const bot = defineBot({
    commands: {
        prefix: "!",
        commands: {
            leak: {
                execute: ({ reply }) =>
                    reply({
                        content: \`token \${${JSON.stringify(fakeBotToken)}} password=\${${JSON.stringify(secretPassword)}}\`,
                        embeds: [
                            new EmbedBuilder()
                                .title(\`Title password=\${${JSON.stringify(secretPassword)}}\`)
                                .description("Authorization: Bearer secret-bearer-value-123456")
                                .field("Secret", ${JSON.stringify(fakeBotToken)})
                                .footer(\`Footer apiKey=\${${JSON.stringify(secretPassword)}}\`),
                        ],
                    }),
            },
        },
    },
})
`,
            "utf8",
        )

        const streams = captureCliStreams()
        const host = await fixtureHost()
        const readyPromise = new Promise<DevServerInfo>((resolve, reject) => {
            void runDevCommand(["bot.ts", "--port", "0", "--no-open"], {
                ...streams,
                project: dir,
                host,
                env: {},
                platform: "linux",
                testingImportSpecifier: defaultTestingHref,
                onReady: resolve,
            }).then((code) => {
                if (code !== 0) reject(new Error(`runDevCommand exited ${String(code)}: ${streams.stderr()}`))
            })
        })

        const info = await readyPromise
        const postHeaders = {
            "content-type": "application/json",
            "x-fluxerly-dev-token": info.token,
        }
        try {
            // 1. Security headers on HTML, JSON and SSE responses
            const htmlRes = await fetch(`${info.url}/`)
            expect(htmlRes.status).toBe(200)
            expect(htmlRes.headers.get("x-frame-options")).toBe("DENY")
            expect(htmlRes.headers.get("content-security-policy")).toBe("frame-ancestors 'none'")
            expect(htmlRes.headers.get("x-content-type-options")).toBe("nosniff")

            const stateRes = await fetch(`${info.url}/api/state`, {
                headers: { origin: info.url, "sec-fetch-site": "same-origin" },
            })
            expect(stateRes.status).toBe(200)
            expect(stateRes.headers.get("x-frame-options")).toBe("DENY")
            expect(stateRes.headers.get("content-security-policy")).toBe("frame-ancestors 'none'")
            expect(stateRes.headers.get("x-content-type-options")).toBe("nosniff")

            const sseAbort = new AbortController()
            const sseRes = await fetch(`${info.url}/api/events`, {
                headers: { origin: info.url, "sec-fetch-site": "same-origin" },
                signal: sseAbort.signal,
            })
            expect(sseRes.status).toBe(200)
            expect(sseRes.headers.get("x-frame-options")).toBe("DENY")
            expect(sseRes.headers.get("content-security-policy")).toBe("frame-ancestors 'none'")
            expect(sseRes.headers.get("x-content-type-options")).toBe("nosniff")
            sseAbort.abort()

            // 2. Cross-site Origin and Sec-Fetch-Site are rejected on GET /api/events, /api/state and /api/export
            for (const path of ["/api/state", "/api/events", "/api/export"]) {
                const crossOrigin = await fetch(`${info.url}${path}`, {
                    headers: { origin: "https://evil.example" },
                })
                expect(crossOrigin.status, `${path} cross-origin`).toBe(403)
                const crossSite = await fetch(`${info.url}${path}`, {
                    headers: { "sec-fetch-site": "cross-site" },
                })
                expect(crossSite.status, `${path} cross-site`).toBe(403)
            }

            // 3. Duplicate Host headers and malformed request URLs return HTTP 400 cleanly
            const dupHost = await sendRawHttp(
                info.host,
                info.port,
                `GET /api/state HTTP/1.1\r\nHost: ${info.host}:${info.port}\r\nHost: evil.example\r\nConnection: close\r\n\r\n`,
            )
            expect(dupHost).toMatch(/^HTTP\/1\.1 400 /)

            const badUrl = await sendRawHttp(
                info.host,
                info.port,
                `GET http://[invalid HTTP/1.1\r\nHost: ${info.host}:${info.port}\r\nConnection: close\r\n\r\n`,
            )
            expect(badUrl).toMatch(/^HTTP\/1\.1 400 /)
            expect(badUrl).toContain("Malformed request URL")
            expect(badUrl).not.toContain("TypeError")

            // 4. Secrets in timeline text, embeds and exported test assertions are masked
            const leakRes = await fetch(`${info.url}/api/say`, {
                method: "POST",
                headers: postHeaders,
                body: JSON.stringify({ content: `!leak password=${secretPassword}` }),
            })
            expect(leakRes.status).toBe(200)
            const leakText = await leakRes.text()
            expect(leakText).not.toContain(fakeBotToken)
            expect(leakText).not.toContain(secretPassword)
            expect(leakText).not.toContain("secret-bearer-value-123456")
            expect(leakText).toContain("[redacted]")

            const exportRes = await fetch(`${info.url}/api/export`, {
                headers: { origin: info.url, "sec-fetch-site": "none" },
            })
            expect(exportRes.status).toBe(200)
            const exportText = await exportRes.text()
            expect(exportText).not.toContain(fakeBotToken)
            expect(exportText).not.toContain(secretPassword)
            expect(exportText).toContain("[redacted]")

            // 5. +1h and +24h clock jumps stay fast while >24h returns HTTP 400
            const jumpStart = performance.now()
            const oneHour = await fetch(`${info.url}/api/clock`, {
                method: "POST",
                headers: postHeaders,
                body: JSON.stringify({ duration: "+1h" }),
            })
            expect(oneHour.status).toBe(200)
            const oneDay = await fetch(`${info.url}/api/clock`, {
                method: "POST",
                headers: postHeaders,
                body: JSON.stringify({ duration: "+24h" }),
            })
            expect(oneDay.status).toBe(200)
            const jumpElapsedMs = performance.now() - jumpStart
            expect(jumpElapsedMs, `+1h/+24h took ${jumpElapsedMs.toFixed(1)}ms`).toBeLessThan(1_000)

            for (const body of [{ duration: "+25h" }, { duration: "+365d" }, { ms: 86_400_001 }]) {
                const rejected = await fetch(`${info.url}/api/clock`, {
                    method: "POST",
                    headers: postHeaders,
                    body: JSON.stringify(body),
                })
                expect(rejected.status, JSON.stringify(body)).toBe(400)
            }
        } finally {
            await info.close()
        }
    })

    test("redacts custom botOptions.token in query parameters, profiler routes and error JSON responses, and exports JS-valid .mjs tests", async () => {
        const dir = temporaryDir()
        const entry = join(dir, "bot.mjs")
        const customBotToken = "custom-dev-token-secret-xyz987"
        const stateKey = "__fluxerlyDevSecretResetBoom"
        const globalState = globalThis as unknown as Record<string, { boots: number } | undefined>
        globalState[stateKey] = { boots: 0 }

        try {
            writeFileSync(
                entry,
                `import { defineBot } from ${JSON.stringify(defaultEntryHref)}

const tracker = globalThis[${JSON.stringify(stateKey)}]

export const bot = defineBot({
    token: ${JSON.stringify(customBotToken)},
    setup: () => {
        tracker.boots += 1
        if (tracker.boots >= 2) throw new Error(\`reset failed for \${${JSON.stringify(customBotToken)}}\`)
    },
    commands: {
        prefix: "!",
        commands: {
            query: {
                execute: async ({ client, reply }) => {
                    await client.rest.request({
                        method: "GET",
                        path: "/guilds/10",
                        query: { tag: ${JSON.stringify(customBotToken)} },
                    })
                    await client.rest.request({
                        method: "GET",
                        path: "/guilds/10",
                        query: { tag: ${JSON.stringify(customBotToken)} },
                    })
                    return reply("query-done")
                },
            },
        },
    },
})
`,
                "utf8",
            )

            const streams = captureCliStreams()
            const host = await fixtureHost()
            const readyPromise = new Promise<DevServerInfo>((resolve, reject) => {
                void runDevCommand(["bot.mjs", "--port", "0", "--no-open"], {
                    ...streams,
                    project: dir,
                    host,
                    env: {},
                    platform: "linux",
                    testingImportSpecifier: defaultTestingHref,
                    onReady: resolve,
                }).then((code) => {
                    if (code !== 0) reject(new Error(`runDevCommand exited ${String(code)}: ${streams.stderr()}`))
                })
            })

            const info = await readyPromise
            const postHeaders = {
                "content-type": "application/json",
                "x-fluxerly-dev-token": info.token,
            }
            try {
                // 1. Custom token in GET query parameters is redacted in request views, profiler warnings and terminal output
                const queryRes = await fetch(`${info.url}/api/say`, {
                    method: "POST",
                    headers: postHeaders,
                    body: JSON.stringify({ content: "!query" }),
                })
                expect(queryRes.status).toBe(200)
                const queryText = await queryRes.text()
                expect(queryText).not.toContain(customBotToken)
                expect(queryText).toContain("?tag=[redacted]")
                expect(streams.stdout()).not.toContain(customBotToken)
                expect(streams.stdout()).toContain("?tag=[redacted]")

                // 2. Custom token in an error JSON response is redacted by sendErrorJson
                const resetRes = await fetch(`${info.url}/api/reset`, {
                    method: "POST",
                    headers: postHeaders,
                    body: "{}",
                })
                expect(resetRes.status).toBe(500)
                const resetText = await resetRes.text()
                expect(resetText).not.toContain(customBotToken)
                expect(resetText).toContain("[redacted]")

                // 3. /api/export for a .mjs entry with a clock jump emits valid JavaScript passing node --check
                const clockRes = await fetch(`${info.url}/api/clock`, {
                    method: "POST",
                    headers: postHeaders,
                    body: JSON.stringify({ duration: "+30s" }),
                })
                expect(clockRes.status).toBe(200)

                const exportJson = (await (await fetch(`${info.url}/api/export`)).json()) as {
                    filename: string
                    source: string
                }
                expect(exportJson.filename).toBe("bot.session.test.mjs")
                const exportedMjs = join(dir, exportJson.filename)
                writeFileSync(exportedMjs, exportJson.source, "utf8")
                const checkRun = spawnSync(process.execPath, ["--check", exportedMjs], {
                    cwd: dir,
                    encoding: "utf8",
                    timeout: 30_000,
                })
                expect(
                    checkRun.status,
                    `dev export node --check failed\nstdout:\n${checkRun.stdout}\nstderr:\n${checkRun.stderr}`,
                ).toBe(0)
            } finally {
                await info.close()
            }
        } finally {
            delete globalState[stateKey]
        }
    })

    test("drains in-flight reload and reset during close() so newly booted bots never leak", async () => {
        for (const trigger of ["reload", "reset"] as const) {
            const dir = temporaryDir()
            const stateKey = `__fluxerlyDevCloseRace_${trigger}`
            const globalState = globalThis as unknown as Record<
                string,
                | {
                      setupCalls: number
                      teardownCalls: number
                      secondSetupStarted: PromiseWithResolvers<void>
                      releaseSecondSetup: PromiseWithResolvers<void>
                  }
                | undefined
            >
            const tracker = {
                setupCalls: 0,
                teardownCalls: 0,
                secondSetupStarted: Promise.withResolvers<void>(),
                releaseSecondSetup: Promise.withResolvers<void>(),
            }
            globalState[stateKey] = tracker

            try {
                writeFileSync(
                    join(dir, "bot.ts"),
                    `import { defineBot } from ${JSON.stringify(defaultEntryHref)}

const tracker = globalThis[${JSON.stringify(stateKey)}]

export const bot = defineBot({
    setup: async () => {
        tracker.setupCalls += 1
        if (tracker.setupCalls === 2) {
            tracker.secondSetupStarted.resolve()
            await tracker.releaseSecondSetup.promise
        }
    },
    teardown: () => {
        tracker.teardownCalls += 1
    },
    commands: {
        prefix: "!",
        commands: {
            ping: { execute: ({ reply }) => reply("Pong!") },
        },
    },
})
`,
                    "utf8",
                )

                const streams = captureCliStreams()
                const host = await fixtureHost()
                const readyPromise = new Promise<DevServerInfo>((resolve) => {
                    void runDevCommand(["bot.ts", "--port", "0", "--no-open"], {
                        ...streams,
                        project: dir,
                        host,
                        env: {},
                        platform: "linux",
                        onReady: resolve,
                    })
                })

                const info = await readyPromise
                const inflight =
                    trigger === "reload"
                        ? info.reload(false)
                        : fetch(`${info.url}/api/reset`, {
                              method: "POST",
                              headers: {
                                  "content-type": "application/json",
                                  "x-fluxerly-dev-token": info.token,
                              },
                              body: "{}",
                          }).catch(() => {
                              // allow-silent: Reset request may disconnect when close() tears down the server
                              return undefined
                          })

                await tracker.secondSetupStarted.promise
                const closing = info.close()
                tracker.releaseSecondSetup.resolve()
                await Promise.all([closing, inflight])

                expect(tracker.setupCalls, trigger).toBe(2)
                expect(tracker.teardownCalls, trigger).toBe(2)
            } finally {
                delete globalState[stateKey]
            }
        }
    })
})
