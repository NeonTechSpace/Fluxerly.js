// @ts-check

// GitHub transport, per-run deduplication, Git-object copy cache and directory or tree readers
import { readFile, readdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { readLimitedResponse, writeFileAtomic } from "../upstream-cache.js"
import {
    commitPattern,
    compare,
    documentSuffixes,
    endpointDocsConfig,
    endpointDocsDirectory,
    folderParents,
    gitObjectId,
    maximumBytes,
    sha256,
} from "./manifest.js"

/**
 * @typedef {import("./manifest.js").Manifest} Manifest
 * @typedef {import("./manifest.js").PinnedFile} PinnedFile
 * @typedef {import("./manifest.js").Source} Source
 */

/**
 * @param {string} url
 * @param {Record<string, string>} headers
 * @param {number} [limit]
 */
export async function download(url, headers, limit = maximumBytes) {
    const response = await fetch(url, {
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok) {
        await response.body?.cancel()
        throw new Error(`Upstream request returned HTTP ${response.status}`)
    }
    return readLimitedResponse(response, limit)
}

/** @param {string} accept */
function githubHeaders(accept) {
    /** @type {Record<string, string>} */
    const headers = { accept, "x-github-api-version": "2022-11-28" }
    if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`
    return headers
}

const encodePath = (/** @type {string} */ path) => path.split("/").map(encodeURIComponent).join("/")

/**
 * Reads upstream files through GitHub, also used by the SDK's OpenAPI example generator
 * @type {Source}
 */
export const githubSource = {
    async resolveCommit(repository, branch) {
        const url = `https://api.github.com/repos/${repository}/commits/${encodeURIComponent(branch)}`
        return (await download(url, githubHeaders("application/vnd.github.sha"))).toString("utf8").trim()
    },
    fetchFile(repository, commit, path) {
        if (!commitPattern.test(commit)) throw new Error("Upstream files are read only at exact commits")
        return download(`https://raw.githubusercontent.com/${repository}/${commit}/${encodePath(path)}`, {})
    },
    async listDirectory(repository, commit, directory) {
        if (!commitPattern.test(commit)) throw new Error("Upstream files are read only at exact commits")
        const url = `https://api.github.com/repos/${repository}/contents/${encodePath(directory)}?ref=${commit}`
        const entries = JSON.parse((await download(url, githubHeaders("application/vnd.github+json"))).toString("utf8"))
        if (!Array.isArray(entries)) throw new Error("Upstream directory listing is invalid")
        if (entries.some((entry) => typeof entry?.path !== "string" || typeof entry.type !== "string"))
            throw new Error("Upstream directory listing is invalid")
        // A file's sha is its Git object ID, which names its exact bytes
        return entries.map(({ path, type, sha }) => ({
            path,
            type,
            ...(commitPattern.test(sha ?? "") ? { sha } : {}),
        }))
    },
    async listTree(repository, commit) {
        if (!commitPattern.test(commit)) throw new Error("Upstream files are read only at exact commits")
        const url = `https://api.github.com/repos/${repository}/git/trees/${commit}?recursive=1`
        const body = JSON.parse((await download(url, githubHeaders("application/vnd.github+json"))).toString("utf8"))
        if (!body || !Array.isArray(body.tree)) throw new Error("Upstream Git tree listing is invalid")
        const entries = []
        for (const entry of body.tree) {
            if (typeof entry?.path !== "string" || typeof entry.type !== "string")
                throw new Error("Upstream Git tree listing is invalid")
            if (entry.path.startsWith("/") || entry.path.split("/").includes(".."))
                throw new Error("Upstream Git tree listing is outside the repository")
            entries.push({
                path: entry.path,
                type: entry.type,
                ...(typeof entry.mode === "string" ? { mode: entry.mode } : {}),
                ...(commitPattern.test(entry.sha ?? "") ? { sha: entry.sha } : {}),
            })
        }
        return { truncated: Boolean(body.truncated), entries }
    },
    async listCommits(repository, head, { path, page }) {
        if (!commitPattern.test(head)) throw new Error("Upstream files are read only at exact commits")
        const query = new URLSearchParams({
            sha: head,
            per_page: "100",
            page: String(page),
            ...(path ? { path } : {}),
        })
        const url = `https://api.github.com/repos/${repository}/commits?${query.toString()}`
        const commits = JSON.parse((await download(url, githubHeaders("application/vnd.github+json"))).toString("utf8"))
        if (
            !Array.isArray(commits) ||
            commits.some((item) => !commitPattern.test(item?.sha ?? "") || typeof item.commit?.message !== "string")
        )
            throw new Error("Upstream commit listing is invalid")
        return commits.map(({ sha, commit }) => ({
            sha,
            subject: commit.message.split("\n", 1)[0],
        }))
    },
    async checkPath(repository, commit, path) {
        if (!commitPattern.test(commit)) throw new Error("Upstream files are read only at exact commits")
        await download(
            `https://api.github.com/repos/${repository}/contents/${encodePath(path)}?ref=${commit}`,
            githubHeaders("application/vnd.github+json"),
        )
    },
}

/**
 * Reads each file and listing at an exact commit once per run. A comparison with the previous run and with the pin reads
 * the same upstream commit twice, and neither its contents nor its history can change
 * @param {Source} source
 * @returns {Source}
 */
export function remembering(source) {
    /** @type {Map<string, Promise<any>>} */
    const reads = new Map()
    const once = (/** @type {string} */ key, /** @type {() => Promise<any>} */ read) => {
        if (!reads.has(key)) reads.set(key, read())
        return /** @type {Promise<any>} */ (reads.get(key))
    }
    return {
        ...source,
        fetchFile: (repository, commit, path) =>
            once(`file ${repository} ${commit} ${path}`, () => source.fetchFile(repository, commit, path)),
        listDirectory: (repository, commit, directory) =>
            once(`list ${repository} ${commit} ${directory}`, () =>
                source.listDirectory(repository, commit, directory),
            ),
        checkPath: (repository, commit, path) =>
            once(`path ${repository} ${commit} ${path}`, () => source.checkPath(repository, commit, path)),
        listCommits: (repository, commit, query) =>
            once(`commits ${repository} ${commit} ${query.path ?? ""} ${query.page}`, () =>
                source.listCommits(repository, commit, query),
            ),
        ...(source.listTree
            ? {
                  listTree: (/** @type {string} */ repository, /** @type {string} */ commit) =>
                      once(`tree ${repository} ${commit}`, () =>
                          /** @type {NonNullable<Source["listTree"]>} */ (source.listTree)(repository, commit),
                      ),
              }
            : {}),
    }
}

/**
 * Keeps a copy of each upstream file in a folder, named by its Git object ID, so a run downloads only the files that
 * changed since the copies were kept. The ID comes from a fresh listing of the file's folder at the commit being read, and
 * a copy is used only when its bytes hash to that ID, so the folder can't change what a run reads. A file whose listing
 * names no ID is downloaded as before. prune removes the copies this run did not read
 * @param {Source} source
 * @param {string} folder
 * @returns {Source & { prune(): Promise<void> }}
 */
export function keepingCopies(source, folder) {
    /** @type {Map<string, string>} */
    const ids = new Map()
    /** @type {Set<string>} */
    const read = new Set()
    /** @type {Source["listDirectory"]} */
    const listDirectory = async (repository, commit, directory) => {
        const entries = await source.listDirectory(repository, commit, directory)
        for (const { path, sha } of entries) if (sha) ids.set(`${repository} ${commit} ${path}`, sha)
        return entries
    }
    return {
        ...source,
        listDirectory,
        async fetchFile(repository, commit, path) {
            const key = `${repository} ${commit} ${path}`
            if (!ids.has(key)) await listDirectory(repository, commit, path.split("/").slice(0, -1).join("/"))
            const id = ids.get(key)
            if (!id) return source.fetchFile(repository, commit, path)
            read.add(id)
            const copy = join(folder, id)
            const kept = await readFile(copy).catch(() => undefined)
            if (kept && gitObjectId(kept) === id) return kept
            const bytes = await source.fetchFile(repository, commit, path)
            if (gitObjectId(bytes) !== id)
                throw new Error(`Upstream ${path} at ${commit} does not match the Git object its folder lists`)
            // Written beside its place and renamed, so a stopped run leaves no partial copy under the ID
            await writeFileAtomic(copy, bytes)
            return bytes
        },
        async prune() {
            for (const name of await readdir(folder).catch(() => []))
                if (commitPattern.test(name) && !read.has(name)) await rm(join(folder, name), { force: true })
        },
    }
}

/**
 * Reads a source at one commit instead of its branch head
 * @param {Source} source
 * @param {string} commit
 * @returns {Source}
 */
export const atCommit = (source, commit) => ({
    ...source,
    resolveCommit: async () => commit,
})

/**
 * Reads the top-level files of an upstream directory that end with one of the suffixes, in path order
 * @param {Manifest} manifest
 * @param {Source} source
 * @param {string} commit
 * @param {{ directory: string, label: string, suffixes: string[] }} target
 */
export async function readDirectory(manifest, source, commit, { directory, label, suffixes }) {
    const entries = await source.listDirectory(manifest.repository, commit, directory)
    if (entries.some(({ path }) => !path.startsWith(`${directory}/`) || path.split("/").includes("..")))
        throw new Error(`Upstream ${label} listing is outside its directory`)
    // Only the top level is read, so a nested entry fails the check instead of hiding its contents
    if (entries.some(({ type }) => type !== "file"))
        throw new Error(
            `Upstream ${label} directory contains a subdirectory or other non-file entry. Extend the check to read it`,
        )
    const paths = entries.map(({ path }) => path).filter((path) => suffixes.some((suffix) => path.endsWith(suffix)))
    const documents = []
    for (const path of paths.sort(compare))
        documents.push({
            path,
            text: (await source.fetchFile(manifest.repository, commit, path)).toString("utf8"),
        })
    return documents
}

/**
 * Lists a folder's direct entries at a commit. An empty directory is the repository root
 * @param {Manifest} manifest
 * @param {Source} source
 * @param {string} commit
 * @param {string} directory
 */
export async function listFolder(manifest, source, commit, directory) {
    const entries = await source.listDirectory(manifest.repository, commit, directory)
    const prefix = directory ? `${directory}/` : ""
    if (
        entries.some(
            ({ path }) =>
                !path.startsWith(prefix) ||
                path.length === prefix.length ||
                path.slice(prefix.length).includes("/") ||
                path.split("/").includes(".."),
        )
    )
        throw new Error(`Upstream listing of ${directory || "the repository root"} is outside it`)
    return entries
}

/**
 * The entry a path names at a commit, read from its folder's listing, or undefined when the path does not exist
 * @param {Manifest} manifest
 * @param {Source} source
 * @param {string} commit
 * @param {string} path
 */
const findEntry = async (manifest, source, commit, path) =>
    (await listFolder(manifest, source, commit, path.split("/").slice(0, -1).join("/"))).find(
        (entry) => entry.path === path,
    )

/**
 * Every file under a watched path, which may be a file or a folder, by its Git object ID. Uses a single recursive Git
 * tree listing when available and not truncated, falling back to folder listings otherwise, so nothing is downloaded
 * unless a listing leaves an ID out. A path that does not exist has no files, so removing or renaming a watched tree
 * is reported as a change instead of failing the check
 * @param {Manifest} manifest
 * @param {Source} source
 * @param {string} commit
 * @param {string} path
 */
export async function readPathFiles(manifest, source, commit, path) {
    /** @type {Map<string, string>} */
    const ids = new Map()
    const tree = source.listTree ? await source.listTree(manifest.repository, commit) : undefined
    if (tree && !tree.truncated) {
        const prefix = `${path}/`
        for (const entry of tree.entries) {
            if (entry.path !== path && !entry.path.startsWith(prefix)) continue
            if (entry.type === "tree") continue
            if (entry.type === "blob" && entry.mode !== "120000")
                ids.set(
                    entry.path,
                    entry.sha ?? gitObjectId(await source.fetchFile(manifest.repository, commit, entry.path)),
                )
            else if (entry.type === "blob" && entry.mode === "120000") ids.set(entry.path, `symlink ${entry.sha ?? ""}`)
            else if (entry.type === "commit") ids.set(entry.path, `submodule ${entry.sha ?? ""}`)
            else ids.set(entry.path, `${entry.type} ${entry.sha ?? ""}`)
        }
        return ids
    }
    const add = async (/** @type {{ path: string, type: string, sha?: string }} */ entry) => {
        if (entry.type === "dir")
            for (const child of await listFolder(manifest, source, commit, entry.path)) await add(child)
        else if (entry.type === "file")
            ids.set(
                entry.path,
                entry.sha ?? gitObjectId(await source.fetchFile(manifest.repository, commit, entry.path)),
            )
        else ids.set(entry.path, `${entry.type} ${entry.sha ?? ""}`)
    }
    const entry = await findEntry(manifest, source, commit, path)
    if (entry) await add(entry)
    return ids
}

/** @param {Map<string, string>} ids */
export const treeHash = (ids) =>
    sha256(
        Buffer.from(
            [...ids]
                .map(([path, id]) => `${path} ${id}`)
                .sort(compare)
                .join("\n"),
        ),
    )

/**
 * The subfolders of each folder in folderParents at a commit, in path order
 * @param {Manifest} manifest
 * @param {Source} source
 * @param {string} commit
 */
export async function readFolders(manifest, source, commit) {
    const folders = []
    for (const parent of folderParents) {
        if (parent && (await findEntry(manifest, source, commit, parent))?.type !== "dir") continue
        for (const { path, type } of await listFolder(manifest, source, commit, parent))
            if (type === "dir") folders.push(path)
    }
    return folders.sort(compare)
}

/**
 * @param {Manifest} manifest
 * @param {Source} source
 * @param {string} commit
 */
export const readGatewayDocs = (manifest, source, commit) =>
    readDirectory(manifest, source, commit, {
        directory: manifest.gatewayDocs.path,
        label: "gateway documentation",
        suffixes: documentSuffixes,
    })

/**
 * The endpoint map's docs files at a commit with their hashes: The config, then every Markdown page under the HTTP API
 * folder and its subfolders, in path order
 * @param {Manifest} manifest
 * @param {Source} source
 * @param {string} commit
 * @returns {Promise<PinnedFile[]>}
 */
export async function readEndpointDocs(manifest, source, commit) {
    const list = async (/** @type {string} */ directory) => {
        const entries = await source.listDirectory(manifest.repository, commit, directory)
        /** @type {string[]} */
        const paths = []
        for (const { path, type } of entries) {
            if (!path.startsWith(`${directory}/`) || path.split("/").includes(".."))
                throw new Error("Upstream endpoint docs listing is outside its directory")
            if (type === "dir") paths.push(...(await list(path)))
            else if (type !== "file")
                throw new Error(`Upstream endpoint docs folder contains ${path}, which is neither a file nor a folder`)
            else if (documentSuffixes.some((suffix) => path.endsWith(suffix))) paths.push(path)
        }
        return paths
    }
    const paths = [endpointDocsConfig, ...(await list(endpointDocsDirectory)).sort(compare)]
    const files = []
    for (const path of paths)
        files.push({
            path,
            sha256: sha256(await source.fetchFile(manifest.repository, commit, path)),
        })
    return files
}

/**
 * Hashes a set of documents by path and content, so an added, removed or edited document changes the hash
 * @param {{ path: string, text: string }[]} documents
 */
export function documentsHash(documents) {
    const lines = documents.map(({ path, text }) => `${path} ${sha256(Buffer.from(text))}`).sort(compare)
    return sha256(Buffer.from(lines.join("\n")))
}
