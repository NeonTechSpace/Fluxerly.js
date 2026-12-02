import { spawn } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { expect, test, vi } from "vitest"
import { copyHarnessSupport } from "./support/fixture-root.js"
import { jsonLines } from "./support/json-lines.js"

const childTimeoutMs = 60_000
// Allow every sequential child its own limit, plus one child limit for fixture setup and cleanup
vi.setConfig({ testTimeout: (3 + 1) * childTimeoutMs })

const parent = realpathSync(tmpdir())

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

// Harnesses that refuse before any HTTP request. A row with a process-only target also refuses a missing or invalid
// current selection, and every row preserves a lock held by another run
const harnesses: readonly {
    readonly script: string
    readonly helper?: string
    readonly target?: { readonly variable: string; readonly selected: string; readonly rejected: readonly string[] }
    readonly args: readonly string[]
}[] = [
    {
        script: "role-display-reset",
        helper: "guild-fixture",
        target: { variable: "FLUXER_TEST_ROLE_RESET_GUILD_ID", selected: "100", rejected: ["invalid", "101"] },
        args: ["default"],
    },
    {
        script: "typing-interactive",
        helper: "channel-fixture",
        target: { variable: "FLUXER_TEST_TYPING_USER_ID", selected: "400", rejected: ["invalid"] },
        args: [],
    },
    {
        script: "presence",
        target: { variable: "FLUXER_TEST_PRESENCE_USER_ID", selected: "400", rejected: ["invalid"] },
        args: ["default"],
    },
    { script: "sandbox", args: [] },
]

for (const { script, helper, target, args } of harnesses) {
    async function run(currentSelection?: string, existingLock = false) {
        const root = mkdtempSync(join(parent, "fluxerly-manual-live-"))
        try {
            mkdirSync(join(root, "tests/live"), { recursive: true })
            copyFileSync(new URL(`./${script}.js`, import.meta.url), join(root, `tests/live/${script}.mjs`))
            if (helper)
                copyFileSync(new URL(`./${helper}.mjs`, import.meta.url), join(root, `tests/live/${helper}.mjs`))
            copyHarnessSupport(root)
            const credential = "200.fixture-not-a-credential"
            writeFileSync(
                join(root, ".env.test.local"),
                [
                    "FLUXER_TEST_GUILD_ID=100",
                    "FLUXER_TEST_APPLICATION_ID=200",
                    `FLUXER_TEST_BOT_TOKEN=${credential}`,
                    ...(target ? [`${target.variable}=${target.selected}`] : []),
                    "",
                ].join("\n"),
            )
            writeFileSync(
                join(root, "trap.mjs"),
                'globalThis.fetch = () => { console.log("HTTP_ATTEMPT"); throw Error("Forbidden request") }',
            )
            if (existingLock) writeFileSync(join(root, ".env.test.local.lock"), "another-run")
            const env = { ...process.env }
            if (target) delete env[target.variable]
            if (target && currentSelection !== undefined) env[target.variable] = currentSelection
            const result = await runNodeChild(
                root,
                ["--import", "./trap.mjs", `tests/live/${script}.mjs`, ...args],
                env,
            )
            expect(result.error).toBeUndefined()
            expect(result.status).toBe(1)
            const output = result.stdout + result.stderr
            expect(output).not.toContain(credential)
            expect(output).not.toContain("HTTP_ATTEMPT")
            if (existingLock) expect(readFileSync(join(root, ".env.test.local.lock"), "utf8")).toBe("another-run")
            return jsonLines(output)
        } finally {
            removeRoot(root)
        }
    }
    const refused = (check: string) => expect.objectContaining({ check, passed: false })
    if (target)
        test.concurrent(`${script} requires process-only current target selection before HTTP`, async () => {
            const results = await Promise.all([run(), ...target.rejected.map((selection) => run(selection))])
            for (const lines of results) expect(lines).toContainEqual(refused("configuration"))
        })
    test.concurrent(`${script} preserves another live run's lock without HTTP`, async () => {
        expect(await run(target?.selected, true)).toContainEqual(refused("sandbox_lock"))
    })
}
