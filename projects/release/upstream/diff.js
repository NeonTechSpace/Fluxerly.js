// @ts-check

// Pure structural diffing for upstream OpenAPI documents, gateway docs and rate-limit buckets
import { isDeepStrictEqual } from "node:util"
import { compare } from "./manifest.js"
import { operationParameters } from "./openapi.js"

/**
 * @typedef {import("./manifest.js").ChangeGroup} ChangeGroup
 * @typedef {import("./manifest.js").SurfaceChanges} SurfaceChanges
 */

const methods = ["get", "put", "post", "patch", "delete", "options", "head", "trace"]
const schemaPrefix = "#/components/schemas/"
// Security schemes a bot or OAuth2 application can hold. This reads OpenAPI metadata, and a route can check other credentials at runtime
const applicationSchemes = new Set(["botToken", "oauth2Token", "bearerToken"])
const wordingKeys = new Set(["description", "summary", "example", "examples", "title", "x-enumDescriptions"])
// Fluxer lists enum names and descriptions in step with enum values, so these lists are keyed by the value they describe
const enumLists = ["x-enumNames", "x-enumDescriptions"]
const experimentKey = "x-fluxer-experiment"
// Keys under these maps are field names, so a field named description is structure, not wording
const nameMaps = new Set([
    "properties",
    "patternProperties",
    "$defs",
    "definitions",
    "parameters",
    "x-enumNames",
    "x-bitflagValues",
])
// Values under these keys are data, so a title inside a default value is structure, not wording
const literalKeys = new Set(["default", "const", "enum"])
// Order carries no meaning in these lists, so they compare as sets. Other lists, such as a default value, compare by position
const setKeys = new Set(["enum", "required", "type", "tokens"])

/** @param {unknown} value */
function show(value) {
    const text =
        typeof value === "string" && value.startsWith(schemaPrefix)
            ? value.slice(schemaPrefix.length)
            : JSON.stringify(value)
    return text.length > 80 ? `${text.slice(0, 77)}...` : text
}

/**
 * Lists structural differences as dotted paths. Lists of plain values under set-valued keys, such as enum and required,
 * compare as sets
 * @param {any} before
 * @param {any} after
 * @param {string[]} out
 * @param {{ path?: string, key?: string }} [location]
 */
function differences(before, after, out, { path = "", key } = {}) {
    if (JSON.stringify(before) === JSON.stringify(after)) return out
    const plain = (/** @type {unknown} */ item) => item === null || typeof item !== "object"
    if (
        key !== undefined &&
        setKeys.has(key) &&
        Array.isArray(before) &&
        Array.isArray(after) &&
        before.every(plain) &&
        after.every(plain)
    ) {
        const member = (/** @type {unknown} */ item) => (typeof item === "string" ? item : show(item))
        const added = after.filter((item) => !before.includes(item)).map((item) => `+ ${member(item)}`)
        const removed = before.filter((item) => !after.includes(item)).map((item) => `- ${member(item)}`)
        if (added.length || removed.length) out.push(`${path}: ${[...added, ...removed].join(", ")}`)
        return out
    }
    const container = (/** @type {unknown} */ value) => value !== null && typeof value === "object"
    if (container(before) && container(after) && Array.isArray(before) === Array.isArray(after)) {
        for (const entryKey of new Set([...Object.keys(before), ...Object.keys(after)])) {
            const next = Array.isArray(before) ? `${path}[${entryKey}]` : path ? `${path}.${entryKey}` : entryKey
            if (!(entryKey in before)) out.push(`+ ${next}`)
            else if (!(entryKey in after)) out.push(`- ${next}`)
            else
                differences(before[entryKey], after[entryKey], out, {
                    path: next,
                    key: Array.isArray(before) ? undefined : entryKey,
                })
        }
        return out
    }
    out.push(`${path || "value"}: ${show(before)} -> ${show(after)}`)
    return out
}

/**
 * @param {any} value
 * @param {string} [parent]
 * @returns {any}
 */
function withoutWording(value, parent) {
    if (Array.isArray(value)) return value.map((item) => withoutWording(item))
    if (value === null || typeof value !== "object") return value
    const names = parent !== undefined && nameMaps.has(parent)
    return Object.fromEntries(
        Object.entries(value)
            .filter(([key]) => names || !wordingKeys.has(key))
            .map(([key, item]) => [
                key,
                !names && literalKeys.has(key) ? item : withoutWording(item, names ? undefined : key),
            ]),
    )
}

/**
 * Keys position-based lists by what identifies each item, so inserting an item reports only that item: Enum names and
 * descriptions by enum value, bit flags by value and parameters by name and location
 * @param {any} value
 * @returns {any}
 */
