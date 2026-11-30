// @ts-check

// Markdown escaping, drift summary rendering, source commit listing and GitHub comment capping

/**
 * @typedef {import("./manifest.js").Baseline} Baseline
 * @typedef {import("./manifest.js").SurfaceChanges} SurfaceChanges
 * @typedef {Awaited<ReturnType<typeof import("./check.js").checkUpstream>>} CheckResult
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
 * @param {string} [indent]
 */
function nameList(label, names, indent = "") {
    if (!names.length) return []
    const shown = names.slice(0, listLimit).map(escape).join(", ")
    return [
        `${indent}- ${label} (${names.length}): ${shown}${names.length > listLimit ? `, and ${names.length - listLimit} more` : ""}`,
    ]
}

/**
 * @param {string} label
 * @param {{ name: string, details: string[] }[]} entries
 */
function detailedList(label, entries) {
    if (!entries.length) return []
    const lines = [`- ${label} (${entries.length}):`]
    for (const { name, details } of entries.slice(0, detailedLimit)) {
        const more = details.length > detailLimit ? `, plus ${details.length - detailLimit} more` : ""
        lines.push(`  - ${escape(name)}: ${details.slice(0, detailLimit).map(escape).join(", ")}${more}`)
    }
    lines.push(
        ...nameList(
            "Not detailed",
            entries.slice(detailedLimit).map(({ name }) => name),
            "  ",
        ),
    )
    return lines
}

/**
 * @param {string} title
 * @param {SurfaceChanges} changes
 */
function surfaceReport(title, { application, userOnly }) {
    const reachable = [
        ...nameList("Added", application.added),
        ...nameList("Removed", application.removed),
        ...detailedList("Changed", application.changed),
        ...nameList("Wording only", application.wordingOnly),
    ]
    const other = [
        ...nameList("Added", userOnly.added),
        ...nameList("Removed", userOnly.removed),
        ...nameList(
            "Changed",
            userOnly.changed.map(({ name }) => name),
        ),
        ...nameList("Wording only", userOnly.wordingOnly),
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
 */
function changeReport(result) {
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
            ...nameList("Changed", facts),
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
                ...nameList(`Files added in ${escape(path)}`, files?.added ?? []),
                ...nameList(`Files removed from ${escape(path)}`, files?.removed ?? []),
                ...nameList(`Files changed in ${escape(path)}`, files?.changed ?? []),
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
                ...nameList(`Files added in ${escape(path)}`, files?.added ?? []),
                ...nameList(`Files removed from ${escape(path)}`, files?.removed ?? []),
                ...nameList(`Files changed in ${escape(path)}`, files?.changed ?? []),
            ]),
            "",
        )
    if (result.newVoiceFolders.length)
        lines.push(
            "### New folders that may hold voice work",
            "",
            "Their names mention voice, RTC, media, WebTransport, QUIC, DAVE, LiveKit or an SFU. Consider watching them",
            "",
            ...nameList("Added", result.newVoiceFolders),
            "",
        )
    if (result.openapi) {
        const endpoints = surfaceReport("REST endpoints", result.openapi.endpoints)
        const schemas = surfaceReport("Component schemas", result.openapi.schemas)
        if (endpoints.length || schemas.length)
            lines.push("Access groups follow OpenAPI metadata. Runtime credentials and permissions may differ", "")
        lines.push(...endpoints, ...schemas)
        if (result.openapi.other.length)
            lines.push("### Other OpenAPI sections", "", ...nameList("Changed", result.openapi.other), "")
        if (!endpoints.length && !schemas.length && !result.openapi.other.length)
            lines.push("### OpenAPI", "", "- Only formatting changed", "")
    }
    if (result.gateway) {
        const details = [
            ...nameList("Files added", result.gateway.files.added),
            ...nameList("Files removed", result.gateway.files.removed),
            ...nameList("Sections added", result.gateway.added),
            ...nameList("Sections removed", result.gateway.removed),
            ...detailedList("Field tables changed", result.gateway.fields),
            ...nameList("Text only", result.gateway.textOnly),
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
            ...nameList("Added", result.buckets.added),
            ...nameList("Removed", result.buckets.removed),
            "",
        )
    }
    return lines
}

/**
 * @param {CheckResult} result
 * @param {Pick<Baseline, "kind" | "reason">} [baseline]
 * @param {CheckResult} [sincePin] Comparison of the same upstream commit with the repository pin
 */
export function renderReport(result, baseline = { kind: "repository-pin" }, sincePin) {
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
        ...changeReport(result),
    ]
    if (sincePin)
        lines.push(
            "## Since the repository pin",
            "",
            sincePin.drift
                ? "Watched documents differ from the repository pin"
                : "Watched documents match the repository pin",
            "",
            ...changeReport(sincePin),
        )
    return lines.join("\n")
}

/**
 * @param {string} repository
 * @param {{ sha: string, subject: string }[]} commits
 */
export function sourceReport(repository, commits) {
    if (!commits.length) return ["## Source changes to review", "", "No commit touched a watched path"]
    return [
        "## Source changes to review",
        "",
        "Bot impact has not been checked",
        "",
        ...commits.map(
            ({ sha, subject }) =>
                `- [${sha.slice(0, 10)}](https://github.com/${repository}/commit/${sha}) ${escape(subject.slice(0, subjectLimit))}`,
        ),
    ]
}

/**
 * Cuts a comment at a line end when GitHub would refuse it, because a refused comment would stop every later report
 * @param {string} text
 */
export function limitComment(text) {
    if (text.length <= commentLimit) return text
    const cut = text.lastIndexOf("\n", commentLimit)
    let end = cut > 0 ? cut : commentLimit
    if (end > 0 && end < text.length) {
        const last = text.charCodeAt(end - 1)
        if (last >= 0xd800 && last <= 0xdbff) end -= 1
    }
    return `${text.slice(0, end)}\n\nThis report is too long for one comment. The run's job summary has all of it`
}
