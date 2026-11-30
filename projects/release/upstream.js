// @ts-check

// Comparison of upstream Fluxer protocol documents with a reviewed pin or a previous observation
import { createHash, randomUUID } from "node:crypto";
import {
  appendFile,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const manifestPath = fileURLToPath(
  new URL("./upstream/manifest.json", import.meta.url),
);
// The CLI, the SDK's fixture generators and its guild feature check keep a copy of each upstream file here (gitignored),
// named by its Git object ID
export const copiesPath = fileURLToPath(
  new URL("./.cache/upstream/", import.meta.url),
);
const commitPattern = /^[a-f0-9]{40}$/;
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const maximumBytes = 32 * 1024 * 1024;
const listLimit = 30;
// GitHub refuses an issue comment over 65,536 characters
const commentLimit = 60_000;
const subjectLimit = 200;
// A regenerated upstream document can change hundreds of schemas, so details stop here to keep the job summary readable
const detailedLimit = 40;
const detailLimit = 6;
const methods = [
  "get",
  "put",
  "post",
  "patch",
  "delete",
  "options",
  "head",
  "trace",
];
const schemaPrefix = "#/components/schemas/";
// Security schemes a bot or OAuth2 application can hold. This reads OpenAPI metadata, and a route can check other credentials at runtime
const applicationSchemes = new Set(["botToken", "oauth2Token", "bearerToken"]);
const wordingKeys = new Set([
  "description",
  "summary",
  "example",
  "examples",
  "title",
  "x-enumDescriptions",
]);
// Fluxer lists enum names and descriptions in step with enum values, so these lists are keyed by the value they describe
const enumLists = ["x-enumNames", "x-enumDescriptions"];
const experimentKey = "x-fluxer-experiment";
const documentSuffixes = [".md", ".mdx"];
// The Fluxer docs files the website's endpoint map reads (projects/web/scripts/docs/fluxer-source.mjs): the docs site's
// config, whose sidebar orders the pages, and every page under the HTTP API folder. Each is pinned by hash, so the build
// checks every file it uses, downloaded or cached, against this repository
export const endpointDocsConfig = "fluxer_docs/astro.config.ts";
export const endpointDocsDirectory = "fluxer_docs/src/content/docs/http-api";
// Fluxer paths whose changes can reach a bot, listed for review. A commit touching one is not proof of bot impact
const watchedPaths = [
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
  "fluxer_common/src",
  "fluxer_gateway/src",
  "fluxer_gateway/gleam.toml",
  "fluxer_gateway/manifest.toml",
  "fluxer_gateway/rust",
  "packages/schema",
  "packages/constants",
  // Default and trait limits, such as bot attachment sizes and attachment counts
  "packages/limits/src",
  "packages/errors",
  "packages/instance_bootstrap",
  "fluxer_media_proxy/src",
  "fluxer_unfurl/src",
  "fluxer_docs/src/content/docs/gateway",
  "fluxer_docs/src/content/docs/http-api",
  // Fluxer's upload and rate limit guides
  "fluxer_docs/src/content/docs/topics",
  "pnpm-workspace.yaml",
];
// Folders whose subfolders are compared with the baseline's: the repository root and Fluxer's package folders. A new
// subfolder whose name matches voiceNames may hold Fluxer's new voice system, which no watched path can name before it
// exists. A missing folder here is skipped, since it only narrows the comparison
const folderParents = ["", "packages", "fluxer_app/pkgs", "fluxer_api/pkgs"];
const voiceNames = /voice|rtc|media|webtransport|quic|dave|livekit|sfu/i;
// Keys under these maps are field names, so a field named description is structure, not wording
const nameMaps = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "parameters",
  "x-enumNames",
  "x-bitflagValues",
]);
// Values under these keys are data, so a title inside a default value is structure, not wording
const literalKeys = new Set(["default", "const", "enum"]);
// Order carries no meaning in these lists, so they compare as sets. Other lists, such as a default value, compare by position
const setKeys = new Set(["enum", "required", "type", "tokens"]);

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

const sha256 = (/** @type {Buffer} */ bytes) =>
  createHash("sha256").update(bytes).digest("hex");
const compare = (/** @type {string} */ a, /** @type {string} */ b) =>
  a < b ? -1 : a > b ? 1 : 0;
const pinnedPath = (/** @type {any} */ file) =>
  typeof file?.path === "string" &&
  !file.path.startsWith("/") &&
  !file.path.split("/").includes("..") &&
  /^[a-f0-9]{64}$/.test(file.sha256 ?? "");

/**
 * The endpoint map's docs files: the config and pages under the HTTP API folder, each once. Only the repository pin has
 * them, since a drift check's observation does not read them
 * @param {any} files
 */
const endpointDocsValid = (files) =>
  files === undefined ||
  (Array.isArray(files) &&
    files.every(pinnedPath) &&
    files.some(
      (/** @type {PinnedFile} */ file) => file.path === endpointDocsConfig,
    ) &&
    files.every(
      (/** @type {PinnedFile} */ { path }) =>
        path === endpointDocsConfig ||
        (path.startsWith(`${endpointDocsDirectory}/`) &&
          documentSuffixes.some((suffix) => path.endsWith(suffix))),
    ) &&
    new Set(files.map((/** @type {PinnedFile} */ file) => file.path)).size ===
      files.length);

/**
 * Fluxer source files whose rules the SDK copies, such as request limits in its schemas, which the OpenAPI document leaves
 * out. Each is watched by hash, each path once
 * @param {any} files
 */
const sourceFactsValid = (files) =>
  files === undefined ||
  (Array.isArray(files) &&
    files.every(pinnedPath) &&
    new Set(files.map((/** @type {PinnedFile} */ file) => file.path)).size ===
      files.length);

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
    new Set(folders).size === folders.length);

/** @param {any} manifest @returns {Manifest} */
export function validateManifest(manifest) {
  const files = manifest?.files;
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
    throw new Error("Upstream manifest is invalid");
  return manifest;
}

/**
 * Lists structural differences as dotted paths. Lists of plain values under set-valued keys, such as enum and required,
 * compare as sets
 * @param {any} before
 * @param {any} after
 * @param {string} path
 * @param {string[]} out
 * @param {string} [key]
 */
function differences(before, after, path, out, key) {
  if (JSON.stringify(before) === JSON.stringify(after)) return out;
  const plain = (/** @type {unknown} */ item) =>
    item === null || typeof item !== "object";
  if (
    key !== undefined &&
    setKeys.has(key) &&
    Array.isArray(before) &&
    Array.isArray(after) &&
    before.every(plain) &&
    after.every(plain)
  ) {
    const member = (/** @type {unknown} */ item) =>
      typeof item === "string" ? item : show(item);
    const added = after
      .filter((item) => !before.includes(item))
      .map((item) => `+ ${member(item)}`);
    const removed = before
      .filter((item) => !after.includes(item))
      .map((item) => `- ${member(item)}`);
    if (added.length || removed.length)
      out.push(`${path}: ${[...added, ...removed].join(", ")}`);
    return out;
  }
  const container = (/** @type {unknown} */ value) =>
    value !== null && typeof value === "object";
  if (
    container(before) &&
    container(after) &&
    Array.isArray(before) === Array.isArray(after)
  ) {
    for (const key of new Set([
      ...Object.keys(before),
      ...Object.keys(after),
    ])) {
      const next = Array.isArray(before)
        ? `${path}[${key}]`
        : path
          ? `${path}.${key}`
          : key;
      if (!(key in before)) out.push(`+ ${next}`);
      else if (!(key in after)) out.push(`- ${next}`);
      else
        differences(
          before[key],
          after[key],
          next,
          out,
          Array.isArray(before) ? undefined : key,
        );
    }
    return out;
  }
  out.push(`${path || "value"}: ${show(before)} -> ${show(after)}`);
  return out;
}

