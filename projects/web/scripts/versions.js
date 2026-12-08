import { parseVersion, compareVersions } from "../../release/planning.js"
export { parseVersion, compareVersions }

// The snapshot format this site can build. Older release assets hold another site's pages, so they stay on GitHub and are not served
export const snapshotSchema = 3
const required = ["guides/index.md", "guides/quick-start.md", "guides/meta.json", "guides/glossary.md", "changelog.md", "reference/model.json", "reference/codes.json", "reference/links.json", "reference/endpoints.json"]

export function channelTargets(versions) {
    // Retired channels are never served
    const labels = { stable: "Stable", nightly: "Nightly" }
    const sorted = [...versions].sort(compareVersions).reverse()
    return Object.entries(labels).flatMap(([channel, label]) => {
        const version = sorted.find((v) => parseVersion(v).channel === channel)
        return version ? [{ version, label, path: channel === "stable" ? version : channel }] : []
    })
}

export function defaultVersion(versions) {
    return channelTargets(versions)[0]?.version ?? null
}

export function retainedVersions(versions) {
    const targets = new Set(channelTargets(versions).map((target) => target.version))
    return versions.filter((version) => parseVersion(version).channel === "stable" || targets.has(version))
}

/**
 * Plans active channel state for a public docs build. Stable owns /docs/ whenever present.
 * Nightly is built at /docs/nightly/ only when no Stable exists yet or Nightly is strictly newer than Stable,
 * otherwise Nightly matches Stable and redirects to /docs/
 * @param {string[]} versions
 */
export function planDocsChannels(versions) {
    const channels = channelTargets(versions)
    const newest = channels[0] ?? null
    const stable = channels.find((target) => target.label === "Stable") ?? null
    const nightly = channels.find((target) => target.label === "Nightly") ?? null
    const nightlyAhead = Boolean(stable && nightly && compareVersions(nightly.version, stable.version) > 0)
    const nightlyMatchesStable = Boolean(stable && nightly && !nightlyAhead)
    const servedChannels = nightlyMatchesStable ? channels.filter((target) => target.label !== "Nightly") : channels
    return { channels, servedChannels, newest, stable, nightly, nightlyAhead, nightlyMatchesStable }
}

export function validateSnapshot(snapshot) {
    if (snapshot?.schemaVersion !== snapshotSchema || !/^[a-f0-9]{40}$/.test(snapshot.sourceCommit)) throw new Error("Invalid docs provenance")
    parseVersion(snapshot.version)
    if (!Array.isArray(snapshot.files) || snapshot.files.length === 0) throw new Error("Empty docs snapshot")
    const paths = new Set()
    for (const file of snapshot.files) {
        if (
            typeof file.path !== "string" ||
            !/^[\w.\- /]+$/.test(file.path) ||
            file.path.split("/").some((part) => !part || part === "." || part === "..") ||
            paths.has(file.path) ||
            typeof file.content !== "string"
        )
            throw new Error("Invalid docs snapshot file")
        paths.add(file.path)
    }
    if (required.some((path) => !paths.has(path))) throw new Error("Incomplete docs snapshot")
    return snapshot
}

export const removedVersionNotice = "This release is no longer published on npm. Install a newer release instead"

/**
 * Classifies served versions from npm's registry document into npm-deprecated versions (keeping npm's own message) and
 * older historical snapshots no longer published on npm. Required versions (active channels) missing from npm throw,
 * since a just-published release or stale response must not go unmarked
 * @param {unknown} packument @param {string[]} versions @param {{ required?: string[] }} [options] @returns {{ deprecated: Record<string, string>, removed: Record<string, string> }}
 */
export function npmVersionStatus(packument, versions, options = {}) {
    const listed = /** @type {{ versions?: Record<string, { deprecated?: unknown }> }} */ (packument)?.versions
    if (!listed || typeof listed !== "object" || Object.keys(listed).length === 0) throw new Error("npm's registry document lists no versions")
    const required = new Set(options.required ?? versions)
    /** @type {Record<string, string>} */
    const deprecated = {}
    /** @type {Record<string, string>} */
    const removed = {}
    for (const version of versions) {
        const entry = listed[version]
        if (!entry || typeof entry !== "object") {
            if (required.has(version))
                throw new Error(`npm's registry document doesn't list ${version}, so whether it is deprecated is unknown. A version published a moment ago can take a minute to appear there`)
            removed[version] = removedVersionNotice
            continue
        }
        if (typeof entry.deprecated === "string" && entry.deprecated.trim()) deprecated[version] = entry.deprecated.trim()
    }
    return { deprecated, removed }
}
