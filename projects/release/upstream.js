// @ts-check

// Comparison of upstream Fluxer protocol documents with a reviewed pin or a previous observation
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { copiesPath } from "./upstream/manifest.js"
import { runUpstream } from "./upstream/update.js"

/**
 * @typedef {import("./upstream/manifest.js").PinnedFile} PinnedFile
 * @typedef {import("./upstream/manifest.js").Manifest} Manifest
 * @typedef {import("./upstream/manifest.js").Source} Source
 * @typedef {import("./upstream/manifest.js").ChangeGroup} ChangeGroup
 * @typedef {import("./upstream/manifest.js").SurfaceChanges} SurfaceChanges
 * @typedef {import("./upstream/manifest.js").Baseline} Baseline
 */

export {
    copiesPath,
    endpointDocsConfig,
    endpointDocsDirectory,
    fluxerPinPath,
    validateManifest,
    watchedPathAreas,
} from "./upstream/manifest.js"
export {
    documentsHash,
    download,
    githubSource,
    keepingCopies,
    readEndpointDocs,
    readGatewayDocs,
} from "./upstream/fetch.js"
export { eventChanges, eventSections, gatewayChanges, openapiChanges, rateLimitBuckets } from "./upstream/diff.js"
export { checkUpstream } from "./upstream/check.js"
export { groupCommitsByArea, groupedSourceReport, limitComment, renderReport } from "./upstream/report.js"
export { renderFluxerPin, runUpstream } from "./upstream/update.js"

/**
 * Regenerates pinned contract sources, REST route types, OpenAPI examples, gateway docs fixtures and gateway payload
 * types after a pin update
 * @param {{
 *     source?: Source,
 *     quiet?: boolean,
 *     copiesFolder?: string,
 *     manifestPath?: string,
 *     sourcesPath?: string,
 *     syncContractSources?: (options?: {
 *         cacheDir?: string,
 *         fetchFile?: (repository: string, commit: string, path: string) => Promise<Buffer>,
 *         manifestPath?: string,
 *         sourcesPath?: string,
 *     }) => Promise<{ commit: string, fileCount: number, downloaded: string[] }>,
 *     writeRestRoutes?: (options?: { log?: (...args: any[]) => void }) => Promise<any>,
 *     writeExamples?: (options?: { copiesFolder?: string, source?: Source }) => Promise<any>,
 *     writeGatewayDocs?: (options?: { copiesFolder?: string, source?: Source }) => Promise<any>,
 *     writeGatewayTypes?: () => Promise<any>,
 * }} [options]
 */
export async function regeneratePinnedArtifacts({
    source,
    quiet = false,
    copiesFolder = copiesPath,
    manifestPath,
    sourcesPath,
    syncContractSources,
    writeRestRoutes: runRestRoutes,
    writeExamples: runExamples,
    writeGatewayDocs: runGatewayDocs,
    writeGatewayTypes: runGatewayTypes,
} = {}) {
    const log = quiet ? () => {} : console.log
    const syncContracts =
        syncContractSources ??
        (await import(new URL("../sdk/scripts/fluxer-parity.mjs", import.meta.url).href)).syncFluxerContractSources
    const contractSources = await syncContracts({
        cacheDir: copiesFolder,
        ...(manifestPath ? { manifestPath } : {}),
        ...(sourcesPath ? { sourcesPath } : {}),
        ...(source ? { fetchFile: (repository, commit, path) => source.fetchFile(repository, commit, path) } : {}),
    })
    const writeRestRoutes =
        runRestRoutes ?? (await import(new URL("../sdk/scripts/rest-routes.js", import.meta.url).href)).writeRestRoutes
    const restRoutes = await writeRestRoutes({ log })
    const writeExamples =
        runExamples ?? (await import(new URL("../sdk/scripts/openapi-examples.js", import.meta.url).href)).writeExamples
    const openapiExamples = await writeExamples({ copiesFolder, ...(source ? { source } : {}) })
    const writeGatewayDocs =
        runGatewayDocs ??
        (await import(new URL("../sdk/scripts/gateway-docs.js", import.meta.url).href)).writeGatewayDocs
    const gatewayDocs = await writeGatewayDocs({ copiesFolder, ...(source ? { source } : {}) })
    const writeGatewayTypes =
        runGatewayTypes ??
        (await import(new URL("../sdk/scripts/gateway-types.js", import.meta.url).href)).writeGatewayTypes
    const gatewayTypes = await writeGatewayTypes()
    return { contractSources, restRoutes, openapiExamples, gatewayDocs, gatewayTypes }
}

async function main() {
    const args = process.argv.slice(2)
    const outcome = await runUpstream(args, { copiesFolder: copiesPath })
    // Moving the pin updates manifest.json and sdk/src/internal/fluxer-pin.ts, then syncs pinned contract sources and
    // regenerates REST route types, OpenAPI examples, gateway docs fixtures and gateway payload types unless --manifest-only opted out
    if (outcome.options.update && !outcome.options.manifestOnly) {
        const generators = await regeneratePinnedArtifacts({
            source: outcome.source,
            quiet: Boolean(outcome.options.json),
        })
        if (outcome.options.json) {
            console.log(JSON.stringify({ ...outcome.json, generators }, null, 2))
            return
        }
        console.log(outcome.report)
        console.log(
            `Synced ${generators.contractSources.fileCount} pinned Fluxer contract sources (${generators.contractSources.downloaded.length} downloaded) in sdk/tests/contract/fixtures/fluxer-contract-sources.json`,
        )
        console.log(`Regenerated the types of ${generators.restRoutes.routes} REST routes in sdk/src/rest-routes.ts`)
        console.log(
            `Regenerated ${generators.openapiExamples.examples} OpenAPI examples (${generators.openapiExamples.bytes} bytes) in sdk/tests/contract/fixtures/openapi-examples.json`,
        )
        console.log(
            `Regenerated ${generators.gatewayDocs.events} gateway events and ${generators.gatewayDocs.objects} objects in sdk/tests/contract/fixtures/gateway-docs.json, and raw event types in ${generators.gatewayTypes.files.join(" and ")}`,
        )
        return
    }
    console.log(outcome.report)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
    main().catch((error) => {
        console.error(error instanceof Error ? error.message : "Upstream drift check failed")
        process.exitCode = 1
    })