/** @param {unknown} value */
function show(value) {
  const text =
    typeof value === "string" && value.startsWith(schemaPrefix)
      ? value.slice(schemaPrefix.length)
      : JSON.stringify(value);
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

/**
 * @param {any} value
 * @param {string} [parent]
 * @returns {any}
 */
function withoutWording(value, parent) {
  if (Array.isArray(value)) return value.map((item) => withoutWording(item));
  if (value === null || typeof value !== "object") return value;
  const names = parent !== undefined && nameMaps.has(parent);
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => names || !wordingKeys.has(key))
      .map(([key, item]) => [
        key,
        !names && literalKeys.has(key)
          ? item
          : withoutWording(item, names ? undefined : key),
      ]),
  );
}

/**
 * Keys position-based lists by what identifies each item, so inserting an item reports only that item: enum names and
 * descriptions by enum value, bit flags by value and parameters by name and location
 * @param {any} value
 * @returns {any}
 */
function keyedLists(value) {
  if (Array.isArray(value)) return value.map(keyedLists);
  if (value === null || typeof value !== "object") return value;
  const result = Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, keyedLists(item)]),
  );
  const values = Array.isArray(value.enum) ? value.enum.map(String) : undefined;
  const unique = (/** @type {string[]} */ keys) =>
    new Set(keys).size === keys.length;
  if (values && unique(values))
    for (const key of enumLists)
      if (Array.isArray(value[key]) && value[key].length === values.length)
        result[key] = Object.fromEntries(
          values.map((item, index) => [item, value[key][index]]),
        );
  const flags = value["x-bitflagValues"];
  if (
    Array.isArray(flags) &&
    flags.every((flag) => ["string", "number"].includes(typeof flag?.value))
  ) {
    const keys = flags.map((flag) => String(flag.value));
    if (unique(keys))
      result["x-bitflagValues"] = Object.fromEntries(
        keys.map((key, index) => [key, keyedLists(flags[index])]),
      );
  }
  const parameters = value.parameters;
  if (
    Array.isArray(parameters) &&
    parameters.every(
      (item) => typeof item?.name === "string" && typeof item.in === "string",
    )
  ) {
    const keys = parameters.map((item) => `${item.name} (${item.in})`);
    if (unique(keys))
      result.parameters = Object.fromEntries(
        keys.map((key, index) => [key, keyedLists(parameters[index])]),
      );
  }
  return result;
}

/**
 * Names the Fluxer experiments that gate any part of a value
 * @param {unknown} value
 */
function experiments(value) {
  /** @type {Set<string>} */
  const found = new Set();
  JSON.stringify(value, (key, item) => {
    if (key === experimentKey && typeof item === "string") found.add(item);
    return item;
  });
  return found;
}

/**
 * Labels an added or changed entry with experiments it newly depends on, because Fluxer serves such surface only to
 * communities where the experiment is enabled
 * @param {string} name
 * @param {unknown} before
 * @param {unknown} after
 */
function withExperiments(name, before, after) {
  const previous = experiments(before);
  const added = [...experiments(after)]
    .filter((experiment) => !previous.has(experiment))
    .sort(compare);
  return added.length ? `${name} [experiment: ${added.join(", ")}]` : name;
}

/**
 * Compares named entries and sorts each change into the application-reachable or user-only group
 * @param {Map<string, unknown>} previous
 * @param {Map<string, unknown>} current
 * @param {(name: string) => boolean} reachable
 * @returns {SurfaceChanges}
 */
function compareEntries(previous, current, reachable) {
  const group = () =>
    /** @type {ChangeGroup} */ ({
      added: [],
      removed: [],
      changed: [],
      wordingOnly: [],
    });
  const result = { application: group(), userOnly: group() };
  for (const name of [...new Set([...previous.keys(), ...current.keys()])].sort(
    compare,
  )) {
    const before = previous.get(name);
    const after = current.get(name);
    if (JSON.stringify(before) === JSON.stringify(after)) continue;
    const target = reachable(name) ? result.application : result.userOnly;
    if (before === undefined)
      target.added.push(withExperiments(name, before, after));
    else if (after === undefined) target.removed.push(name);
    else {
      const details = differences(
        withoutWording(keyedLists(before)),
        withoutWording(keyedLists(after)),
        "",
        [],
      );
      if (details.length)
        target.changed.push({
          name: withExperiments(name, before, after),
          details,
        });
      else target.wordingOnly.push(name);
    }
  }
  return result;
}

/** @param {any} spec */
function operations(spec) {
  /** @type {Map<string, { tokens: string[], requirements: string[], operation: any }>} */
  const found = new Map();
  for (const [path, item] of Object.entries(spec?.paths ?? {}))
    for (const method of methods) {
      const operation = item?.[method];
      if (!operation) continue;
      const { security = spec.security ?? [], ...rest } = operation;
      const tokens = [
        ...new Set(
          security.flatMap((/** @type {object} */ requirement) =>
            Object.keys(requirement),
          ),
        ),
      ];
      // Each alternative a caller can satisfy, with its required scopes, so a changed scope counts as a change
      const requirements = security.map(
        (/** @type {Record<string, string[]>} */ requirement) =>
          Object.entries(requirement)
            .map(([scheme, scopes]) =>
              scopes?.length
                ? `${scheme} (${[...scopes].sort(compare).join(", ")})`
                : scheme,
            )
            .sort(compare)
            .join(" + ") || "no token",
      );
      found.set(`${method.toUpperCase()} ${path}`, {
        tokens,
        requirements,
        operation: rest,
      });
    }
  return found;
}

const reachableBy = (/** @type {string[] | undefined} */ tokens) =>
  tokens !== undefined &&
  (tokens.length === 0 ||
    tokens.some((token) => applicationSchemes.has(token)));

/**
 * Names every component schema reachable through $ref from an operation whose OpenAPI security lists a bot or OAuth2 scheme or no requirement
 * @param {any} spec
 * @param {ReturnType<typeof operations>} found
 */
function reachableSchemas(spec, found) {
  const schemas = spec?.components?.schemas ?? {};
  /** @type {string[]} */
  const pending = [];
  const collect = (/** @type {unknown} */ value) =>
    JSON.stringify(value, (key, item) => {
      if (
        key === "$ref" &&
        typeof item === "string" &&
        item.startsWith(schemaPrefix)
      )
        pending.push(item.slice(schemaPrefix.length));
      return item;
    });
  for (const { tokens, operation } of found.values())
    if (reachableBy(tokens)) collect(operation);
  const seen = new Set();
  while (pending.length) {
    const name = /** @type {string} */ (pending.pop());
    if (seen.has(name) || !Object.hasOwn(schemas, name)) continue;
    seen.add(name);
    collect(schemas[name]);
  }
  return seen;
}

