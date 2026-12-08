// Tests for the shared upstream content-addressed cache helpers and pin-update SHA-256 seeding
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import {
    pruneSha256Cache,
    readLimitedResponse,
    readPinHashes,
    readVerifiedSha256,
    sha256EntryPath,
    sha256Hex,
    sha256StoreDir,
    writeFileAtomic,
    writeVerifiedSha256,
} from "../upstream-cache.js"
import { endpointDocsConfig, endpointDocsDirectory, runUpstream } from "../upstream.js"

const sha = (text) => createHash("sha256").update(text).digest("hex")

test("SHA-256 cache store verifies integrity, rejects invalid keys and prunes only stale SHA-256 files", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "fluxerly-upstream-cache-"))
    t.after(() => rmSync(root, { recursive: true, force: true }))

    assert.throws(() => sha256EntryPath(root, "../escape"), /Invalid SHA-256/)
    assert.throws(() => sha256EntryPath(root, "a".repeat(40)), /Invalid SHA-256/)

    const first = Buffer.from("first content")
    const second = Buffer.from("second content")
    const firstHash = sha256Hex(first)
    const secondHash = sha256Hex(second)

    assert.deepEqual(await readVerifiedSha256(root, firstHash), {
        bytes: undefined,
        corrupted: false,
    })
    await assert.rejects(writeVerifiedSha256(root, firstHash, second), /not the expected/)

    await writeVerifiedSha256(root, firstHash, first)
    await writeVerifiedSha256(root, secondHash, second)
    const read = await readVerifiedSha256(root, firstHash)
    assert.equal(read.corrupted, false)
    assert.deepEqual(read.bytes, first)

    // Corrupted file on disk is flagged as corrupted and never returned
    writeFileSync(sha256EntryPath(root, firstHash), "tampered")
    assert.deepEqual(await readVerifiedSha256(root, firstHash), {
        bytes: undefined,
        corrupted: true,
    })

    // Top-level Git blob copies and active .partial files inside sha256/ survive pruning
    const blobFile = join(root, "a".repeat(40))
    const activePartial = join(sha256StoreDir(root), `${secondHash}.123.partial`)
    writeFileSync(blobFile, "git-blob")
    writeFileSync(activePartial, "in-flight")
    await pruneSha256Cache(root, new Set([secondHash]))

    assert.equal(existsSync(sha256EntryPath(root, firstHash)), false)
    assert.equal(existsSync(sha256EntryPath(root, secondHash)), true)
    assert.equal(existsSync(activePartial), true)
    assert.equal(readFileSync(blobFile, "utf8"), "git-blob")
})

test("writeFileAtomic handles concurrent writes to the same path without partial-file collisions", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "fluxerly-atomic-"))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const target = join(root, "nested", "object")
    const payload = Buffer.from("atomic payload\n")

    await Promise.all(Array.from({ length: 12 }, () => writeFileAtomic(target, payload)))
    assert.deepEqual(readFileSync(target), payload)
    assert.deepEqual(readdirSync(join(root, "nested")), ["object"])
})

test("readLimitedResponse enforces declared and streamed byte limits", async () => {
    let cancelled = false
    const declared = new Response(
        new ReadableStream({
            cancel() {
                cancelled = true
            },
        }),
        { status: 200, headers: { "content-length": "2048" } },
    )
    await assert.rejects(readLimitedResponse(declared, 1024), /exceeds the byte limit/)
    assert.equal(cancelled, true)

    const exact = await readLimitedResponse(new Response("hello"), 5)
    assert.equal(exact.toString("utf8"), "hello")
})

