import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { fileURLToPath } from "node:url"
import { runBounded } from "../../../scripts/concurrency.mjs"
import { stageReleaseAsync } from "../../scripts/packages.js"
import { readCandidate } from "../../../release/candidate.js"

const sdk = fileURLToPath(new URL("../../", import.meta.url))
const fluxerNetworkGuard = `--import=${new URL("../../../scripts/no-fluxer-network.mjs", import.meta.url).href}`
const source = JSON.parse(readFileSync(join(sdk, "package.json"), "utf8"))

function withFluxerNetworkGuard(env = process.env) {
    const existing = env.NODE_OPTIONS?.trim()
    if (existing?.includes(fluxerNetworkGuard)) return env
    return { ...env, NODE_OPTIONS: existing ? `${existing} ${fluxerNetworkGuard}` : fluxerNetworkGuard }
}

function spawnCapture(args, cwd, timeout = 120_000) {
    return new Promise((done, fail) => {
        const child = spawn(process.execPath, args, {
            cwd,
            env: withFluxerNetworkGuard(process.env),
            windowsHide: true,
        })
        const stdoutChunks = []
        const stderrChunks = []
        let timedOut = false
        let settled = false
        const timer = setTimeout(() => {
            timedOut = true
            child.kill()
        }, timeout)
        child.stdout.on("data", (chunk) => stdoutChunks.push(chunk))
        child.stderr.on("data", (chunk) => stderrChunks.push(chunk))
        const finish = (error, status, signal) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            const stdout = Buffer.concat(stdoutChunks).toString("utf8")
            const stderr = Buffer.concat(stderrChunks).toString("utf8")
            const failure =
                error ?? (timedOut ? Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" }) : undefined)
            if (failure) {
                fail(
                    Object.assign(
                        new Error(
                            `Command failed (${String(failure)}): ${[process.execPath, ...args].join(" ")}\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`,
                            { cause: failure },
                        ),
                        { status, signal, stdout, stderr },
                    ),
                )
                return
            }
            done({ status, signal, stdout, stderr })
        }
        child.on("error", (error) => finish(error, null, null))
        child.on("close", (code, signal) => finish(undefined, code, signal))
    })
}

async function runAsync(args, cwd, timeout = 120_000) {
    const result = await spawnCapture(args, cwd, timeout)
    if (result.status !== 0) {
        throw Object.assign(
            new Error(
                `Command failed (exit ${result.status ?? result.signal}): ${[process.execPath, ...args].join(" ")}\n--- stdout ---\n${result.stdout}\n--- stderr ---\n${result.stderr}`,
            ),
            result,
        )
    }
    return result.stdout
}

const require = createRequire(import.meta.url)
const npmManifest = require("npm/package.json")
assert.match(source.devDependencies.npm, /^\d+\.\d+\.\d+$/, "Pin the npm consumer-test CLI exactly")
const npm = join(dirname(require.resolve("npm/package.json")), npmManifest.bin.npm)
const args = process.argv.slice(2)
if (args.length && (args.length !== 2 || args[0] !== "--candidate" || !isAbsolute(args[1])))
    throw new Error("Use no arguments or --candidate ABSOLUTE_DIRECTORY")
const candidate = args.length ? await readCandidate(args[1]) : null
// A nightly version exists only in its candidate, never in the checked source manifest
if (
    candidate &&
    (candidate.name !== source.name || (candidate.channel !== "nightly" && candidate.version !== source.version))
)
    throw new Error("Candidate identity does not match the checked source")
