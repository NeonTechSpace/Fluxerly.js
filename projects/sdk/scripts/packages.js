import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, existsSync, globSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseVersion } from "../../release/planning.js"
import { build } from "./build.js"

const sdk = fileURLToPath(new URL("../", import.meta.url))

export function validateVersion(version) {
    parseVersion(version)
    return version
}

export function packageManifest(version) {
    const manifest = JSON.parse(readFileSync(join(sdk, "package.json"), "utf8"))
    assert.deepEqual(manifest.exports, {
        ".": { types: "./dist/index.d.ts", import: "./dist/index.js", require: "./esm-only.cjs" },
        "./effect": { types: "./dist/effect.d.ts", import: "./dist/effect.js", require: "./esm-only.cjs" },
        "./testing": { types: "./dist/testing.d.ts", import: "./dist/testing.js", require: "./esm-only.cjs" },
        "./effect/testing": {
            types: "./dist/effect-testing.d.ts",
            import: "./dist/effect-testing.js",
            require: "./esm-only.cjs",
        },
        "./core": { types: "./dist/core.d.ts", import: "./dist/core.js", require: "./esm-only.cjs" },
        "./edge": { types: "./dist/edge.d.ts", import: "./dist/edge.js", require: "./esm-only.cjs" },
        "./preflight": { types: "./dist/preflight.d.ts", import: "./dist/preflight.js", require: "./esm-only.cjs" },
        "./panels": { types: "./dist/panels.d.ts", import: "./dist/panels.js", require: "./esm-only.cjs" },
        "./bulk": { types: "./dist/bulk.d.ts", import: "./dist/bulk.js", require: "./esm-only.cjs" },
        "./health": { types: "./dist/health.d.ts", import: "./dist/health.js", require: "./esm-only.cjs" },
        "./otel": { types: "./dist/otel.d.ts", import: "./dist/otel.js", require: "./esm-only.cjs" },
    })
    assert.deepEqual(manifest.sideEffects, [
        "./dist/internal/node-version.js",
        "./dist/internal/effect-error-yield.js",
        "./dist/errors.js",
        "./dist/index.js",
        "./dist/effect.js",
        "./dist/testing.js",
        "./dist/effect-testing.js",
    ])
    assert.deepEqual(Object.keys(manifest.imports), ["#sdk/*"])
    assert.equal(manifest.imports["#sdk/*"].default, "./dist/*.js")
    const { private: _, scripts: __, devDependencies: ___, ...published } = manifest
    return { ...published, version: validateVersion(version) }
}

export function writeJson(path, value) {
    writeFileSync(path, `${JSON.stringify(value, null, 4)}\n`)
}

export function commonFiles() {
    const source = globSync("src/**/*.ts", { cwd: sdk })
        .map((path) => path.replaceAll("\\", "/"))
        .toSorted()
    assert.ok(source.length > 0)
    const output = globSync("dist/**/*", { cwd: sdk, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name).slice(sdk.length).replaceAll("\\", "/"))
        .toSorted()
    const expected = source
        .flatMap((path) => {
            const stem = path.replace(/^src\//, "dist/").replace(/\.ts$/, "")
            return [".js", ".js.map", ".d.ts", ".d.ts.map"].map((extension) => stem + extension)
        })
        .toSorted()
    assert.deepEqual(output, expected, "Build output differs from the source inventory; run the clean SDK build")
    // oxlint-disable-next-line typescript/require-array-sort-compare -- relative path strings use the default code-unit order
    return [
        ...source,
        ...output,
        ...globSync("examples/*/*.{js,ts}", { cwd: sdk }).map((path) => path.replaceAll("\\", "/")),
        "README.md",
        "agents/AGENTS.md",
        "agents/SKILL.md",
        "agents/TRIAGE.md",
        "esm-only.cjs",
        "LICENSE",
        ...(existsSync(join(sdk, "CHANGELOG.md")) ? ["CHANGELOG.md"] : []),
    ].toSorted()
}

export function copyCommonFiles(target) {
    const files = commonFiles()
    for (const path of files) {
        mkdirSync(dirname(join(target, path)), { recursive: true })
        copyFileSync(path === "LICENSE" ? join(sdk, "../../LICENSE") : join(sdk, path), join(target, path))
    }
    return files
}

export function prepareNpmPackage(target, version) {
    const manifest = packageManifest(version)
    mkdirSync(target)
    const files = copyCommonFiles(target)
    // pnpm pack serializes the shipped manifest this way; bind staging checksums to those exact archive bytes
    writeFileSync(join(target, "package.json"), JSON.stringify(manifest, null, 2))
    // oxlint-disable-next-line typescript/require-array-sort-compare -- relative path strings use the default code-unit order
    return [...files, "package.json"].toSorted()
}

export function fileManifest(directory, files) {
    return files.toSorted().map((path) => {
        const bytes = readFileSync(join(directory, path))
        return { path, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }
    })
}

async function runBounded(items, concurrency, worker) {
    if (items.length === 0) return []
    const results = Array.from({ length: items.length })
    let cursor = 0
    let failed = false
    const lane = async () => {
        while (!failed) {
            const index = cursor++
            if (index >= items.length) return
            try {
                results[index] = await worker(items[index])
            } catch (error) {
                failed = true
                throw error
            }
        }
    }
    const lanes = Math.max(1, Math.min(items.length, concurrency))
    await Promise.all(Array.from({ length: lanes }, lane))
    return results
}

function packTarballAsync({ packageManagerPath, args, cwd, timeout = 120_000 }) {
    const [command, commandArgs] = /\.[cm]?js$/.test(packageManagerPath)
        ? [process.execPath, [packageManagerPath, ...args]]
        : [packageManagerPath, args]
    return new Promise((done, fail) => {
        const child = spawn(command, commandArgs, { cwd, windowsHide: true })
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
            if (failure || status !== 0) {
                const outcome = failure ? String(failure) : `exit ${status ?? signal}`
                fail(
                    Object.assign(
                        new Error(
                            `Command failed (${outcome}): ${[command, ...commandArgs].join(" ")}\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`,
                            { cause: failure },
                        ),
                        { status, signal, stdout, stderr },
                    ),
                )
                return
            }
            done(stdout)
        }
        child.on("error", (error) => finish(error, null, null))
        child.on("close", (code, signal) => finish(undefined, code, signal))
    })
}

