// @ts-check

// Comparison of upstream Fluxer protocol documents with a reviewed pin or a previous observation
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { copiesPath } from "./upstream/manifest.js";
import { runUpstream } from "./upstream/update.js";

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
  validateManifest,
} from "./upstream/manifest.js";
export {
  documentsHash,
  download,
  githubSource,
  keepingCopies,
  readEndpointDocs,
  readGatewayDocs,
} from "./upstream/fetch.js";
export {
  eventChanges,
  eventSections,
  gatewayChanges,
  openapiChanges,
  rateLimitBuckets,
} from "./upstream/diff.js";
export { checkUpstream } from "./upstream/check.js";
export { limitComment, renderReport } from "./upstream/report.js";
export { runUpstream } from "./upstream/update.js";

async function main() {
  const args = process.argv.slice(2);
  const { report } = await runUpstream(args, { copiesFolder: copiesPath });
  console.log(report);
  // Moving the pin regenerates the route types client.rest.call checks, from the newly pinned files. The OpenAPI
  // example and gateway docs fixtures remain separate steps, which docs/REPOSITORY.md lists
  if (args.includes("--update")) {
    const generator = new URL("../sdk/scripts/rest-routes.js", import.meta.url)
      .href;
    const { writeRestRoutes } = await import(generator);
    const { routes } = await writeRestRoutes();
    console.log(
      `Regenerated the types of ${routes} REST routes in sdk/src/rest-routes.ts`,
    );
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  main().catch((error) => {
    console.error(
      error instanceof Error ? error.message : "Upstream drift check failed",
    );
    process.exitCode = 1;
  });
