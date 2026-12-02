import { spawn } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { expect, test, vi } from "vitest"
import { copyHarnessSupport } from "./support/fixture-root.js"
import { jsonLines } from "./support/json-lines.js"

const childTimeoutMs = 60_000
// Allow every sequential child its own limit, plus one child limit for fixture setup and cleanup
vi.setConfig({ testTimeout: (1 + 1) * childTimeoutMs })

const temporaryParent = realpathSync(tmpdir())
const fakeToken = "200.fixture-only-not-a-credential"

function removeRoot(root: string): void {
    const target = realpathSync(root)
    expect(dirname(target)).toBe(temporaryParent)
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

function runNodeChild(root: string, args: readonly string[]): Promise<ChildResult> {
    return new Promise((resolvePromise) => {
        const child = spawn(process.execPath, args, {
            cwd: root,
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

function fixture(applicationId = "200") {
    const root = mkdtempSync(join(temporaryParent, "fluxerly-probe-tests-"))
    mkdirSync(join(root, "tests/live"), { recursive: true })
    copyFileSync(new URL("./sandbox.js", import.meta.url), join(root, "tests/live/sandbox.mjs"))
    copyHarnessSupport(root)
    writeFileSync(
        join(root, ".env.test.local"),
        [
            "FLUXER_TEST_GUILD_ID=100",
            `FLUXER_TEST_APPLICATION_ID=${applicationId}`,
            `FLUXER_TEST_BOT_TOKEN=${fakeToken}`,
        ].join("\n"),
    )
    return root
}

async function run(root: string, fetchBody: string) {
    try {
        writeFileSync(
            join(root, "boundaries.mjs"),
            `
    globalThis.fetch = async (url) => { console.log("HTTP_ATTEMPT"); ${fetchBody} }
    globalThis.WebSocket = class { constructor() { console.log("SOCKET_ATTEMPT"); throw Error("Forbidden socket") } }
  `,
        )
        const child = await runNodeChild(root, ["--import", "./boundaries.mjs", "tests/live/sandbox.mjs"])
        expect(child.error).toBeUndefined()
        expect(child.status).toBe(1)
        expect(child.stdout + child.stderr).not.toContain(fakeToken)
        expect(child.stdout).not.toContain("SOCKET_ATTEMPT")
        return child.stdout
    } finally {
        removeRoot(root)
    }
}

const refused = (check: string) => expect.objectContaining({ check, passed: false })

test.concurrent("live probe rejects mismatched local application configuration before HTTP", async () => {
    const output = await run(fixture("201"), "throw Error('Unexpected request')")
    expect(jsonLines(output)).toContainEqual(refused("configured_application"))
    expect(output).not.toContain("HTTP_ATTEMPT")
})

test.concurrent("live probe stops after a mismatched authenticated application response", async () => {
    const output = await run(fixture(), 'return Response.json({ id: "201" })')
    expect(jsonLines(output)).toContainEqual(refused("application_identity"))
    expect(output.match(/HTTP_ATTEMPT/g)).toHaveLength(1)
})

test.concurrent("live probe excludes private transport errors from its output", async () => {
    const output = await run(fixture(), `throw Error(${JSON.stringify(fakeToken)})`)
    expect(jsonLines(output)).toContainEqual(refused("application_identity"))
})

test.concurrent("live probe rejects discovery that would send credentials to another gateway", async () => {
    const output = await run(
        fixture(),
        `
    const responses = {
      "/api/v1/applications/@me": { id: "200", bot: { id: "300" } },
      "/api/v1/users/@me": { id: "300", bot: true },
      "/api/v1/guilds/100": { id: "100" },
      "/api/v1/gateway/bot": { url: "wss://example.invalid" },
    }
    return Response.json(responses[new URL(url).pathname])
  `,
    )
    expect(jsonLines(output)).toContainEqual(refused("gateway_endpoint"))
    expect(output.match(/HTTP_ATTEMPT/g)).toHaveLength(4)
})