/**
 * Compares two OpenAPI documents by operation and component schema, separating wording-only edits and user-only surface
 * @param {any} before
 * @param {any} after
 */
export function openapiChanges(before, after) {
  const previous = operations(before);
  const current = operations(after);
  const reachable = new Set([
    ...reachableSchemas(before, previous),
    ...reachableSchemas(after, current),
  ]);
  const described = (/** @type {ReturnType<typeof operations>} */ found) =>
    new Map(
      [...found].map(([name, { requirements, operation }]) => [
        name,
        { tokens: requirements, ...operation },
      ]),
    );
  const other = [
    ...Object.keys({ ...before, ...after }).filter(
      (key) => !["paths", "components"].includes(key),
    ),
    ...Object.keys({ ...before?.components, ...after?.components })
      .filter((key) => key !== "schemas")
      .map((key) => `components.${key}`),
  ].filter((key) => {
    const read = (/** @type {any} */ spec) =>
      key.split(".").reduce((value, part) => value?.[part], spec);
    return JSON.stringify(read(before)) !== JSON.stringify(read(after));
  });
  return {
    endpoints: compareEntries(
      described(previous),
      described(current),
      (name) =>
        reachableBy(previous.get(name)?.tokens) ||
        reachableBy(current.get(name)?.tokens),
    ),
    schemas: compareEntries(
      new Map(Object.entries(before?.components?.schemas ?? {})),
      new Map(Object.entries(after?.components?.schemas ?? {})),
      (name) => reachable.has(name),
    ),
    other: other.sort(compare),
  };
}

/**
 * Splits gateway documentation into named sections, such as Dispatch events, each running to the next level one, two or
 * three heading
 * @param {string} markdown
 */
