// Focused tests for the unified content-addressed Fluxer source cache: SHA-256 deduplication across commits, corruption
// repair, bounded streaming downloads, redirect refusal, concurrent atomic writes, legacy cache seeding and env overrides
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { mock, test } from "node:test"
import { download, fluxerSource, legacyCacheDir } from "../scripts/docs/fluxer-source.mjs"

const sha = (text: string) => createHash("sha256").update(text).digest("hex")
const docsFolder = "fluxer_docs/src/content/docs/http-api"
const commitA = "a".repeat(40)
const commitB = "b".repeat(40)

function manifestFor(commit: string, files: Record<string, string>) {
    const pin = (path: string) => ({ path, sha256: sha(files[path]!) })
    return {
        repository: "fluxerapp/fluxer",
        branch: "main",
        commit,
        files: { openapi: pin("fluxer_api/src/api/openapi/openapi.json") },
        endpointDocs: ["fluxer_docs/astro.config.ts", `${docsFolder}/index.md`, `${docsFolder}/channels.mdx`].map(pin),
        gatewayDocs: { path: "fluxer_docs/src/content/docs/gateway", sha256: "0".repeat(64) },
        rateLimits: { path: "fluxer_api/src/api/rate_limit_configs", sha256: "0".repeat(64) },
    }
}

const baseFiles: Record<string, string> = {
    "fluxer_api/src/api/openapi/openapi.json": '{"paths":{"/channels":{}}}',
    "fluxer_docs/astro.config.ts": "export default { sidebar: ['http-api/channels'] }",
    [`${docsFolder}/index.md`]: "# HTTP API",
    [`${docsFolder}/channels.mdx`]: "## Channels",
}

test("Two commits sharing the same SHA-256 hashes hit the cache with zero second download", async (t) => {
    const cacheDir = mkdtempSync(join(tmpdir(), "fluxer-source-dedupe-"))
    t.after(() => rmSync(cacheDir, { recursive: true, force: true }))
    const downloads: string[] = []
    const fetchFile = async (_repository: string, commit: string, path: string) => {
        downloads.push(`${commit.slice(0, 1)} ${path}`)
        return Buffer.from(baseFiles[path]!)
    }

    const first = await fluxerSource(manifestFor(commitA, baseFiles), { cacheDir, fetchFile, log: () => {} })
    assert.equal(downloads.length, 4)
    assert.equal(first.downloaded.length, 4)

    // Pin bump to commitB with identical content downloads nothing
    downloads.length = 0
    const second = await fluxerSource(manifestFor(commitB, baseFiles), { cacheDir, fetchFile, log: () => {} })
    assert.deepEqual(downloads, [])
    assert.deepEqual(second.downloaded, [])
    assert.deepEqual(second.documents, first.documents)

    // Pin bump changing only one file downloads only that file and keeps sibling Git blob copies untouched
    const blobCopy = join(cacheDir, "c".repeat(40))
    writeFileSync(blobCopy, "git-blob-copy")
    const updatedFiles: Record<string, string> = { ...baseFiles, [`${docsFolder}/channels.mdx`]: "## Channels v2" }
    const thirdDownloads: string[] = []
    const updatedFetch = async (_repository: string, commit: string, path: string) => {
        thirdDownloads.push(`${commit.slice(0, 1)} ${path}`)
        return Buffer.from(updatedFiles[path]!)
    }
    const third = await fluxerSource(manifestFor(commitB, updatedFiles), { cacheDir, fetchFile: updatedFetch, log: () => {} })
    assert.deepEqual(thirdDownloads, [`b ${docsFolder}/channels.mdx`])
    assert.deepEqual(third.downloaded, [`${docsFolder}/channels.mdx`])
    assert.equal(readFileSync(blobCopy, "utf8"), "git-blob-copy", "Pruning SHA-256 copies never removes top-level Git blob copies")
    assert.equal(existsSync(join(cacheDir, "sha256", sha(baseFiles[`${docsFolder}/channels.mdx`]!))), false)
    assert.equal(existsSync(join(cacheDir, "sha256", sha(updatedFiles[`${docsFolder}/channels.mdx`]!))), true)
})

