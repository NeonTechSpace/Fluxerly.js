// @ts-check
// Runs the whole live suite on the newest nightly before anyone asks for a release, so a release run finds its passes
// already recorded: node scripts/live-ahead.js <folder>. Meant for a schedule that a maintainer set up on the machine
// with the sandbox's env file, see "Test ahead" in tests/live/README.md.
//
// The nightly's own source is checked out into <folder>, away from the working tree, while the env file, locks, pacing
// and passes stay in this SDK folder. Each nightly is run once: A failed or rate-limited run is not repeated before the
// next nightly, because the release run repeats what failed. A run that was asked to stop with SIGTERM goes on at the
// next start, and while another live run holds a sandbox lock nothing starts
import { execFileSync, spawn } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const sdkRoot = fileURLToPath(new URL("../", import.meta.url))
const recordPath = join(sdkRoot, ".env.test.ahead.json")
const packageName = "@neontechspace/fluxerly"

/**
 * Why nothing runs for this nightly, or undefined when it is due
 * @param {{ version: string, tested: string | undefined, files: readonly string[] }} state
 */
export function notDue({ version, tested, files }) {
    if (!/^\d+\.\d+\.\d+-nightly\.\d{8}\.\d+$/.test(version)) return `${version || "The npm tag"} is not a nightly`
    if (tested === version) return `${version} was already tested`
    if (files.some((name) => name.startsWith(".env.test.local.lock"))) return "Another live run holds a sandbox lock"
    return undefined
}

/** @returns {string | undefined} */
function testedVersion() {
    try {
        return JSON.parse(readFileSync(recordPath, "utf8")).version
    } catch {
        // allow-silent: Without a readable record the nightly counts as untested, and its passes still prevent a rerun
        return undefined
    }
}

/** @param {string} folder */
async function main(folder) {
    const version = execFileSync("npm", ["view", packageName, "dist-tags.nightly"], { encoding: "utf8" }).trim()
    const reason = notDue({ version, tested: testedVersion(), files: readdirSync(sdkRoot) })
    if (reason) {
        console.log(`${reason}, so nothing runs`)
        return 0
    }
    /** @param {string[]} args */
    const git = (...args) => execFileSync("git", args, { cwd: folder, stdio: ["ignore", "ignore", "inherit"] })
    mkdirSync(folder, { recursive: true })
    if (!existsSync(join(folder, ".git"))) {
        const origin = execFileSync("git", ["remote", "get-url", "origin"], { cwd: sdkRoot, encoding: "utf8" }).trim()
        git("init", "--quiet")
        git("remote", "add", "origin", origin)
    }
    git("fetch", "--quiet", "--depth", "1", "origin", `refs/tags/v${version}`)
    git("checkout", "--quiet", "--force", "--detach", "FETCH_HEAD")
    const projects = join(folder, "projects")
    if (!existsSync(join(projects, "sdk/scripts/live-ahead.js"))) {
        console.log(`${version} is older than this script and cannot share its passes, so nothing runs`)
        return 0
    }
    execFileSync("pnpm", ["install", "--frozen-lockfile", "--prefer-offline", "--filter", packageName], {
        cwd: projects,
        env: { ...process.env, CI: "true" },
        stdio: ["ignore", "ignore", "inherit"],
    })
    console.log(`Testing ${version}`)
    let stopped = false
    const code = await new Promise((done) => {
        const run = spawn(process.execPath, ["tests/live/run-all.js", "--full"], {
            cwd: join(projects, "sdk"),
            env: { ...process.env, FLUXERLY_LIVE_STATE_ROOT: sdkRoot },
            stdio: ["ignore", "inherit", "inherit"],
        })
        process.on("SIGTERM", () => {
            stopped = true
            run.kill("SIGTERM")
        })
        run.on("error", () => done(1))
        run.on("close", (result) => done(result ?? 1))
    })
    if (stopped) {
        console.log("Stopped on request, so the next start goes on with the categories that are left")
        return 0
    }
    writeFileSync(recordPath, `${JSON.stringify({ version, passed: code === 0, at: new Date().toISOString() })}\n`)
    return code
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
    const folder = process.argv[2]
    if (!folder || process.argv.length !== 3) {
        console.error("Usage: node scripts/live-ahead.js <folder for the nightly's checkout>")
        process.exitCode = 1
    } else process.exitCode = await main(resolve(folder))
}