export function eventSections(markdown) {
  /** @type {Map<string, string[]>} */
  const sections = new Map();
  /** @type {string[] | undefined} */
  let lines;
  for (const line of markdown.split(/\r?\n/)) {
    const match =
      /^###\s+(?:<span[^>]*><\/span>\s*)?([A-Z][A-Z0-9_]*)\s*$/.exec(line);
    if (match) sections.set(match[1], (lines = []));
    else if (/^#{1,3}\s/.test(line)) lines = undefined;
    else lines?.push(line);
  }
  return sections;
}

/**
 * Keys each table row by its subsection heading and first cell, so a changed type or description marks that field
 * @param {string[]} lines
 */
function tableRows(lines) {
  /** @type {Map<string, string>} */
  const rows = new Map();
  let table = "";
  let header = true;
  for (const line of lines) {
    const heading = /^####\s+(.+?)\s*$/.exec(line);
    if (heading) table = `${heading[1]} > `;
    if (!line.startsWith("|")) {
      header = true;
      continue;
    }
    if (header || /^\|\s*:?-{3,}/.test(line)) {
      header = false;
      continue;
    }
    const field = (line.split("|")[1] ?? "")
      .replace(/<sup>.*?<\/sup>/g, "")
      .trim();
    rows.set(`${table}${field}`, line.trim());
  }
  return rows;
}

/**
 * Compares Dispatch event sections, separating field table changes from edits to their text
 * @param {string} before
 * @param {string} after
 */
export function eventChanges(before, after) {
  const previous = eventSections(before);
  const current = eventSections(after);
  const result = {
    ...listChanges([...previous.keys()], [...current.keys()]),
    /** @type {{ name: string, details: string[] }[]} */
    fields: [],
    /** @type {string[]} */
    textOnly: [],
  };
  for (const [name, lines] of [...current].sort(([a], [b]) => compare(a, b))) {
    const old = previous.get(name);
    if (!old || old.join("\n") === lines.join("\n")) continue;
    const oldRows = tableRows(old);
    const rows = tableRows(lines);
    const details = [...new Set([...oldRows.keys(), ...rows.keys()])].flatMap(
      (key) =>
        !oldRows.has(key)
          ? [`+ ${key}`]
          : !rows.has(key)
            ? [`- ${key}`]
            : oldRows.get(key) !== rows.get(key)
              ? [`~ ${key}`]
              : [],
    );
    if (details.length) result.fields.push({ name, details });
    else result.textOnly.push(name);
  }
  return result;
}

/**
 * Reads rate-limit bucket templates that carry resource parameters, such as `channel:read::channel_id`.
 * Limit values are ignored, because the SDK pins only bucket identity and parameters
 * @param {string[]} sources
 */
export function rateLimitBuckets(sources) {
  const buckets = new Set();
  for (const source of sources)
    for (const match of source.matchAll(
      /\bbucket:\s*(['"`])([^'"`\n]*::[^'"`\n]*)\1/g,
    ))
      buckets.add(match[2]);
  return [...buckets].sort(compare);
}

/**
 * Reads the top-level files of an upstream directory that end with one of the suffixes, in path order
 * @param {Manifest} manifest
 * @param {Source} source
 * @param {string} commit
 * @param {{ directory: string, label: string, suffixes: string[] }} target
 */
async function readDirectory(
  manifest,
  source,
  commit,
  { directory, label, suffixes },
) {
  const entries = await source.listDirectory(
    manifest.repository,
    commit,
    directory,
  );
  if (
    entries.some(
      ({ path }) =>
        !path.startsWith(`${directory}/`) || path.split("/").includes(".."),
    )
  )
    throw new Error(`Upstream ${label} listing is outside its directory`);
  // Only the top level is read, so a nested entry fails the check instead of hiding its contents
  if (entries.some(({ type }) => type !== "file"))
    throw new Error(
      `Upstream ${label} directory contains a subdirectory or other non-file entry. Extend the check to read it`,
    );
  const paths = entries
    .map(({ path }) => path)
    .filter((path) => suffixes.some((suffix) => path.endsWith(suffix)));
  const documents = [];
  for (const path of paths.sort(compare))
    documents.push({
      path,
      text: (
        await source.fetchFile(manifest.repository, commit, path)
      ).toString("utf8"),
    });
  return documents;
}

/**
 * @param {Manifest} manifest
 * @param {Source} source
 * @param {string} commit
 */
async function readBuckets(manifest, source, commit) {
  const documents = await readDirectory(manifest, source, commit, {
    directory: manifest.rateLimits.path,
    label: "rate-limit",
    suffixes: [".ts"],
  });
  return rateLimitBuckets(documents.map(({ text }) => text));
}

/**
 * Lists a folder's direct entries at a commit. An empty directory is the repository root
 * @param {Manifest} manifest
 * @param {Source} source
 * @param {string} commit
 * @param {string} directory
 */
async function listFolder(manifest, source, commit, directory) {
  const entries = await source.listDirectory(
    manifest.repository,
    commit,
    directory,
  );
  const prefix = directory ? `${directory}/` : "";
  if (
    entries.some(
      ({ path }) =>
        !path.startsWith(prefix) ||
        path.length === prefix.length ||
        path.slice(prefix.length).includes("/") ||
        path.split("/").includes(".."),
    )
  )
    throw new Error(
      `Upstream listing of ${directory || "the repository root"} is outside it`,
    );
  return entries;
}

/**
 * The entry a path names at a commit, read from its folder's listing, or undefined when the path does not exist
 * @param {Manifest} manifest
 * @param {Source} source
 * @param {string} commit
 * @param {string} path
 */
const findEntry = async (manifest, source, commit, path) =>
  (
    await listFolder(
      manifest,
      source,
      commit,
      path.split("/").slice(0, -1).join("/"),
    )
  ).find((entry) => entry.path === path);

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
async function readPathFiles(manifest, source, commit, path) {
  /** @type {Map<string, string>} */
  const ids = new Map();
  const tree = source.listTree
    ? await source.listTree(manifest.repository, commit)
    : undefined;
  if (tree && !tree.truncated) {
    const prefix = `${path}/`;
    for (const entry of tree.entries) {
      if (entry.path !== path && !entry.path.startsWith(prefix)) continue;
      if (entry.type === "tree") continue;
      if (entry.type === "blob" && entry.mode !== "120000")
        ids.set(
          entry.path,
          entry.sha ??
            gitObjectId(
              await source.fetchFile(manifest.repository, commit, entry.path),
            ),
        );
      else if (entry.type === "blob" && entry.mode === "120000")
        ids.set(entry.path, `symlink ${entry.sha ?? ""}`);
      else if (entry.type === "commit")
        ids.set(entry.path, `submodule ${entry.sha ?? ""}`);
      else ids.set(entry.path, `${entry.type} ${entry.sha ?? ""}`);
    }
    return ids;
  }
  const add = async (
    /** @type {{ path: string, type: string, sha?: string }} */ entry,
  ) => {
    if (entry.type === "dir")
      for (const child of await listFolder(
        manifest,
        source,
        commit,
        entry.path,
      ))
        await add(child);
    else if (entry.type === "file")
      ids.set(
        entry.path,
        entry.sha ??
          gitObjectId(
            await source.fetchFile(manifest.repository, commit, entry.path),
          ),
      );
    else ids.set(entry.path, `${entry.type} ${entry.sha ?? ""}`);
  };
  const entry = await findEntry(manifest, source, commit, path);
  if (entry) await add(entry);
  return ids;
}

const treeHash = (/** @type {Map<string, string>} */ ids) =>
  sha256(
    Buffer.from(
      [...ids]
        .map(([path, id]) => `${path} ${id}`)
        .sort(compare)
        .join("\n"),
    ),
  );

/**
 * Compares watched file or folder trees against their baseline hashes and names added, removed and changed files when
 * a tree hash differs
 * @param {Manifest} manifest
 * @param {Source} source
 * @param {string} commit
 * @param {PinnedFile[] | undefined} entries
 */
async function checkWatchedTrees(manifest, source, commit, entries) {
  /** @type {{ path: string, pinned: string, current: string, changed: boolean, found: boolean, files?: { added: string[], removed: string[], changed: string[] } }[]} */
  const results = [];
  for (const watched of entries ?? []) {
    const ids = await readPathFiles(manifest, source, commit, watched.path);
    const hash = treeHash(ids);
    const entry = {
      path: watched.path,
      pinned: watched.sha256,
      current: hash,
      changed: hash !== watched.sha256,
      found: ids.size > 0,
    };
    if (entry.changed) {
      // Only a changed path reads the baseline's listings, to name the files that differ
      const before = await readPathFiles(
        manifest,
        source,
        manifest.commit,
        watched.path,
      );
      const after = [...ids.keys()];
      results.push({
        ...entry,
        files: {
          added: after.filter((path) => !before.has(path)).sort(compare),
          removed: [...before.keys()]
            .filter((path) => !ids.has(path))
            .sort(compare),
          changed: after
            .filter(
              (path) => before.has(path) && before.get(path) !== ids.get(path),
            )
            .sort(compare),
        },
      });
    } else results.push(entry);
  }
  return results;
}

/**
 * The subfolders of each folder in folderParents at a commit, in path order
 * @param {Manifest} manifest
 * @param {Source} source
 * @param {string} commit
 */
async function readFolders(manifest, source, commit) {
  const folders = [];
  for (const parent of folderParents) {
    if (
      parent &&
      (await findEntry(manifest, source, commit, parent))?.type !== "dir"
    )
      continue;
    for (const { path, type } of await listFolder(
      manifest,
      source,
      commit,
      parent,
    ))
      if (type === "dir") folders.push(path);
  }
  return folders.sort(compare);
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
  });

/**
 * The endpoint map's docs files at a commit with their hashes: the config, then every Markdown page under the HTTP API
 * folder and its subfolders, in path order
 * @param {Manifest} manifest
 * @param {Source} source
 * @param {string} commit
 * @returns {Promise<PinnedFile[]>}
 */
export async function readEndpointDocs(manifest, source, commit) {
  const list = async (/** @type {string} */ directory) => {
    const entries = await source.listDirectory(
      manifest.repository,
      commit,
      directory,
    );
    /** @type {string[]} */
    const paths = [];
    for (const { path, type } of entries) {
      if (!path.startsWith(`${directory}/`) || path.split("/").includes(".."))
        throw new Error(
          "Upstream endpoint docs listing is outside its directory",
        );
      if (type === "dir") paths.push(...(await list(path)));
      else if (type !== "file")
        throw new Error(
          `Upstream endpoint docs folder contains ${path}, which is neither a file nor a folder`,
        );
      else if (documentSuffixes.some((suffix) => path.endsWith(suffix)))
        paths.push(path);
    }
    return paths;
  };
  const paths = [
    endpointDocsConfig,
    ...(await list(endpointDocsDirectory)).sort(compare),
  ];
  const files = [];
  for (const path of paths)
    files.push({
      path,
      sha256: sha256(await source.fetchFile(manifest.repository, commit, path)),
    });
  return files;
}

/**
 * Hashes a set of documents by path and content, so an added, removed or edited document changes the hash
 * @param {{ path: string, text: string }[]} documents
 */
export function documentsHash(documents) {
  const lines = documents
    .map(({ path, text }) => `${path} ${sha256(Buffer.from(text))}`)
    .sort(compare);
  return sha256(Buffer.from(lines.join("\n")));
}

/**
 * Compares gateway documentation folders by file and by named section across all files
 * @param {{ path: string, text: string }[]} before
 * @param {{ path: string, text: string }[]} after
 */
export function gatewayChanges(before, after) {
  const names = (/** @type {{ path: string }[]} */ documents) =>
    documents.map(({ path }) => path.split("/").at(-1) ?? path);
  // A level one heading between files ends the previous file's last section
  const joined = (/** @type {{ path: string, text: string }[]} */ documents) =>
    documents.map(({ path, text }) => `# ${path}\n${text}`).join("\n");
  return {
    files: listChanges(names(before), names(after)),
    ...eventChanges(joined(before), joined(after)),
  };
}

/**
 * @param {string[]} before
 * @param {string[]} after
 */
function listChanges(before, after) {
  return {
    added: after.filter((name) => !before.includes(name)),
    removed: before.filter((name) => !after.includes(name)),
  };
}

/**
 * Compares the baseline documents and rate-limit buckets with the upstream branch. Only when a hash changed are the
 * baseline copies also read, to describe the difference. A new commit that leaves them unchanged is not drift
 * @param {Manifest} manifest
 * @param {Source} source
 */
export async function checkUpstream(manifest, source) {
  validateManifest(manifest);
  const commit = await source.resolveCommit(
    manifest.repository,
    manifest.branch,
  );
  if (!commitPattern.test(commit))
    throw new Error("Upstream branch did not resolve to a commit");
  /** @type {Record<string, { path: string, pinned: string, current: string, changed: boolean, bytes: Buffer }>} */
  const files = {};
  for (const [key, file] of Object.entries(manifest.files)) {
    const bytes = await source.fetchFile(
      manifest.repository,
      commit,
      file.path,
    );
    const current = sha256(bytes);
    files[key] = {
      path: file.path,
      pinned: file.sha256,
      current,
      changed: current !== file.sha256,
      bytes,
    };
  }
  const gatewayDocuments = await readGatewayDocs(manifest, source, commit);
  const gatewayHash = documentsHash(gatewayDocuments);
  const gatewayDocs = {
    path: manifest.gatewayDocs.path,
    pinned: manifest.gatewayDocs.sha256,
    current: gatewayHash,
    changed: gatewayHash !== manifest.gatewayDocs.sha256,
  };
  // A rule the SDK copies from Fluxer's source changed. The file's own history shows what to review
  const sourceFacts = [];
  /** @type {{ path: string, error: Error }[]} */
  const missingFacts = [];
  for (const fact of manifest.sourceFacts ?? []) {
    try {
      const hash = sha256(
        await source.fetchFile(manifest.repository, commit, fact.path),
      );
      sourceFacts.push({
        path: fact.path,
        pinned: fact.sha256,
        current: hash,
        changed: hash !== fact.sha256,
      });
    } catch (error) {
      missingFacts.push({
        path: fact.path,
        error: error instanceof Error ? error : new Error(String(error)),
      });
    }
  }
  if (missingFacts.length === 1) {
    const [{ path, error }] = missingFacts;
    throw new Error(
      `Cannot read watched source file ${path}: ${error.message}`,
      { cause: error },
    );
  }
  if (missingFacts.length > 1) {
    const list = missingFacts
      .map(({ path, error }) => `${path} (${error.message})`)
      .join(", ");
    throw new Error(
      `Cannot read ${missingFacts.length} watched source files: ${list}`,
      {
        cause: new AggregateError(
          missingFacts.map(({ error }) => error),
          "Unreadable watched source files",
        ),
      },
    );
  }
  const sourceTrees = await checkWatchedTrees(
    manifest,
    source,
    commit,
    manifest.sourceTrees,
  );
  const voice = await checkWatchedTrees(
    manifest,
    source,
    commit,
    manifest.voice,
  );
  // A new folder is reported for review, not counted as drift, since no watched document changed
  const folders =
    manifest.folders && (await readFolders(manifest, source, commit));
  const newVoiceFolders = (folders ?? []).filter(
    (path) =>
      !manifest.folders?.includes(path) &&
      voiceNames.test(path.split("/").at(-1) ?? ""),
  );
  const buckets = await readBuckets(manifest, source, commit);
  const bucketHash = sha256(Buffer.from(buckets.join("\n")));
  const rateLimits = {
    path: manifest.rateLimits.path,
    pinned: manifest.rateLimits.sha256,
    current: bucketHash,
    changed: bucketHash !== manifest.rateLimits.sha256,
  };
  const pinned = async (/** @type {PinnedFile} */ file) =>
    (
      await source.fetchFile(manifest.repository, manifest.commit, file.path)
    ).toString("utf8");
  /** @type {{ openapi?: ReturnType<typeof openapiChanges>, gateway?: ReturnType<typeof gatewayChanges>, buckets?: ReturnType<typeof listChanges> }} */
  const details = {};
  if (files.openapi.changed)
    details.openapi = openapiChanges(
      JSON.parse(await pinned(manifest.files.openapi)),
      JSON.parse(files.openapi.bytes.toString("utf8")),
    );
  if (gatewayDocs.changed)
    details.gateway = gatewayChanges(
      await readGatewayDocs(manifest, source, manifest.commit),
      gatewayDocuments,
    );
  if (rateLimits.changed)
    details.buckets = listChanges(
      await readBuckets(manifest, source, manifest.commit),
      buckets,
    );
  return {
    repository: manifest.repository,
    pinnedCommit: manifest.commit,
    commit,
    drift:
      gatewayDocs.changed ||
      rateLimits.changed ||
      Object.values(files).some((file) => file.changed) ||
      sourceFacts.some((fact) => fact.changed) ||
      sourceTrees.some((entry) => entry.changed) ||
      voice.some((entry) => entry.changed),
    files: Object.fromEntries(
      Object.entries(files).map(([key, { path, pinned, current, changed }]) => [
        key,
        { path, pinned, current, changed },
      ]),
    ),
    gatewayDocs,
    rateLimits,
    sourceFacts,
    sourceTrees,
    voice,
    ...(folders ? { folders } : {}),
    newVoiceFolders,
    ...details,
  };
}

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
      .replace(
        /(?<=[@#]|:(?=\/\/)|\/(?=\d)|\bwww(?=\.)|\bgh(?=-\d))/gi,
        "\u200b",
      )
      .replace(
        /[&<>|`*_[\]\\]/g,
        (character) => `&#${character.charCodeAt(0)};`,
      )
  );
}

/**
 * @param {string} label
 * @param {string[]} names
 * @param {string} [indent]
 */
function nameList(label, names, indent = "") {
  if (!names.length) return [];
  const shown = names.slice(0, listLimit).map(escape).join(", ");
  return [
    `${indent}- ${label} (${names.length}): ${shown}${names.length > listLimit ? `, and ${names.length - listLimit} more` : ""}`,
  ];
}

/**
 * @param {string} label
 * @param {{ name: string, details: string[] }[]} entries
 */
function detailedList(label, entries) {
  if (!entries.length) return [];
  const lines = [`- ${label} (${entries.length}):`];
  for (const { name, details } of entries.slice(0, detailedLimit)) {
    const more =
      details.length > detailLimit
        ? `, plus ${details.length - detailLimit} more`
        : "";
    lines.push(
      `  - ${escape(name)}: ${details.slice(0, detailLimit).map(escape).join(", ")}${more}`,
    );
  }
  lines.push(
    ...nameList(
      "Not detailed",
      entries.slice(detailedLimit).map(({ name }) => name),
      "  ",
    ),
  );
  return lines;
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
  ];
  const other = [
    ...nameList("Added", userOnly.added),
    ...nameList("Removed", userOnly.removed),
    ...nameList(
      "Changed",
      userOnly.changed.map(({ name }) => name),
    ),
    ...nameList("Wording only", userOnly.wordingOnly),
  ];
  if (!reachable.length && !other.length) return [];
  return [
    `### ${title}`,
    "",
    ...(reachable.length
      ? [
          "OpenAPI lists bot, OAuth2 or no security requirement:",
          "",
          ...reachable,
          "",
        ]
      : []),
    ...(other.length
      ? ["Other operations and schemas:", "", ...other, ""]
      : []),
  ];
}

/**
 * @param {Awaited<ReturnType<typeof checkUpstream>>} result
 * @param {Pick<Baseline, "kind" | "reason">} [baseline]
 * @param {Awaited<ReturnType<typeof checkUpstream>>} [sincePin] Comparison of the same upstream commit with the repository pin
 */
export function renderReport(
  result,
  baseline = { kind: "repository-pin" },
  sincePin,
) {
  const kind =
    baseline.kind === "previous-run" ? "Previous run" : "Repository pin";
  const lines = [
    "## Upstream Fluxer drift",
    "",
    result.drift
      ? "Watched documents changed since the comparison baseline"
      : "Watched documents match the comparison baseline",
    "",
    `Baseline: ${kind} at ${escape(result.pinnedCommit.slice(0, 10))}, upstream now at ${escape(result.commit.slice(0, 10))}`,
    "",
    ...(baseline.reason
      ? [`Why this baseline: ${escape(baseline.reason)}`, ""]
      : []),
    ...changeReport(result),
  ];
  if (sincePin)
    lines.push(
      "## Since the repository pin",
      "",
      sincePin.drift
        ? "Watched documents differ from the repository pin"
        : "Watched documents match the repository pin",
      "",
      ...changeReport(sincePin),
    );
  return lines.join("\n");
}

/**
 * Lists the result for each watched document and describes what changed
 * @param {Awaited<ReturnType<typeof checkUpstream>>} result
 */
function changeReport(result) {
  // Changed documents come first, so the rows to review are not buried among the unchanged ones
  const documents = [
    ...Object.values(result.files).map((file) => [
      escape(file.path),
      file.changed,
      "",
    ]),
    [
      `Gateway documents in ${escape(result.gatewayDocs.path)}`,
      result.gatewayDocs.changed,
      "",
    ],
    [
      `Rate-limit buckets in ${escape(result.rateLimits.path)}`,
      result.rateLimits.changed,
      "",
    ],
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
  ];
  const changed = documents.filter(([, hasChanged]) => hasChanged);
  const lines = [
    `${changed.length} of ${documents.length} watched documents changed ([commit range](https://github.com/${result.repository}/compare/${result.pinnedCommit}...${result.commit}))`,
    "",
    "| Document | Result |",
    "| --- | --- |",
    ...[...changed, ...documents.filter(([, hasChanged]) => !hasChanged)].map(
      ([name, hasChanged, note]) =>
        `| ${name} | ${hasChanged ? "changed" : "unchanged"}${note} |`,
    ),
    "",
  ];
  const facts = result.sourceFacts
    .filter((fact) => fact.changed)
    .map((fact) => fact.path);
  if (facts.length)
    lines.push(
      "### Fluxer source files the SDK copies rules from",
      "",
      "Review the SDK limits and checks that cite each changed file",
      "",
      ...nameList("Changed", facts),
      "",
    );
  const sourceTrees = (result.sourceTrees ?? []).filter((entry) => entry.files);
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
    );
  const voice = result.voice.filter((entry) => entry.files);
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
    );
  if (result.newVoiceFolders.length)
    lines.push(
      "### New folders that may hold voice work",
      "",
      "Their names mention voice, RTC, media, WebTransport, QUIC, DAVE, LiveKit or an SFU. Consider watching them",
      "",
      ...nameList("Added", result.newVoiceFolders),
      "",
    );
  if (result.openapi) {
    const endpoints = surfaceReport("REST endpoints", result.openapi.endpoints);
    const schemas = surfaceReport("Component schemas", result.openapi.schemas);
    if (endpoints.length || schemas.length)
      lines.push(
        "Access groups follow OpenAPI metadata. Runtime credentials and permissions may differ",
        "",
      );
    lines.push(...endpoints, ...schemas);
    if (result.openapi.other.length)
      lines.push(
        "### Other OpenAPI sections",
        "",
        ...nameList("Changed", result.openapi.other),
        "",
      );
    if (!endpoints.length && !schemas.length && !result.openapi.other.length)
      lines.push("### OpenAPI", "", "- Only formatting changed", "");
  }
  if (result.gateway) {
    const details = [
      ...nameList("Files added", result.gateway.files.added),
      ...nameList("Files removed", result.gateway.files.removed),
      ...nameList("Sections added", result.gateway.added),
      ...nameList("Sections removed", result.gateway.removed),
      ...detailedList("Field tables changed", result.gateway.fields),
      ...nameList("Text only", result.gateway.textOnly),
    ];
    lines.push(
      "### Gateway events and other named sections",
      "",
      ...(details.length
        ? details
        : ["- Only text outside named sections changed"]),
      "",
    );
  }
  if (result.buckets) {
    lines.push(
      "### Rate-limit buckets with resource parameters",
      "",
      ...nameList("Added", result.buckets.added),
      ...nameList("Removed", result.buckets.removed),
      "",
    );
  }
  return lines;
}

/**
 * Lists the commits after the baseline that touch a watched path, oldest first. A watched path that no longer exists fails
 * the check, because GitHub lists no commits for it and that would look like a quiet stretch
 * @param {Manifest} baseline
 * @param {Source} source
 * @param {string} head
 */
async function watchedCommits({ repository, commit: last }, source, head) {
  /** @type {{ path: string, error: Error }[]} */
  const unreadable = [];
  for (const path of watchedPaths)
    await source
      .checkPath(repository, head, path)
      .catch((/** @type {Error} */ error) => {
        unreadable.push({ path, error });
      });
  if (unreadable.length === 1) {
    const [{ path, error }] = unreadable;
    throw new Error(
      `Cannot read watched upstream path ${path}: ${error.message}`,
      { cause: error },
    );
  }
  if (unreadable.length > 1) {
    const list = unreadable
      .map(({ path, error }) => `${path} (${error.message})`)
      .join(", ");
    throw new Error(
      `Cannot read ${unreadable.length} watched upstream paths: ${list}`,
      {
        cause: new AggregateError(
          unreadable.map(({ error }) => error),
          "Unreadable watched upstream paths",
        ),
      },
    );
  }
  const range = [];
  for (let page = 1; last !== head; page++) {
    const commits = await source.listCommits(repository, head, { page });
    if (!commits.length)
      throw new Error(
        `Baseline commit ${last} is not in the upstream branch history`,
      );
    const end = commits.findIndex(({ sha }) => sha === last);
    range.push(...(end === -1 ? commits : commits.slice(0, end)));
    if (end !== -1) break;
  }
  const inRange = new Set(range.map(({ sha }) => sha));
  const touched = new Set();
  if (range.length)
    for (const path of watchedPaths)
      for (let page = 1; ; page++) {
        const commits = await source.listCommits(repository, head, {
          path,
          page,
        });
        for (const { sha } of commits) if (inRange.has(sha)) touched.add(sha);
        if (!commits.length || !commits.every(({ sha }) => inRange.has(sha)))
          break;
      }
  return range.filter(({ sha }) => touched.has(sha)).reverse();
}

/**
 * @param {string} repository
 * @param {{ sha: string, subject: string }[]} commits
 */
function sourceReport(repository, commits) {
  if (!commits.length)
    return [
      "## Source changes to review",
      "",
      "No commit touched a watched path",
    ];
  return [
    "## Source changes to review",
    "",
    "Bot impact has not been checked",
    "",
    ...commits.map(
      ({ sha, subject }) =>
        `- [${sha.slice(0, 10)}](https://github.com/${repository}/commit/${sha}) ${escape(subject.slice(0, subjectLimit))}`,
    ),
  ];
}

/**
 * Cuts a comment at a line end when GitHub would refuse it, because a refused comment would stop every later report
 * @param {string} text
 */
export function limitComment(text) {
  if (text.length <= commentLimit) return text;
  const cut = text.lastIndexOf("\n", commentLimit);
  let end = cut > 0 ? cut : commentLimit;
  if (end > 0 && end < text.length) {
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  }
  return `${text.slice(0, end)}\n\nThis report is too long for one comment. The run's job summary has all of it`;
}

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
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Upstream request returned HTTP ${response.status}`);
  }
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null && /^\d+$/.test(contentLength.trim())) {
    const declared = Number(contentLength.trim());
    if (declared > limit) {
      await response.body?.cancel();
      throw new Error("Upstream document exceeds the byte limit");
    }
  }
  if (!response.body) {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > limit)
      throw new Error("Upstream document exceeds the byte limit");
    return bytes;
  }
  const reader = response.body.getReader();
  /** @type {Uint8Array[]} */
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw new Error("Upstream document exceeds the byte limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

/** @param {string} accept */
function githubHeaders(accept) {
  /** @type {Record<string, string>} */
  const headers = { accept, "x-github-api-version": "2022-11-28" };
  if (process.env.GITHUB_TOKEN)
    headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  return headers;
}

const encodePath = (/** @type {string} */ path) =>
  path.split("/").map(encodeURIComponent).join("/");

/**
 * Reads upstream files through GitHub, also used by the SDK's OpenAPI example generator
 * @type {Source}
 */
export const githubSource = {
  async resolveCommit(repository, branch) {
    const url = `https://api.github.com/repos/${repository}/commits/${encodeURIComponent(branch)}`;
    return (await download(url, githubHeaders("application/vnd.github.sha")))
      .toString("utf8")
      .trim();
  },
  fetchFile(repository, commit, path) {
    if (!commitPattern.test(commit))
      throw new Error("Upstream files are read only at exact commits");
    return download(
      `https://raw.githubusercontent.com/${repository}/${commit}/${encodePath(path)}`,
      {},
    );
  },
  async listDirectory(repository, commit, directory) {
    if (!commitPattern.test(commit))
      throw new Error("Upstream files are read only at exact commits");
    const url = `https://api.github.com/repos/${repository}/contents/${encodePath(directory)}?ref=${commit}`;
    const entries = JSON.parse(
      (
        await download(url, githubHeaders("application/vnd.github+json"))
      ).toString("utf8"),
    );
    if (!Array.isArray(entries))
      throw new Error("Upstream directory listing is invalid");
    if (
      entries.some(
        (entry) =>
          typeof entry?.path !== "string" || typeof entry.type !== "string",
      )
    )
      throw new Error("Upstream directory listing is invalid");
    // A file's sha is its Git object ID, which names its exact bytes
    return entries.map(({ path, type, sha }) => ({
      path,
      type,
      ...(commitPattern.test(sha ?? "") ? { sha } : {}),
    }));
  },
  async listTree(repository, commit) {
    if (!commitPattern.test(commit))
      throw new Error("Upstream files are read only at exact commits");
    const url = `https://api.github.com/repos/${repository}/git/trees/${commit}?recursive=1`;
    const body = JSON.parse(
      (
        await download(url, githubHeaders("application/vnd.github+json"))
      ).toString("utf8"),
    );
    if (!body || !Array.isArray(body.tree))
      throw new Error("Upstream Git tree listing is invalid");
    const entries = [];
    for (const entry of body.tree) {
      if (typeof entry?.path !== "string" || typeof entry.type !== "string")
        throw new Error("Upstream Git tree listing is invalid");
      if (entry.path.startsWith("/") || entry.path.split("/").includes(".."))
        throw new Error("Upstream Git tree listing is outside the repository");
      entries.push({
        path: entry.path,
        type: entry.type,
        ...(typeof entry.mode === "string" ? { mode: entry.mode } : {}),
        ...(commitPattern.test(entry.sha ?? "") ? { sha: entry.sha } : {}),
      });
    }
    return { truncated: Boolean(body.truncated), entries };
  },
  async listCommits(repository, head, { path, page }) {
    if (!commitPattern.test(head))
      throw new Error("Upstream files are read only at exact commits");
    const query = new URLSearchParams({
      sha: head,
      per_page: "100",
      page: String(page),
      ...(path ? { path } : {}),
    });
    const url = `https://api.github.com/repos/${repository}/commits?${query.toString()}`;
    const commits = JSON.parse(
      (
        await download(url, githubHeaders("application/vnd.github+json"))
      ).toString("utf8"),
    );
    if (
      !Array.isArray(commits) ||
      commits.some(
        (item) =>
          !commitPattern.test(item?.sha ?? "") ||
          typeof item.commit?.message !== "string",
      )
    )
      throw new Error("Upstream commit listing is invalid");
    return commits.map(({ sha, commit }) => ({
      sha,
      subject: commit.message.split("\n", 1)[0],
    }));
  },
  async checkPath(repository, commit, path) {
    if (!commitPattern.test(commit))
      throw new Error("Upstream files are read only at exact commits");
    await download(
      `https://api.github.com/repos/${repository}/contents/${encodePath(path)}?ref=${commit}`,
      githubHeaders("application/vnd.github+json"),
    );
  },
};

/**
 * Reads each file and listing at an exact commit once per run. A comparison with the previous run and with the pin reads
 * the same upstream commit twice, and its contents can't change
 * @param {Source} source
 * @returns {Source}
 */
function remembering(source) {
  /** @type {Map<string, Promise<any>>} */
  const reads = new Map();
  const once = (
    /** @type {string} */ key,
    /** @type {() => Promise<any>} */ read,
  ) => {
    if (!reads.has(key)) reads.set(key, read());
    return /** @type {Promise<any>} */ (reads.get(key));
  };
  return {
    ...source,
    fetchFile: (repository, commit, path) =>
      once(`file ${repository} ${commit} ${path}`, () =>
        source.fetchFile(repository, commit, path),
      ),
    listDirectory: (repository, commit, directory) =>
      once(`list ${repository} ${commit} ${directory}`, () =>
        source.listDirectory(repository, commit, directory),
      ),
    ...(source.listTree
      ? {
          listTree: (
            /** @type {string} */ repository,
            /** @type {string} */ commit,
          ) =>
            once(`tree ${repository} ${commit}`, () =>
              /** @type {NonNullable<Source["listTree"]>} */ (source.listTree)(
                repository,
                commit,
              ),
            ),
        }
      : {}),
  };
}

/** The Git object ID of a file's bytes, the sha a folder listing names it by */
const gitObjectId = (/** @type {Buffer} */ bytes) =>
  createHash("sha1")
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest("hex");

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
  const ids = new Map();
  /** @type {Set<string>} */
  const read = new Set();
  /** @type {Source["listDirectory"]} */
  const listDirectory = async (repository, commit, directory) => {
    const entries = await source.listDirectory(repository, commit, directory);
    for (const { path, sha } of entries)
      if (sha) ids.set(`${repository} ${commit} ${path}`, sha);
    return entries;
  };
  return {
    ...source,
    listDirectory,
    async fetchFile(repository, commit, path) {
      const key = `${repository} ${commit} ${path}`;
      if (!ids.has(key))
        await listDirectory(
          repository,
          commit,
          path.split("/").slice(0, -1).join("/"),
        );
      const id = ids.get(key);
      if (!id) return source.fetchFile(repository, commit, path);
      read.add(id);
      const copy = join(folder, id);
      const kept = await readFile(copy).catch(() => undefined);
      if (kept && gitObjectId(kept) === id) return kept;
      const bytes = await source.fetchFile(repository, commit, path);
      if (gitObjectId(bytes) !== id)
        throw new Error(
          `Upstream ${path} at ${commit} does not match the Git object its folder lists`,
        );
      // Written beside its place and renamed, so a stopped run leaves no partial copy under the ID
      await mkdir(folder, { recursive: true });
      const partial = `${copy}.${process.pid}.${randomUUID()}.partial`;
      try {
        await writeFile(partial, bytes);
        await rename(partial, copy);
      } catch (error) {
        await rm(partial, { force: true }).catch(() => undefined);
        throw error;
      }
      return bytes;
    },
    async prune() {
      for (const name of await readdir(folder).catch(() => []))
        if (commitPattern.test(name) && !read.has(name))
          await rm(join(folder, name), { force: true });
    },
  };
}