test("Corrupted cached bytes trigger a re-download and atomic repair", async (t) => {
    const cacheDir = mkdtempSync(join(tmpdir(), "fluxer-source-corrupt-"))
    t.after(() => rmSync(cacheDir, { recursive: true, force: true }))
    const downloads: string[] = []
    const logs: string[] = []
    const fetchFile = async (_repository: string, _commit: string, path: string) => {
        downloads.push(path)
        return Buffer.from(baseFiles[path]!)
    }

    await fluxerSource(manifestFor(commitA, baseFiles), { cacheDir, fetchFile, log: () => {} })
    downloads.length = 0

    const targetHash = sha(baseFiles["fluxer_docs/astro.config.ts"]!)
    writeFileSync(join(cacheDir, "sha256", targetHash), "corrupted bytes")

    const repaired = await fluxerSource(manifestFor(commitA, baseFiles), {
        cacheDir,
        fetchFile,
        log: (line: string) => void logs.push(line),
    })
    assert.deepEqual(downloads, ["fluxer_docs/astro.config.ts"])
    assert.equal(repaired.config, baseFiles["fluxer_docs/astro.config.ts"])
    assert.equal(readFileSync(join(cacheDir, "sha256", targetHash), "utf8"), baseFiles["fluxer_docs/astro.config.ts"])
    assert.ok(logs.some((line) => line.includes("fluxer_docs/astro.config.ts") && /hash/i.test(line)))
})

test("Download enforces redirect error mode and streaming byte limits without retrying terminal failures", async (t) => {
    const waits: number[] = []
    const sleep = (ms: number) => {
        waits.push(ms)
        return Promise.resolve()
    }
    const seenInit: RequestInit[] = []

    // 1. Redirect response or fetch redirect error fails immediately with redirect: "error"
    const fetched = mock.method(globalThis, "fetch", (_url: string | URL | Request, init?: RequestInit) => {
        if (init) seenInit.push(init)
        return Promise.resolve(new Response("", { status: 302, headers: { location: "https://evil.invalid/" } }))
    })
    t.after(() => fetched.mock.restore())
    await assert.rejects(download("https://example.test/redirect", { sleep }), /redirect/i)
    assert.equal(seenInit[0]?.redirect, "error")
    assert.deepEqual(waits, [], "Redirects never retry")

    fetched.mock.mockImplementation(() =>
        Promise.reject(Object.assign(new TypeError("fetch failed"), { cause: new Error("unexpected redirect") })),
    )
    await assert.rejects(download("https://example.test/undici-redirect", { sleep }), /fetch failed/)
    assert.deepEqual(waits, [], "Undici redirect TypeErrors never retry")

    // 2. Declared Content-Length above limit cancels the stream and fails immediately
    let declaredCancelled = false
    fetched.mock.mockImplementation(() =>
        Promise.resolve(
            new Response(
                new ReadableStream({
                    cancel() {
                        declaredCancelled = true
                    },
                }),
                { status: 200, headers: { "content-length": "5000" } },
            ),
        ),
    )
    await assert.rejects(download("https://example.test/huge", { maxBytes: 1000, sleep }), /exceeds the byte limit/)
    assert.equal(declaredCancelled, true)
    assert.deepEqual(waits, [], "Oversized responses never retry")

    // 3. Streamed chunks exceeding limit without Content-Length stop and cancel the stream early
    let pulls = 0
    let streamCancelled = false
    fetched.mock.mockImplementation(() =>
        Promise.resolve(
            new Response(
                new ReadableStream(
                    {
                        pull(controller) {
                            pulls += 1
                            if (pulls > 10) controller.close()
                            else controller.enqueue(new Uint8Array(400).fill(pulls))
                        },
                        cancel() {
                            streamCancelled = true
                        },
                    },
                    { highWaterMark: 0 },
                ),
                { status: 200 },
            ),
        ),
    )
    await assert.rejects(download("https://example.test/stream", { maxBytes: 1000, sleep }), /exceeds the byte limit/)
    assert.equal(pulls, 3, "Streaming reader stops at the chunk crossing 1000 bytes (3 * 400 = 1200)")
    assert.equal(streamCancelled, true)
    assert.deepEqual(waits, [], "Streaming byte limit breaches never retry")
})

