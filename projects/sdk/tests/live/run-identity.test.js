import { readFileSync } from "node:fs"
import { expect, test } from "vitest"
import { runIdentityValue, runIdentityVariable, runVerifiedBotId, sandboxBotId } from "./support/harness.js"

const sandbox = { token: "synthetic-token-value", applicationId: "111111111111111111", guildId: "222222222222222222" }
const botId = "333333333333333333"

// Catches: A harness that skipped its identity reads on a value from another run, another env file or a hand-set
// environment variable, so it could act on a server nobody verified
test("a run identity counts only for the runner that verified this exact sandbox env", () => {
    const value = runIdentityValue(botId, sandbox, 4242)
    expect(runVerifiedBotId(sandbox, { value, parent: 4242 })).toBe(botId)
    // The value holds no credential
    expect(value).not.toContain(sandbox.token)
    // Another parent process, token, application or server does not count
    expect(runVerifiedBotId(sandbox, { value, parent: 4243 })).toBeUndefined()
    for (const changed of [
        { ...sandbox, token: "other-synthetic-token" },
        { ...sandbox, applicationId: "111111111111111112" },
        { ...sandbox, guildId: "222222222222222223" },
    ])
        expect(runVerifiedBotId(changed, { value, parent: 4242 })).toBeUndefined()
    // A changed bot ID or digest, a missing value and malformed values do not count
    const [runner, , key, mac] = value.split(":")
    expect(
        runVerifiedBotId(sandbox, { value: [runner, "444444444444444444", key, mac].join(":"), parent: 4242 }),
    ).toBeUndefined()
    expect(
        runVerifiedBotId(sandbox, { value: [runner, botId, key, `${mac}A`].join(":"), parent: 4242 }),
    ).toBeUndefined()
    for (const malformed of [undefined, "", "4242", `${value}:extra`])
        expect(runVerifiedBotId(sandbox, { value: malformed, parent: 4242 })).toBeUndefined()
})

test("sandboxBotId skips identity reads under a valid runner identity and falls back to all three reads standalone", async () => {
    const previous = process.env[runIdentityVariable]
    const reads = []
    const read = async (path) => {
        reads.push(path)
        if (path === "/applications/@me" || path === "/oauth2/applications/@me")
            return { id: sandbox.applicationId, bot: { id: botId } }
        if (path === "/users/@me") return { id: botId, bot: true }
        if (path === `/guilds/${sandbox.guildId}`) return { id: sandbox.guildId }
        throw new Error(`Unexpected read path: ${path}`)
    }
    try {
        process.env[runIdentityVariable] = runIdentityValue(botId, sandbox, process.ppid)
        expect(await sandboxBotId(read, sandbox)).toBe(botId)
        expect(reads).toEqual([])

        // Standalone invocation without a runner identity performs all three reads
        delete process.env[runIdentityVariable]
        expect(await sandboxBotId(read, { ...sandbox, applicationPath: "/oauth2/applications/@me" })).toBe(botId)
        expect(reads).toEqual(["/oauth2/applications/@me", "/users/@me", `/guilds/${sandbox.guildId}`])
    } finally {
        if (previous === undefined) delete process.env[runIdentityVariable]
        else process.env[runIdentityVariable] = previous
    }
})

// Catches: A botId-only harness regressing back to verifySandboxIdentity and spending three redundant paced HTTP
// requests per mode under run-all.js
test("every botId-only harness uses sandboxBotId rather than verifySandboxIdentity", () => {
    const botIdOnlyHarnesses = [
        "bot-runner.js",
        "consumer-operations.js",
        "gateway-capture.js",
        "member-chunks.js",
        "recovery-window.js",
        "sharding.js",
        "supervisor.js",
        "threads.js",
        "webhooks.js",
    ]
    for (const harness of botIdOnlyHarnesses) {
        const source = readFileSync(new URL(harness, import.meta.url), "utf8")
        expect(source, `${harness} must use sandboxBotId`).toContain("sandboxBotId")
        expect(source, `${harness} must not call verifySandboxIdentity`).not.toContain("verifySandboxIdentity")
    }
})
