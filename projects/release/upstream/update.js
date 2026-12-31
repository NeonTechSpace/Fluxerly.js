// @ts-check

// CLI argument parsing, baseline selection, observation recording and pin updates
import { appendFile, readFile, writeFile } from "node:fs/promises"
import {
    pruneSha256Cache,
    readContractSourceHashes,
    sha256Hex,
    writePinHashes,
    writeVerifiedSha256,
} from "../upstream-cache.js"
import { checkUpstream, watchedCommits } from "./check.js"
import {
    atCommit,
    githubSource,
    keepingCopies,
    readDirectory,
    readEndpointDocs,
    readGatewayDocs,
    readPathFiles,
    remembering,
} from "./fetch.js"
import { commitPattern, fluxerPinPath, manifestPath, validateManifest } from "./manifest.js"
import { groupCommitsByArea, groupedSourceReport, limitComment, renderReport, sourceReport } from "./report.js"

/**
 * @typedef {import("./manifest.js").Baseline} Baseline
 * @typedef {import("./manifest.js").Manifest} Manifest
 * @typedef {import("./manifest.js").Source} Source
 * @typedef {Awaited<ReturnType<typeof checkUpstream>>} CheckResult
 * @typedef {{
 *     update?: string,
 *     baseline?: string,
 *     record?: string,
 *     comment?: string,
 *     overview?: string,
 *     commits?: boolean,
 *     full?: boolean,
 *     json?: boolean,
 *     manifestOnly?: boolean,
 * }} UpstreamOptions
 */

const maxPersistedVoiceFiles = 50

/** @param {string[]} args @returns {UpstreamOptions} */
function parseArguments(args) {
    /** @type {UpstreamOptions} */
    const options = {}
    for (let index = 0; index < args.length; index++) {
        const arg = args[index]
        if (arg === "--update" && options.update === undefined) {
            const commit = args[++index]
            if (!commit || !commitPattern.test(commit))
                throw new Error("--update requires the full 40-character commit that was reviewed")
            options.update = commit
        } else if (
            ["--baseline", "--record", "--comment", "--overview"].includes(arg) &&
            options[/** @type {"baseline" | "record" | "comment" | "overview"} */ (arg.slice(2))] === undefined
        ) {
            const path = args[++index]
            if (!path || path.startsWith("--")) throw new Error(`${arg} requires a file path`)
            options[/** @type {"baseline" | "record" | "comment" | "overview"} */ (arg.slice(2))] = path
        } else if (arg === "--commits" && options.commits === undefined) {
            options.commits = true
        } else if (arg === "--full" && options.full === undefined) {
            options.full = true
        } else if (arg === "--json" && options.json === undefined) {
            options.json = true
        } else if (arg === "--manifest-only" && options.manifestOnly === undefined) {
            options.manifestOnly = true
        } else
            throw new Error(
                "Use --update <commit> [--manifest-only] [--full] [--json] or [--baseline <file>] [--record <file>] [--comment <file>] [--overview <file>] [--commits] [--full] [--json], with each argument at most once",
            )
    }
    if (
        options.update &&
        (options.baseline || options.record || options.comment || options.overview || options.commits)
    )
        throw new Error("Use --update separately from --baseline, --record, --comment, --overview and --commits")
    if (options.manifestOnly && !options.update) throw new Error("--manifest-only requires --update <commit>")
    return options
}

/**
 * Renders projects/sdk/src/internal/fluxer-pin.ts in lockstep with projects/release/upstream/manifest.json
 * @param {string} repository
 * @param {string} commit
 */
export function renderFluxerPin(repository, commit) {
    return [
        "/**",
        " * Pinned Fluxer server repository and commit SHA targeted by this SDK release.",
        " * Kept in sync with projects/release/upstream/manifest.json and tested by triage-command.test.ts",
        " */",
        `export const pinnedFluxerRepository = ${JSON.stringify(repository)} as const`,
        `export const pinnedFluxerCommit = ${JSON.stringify(commit)} as const`,
        "",
    ].join("\n")
}

/**
 * The repository pin comes first: The previous run's observation is the baseline only when it recorded the pin it ran
 * under and the pin has not moved since. Otherwise the reviewed pin is newer than what that run reported, or may be, so
 * the comparison starts from the pin. Unusable observations fall back to the pin too, each with its reason
 * @param {Manifest} manifest
 * @param {string | undefined} path
 * @returns {Promise<Baseline>}
 */
