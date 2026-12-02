import { createServer } from "node:http"
import { once } from "node:events"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, test } from "vitest"
import { runVerifyCommand, type VerifyFetch, type VerifyJsonReport } from "../../src/internal/verify-command.js"
import { captureCliStreams, sdkRoot, useTempDirs } from "../support/cli-harness.js"
import { fixtureHost } from "../support/loopback.js"

const temporaryDir = useTempDirs("fluxerly-verify-test-")

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
    const headers = new Headers(init.headers)
    if (!headers.has("content-type")) headers.set("content-type", "application/json")
    return new Response(JSON.stringify(body), { ...init, headers })
}

function readAuthHeader(init: RequestInit): string | null {
    return new Headers(init.headers).get("authorization")
}

describe("fluxerly verify CLI argument validation, token reading and masking", () => {
    test("supports --help/-h and rejects invalid options without issuing HTTP requests", async () => {
        const project = temporaryDir()
        let calls = 0
        const fetchImpl: VerifyFetch = async () => {
            calls += 1
            return jsonResponse({})
        }

        for (const flag of ["--help", "-h"]) {
            const streams = captureCliStreams()
            await expect(
                runVerifyCommand([flag], { project, packageRoot: sdkRoot, env: {}, fetchImpl, ...streams }),
            ).resolves.toBe("help")
            expect(streams.stdout()).toBe("")
            expect(streams.stderr()).toBe("")
        }

        for (const args of [
            ["--unknown"],
            ["--json=true"],
            ["--json", "--json"],
            ["--dir="],
            ["--dir"],
            ["--dir", "a", "--dir", "b"],
            ["--instance="],
            ["--instance", "https://a.example", "--instance", "https://b.example"],
            ["--timeout="],
            ["--timeout", "0"],
            ["--timeout", "-10"],
            ["--timeout", "999999"],
            ["--timeout", "abc"],
        ]) {
            const streams = captureCliStreams()
            await expect(
                runVerifyCommand(args, { project, packageRoot: sdkRoot, env: {}, fetchImpl, ...streams }),
                args.join(" "),
            ).resolves.toBe("usage")
            expect(streams.stderr().length, args.join(" ")).toBeGreaterThan(0)
        }
        expect(calls).toBe(0)
    })

    test("validates --dir existence and rejects missing, empty or prefixed tokens without leaking secrets", async () => {
        const root = temporaryDir()
        writeFileSync(join(root, "not-a-dir.txt"), "hi\n")
        let calls = 0
        const fetchImpl: VerifyFetch = async () => {
            calls += 1
            return jsonResponse({})
        }

        const missingDir = captureCliStreams()
        expect(
            await runVerifyCommand(["--dir", "missing"], {
                project: root,
                packageRoot: sdkRoot,
                env: {},
                fetchImpl,
                ...missingDir,
            }),
        ).toBe(1)
        expect(missingDir.stderr()).toContain("was not found")

        const fileDir = captureCliStreams()
        expect(
            await runVerifyCommand(["--dir", "not-a-dir.txt"], {
                project: root,
                packageRoot: sdkRoot,
                env: {},
                fetchImpl,
                ...fileDir,
            }),
        ).toBe(1)
        expect(fileDir.stderr()).toContain("not a directory")

        // Missing token in both env and .env
        const missingToken = captureCliStreams()
        expect(
            await runVerifyCommand(["--json"], {
                project: root,
                packageRoot: sdkRoot,
                env: {},
                fetchImpl,
                ...missingToken,
            }),
        ).toBe(1)
        const missingJson = JSON.parse(missingToken.stdout()) as VerifyJsonReport
        expect(missingJson.ok).toBe(false)
        expect(missingJson.failureKind).toBe("config")
        expect(missingJson.tokenSource).toBeNull()

        // Prefixed token in .env fails without printing secret
        const secret = "super-secret-verify-canary-777"
        writeFileSync(join(root, ".env"), `FLUXER_BOT_TOKEN=Bot ${secret}\n`)
        const prefixStreams = captureCliStreams()
        expect(
            await runVerifyCommand([], {
                project: root,
                packageRoot: sdkRoot,
                env: {},
                fetchImpl,
                ...prefixStreams,
            }),
        ).toBe(1)
        expect(prefixStreams.stderr()).toContain("Bot ")
        expect(prefixStreams.stderr()).not.toContain(secret)
        expect(prefixStreams.stdout()).not.toContain(secret)

        // Prefixed token in shell environment fails without printing secret
        const envPrefix = captureCliStreams()
        expect(
            await runVerifyCommand(["--json"], {
                project: root,
                packageRoot: sdkRoot,
                env: { FLUXER_BOT_TOKEN: `Bearer ${secret}` },
                fetchImpl,
                ...envPrefix,
            }),
        ).toBe(1)
        expect(envPrefix.stdout()).not.toContain(secret)
        expect(envPrefix.stderr()).not.toContain(secret)
        expect(calls).toBe(0)
    })
})

