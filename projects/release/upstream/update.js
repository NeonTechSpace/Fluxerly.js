// @ts-check

// CLI argument parsing, baseline selection, observation recording and pin updates
import { appendFile, readFile, writeFile } from "node:fs/promises"
import { pruneSha256Cache, writeVerifiedSha256 } from "../upstream-cache.js"
import { checkUpstream, watchedCommits } from "./check.js"
import { atCommit, githubSource, keepingCopies, readEndpointDocs, remembering } from "./fetch.js"
import { commitPattern, manifestPath, validateManifest } from "./manifest.js"
import { limitComment, renderReport, sourceReport } from "./report.js"

/**
 * @typedef {import("./manifest.js").Baseline} Baseline
 * @typedef {import("./manifest.js").Manifest} Manifest
 * @typedef {import("./manifest.js").Source} Source
 * @typedef {Awaited<ReturnType<typeof checkUpstream>>} CheckResult
 */

/** @param {string[]} args */
function parseArguments(args) {
    /** @type {{ update?: string, baseline?: string, record?: string, comment?: string }} */
    const options = {}
    for (let index = 0; index < args.length; index++) {
        const arg = args[index]
        if (arg === "--update" && options.update === undefined) {
            const commit = args[++index]
            if (!commit || !commitPattern.test(commit))
                throw new Error("--update requires the full 40-character commit that was reviewed")
            options.update = commit
        } else if (
            (arg === "--baseline" || arg === "--record" || arg === "--comment") &&
            options[arg.slice(2)] === undefined
        ) {
            const path = args[++index]
            if (!path || path.startsWith("--")) throw new Error(`${arg} requires a file path`)
            options[arg.slice(2)] = path
        } else
            throw new Error(
                "Use --update <commit> or --baseline <file>, --record <file> and --comment <file>, with each argument at most once",
            )
    }
    if (options.update && (options.baseline || options.record || options.comment))
        throw new Error("Use --update separately from --baseline, --record and --comment")
    return options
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
 * Writes the updated repository pin with its endpoint docs hashes and seeds the shared SHA-256 cache
 * @param {{ manifest: Manifest, observed: Manifest, result: CheckResult, source: Source, manifestFile: string, copiesFolder?: string }} context
 */
async function writePinUpdate({ manifest, observed, result, source, manifestFile, copiesFolder }) {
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
    if (copiesFolder) {
        // Seed the shared SHA-256 cache from the already-fetched bytes, so follow-up generators download nothing again
        const pinnedFiles = [pin.files.openapi, ...pin.endpointDocs]
        for (const file of pinnedFiles) {
            const bytes = await source.fetchFile(manifest.repository, result.commit, file.path)
            await writeVerifiedSha256(copiesFolder, file.sha256, bytes)
        }
        await pruneSha256Cache(copiesFolder, new Set(pinnedFiles.map((file) => file.sha256)))
    }
}

/**
 * Runs the CLI check with injectable upstream reads for offline behavior tests. Upstream changes are reported, not failed,
 * so a thrown error is the only way this fails and a red run always means the check itself broke
 * @param {string[]} args
 * @param {{ source?: Source, manifestFile?: string, summaryFile?: string, copiesFolder?: string }} [dependencies] With
 * copiesFolder, each upstream file is read from a kept copy when it is unchanged, and only this run's copies stay
 */
export async function runUpstream(
    args,
    {
        source: upstreamSource = githubSource,
        manifestFile = manifestPath,
        summaryFile = process.env.GITHUB_STEP_SUMMARY,
        copiesFolder,
    } = {},
) {
    const options = parseArguments(args)
    const copies = copiesFolder ? keepingCopies(upstreamSource, copiesFolder) : undefined
    const source = remembering(copies ?? upstreamSource)
    const manifest = validateManifest(JSON.parse(await readFile(manifestFile, "utf8")))
    const baseline = await readBaseline(manifest, options.baseline)
    // An update records the commit that was reviewed, which is not the branch head once upstream has moved
    const result = await checkUpstream(baseline.manifest, options.update ? atCommit(source, options.update) : source)
    // A moved pin is the reviewed commit itself, so only a recorded observation names the pin it ran under
    const observed = observation(baseline.manifest, result, options.update ? undefined : manifest.commit)
    if (options.update) {
        await writePinUpdate({
            manifest,
            observed,
            result,
            source,
            manifestFile,
            copiesFolder,
        })
        await copies?.prune()
        return {
            report: `Pinned ${manifest.repository} at ${result.commit}`,
            result,
            baseline,
        }
    }
    if (options.record) await writeFile(options.record, JSON.stringify(observed, null, 4) + "\n")
    // A change since the pin stays visible after the run that signalled it, at the commit the previous-run comparison read
    const sincePin =
        baseline.kind === "previous-run" ? await checkUpstream(manifest, atCommit(source, result.commit)) : undefined
    const commits = options.comment ? await watchedCommits(baseline.manifest, source, result.commit) : undefined
    const sources = commits ? ["", ...sourceReport(baseline.manifest.repository, commits)] : []
    const report = [renderReport(result, baseline, sincePin), ...sources].join("\n")
    if (summaryFile) await appendFile(summaryFile, report + "\n")
    // The comment holds only what changed since the last report. Nothing new means no comment
    if (options.comment && (result.drift || result.newVoiceFolders.length || commits?.length))
        await writeFile(options.comment, limitComment([renderReport(result, baseline), ...sources].join("\n")) + "\n")
    await copies?.prune()
    return { report, result, baseline, sincePin, commits }
}
