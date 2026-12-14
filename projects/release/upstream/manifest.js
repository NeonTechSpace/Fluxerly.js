// @ts-check

// Manifest schema, validation, watched paths and shared helpers for upstream Fluxer drift checks
import { createHash } from "node:crypto"
import { fileURLToPath } from "node:url"
import { defaultMaxBytes, upstreamCachePath } from "../upstream-cache.js"

export const manifestPath = fileURLToPath(new URL("./manifest.json", import.meta.url))
export const fluxerPinPath = fileURLToPath(new URL("../../sdk/src/internal/fluxer-pin.ts", import.meta.url))
// The CLI, the SDK's fixture generators, its guild feature check and the website's endpoint map share this gitignored
// cache folder: Top-level Git object IDs alongside sha256/<sha256> content-addressed copies
export const copiesPath = upstreamCachePath
export const commitPattern = /^[a-f0-9]{40}$/
export const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
export const maximumBytes = defaultMaxBytes
export const documentSuffixes = [".md", ".mdx"]

// The Fluxer docs files the website's endpoint map reads (projects/web/scripts/docs/fluxer-source.mjs): The docs site's
// config, whose sidebar orders the pages, and every page under the HTTP API folder. Each is pinned by hash, so the build
// checks every file it uses, downloaded or cached, against this repository
export const endpointDocsConfig = "fluxer_docs/astro.config.ts"
export const endpointDocsDirectory = "fluxer_docs/src/content/docs/http-api"

// Fluxer paths whose changes can reach a bot, listed for review. A commit touching one is not proof of bot impact
export const watchedPaths = [
    "fluxer_api/src/api",
    // Rate limit headers and retry_after, the search matching that message search forwards to, the filename media
    // type lookup that decides which attachment:// files can be embed media, and signed attachment URLs
    "fluxer_api/pkgs/rate_limit",
    "fluxer_api/pkgs/elasticsearch_search/src",
    "fluxer_api/pkgs/mime_utils/src",
    "fluxer_api/pkgs/media_proxy_utils/src",
    // The message, user and shared services that build message, history, embed and partial user JSON
    "fluxer_messages/src",
    "fluxer_users/src",
    "fluxer_common/rs/fluxer-common/src",
    "fluxer_gateway/src",
    "fluxer_gateway/gleam.toml",
    "fluxer_gateway/manifest.toml",
    "fluxer_gateway/rust",
    "fluxer_common/js/fluxer-schema",
    "fluxer_common/js/fluxer-constants",
    // Default and trait limits, such as bot attachment sizes and attachment counts
    "fluxer_common/js/fluxer-limits/src",
    "fluxer_common/js/fluxer-errors",
    "fluxer_common/js/fluxer-instance-bootstrap",
    "fluxer_media_proxy/src",
    "fluxer_unfurl/src",
    "fluxer_docs/src/content/docs/gateway",
    "fluxer_docs/src/content/docs/http-api",
    // Fluxer's upload and rate limit guides
    "fluxer_docs/src/content/docs/topics",
    "pnpm-workspace.yaml",
]

// Bot-impact areas grouping every watched upstream path for triaging drift reports with --commits
/** @type {readonly { area: string, paths: readonly string[] }[]} */
export const watchedPathAreas = [
    {
        area: "REST API & HTTP docs",
        paths: ["fluxer_api/src/api", "fluxer_docs/src/content/docs/http-api", "fluxer_docs/src/content/docs/topics"],
    },
    {
        area: "Gateway",
        paths: [
            "fluxer_gateway/src",
            "fluxer_gateway/gleam.toml",
            "fluxer_gateway/manifest.toml",
            "fluxer_gateway/rust",
            "fluxer_docs/src/content/docs/gateway",
        ],
    },
    {
        area: "Schemas, constants, limits & errors",
        paths: [
            "fluxer_common/js/fluxer-schema",
            "fluxer_common/js/fluxer-constants",
            "fluxer_common/js/fluxer-limits/src",
            "fluxer_common/js/fluxer-errors",
            "fluxer_common/js/fluxer-instance-bootstrap",
        ],
    },
    {
        area: "Messages, users & common services",
        paths: ["fluxer_messages/src", "fluxer_users/src", "fluxer_common/rs/fluxer-common/src"],
    },
    {
        area: "Rate limits & media",
        paths: [
            "fluxer_api/pkgs/rate_limit",
            "fluxer_api/pkgs/elasticsearch_search/src",
            "fluxer_api/pkgs/mime_utils/src",
            "fluxer_api/pkgs/media_proxy_utils/src",
            "fluxer_media_proxy/src",
            "fluxer_unfurl/src",
        ],
    },
    {
        area: "Workspace & tooling",
        paths: ["pnpm-workspace.yaml"],
    },
]

const areaByPath = new Map(
    watchedPathAreas.flatMap(({ area, paths }) => paths.map((path) => /** @type {[string, string]} */ ([path, area]))),
)

/**
 * Maps a watched upstream path to its bot-impact review area
 * @param {string} path
 */
export const areaOfWatchedPath = (path) => areaByPath.get(path) ?? "Other"