describe("fluxerly verify read-only checks, custom --instance discovery and 429 immediate stop", () => {
    test("verifies bot token from .env against hosted Fluxer endpoints, supports --json and never leaks token", async () => {
        const root = temporaryDir()
        const botDir = join(root, "my-bot")
        mkdirSync(botDir, { recursive: true })
        const secret = "fluxer-secret-token-canary-12345"
        writeFileSync(
            join(botDir, ".env"),
            `# Comment\nFLUXER_BOT_TOKEN=ignored-first\nexport FLUXER_BOT_TOKEN="${secret}" # inline\n`,
        )

        const seen: {
            url: string
            method: string | undefined
            auth: string | null
            redirect: RequestRedirect | undefined
        }[] = []
        const fetchImpl: VerifyFetch = async (url, init) => {
            seen.push({ url, method: init.method, auth: readAuthHeader(init), redirect: init.redirect })
            if (url === "https://fluxer.com/api/v1/users/@me") {
                return jsonResponse({
                    id: "987654321012345678",
                    username: "ConductorBot",
                    discriminator: "0",
                    bot: true,
                })
            }
            if (url === "https://fluxer.com/api/v1/gateway/bot") {
                return jsonResponse({
                    url: "wss://gateway.fluxer.com",
                    shards: 2,
                    session_start_limit: { total: 1000, remaining: 997, reset_after: 14_400_000, max_concurrency: 1 },
                })
            }
            return jsonResponse({ message: "unexpected" }, { status: 404 })
        }

        // --json stays pure JSON without ANSI even on truecolor TTY
        const jsonStreams = captureCliStreams({ isTTY: true, columns: 100, rows: 30, depth: 24 })
        expect(
            await runVerifyCommand(["--dir", "my-bot", "--json"], {
                project: root,
                packageRoot: sdkRoot,
                env: { COLORTERM: "truecolor" },
                platform: "linux",
                fetchImpl,
                ...jsonStreams,
            }),
        ).toBe(0)
        expect(jsonStreams.stderr()).toBe("")
        expect(jsonStreams.stdout()).not.toContain("\x1b[")
        expect(jsonStreams.stdout()).not.toContain(secret)

        const report = JSON.parse(jsonStreams.stdout()) as VerifyJsonReport
        expect(report.schemaVersion).toBe(1)
        expect(report.ok).toBe(true)
        expect(report.tokenSource).toBe(".env")
        expect(report.apiBase).toBe("https://fluxer.com/api/v1")
        expect(report.user).toEqual({
            id: "987654321012345678",
            username: "ConductorBot",
            discriminator: null,
            bot: true,
        })
        expect(report.gateway).toEqual({
            url: "wss://gateway.fluxer.com",
            shards: 2,
            sessionStartLimit: { total: 1000, remaining: 997, resetAfterMs: 14_400_000, maxConcurrency: 1 },
        })
        expect(seen).toEqual([
            {
                url: "https://fluxer.com/api/v1/users/@me",
                method: "GET",
                auth: `Bot ${secret}`,
                redirect: "manual",
            },
            {
                url: "https://fluxer.com/api/v1/gateway/bot",
                method: "GET",
                auth: `Bot ${secret}`,
                redirect: "manual",
            },
        ])

        // Plain human output prints clear summary lines with prose rules satisfied and no secret
        const plainStreams = captureCliStreams()
        expect(
            await runVerifyCommand(["--dir=my-bot"], {
                project: root,
                packageRoot: sdkRoot,
                env: { NO_COLOR: "1" },
                platform: "linux",
                fetchImpl,
                ...plainStreams,
            }),
        ).toBe(0)
        const out = plainStreams.stdout()
        expect(out).toContain("ConductorBot")
        expect(out).toContain("wss://gateway.fluxer.com")
        expect(out).toContain("997/1000")
        expect(out).not.toContain(secret)
        for (const step of report.steps) {
            expect(step.message).toMatch(/^[A-Z]/)
            expect(step.message).not.toMatch(/\.$/)
            expect(step.message).not.toContain("\u2014")
        }
    })

    test("honors custom --instance discovery without sending Authorization to discovery and rejects protocol downgrades", async () => {
        const project = temporaryDir()
        const secret = "custom-instance-secret-999"
        const seen: { url: string; auth: string | null }[] = []

        const fetchImpl: VerifyFetch = async (url, init) => {
            seen.push({ url, auth: readAuthHeader(init) })
            if (url === "https://chat.example.com/.well-known/fluxer") {
                return new Response(null, {
                    status: 302,
                    headers: { location: "https://api.chat.example.com/.well-known/fluxer" },
                })
            }
            if (url === "https://api.chat.example.com/.well-known/fluxer") {
                return jsonResponse({
                    api_code_version: 1,
                    endpoints: {
                        api_public: "https://api.chat.example.com/api/",
                        gateway: "wss://gw.chat.example.com",
                    },
                })
            }
            if (url === "https://api.chat.example.com/api/v1/users/@me") {
                return jsonResponse({ id: "42", username: "SelfHostedBot", bot: true })
            }
            if (url === "https://api.chat.example.com/api/v1/gateway/bot") {
                return jsonResponse({ url: "wss://gw.chat.example.com", shards: 1 })
            }
            return jsonResponse({}, { status: 404 })
        }

        const okStreams = captureCliStreams()
        expect(
            await runVerifyCommand(["--instance", "https://chat.example.com/", "--json"], {
                project,
                packageRoot: sdkRoot,
                env: { FLUXER_BOT_TOKEN: secret },
                fetchImpl,
                ...okStreams,
            }),
        ).toBe(0)
        const report = JSON.parse(okStreams.stdout()) as VerifyJsonReport
        expect(report.ok).toBe(true)
        expect(report.instance).toBe("https://chat.example.com")
        expect(report.apiBase).toBe("https://api.chat.example.com/api/v1")
        expect(seen).toEqual([
            { url: "https://chat.example.com/.well-known/fluxer", auth: null },
            { url: "https://api.chat.example.com/.well-known/fluxer", auth: null },
            { url: "https://api.chat.example.com/api/v1/users/@me", auth: `Bot ${secret}` },
            { url: "https://api.chat.example.com/api/v1/gateway/bot", auth: `Bot ${secret}` },
        ])

        // Rejects HTTPS -> HTTP downgrade in advertised api_public
        const downgradeStreams = captureCliStreams()
        expect(
            await runVerifyCommand(["--instance", "https://chat.example.com", "--json"], {
                project,
                packageRoot: sdkRoot,
                env: { FLUXER_BOT_TOKEN: secret },
                fetchImpl: async () => jsonResponse({ endpoints: { api_public: "http://insecure.example.com/api" } }),
                ...downgradeStreams,
            }),
        ).toBe(1)
        const downgradeReport = JSON.parse(downgradeStreams.stdout()) as VerifyJsonReport
        expect(downgradeReport.ok).toBe(false)
        expect(downgradeReport.failureKind).toBe("protocol")

        // Rejects malformed --instance URL with path or credentials without leaking credentials in --json stdout
        const badInstance = captureCliStreams()
        expect(
            await runVerifyCommand(["--instance", "https://user:pass@chat.example.com"], {
                project,
                packageRoot: sdkRoot,
                env: { FLUXER_BOT_TOKEN: secret },
                fetchImpl,
                ...badInstance,
            }),
        ).toBe(1)
        expect(badInstance.stderr()).toContain("--instance")

        for (const { raw, leakedFragments } of [
            {
                raw: "https://alice:super-secret-instance-pass@chat.example.com",
                leakedFragments: ["alice", "super-secret-instance-pass"],
            },
            {
                raw: "http://alice:super-secret-instance-pass@chat.example.com:badport",
                leakedFragments: ["alice", "super-secret-instance-pass"],
            },
            {
                raw: "https://alice:super secret pass@chat.example.com",
                leakedFragments: ["alice", "super secret pass"],
            },
            {
                raw: "https://user%ZZ:secret'pass@chat.example.com",
                leakedFragments: ["user%ZZ", "secret'pass", "secret"],
            },
            {
                raw: "http://alice:super secret@chat.example.com:badport",
                leakedFragments: ["alice", "super secret"],
            },
            {
                raw: "https://user:secret'pass@token=abc",
                leakedFragments: ["user:", "secret'pass", "secret", "abc"],
            },
            {
                raw: "https://bob\t<>\"':tab-secret@chat.example.com:badport",
                leakedFragments: ["bob", "tab-secret"],
            },
            {
                raw: "https://u@1:sec'ret@chat.example.com/path@keep?q=a@b#frag@c",
                leakedFragments: ["u@1", "sec'ret"],
            },
            {
                raw: "https:///alice:super-secret@chat.example.com:badport",
                leakedFragments: ["alice", "super-secret"],
            },
            {
                raw: "https:////alice:super-secret@chat.example.com:badport",
                leakedFragments: ["alice", "super-secret"],
            },
            {
                raw: "///alice:super-secret@chat.example.com",
                leakedFragments: ["alice", "super-secret"],
            },
            {
                raw: "https://\t/alice:super-secret@chat.example.com:badport",
                leakedFragments: ["alice", "super-secret"],
            },
            {
                raw: "user_1:super-secret@chat.example.com",
                leakedFragments: ["user_1", "super-secret"],
            },
            {
                raw: "12345:super-secret@chat.example.com",
                leakedFragments: ["12345", "super-secret"],
            },
            {
                raw: "alice:super-secret@chat.example.com",
                leakedFragments: ["alice", "super-secret"],
            },
            {
                raw: "http:   //alice:super-secret@chat.example.com:badport",
                leakedFragments: ["alice", "super-secret"],
            },
            {
                raw: "\u0001https:/alice:super-secret@chat.example.com:badport",
                leakedFragments: ["alice", "super-secret"],
            },
        ]) {
            const jsonBadInstance = captureCliStreams()
            expect(
                await runVerifyCommand(["--instance", raw, "--json"], {
                    project,
                    packageRoot: sdkRoot,
                    env: { FLUXER_BOT_TOKEN: secret },
                    fetchImpl,
                    ...jsonBadInstance,
                }),
                raw,
            ).toBe(1)
            for (const fragment of leakedFragments) {
                expect(jsonBadInstance.stdout(), `${raw} json stdout leaked ${fragment}`).not.toContain(fragment)
                expect(jsonBadInstance.stderr(), `${raw} json stderr leaked ${fragment}`).not.toContain(fragment)
            }
            const badReport = JSON.parse(jsonBadInstance.stdout()) as VerifyJsonReport
            expect(badReport.ok).toBe(false)
            expect(badReport.failureKind).toBe("config")
            expect(badReport.instance, raw).toContain("[redacted]@")
            expect(badReport.instance, raw).not.toContain("user")
            expect(badReport.message, raw).not.toContain("user")

            const plainBadInstance = captureCliStreams()
            expect(
                await runVerifyCommand(["--instance", raw], {
                    project,
                    packageRoot: sdkRoot,
                    env: { FLUXER_BOT_TOKEN: secret },
                    fetchImpl,
                    ...plainBadInstance,
                }),
                `${raw} plain`,
            ).toBe(1)
            for (const fragment of leakedFragments) {
                expect(plainBadInstance.stdout(), `${raw} plain stdout leaked ${fragment}`).not.toContain(fragment)
                expect(plainBadInstance.stderr(), `${raw} plain stderr leaked ${fragment}`).not.toContain(fragment)
            }
        }
    })

    test("stops immediately on HTTP 429 without retrying and surfaces Retry-After", async () => {
        const project = temporaryDir()
        const secret = "rate-limit-canary-token"

        // 429 on /users/@me stops immediately and never calls /gateway/bot
        const userCalls: string[] = []
        const user429Streams = captureCliStreams()
        expect(
            await runVerifyCommand(["--json"], {
                project,
                packageRoot: sdkRoot,
                env: { FLUXER_BOT_TOKEN: secret },
                fetchImpl: async (url) => {
                    userCalls.push(url)
                    return jsonResponse(
                        { message: "Too many requests", retry_after: 12.5 },
                        { status: 429, headers: { "retry-after": "5" } },
                    )
                },
                ...user429Streams,
            }),
        ).toBe(1)
        expect(userCalls).toEqual(["https://fluxer.com/api/v1/users/@me"])
        const user429Report = JSON.parse(user429Streams.stdout()) as VerifyJsonReport
        expect(user429Report.ok).toBe(false)
        expect(user429Report.failureKind).toBe("rate_limit")
        expect(user429Report.status).toBe(429)
        // Takes the larger of header (5s) and body (12.5s -> 12500ms)
        expect(user429Report.retryAfterMs).toBe(12_500)
        expect(user429Report.message).toContain("Retry-After")

        // Plain mode surfaces Retry-After on stderr and never retries /gateway/bot
        const gatewayCalls: string[] = []
        const gw429Streams = captureCliStreams()
        expect(
            await runVerifyCommand([], {
                project,
                packageRoot: sdkRoot,
                env: { FLUXER_BOT_TOKEN: secret },
                fetchImpl: async (url) => {
                    gatewayCalls.push(url)
                    if (url.endsWith("/users/@me")) return jsonResponse({ id: "1", username: "Bot", bot: true })
                    return jsonResponse({}, { status: 429, headers: { "retry-after": "15" } })
                },
                ...gw429Streams,
            }),
        ).toBe(1)
        expect(gatewayCalls).toEqual(["https://fluxer.com/api/v1/users/@me", "https://fluxer.com/api/v1/gateway/bot"])
        expect(gw429Streams.stderr()).toContain("429")
        expect(gw429Streams.stderr()).toContain("15s")
        expect(gw429Streams.stderr()).not.toContain(secret)
    })

    test("handles 401 auth errors, non-bot accounts, redirects, network errors and timeouts while masking secrets", async () => {
        const project = temporaryDir()
        const secret = "mask-this-echoed-secret-token-42"

        // 401 echoing token stops before /gateway/bot and masks the token
        const authCalls: string[] = []
        const authStreams = captureCliStreams()
        expect(
            await runVerifyCommand(["--json"], {
                project,
                packageRoot: sdkRoot,
                env: { FLUXER_BOT_TOKEN: secret },
                fetchImpl: async (url) => {
                    authCalls.push(url)
                    return jsonResponse({ message: `Rejected token ${secret}` }, { status: 401 })
                },
                ...authStreams,
            }),
        ).toBe(1)
        expect(authCalls).toEqual(["https://fluxer.com/api/v1/users/@me"])
        expect(authStreams.stdout()).not.toContain(secret)
        const authReport = JSON.parse(authStreams.stdout()) as VerifyJsonReport
        expect(authReport.failureKind).toBe("auth")
        expect(authReport.status).toBe(401)
        expect(authReport.message).toContain("[redacted]")

        // Non-bot user account fails cleanly
        const nonBotStreams = captureCliStreams()
        expect(
            await runVerifyCommand(["--json"], {
                project,
                packageRoot: sdkRoot,
                env: { FLUXER_BOT_TOKEN: secret },
                fetchImpl: async () => jsonResponse({ id: "10", username: "HumanUser", bot: false }),
                ...nonBotStreams,
            }),
        ).toBe(1)
        expect((JSON.parse(nonBotStreams.stdout()) as VerifyJsonReport).failureKind).toBe("auth")

        // Credentialed redirect on /users/@me is rejected
        const redirectStreams = captureCliStreams()
        expect(
            await runVerifyCommand(["--json"], {
                project,
                packageRoot: sdkRoot,
                env: { FLUXER_BOT_TOKEN: secret },
                fetchImpl: async () =>
                    new Response(null, { status: 302, headers: { location: "https://evil.example" } }),
                ...redirectStreams,
            }),
        ).toBe(1)
        expect((JSON.parse(redirectStreams.stdout()) as VerifyJsonReport).failureKind).toBe("protocol")

        // Network error mentioning token is masked
        const netStreams = captureCliStreams()
        expect(
            await runVerifyCommand([], {
                project,
                packageRoot: sdkRoot,
                env: { FLUXER_BOT_TOKEN: secret },
                fetchImpl: async () => {
                    throw new Error(`connect ECONNREFUSED Authorization: Bot ${secret}`)
                },
                ...netStreams,
            }),
        ).toBe(1)
        expect(netStreams.stderr()).not.toContain(secret)
        expect(netStreams.stderr()).toContain("Network request failed")

        // Timeout aborts in-flight fetch cleanly
        const timeoutStreams = captureCliStreams()
        expect(
            await runVerifyCommand(["--timeout", "25", "--json"], {
                project,
                packageRoot: sdkRoot,
                env: { FLUXER_BOT_TOKEN: secret },
                fetchImpl: async (_url, init) =>
                    new Promise<Response>((_resolve, reject) => {
                        init.signal?.addEventListener("abort", () => reject(new Error("Aborted")), { once: true })
                    }),
                ...timeoutStreams,
            }),
        ).toBe(1)
        const timeoutReport = JSON.parse(timeoutStreams.stdout()) as VerifyJsonReport
        expect(timeoutReport.ok).toBe(false)
        expect(timeoutReport.failureKind).toBe("timeout")

        // Timeout firing while streaming a response body reports failureKind "timeout" (not "protocol")
        const stalledBodyResponse = () =>
            new Response(
                new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.enqueue(new TextEncoder().encode('{"partial":'))
                    },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
            )

        const authStreamTimeout = captureCliStreams()
        expect(
            await runVerifyCommand(["--timeout", "30", "--json"], {
                project,
                packageRoot: sdkRoot,
                env: { FLUXER_BOT_TOKEN: secret },
                fetchImpl: async () => stalledBodyResponse(),
                ...authStreamTimeout,
            }),
        ).toBe(1)
        const authStreamReport = JSON.parse(authStreamTimeout.stdout()) as VerifyJsonReport
        expect(authStreamReport.ok).toBe(false)
        expect(authStreamReport.failureKind).toBe("timeout")

        const discoveryStreamTimeout = captureCliStreams()
        expect(
            await runVerifyCommand(["--instance", "https://chat.example.com", "--timeout", "30", "--json"], {
                project,
                packageRoot: sdkRoot,
                env: { FLUXER_BOT_TOKEN: secret },
                fetchImpl: async () => stalledBodyResponse(),
                ...discoveryStreamTimeout,
            }),
        ).toBe(1)
        const discoveryStreamReport = JSON.parse(discoveryStreamTimeout.stdout()) as VerifyJsonReport
        expect(discoveryStreamReport.ok).toBe(false)
        expect(discoveryStreamReport.failureKind).toBe("timeout")
    })

    test("works end-to-end against a local loopback server using defaultHttpTransport", async () => {
        const project = temporaryDir()
        const secret = "loopback-verify-token-888"
        const host = await fixtureHost()
        const server = createServer((req, res) => {
            const origin = `http://${host}:${(server.address() as { port: number }).port}`
            if (req.url === "/.well-known/fluxer") {
                if (req.headers.authorization !== undefined) {
                    res.writeHead(400).end("discovery must not receive authorization")
                    return
                }
                res.writeHead(200, { "content-type": "application/json" })
                res.end(JSON.stringify({ api_code_version: 1, endpoints: { api_public: `${origin}/api` } }))
                return
            }
            if (req.headers.authorization !== `Bot ${secret}`) {
                res.writeHead(401, { "content-type": "application/json" })
                res.end(JSON.stringify({ message: "Unauthorized" }))
                return
            }
            if (req.url === "/api/v1/users/@me") {
                res.writeHead(200, { "content-type": "application/json" })
                res.end(JSON.stringify({ id: "555", username: "LoopbackBot", bot: true }))
                return
            }
            if (req.url === "/api/v1/gateway/bot") {
                res.writeHead(200, { "content-type": "application/json" })
                res.end(
                    JSON.stringify({
                        url: `ws://${host}:${(server.address() as { port: number }).port}/gw`,
                        shards: 1,
                        session_start_limit: { total: 1000, remaining: 999, reset_after: 1000, max_concurrency: 1 },
                    }),
                )
                return
            }
            res.writeHead(404).end()
        })
        server.listen(0, host)
        await once(server, "listening")
        const port = (server.address() as { port: number }).port
        const origin = `http://${host}:${port}`
        try {
            const streams = captureCliStreams()
            expect(
                await runVerifyCommand(["--instance", origin, "--json"], {
                    project,
                    packageRoot: sdkRoot,
                    env: { FLUXER_BOT_TOKEN: secret },
                    ...streams,
                }),
            ).toBe(0)
            const report = JSON.parse(streams.stdout()) as VerifyJsonReport
            expect(report.ok).toBe(true)
            expect(report.user?.username).toBe("LoopbackBot")
            expect(report.gateway?.shards).toBe(1)
            expect(streams.stdout()).not.toContain(secret)
        } finally {
            server.close()
        }
    })
})