function keyedLists(value) {
    if (Array.isArray(value)) return value.map(keyedLists)
    if (value === null || typeof value !== "object") return value
    const result = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, keyedLists(item)]))
    const values = Array.isArray(value.enum) ? value.enum.map(String) : undefined
    const unique = (/** @type {string[]} */ keys) => new Set(keys).size === keys.length
    if (values && unique(values))
        for (const key of enumLists)
            if (Array.isArray(value[key]) && value[key].length === values.length)
                result[key] = Object.fromEntries(values.map((item, index) => [item, value[key][index]]))
    const flags = value["x-bitflagValues"]
    if (Array.isArray(flags) && flags.every((flag) => ["string", "number"].includes(typeof flag?.value))) {
        const keys = flags.map((flag) => String(flag.value))
        if (unique(keys))
            result["x-bitflagValues"] = Object.fromEntries(keys.map((key, index) => [key, keyedLists(flags[index])]))
    }
    const parameters = value.parameters
    if (
        Array.isArray(parameters) &&
        parameters.every((item) => typeof item?.name === "string" && typeof item.in === "string")
    ) {
        const keys = parameters.map((item) => `${item.name} (${item.in})`)
        if (unique(keys))
            result.parameters = Object.fromEntries(keys.map((key, index) => [key, keyedLists(parameters[index])]))
    }
    return result
}

/**
 * Names the Fluxer experiments that gate any part of a value
 * @param {unknown} value
 */
function experiments(value) {
    /** @type {Set<string>} */
    const found = new Set()
    JSON.stringify(value, (key, item) => {
        if (key === experimentKey && typeof item === "string") found.add(item)
        return item
    })
    return found
}

/**
 * Labels an added or changed entry with experiments it newly depends on, because Fluxer serves such surface only to
 * communities where the experiment is enabled
 * @param {string} name
 * @param {unknown} before
 * @param {unknown} after
 */
function withExperiments(name, before, after) {
    const previous = experiments(before)
    const added = [...experiments(after)].filter((experiment) => !previous.has(experiment)).sort(compare)
    return added.length ? `${name} [experiment: ${added.join(", ")}]` : name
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
        })
    const result = { application: group(), userOnly: group() }
    for (const name of [...new Set([...previous.keys(), ...current.keys()])].sort(compare)) {
        const before = previous.get(name)
        const after = current.get(name)
        if (JSON.stringify(before) === JSON.stringify(after)) continue
        const target = reachable(name) ? result.application : result.userOnly
        if (before === undefined) target.added.push(withExperiments(name, before, after))
        else if (after === undefined) target.removed.push(name)
        else {
            const details = differences(withoutWording(keyedLists(before)), withoutWording(keyedLists(after)), [])
            if (details.length)
                target.changed.push({
                    name: withExperiments(name, before, after),
                    details,
                })
            else target.wordingOnly.push(name)
        }
    }
    return result
}

/** @param {any} spec */
function operations(spec) {
    /** @type {Map<string, { tokens: string[], requirements: string[], operation: any }>} */
    const found = new Map()
    for (const [path, item] of Object.entries(spec?.paths ?? {}))
        for (const method of methods) {
            const operation = item?.[method]
            if (!operation) continue
            const { security = spec.security ?? [], ...rest } = operation
            const tokens = [
                ...new Set(security.flatMap((/** @type {object} */ requirement) => Object.keys(requirement))),
            ]
            // Each alternative a caller can satisfy, with its required scopes, so a changed scope counts as a change
            const requirements = security.map(
                (/** @type {Record<string, string[]>} */ requirement) =>
                    Object.entries(requirement)
                        .map(([scheme, scopes]) =>
                            scopes?.length ? `${scheme} (${[...scopes].sort(compare).join(", ")})` : scheme,
                        )
                        .sort(compare)
                        .join(" + ") || "no token",
            )
            found.set(`${method.toUpperCase()} ${path}`, {
                tokens,
                requirements,
                operation: { ...rest, parameters: operationParameters(item, operation) },
            })
        }
    return found
}

const reachableBy = (/** @type {string[] | undefined} */ tokens) =>
    tokens !== undefined && (tokens.length === 0 || tokens.some((token) => applicationSchemes.has(token)))

/**
 * Names every component schema reachable through $ref from an operation whose OpenAPI security lists a bot or OAuth2 scheme or no requirement
 * @param {any} spec
 * @param {ReturnType<typeof operations>} found
 */
function reachableSchemas(spec, found) {
    const schemas = spec?.components?.schemas ?? {}
    /** @type {string[]} */
    const pending = []
    const collect = (/** @type {unknown} */ value) =>
        JSON.stringify(value, (key, item) => {
            if (key === "$ref" && typeof item === "string" && item.startsWith(schemaPrefix))
                pending.push(item.slice(schemaPrefix.length))
            return item
        })
    for (const { tokens, operation } of found.values()) if (reachableBy(tokens)) collect(operation)
    const seen = new Set()
    while (pending.length) {
        const name = /** @type {string} */ (pending.pop())
        if (seen.has(name) || !Object.hasOwn(schemas, name)) continue
        seen.add(name)
        collect(schemas[name])
    }
    return seen
}

/**
 * Compares two OpenAPI documents by operation and component schema, separating wording-only edits and user-only surface
 * @param {any} before
 * @param {any} after
 */