/**
 * Reads a source at one commit instead of its branch head
 * @param {Source} source
 * @param {string} commit
 * @returns {Source}
 */
const atCommit = (source, commit) => ({
  ...source,
  resolveCommit: async () => commit,
});

/** @param {string[]} args */
function parseArguments(args) {
  /** @type {{ update?: string, baseline?: string, record?: string, comment?: string }} */
  const options = {};
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--update" && options.update === undefined) {
      const commit = args[++index];
      if (!commit || !commitPattern.test(commit))
        throw new Error(
          "--update requires the full 40-character commit that was reviewed",
        );
      options.update = commit;
    } else if (
      (arg === "--baseline" || arg === "--record" || arg === "--comment") &&
      options[arg.slice(2)] === undefined
    ) {
      const path = args[++index];
      if (!path || path.startsWith("--"))
        throw new Error(`${arg} requires a file path`);
      options[arg.slice(2)] = path;
    } else
      throw new Error(
        "Use --update <commit> or --baseline <file>, --record <file> and --comment <file>, with each argument at most once",
      );
  }
  if (options.update && (options.baseline || options.record || options.comment))
    throw new Error(
      "Use --update separately from --baseline, --record and --comment",
    );
  return options;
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
  if (!path) return { manifest, kind: "repository-pin" };
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return {
      manifest,
      kind: "repository-pin",
      reason: "Previous-run baseline file is missing or unreadable",
    };
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return {
      manifest,
      kind: "repository-pin",
      reason: "Previous-run baseline file is not valid JSON",
    };
  }
  try {
    const previous = validateManifest(value);
    if (
      previous.repository !== manifest.repository ||
      previous.branch !== manifest.branch ||
      previous.files.openapi.path !== manifest.files.openapi.path ||
      previous.gatewayDocs.path !== manifest.gatewayDocs.path ||
      previous.rateLimits.path !== manifest.rateLimits.path
    )
      throw new Error("Baseline target differs from the repository manifest");
    if (previous.pin === undefined)
      return {
        manifest,
        kind: "repository-pin",
        reason:
          "The previous run's observation does not record the repository pin it ran under, so the pin may have moved since and is used",
      };
    if (previous.pin !== manifest.commit)
      return {
        manifest,
        kind: "repository-pin",
        reason: `The repository pin moved from ${previous.pin.slice(0, 10)} to ${manifest.commit.slice(0, 10)} since the previous run, so the pin is used`,
      };
    // A source file the repository pin watches but the previous run did not, such as one added since, compares with
    // its pinned hash until a run records it
    const sourceFacts = manifest.sourceFacts?.map(
      (fact) =>
        previous.sourceFacts?.find(({ path }) => path === fact.path) ?? fact,
    );
    const sourceTrees = manifest.sourceTrees?.map(
      (entry) =>
        previous.sourceTrees?.find(({ path }) => path === entry.path) ?? entry,
    );
    // The same goes for a watched voice path, and for the folder list when the previous run recorded none
    const voice = manifest.voice?.map(
      (entry) =>
        previous.voice?.find(({ path }) => path === entry.path) ?? entry,
    );
    const folders = manifest.folders && (previous.folders ?? manifest.folders);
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
    };
  } catch {
    return {
      manifest,
      kind: "repository-pin",
      reason:
        "Previous-run baseline is invalid or targets different upstream documents",
    };
  }
}