// Folders whose subfolders are compared with the baseline's: The repository root and Fluxer's package folders. A new
// subfolder whose name matches voiceNames may hold Fluxer's new voice system, which no watched path can name before it
// exists. A missing folder here is skipped, since it only narrows the comparison
export const folderParents = ["", "fluxer_common/js", "fluxer_common/rs", "fluxer_app/pkgs", "fluxer_api/pkgs"]
export const voiceNames = /voice|rtc|media|webtransport|quic|dave|livekit|sfu/i

/**
 * @typedef {{ path: string, sha256: string }} PinnedFile
 * @typedef {{ repository: string, branch: string, commit: string, pin?: string, files: { openapi: PinnedFile }, endpointDocs?: PinnedFile[], gatewayDocs: PinnedFile, rateLimits: PinnedFile, sourceFacts?: PinnedFile[], sourceTrees?: PinnedFile[], voice?: PinnedFile[], folders?: string[] }} Manifest
 * @typedef {{
 *     resolveCommit(repository: string, branch: string): Promise<string>,
 *     fetchFile(repository: string, commit: string, path: string): Promise<Buffer>,
 *     listDirectory(repository: string, commit: string, directory: string): Promise<{ path: string, type: string, sha?: string }[]>,
 *     listTree?(repository: string, commit: string): Promise<{ truncated: boolean, entries: { path: string, type: string, mode?: string, sha?: string }[] } | undefined>,
 *     listCommits(repository: string, head: string, options: { path?: string, page: number }): Promise<{ sha: string, subject: string }[]>,
 *     checkPath(repository: string, commit: string, path: string): Promise<void>,
 * }} Source
 * @typedef {{ added: string[], removed: string[], changed: { name: string, details: string[] }[], wordingOnly: string[] }} ChangeGroup
 * @typedef {{ application: ChangeGroup, userOnly: ChangeGroup }} SurfaceChanges
 * @typedef {{ manifest: Manifest, kind: "previous-run" | "repository-pin", reason?: string }} Baseline
 */

/** @param {Buffer} bytes */
export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")

/**
 * @param {string} a
 * @param {string} b
 */
export const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

/**
 * The Git object ID of a file's bytes, the sha a folder listing names it by
 * @param {Buffer} bytes
 */
export const gitObjectId = (bytes) => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex")

const pinnedPath = (/** @type {any} */ file) =>
    typeof file?.path === "string" &&
    !file.path.startsWith("/") &&
    !file.path.split("/").includes("..") &&
    /^[a-f0-9]{64}$/.test(file.sha256 ?? "")

/**
 * The endpoint map's docs files: The config and pages under the HTTP API folder, each once. Only the repository pin has
 * them, since a drift check's observation does not read them
 * @param {any} files
 */
const endpointDocsValid = (files) =>
    files === undefined ||
    (Array.isArray(files) &&
        files.every(pinnedPath) &&
        files.some((/** @type {PinnedFile} */ file) => file.path === endpointDocsConfig) &&
        files.every(
            (/** @type {PinnedFile} */ { path }) =>
                path === endpointDocsConfig ||
                (path.startsWith(`${endpointDocsDirectory}/`) &&
                    documentSuffixes.some((suffix) => path.endsWith(suffix))),
        ) &&
        new Set(files.map((/** @type {PinnedFile} */ file) => file.path)).size === files.length)

/**
 * Fluxer source files whose rules the SDK copies, such as request limits in its schemas, which the OpenAPI document leaves
 * out. Each is watched by hash, each path once
 * @param {any} files
 */
const sourceFactsValid = (files) =>
    files === undefined ||
    (Array.isArray(files) &&
        files.every(pinnedPath) &&
        new Set(files.map((/** @type {PinnedFile} */ file) => file.path)).size === files.length)

/**
 * The subfolder paths found in folderParents, each once
 * @param {any} folders
 */
const foldersValid = (folders) =>
    folders === undefined ||
    (Array.isArray(folders) &&
        folders.every(
            (/** @type {any} */ path) =>
                typeof path === "string" &&
                path !== "" &&
                !path.startsWith("/") &&
                !path.split("/").includes("..") &&
                !path.split("/").includes(""),
        ) &&
        new Set(folders).size === folders.length)

/** @param {any} manifest @returns {Manifest} */
export function validateManifest(manifest) {
    const files = manifest?.files
    if (
        !repositoryPattern.test(manifest?.repository ?? "") ||
        typeof manifest.branch !== "string" ||
        !commitPattern.test(manifest.commit ?? "") ||
        // An observation records the repository pin it ran under, which decides whether the next run may compare with it
        (manifest.pin !== undefined && !commitPattern.test(manifest.pin)) ||
        !files ||
        Object.keys(files).sort().join(",") !== "openapi" ||
        !Object.values(files).every(pinnedPath) ||
        !pinnedPath(manifest.gatewayDocs) ||
        !pinnedPath(manifest.rateLimits) ||
        !endpointDocsValid(manifest.endpointDocs) ||
        !sourceFactsValid(manifest.sourceFacts) ||
        // Whole Fluxer source folders watched recursively by Git object ID, catching added, removed and renamed files
        !sourceFactsValid(manifest.sourceTrees) ||
        // Fluxer's voice docs and code, each a file or folder hashed with everything under it, each path once
        !sourceFactsValid(manifest.voice) ||
        !foldersValid(manifest.folders)
    )
        throw new Error("Upstream manifest is invalid")
    return manifest
}