async function readBaseline(manifest, path) {
    if (!path) return { manifest, kind: "repository-pin" }
    let text
    try {
        text = await readFile(path, "utf8")
    } catch {
        return {
            manifest,
            kind: "repository-pin",
            reason: "Previous-run baseline file is missing or unreadable",
        }
    }
    let value
    try {
        value = JSON.parse(text)
    } catch {
        return {
            manifest,
            kind: "repository-pin",
            reason: "Previous-run baseline file is not valid JSON",
        }
    }
    try {
        const previous = validateManifest(value)
        if (
            previous.repository !== manifest.repository ||
            previous.branch !== manifest.branch ||
            previous.files.openapi.path !== manifest.files.openapi.path ||
            previous.gatewayDocs.path !== manifest.gatewayDocs.path ||
            previous.rateLimits.path !== manifest.rateLimits.path
        )
            throw new Error("Baseline target differs from the repository manifest")
        if (previous.pin === undefined)
            return {
                manifest,
                kind: "repository-pin",
                reason: "The previous run's observation does not record the repository pin it ran under, so the pin may have moved since and is used",
            }
        if (previous.pin !== manifest.commit)
            return {
                manifest,
                kind: "repository-pin",
                reason: `The repository pin moved from ${previous.pin.slice(0, 10)} to ${manifest.commit.slice(0, 10)} since the previous run, so the pin is used`,
            }
        // A source file the repository pin watches but the previous run did not, such as one added since, compares with
        // its pinned hash until a run records it
        const sourceFacts = manifest.sourceFacts?.map(
            (fact) => previous.sourceFacts?.find(({ path }) => path === fact.path) ?? fact,
        )
        const sourceTrees = manifest.sourceTrees?.map(
            (entry) => previous.sourceTrees?.find(({ path }) => path === entry.path) ?? entry,
        )
        // The same goes for a watched voice path, and for the folder list when the previous run recorded none
        const voice = manifest.voice?.map((entry) => previous.voice?.find(({ path }) => path === entry.path) ?? entry)
        const folders = manifest.folders && (previous.folders ?? manifest.folders)
        return {
            manifest: {
                ...previous,
                ...(sourceFacts ? { sourceFacts } : {}),
                ...(sourceTrees ? { sourceTrees } : {}),
                ...(voice ? { voice } : {}),
                ...(folders ? { folders } : {}),
            },
            kind: "previous-run",
            reason: `The repository pin is still ${manifest.commit.slice(0, 10)}, as in the previous run, so that run's observation is used`,
        }
    } catch {
        return {
            manifest,
            kind: "repository-pin",
            reason: "Previous-run baseline is invalid or targets different upstream documents",
        }
    }
}

/**
 * @param {Manifest} manifest
 * @param {CheckResult} result
 * @param {string} [pin] The repository pin the run ran under, which a recorded observation keeps for the next run
 * @returns {Manifest}
 */
function observation(manifest, result, pin) {
    const file = (/** @type {string} */ key) => ({
        path: result.files[key].path,
        sha256: result.files[key].current,
    })
    return {
        repository: manifest.repository,
        branch: manifest.branch,
        commit: result.commit,
        ...(pin ? { pin } : {}),
        files: { openapi: file("openapi") },
        gatewayDocs: {
            path: result.gatewayDocs.path,
            sha256: result.gatewayDocs.current,
        },
        rateLimits: {
            path: result.rateLimits.path,
            sha256: result.rateLimits.current,
        },
        ...(manifest.sourceFacts
            ? {
                  sourceFacts: result.sourceFacts.map(({ path, current }) => ({
                      path,
                      sha256: current,
                  })),
              }
            : {}),
        ...(manifest.sourceTrees
            ? {
                  sourceTrees: result.sourceTrees.map(({ path, current }) => ({
                      path,
                      sha256: current,
                  })),
              }
            : {}),
        ...(manifest.voice
            ? {
                  voice: result.voice.map(({ path, current }) => ({
                      path,
                      sha256: current,
                  })),
              }
            : {}),
        ...(result.folders ? { folders: result.folders } : {}),
    }
}

/**
 * Persists every fetched pin document into the shared SHA-256 cache store so offline generators and parity checks
 * read directly from disk without repeating GitHub requests
 * @param {{ manifest: Manifest, pin: Manifest, result: CheckResult, source: Source, copiesFolder: string }} context
 */
