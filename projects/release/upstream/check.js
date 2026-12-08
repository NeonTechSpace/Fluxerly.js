// @ts-check

// Upstream comparison against a manifest and commit walking over watched paths
import { gatewayChanges, listChanges, openapiChanges, rateLimitBuckets } from "./diff.js"
import { documentsHash, readDirectory, readFolders, readGatewayDocs, readPathFiles, treeHash } from "./fetch.js"
import {
    areaOfWatchedPath,
    commitPattern,
    compare,
    sha256,
    validateManifest,
    voiceNames,
    watchedPaths,
} from "./manifest.js"

/**
 * @typedef {import("./manifest.js").Manifest} Manifest
 * @typedef {import("./manifest.js").PinnedFile} PinnedFile
 * @typedef {import("./manifest.js").Source} Source
 */

/**
 * @param {Manifest} manifest
 * @param {Source} source
 * @param {string} commit
 */
async function readBuckets(manifest, source, commit) {
    const documents = await readDirectory(manifest, source, commit, {
        directory: manifest.rateLimits.path,
        label: "rate-limit",
        suffixes: [".ts"],
    })
    return rateLimitBuckets(documents.map(({ text }) => text))
}

/**
 * Compares watched file or folder trees against their baseline hashes and names added, removed and changed files when
 * a tree hash differs
 * @param {Manifest} manifest
 * @param {Source} source
 * @param {string} commit
 * @param {PinnedFile[] | undefined} entries
 */
async function checkWatchedTrees(manifest, source, commit, entries) {
    /** @type {{ path: string, pinned: string, current: string, changed: boolean, found: boolean, files?: { added: string[], removed: string[], changed: string[] } }[]} */
    const results = []
    for (const watched of entries ?? []) {
        const ids = await readPathFiles(manifest, source, commit, watched.path)
        const hash = treeHash(ids)
        const entry = {
            path: watched.path,
            pinned: watched.sha256,
            current: hash,
            changed: hash !== watched.sha256,
            found: ids.size > 0,
        }
        if (entry.changed) {
            // Only a changed path reads the baseline's listings, to name the files that differ
            const before = await readPathFiles(manifest, source, manifest.commit, watched.path)
            const after = [...ids.keys()]
            results.push({
                ...entry,
                files: {
                    added: after.filter((path) => !before.has(path)).sort(compare),
                    removed: [...before.keys()].filter((path) => !ids.has(path)).sort(compare),
                    changed: after
                        .filter((path) => before.has(path) && before.get(path) !== ids.get(path))
                        .sort(compare),
                },
            })
        } else results.push(entry)
    }
    return results
}

/**
 * Compares the baseline documents and rate-limit buckets with the upstream branch. Only when a hash changed are the
 * baseline copies also read, to describe the difference. A new commit that leaves them unchanged is not drift
 * @param {Manifest} manifest
 * @param {Source} source
 */
