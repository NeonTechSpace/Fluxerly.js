import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { assertReleaseSupport, validateReleaseSupport } from "../support.js"

const cli = fileURLToPath(new URL("../cli.js", import.meta.url))
const sentinel = `
    import fs from "node:fs/promises"
    import childProcess from "node:child_process"
    import { syncBuiltinESMExports } from "node:module"
    const unexpected = () => { throw new Error("Unexpected release boundary access") }
    for (const name of ["readFile", "writeFile", "open", "cp", "mkdtemp", "mkdir", "rm", "unlink"])
        fs[name] = unexpected
    childProcess.spawn = unexpected
    childProcess.spawnSync = unexpected
    globalThis.fetch = unexpected
    syncBuiltinESMExports()
`

test("Release support succeeds locally and malformed release commands still stop before effects", () => {
    for (const [args, status, reason] of [
        [["check-support"], 0, undefined],
        [["version", "--epoch", "bogus", "--channel", "rc"], 1, /Epoch/],
        [["plan", "--channel", "nightly", "--line", "1000.0"], 1, /no epoch or line/],
        [["plan", "--channel", "nightly", "--epoch", "2000"], 1, /no epoch or line/],
        [["plan", "--channel", "nightly", "--date", "2026-10-19", "--number", "1"], 1, /YYYYMMDD/],
        [["plan", "--channel", "nightly", "--date", "20261019", "--number", "x"], 1, /number/],
        [["plan", "--channel", "rc", "--date", "20261019"], 1, /Only a nightly plan takes a date and a number/],
        [["prepare"], 1, /--output/],
        [["status", "nonexistent-candidate"], 1, /--checksum/],
        [["verify", "nonexistent-candidate"], 1, /--checksum/],
        [["publish", "nonexistent-candidate"], 1, /--checksum/],
    ]) {
        const result = spawnSync(
            process.execPath,
            ["--import", `data:text/javascript,${encodeURIComponent(sentinel)}`, cli, ...args],
            {
                encoding: "utf8",
                timeout: 10_000,
                windowsHide: true,
                env: {
                    ...process.env,
                    NPM_TOKEN: "test-placeholder",
                    NODE_AUTH_TOKEN: "test-placeholder",
                    npm_execpath: "nonexistent-publisher",
                },
            },
        )
        assert.ifError(result.error)
        assert.equal(result.status, status, `${args[0]}: ${result.stderr}`)
        assert.doesNotMatch(result.stderr, /Unexpected release boundary access/, args[0])
        if (reason) {
            assert.equal(result.stdout, "", args[0])
            assert.match(result.stderr, reason, args[0])
        } else {
            assert.notEqual(result.stdout.trim(), "", args[0])
            assert.equal(result.stderr, "", args[0])
        }
    }
})

test("Release support permits a newer stable Effect development version within the peer range", () => {
    const sdk = { peerDependencies: { effect: "^4.0.0" }, devDependencies: { effect: "4.0.0" } }
    assert.doesNotThrow(() => validateReleaseSupport(sdk))
    for (const effect of ["4.0.1", "4.1.0"])
        assert.doesNotThrow(() => validateReleaseSupport({ ...sdk, devDependencies: { effect } }))
    for (const changed of [
        { ...sdk, peerDependencies: {} },
        // An exact peer rejects compatible applications, and a prerelease is not a supported Effect version
        { ...sdk, peerDependencies: { effect: "4.0.0" } },
        { peerDependencies: { effect: "^4.0.0-rc.117" }, devDependencies: { effect: "4.0.0-rc.117" } },
        { ...sdk, peerDependencies: { effect: ">=4.0.0" } },
        // Development must remain a stable release inside the supported range
        { ...sdk, devDependencies: { effect: "5.0.0" } },
        { ...sdk, devDependencies: { effect: "4.0.1-rc.0" } },
        { ...sdk, peerDependencies: { effect: "^4.0.1" } },
        { ...sdk, devDependencies: { effect: "^4.0.0" } },
        { ...sdk, peerDependenciesMeta: { effect: { optional: true } } },
    ])
        assert.throws(() => validateReleaseSupport(changed), /exact Effect development version/)
})

test("The support gate leaves local planning, fragment authoring and every command on a prepared candidate available", (t) => {
    // An unsupported SDK manifest makes every gated command fail, so only ungated commands can pass
    const readFileSync = fs.readFileSync
    t.mock.method(fs, "readFileSync", (path, ...rest) =>
        String(path).replaceAll("\\", "/").endsWith("/sdk/package.json")
            ? JSON.stringify({ peerDependencies: {} })
            : readFileSync(path, ...rest),
    )
    syncBuiltinESMExports()
    t.after(() => {
        t.mock.restoreAll()
        syncBuiltinESMExports()
    })
    // A candidate waiting for publication was checked from its own source, so a later main can't block it
    for (const action of ["plan", "changeset", "inspect", "verify", "publish", "status"])
        assert.doesNotThrow(() => assertReleaseSupport(action), action)
    for (const action of ["check-support", "version", "prepare"])
        assert.throws(() => assertReleaseSupport(action), /exact Effect development version/, action)
})
