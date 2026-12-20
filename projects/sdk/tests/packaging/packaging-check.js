import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
    copyFileSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs"
import { SourceMap } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { packageManifest, prepareNpmPackage, validateVersion } from "../../scripts/packages.js"
import { assertSubpathImportIsolation, collectSubpathIsolationViolations } from "./subpath-isolation.js"

const sdk = fileURLToPath(new URL("../../", import.meta.url))

function temporary(check) {
    const root = realpathSync(tmpdir())
    const directory = mkdtempSync(join(root, "fluxerly-packaging-test-"))
    try {
        return check(directory)
    } finally {
        assert.equal(dirname(realpathSync(directory)), root)
        rmSync(directory, { recursive: true })
    }
}

await test("Internal JavaScript keeps source positions, declaration docs, bundler hints and license notices", () => {
    temporary((directory) => {
        for (const path of ["scripts", "src/internal", "node_modules"])
            mkdirSync(join(directory, path), { recursive: true })
        symlinkSync(
            dirname(fileURLToPath(import.meta.resolve("typescript/package.json"))),
            join(directory, "node_modules/typescript"),
            "junction",
        )
        for (const path of ["scripts/build.js", "tsconfig.json"]) copyFileSync(join(sdk, path), join(directory, path))
        writeFileSync(
            join(directory, "package.json"),
            JSON.stringify({ type: "module", exports: { ".": { import: "./dist/index.js" } } }),
        )
        writeFileSync(join(directory, "src/index.ts"), 'export { result } from "./internal/owner.js"')
        const source = (name, text) => writeFileSync(join(directory, "src/internal", `${name}.ts`), text)
        const output = (file) => readFileSync(join(directory, "dist/internal", file), "utf8")
        source("pure", "/** @internal */\nexport const choices = /* @__PURE__ */ new Set([1])")
        source("licensed", "/** @license MIT */\nexport const label = 'example'")
        const owner = [
            'import { choices } from "./pure.js"',
            'import { label } from "./licensed.js"',
            "/** @internal */",
            "export const result = choices.has(1) ? label : null",
        ]
        source("owner", owner.join("\n"))
        const build = () =>
            execFileSync(process.execPath, ["scripts/build.js"], {
                cwd: directory,
                timeout: 30_000,
                env: { ...process.env, CI: "", FLUXERLY_CLEAN_BUILD: "0" },
            })
        build()
        assert.match(output("pure.js"), /@__PURE__/)
        assert.match(output("licensed.js"), /@license MIT/)
        assert.match(output("owner.d.ts"), /@internal/)
        assert.doesNotMatch(output("owner.js"), /@internal/)
        const map = new SourceMap(JSON.parse(output("owner.js.map")))
        const line = output("owner.js")
            .split("\n")
            .findIndex((text) => text.includes("result"))
        assert.equal(map.findEntry(line, 0).originalLine, owner.length - 1)

        const modified = () => statSync(join(directory, "dist/internal/owner.js")).mtimeMs
        const before = modified()
        build()
        assert.equal(modified(), before, "An unchanged incremental build rewrote internal JavaScript")
    })
})