export async function checkUpstream(manifest, source) {
    validateManifest(manifest)
    const commit = await source.resolveCommit(manifest.repository, manifest.branch)
    if (!commitPattern.test(commit)) throw new Error("Upstream branch did not resolve to a commit")
    /** @type {Record<string, { path: string, pinned: string, current: string, changed: boolean, bytes: Buffer }>} */
    const files = {}
    for (const [key, file] of Object.entries(manifest.files)) {
        const bytes = await source.fetchFile(manifest.repository, commit, file.path)
        const current = sha256(bytes)
        files[key] = {
            path: file.path,
            pinned: file.sha256,
            current,
            changed: current !== file.sha256,
            bytes,
        }
    }
    const gatewayDocuments = await readGatewayDocs(manifest, source, commit)
    const gatewayHash = documentsHash(gatewayDocuments)
    const gatewayDocs = {
        path: manifest.gatewayDocs.path,
        pinned: manifest.gatewayDocs.sha256,
        current: gatewayHash,
        changed: gatewayHash !== manifest.gatewayDocs.sha256,
    }
    // A rule the SDK copies from Fluxer's source changed. The file's own history shows what to review
    const sourceFacts = []
    /** @type {{ path: string, error: Error }[]} */
    const missingFacts = []
    for (const fact of manifest.sourceFacts ?? []) {
        try {
            const hash = sha256(await source.fetchFile(manifest.repository, commit, fact.path))
            sourceFacts.push({
                path: fact.path,
                pinned: fact.sha256,
                current: hash,
                changed: hash !== fact.sha256,
            })
        } catch (error) {
            missingFacts.push({
                path: fact.path,
                error: error instanceof Error ? error : new Error(String(error)),
            })
        }
    }
    if (missingFacts.length === 1) {
        const [{ path, error }] = missingFacts
        throw new Error(`Cannot read watched source file ${path}: ${error.message}`, { cause: error })
    }
    if (missingFacts.length > 1) {
        const list = missingFacts.map(({ path, error }) => `${path} (${error.message})`).join(", ")
        throw new Error(`Cannot read ${missingFacts.length} watched source files: ${list}`, {
            cause: new AggregateError(
                missingFacts.map(({ error }) => error),
                "Unreadable watched source files",
            ),
        })
    }
    const sourceTrees = await checkWatchedTrees(manifest, source, commit, manifest.sourceTrees)
    const voice = await checkWatchedTrees(manifest, source, commit, manifest.voice)
    // A new folder is reported for review, not counted as drift, since no watched document changed
    const folders = manifest.folders && (await readFolders(manifest, source, commit))
    const newVoiceFolders = (folders ?? []).filter(
        (path) => !manifest.folders?.includes(path) && voiceNames.test(path.split("/").at(-1) ?? ""),
    )
    const buckets = await readBuckets(manifest, source, commit)
    const bucketHash = sha256(Buffer.from(buckets.join("\n")))
    const rateLimits = {
        path: manifest.rateLimits.path,
        pinned: manifest.rateLimits.sha256,
        current: bucketHash,
        changed: bucketHash !== manifest.rateLimits.sha256,
    }
    const pinned = async (/** @type {PinnedFile} */ file) =>
        (await source.fetchFile(manifest.repository, manifest.commit, file.path)).toString("utf8")
    /** @type {{ openapi?: ReturnType<typeof openapiChanges>, gateway?: ReturnType<typeof gatewayChanges>, buckets?: ReturnType<typeof listChanges> }} */
    const details = {}
    if (files.openapi.changed)
        details.openapi = openapiChanges(
            JSON.parse(await pinned(manifest.files.openapi)),
            JSON.parse(files.openapi.bytes.toString("utf8")),
        )
    if (gatewayDocs.changed)
        details.gateway = gatewayChanges(await readGatewayDocs(manifest, source, manifest.commit), gatewayDocuments)
    if (rateLimits.changed) details.buckets = listChanges(await readBuckets(manifest, source, manifest.commit), buckets)
    return {
        repository: manifest.repository,
        pinnedCommit: manifest.commit,
        commit,
        drift:
            gatewayDocs.changed ||
            rateLimits.changed ||
            Object.values(files).some((file) => file.changed) ||
            sourceFacts.some((fact) => fact.changed) ||
            sourceTrees.some((entry) => entry.changed) ||
            voice.some((entry) => entry.changed),
        files: Object.fromEntries(
            Object.entries(files).map(([key, { path, pinned, current, changed }]) => [
                key,
                { path, pinned, current, changed },
            ]),
        ),
        gatewayDocs,
        rateLimits,
        sourceFacts,
        sourceTrees,
        voice,
        ...(folders ? { folders } : {}),
        newVoiceFolders,
        ...details,
    }
}

/**
 * Lists the commits after the baseline that touch a watched path, oldest first. A watched path that no longer exists fails
 * the check, because GitHub lists no commits for it and that would look like a quiet stretch
 * @param {Manifest} baseline
 * @param {Source} source
 * @param {string} head
 */
export async function watchedCommits({ repository, commit: last }, source, head) {
    /** @type {{ path: string, error: Error }[]} */
    const unreadable = []
    for (const path of watchedPaths)
        await source.checkPath(repository, head, path).catch((/** @type {Error} */ error) => {
            unreadable.push({ path, error })
        })
    if (unreadable.length === 1) {
        const [{ path, error }] = unreadable
        throw new Error(`Cannot read watched upstream path ${path}: ${error.message}`, { cause: error })
    }
    if (unreadable.length > 1) {
        const list = unreadable.map(({ path, error }) => `${path} (${error.message})`).join(", ")
        throw new Error(`Cannot read ${unreadable.length} watched upstream paths: ${list}`, {
            cause: new AggregateError(
                unreadable.map(({ error }) => error),
                "Unreadable watched upstream paths",
            ),
        })
    }
    const range = []
    for (let page = 1; last !== head; page++) {
        const commits = await source.listCommits(repository, head, { page })
        if (!commits.length) throw new Error(`Baseline commit ${last} is not in the upstream branch history`)
        const end = commits.findIndex(({ sha }) => sha === last)
        range.push(...(end === -1 ? commits : commits.slice(0, end)))
        if (end !== -1) break
    }
    const inRange = new Set(range.map(({ sha }) => sha))
    /** @type {Map<string, Set<string>>} */
    const touched = new Map()
    if (range.length)
        for (const path of watchedPaths)
            for (let page = 1; ; page++) {
                const commits = await source.listCommits(repository, head, {
                    path,
                    page,
                })
                for (const { sha } of commits) {
                    if (!inRange.has(sha)) continue
                    let paths = touched.get(sha)
                    if (!paths) {
                        paths = new Set()
                        touched.set(sha, paths)
                    }
                    paths.add(path)
                }
                if (!commits.length || !commits.every(({ sha }) => inRange.has(sha))) break
            }
    return range
        .filter(({ sha }) => touched.has(sha))
        .map((entry) => {
            const paths = [.../** @type {Set<string>} */ (touched.get(entry.sha))].sort(compare)
            const areas = [...new Set(paths.map(areaOfWatchedPath))]
            return { ...entry, paths, areas }
        })
        .reverse()
}