const root = realpathSync(tmpdir())
const temporary = mkdtempSync(join(root, "fluxerly-npm-package-check-"))
let stagePromise
try {
    stagePromise = candidate
        ? Promise.resolve({ npm: { tarball: join(args[1], "sdk.tgz"), directory: join(args[1], "npm") } })
        : stageReleaseAsync({ version: source.version, output: join(temporary, "artifacts") })
    stagePromise.catch(() => undefined)

    const [npmVersionOutput, staged] = await Promise.all([runAsync([npm, "--version"], temporary), stagePromise])
    const npmVersion = npmVersionOutput.trim()
    assert.equal(npmVersion, source.devDependencies.npm, "Use the pinned npm CLI on the selected Node runtime")
    console.log(`npm packed peer check runtime: Node ${process.version}, npm ${npmVersion}`)

    const files = candidate
        ? Object.keys(candidate.files)
        : (staged.npm.files ?? JSON.parse(readFileSync(staged.manifestPath, "utf8")).npm).map((file) => file.path)
    const stagedBuffersPromise =
        staged.npm.buffers instanceof Map
            ? Promise.resolve(staged.npm.buffers)
            : runBounded(files, 64, async (file) => [file, await readFile(join(staged.npm.directory, file))]).then(
                  (entries) => new Map(entries),
              )
    stagedBuffersPromise.catch(() => undefined)

    const checkConsumer = async (kind) => {
        const consumer = join(temporary, kind)
        mkdirSync(consumer)
        const dependencies = { [source.name]: `file:${staged.npm.tarball.replaceAll("\\", "/")}` }
        if (kind === "effect") dependencies.effect = source.peerDependencies.effect
        if (kind === "incompatible") {
            const fixture = join(temporary, "incompatible-effect")
            mkdirSync(fixture)
            writeFileSync(join(fixture, "package.json"), JSON.stringify({ name: "effect", version: "4.0.0-rc.116" }))
            dependencies.effect = `file:${fixture.replaceAll("\\", "/")}`
        }
        writeFileSync(join(consumer, "package.json"), JSON.stringify({ private: true, type: "module", dependencies }))
        const install = [
            npm,
            "install",
            "--ignore-scripts",
            "--strict-peer-deps",
            "--no-audit",
            "--no-fund",
            "--cache",
            join(temporary, `cache-${kind}`),
        ]
        const result = await spawnCapture(install, consumer, 120_000)
        if (kind === "incompatible") {
            assert.notEqual(result.status, 0)
            assert.match(result.stdout + result.stderr, /ERESOLVE/)
            console.log("npm strict peer install rejected an Effect version outside the peer range")
            return
        }
        assert.equal(result.status, 0, result.stdout + result.stderr)
        const installed = join(consumer, "node_modules", source.name)
        assert.equal(
            existsSync(join(consumer, "node_modules/typescript")),
            false,
            "JavaScript usage must not install TypeScript",
        )
        const program =
            kind === "default"
                ? `import { createClient } from ${JSON.stringify(source.name)}; const client = createClient({ token: "fixture" }); (await client.shutdown())._unsafeUnwrap()`
                : `import { Effect } from "effect"; import { createClient } from ${JSON.stringify(`${source.name}/effect`)}; import { createRequire } from "node:module"; import { resolve } from "node:path"; const app = createRequire(resolve("package.json")); const sdk = createRequire(resolve("node_modules/${source.name}/package.json")); if (app.resolve("effect") !== sdk.resolve("effect")) throw Error("Separate Effect runtime"); await Effect.runPromise(Effect.scoped(createClient({ token: "fixture" })))`
        // The testing entry point connects its real client to the in-memory Fluxer and cleans up without network access
        const testing =
            kind === "default"
                ? `import { createTestClient } from ${JSON.stringify(`${source.name}/testing`)}; const test = createTestClient(); await test.ready(); await test.shutdown(); if (test.client.state !== "Closed") throw Error("Test client stayed open")`
                : `import { Effect } from "effect"; import { createTestClient } from ${JSON.stringify(`${source.name}/effect/testing`)}; const test = await Effect.runPromise(Effect.scoped(Effect.tap(createTestClient(), (test) => test.ready()))); if (test.client.state !== "Closed") throw Error("Test client stayed open")`
        const subpathSpecifiers = ["core", "edge", "preflight", "panels", "bulk", "health", "otel"].map(
            (name) => `${source.name}/${name}`,
        )
        const subpaths = `for (const specifier of ${JSON.stringify(subpathSpecifiers)}) { const mod = await import(specifier); if (!Object.values(mod).some((value) => typeof value === "function")) throw Error(specifier + " exports no functions") }`
        const verifyInstalledFiles = async () => {
            const stagedBuffers = await stagedBuffersPromise
            await runBounded(files, 64, async (file) => {
                const expected = stagedBuffers.get(file)
                assert.ok(expected !== undefined, `Missing cached staged bytes for ${file}`)
                const actual = await readFile(join(installed, file))
                if (!actual.equals(expected)) {
                    assert.deepEqual(actual, expected, `Packed bytes differ from staged ${file}`)
                }
            })
        }
        await Promise.all([
            verifyInstalledFiles(),
            runAsync(["--input-type=module", "--eval", program], consumer, 10_000),
            runAsync(["--input-type=module", "--eval", testing], consumer, 10_000),
            runAsync(["--input-type=module", "--eval", subpaths], consumer, 10_000),
        ])
        console.log(`npm ${kind} automatic/runtime peer consumer passed`)
    }

    await Promise.all([stagedBuffersPromise, ...["default", "effect", "incompatible"].map(checkConsumer)])
} finally {
    await stagePromise?.catch(() => undefined)
    assert.equal(dirname(realpathSync(temporary)), root)
    rmSync(temporary, { recursive: true })
}
