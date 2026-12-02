// @ts-check

import { lstat, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path"
import { assertExactFiles, contentFingerprint, exactFiles, readDirectory, readNpmTarball, sha256 } from "./content.js"
import { assertStablePromotion, parseVersion, selectBaseline } from "./planning.js"
import { assertSourceReleaseState, changelogSection, readNightlyPlan, unreleasedNotes } from "./source.js"

export async function guardVersionContent({ plan, registries, stage }) {
    const inventory = await registries.inventory("@neontechspace/fluxerly")
    if (inventory.npmVersions.includes(plan.version)) throw new Error("Prospective release version already exists")
    const baselineVersion = selectBaseline({ ...inventory, version: plan.version, channel: plan.channel })
    if (baselineVersion === null) return
    const baseline = await registries.baseline("@neontechspace/fluxerly", baselineVersion)
    const root = await mkdtemp(join(tmpdir(), "fluxerly-release-guard-"))
    if (dirname(root) !== resolve(tmpdir()) || !root.startsWith(resolve(tmpdir()) + sep))
        throw new Error("Temporary release guard directory escaped its owner")
    try {
        const candidate = await stage({ version: plan.version, output: join(root, "candidate") })
        const fingerprint = contentFingerprint(await readDirectory(candidate.npm.directory))
        assertStablePromotion(plan.channel, baselineVersion, fingerprint, baseline.contentFingerprint)
        if (plan.channel !== "stable" && fingerprint === baseline.contentFingerprint)
            return {
                skipped: true,
                reason: "Publishable SDK bytes are unchanged from the previous published channel and line baseline",
                baseline: baselineVersion,
            }
    } finally {
        await rm(root, { recursive: true })
    }
}

// GitHub refuses a release body over 125,000 characters, after npm has already published. Longer notes point to the changelog
const releaseNotesLimit = 120_000
const changelogPage = "https://fluxerly.neontechspace.com/docs/changelog/"

/** @param {string} notes */
export function shortEnoughForGitHub(notes) {
    return notes.length <= releaseNotesLimit
        ? notes
        : `This release has too many changes to list here. Read them all in the [changelog](${changelogPage})\n`
}

/**
 * Reads the version, channel, line and release notes that a reviewed source commit records
 * @param {string} workspace
 * @param {string | undefined} line
 */
async function reviewedRelease(workspace, line) {
    const source = JSON.parse(await readFile(join(workspace, "sdk", "package.json"), "utf8"))
    const version = parseVersion(source.version)
    if (source.name !== "@neontechspace/fluxerly" || source.private !== true || version.major < 1000)
        throw new Error("Prepare a reviewed SDK release version before staging")
    if (version.channel !== "stable")
        throw new Error(
            "The source holds a nightly target, not a release. Run Release version PR to make the Stable version",
        )
    if (line && version.line !== line) throw new Error("Requested release line does not match the reviewed version")
    const notes = shortEnoughForGitHub(
        changelogSection(await readFile(join(workspace, "sdk", "CHANGELOG.md"), "utf8"), source.version),
    )
    const { readChangesets } = await import("@changesets/read")
    const fragments = await readChangesets(workspace)
    await assertSourceReleaseState(workspace, version, fragments)
    if (fragments.some((fragment) => !fragment.id.startsWith("pre/")))
        throw new Error("Pending Changesets fragments must be versioned and reviewed before candidate staging")
    return { name: source.name, version: source.version, channel: version.channel, line: version.line, notes }
}

/**
 * Plans a nightly build of the source, whose version exists only in the candidate and never in source
 * @param {string} workspace
 * @param {any} registries
 * @param {string | undefined} date
 * @param {number | undefined} number
 */
async function nightlyRelease(workspace, registries, date, number) {
    const name = "@neontechspace/fluxerly"
    const inventory = await registries.inventory(name)
    const plan = await readNightlyPlan(workspace, inventory.npmVersions, date, number)
    const changes = await unreleasedNotes(workspace)
    const notes = shortEnoughForGitHub(
        "Automatic nightly build of `main`. It can include breaking changes at any time\n\n" +
            (changes || "No release notes are recorded for these changes yet\n"),
    )
    return {
        release: {
            name,
            version: plan.version,
            channel: plan.channel,
            line: plan.line,
            notes,
            source: plan.currentVersion,
        },
        inventory,
    }
}

/**
 * Reads the published Stable of a nightly's source version. A nightly with the same bytes is not published, unless
 * a nightly on the line was published after it, because the nightly tag would then keep serving that newer build
 * @param {{ name: string, channel: string, source?: string }} release
 * @param {{ npmVersions: string[], npmTimes?: Record<string, string> }} inventory
 * @param {string | null} baselineVersion
 * @param {any} registries
 * @returns {Promise<{ version: string, contentFingerprint: string } | null>}
 */
async function publishedSource(release, inventory, baselineVersion, registries) {
    const { source } = release
    if (release.channel !== "nightly" || source === undefined || !inventory.npmVersions.includes(source)) return null
    if (parseVersion(source).channel !== "stable") return null
    if (baselineVersion !== null) {
        const times = inventory.npmTimes ?? {}
        if (!(Date.parse(times[source] ?? "") > Date.parse(times[baselineVersion] ?? ""))) return null
    }
    return { version: source, contentFingerprint: (await registries.baseline(release.name, source)).contentFingerprint }
}

/**
 * Explains why a non-Stable candidate would publish bytes that are already published, or returns null
 * @param {{ channel: string, baselineVersion: string | null, baseline: { contentFingerprint: string } | null, source: { version: string, contentFingerprint: string } | null, fingerprint: string }} options
 */
function alreadyPublished({ channel, baselineVersion, baseline, source, fingerprint }) {
    if (channel !== "stable" && baseline?.contentFingerprint === fingerprint)
        return {
            reason: "Publishable SDK bytes are unchanged from the previous published channel and line baseline",
            baseline: baselineVersion,
        }
    if (source?.contentFingerprint === fingerprint)
        return {
            reason: `Publishable SDK bytes match ${source.version}, the published version of the source`,
            baseline: source.version,
        }
    return null
}

/**
 * @param {{ workspace: string, output: string, line?: string, docs?: string, channel?: string, date?: string, number?: number, registries: any, stage: any }} options
 */
export async function prepareCandidate({ workspace, output, line, docs, channel, date, number, registries, stage }) {
    if (
        !isAbsolute(output) ||
        resolve(output) === workspace ||
        resolve(output).startsWith(join(workspace, "sdk") + sep)
    )
        throw new Error("Candidate output must be a new absolute directory outside SDK source")
    if (channel !== undefined && channel !== "nightly")
        throw new Error("Only a nightly candidate selects its channel at preparation, others use the source version")
    if (channel === "nightly" && line)
        throw new Error("A nightly candidate follows the source and takes no release line")
    if (channel !== "nightly" && (date !== undefined || number !== undefined))
        throw new Error("Only a nightly candidate takes a date and a number")
    const planned =
        channel === "nightly"
            ? await nightlyRelease(workspace, registries, date, number)
            : { release: await reviewedRelease(workspace, line), inventory: undefined }
    const { release } = planned
    let documentation
    let sourceCommit = null
    if (docs) {
        documentation = await readFile(docs)
        const snapshot = JSON.parse(documentation.toString("utf8"))
        if (
            !(Number.isSafeInteger(snapshot.schemaVersion) && snapshot.schemaVersion >= 1) ||
            snapshot.version !== release.version ||
            !Array.isArray(snapshot.files) ||
            !/^[a-f0-9]{40}$/.test(snapshot.sourceCommit)
        )
            throw new Error("Documentation snapshot does not match the reviewed SDK candidate")
        sourceCommit = snapshot.sourceCommit
    }
    const inventory = planned.inventory ?? (await registries.inventory(release.name))
    if (inventory.npmVersions.includes(release.version))
        throw new Error("Candidate version already exists, recover using its original immutable candidate")
    const baselineVersion = selectBaseline({ ...inventory, version: release.version, channel: release.channel })
    const baseline = baselineVersion === null ? null : await registries.baseline(release.name, baselineVersion)
    const source = await publishedSource(release, inventory, baselineVersion, registries)
    try {
        await lstat(output)
        throw new Error("Candidate output already exists, use a new directory")
    } catch (error) {
        if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT") throw error
    }
    const intendedOutput = join(await realpath(dirname(output)), basename(output))
    const staged = await stage({ version: release.version, output })
    const npm = await readDirectory(staged.npm.directory)
    const files = exactFiles(npm)
    const fingerprint = contentFingerprint(npm)
    const discardOutput = async () => {
        const actualOutput = await realpath(output)
        if (actualOutput !== intendedOutput) throw new Error("Discarded candidate directory escaped its verified owner")
        await rm(actualOutput, { recursive: true })
    }
    try {
        assertStablePromotion(release.channel, baselineVersion, fingerprint, baseline?.contentFingerprint)
    } catch (error) {
        await discardOutput()
        throw error
    }
    const unchanged = alreadyPublished({ channel: release.channel, baselineVersion, baseline, source, fingerprint })
    if (unchanged) {
        await discardOutput()
        return { skipped: true, ...unchanged, version: release.version, channel: release.channel, line: release.line }
    }
    assertExactFiles(readNpmTarball(await readFile(staged.npm.tarball)), files)
    await writeFile(join(output, "notes.md"), release.notes)
    if (documentation) await writeFile(join(output, "docs.json"), documentation)
    const artifacts = await readDirectory(output)
    const candidate = {
        schema: 1,
        name: release.name,
        version: release.version,
        channel: release.channel,
        line: release.line,
        sourceCommit,
        baseline,
        contentFingerprint: fingerprint,
        files,
        artifacts: exactFiles(artifacts),
        docs: documentation ? { path: "docs.json", sha256: sha256(documentation) } : null,
    }
    const bytes = Buffer.from(JSON.stringify(candidate, null, 4) + "\n")
    await writeFile(join(output, "candidate.json"), bytes, { flag: "wx" })
    await writeFile(join(output, "checksum.txt"), sha256(bytes) + "\n", { flag: "wx" })
    await readCandidate(output)
    return {
        directory: output,
        name: candidate.name,
        version: candidate.version,
        channel: candidate.channel,
        line: candidate.line,
        checksum: sha256(bytes),
        baseline: baselineVersion,
    }
}

/**
 * @param {string} directory
 * @param {{ checksum?: string }} [options]
 */
export async function readCandidate(directory, { checksum } = {}) {
    const bytes = await readFile(join(directory, "candidate.json"))
    const actualChecksum = sha256(bytes)
    if (checksum !== undefined && (!/^[a-f0-9]{64}$/.test(checksum) || checksum !== actualChecksum))
        throw new Error("Candidate does not match the externally reviewed checksum")
    if ((await readFile(join(directory, "checksum.txt"), "utf8")).trim() !== actualChecksum)
        throw new Error("Candidate record checksum does not match")
    const candidate = JSON.parse(bytes.toString("utf8"))
    if (candidate.schema !== 1 || candidate.name !== "@neontechspace/fluxerly")
        throw new Error("Unknown release candidate identity or schema")
    const version = parseVersion(candidate.version)
    if (version.channel !== candidate.channel || version.line !== candidate.line)
        throw new Error("Candidate version, channel and line disagree")
    const artifacts = await readDirectory(directory)
    artifacts.delete("candidate.json")
    artifacts.delete("checksum.txt")
    assertExactFiles(artifacts, candidate.artifacts)
    const npm = await readDirectory(join(directory, "npm"))
    assertExactFiles(npm, candidate.files)
    assertExactFiles(readNpmTarball(await readFile(join(directory, "sdk.tgz"))), candidate.files)
    if (contentFingerprint(npm) !== candidate.contentFingerprint)
        throw new Error("Candidate content fingerprint does not match")
    if (candidate.docs) {
        if (candidate.docs.path !== "docs.json") throw new Error("Candidate documentation asset path is invalid")
        const bytes = await readFile(join(directory, "docs.json"))
        const snapshot = JSON.parse(bytes.toString("utf8"))
        if (
            candidate.docs.sha256 !== sha256(bytes) ||
            !(Number.isSafeInteger(snapshot.schemaVersion) && snapshot.schemaVersion >= 1) ||
            snapshot.version !== candidate.version ||
            snapshot.sourceCommit !== candidate.sourceCommit
        )
            throw new Error("Candidate documentation identity does not match its bound snapshot")
    }
    return { ...candidate, checksum: actualChecksum }
}