test("Concurrent fluxerSource writes to the same SHA-256 never collide or leave partial files", async (t) => {
    const cacheDir = mkdtempSync(join(tmpdir(), "fluxer-source-concurrent-"))
    t.after(() => rmSync(cacheDir, { recursive: true, force: true }))
    const writers = 8
    const allMissed = Promise.withResolvers<void>()
    let waiting = 0
    const fetchFile = async (_repository: string, _commit: string, path: string) => {
        // No writer can populate the cache before every reader has missed it
        if (++waiting === writers) allMissed.resolve()
        await allMissed.promise
        return Buffer.from(baseFiles[path]!)
    }

    const results = await Promise.all(
        Array.from({ length: writers }, () => fluxerSource(manifestFor(commitA, baseFiles), { cacheDir, fetchFile, log: () => {} })),
    )
    for (const result of results) {
        assert.equal(result.openapi.toString(), baseFiles["fluxer_api/src/api/openapi/openapi.json"])
        assert.equal(result.config, baseFiles["fluxer_docs/astro.config.ts"])
    }
    const entries = readdirSync(join(cacheDir, "sha256")).sort()
    assert.deepEqual(entries, Object.values(baseFiles).map(sha).sort(), "Only finalized SHA-256 files remain with zero partial leftovers")
    for (const hash of entries) assert.equal(sha(readFileSync(join(cacheDir, "sha256", hash), "utf8")), hash)
})

test("Legacy commit-keyed cache seeds the SHA-256 store read-only with zero downloads and ignores tampered legacy copies", async (t) => {
    const cacheDir = mkdtempSync(join(tmpdir(), "fluxer-source-unified-"))
    const legacyDir = mkdtempSync(join(tmpdir(), "fluxer-source-legacy-"))
    t.after(() => {
        rmSync(cacheDir, { recursive: true, force: true })
        rmSync(legacyDir, { recursive: true, force: true })
    })

    // Seed all four files into the legacy commit-keyed layout
    for (const [path, text] of Object.entries(baseFiles)) {
        const destination = join(legacyDir, commitA, path)
        mkdirSync(dirname(destination), { recursive: true })
        writeFileSync(destination, text)
    }

    const downloads: string[] = []
    const fetchFile = async (_repository: string, _commit: string, path: string) => {
        downloads.push(path)
        return Buffer.from(baseFiles[path]!)
    }

    const seeded = await fluxerSource(manifestFor(commitA, baseFiles), { cacheDir, legacyDir, fetchFile, log: () => {} })
    assert.deepEqual(downloads, [], "Legacy cache seeds every verified file without network reads")
    assert.deepEqual(seeded.downloaded, [])
    assert.equal(readdirSync(join(cacheDir, "sha256")).length, 4)
    assert.equal(existsSync(join(legacyDir, commitA, "fluxer_docs/astro.config.ts")), true, "Legacy files are read-only")

    // Tampered legacy file is ignored and fetched from upstream instead
    const freshCache = mkdtempSync(join(tmpdir(), "fluxer-source-fresh-"))
    t.after(() => rmSync(freshCache, { recursive: true, force: true }))
    writeFileSync(join(legacyDir, commitA, `${docsFolder}/channels.mdx`), "## Tampered legacy")
    const repaired = await fluxerSource(manifestFor(commitA, baseFiles), { cacheDir: freshCache, legacyDir, fetchFile, log: () => {} })
    assert.deepEqual(downloads, [`${docsFolder}/channels.mdx`])
    assert.equal(repaired.documents[1]!.text, "## Channels")
})