async function prepareNpmPackageAsync(target, version) {
    const manifest = packageManifest(version)
    await mkdir(target)
    const files = commonFiles()
    const folders = [...new Set(files.map((path) => dirname(join(target, path))))]
    await Promise.all(folders.map((folder) => mkdir(folder, { recursive: true })))
    const stagedEntries = await runBounded(files, 64, async (path) => {
        const source = path === "LICENSE" ? join(sdk, "../../LICENSE") : join(sdk, path)
        const bytes = await readFile(source)
        await writeFile(join(target, path), bytes)
        return {
            path,
            bytes,
            entry: { path, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") },
        }
    })
    // pnpm pack serializes the shipped manifest this way. Bind staging checksums to those exact archive bytes
    const packageJsonBytes = Buffer.from(JSON.stringify(manifest, null, 2))
    await writeFile(join(target, "package.json"), packageJsonBytes)
    stagedEntries.push({
        path: "package.json",
        bytes: packageJsonBytes,
        entry: {
            path: "package.json",
            size: packageJsonBytes.length,
            sha256: createHash("sha256").update(packageJsonBytes).digest("hex"),
        },
    })
    stagedEntries.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
    return {
        name: manifest.name,
        npmFiles: stagedEntries.map(({ path }) => path),
        npm: stagedEntries.map(({ entry }) => entry),
        buffers: new Map(stagedEntries.map(({ path, bytes }) => [path, bytes])),
    }
}

async function fileManifestAsync(directory, files) {
    const sorted = files.toSorted()
    return runBounded(sorted, 64, async (path) => {
        const bytes = await readFile(join(directory, path))
        return { path, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }
    })
}

export async function stageRelease({ version, output, packageManagerPath = process.env.npm_execpath }) {
    validateVersion(version)
    assert.ok(isAbsolute(output), "Output must be an absolute new directory")
    assert.ok(packageManagerPath, "Run staging through pnpm")
    mkdirSync(output)
    const npmDirectory = join(output, "npm")
    const npmFiles = prepareNpmPackage(npmDirectory, version)
    const tarball = join(output, "sdk.tgz")
    const args = ["pack", "--out", tarball, "--json"]
    const options = { cwd: npmDirectory, encoding: "utf8", timeout: 120_000, windowsHide: true }
    const json = /\.[cm]?js$/.test(packageManagerPath)
        ? execFileSync(process.execPath, [packageManagerPath, ...args], options)
        : execFileSync(packageManagerPath, args, options)
    const packed = JSON.parse(json)
    assert.deepEqual(packed.files.map((file) => file.path).toSorted(), npmFiles, "Unexpected npm pack inventory")
    const manifestPath = join(output, "manifest.json")
    writeJson(manifestPath, {
        name: packageManifest(version).name,
        version,
        npm: fileManifest(npmDirectory, npmFiles),
        tarball: fileManifest(output, ["sdk.tgz"])[0],
    })
    return { npm: { directory: npmDirectory, tarball }, manifestPath }
}

/** Stage the npm package directory, tarball and checksum manifest asynchronously so callers can overlap work */
export async function stageReleaseAsync({ version, output, packageManagerPath = process.env.npm_execpath }) {
    validateVersion(version)
    assert.ok(isAbsolute(output), "Output must be an absolute new directory")
    assert.ok(packageManagerPath, "Run staging through pnpm")
    await mkdir(output)
    const npmDirectory = join(output, "npm")
    const { name, npmFiles, npm, buffers } = await prepareNpmPackageAsync(npmDirectory, version)
    const tarball = join(output, "sdk.tgz")
    const args = ["pack", "--out", tarball, "--json"]
    const json = await packTarballAsync({ packageManagerPath, args, cwd: npmDirectory })
    const packed = JSON.parse(json)
    assert.deepEqual(packed.files.map((file) => file.path).toSorted(), npmFiles, "Unexpected npm pack inventory")
    const manifestPath = join(output, "manifest.json")
    const [tarballEntry] = await fileManifestAsync(output, ["sdk.tgz"])
    await writeFile(manifestPath, `${JSON.stringify({ name, version, npm, tarball: tarballEntry }, null, 4)}\n`)
    return { npm: { directory: npmDirectory, tarball, files: npm, buffers }, manifestPath }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const arguments_ = process.argv.slice(2)
    assert.equal(arguments_.length, 4, "Usage: packages:prepare --version VERSION --out ABSOLUTE_DIRECTORY")
    assert.equal(arguments_[0], "--version")
    assert.equal(arguments_[2], "--out")
    validateVersion(arguments_[1])
    assert.ok(isAbsolute(arguments_[3]))
    build({ clean: true })
    console.log(JSON.stringify(await stageRelease({ version: arguments_[1], output: arguments_[3] })))
}