async function persistPinCache({ manifest, pin, result, source, copiesFolder }) {
    /** @type {Record<string, string>} */
    const persisted = {}
    /**
     * @param {string} path
     * @param {string} [expectedSha]
     */
    const storeFile = async (path, expectedSha) => {
        if (Object.hasOwn(persisted, path)) return
        const bytes = await source.fetchFile(manifest.repository, result.commit, path)
        const hash = expectedSha ?? sha256Hex(bytes)
        await writeVerifiedSha256(copiesFolder, hash, bytes)
        persisted[path] = hash
    }

    for (const file of [pin.files.openapi, ...(pin.endpointDocs ?? []), ...(pin.sourceFacts ?? [])]) {
        await storeFile(file.path, file.sha256)
    }
    const gatewayDocuments = await readGatewayDocs(manifest, source, result.commit)
    for (const document of gatewayDocuments) await storeFile(document.path)
    const rateLimitDocuments = await readDirectory(manifest, source, result.commit, {
        directory: manifest.rateLimits.path,
        label: "rate-limit",
        suffixes: [".ts"],
    })
    for (const document of rateLimitDocuments) await storeFile(document.path)
    for (const entry of result.voice) {
        if (!entry.found) continue
        const ids = await readPathFiles(manifest, source, result.commit, entry.path)
        const blobPaths = [...ids.entries()].filter(([, id]) => !id.includes(" ")).map(([path]) => path)
        if (blobPaths.length > maxPersistedVoiceFiles) continue
        for (const path of blobPaths) await storeFile(path)
    }

    await writePinHashes(copiesFolder, result.commit, persisted)
    const keep = new Set(Object.values(persisted))
    for (const hash of await readContractSourceHashes(result.commit)) keep.add(hash)
    await pruneSha256Cache(copiesFolder, keep)
}

/**
 * Writes the updated repository pin, keeps sdk/src/internal/fluxer-pin.ts in lockstep and seeds the shared SHA-256 cache
 * @param {{ manifest: Manifest, observed: Manifest, result: CheckResult, source: Source, manifestFile: string, fluxerPinFile?: string, copiesFolder?: string }} context
 */
async function writePinUpdate({ manifest, observed, result, source, manifestFile, fluxerPinFile, copiesFolder }) {
    // Moving the pin also pins the docs files the website's endpoint map reads at that commit
    const { files, gatewayDocs, rateLimits, sourceFacts, sourceTrees, voice, folders, ...identity } = observed
    const endpointDocs = await readEndpointDocs(manifest, source, result.commit)
    const pin = {
        ...identity,
        files,
        endpointDocs,
        gatewayDocs,
        rateLimits,
        ...(sourceFacts ? { sourceFacts } : {}),
        ...(sourceTrees ? { sourceTrees } : {}),
        ...(voice ? { voice } : {}),
        ...(folders ? { folders } : {}),
    }
    await writeFile(manifestFile, JSON.stringify(pin, null, 4) + "\n")
    if (fluxerPinFile) await writeFile(fluxerPinFile, renderFluxerPin(pin.repository, pin.commit))
    if (copiesFolder) await persistPinCache({ manifest, pin, result, source, copiesFolder })
}

/**
 * Executes pin update mode, writing manifest.json, fluxer-pin.ts and the shared SHA-256 cache
 * @param {{
 *     manifest: Manifest,
 *     baseline: Baseline,
 *     observed: Manifest,
 *     result: CheckResult,
 *     source: Source,
 *     manifestFile: string,
 *     fluxerPinFile: string | undefined,
 *     copiesFolder: string | undefined,
 *     options: UpstreamOptions,
 *     copies: (Source & { prune(): Promise<void> }) | undefined,
 * }} context
 */
async function finishPinUpdate({
    manifest,
    baseline,
    observed,
    result,
    source,
    manifestFile,
    fluxerPinFile,
    copiesFolder,
    options,
    copies,
}) {
    await writePinUpdate({
        manifest,
        observed,
        result,
        source,
        manifestFile,
        fluxerPinFile,
        copiesFolder,
    })
    await copies?.prune()
    const summary = renderReport(result, baseline, undefined, { full: options.full })
    const markdownReport = [`Pinned ${manifest.repository} at ${result.commit}`, "", summary].join("\n")
    const payload = {
        mode: "update",
        repository: manifest.repository,
        previousCommit: result.pinnedCommit,
        commit: result.commit,
        manifestFile,
        ...(fluxerPinFile ? { fluxerPinFile } : {}),
        manifestOnly: Boolean(options.manifestOnly),
        result,
    }
    return {
        report: options.json ? JSON.stringify(payload, null, 2) : markdownReport,
        result,
        baseline,
        json: payload,
        options,
        source,
    }
}

/**
 * Executes drift check mode, optionally recording observations, writing comments or grouping commits by bot area
 * @param {{
 *     manifest: Manifest,
 *     baseline: Baseline,
 *     observed: Manifest,
 *     result: CheckResult,
 *     source: Source,
 *     summaryFile: string | undefined,
 *     options: UpstreamOptions,
 *     copies: (Source & { prune(): Promise<void> }) | undefined,
 * }} context
 */