/**
 * @param {Manifest} manifest
 * @param {Awaited<ReturnType<typeof checkUpstream>>} result
 * @param {string} [pin] The repository pin the run ran under, which a recorded observation keeps for the next run
 * @returns {Manifest}
 */
function observation(manifest, result, pin) {
  const file = (/** @type {string} */ key) => ({
    path: result.files[key].path,
    sha256: result.files[key].current,
  });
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
  };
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
  const options = parseArguments(args);
  const copies = copiesFolder
    ? keepingCopies(upstreamSource, copiesFolder)
    : undefined;
  const source = remembering(copies ?? upstreamSource);
  const manifest = validateManifest(
    JSON.parse(await readFile(manifestFile, "utf8")),
  );
  const baseline = await readBaseline(manifest, options.baseline);
  // An update records the commit that was reviewed, which is not the branch head once upstream has moved
  const result = await checkUpstream(
    baseline.manifest,
    options.update ? atCommit(source, options.update) : source,
  );
  // A moved pin is the reviewed commit itself, so only a recorded observation names the pin it ran under
  const observed = observation(
    baseline.manifest,
    result,
    options.update ? undefined : manifest.commit,
  );
  if (options.update) {
    // Moving the pin also pins the docs files the website's endpoint map reads at that commit
    const {
      files,
      gatewayDocs,
      rateLimits,
      sourceFacts,
      sourceTrees,
      voice,
      folders,
      ...identity
    } = observed;
    const endpointDocs = await readEndpointDocs(
      manifest,
      source,
      result.commit,
    );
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
    };
    await writeFile(manifestFile, JSON.stringify(pin, null, 4) + "\n");
    await copies?.prune();
    return {
      report: `Pinned ${manifest.repository} at ${result.commit}`,
      result,
      baseline,
    };
  }
  if (options.record)
    await writeFile(options.record, JSON.stringify(observed, null, 4) + "\n");
  // A change since the pin stays visible after the run that signalled it, at the commit the previous-run comparison read
  const sincePin =
    baseline.kind === "previous-run"
      ? await checkUpstream(manifest, atCommit(source, result.commit))
      : undefined;
  const commits = options.comment
    ? await watchedCommits(baseline.manifest, source, result.commit)
    : undefined;
  const sources = commits
    ? ["", ...sourceReport(baseline.manifest.repository, commits)]
    : [];
  const report = [renderReport(result, baseline, sincePin), ...sources].join(
    "\n",
  );
  if (summaryFile) await appendFile(summaryFile, report + "\n");
  // The comment holds only what changed since the last report. Nothing new means no comment
  if (
    options.comment &&
    (result.drift || result.newVoiceFolders.length || commits?.length)
  )
    await writeFile(
      options.comment,
      limitComment([renderReport(result, baseline), ...sources].join("\n")) +
        "\n",
    );
  await copies?.prune();
  return { report, result, baseline, sincePin, commits };
}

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