export function openapiChanges(before, after) {
    const previous = operations(before)
    const current = operations(after)
    const reachable = new Set([...reachableSchemas(before, previous), ...reachableSchemas(after, current)])
    const described = (/** @type {ReturnType<typeof operations>} */ found) =>
        new Map([...found].map(([name, { requirements, operation }]) => [name, { tokens: requirements, ...operation }]))
    const other = [
        ...Object.keys({ ...before, ...after }).filter((key) => !["paths", "components"].includes(key)),
        ...Object.keys({ ...before?.components, ...after?.components })
            .filter((key) => key !== "schemas")
            .map((key) => `components.${key}`),
    ].filter((key) => {
        const read = (/** @type {any} */ spec) => key.split(".").reduce((value, part) => value?.[part], spec)
        return JSON.stringify(read(before)) !== JSON.stringify(read(after))
    })
    return {
        formattingOnly: isDeepStrictEqual(before, after),
        endpoints: compareEntries(
            described(previous),
            described(current),
            (name) => reachableBy(previous.get(name)?.tokens) || reachableBy(current.get(name)?.tokens),
        ),
        schemas: compareEntries(
            new Map(Object.entries(before?.components?.schemas ?? {})),
            new Map(Object.entries(after?.components?.schemas ?? {})),
            (name) => reachable.has(name),
        ),
        other: other.sort(compare),
    }
}

/**
 * @param {string[]} before
 * @param {string[]} after
 */
export function listChanges(before, after) {
    return {
        added: after.filter((name) => !before.includes(name)),
        removed: before.filter((name) => !after.includes(name)),
    }
}

/**
 * Splits gateway documentation into named sections, such as Dispatch events, each running to the next level one, two or
 * three heading
 * @param {string} markdown
 */
export function eventSections(markdown) {
    /** @type {Map<string, string[]>} */
    const sections = new Map()
    /** @type {string[] | undefined} */
    let lines
    for (const line of markdown.split(/\r?\n/)) {
        const match = /^###\s+(?:<span[^>]*><\/span>\s*)?([A-Z][A-Z0-9_]*)\s*$/.exec(line)
        if (match) sections.set(match[1], (lines = []))
        else if (/^#{1,3}\s/.test(line)) lines = undefined
        else lines?.push(line)
    }
    return sections
}

/**
 * Keys each table row by its subsection heading and first cell, so a changed type or description marks that field
 * @param {string[]} lines
 */
function tableRows(lines) {
    /** @type {Map<string, string>} */
    const rows = new Map()
    let table = ""
    let header = true
    for (const line of lines) {
        const heading = /^####\s+(.+?)\s*$/.exec(line)
        if (heading) table = `${heading[1]} > `
        if (!line.startsWith("|")) {
            header = true
            continue
        }
        if (header || /^\|\s*:?-{3,}/.test(line)) {
            header = false
            continue
        }
        const field = (line.split("|")[1] ?? "").replace(/<sup>.*?<\/sup>/g, "").trim()
        rows.set(`${table}${field}`, line.trim())
    }
    return rows
}

/**
 * Compares Dispatch event sections, separating field table changes from edits to their text
 * @param {string} before
 * @param {string} after
 */
export function eventChanges(before, after) {
    const previous = eventSections(before)
    const current = eventSections(after)
    const result = {
        ...listChanges([...previous.keys()], [...current.keys()]),
        /** @type {{ name: string, details: string[] }[]} */
        fields: [],
        /** @type {string[]} */
        textOnly: [],
    }
    for (const [name, lines] of [...current].sort(([a], [b]) => compare(a, b))) {
        const old = previous.get(name)
        if (!old || old.join("\n") === lines.join("\n")) continue
        const oldRows = tableRows(old)
        const rows = tableRows(lines)
        const details = [...new Set([...oldRows.keys(), ...rows.keys()])].flatMap((key) =>
            !oldRows.has(key)
                ? [`+ ${key}`]
                : !rows.has(key)
                  ? [`- ${key}`]
                  : oldRows.get(key) !== rows.get(key)
                    ? [`~ ${key}`]
                    : [],
        )
        if (details.length) result.fields.push({ name, details })
        else result.textOnly.push(name)
    }
    return result
}

/**
 * Compares gateway documentation folders by file and by named section across all files
 * @param {{ path: string, text: string }[]} before
 * @param {{ path: string, text: string }[]} after
 */
export function gatewayChanges(before, after) {
    const names = (/** @type {{ path: string }[]} */ documents) =>
        documents.map(({ path }) => path.split("/").at(-1) ?? path)
    // A level one heading between files ends the previous file's last section
    const joined = (/** @type {{ path: string, text: string }[]} */ documents) =>
        documents.map(({ path, text }) => `# ${path}\n${text}`).join("\n")
    return {
        files: listChanges(names(before), names(after)),
        ...eventChanges(joined(before), joined(after)),
    }
}

/**
 * Reads rate-limit bucket templates that carry resource parameters, such as `channel:read::channel_id`.
 * Limit values are ignored, because the SDK pins only bucket identity and parameters
 * @param {string[]} sources
 */
export function rateLimitBuckets(sources) {
    const buckets = new Set()
    for (const source of sources)
        for (const match of source.matchAll(/\bbucket:\s*(['"`])([^'"`\n]*::[^'"`\n]*)\1/g)) buckets.add(match[2])
    return [...buckets].sort(compare)
}