test("FLUXER_SOURCE_CACHE overrides the default and legacy cache path cleanly", async (t) => {
    const overrideDir = mkdtempSync(join(tmpdir(), "fluxer-source-env-"))
    const previous = process.env.FLUXER_SOURCE_CACHE
    t.after(() => {
        if (previous === undefined) delete process.env.FLUXER_SOURCE_CACHE
        else process.env.FLUXER_SOURCE_CACHE = previous
        rmSync(overrideDir, { recursive: true, force: true })
    })
    process.env.FLUXER_SOURCE_CACHE = overrideDir

    const downloads: string[] = []
    const fetchFile = async (_repository: string, _commit: string, path: string) => {
        downloads.push(path)
        return Buffer.from(baseFiles[path]!)
    }

    // Passing legacyCacheDir (as endpoints.mjs and rest-routes.js do) still honors FLUXER_SOURCE_CACHE
    await fluxerSource(manifestFor(commitA, baseFiles), { cacheDir: legacyCacheDir, fetchFile, log: () => {} })
    assert.equal(downloads.length, 4)
    assert.deepEqual(readdirSync(join(overrideDir, "sha256")).sort(), Object.values(baseFiles).map(sha).sort())

    // Second call hits the overridden store with zero downloads
    downloads.length = 0
    await fluxerSource(manifestFor(commitA, baseFiles), { cacheDir: legacyCacheDir, fetchFile, log: () => {} })
    assert.deepEqual(downloads, [])
})

test("Pruning preserves SHA-256 hashes from fluxer-contract-sources.json for the matching commit while evicting stale hashes", async (t) => {
    const cacheDir = mkdtempSync(join(tmpdir(), "fluxer-source-contracts-"))
    t.after(() => rmSync(cacheDir, { recursive: true, force: true }))
    const fetchFile = async (_repository: string, _commit: string, path: string) => Buffer.from(baseFiles[path]!)

    const contractBytes = "export const APIErrorCodes = { UNKNOWN: 'UNKNOWN' }"
    const contractHash = sha(contractBytes)
    const staleHash = sha("stale old-commit contract file")
    const shaDir = join(cacheDir, "sha256")
    mkdirSync(shaDir, { recursive: true })
    writeFileSync(join(shaDir, contractHash), contractBytes)
    writeFileSync(join(shaDir, staleHash), "stale old-commit contract file")

    const sourcesPath = join(cacheDir, "fluxer-contract-sources.json")
    writeFileSync(
        sourcesPath,
        JSON.stringify({
            repository: "fluxerapp/fluxer",
            commit: commitA,
            openapi: { path: "fluxer_api/src/api/openapi/openapi.json", sha256: sha(baseFiles["fluxer_api/src/api/openapi/openapi.json"]!) },
            files: [{ key: "apiErrorCodes", path: "fluxer_common/js/fluxer-constants/src/ApiErrorCodes.ts", sha256: contractHash }],
        }),
    )

    // Matching commit keeps the contract SHA-256 file intact while pruning unrelated stale hashes
    await fluxerSource(manifestFor(commitA, baseFiles), { cacheDir, fetchFile, log: () => {}, contractSourcesPath: sourcesPath })
    assert.equal(existsSync(join(shaDir, contractHash)), true, "Pinned contract file must survive web generate pruning")
    assert.equal(existsSync(join(shaDir, staleHash)), false, "Unreferenced stale hash must still be pruned")

    // Moving to a different commit prunes the previous commit's contract file cleanly
    await fluxerSource(manifestFor(commitB, baseFiles), { cacheDir, fetchFile, log: () => {}, contractSourcesPath: sourcesPath })
    assert.equal(existsSync(join(shaDir, contractHash)), false, "Old-commit contract hash must be pruned after a pin bump")
})