await test("npm staging preserves compiler artifacts and documentation at a candidate version", () => {
    temporary((directory) => {
        const original = readFileSync(join(sdk, "package.json"), "utf8")
        const npm = join(directory, "npm")
        const version = "1000.0.0-canary.7"
        const npmFiles = prepareNpmPackage(npm, version)
        for (const path of npmFiles.filter((path) => path !== "package.json")) {
            const source = path === "LICENSE" ? join(sdk, "../../LICENSE") : join(sdk, path)
            assert.deepEqual(readFileSync(join(npm, path)), readFileSync(source), path)
        }
        const manifest = JSON.parse(readFileSync(join(npm, "package.json"), "utf8"))
        const source = JSON.parse(original)
        // Each entry point resolves to a staged file for every condition
        assert.deepEqual(Object.keys(manifest.exports), [
            ".",
            "./effect",
            "./testing",
            "./effect/testing",
            "./core",
            "./edge",
            "./preflight",
            "./panels",
            "./bulk",
            "./health",
            "./otel",
        ])
        for (const [entry, conditions] of Object.entries(manifest.exports))
            for (const target of Object.values(conditions))
                assert.ok(npmFiles.includes(target.replace(/^\.\//, "")), `${entry} maps to unstaged ${target}`)
        assert.ok(npmFiles.includes("agents/SKILL.md"), "npm staging must ship agents/SKILL.md")
        assert.equal(manifest.version, version)
        assert.ok(!manifest.private && !manifest.scripts && !manifest.devDependencies)
        for (const field of ["sideEffects", "engines", "dependencies", "peerDependencies", "peerDependenciesMeta"])
            assert.deepEqual(manifest[field], source[field], field)
        // Effect stays a peer so a native application and the SDK share one runtime
        assert.equal(manifest.dependencies.effect, undefined)
        assert.ok(manifest.peerDependencies.effect)
        assert.throws(() => prepareNpmPackage(npm, version), { code: "EEXIST" })
        assert.equal(readFileSync(join(sdk, "package.json"), "utf8"), original)
    })
})

await test("Candidate versions reject paths, ambiguous release stages and invalid SemVer integers", () => {
    for (const version of ["../package", "v1.0.0", "01.0.0", "1.0.0-rc.01", "1.0.0-dev.1", "1.0.0+build.1"]) {
        assert.throws(() => validateVersion(version))
        assert.throws(() => packageManifest(version))
    }
    for (const version of ["0.0.0", "1000.0.0-canary.1", "1000.0.0-rc.1", "1000.0.0"]) {
        assert.equal(validateVersion(version), version)
    }
})

await test("A canonical changelog is included only when present, with exact bytes", async () => {
    const root = realpathSync(tmpdir())
    const directory = mkdtempSync(join(root, "fluxerly-changelog-package-test-"))
    try {
        const fixture = join(directory, "projects/sdk")
        for (const path of ["scripts", "src", "dist", "agents"]) mkdirSync(join(fixture, path), { recursive: true })
        copyFileSync(join(sdk, "package.json"), join(fixture, "package.json"))
        for (const path of ["build.js", "packages.js"])
            copyFileSync(join(sdk, "scripts", path), join(fixture, "scripts", path))
        writeFileSync(join(directory, "LICENSE"), "Fixture license\n")
        writeFileSync(join(fixture, "README.md"), "Fixture README\n")
        writeFileSync(join(fixture, "agents/AGENTS.md"), "Fixture agent instructions\n")
        writeFileSync(join(fixture, "agents/SKILL.md"), "Fixture agent skill\n")
        writeFileSync(join(fixture, "agents/TRIAGE.md"), "Fixture triage playbook\n")
        copyFileSync(join(sdk, "esm-only.cjs"), join(fixture, "esm-only.cjs"))
        // Package preparation validates versions with the release planner beside the SDK directory
        mkdirSync(join(directory, "projects/release"), { recursive: true })
        writeFileSync(
            join(directory, "projects/release/planning.js"),
            `export { parseVersion } from ${JSON.stringify(pathToFileURL(join(sdk, "../release/planning.js")).href)}\n`,
        )
        for (const entry of ["index", "effect"]) {
            writeFileSync(join(fixture, "src", `${entry}.ts`), "export {}\n")
            writeFileSync(join(fixture, "dist", `${entry}.js`), "export {}\n")
            writeFileSync(join(fixture, "dist", `${entry}.d.ts`), "export {}\n")
            for (const extension of ["js.map", "d.ts.map"]) {
                writeFileSync(
                    join(fixture, "dist", `${entry}.${extension}`),
                    JSON.stringify({ version: 3, sources: [`../src/${entry}.ts`], mappings: "AAAA" }),
                )
            }
        }
        const prepared = await import(pathToFileURL(join(fixture, "scripts/packages.js")))
        for (const present of [false, true]) {
            const changelog = "# Changelog\n\n## 1000.0.0-canary.1\n\n- Fixture release\n"
            if (present) writeFileSync(join(fixture, "CHANGELOG.md"), changelog)
            const target = join(directory, `npm-${present}`)
            const files = prepared.prepareNpmPackage(target, "1000.0.0-canary.1")
            assert.equal(files.includes("CHANGELOG.md"), present)
            if (present) assert.equal(readFileSync(join(target, "CHANGELOG.md"), "utf8"), changelog)
        }
    } finally {
        assert.equal(dirname(realpathSync(directory)), root)
        rmSync(directory, { recursive: true })
    }
})

await test("Subpath import-graph isolation check accepts clean graphs and flags every forbidden edge", () => {
    const writeDistTree = (root, files) => {
        for (const [relativePath, content] of Object.entries(files)) {
            const target = join(root, "dist", relativePath)
            mkdirSync(dirname(target), { recursive: true })
            writeFileSync(target, content)
        }
    }

    temporary((directory) => {
        // JSDoc comments mentioning banned packages must not trigger false positives
        writeDistTree(directory, {
            "core.js": [
                '/** @example import { ok } from "neverthrow"; import "node:fs" */',
                'export { helper } from "#sdk/internal/pure"',
            ].join("\n"),
            "internal/pure.js": "export const helper = () => 1\n",
            "edge.js": 'export { helper } from "./internal/pure.js"\n',
            "index.js": 'import "neverthrow"\nimport "ws"\nexport { helper } from "./internal/pure.js"\n',
            "effect.js": 'import "effect/Effect"\nimport "ws"\nexport { helper } from "./internal/pure.js"\n',
        })
        assertSubpathImportIsolation(directory)
    })

    temporary((directory) => {
        writeDistTree(directory, {
            "core.js": 'export * from "#sdk/internal/core-leak"\n',
            "internal/core-leak.js": 'import "node:crypto"\nimport "ws"\nimport "effect/Effect"\nimport "neverthrow"\n',
            "edge.js": 'export * from "./internal/edge-leak.js"\n',
            "internal/edge-leak.js":
                'import "ws"\nimport "node:fs/promises"\nimport "node:http"\nimport "node:child_process"\nimport "node:crypto"\nimport "node:zlib"\nimport "effect"\nimport "neverthrow"\n',
            "index.js": [
                'import "neverthrow"',
                'import "ws"',
                'import "./testing.js"',
                'import "./cli.js"',
                'import "#sdk/internal/dev-command"',
                'export const load = () => import("./internal/simulate-runner.js")',
            ].join("\n"),
            "effect.js": [
                'import "effect/Effect"',
                'import "ws"',
                'import "neverthrow"',
                'import "./effect-testing.js"',
                'import "./internal/testing/harness.js"',
            ].join("\n"),
            "testing.js": "export {}\n",
            "effect-testing.js": "export {}\n",
            "internal/testing/harness.js": "export {}\n",
            "cli.js": "export {}\n",
            "internal/dev-command.js": "export {}\n",
            "internal/simulate-runner.js": "export {}\n",
        })
        const violations = collectSubpathIsolationViolations(directory)
        const byEntry = (entry) => violations.filter((item) => item.entry === entry).map((item) => item.chain)
        assert.deepEqual(byEntry("core.js"), [
            "dist/core.js -> dist/internal/core-leak.js -> node:crypto",
            "dist/core.js -> dist/internal/core-leak.js -> ws",
            "dist/core.js -> dist/internal/core-leak.js -> effect/Effect",
            "dist/core.js -> dist/internal/core-leak.js -> neverthrow",
        ])
        assert.deepEqual(byEntry("edge.js"), [
            "dist/edge.js -> dist/internal/edge-leak.js -> ws",
            "dist/edge.js -> dist/internal/edge-leak.js -> node:fs/promises",
            "dist/edge.js -> dist/internal/edge-leak.js -> node:http",
            "dist/edge.js -> dist/internal/edge-leak.js -> node:child_process",
            "dist/edge.js -> dist/internal/edge-leak.js -> node:crypto",
            "dist/edge.js -> dist/internal/edge-leak.js -> node:zlib",
            "dist/edge.js -> dist/internal/edge-leak.js -> effect",
            "dist/edge.js -> dist/internal/edge-leak.js -> neverthrow",
        ])
        assert.deepEqual(byEntry("index.js"), [
            "dist/index.js -> dist/testing.js",
            "dist/index.js -> dist/cli.js",
            "dist/index.js -> dist/internal/dev-command.js",
            "dist/index.js -> dist/internal/simulate-runner.js",
        ])
        assert.deepEqual(byEntry("effect.js"), [
            "dist/effect.js -> dist/effect-testing.js",
            "dist/effect.js -> dist/internal/testing/harness.js",
            "dist/effect.js -> neverthrow",
        ])
        assert.throws(() => assertSubpathImportIsolation(directory), /Subpath import-graph isolation check failed/)
    })
})