test("runUpstream --update seeds the shared SHA-256 cache alongside Git blob copies", async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "fluxerly-update-seed-"))
    t.after(() => rmSync(directory, { recursive: true, force: true }))
    const commitA = "a".repeat(40)
    const commitB = "b".repeat(40)
    const docs = {
        "openapi.json": '{"openapi":"3.1.0","paths":{}}',
        "gateway/events.md": "### READY\n",
        "rate_limits/index.ts": 'export const bucket = "channel:read::channel_id"\n',
        "source/limits.ts": "export const max = 25\n",
        "voice/guide.md": "# Voice\n",
        [endpointDocsConfig]: "export default {}",
        [`${endpointDocsDirectory}/index.md`]: "# HTTP API\n",
    }
    const files = { [commitA]: docs, [commitB]: { ...docs, "openapi.json": '{"openapi":"3.1.0","paths":{"/a":{}}}' } }
    const objectId = (text) =>
        createHash("sha1")
            .update(`blob ${Buffer.byteLength(text)}\0`)
            .update(text)
            .digest("hex")
    const source = {
        resolveCommit: async () => commitB,
        fetchFile: async (_repo, commit, path) => Buffer.from(files[commit][path]),
        listDirectory: async (_repo, commit, dir) => {
            const prefix = dir ? `${dir}/` : ""
            const seen = new Map()
            for (const [path, text] of Object.entries(files[commit])) {
                if (!path.startsWith(prefix)) continue
                const rest = path.slice(prefix.length)
                const slash = rest.indexOf("/")
                if (slash < 0) seen.set(path, { path, type: "file", sha: objectId(text) })
                else
                    seen.set(`${prefix}${rest.slice(0, slash)}`, {
                        path: `${prefix}${rest.slice(0, slash)}`,
                        type: "dir",
                    })
            }
            return [...seen.values()]
        },
        listCommits: async () => [],
        checkPath: async () => {},
    }

    const manifestFile = join(directory, "manifest.json")
    const copiesFolder = join(directory, "upstream")
    writeFileSync(
        manifestFile,
        JSON.stringify({
            repository: "fluxerapp/fluxer",
            branch: "main",
            commit: commitA,
            files: { openapi: { path: "openapi.json", sha256: sha(docs["openapi.json"]) } },
            gatewayDocs: { path: "gateway", sha256: "0".repeat(64) },
            rateLimits: { path: "rate_limits", sha256: "0".repeat(64) },
            sourceFacts: [{ path: "source/limits.ts", sha256: sha(docs["source/limits.ts"]) }],
            voice: [{ path: "voice/guide.md", sha256: "0".repeat(64) }],
        }),
    )

    await runUpstream(["--update", commitB], { source, manifestFile, copiesFolder })

    const updated = JSON.parse(readFileSync(manifestFile, "utf8"))
    const expectedHashes = [
        updated.files.openapi.sha256,
        ...updated.endpointDocs.map((entry) => entry.sha256),
        sha(files[commitB]["gateway/events.md"]),
        sha(files[commitB]["rate_limits/index.ts"]),
        sha(files[commitB]["source/limits.ts"]),
        sha(files[commitB]["voice/guide.md"]),
    ].sort()
    assert.deepEqual(readdirSync(sha256StoreDir(copiesFolder)).sort(), expectedHashes)
    const pinIndex = await readPinHashes(copiesFolder, commitB)
    assert.equal(pinIndex?.["gateway/events.md"], sha(files[commitB]["gateway/events.md"]))
    assert.equal(pinIndex?.["rate_limits/index.ts"], sha(files[commitB]["rate_limits/index.ts"]))
    assert.equal(pinIndex?.["source/limits.ts"], sha(files[commitB]["source/limits.ts"]))
    assert.equal(pinIndex?.["voice/guide.md"], sha(files[commitB]["voice/guide.md"]))
    const cachedOpenapi = await readVerifiedSha256(copiesFolder, updated.files.openapi.sha256)
    assert.equal(cachedOpenapi.corrupted, false)
    assert.equal(cachedOpenapi.bytes?.toString("utf8"), files[commitB]["openapi.json"])
    const cachedGateway = await readVerifiedSha256(copiesFolder, sha(files[commitB]["gateway/events.md"]))
    assert.equal(cachedGateway.corrupted, false)
    assert.equal(cachedGateway.bytes?.toString("utf8"), files[commitB]["gateway/events.md"])
})
