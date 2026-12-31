// @ts-check

// Markdown escaping, drift summary rendering, source commit listing and GitHub comment capping
import { watchedPathAreas } from "./manifest.js"

/**
 * @typedef {import("./manifest.js").Baseline} Baseline
 * @typedef {import("./manifest.js").SurfaceChanges} SurfaceChanges
 * @typedef {Awaited<ReturnType<typeof import("./check.js").checkUpstream>>} CheckResult
 * @typedef {{ sha: string, subject: string, paths?: string[], areas?: string[] }} WatchedCommit
 */

const listLimit = 30
// GitHub refuses an issue comment over 65,536 characters
const commentLimit = 60_000
const subjectLimit = 200
// A regenerated upstream document can change hundreds of schemas, so details stop here to keep the job summary readable
const detailedLimit = 40
const detailLimit = 6

/**
 * Makes upstream text inert in Markdown. A zero-width space stops GitHub reading a mention, an issue reference, an issue
 * path such as owner/repo/issues/1 or a bare link, each of which would reach people or issues. An entity would not, since
 * GitHub decodes it first. The spaces go in before entities, whose own # must stay intact
 * @param {string} value
 */
function escape(value) {
    return (
        value
            // oxlint-disable-next-line no-control-regex -- Control characters are replaced so upstream text cannot break the summary
            .replace(/[\u0000-\u001f\u007f]/g, " ")
            .replace(/(?<=[@#]|:(?=\/\/)|\/(?=\d)|\bwww(?=\.)|\bgh(?=-\d))/gi, "\u200b")
            .replace(/[&<>|`*_[\]\\]/g, (character) => `&#${character.charCodeAt(0)};`)
    )
}

/**
 * @param {string} label
 * @param {string[]} names
 * @param {{ indent?: string, full?: boolean }} [options]
 */
function nameList(label, names, { indent = "", full = false } = {}) {
    if (!names.length) return []
    const limit = full ? names.length : listLimit
    const shown = names.slice(0, limit).map(escape).join(", ")
    return [
        `${indent}- ${label} (${names.length}): ${shown}${names.length > limit ? `, and ${names.length - limit} more` : ""}`,
    ]
}

/**
 * @param {string} label
 * @param {{ name: string, details: string[] }[]} entries
 * @param {{ full?: boolean }} [options]
 */
function detailedList(label, entries, { full = false } = {}) {
    if (!entries.length) return []
    const entryLimit = full ? entries.length : detailedLimit
    const itemLimit = full ? Infinity : detailLimit
    const lines = [`- ${label} (${entries.length}):`]
    for (const { name, details } of entries.slice(0, entryLimit)) {
        const shownDetails = Number.isFinite(itemLimit) ? details.slice(0, itemLimit) : details
        const more = details.length > shownDetails.length ? `, plus ${details.length - shownDetails.length} more` : ""
        lines.push(`  - ${escape(name)}: ${shownDetails.map(escape).join(", ")}${more}`)
    }
    lines.push(
        ...nameList(
            "Not detailed",
            entries.slice(entryLimit).map(({ name }) => name),
            { indent: "  ", full },
        ),
    )
    return lines
}

/**
 * @param {string} title
 * @param {SurfaceChanges} changes
 * @param {{ full?: boolean }} [options]
 */
function surfaceReport(title, { application, userOnly }, options = {}) {
    const { full = false } = options
    const reachable = [
        ...nameList("Added", application.added, { full }),
        ...nameList("Removed", application.removed, { full }),
        ...detailedList("Changed", application.changed, { full }),
        ...nameList("Wording only", application.wordingOnly, { full }),
    ]
    const other = [
        ...nameList("Added", userOnly.added, { full }),
        ...nameList("Removed", userOnly.removed, { full }),
        ...(full
            ? detailedList("Changed", userOnly.changed, { full })
            : nameList(
                  "Changed",
                  userOnly.changed.map(({ name }) => name),
                  { full },
              )),
        ...nameList("Wording only", userOnly.wordingOnly, { full }),
    ]
    if (!reachable.length && !other.length) return []
    return [
        `### ${title}`,
        "",
        ...(reachable.length ? ["OpenAPI lists bot, OAuth2 or no security requirement:", "", ...reachable, ""] : []),
        ...(other.length ? ["Other operations and schemas:", "", ...other, ""] : []),
    ]
}

/**
 * Lists the result for each watched document and describes what changed
 * @param {CheckResult} result
 * @param {{ full?: boolean }} [options]
 */
function changeReport(result, options = {}) {
    const { full = false } = options
    // Changed documents come first, so the rows to review are not buried among the unchanged ones
    const documents = [
        ...Object.values(result.files).map((file) => [escape(file.path), file.changed, ""]),
        [`Gateway documents in ${escape(result.gatewayDocs.path)}`, result.gatewayDocs.changed, ""],
        [`Rate-limit buckets in ${escape(result.rateLimits.path)}`, result.rateLimits.changed, ""],
        ...result.sourceFacts.map((fact) => [escape(fact.path), fact.changed, ""]),
        ...(result.sourceTrees ?? []).map((entry) => [
            `Source files in ${escape(entry.path)}`,
            entry.changed,
            entry.found ? "" : ", not found",
        ]),
        ...result.voice.map((entry) => [
            `Voice files in ${escape(entry.path)}`,
            entry.changed,
            entry.found ? "" : ", not found",
        ]),
    ]
    const changed = documents.filter(([, hasChanged]) => hasChanged)
    const lines = [
        `${changed.length} of ${documents.length} watched documents changed ([commit range](https://github.com/${result.repository}/compare/${result.pinnedCommit}...${result.commit}))`,
        "",
        "| Document | Result |",
        "| --- | --- |",
        ...[...changed, ...documents.filter(([, hasChanged]) => !hasChanged)].map(
            ([name, hasChanged, note]) => `| ${name} | ${hasChanged ? "changed" : "unchanged"}${note} |`,
        ),
        "",
    ]
    const facts = result.sourceFacts.filter((fact) => fact.changed).map((fact) => fact.path)
    if (facts.length)
        lines.push(
            "### Fluxer source files the SDK copies rules from",
            "",
            "Review the SDK limits and checks that cite each changed file",
            "",
            ...nameList("Changed", facts, { full }),
            "",
        )
    const sourceTrees = (result.sourceTrees ?? []).filter((entry) => entry.files)
    if (sourceTrees.length)
        lines.push(
            "### Fluxer source folders the SDK tracks",
            "",
            "Review added, removed or changed files in each watched source folder",
            "",
            ...sourceTrees.flatMap(({ path, files }) => [
                ...nameList(`Files added in ${escape(path)}`, files?.added ?? [], { full }),
                ...nameList(`Files removed from ${escape(path)}`, files?.removed ?? [], { full }),
                ...nameList(`Files changed in ${escape(path)}`, files?.changed ?? [], { full }),
            ]),
            "",
        )
    const voice = result.voice.filter((entry) => entry.files)
    if (voice.length)
        lines.push(
            "### Fluxer voice docs and code",
            "",
            "Review whether bot voice, its transport or its contract changed",
            "",
            ...voice.flatMap(({ path, files }) => [
                ...nameList(`Files added in ${escape(path)}`, files?.added ?? [], { full }),
                ...nameList(`Files removed from ${escape(path)}`, files?.removed ?? [], { full }),
                ...nameList(`Files changed in ${escape(path)}`, files?.changed ?? [], { full }),
            ]),
            "",
        )
    if (result.newVoiceFolders.length)
        lines.push(
            "### New folders that may hold voice work",
            "",
            "Their names mention voice, RTC, media, WebTransport, QUIC, DAVE, LiveKit or an SFU. Consider watching them",
            "",
            ...nameList("Added", result.newVoiceFolders, { full }),
            "",
        )
    if (result.openapi) {
        const endpoints = surfaceReport("REST endpoints", result.openapi.endpoints, { full })
        const schemas = surfaceReport("Component schemas", result.openapi.schemas, { full })
        if (endpoints.length || schemas.length)
            lines.push("Access groups follow OpenAPI metadata. Runtime credentials and permissions may differ", "")
        lines.push(...endpoints, ...schemas)
        if (result.openapi.other.length)
            lines.push("### Other OpenAPI sections", "", ...nameList("Changed", result.openapi.other, { full }), "")
        if (!endpoints.length && !schemas.length && !result.openapi.other.length)
            lines.push(
                "### OpenAPI",
                "",
                result.openapi.formattingOnly
                    ? "- Only formatting changed"
                    : "- Review the raw OpenAPI diff. The document changed outside the fields compared here",
                "",
            )
    }
    if (result.gateway) {
        const details = [
            ...nameList("Files added", result.gateway.files.added, { full }),
            ...nameList("Files removed", result.gateway.files.removed, { full }),
            ...nameList("Sections added", result.gateway.added, { full }),
            ...nameList("Sections removed", result.gateway.removed, { full }),
            ...detailedList("Field tables changed", result.gateway.fields, { full }),
            ...nameList("Text only", result.gateway.textOnly, { full }),
        ]
        lines.push(
            "### Gateway events and other named sections",
            "",
            ...(details.length ? details : ["- Only text outside named sections changed"]),
            "",
        )
    }
    if (result.buckets) {
        lines.push(
            "### Rate-limit buckets with resource parameters",
            "",
            ...nameList("Added", result.buckets.added, { full }),
            ...nameList("Removed", result.buckets.removed, { full }),
            "",
        )
    }
    return lines
}

/**
 * @param {CheckResult} result
 * @param {Pick<Baseline, "kind" | "reason">} [baseline]
 * @param {CheckResult} [sincePin] Comparison of the same upstream commit with the repository pin
 * @param {{ full?: boolean }} [options]
 */
export function renderReport(result, baseline = { kind: "repository-pin" }, sincePin, options = {}) {
    const kind = baseline.kind === "previous-run" ? "Previous run" : "Repository pin"
    const lines = [
        "## Upstream Fluxer drift",
        "",
        result.drift
            ? "Watched documents changed since the comparison baseline"
            : "Watched documents match the comparison baseline",
        "",
        `Baseline: ${kind} at ${escape(result.pinnedCommit.slice(0, 10))}, upstream now at ${escape(result.commit.slice(0, 10))}`,
        "",
        ...(baseline.reason ? [`Why this baseline: ${escape(baseline.reason)}`, ""] : []),
        ...changeReport(result, options),
    ]
    if (sincePin)
        lines.push(
            "## Since the repository pin",
            "",
            sincePin.drift
                ? "Watched documents differ from the repository pin"
                : "Watched documents match the repository pin",
            "",
            ...changeReport(sincePin, options),
        )
    return lines.join("\n")
}

/**
 * Groups watched commits by bot-impact area in canonical review order
 * @param {readonly WatchedCommit[]} commits
 */
export function groupCommitsByArea(commits) {
    /** @type {Map<string, WatchedCommit[]>} */
    const grouped = new Map()
    for (const commit of commits) {
        const areas = commit.areas?.length ? commit.areas : ["Other"]
        for (const area of areas) {
            let list = grouped.get(area)
            if (!list) {
                list = []
                grouped.set(area, list)
            }
            list.push(commit)
        }
    }
    const order = watchedPathAreas.map(({ area }) => area)
    const remaining = [...grouped.keys()].filter((area) => !order.includes(area)).sort()
    return [...order, ...remaining]
        .filter((area) => grouped.has(area))
        .map((area) => ({ area, commits: /** @type {WatchedCommit[]} */ (grouped.get(area)) }))
}

/**
 * @param {string} repository
 * @param {readonly WatchedCommit[]} commits
 * @param {{ full?: boolean }} [options]
 */
export function sourceReport(repository, commits, { full = false } = {}) {
    if (!commits.length) return ["## Source changes to review", "", "No commit touched a watched path"]
    return [
        "## Source changes to review",
        "",
        "Bot impact has not been checked",
        "",
        ...commits.map(({ sha, subject }) => {
            const text = full ? subject : subject.slice(0, subjectLimit)
            return `- [${sha.slice(0, 10)}](https://github.com/${repository}/commit/${sha}) ${escape(text)}`
        }),
    ]
}

/**
 * Renders watched commits grouped by bot-impact area for local triage with --commits
 * @param {string} repository
 * @param {readonly WatchedCommit[]} commits
 * @param {{ full?: boolean }} [options]
 */
export function groupedSourceReport(repository, commits, { full = false } = {}) {
    if (!commits.length) return ["## Source changes to review", "", "No commit touched a watched path"]
    const sections = groupCommitsByArea(commits).flatMap(({ area, commits: areaCommits }) => [
        `### ${area} (${areaCommits.length})`,
        "",
        ...areaCommits.map(({ sha, subject }) => {
            const text = full ? subject : subject.slice(0, subjectLimit)
            return `- [${sha.slice(0, 10)}](https://github.com/${repository}/commit/${sha}) ${escape(text)}`
        }),
        "",
    ])
    while (sections.at(-1) === "") sections.pop()
    return ["## Source changes to review", "", "Bot impact has not been checked", "", ...sections]
}

/**
 * Cuts a report at a line end when GitHub would refuse it, because a refused comment would stop every later report
 * @param {string} text
 * @param {string} [rest] Where the part that is cut off can be read
 */
export function limitComment(
    text,
    rest = "This report is too long for one comment. The run's job summary has all of it",
) {
    if (text.length <= commentLimit) return text
    const cut = text.lastIndexOf("\n", commentLimit)
    let end = cut > 0 ? cut : commentLimit
    if (end > 0 && end < text.length) {
        const last = text.charCodeAt(end - 1)
        if (last >= 0xd800 && last <= 0xdbff) end -= 1
    }
    return `${text.slice(0, end)}\n\n${rest}`
}