async function finishDriftCheck({ manifest, baseline, observed, result, source, summaryFile, options, copies }) {
    if (options.record) await writeFile(options.record, JSON.stringify(observed, null, 4) + "\n")
    // A change since the pin stays visible after the run that signalled it, at the commit the previous-run comparison read
    const sincePin =
        baseline.kind === "previous-run" ? await checkUpstream(manifest, atCommit(source, result.commit)) : undefined
    const commits =
        options.comment || options.overview || options.commits
            ? await watchedCommits(baseline.manifest, source, result.commit)
            : undefined
    const commitsByArea = commits ? groupCommitsByArea(commits) : undefined
    const renderOptions = { full: options.full }
    const sources = commits
        ? [
              "",
              ...(options.commits
                  ? groupedSourceReport(baseline.manifest.repository, commits, renderOptions)
                  : sourceReport(baseline.manifest.repository, commits, renderOptions)),
          ]
        : []
    const markdownReport = [renderReport(result, baseline, sincePin, renderOptions), ...sources].join("\n")
    if (summaryFile) await appendFile(summaryFile, markdownReport + "\n")
    // The comment holds only what changed since the last report. Nothing new means no comment
    if (options.comment && (result.drift || result.newVoiceFolders.length || commits?.length)) {
        const commentSources = commits ? ["", ...sourceReport(baseline.manifest.repository, commits)] : []
        await writeFile(
            options.comment,
            limitComment([renderReport(result, baseline), ...commentSources].join("\n")) + "\n",
        )
    }
    // The issue itself covers everything since the pin, so a review needs no reading through every comment
    if (options.overview) {
        const pinned = sincePin ?? result
        const listed = sincePin ? await watchedCommits(manifest, source, result.commit) : commits
        await writeFile(
            options.overview,
            limitComment(
                [
                    renderReport(pinned, { kind: "repository-pin" }),
                    ...(listed ? ["", ...sourceReport(manifest.repository, listed)] : []),
                ].join("\n"),
                `This report is too long for one issue. The newest commits are missing here, and \`node release/upstream.js --commits --full\` prints all of them. See also the [commit range](https://github.com/${manifest.repository}/compare/${manifest.commit}...${result.commit})`,
            ) + "\n",
        )
    }
    await copies?.prune()
    const payload = {
        mode: "check",
        baseline: { kind: baseline.kind, ...(baseline.reason ? { reason: baseline.reason } : {}) },
        result,
        ...(sincePin ? { sincePin } : {}),
        ...(commits ? { commits, commitsByArea } : {}),
    }
    return {
        report: options.json ? JSON.stringify(payload, null, 2) : markdownReport,
        result,
        baseline,
        sincePin,
        commits,
        commitsByArea,
        json: payload,
        options,
    }
}

/**
 * Runs the CLI check with injectable upstream reads for offline behavior tests. Upstream changes are reported, not failed,
 * so a thrown error is the only way this fails and a red run always means the check itself broke
 * @param {string[]} args
 * @param {{ source?: Source, manifestFile?: string, fluxerPinFile?: string | null, summaryFile?: string, copiesFolder?: string }} [dependencies] With
 * copiesFolder, each upstream file is read from a kept copy when it is unchanged, and only this run's copies stay
 */
export async function runUpstream(
    args,
    {
        source: upstreamSource = githubSource,
        manifestFile = manifestPath,
        fluxerPinFile,
        summaryFile = process.env.GITHUB_STEP_SUMMARY,
        copiesFolder,
    } = {},
) {
    const options = parseArguments(args)
    const resolvedPinFile =
        fluxerPinFile === null
            ? undefined
            : (fluxerPinFile ?? (manifestFile === manifestPath ? fluxerPinPath : undefined))
    const copies = copiesFolder ? keepingCopies(upstreamSource, copiesFolder) : undefined
    const source = remembering(copies ?? upstreamSource)
    const manifest = validateManifest(JSON.parse(await readFile(manifestFile, "utf8")))
    const baseline = await readBaseline(manifest, options.baseline)
    // An update records the commit that was reviewed, which is not the branch head once upstream has moved
    const result = await checkUpstream(baseline.manifest, options.update ? atCommit(source, options.update) : source)
    // A moved pin is the reviewed commit itself, so only a recorded observation names the pin it ran under
    const observed = observation(baseline.manifest, result, options.update ? undefined : manifest.commit)
    if (options.update) {
        return finishPinUpdate({
            manifest,
            baseline,
            observed,
            result,
            source,
            manifestFile,
            fluxerPinFile: resolvedPinFile,
            copiesFolder,
            options,
            copies,
        })
    }
    return finishDriftCheck({
        manifest,
        baseline,
        observed,
        result,
        source,
        summaryFile,
        options,
        copies,
    })
}
