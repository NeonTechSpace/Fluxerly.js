// @ts-check
// Unified offline Fluxer contract verifier for the SDK.
// Verifies five fail-closed matrices against Fluxer's pinned source at projects/release/upstream/manifest.json:
// 1. Error codes (api-errors.ts <-> ApiErrorCodes.ts and ValidationErrorCodes.ts)
// 2. Domain constants, bitflags and media proxy contract (fluxer_common/js/fluxer-constants/src/*.ts, GuildOperationsService.ts and fluxer_media_proxy <-> sdk/src/*.ts)
// 3. Gateway protocol and ledger truthfulness (opcode.gleam, core/error.gleam, identify.gleam, GatewayConstants.ts and gateway-docs.json <-> protocol/gateway.ts, dispatch-table.ts, internal/ and gateway-docs-ledger.json)
// 4. OpenAPI bot routes, query parameters and schema fields (openapi.json <-> rest-routes.ts, rest-routes-corrections.json and src/internal/)
// 5. Pin freshness (manifest.json <-> fluxer-pin.ts, fluxer-contract-sources.json, gateway-docs.json, openapi-examples.json and rest-routes.ts)
//
// Offline runs never touch the network. When every pinned file exists in projects/release/.cache/upstream/sha256 with a
// matching SHA-256 digest, the verifier parses those raw files live and cross-checks them against the extracted snapshot
// in fluxer-contract-sources.json. When the gitignored cache is absent (such as in a fresh CI job or after a web cache
// prune), it verifies the live SDK source against the SHA-256-stamped extracted contract in fluxer-contract-sources.json
// unless --require-cache is passed. Pass --sync to download missing or changed pinned files from raw.githubusercontent.com
// (never a Fluxer host) and refresh fluxer-contract-sources.json
import { globSync, readFileSync } from "node:fs"
import { readFile, writeFile } from "node:fs/promises"
import { relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { format, resolveConfig } from "prettier"
import { parseAst } from "vitest/node"
import {
    defaultMaxBytes,
    readLimitedResponse,
    readVerifiedSha256,
    sha256Hex,
    sha256Pattern,
    upstreamCachePath,
    writeVerifiedSha256,
} from "../../release/upstream-cache.js"
import { operationParameters } from "../../release/upstream/openapi.js"

const sdkRoot = fileURLToPath(new URL("../", import.meta.url))
const defaultManifestPath = fileURLToPath(new URL("../../release/upstream/manifest.json", import.meta.url))
const defaultSourcesPath = fileURLToPath(
    new URL("../tests/contract/fixtures/fluxer-contract-sources.json", import.meta.url),
)
const defaultExclusionsPath = fileURLToPath(
    new URL("../tests/contract/fixtures/parity-exclusions.json", import.meta.url),
)
const defaultCorrectionsPath = fileURLToPath(new URL("./rest-routes-corrections.json", import.meta.url))
const defaultGatewayDocsPath = fileURLToPath(new URL("../tests/contract/fixtures/gateway-docs.json", import.meta.url))
const defaultGatewayLedgerPath = fileURLToPath(
    new URL("../tests/contract/fixtures/gateway-docs-ledger.json", import.meta.url),
)
const defaultOpenApiExamplesPath = fileURLToPath(
    new URL("../tests/contract/fixtures/openapi-examples.json", import.meta.url),
)

const httpMethods = ["get", "put", "post", "patch", "delete", "options", "head", "trace"]
const upperMethods = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"])
const compare = (/** @type {string} */ a, /** @type {string} */ b) => (a < b ? -1 : a > b ? 1 : 0)
const sorted = (/** @type {Iterable<string>} */ values) => [...new Set(values)].sort(compare)

/** Ordered list of pinned Fluxer TS, Gleam and Rust contract source files */
export const pinnedContractFiles = Object.freeze([
    { key: "apiErrorCodes", path: "fluxer_common/js/fluxer-constants/src/ApiErrorCodes.ts" },
    { key: "validationErrorCodes", path: "fluxer_common/js/fluxer-constants/src/ValidationErrorCodes.ts" },
    { key: "channelConstants", path: "fluxer_common/js/fluxer-constants/src/ChannelConstants.ts" },
    { key: "guildConstants", path: "fluxer_common/js/fluxer-constants/src/GuildConstants.ts" },
    { key: "threadConstants", path: "fluxer_common/js/fluxer-constants/src/ThreadConstants.ts" },
    { key: "threadPermissionUtils", path: "fluxer_common/js/fluxer-constants/src/ThreadPermissionUtils.ts" },
    { key: "connectionConstants", path: "fluxer_common/js/fluxer-constants/src/ConnectionConstants.ts" },
    { key: "userConstants", path: "fluxer_common/js/fluxer-constants/src/UserConstants.ts" },
    { key: "auditLogActionType", path: "fluxer_common/js/fluxer-constants/src/AuditLogActionType.ts" },
    { key: "gatewayConstants", path: "fluxer_common/js/fluxer-constants/src/GatewayConstants.ts" },
    { key: "stageConstants", path: "fluxer_common/js/fluxer-constants/src/StageConstants.ts" },
    { key: "discoveryConstants", path: "fluxer_common/js/fluxer-constants/src/DiscoveryConstants.ts" },
    { key: "oauth2Constants", path: "fluxer_common/js/fluxer-constants/src/OAuth2Constants.ts" },
    { key: "notificationConstants", path: "fluxer_common/js/fluxer-constants/src/NotificationConstants.ts" },
    { key: "guildOperationsService", path: "fluxer_api/src/api/guild/services/data/GuildOperationsService.ts" },
    { key: "gatewayOpcode", path: "fluxer_gateway/src/fluxer_gateway/gateway/opcode.gleam" },
    { key: "gatewayError", path: "fluxer_gateway/src/fluxer_gateway/core/error.gleam" },
    { key: "gatewayIdentify", path: "fluxer_gateway/src/fluxer_gateway/gateway/identify.gleam" },
    { key: "mediaAssetPath", path: "fluxer_media_proxy/src/server/asset_path.rs" },
    { key: "mediaTransformParameters", path: "fluxer_media_proxy/src/server/transform/parameters.rs" },
    { key: "mediaImageQuality", path: "fluxer_media_proxy/src/image_quality.rs" },
])

/** Core OpenAPI response schemas checked for both rest-routes.ts parity and internal SDK decoder coverage */
const coreOpenApiSchemas = [
    "ChannelResponse",
    "GuildResponse",
    "GuildMemberResponse",
    "GuildRoleResponse",
    "MessageResponseSchema",
    "UserPartialResponse",
    "WebhookResponse",
    "StageInstanceResponse",
    "GuildAuditLogEntryResponse",
    "GuildEmojiResponse",
    "GuildStickerResponse",
    "SoundboardSoundResponse",
    "ThreadMemberResponse",
    "ThreadMetadataResponse",
    "WellKnownFluxerResponse",
    "DiscoveryStatusResponse",
    "GuildBanResponse",
    "GuildVanityURLResponse",
    "GuildInviteResponse",
]

/** Normalize an HTTP route template to METHOD /path/{}/... */
export const routeKey = (/** @type {string} */ method, /** @type {string} */ path) =>
    `${method.toUpperCase()} ${path.replace(/\{[^}]+\}/g, "{}")}`

const encodePath = (/** @type {string} */ path) => path.split("/").map(encodeURIComponent).join("/")

/**
 * Download one pinned file from raw.githubusercontent.com with a strict byte cap and no redirects.
 * Only called when --sync is explicitly passed, never during offline verification
 * @param {string} repository
 * @param {string} commit
 * @param {string} path
 */
async function fetchGithubRaw(repository, commit, path) {
    const url = `https://raw.githubusercontent.com/${repository}/${commit}/${encodePath(path)}`
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(30_000) })
    if (!response.ok) {
        await response.body?.cancel()
        throw new Error(`Failed to fetch ${path} at ${commit}: HTTP ${response.status}`)
    }
    return readLimitedResponse(response, defaultMaxBytes)
}

/** @param {any} node */
function unwrap(node) {
    let current = node
    while (
        current &&
        (current.type === "TSAsExpression" ||
            current.type === "TSSatisfiesExpression" ||
            current.type === "TSTypeAssertion" ||
            current.type === "ParenthesizedExpression" ||
            current.type === "TSNonNullExpression")
    ) {
        current = current.expression
    }
    return current
}

/** @param {any} node */
function keyName(node) {
    if (!node) return undefined
    if (node.type === "Identifier") return node.name
    if (node.type === "Literal" && (typeof node.value === "string" || typeof node.value === "number"))
        return String(node.value)
    return undefined
}

/** Evaluate a binary arithmetic or bitwise expression on matching bigint or number operands */
function evalBinaryExpr(/** @type {string} */ operator, /** @type {any} */ left, /** @type {any} */ right) {
    if (typeof left === "bigint" && typeof right === "bigint") {
        switch (operator) {
            case "<<":
                return left << right
            case "|":
                return left | right
            case "&":
                return left & right
            case "+":
                return left + right
            case "-":
                return left - right
            default:
                return undefined
        }
    }
    if (typeof left === "number" && typeof right === "number") {
        switch (operator) {
            case "<<":
                return left << right
            case "|":
                return left | right
            case "&":
                return left & right
            case "+":
                return left + right
            case "-":
                return left - right
            case "*":
                return left * right
            default:
                return undefined
        }
    }
    return undefined
}

/** Evaluate Identifier, MemberExpression or Number(...) constant reference */
function evalRefOrNumberCall(/** @type {any} */ node, /** @type {Record<string, any>} */ env) {
    if (node.type === "CallExpression" && node.callee?.type === "Identifier" && node.callee.name === "Number") {
        const arg = evalConstExpr(node.arguments?.[0], env)
        return typeof arg === "bigint" || typeof arg === "number" ? Number(arg) : undefined
    }
    if (node.type === "Identifier") return Object.hasOwn(env, node.name) ? env[node.name] : undefined
    if (node.type === "MemberExpression" && !node.computed && node.object?.type === "Identifier") {
        const obj = env[node.object.name]
        return obj && typeof obj === "object" && Object.hasOwn(obj, node.property.name)
            ? obj[node.property.name]
            : undefined
    }
    return undefined
}

/**
 * Evaluate a constant TypeScript expression (numbers, bigints, strings, bitwise shifts and local references)
 * @param {any} raw
 * @param {Record<string, any>} env
 * @returns {any}
 */
function evalConstExpr(raw, env) {
    const node = unwrap(raw)
    if (!node) return undefined
    if (node.type === "Literal") return "bigint" in node && node.bigint !== undefined ? BigInt(node.bigint) : node.value
    if (node.type === "TemplateLiteral" && node.expressions.length === 0 && node.quasis.length === 1)
        return node.quasis[0]?.value?.cooked ?? node.quasis[0]?.value?.raw
    if (node.type === "UnaryExpression") {
        const inner = evalConstExpr(node.argument, env)
        if (node.operator === "-" && (typeof inner === "number" || typeof inner === "bigint")) return -inner
        return node.operator === "+" && typeof inner === "number" ? +inner : undefined
    }
    if (node.type === "BinaryExpression") {
        return evalBinaryExpr(node.operator, evalConstExpr(node.left, env), evalConstExpr(node.right, env))
    }
    return evalRefOrNumberCall(node, env)
}

/** Extract enum member values from a TSEnumDeclaration */
function parseTsEnum(/** @type {any} */ decl, /** @type {Record<string, any>} */ env) {
    /** @type {Record<string, any>} */
    const out = {}
    let nextNumber = 0
    for (const member of decl.body?.members ?? decl.members ?? []) {
        const name = keyName(member.id)
        if (!name) continue
        const value = member.initializer ? evalConstExpr(member.initializer, env) : nextNumber
        if (typeof value === "number") nextNumber = value + 1
        out[name] = value
    }
    return out
}

/** Unwrap Object.freeze(...) around a constant object literal */
function unwrapFrozen(/** @type {any} */ raw) {
    const init = unwrap(raw)
    if (
        init?.type === "CallExpression" &&
        init.callee?.type === "MemberExpression" &&
        init.callee.object?.name === "Object" &&
        init.callee.property?.name === "freeze" &&
        init.arguments.length === 1
    ) {
        return unwrap(init.arguments[0])
    }
    return init
}

/** Evaluate a single constant VariableDeclarator initializer */
function parseTsConstInit(/** @type {any} */ rawInit, /** @type {Record<string, any>} */ env) {
    const init = unwrapFrozen(rawInit)
    if (init?.type === "ObjectExpression") {
        /** @type {Record<string, any>} */
        const obj = {}
        for (const prop of init.properties) {
            if (prop.type !== "Property" || prop.computed) continue
            const key = keyName(prop.key)
            if (!key) continue
            const value = evalConstExpr(prop.value, env)
            obj[key] = value !== undefined ? value : "__COMPLEX__"
        }
        return obj
    }
    if (init?.type === "ArrayExpression") return init.elements.map((/** @type {any} */ el) => evalConstExpr(el, env))
    if (
        init?.type === "NewExpression" &&
        init.callee?.type === "Identifier" &&
        init.callee.name === "Set" &&
        init.arguments?.[0]?.type === "ArrayExpression"
    ) {
        return init.arguments[0].elements.map((/** @type {any} */ el) => evalConstExpr(el, env))
    }
    return evalConstExpr(init, env)
}

/**
 * Extract top-level constant objects, arrays, sets, enums, scalars and string-literal type unions from TypeScript source
 * @param {string} source
 */
function parseTsConstants(source) {
    const ast = parseAst(source, { lang: "ts" })
    /** @type {Record<string, any>} */
    const values = {}
    /** @type {Record<string, string[]>} */
    const stringUnions = {}
    for (const stmt of ast.body) {
        const decl = stmt.type === "ExportNamedDeclaration" ? stmt.declaration : stmt
        if (!decl) continue
        if (decl.type === "TSTypeAliasDeclaration" && decl.id?.type === "Identifier") {
            const items = collectStringLiteralUnion(decl.typeAnnotation)
            if (items) stringUnions[decl.id.name] = items
        } else if (decl.type === "TSEnumDeclaration" && decl.id?.type === "Identifier") {
            values[decl.id.name] = parseTsEnum(decl, values)
        } else if (decl.type === "VariableDeclaration") {
            for (const item of decl.declarations) {
                if (item.id?.type !== "Identifier") continue
                const evaluated = parseTsConstInit(item.init, values)
                if (evaluated !== undefined) values[item.id.name] = evaluated
            }
        }
    }
    return { values, stringUnions }
}

/** @param {any} node @returns {string[] | undefined} */
function collectStringLiteralUnion(node) {
    if (!node) return undefined
    if (node.type === "TSLiteralType" && node.literal?.type === "Literal" && typeof node.literal.value === "string")
        return [node.literal.value]
    if (node.type === "TSUnionType") {
        /** @type {string[]} */
        const out = []
        for (const member of node.types) {
            const sub = collectStringLiteralUnion(member)
            if (!sub) return undefined
            out.push(...sub)
        }
        return out
    }
    return undefined
}

/** Serialize constant map values cleanly to JSON-safe strings (preserving bigints as decimal strings) */
function serializeMap(/** @type {Record<string, any>} */ map) {
    /** @type {Record<string, string | number>} */
    const out = {}
    for (const [key, value] of Object.entries(map ?? {})) {
        if (typeof value === "bigint") out[key] = value.toString()
        else if (typeof value === "number" || typeof value === "string") out[key] = value
    }
    return out
}

/** Parse a Gleam integer or hex literal */
function parseGleamInt(/** @type {string} */ raw) {
    const cleaned = raw.replaceAll("_", "")
    const value = cleaned.startsWith("0x") ? Number.parseInt(cleaned.slice(2), 16) : Number.parseInt(cleaned, 10)
    if (!Number.isSafeInteger(value)) throw new Error(`Invalid Gleam integer literal: ${raw}`)
    return value
}

/** Parse opcodes from fluxer_gateway/src/fluxer_gateway/gateway/opcode.gleam */
function parseGleamOpcodes(/** @type {string} */ source) {
    const typeMatch = source.match(/pub type Opcode\s*\{([\s\S]*?)\n\}/)
    const fromIntMatch = source.match(/pub fn from_int\([^)]*\)\s*->\s*Opcode\s*\{([\s\S]*?)\n\}/)
    if (!typeMatch || !fromIntMatch) throw new Error("Failed to parse opcode.gleam")
    const variants = [...typeMatch[1].matchAll(/^\s*([A-Za-z0-9_]+)\s*$/gm)]
        .map((match) => match[1])
        .filter((variant) => variant !== "Unknown")
    /** @type {Record<string, string>} */
    const byCode = {}
    for (const match of fromIntMatch[1].matchAll(/^\s*(\d+)\s*->\s*([A-Za-z0-9_]+)\s*$/gm)) {
        byCode[match[1]] = match[2]
    }
    const mappedVariants = Object.values(byCode).sort(compare)
    if (mappedVariants.join(",") !== [...variants].sort(compare).join(",")) {
        throw new Error("opcode.gleam type variants disagree with from_int cases")
    }
    return byCode
}

/** Parse close codes from fluxer_gateway/src/fluxer_gateway/core/error.gleam */
function parseGleamCloseCodes(/** @type {string} */ source) {
    const match = source.match(/pub fn close_code_to_int\([^)]*\)\s*->\s*Int\s*\{([\s\S]*?)\n\}/)
    if (!match) throw new Error("Failed to parse close_code_to_int in error.gleam")
    /** @type {Record<string, number>} */
    const codes = {}
    for (const entry of match[1].matchAll(/^\s*([A-Za-z0-9_]+)\s*->\s*(\d+)\s*$/gm)) {
        codes[entry[1]] = Number.parseInt(entry[2], 10)
    }
    return codes
}

/** Parse identify constants from fluxer_gateway/src/fluxer_gateway/gateway/identify.gleam */
function parseGleamIdentify(/** @type {string} */ source) {
    /** @type {Record<string, number>} */
    const consts = {}
    for (const match of source.matchAll(/^\s*(?:pub\s+)?const\s+([a-z0-9_]+)\s*=\s*(0x[0-9a-fA-F_]+|[0-9_]+)\s*$/gm)) {
        consts[match[1]] = parseGleamInt(match[2])
    }
    return consts
}

/** Parse standard, guild-member and simple CDN prefixes from fluxer_media_proxy/src/server/asset_path.rs */
function parseMediaAssetPaths(/** @type {string} */ source) {
    const standardBlock = source.match(
        /fn parse_standard_asset_path[\s\S]*?let kind = match prefix \{([\s\S]*?)\n\s*\};/,
    )
    const memberBlock = source.match(
        /fn parse_guild_member_asset_path[\s\S]*?let kind = match prefix \{([\s\S]*?)\n\s*\};/,
    )
    const simpleBlock = source.match(
        /fn parse_simple_asset_path[\s\S]*?let expected_prefix = match kind \{([\s\S]*?)\n\s*\};/,
    )
    if (!standardBlock || !memberBlock || !simpleBlock) throw new Error("Failed to parse asset_path.rs")
    const extractQuoted = (/** @type {string} */ block) =>
        sorted([...block.matchAll(/"([a-z0-9-]+)"/g)].map((match) => match[1]))
    return {
        standardPrefixes: extractQuoted(standardBlock[1]),
        guildMemberPrefixes: extractQuoted(memberBlock[1]),
        simplePrefixes: extractQuoted(simpleBlock[1]),
    }
}

/** Parse ImageQuality variants and wire strings from fluxer_media_proxy/src/image_quality.rs */
function parseMediaImageQuality(/** @type {string} */ source) {
    const block = source.match(/fn cache_serialization[\s\S]*?match self \{([\s\S]*?)\n\s*\}/)
    if (!block) throw new Error("Failed to parse image_quality.rs")
    return sorted([...block[1].matchAll(/=>\s*"([a-z0-9_-]+)"/g)].map((match) => match[1]))
}

/** Parse validated transform query parameter names from fluxer_media_proxy/src/server/transform/parameters.rs */
function parseMediaTransformParams(/** @type {string} */ source) {
    const names = new Set()
    for (const match of source.matchAll(/params\.get\("([a-z0-9_]+)"\)/g)) names.add(match[1])
    for (const match of source.matchAll(/parse_optional_dimension_param\(\s*params,\s*"([a-z0-9_]+)"/g))
        names.add(match[1])
    for (const match of source.matchAll(/bool_param\(\s*params,\s*"([a-z0-9_]+)"/g)) names.add(match[1])
    if (source.includes("animated_param(params")) names.add("animated")
    if (source.includes("explicit_output_format(params")) names.add("format")
    if (source.includes("parse_effort(params")) names.add("effort")
    return sorted(names)
}

/** Extract compact OpenAPI bot routes, OAuth routes and schema field inventories from openapi.json */
export function extractOpenApiContract(/** @type {any} */ spec, /** @type {any} */ corrections) {
    const trackedPublic = new Set(
        (corrections.routes ?? []).map((/** @type {{ route: string }} */ item) => {
            const [method, ...rest] = item.route.split(" ")
            return routeKey(method, rest.join(" "))
        }),
    )
    /** @type {Record<string, { method: string, path: string, tokens: string[], query: string[] }>} */
    const botRoutes = {}
    /** @type {Record<string, { method: string, path: string, tokens: string[], query: string[] }>} */
    const oauthRoutes = {}
    for (const [path, item] of Object.entries(spec?.paths ?? {})) {
        for (const method of httpMethods) {
            const operation = item?.[method]
            if (!operation) continue
            const security = operation.security ?? spec.security ?? []
            const tokens = sorted(security.flatMap((/** @type {Record<string, unknown>} */ req) => Object.keys(req)))
            const key = routeKey(method, path)
            const query = sorted(
                operationParameters(item, operation)
                    .filter((param) => param?.in === "query" && typeof param.name === "string")
                    .map((param) => param.name),
            )
            const entry = { method: method.toUpperCase(), path, tokens, query }
            if (tokens.includes("botToken") || trackedPublic.has(key)) botRoutes[key] = entry
            if (tokens.includes("oauth2Token") || tokens.includes("bearerToken")) oauthRoutes[key] = entry
        }
    }
    /** @type {Record<string, string[]>} */
    const schemas = {}
    for (const [name, schema] of Object.entries(spec?.components?.schemas ?? {})) {
        if (schema && typeof schema === "object" && schema.properties && typeof schema.properties === "object") {
            schemas[name] = sorted(Object.keys(schema.properties))
        }
    }
    // A changed array limit leaves the route and every field name unchanged. Keep both
    // boundaries in the offline fixture so the public clients can exercise them too.
    const recipients = spec.components?.schemas?.CreatePrivateChannelRequest?.properties?.recipients
    const minItems = recipients?.minItems ?? 0
    const maxItems = recipients?.maxItems
    if (
        recipients?.type !== "array" ||
        !Number.isSafeInteger(minItems) ||
        minItems < 0 ||
        !Number.isSafeInteger(maxItems) ||
        maxItems < minItems
    ) {
        throw new Error("Cannot verify the pinned CreatePrivateChannelRequest.recipients limits")
    }
    return {
        groupDmRecipients: { minItems, maxItems },
        botRoutes: Object.fromEntries(Object.entries(botRoutes).sort(([a], [b]) => compare(a, b))),
        oauthRoutes: Object.fromEntries(Object.entries(oauthRoutes).sort(([a], [b]) => compare(a, b))),
        schemas: Object.fromEntries(Object.entries(schemas).sort(([a], [b]) => compare(a, b))),
    }
}

/** Extract the complete upstream contract from raw pinned source texts + parsed OpenAPI document */
function extractUpstreamContract(
    /** @type {Record<string, string>} */ files,
    /** @type {any} */ openapi,
    /** @type {any} */ corrections,
) {
    const apiErrors = parseTsConstants(files.apiErrorCodes).values.APIErrorCodes
    const validationErrors = parseTsConstants(files.validationErrorCodes).values.ValidationErrorCodes
    const channel = parseTsConstants(files.channelConstants).values
    const guild = parseTsConstants(files.guildConstants).values
    const thread = parseTsConstants(files.threadConstants).values
    const threadPerms = parseTsConstants(files.threadPermissionUtils).values
    const connection = parseTsConstants(files.connectionConstants).values
    const user = parseTsConstants(files.userConstants).values
    const audit = parseTsConstants(files.auditLogActionType).values
    const gatewayConst = parseTsConstants(files.gatewayConstants).values
    const stage = parseTsConstants(files.stageConstants).values
    const discovery = parseTsConstants(files.discoveryConstants).values
    const oauth2 = parseTsConstants(files.oauth2Constants).values
    const notification = parseTsConstants(files.notificationConstants).values

    const toggleMatch = files.guildOperationsService.match(
        /const USER_TOGGLEABLE_GUILD_FEATURES[^=]*=\s*new Set\(\[([\s\S]*?)\]\)/,
    )
    if (!toggleMatch) throw new Error("Failed to parse USER_TOGGLEABLE_GUILD_FEATURES in GuildOperationsService.ts")
    const toggleableGuildFeatures = sorted(
        toggleMatch[1]
            .split(",")
            .map((entry) => entry.trim())
            .filter(Boolean)
            .map((entry) => {
                const match = entry.match(/^GuildFeatures\.([A-Z_]+)$/)
                if (!match) throw new Error(`Unexpected USER_TOGGLEABLE_GUILD_FEATURES entry: ${entry}`)
                return String(guild.GuildFeatures[match[1]])
            }),
    )

    const mergedPermissions = { ...channel.Permissions, ...threadPerms.ThreadPermissionFlags }
    const mergedMessageFlags = { ...channel.MessageFlags, ...thread.ServerMessageFlags }

    return {
        apiErrorCodes: sorted(Object.values(apiErrors).map(String)),
        validationErrorCodes: sorted(Object.values(validationErrors).map(String)),
        constants: {
            Permissions: serializeMap(mergedPermissions),
            ChannelTypes: serializeMap(channel.ChannelTypes),
            ChannelFlags: serializeMap(thread.ChannelFlags),
            ThreadAutoArchiveDurations: [...thread.THREAD_AUTO_ARCHIVE_DURATIONS].map(Number).sort((a, b) => a - b),
            ForumSortOrderTypes: serializeMap(thread.ForumSortOrderTypes),
            ForumLayoutTypes: serializeMap(thread.ForumLayoutTypes),
            MessageTypes: serializeMap(channel.MessageTypes),
            MessageFlags: serializeMap(mergedMessageFlags),
            WebhookTypes: serializeMap(channel.WebhookTypes),
            AuditLogActionType: serializeMap(audit.AuditLogActionType),
            UserFlags: serializeMap(user.UserFlags),
            PublicUserFlags: serializeMap(user.PublicUserFlags),
            GuildFeatures: serializeMap(guild.GuildFeatures),
            ToggleableGuildFeatures: toggleableGuildFeatures,
            StageInstancePrivacyLevel: serializeMap(stage.StageInstancePrivacyLevel),
            GuildVerificationLevel: serializeMap(guild.GuildVerificationLevel),
            GuildMFALevel: serializeMap(guild.GuildMFALevel),
            GuildNSFWLevel: serializeMap(guild.GuildNSFWLevel),
            GuildExplicitContentFilterTypes: serializeMap(guild.GuildExplicitContentFilterTypes),
            ContentWarningLevel: serializeMap(guild.ContentWarningLevel),
            GuildSplashCardAlignment: serializeMap(guild.GuildSplashCardAlignment),
            SystemChannelFlags: serializeMap(guild.SystemChannelFlags),
            GuildOperations: serializeMap(guild.GuildOperations),
            GuildMemberProfileFlags: serializeMap(guild.GuildMemberProfileFlags),
            MessageNotifications: serializeMap(notification.MessageNotifications),
            MentionReplyPreferences: serializeMap(user.MentionReplyPreferences),
            JoinSourceTypes: serializeMap(guild.JoinSourceTypes),
            DiscoveryCategories: serializeMap(discovery.DiscoveryCategories),
            OAuth2Scopes: sorted((oauth2.OAuth2Scopes ?? []).map(String)),
            ConnectionTypes: serializeMap(connection.ConnectionTypes),
            ConnectionVisibilityFlags: serializeMap(connection.ConnectionVisibilityFlags),
        },
        gateway: {
            gleamOpcodes: parseGleamOpcodes(files.gatewayOpcode),
            gleamCloseCodes: parseGleamCloseCodes(files.gatewayError),
            gleamIdentify: parseGleamIdentify(files.gatewayIdentify),
            tsOpcodes: serializeMap(gatewayConst.GatewayOpcodes),
            tsCloseCodes: serializeMap(gatewayConst.GatewayCloseCodes),
            tsIdentifyFlags: serializeMap(gatewayConst.GatewayIdentifyFlags),
            tsErrorCodes: sorted(Object.values(gatewayConst.GatewayErrorCodes).map(String)),
        },
        mediaProxy: {
            ...parseMediaAssetPaths(files.mediaAssetPath),
            imageQualities: parseMediaImageQuality(files.mediaImageQuality),
            transformParams: parseMediaTransformParams(files.mediaTransformParameters),
        },
        openapi: extractOpenApiContract(openapi, corrections),
    }
}

/**
 * Load the pinned Fluxer contract offline.
 * Uses raw SHA-256-verified files from projects/release/.cache/upstream/sha256 whenever present (and asserts they match
 * the extracted snapshot in fluxer-contract-sources.json). Falls back to the pinned snapshot when the cache directory is
 * absent unless requireCache is true. Never contacts the network
 * @param {{ cacheDir?: string, requireCache?: boolean, sourcesPath?: string, correctionsPath?: string }} [options]
 */
export async function loadPinnedContract({
    cacheDir = upstreamCachePath,
    requireCache = false,
    sourcesPath = defaultSourcesPath,
    correctionsPath = defaultCorrectionsPath,
} = {}) {
    const sources = JSON.parse(await readFile(sourcesPath, "utf8"))
    const corrections = JSON.parse(await readFile(correctionsPath, "utf8"))
    /** @type {string[]} */
    const missing = []
    /** @type {string[]} */
    const corrupted = []
    /** @type {Record<string, string>} */
    const rawFiles = {}

    for (const entry of sources.files ?? []) {
        const result = await readVerifiedSha256(cacheDir, entry.sha256)
        if (result.corrupted) corrupted.push(`${entry.path} (${entry.sha256})`)
        else if (!result.bytes) missing.push(entry.path)
        else rawFiles[entry.key] = result.bytes.toString("utf8")
    }
    const openApiResult = await readVerifiedSha256(cacheDir, sources.openapi.sha256)
    if (openApiResult.corrupted) corrupted.push(`${sources.openapi.path} (${sources.openapi.sha256})`)
    else if (!openApiResult.bytes) missing.push(sources.openapi.path)

    if (corrupted.length > 0) {
        throw new Error(
            `Corrupted cached Fluxer contract files: ${corrupted.join(", ")}. Re-seed with node projects/sdk/scripts/fluxer-parity.mjs --sync`,
        )
    }

    if (missing.length === 0 && openApiResult.bytes) {
        const liveExtracted = extractUpstreamContract(
            rawFiles,
            JSON.parse(openApiResult.bytes.toString("utf8")),
            corrections,
        )
        const snapshotMatches = JSON.stringify(liveExtracted) === JSON.stringify(sources.extracted)
        if (!snapshotMatches) {
            throw new Error(
                "Extracted contract snapshot in fluxer-contract-sources.json disagrees with cached raw upstream files: Run node projects/sdk/scripts/fluxer-parity.mjs --sync",
            )
        }
        return { mode: "live-cache", sources, contract: liveExtracted, missingCacheFiles: [] }
    }

    if (requireCache) {
        throw new Error(
            `Missing ${missing.length} cached Fluxer contract files (${missing.slice(0, 4).join(", ")}${missing.length > 4 ? ", ..." : ""}): Run node projects/sdk/scripts/fluxer-parity.mjs --sync`,
        )
    }
    if (!sources.extracted) {
        throw new Error(
            "fluxer-contract-sources.json has no extracted contract snapshot and cached upstream files are absent: Run node projects/sdk/scripts/fluxer-parity.mjs --sync",
        )
    }
    return { mode: "pinned-snapshot", sources, contract: sources.extracted, missingCacheFiles: missing }
}

/**
 * Download missing or changed pinned Fluxer contract files from raw.githubusercontent.com at manifest.json's commit,
 * store them by SHA-256 in projects/release/.cache/upstream/sha256 and write fluxer-contract-sources.json
 * @param {{ cacheDir?: string, fetchFile?: (repository: string, commit: string, path: string) => Promise<Buffer>, manifestPath?: string, sourcesPath?: string, correctionsPath?: string }} [options]
 */
export async function syncFluxerContractSources({
    cacheDir = upstreamCachePath,
    fetchFile = fetchGithubRaw,
    manifestPath = defaultManifestPath,
    sourcesPath = defaultSourcesPath,
    correctionsPath = defaultCorrectionsPath,
} = {}) {
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"))
    const corrections = JSON.parse(await readFile(correctionsPath, "utf8"))
    let existing = undefined
    try {
        existing = JSON.parse(await readFile(sourcesPath, "utf8"))
    } catch (error) {
        // allow-silent: initial sync creates fluxer-contract-sources.json when it does not exist yet
        if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error
    }
    const existingByPath = new Map(
        existing?.commit === manifest.commit
            ? (existing.files ?? []).map((/** @type {any} */ entry) => [entry.path, entry.sha256])
            : [],
    )

    /** @type {string[]} */
    const downloaded = []
    /** @type {Record<string, string>} */
    const rawFiles = {}
    /** @type {{ key: string, path: string, sha256: string }[]} */
    const fileEntries = []

    const ensureFile = async (/** @type {string} */ path, /** @type {string | undefined} */ knownSha) => {
        if (knownSha && sha256Pattern.test(knownSha)) {
            const cached = await readVerifiedSha256(cacheDir, knownSha)
            if (cached.bytes) return { bytes: cached.bytes, sha256: knownSha }
        }
        const bytes = await fetchFile(manifest.repository, manifest.commit, path)
        const digest = sha256Hex(bytes)
        if (knownSha && knownSha !== digest) {
            throw new Error(`Fetched ${path} at ${manifest.commit} hashed to ${digest}, expected ${knownSha}`)
        }
        await writeVerifiedSha256(cacheDir, digest, bytes)
        downloaded.push(path)
        return { bytes, sha256: digest }
    }

    const openApiData = await ensureFile(manifest.files.openapi.path, manifest.files.openapi.sha256)
    for (const { key, path } of pinnedContractFiles) {
        const result = await ensureFile(path, existingByPath.get(path))
        rawFiles[key] = result.bytes.toString("utf8")
        fileEntries.push({ key, path, sha256: result.sha256 })
    }

    const extracted = extractUpstreamContract(rawFiles, JSON.parse(openApiData.bytes.toString("utf8")), corrections)
    const document = {
        repository: manifest.repository,
        commit: manifest.commit,
        openapi: {
            path: manifest.files.openapi.path,
            sha256: openApiData.sha256,
        },
        files: fileEntries,
        extracted,
    }
    const prettierConfig = (await resolveConfig(sourcesPath)) ?? {}
    const formatted = await format(JSON.stringify(document, null, 4) + "\n", {
        ...prettierConfig,
        filepath: sourcesPath,
    })
    await writeFile(sourcesPath, formatted, "utf8")
    return {
        commit: manifest.commit,
        fileCount: fileEntries.length + 1,
        downloaded,
    }
}

/** Format a Map or Record of constant entries by value string -> list of names */
function invertByValue(/** @type {Record<string, string | number | bigint>} */ record) {
    /** @type {Map<string, string[]>} */
    const byValue = new Map()
    for (const [name, value] of Object.entries(record)) {
        const key = String(value)
        const list = byValue.get(key)
        if (list) list.push(name)
        else byValue.set(key, [name])
    }
    return byValue
}

// A set of values cannot detect swapped meanings, such as retrying an authentication failure.
// Normalize spelling only. The three exceptional close code names are reviewed against error.gleam
function verifyNamedValues(
    /** @type {string} */ group,
    /** @type {Record<string, string | number>} */ upstream,
    /** @type {Record<string, string | number | bigint>} */ sdk,
    /** @type {string[]} */ errors,
) {
    const normalize = (/** @type {string} */ name) => name.replaceAll("_", "").toLowerCase()
    const byName = new Map(Object.entries(sdk).map(([name, value]) => [normalize(name), String(value)]))
    for (const [name, value] of Object.entries(upstream)) {
        let key = normalize(name)
        if (group === "GatewayCloseCodes") {
            if (key === "invalidseq") key = "invalidsequence"
            if (key === "closeunknownerror" || key === "closeratelimited") key = key.slice(5)
        }
        const actual = byName.get(key)
        if (actual !== String(value))
            errors.push(`${group}.${name} mismatch: SDK=${actual ?? "missing"} expected=${value}`)
    }
}

/** Merge plannedParity and intentionalExclusions dictionaries for one section, catching duplicate keys */
function sectionExclusions(/** @type {any} */ exclusions, /** @type {string} */ section) {
    const planned = exclusions?.plannedParity?.[section] ?? {}
    const intentional = exclusions?.intentionalExclusions?.[section] ?? {}
    /** @type {string[]} */
    const duplicates = []
    for (const key of Object.keys(planned)) {
        if (Object.hasOwn(intentional, key)) duplicates.push(key)
    }
    return {
        planned,
        intentional,
        all: new Set([...Object.keys(planned), ...Object.keys(intentional)]),
        duplicates,
    }
}

/** Matrix 1: Verify api-errors.ts against pinned ApiErrorCodes.ts and ValidationErrorCodes.ts */
function verifyErrorCodesMatrix(/** @type {any} */ contract, /** @type {any} */ exclusions) {
    const sdkErrorsSource = readFileSync(resolve(sdkRoot, "src/api-errors.ts"), "utf8")
    const parsed = parseTsConstants(sdkErrorsSource)
    const sdkApiKeys = sorted(Object.keys(parsed.values.apiErrorMappings ?? {}))
    const sdkValKeys = sorted(Object.keys(parsed.values.validationErrorMappings ?? {}))
    const sdkApiUnion = sorted(parsed.stringUnions.ApiProviderCode ?? [])
    const sdkValUnion = sorted(parsed.stringUnions.ApiValidationCode ?? [])

    const upstreamApiSet = new Set(contract.apiErrorCodes)
    const upstreamValSet = new Set(contract.validationErrorCodes)
    const sdkApiSet = new Set(sdkApiKeys)

    const unmappedExcl = sectionExclusions(exclusions, "apiErrorCodes")
    const staleApiExcl = sectionExclusions(exclusions, "staleApiErrorCodes")
    const staleValExcl = sectionExclusions(exclusions, "staleValidationErrorCodes")

    /** @type {string[]} */
    const errors = []
    for (const dup of [...unmappedExcl.duplicates, ...staleApiExcl.duplicates, ...staleValExcl.duplicates]) {
        errors.push(`Duplicate exclusion in plannedParity and intentionalExclusions: ${dup}`)
    }

    if (sdkApiKeys.join(",") !== sdkApiUnion.join(",")) {
        errors.push("ApiProviderCode union in src/api-errors.ts does not match apiErrorMappings keys")
    }
    if (sdkValKeys.join(",") !== sdkValUnion.join(",")) {
        errors.push("ApiValidationCode union in src/api-errors.ts does not match validationErrorMappings keys")
    }

    // Check stale SDK apiErrorMappings
    const staleApi = sdkApiKeys.filter((code) => !upstreamApiSet.has(code))
    for (const code of staleApi) {
        if (!staleApiExcl.all.has(code))
            errors.push(`Stale SDK apiErrorMappings code not in upstream ApiErrorCodes.ts: ${code}`)
    }
    for (const code of staleApiExcl.all) {
        if (!staleApi.includes(code))
            errors.push(`Stale exclusion in staleApiErrorCodes (no longer stale in SDK): ${code}`)
    }

    // Check stale SDK validationErrorMappings
    const staleVal = sdkValKeys.filter((code) => !upstreamValSet.has(code))
    for (const code of staleVal) {
        if (!staleValExcl.all.has(code))
            errors.push(`Stale SDK validationErrorMappings code not in upstream ValidationErrorCodes.ts: ${code}`)
    }
    for (const code of staleValExcl.all) {
        if (!staleVal.includes(code))
            errors.push(`Stale exclusion in staleValidationErrorCodes (no longer stale in SDK): ${code}`)
    }

    // Check unmapped upstream APIErrorCodes
    for (const code of contract.apiErrorCodes) {
        if (!sdkApiSet.has(code) && !unmappedExcl.all.has(code)) {
            errors.push(`Unaccounted upstream ApiErrorCodes entry: ${code}`)
        }
    }
    for (const code of unmappedExcl.all) {
        if (!upstreamApiSet.has(code)) errors.push(`Stale exclusion in apiErrorCodes (removed from upstream): ${code}`)
        else if (sdkApiSet.has(code))
            errors.push(`Stale exclusion in apiErrorCodes (now mapped in api-errors.ts): ${code}`)
    }

    return {
        name: "Error Codes",
        passed: errors.length === 0,
        errors,
        stats: {
            upstreamApiCodes: contract.apiErrorCodes.length,
            sdkApiMappings: sdkApiKeys.length,
            upstreamValidationCodes: contract.validationErrorCodes.length,
            sdkValidationMappings: sdkValKeys.length,
            staleSdkCodesTracked: staleApi.length + staleVal.length,
            plannedCount:
                Object.keys(unmappedExcl.planned).length +
                Object.keys(staleApiExcl.planned).length +
                Object.keys(staleValExcl.planned).length,
            intentionalCount:
                Object.keys(unmappedExcl.intentional).length +
                Object.keys(staleApiExcl.intentional).length +
                Object.keys(staleValExcl.intentional).length,
        },
    }
}

/** Extract asset URL prefixes emitted by projects/sdk/src/assets.ts */
function extractSdkAssetContract(/** @type {string} */ source) {
    const standardPrefixes = new Set()
    const guildMemberPrefixes = new Set()
    const simplePrefixes = new Set()
    for (const match of source.matchAll(/`\/guilds\/\$\{[^}]+\}\/users\/\$\{[^}]+\}\/([a-z0-9-]+)\//g)) {
        guildMemberPrefixes.add(match[1])
    }
    for (const match of source.matchAll(/`\/([a-z0-9-]+)\/\$\{[^}]+\}\/\$\{[^}]+\}\./g)) {
        standardPrefixes.add(match[1])
    }
    for (const match of source.matchAll(/`\/([a-z0-9-]+)\/\$\{[^}]+\}\./g)) {
        simplePrefixes.add(match[1])
    }
    const parsed = parseTsConstants(source)
    const qualities = parsed.values.AssetQualities
        ? sorted(Object.values(parsed.values.AssetQualities).map(String))
        : (parsed.stringUnions.AssetQuality ?? [])
    return {
        standardPrefixes: sorted(standardPrefixes),
        guildMemberPrefixes: sorted(guildMemberPrefixes),
        simplePrefixes: sorted(simplePrefixes),
        qualities: sorted(qualities),
    }
}

/** Matrix 2: Verify domain constants, bitflags and media proxy contract */
function verifyDomainConstantsMatrix(/** @type {any} */ contract, /** @type {any} */ exclusions) {
    const readSdk = (/** @type {string} */ rel) => parseTsConstants(readFileSync(resolve(sdkRoot, rel), "utf8")).values
    const sdkChannels = readSdk("src/channels.ts")
    const sdkGuilds = { ...readSdk("src/internal/permissions-constants.ts"), ...readSdk("src/guilds.ts") }
    const sdkMessages = readSdk("src/messages.ts")
    const sdkAudit = readSdk("src/audit-logs.ts")
    const sdkUsers = readSdk("src/users.ts")
    const sdkStages = readSdk("src/stages.ts")
    const sdkWebhooks = readSdk("src/webhooks.ts")
    const sdkDiscovery = readSdk("src/discovery.ts")
    const sdkOAuth = readSdk("src/oauth.ts")
    const sdkMemberSearch = readSdk("src/member-search.ts")
    const sdkAssetsSource = readFileSync(resolve(sdkRoot, "src/assets.ts"), "utf8")

    const up = contract.constants
    const constExcl = sectionExclusions(exclusions, "domainConstants")
    const mediaExcl = sectionExclusions(exclusions, "mediaProxy")
    /** @type {string[]} */
    const errors = []
    for (const dup of [...constExcl.duplicates, ...mediaExcl.duplicates]) {
        errors.push(`Duplicate exclusion in plannedParity and intentionalExclusions: ${dup}`)
    }

    /** @type {Set<string>} */
    const usedExclusions = new Set()

    const compareMapSet = (
        /** @type {string} */ group,
        /** @type {Record<string, string | number>} */ upstreamMap,
        /** @type {Record<string, any>} */ sdkMap,
    ) => {
        const upByVal = invertByValue(upstreamMap)
        const sdkByVal = invertByValue(serializeMap(sdkMap))
        for (const [val, names] of upByVal) {
            const exclusionKey = `${group}:${names[0]}=${val}`
            if (!sdkByVal.has(val)) {
                if (constExcl.all.has(exclusionKey)) usedExclusions.add(exclusionKey)
                else errors.push(`Missing upstream ${group} value in SDK: ${names.join("/")} (${val})`)
            } else if (constExcl.all.has(exclusionKey)) {
                errors.push(`Stale domainConstants exclusion (now present in SDK): ${exclusionKey}`)
            }
        }
        for (const [val, names] of sdkByVal) {
            if (!upByVal.has(val)) {
                errors.push(`Extra SDK ${group} value not in pinned upstream: ${names.join("/")} (${val})`)
            }
        }
    }

    /** @type {readonly [string, Record<string, string | number>, Record<string, any>][]} */
    const groups = [
        ["Permissions", up.Permissions, sdkGuilds.Permissions],
        ["ChannelType", up.ChannelTypes, sdkChannels.ChannelType],
        ["ChannelFlags", up.ChannelFlags, sdkChannels.ChannelFlags],
        ["ForumSortOrder", up.ForumSortOrderTypes, sdkChannels.ForumSortOrder],
        ["ForumLayout", up.ForumLayoutTypes, sdkChannels.ForumLayout],
        ["MessageType", up.MessageTypes, sdkMessages.MessageType],
        ["MessageFlags", up.MessageFlags, sdkMessages.MessageFlags],
        ["WebhookType", up.WebhookTypes, sdkWebhooks.WebhookType],
        ["AuditLogActions", up.AuditLogActionType, sdkAudit.AuditLogActions],
        ["UserFlags", up.UserFlags, sdkUsers.UserFlags],
        ["StagePrivacyLevel", up.StageInstancePrivacyLevel, sdkStages.StagePrivacyLevel],
        ["GuildVerificationLevels", up.GuildVerificationLevel, sdkGuilds.GuildVerificationLevels],
        ["GuildMfaLevels", up.GuildMFALevel, sdkGuilds.GuildMfaLevels],
        ["GuildNsfwLevels", up.GuildNSFWLevel, sdkGuilds.GuildNsfwLevels],
        ["GuildExplicitContentFilters", up.GuildExplicitContentFilterTypes, sdkGuilds.GuildExplicitContentFilters],
        ["GuildContentWarningLevels", up.ContentWarningLevel, sdkGuilds.GuildContentWarningLevels],
        ["GuildSplashCardAlignments", up.GuildSplashCardAlignment, sdkGuilds.GuildSplashCardAlignments],
        ["GuildSystemChannelFlags", up.SystemChannelFlags, sdkGuilds.GuildSystemChannelFlags],
        ["GuildDisabledOperations", up.GuildOperations, sdkGuilds.GuildDisabledOperations],
        ["GuildMemberProfileFlags", up.GuildMemberProfileFlags, sdkGuilds.GuildMemberProfileFlags],
        ["GuildDefaultMessageNotifications", up.MessageNotifications, sdkGuilds.GuildDefaultMessageNotifications],
        ["MemberMentionPreferences", up.MentionReplyPreferences, sdkGuilds.MemberMentionPreferences],
        ["GuildMemberJoinSourceTypes", up.JoinSourceTypes, sdkMemberSearch.GuildMemberJoinSourceTypes],
        ["DiscoveryCategories", up.DiscoveryCategories, sdkDiscovery.DiscoveryCategories],
        ["GuildFeatures", up.GuildFeatures, sdkGuilds.GuildFeatures],
        ["ConnectionTypes", up.ConnectionTypes, sdkUsers.ConnectionTypes],
        ["ConnectionVisibilityFlags", up.ConnectionVisibilityFlags, sdkUsers.ConnectionVisibilityFlags],
    ]
    for (const [group, upstreamMap, sdkMap] of groups) {
        compareMapSet(group, upstreamMap, sdkMap)
        if (group === "Permissions" || group === "MessageFlags") verifyNamedValues(group, upstreamMap, sdkMap, errors)
    }

    // ThreadAutoArchiveMinutes exact set
    const sdkArchiveDurations = Object.values(sdkChannels.ThreadAutoArchiveMinutes ?? {})
        .map(Number)
        .sort((a, b) => a - b)
    if (sdkArchiveDurations.join(",") !== up.ThreadAutoArchiveDurations.join(",")) {
        errors.push(
            `ThreadAutoArchiveMinutes mismatch: SDK=[${sdkArchiveDurations.join(",")}] upstream=[${up.ThreadAutoArchiveDurations.join(",")}]`,
        )
    }

    // OAuthScopes exact set
    const sdkOAuthScopes = sorted(Object.values(sdkOAuth.OAuthScopes ?? {}).map(String))
    if (sdkOAuthScopes.join(",") !== up.OAuth2Scopes.join(",")) {
        errors.push(`OAuthScopes mismatch: SDK=[${sdkOAuthScopes.join(",")}] upstream=[${up.OAuth2Scopes.join(",")}]`)
    }

    // GuildFeatureToggles exact match with USER_TOGGLEABLE_GUILD_FEATURES, plus membership in GuildFeatures
    const sdkToggles = sorted(Object.values(sdkGuilds.GuildFeatureToggles ?? {}).map(String))
    if (sdkToggles.join(",") !== up.ToggleableGuildFeatures.join(",")) {
        errors.push(
            `GuildFeatureToggles mismatch: SDK=[${sdkToggles.join(",")}] upstream=[${up.ToggleableGuildFeatures.join(",")}]`,
        )
    }
    const allGuildFeatures = new Set(Object.values(up.GuildFeatures).map(String))
    for (const toggle of sdkToggles) {
        if (!allGuildFeatures.has(toggle)) {
            errors.push(`GuildFeatureToggles value ${toggle} not present in upstream GuildFeatures`)
        }
    }

    // Verify any stale domainConstants exclusion
    for (const key of constExcl.all) {
        if (!usedExclusions.has(key)) errors.push(`Stale domainConstants exclusion (no matching upstream gap): ${key}`)
    }

    // Media proxy contract parity (assets.ts <-> fluxer_media_proxy)
    const sdkMedia = extractSdkAssetContract(sdkAssetsSource)
    const upStandard = new Set(contract.mediaProxy.standardPrefixes)
    const upMember = new Set(contract.mediaProxy.guildMemberPrefixes)
    const upSimple = new Set(contract.mediaProxy.simplePrefixes)
    const upQualities = new Set(contract.mediaProxy.imageQualities)
    for (const prefix of sdkMedia.standardPrefixes) {
        if (!upStandard.has(prefix)) errors.push(`Invalid standard asset prefix in src/assets.ts: /${prefix}/`)
    }
    for (const prefix of sdkMedia.guildMemberPrefixes) {
        if (!upMember.has(prefix)) errors.push(`Invalid guild member asset prefix in src/assets.ts: /${prefix}/`)
    }
    for (const prefix of sdkMedia.simplePrefixes) {
        if (!upSimple.has(prefix)) errors.push(`Invalid simple asset prefix in src/assets.ts: /${prefix}/`)
    }
    for (const quality of sdkMedia.qualities) {
        if (!upQualities.has(quality))
            errors.push(
                `Invalid media proxy quality value in src/assets.ts: ${quality} (upstream: ${contract.mediaProxy.imageQualities.join(", ")})`,
            )
    }
    const usedMediaExclusions = new Set()
    for (const quality of contract.mediaProxy.imageQualities) {
        const key = `quality:${quality}`
        if (!sdkMedia.qualities.includes(quality)) {
            if (mediaExcl.all.has(key)) usedMediaExclusions.add(key)
            else errors.push(`Upstream media proxy quality value not exposed in src/assets.ts: ${quality}`)
        } else if (mediaExcl.all.has(key)) {
            errors.push(`Stale mediaProxy exclusion (now exposed in src/assets.ts): ${key}`)
        }
    }
    for (const key of mediaExcl.all) {
        if (!usedMediaExclusions.has(key)) errors.push(`Stale mediaProxy exclusion: ${key}`)
    }

    return {
        name: "Domain Constants and Media Proxy",
        passed: errors.length === 0,
        errors,
        stats: {
            constantGroupsChecked: groups.length + 3,
            permissionsCount: Object.keys(sdkGuilds.Permissions ?? {}).length,
            auditLogActionsCount: Object.keys(sdkAudit.AuditLogActions ?? {}).length,
            mediaQualitiesUpstream: contract.mediaProxy.imageQualities.length,
            plannedCount: Object.keys(constExcl.planned).length + Object.keys(mediaExcl.planned).length,
            intentionalCount: Object.keys(constExcl.intentional).length + Object.keys(mediaExcl.intentional).length,
        },
    }
}

/** Convert a Gleam PascalCase opcode variant name to the SDK's uppercase snake-case log name */
function expectedOpcodeLogName(/** @type {string} */ variant) {
    if (variant === "LazyRequest") return "MEMBER_SUBSCRIPTIONS"
    return variant
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
        .toUpperCase()
}

/** Scan projects/sdk/src/internal/ (excluding testing and protocol) for Opcode.<name> values actually submitted or serialized */
function scanSentGatewayOpcodes() {
    const files = globSync("src/internal/**/*.ts", { cwd: sdkRoot })
        .map((file) => file.replaceAll("\\", "/"))
        .filter((file) => !file.startsWith("src/internal/testing/") && !file.startsWith("src/internal/protocol/"))
    /** @type {Map<string, Set<string>>} */
    const sent = new Map()
    const recordUse = (/** @type {string} */ name, /** @type {string} */ file) => {
        const set = sent.get(name)
        if (set) set.add(file)
        else sent.set(name, new Set([file]))
    }

    const opcodeFromArg = (/** @type {any} */ node) =>
        node?.type === "MemberExpression" &&
        !node.computed &&
        node.object?.type === "Identifier" &&
        node.object.name === "Opcode" &&
        node.property?.type === "Identifier"
            ? node.property.name
            : undefined

    for (const file of files) {
        const source = readFileSync(resolve(sdkRoot, file), "utf8")
        if (!source.includes("Opcode.")) continue
        const ast = parseAst(source, { lang: "ts" })
        const walk = (/** @type {any} */ node) => {
            if (!node || typeof node !== "object") return
            // submit(Opcode.X, ...) or sendFrame(Opcode.X, ...)
            if (node.type === "CallExpression") {
                const callee =
                    node.callee?.type === "Identifier"
                        ? node.callee.name
                        : node.callee?.type === "MemberExpression" && !node.callee.computed
                          ? node.callee.property?.name
                          : undefined
                if (callee === "submit" || callee === "send" || callee === "sendFrame" || callee === "encodeFrame") {
                    const op = opcodeFromArg(node.arguments?.[0])
                    if (op) recordUse(op, file)
                }
            }
            // { op: Opcode.X, ... }
            if (node.type === "ObjectExpression") {
                for (const prop of node.properties) {
                    if (prop.type === "Property" && !prop.computed && keyName(prop.key) === "op") {
                        const op = opcodeFromArg(prop.value)
                        if (op) recordUse(op, file)
                    }
                }
            }
            for (const [key, value] of Object.entries(node)) {
                if (key === "start" || key === "end") continue
                if (Array.isArray(value)) for (const item of value) walk(item)
                else if (value && typeof value === "object") walk(value)
            }
        }
        walk(ast)
    }
    return sent
}

/** Extract handled dispatch event names from src/internal/gateway/dispatch-table.ts */
function extractHandledDispatchEvents() {
    const source = readFileSync(resolve(sdkRoot, "src/internal/gateway/dispatch-table.ts"), "utf8")
    const events = new Set()
    for (const match of source.matchAll(/^\s{4}([A-Z][A-Z0-9_]+):\s*entry/gm)) events.add(match[1])
    for (const match of source.matchAll(/"([A-Z][A-Z0-9_]+)"/g)) {
        // Also pick up array-spread dispatch groups like ["GUILD_UPDATE", "GUILD_DELETE"]
        if (match[1].includes("_")) events.add(match[1])
    }
    // Include channel/guild/reaction helper maps referenced by dispatch-table.ts
    for (const helperRel of ["src/internal/channel-decode.ts", "src/internal/guilds.ts", "src/internal/reactions.ts"]) {
        const helperSrc = readFileSync(resolve(sdkRoot, helperRel), "utf8")
        const parsed = parseTsConstants(helperSrc).values
        for (const mapName of ["channelEvents", "guildEvents", "guildLifecycleEvents", "reactionEvents"]) {
            for (const key of Object.keys(parsed[mapName] ?? {})) events.add(key)
        }
    }
    return events
}

/** Verify gateway opcodes and 4000-4012 close codes against Gleam and TypeScript upstream contracts */
function verifyGatewayCodes(
    /** @type {any} */ contract,
    /** @type {any} */ gatewayParsed,
    /** @type {string} */ gatewaySource,
    /** @type {string[]} */ errors,
) {
    const sdkOpcodes = gatewayParsed.Opcode ?? {}
    const sdkOpcodeNumbers = Object.values(sdkOpcodes)
        .map(Number)
        .sort((a, b) => a - b)
    const upstreamOpcodeNumbers = Object.keys(contract.gateway.gleamOpcodes)
        .map(Number)
        .sort((a, b) => a - b)
    if (sdkOpcodeNumbers.join(",") !== upstreamOpcodeNumbers.join(",")) {
        errors.push(
            `Gateway opcodes mismatch: SDK=[${sdkOpcodeNumbers.join(",")}] opcode.gleam=[${upstreamOpcodeNumbers.join(",")}]`,
        )
    }
    /** @type {Map<string, string>} */
    const sdkOpcodeLogNames = new Map()
    for (const match of gatewaySource.matchAll(/\[Opcode\.([A-Za-z0-9_]+),\s*"([A-Z0-9_]+)"\]/g)) {
        const code = sdkOpcodes[match[1]]
        if (code !== undefined) sdkOpcodeLogNames.set(String(code), match[2])
    }
    for (const [code, variant] of Object.entries(contract.gateway.gleamOpcodes)) {
        const expected = expectedOpcodeLogName(variant)
        const actual = sdkOpcodeLogNames.get(code)
        if (actual !== expected) {
            errors.push(`Gateway opcodeName(${code}) mismatch: SDK=${actual ?? "missing"} expected=${expected}`)
        }
    }
    verifyNamedValues("GatewayCloseCodes", contract.gateway.gleamCloseCodes, gatewayParsed.CloseCode ?? {}, errors)
    verifyNamedValues("GatewayCloseCodes", contract.gateway.tsCloseCodes, gatewayParsed.CloseCode ?? {}, errors)
    const sdkCloseCodes = Object.values(gatewayParsed.CloseCode ?? {})
        .map(Number)
        .filter((code) => code >= 4000 && code < 5000)
        .sort((a, b) => a - b)
    const gleamCloseCodes = Object.values(contract.gateway.gleamCloseCodes)
        .map(Number)
        .sort((a, b) => a - b)
    const tsCloseCodes = Object.values(contract.gateway.tsCloseCodes)
        .map(Number)
        .sort((a, b) => a - b)
    if (sdkCloseCodes.join(",") !== gleamCloseCodes.join(",")) {
        errors.push(
            `Gateway close codes mismatch vs error.gleam: SDK=[${sdkCloseCodes.join(",")}] gleam=[${gleamCloseCodes.join(",")}]`,
        )
    }
    if (sdkCloseCodes.join(",") !== tsCloseCodes.join(",")) {
        errors.push(
            `Gateway close codes mismatch vs GatewayConstants.ts: SDK=[${sdkCloseCodes.join(",")}] ts=[${tsCloseCodes.join(",")}]`,
        )
    }
    return { opcodesVerified: sdkOpcodeNumbers.length, closeCodesVerified: sdkCloseCodes.length }
}

/** Verify gateway-docs-ledger.json claims against opcodes actually submitted in src/internal/ */
function verifyGatewayLedgerTruthfulness(
    /** @type {Record<string, any>} */ ledger,
    /** @type {Map<string, Set<string>>} */ sentOpcodes,
    /** @type {ReturnType<typeof sectionExclusions>} */ ledgerExcl,
    /** @type {string[]} */ errors,
) {
    const sendsMemberSubscriptions = sentOpcodes.has("memberSubscriptions")
    const usedLedgerExcl = new Set()
    for (const [entryKey, entry] of Object.entries(ledger)) {
        const reason = String(entry?.reason ?? "")
        const claimsNeverSendsLazyRequest = /lazy request/i.test(reason) && /sdk never sends|never sends/i.test(reason)
        if (!sendsMemberSubscriptions || !claimsNeverSendsLazyRequest) continue
        if (ledgerExcl.all.has(entryKey)) {
            usedLedgerExcl.add(entryKey)
        } else {
            const callers = sorted(sentOpcodes.get("memberSubscriptions") ?? [])
            errors.push(
                `Untruthful gateway-docs-ledger.json claim for ${entryKey}: Reason claims SDK never sends Lazy Request, but Opcode.memberSubscriptions (14) is sent in ${callers.join(", ")}`,
            )
        }
    }
    for (const key of ledgerExcl.all) {
        if (!usedLedgerExcl.has(key)) {
            errors.push(`Stale gatewayLedgerClaims exclusion (claim fixed or removed): ${key}`)
        }
    }
    return usedLedgerExcl.size
}

/** Matrix 3: Verify gateway protocol opcodes, close codes, identify flags and ledger truthfulness */
function verifyGatewayMatrix(/** @type {any} */ contract, /** @type {any} */ exclusions) {
    const gatewaySource = readFileSync(resolve(sdkRoot, "src/internal/protocol/gateway.ts"), "utf8")
    const gatewayParsed = parseTsConstants(gatewaySource).values
    const gatewayDocs = JSON.parse(readFileSync(defaultGatewayDocsPath, "utf8"))
    const ledger = JSON.parse(readFileSync(defaultGatewayLedgerPath, "utf8"))

    const identifyExcl = sectionExclusions(exclusions, "gatewayIdentifyFlags")
    const ledgerExcl = sectionExclusions(exclusions, "gatewayLedgerClaims")
    /** @type {string[]} */
    const errors = []
    for (const dup of [...identifyExcl.duplicates, ...ledgerExcl.duplicates]) {
        errors.push(`Duplicate exclusion in plannedParity and intentionalExclusions: ${dup}`)
    }

    const codeStats = verifyGatewayCodes(contract, gatewayParsed, gatewaySource, errors)

    if (gatewayParsed.maxIgnoredEvents !== contract.gateway.gleamIdentify.max_ignored_events) {
        errors.push(
            `maxIgnoredEvents mismatch: SDK=${gatewayParsed.maxIgnoredEvents} identify.gleam=${contract.gateway.gleamIdentify.max_ignored_events}`,
        )
    }
    const sdkIdentifyValues = new Set(Object.values(gatewayParsed.IdentifyFlag ?? {}).map(Number))
    /** @type {Record<string, number>} */
    const matchedIdentifyFlags = {}
    const usedIdentifyExcl = new Set()
    for (const [name, bit] of Object.entries(contract.gateway.tsIdentifyFlags)) {
        const key = `${name}=${Number(bit)}`
        if (!sdkIdentifyValues.has(Number(bit))) {
            if (identifyExcl.all.has(key)) usedIdentifyExcl.add(key)
            else errors.push(`Upstream GatewayIdentifyFlag not in SDK IdentifyFlag: ${key}`)
        } else if (identifyExcl.all.has(key)) {
            errors.push(`Stale gatewayIdentifyFlags exclusion (now in SDK): ${key}`)
        } else {
            matchedIdentifyFlags[name] = Number(bit)
        }
    }
    verifyNamedValues("GatewayIdentifyFlags", matchedIdentifyFlags, gatewayParsed.IdentifyFlag ?? {}, errors)
    for (const key of identifyExcl.all) {
        if (!usedIdentifyExcl.has(key)) errors.push(`Stale gatewayIdentifyFlags exclusion: ${key}`)
    }

    const handledEvents = extractHandledDispatchEvents()
    for (const eventName of Object.keys(gatewayDocs.events ?? {})) {
        if (!handledEvents.has(eventName) && !Object.hasOwn(ledger, eventName)) {
            errors.push(`Documented gateway event neither handled nor in gateway-docs-ledger.json: ${eventName}`)
        }
    }

    const sentOpcodes = scanSentGatewayOpcodes()
    const ledgerContradictionsTracked = verifyGatewayLedgerTruthfulness(ledger, sentOpcodes, ledgerExcl, errors)

    return {
        name: "Gateway Protocol and Ledger Truthfulness",
        passed: errors.length === 0,
        errors,
        stats: {
            opcodesVerified: codeStats.opcodesVerified,
            closeCodesVerified: codeStats.closeCodesVerified,
            documentedDispatches: Object.keys(gatewayDocs.events ?? {}).length,
            sentOpcodesDetected: sorted(sentOpcodes.keys()),
            ledgerContradictionsTracked,
            plannedCount: Object.keys(identifyExcl.planned).length + Object.keys(ledgerExcl.planned).length,
            intentionalCount: Object.keys(identifyExcl.intentional).length + Object.keys(ledgerExcl.intentional).length,
        },
    }
}

/** Collect property keys from a TSTypeLiteral / intersection / union node */
function collectTypeLiteralKeys(/** @type {any} */ node, /** @type {Set<string>} */ out) {
    if (!node) return
    if (node.type === "TSTypeLiteral") {
        for (const member of node.members ?? []) {
            if (member.type === "TSPropertySignature") {
                const name = keyName(member.key)
                if (name) out.add(name)
            }
        }
    } else if (node.type === "TSIntersectionType" || node.type === "TSUnionType") {
        for (const item of node.types ?? []) collectTypeLiteralKeys(item, out)
    } else if (node.type === "TSParenthesizedType") {
        collectTypeLiteralKeys(node.typeAnnotation, out)
    }
}

/** Find QueryParameters<...> and RequiredQueryParameters<...> keys inside a route type annotation */
function collectRouteQueryParams(/** @type {any} */ node, /** @type {Set<string>} */ out) {
    if (!node || typeof node !== "object") return
    if (
        node.type === "TSTypeReference" &&
        node.typeName?.type === "Identifier" &&
        (node.typeName.name === "QueryParameters" || node.typeName.name === "RequiredQueryParameters")
    ) {
        collectTypeLiteralKeys(node.typeArguments?.params?.[0], out)
        return
    }
    for (const [key, value] of Object.entries(node)) {
        if (key === "start" || key === "end") continue
        if (Array.isArray(value)) for (const item of value) collectRouteQueryParams(item, out)
        else if (value && typeof value === "object") collectRouteQueryParams(value, out)
    }
}

/** Parse RestRoutes, OAuthRestRoutes, query parameters and schema object definitions from src/rest-routes.ts */
function parseRestRoutesFile(/** @type {string} */ source) {
    const ast = parseAst(source, { lang: "ts" })
    /** @type {Map<string, Set<string>>} */
    const restRoutes = new Map()
    /** @type {Map<string, Set<string>>} */
    const oauthRoutes = new Map()
    /** @type {Map<string, Set<string>>} */
    const schemas = new Map()

    for (const stmt of ast.body) {
        const decl = stmt.type === "ExportNamedDeclaration" ? stmt.declaration : stmt
        if (!decl) continue
        if (decl.type === "TSInterfaceDeclaration" && decl.id?.type === "Identifier") {
            const name = decl.id.name
            if (name === "RestRoutes" || name === "OAuthRestRoutes") {
                for (const member of decl.body.body ?? []) {
                    if (member.type !== "TSPropertySignature" || member.key?.type !== "Literal") continue
                    const raw = String(member.key.value)
                    const [method, ...rest] = raw.split(" ")
                    const key = routeKey(method, rest.join(" "))
                    const query = new Set()
                    collectRouteQueryParams(member.typeAnnotation, query)
                    const routes = name === "OAuthRestRoutes" ? oauthRoutes : restRoutes
                    routes.set(key, query)
                }
            } else {
                const keys = new Set()
                for (const member of decl.body.body ?? []) {
                    if (member.type === "TSPropertySignature") {
                        const prop = keyName(member.key)
                        if (prop) keys.add(prop)
                    }
                }
                if (keys.size > 0) schemas.set(name, keys)
            }
        } else if (decl.type === "TSTypeAliasDeclaration" && decl.id?.type === "Identifier") {
            const keys = new Set()
            collectTypeLiteralKeys(decl.typeAnnotation, keys)
            if (keys.size > 0) schemas.set(decl.id.name, keys)
        }
    }
    return { restRoutes, oauthRoutes, schemas }
}

/** Cartesian product of string lists capped to prevent blowup */
function combineSegments(/** @type {string[][]} */ parts) {
    let acc = [""]
    for (const choices of parts) {
        /** @type {string[]} */
        const next = []
        for (const prefix of acc) {
            for (const choice of choices) {
                next.push(prefix + choice)
                if (next.length >= 24) break
            }
            if (next.length >= 24) break
        }
        acc = next
    }
    return acc
}

/** Expand an expression into candidate route path strings using local bindings and parameter string unions */
function resolvePathValues(
    /** @type {any} */ node,
    /** @type {Map<string, string[]>} */ env,
    /** @type {Map<string, Record<string, string[]>>} */ objects,
) {
    const inner = unwrap(node)
    if (!inner) return []
    if (inner.type === "Literal" && typeof inner.value === "string") return [inner.value]
    if (inner.type === "Identifier") return env.get(inner.name) ?? ["{}"]
    if (inner.type === "MemberExpression") {
        if (!inner.computed && inner.object?.type === "Identifier") {
            const obj = objects.get(inner.object.name)
            if (obj && Object.hasOwn(obj, inner.property.name)) return obj[inner.property.name]
        }
        if (inner.computed && inner.object?.type === "Identifier") {
            const obj = objects.get(inner.object.name)
            if (obj) return [...new Set(Object.values(obj).flat())]
        }
        return ["{}"]
    }
    if (inner.type === "TemplateLiteral") {
        /** @type {string[][]} */
        const parts = []
        for (let index = 0; index < inner.quasis.length; index++) {
            const raw = inner.quasis[index].value.cooked ?? ""
            parts.push([raw])
            if (index < inner.expressions.length) {
                const expr = inner.expressions[index]
                const values = resolvePathValues(expr, env, objects)
                const normalized = values.map((val) => {
                    if (val.startsWith("?")) return ""
                    return val
                })
                parts.push(normalized.length > 0 ? [...new Set(normalized)] : ["{}"])
            }
        }
        return [...new Set(combineSegments(parts))]
    }
    if (inner.type === "ConditionalExpression") {
        return [
            ...new Set([
                ...resolvePathValues(inner.consequent, env, objects),
                ...resolvePathValues(inner.alternate, env, objects),
            ]),
        ]
    }
    if (inner.type === "LogicalExpression" && inner.operator === "??") {
        return [
            ...new Set([
                ...resolvePathValues(inner.left, env, objects),
                ...resolvePathValues(inner.right, env, objects),
            ]),
        ]
    }
    if (inner.type === "BinaryExpression" && inner.operator === "+") {
        return [
            ...new Set(
                combineSegments([
                    resolvePathValues(inner.left, env, objects),
                    resolvePathValues(inner.right, env, objects),
                ]),
            ),
        ]
    }
    return ["{}"]
}

/** Expand an HTTP method expression using local bindings and parameter string unions */
function resolveMethodValues(/** @type {any} */ node, /** @type {Map<string, string[]>} */ env) {
    const inner = unwrap(node)
    if (!inner) return []
    if (inner.type === "Literal" && typeof inner.value === "string" && upperMethods.has(inner.value))
        return [inner.value]
    if (inner.type === "Identifier") return (env.get(inner.name) ?? []).filter((val) => upperMethods.has(val))
    if (inner.type === "ConditionalExpression") {
        return [
            ...new Set([...resolveMethodValues(inner.consequent, env), ...resolveMethodValues(inner.alternate, env)]),
        ]
    }
    return []
}

/** Collect parameter string-literal unions (including named type aliases and generic constraints) into a local env map */
function bindFunctionParams(
    /** @type {any} */ fnNode,
    /** @type {Map<string, string[]>} */ env,
    /** @type {Record<string, string[]>} */ typeUnions,
) {
    /** @type {Record<string, string[]>} */
    const genericUnions = {}
    for (const tp of fnNode.typeParameters?.params ?? []) {
        const tpName = tp.name?.type === "Identifier" ? tp.name.name : undefined
        if (!tpName || !tp.constraint) continue
        const items = resolveTypeUnion(tp.constraint, typeUnions, genericUnions)
        if (items) genericUnions[tpName] = items
    }
    for (const raw of fnNode.params ?? []) {
        const param = raw?.type === "AssignmentPattern" ? raw.left : raw
        if (param?.type !== "Identifier" || !param.typeAnnotation) continue
        const items = resolveTypeUnion(param.typeAnnotation.typeAnnotation, typeUnions, genericUnions)
        if (items) env.set(param.name, items)
    }
}

/** Resolve a TypeScript type annotation to a list of string literals via direct unions or file-level aliases */
function resolveTypeUnion(
    /** @type {any} */ node,
    /** @type {Record<string, string[]>} */ typeUnions,
    /** @type {Record<string, string[]>} */ genericUnions,
) {
    const direct = collectStringLiteralUnion(node)
    if (direct) return direct
    if (node?.type === "TSTypeReference" && node.typeName?.type === "Identifier") {
        const name = node.typeName.name
        if (Object.hasOwn(genericUnions, name)) return genericUnions[name]
        if (Object.hasOwn(typeUnions, name)) return typeUnions[name]
    }
    return undefined
}

/** Extract string literals compared equal to an identifier in `id === "@me"` test expressions */
function equalityLiteral(/** @type {any} */ test, /** @type {any} */ branch) {
    const expr = unwrap(test)
    const target = unwrap(branch)
    if (expr?.type !== "BinaryExpression" || (expr.operator !== "===" && expr.operator !== "==")) return undefined
    if (target?.type !== "Identifier") return undefined
    if (expr.left?.type === "Identifier" && expr.left.name === target.name && expr.right?.type === "Literal") {
        return typeof expr.right.value === "string" ? expr.right.value : undefined
    }
    if (expr.right?.type === "Identifier" && expr.right.name === target.name && expr.left?.type === "Literal") {
        return typeof expr.left.value === "string" ? expr.left.value : undefined
    }
    return undefined
}

/** Bind call-site literal string arguments onto one function's parameters */
function bindCallSiteArgs(
    /** @type {any} */ fn,
    /** @type {Map<string, Map<number, Set<string>>>} */ callStringArgs,
    /** @type {Map<string, string[]>} */ env,
) {
    if (fn.id?.type !== "Identifier") return
    const argMap = callStringArgs.get(fn.id.name)
    if (!argMap) return
    for (const [idx, set] of argMap) {
        const rawParam = fn.params?.[idx]
        const param = rawParam?.type === "AssignmentPattern" ? rawParam.left : rawParam
        if (param?.type !== "Identifier") continue
        const existing = env.get(param.name) ?? []
        env.set(param.name, [...new Set([...existing, ...set, "{}"])])
    }
}

/** Record returned `{ path, method }` properties from a helper's ReturnStatement */
function recordHelperReturnObject(/** @type {any} */ arg, /** @type {any} */ state) {
    if (arg?.type !== "ObjectExpression") return
    for (const prop of arg.properties) {
        if (prop.type !== "Property" || prop.computed) continue
        const name = keyName(prop.key)
        if (name === "path") {
            for (const value of resolvePathValues(prop.value, state.env, state.objects)) {
                if (value.startsWith("/")) state.paths.add(value)
            }
        } else if (name === "method") {
            for (const value of resolveMethodValues(prop.value, state.env)) state.methods.add(value)
        }
    }
}

/** Collect `{ method, path }` return summaries of top-level functions in one file for spread/property resolution */
function collectFileHelperReturns(
    /** @type {any} */ ast,
    /** @type {Record<string, string[]>} */ typeUnions,
    /** @type {Map<string, Map<number, Set<string>>>} */ callStringArgs,
) {
    /** @type {Map<string, Record<string, string[]>>} */
    const helpers = new Map()
    for (const stmt of ast.body) {
        const fn = stmt.type === "ExportNamedDeclaration" ? stmt.declaration : stmt
        if (fn?.type !== "FunctionDeclaration" || fn.id?.type !== "Identifier") continue
        const state = { env: new Map(), objects: new Map(), paths: new Set(), methods: new Set() }
        bindFunctionParams(fn, state.env, typeUnions)
        bindCallSiteArgs(fn, callStringArgs, state.env)
        const inspect = (/** @type {any} */ node) => {
            if (!node || typeof node !== "object") return
            if (node.type === "VariableDeclarator" && node.id?.type === "Identifier" && node.init) {
                const init = unwrap(node.init)
                if (init?.type === "ConditionalExpression") {
                    const eq = equalityLiteral(init.test, init.consequent)
                    const vals = [
                        ...(eq ? [eq] : resolvePathValues(init.consequent, state.env, state.objects)),
                        ...resolvePathValues(init.alternate, state.env, state.objects),
                    ]
                    state.env.set(node.id.name, [...new Set(vals)])
                } else if (init?.type === "Literal" || init?.type === "TemplateLiteral") {
                    state.env.set(node.id.name, resolvePathValues(init, state.env, state.objects))
                }
            } else if (node.type === "ReturnStatement" && node.argument) {
                recordHelperReturnObject(unwrap(node.argument), state)
            }
            for (const [key, value] of Object.entries(node)) {
                if (key === "start" || key === "end") continue
                if (Array.isArray(value)) for (const item of value) inspect(item)
                else if (value && typeof value === "object") inspect(value)
            }
        }
        inspect(fn.body)
        if (state.paths.size > 0 || state.methods.size > 0) {
            helpers.set(fn.id.name, {
                ...(state.paths.size > 0 ? { path: [...state.paths] } : {}),
                ...(state.methods.size > 0 ? { method: [...state.methods] } : {}),
            })
        }
    }
    return helpers
}

/** Extract top-level string-literal union type aliases from an already-parsed AST */
function extractStringUnionsFromAst(/** @type {any} */ ast) {
    /** @type {Record<string, string[]>} */
    const stringUnions = {}
    for (const stmt of ast.body) {
        const decl = stmt.type === "ExportNamedDeclaration" ? stmt.declaration : stmt
        if (decl?.type === "TSTypeAliasDeclaration" && decl.id?.type === "Identifier") {
            const items = collectStringLiteralUnion(decl.typeAnnotation)
            if (items) stringUnions[decl.id.name] = items
        }
    }
    return stringUnions
}

/** Scan projects/sdk/src/internal/ via AST to find every REST route called by high-level SDK operations */
function scanSdkInternalRestRoutes() {
    const files = globSync("src/internal/**/*.ts", { cwd: sdkRoot })
        .map((file) => file.replaceAll("\\", "/"))
        .filter((file) => !file.startsWith("src/internal/testing/"))
    /** @type {Set<string>} */
    const routes = new Set()

    const addRoute = (/** @type {string} */ method, /** @type {string} */ rawPath) => {
        const stripped = rawPath.split("?")[0]
        if (!stripped.startsWith("/")) return
        // Normalize /v1/... from direct runtime.http calls (such as multipart upload abort)
        const normalized = stripped.replace(/^\/v1(?=\/)/, "")
        routes.add(routeKey(method, normalized))
    }

    /** @type {{ ast: any, typeUnions: Record<string, string[]>, callStringArgs: Map<string, Map<number, Set<string>>>, helpers: Map<string, Record<string, string[]>> }[]} */
    const parsedFiles = []
    /** @type {Map<string, Record<string, string[]>>} */
    const sharedHelpers = new Map()

    for (const file of files) {
        const source = readFileSync(resolve(sdkRoot, file), "utf8")
        if (
            !source.includes("method:") &&
            !source.includes("method,") &&
            !source.includes(".well-known/fluxer") &&
            !source.includes("/attachments/abort")
        ) {
            continue
        }
        const ast = parseAst(source, { lang: "ts" })
        const typeUnions = extractStringUnionsFromAst(ast)
        /** @type {Map<string, Map<number, Set<string>>>} */
        const callStringArgs = new Map()
        collectCallStringArgs(ast, callStringArgs)
        const helpers = collectFileHelperReturns(ast, typeUnions, callStringArgs)
        for (const [name, summary] of helpers) {
            if (!sharedHelpers.has(name)) sharedHelpers.set(name, summary)
        }
        parsedFiles.push({ ast, typeUnions, callStringArgs, helpers })
    }

    for (const entry of parsedFiles) {
        extractRoutesFromFile(entry, sharedHelpers, addRoute)
    }
    return routes
}

/** Collect literal string arguments passed to each named function in one AST */
function collectCallStringArgs(/** @type {any} */ node, /** @type {Map<string, Map<number, Set<string>>>} */ out) {
    if (!node || typeof node !== "object") return
    if (node.type === "CallExpression" && node.callee?.type === "Identifier") {
        const fn = node.callee.name
        for (let index = 0; index < (node.arguments?.length ?? 0); index++) {
            const arg = unwrap(node.arguments[index])
            if (arg?.type !== "Literal" || typeof arg.value !== "string") continue
            let byArg = out.get(fn)
            if (!byArg) {
                byArg = new Map()
                out.set(fn, byArg)
            }
            let set = byArg.get(index)
            if (!set) {
                set = new Set()
                byArg.set(index, set)
            }
            set.add(arg.value)
        }
    }
    for (const [key, value] of Object.entries(node)) {
        if (key === "start" || key === "end") continue
        if (Array.isArray(value)) for (const item of value) collectCallStringArgs(item, out)
        else if (value && typeof value === "object") collectCallStringArgs(value, out)
    }
}

/** Narrow a helper's candidate paths by literal arguments at one call site */
function resolveHelperObject(/** @type {any} */ callNode, /** @type {any} */ ctx) {
    const helperReturn = ctx.helpers.get(callNode.callee.name) ?? ctx.sharedHelpers.get(callNode.callee.name)
    if (!helperReturn) return undefined
    const firstArg = resolvePathValues(callNode.arguments?.[0], ctx.env, ctx.objects)
    const argLiterals = firstArg.filter((val) => val !== "{}" && !val.startsWith("/"))
    if (helperReturn.path && argLiterals.length > 0) {
        const matched = helperReturn.path.filter((/** @type {string} */ p) =>
            argLiterals.some((lit) => p.includes(`/${lit}/`) || p.endsWith(`/${lit}`)),
        )
        return { ...helperReturn, path: matched.length > 0 ? matched : helperReturn.path }
    }
    return helperReturn
}

/** Walk one parsed internal SDK file and emit every REST method + path pair it constructs */
function extractRoutesFromFile(
    /** @type {{ ast: any, typeUnions: Record<string, string[]>, callStringArgs: Map<string, Map<number, Set<string>>>, helpers: Map<string, Record<string, string[]>> }} */ fileInfo,
    /** @type {Map<string, Record<string, string[]>>} */ sharedHelpers,
    /** @type {(method: string, path: string) => void} */ addRoute,
) {
    const walk = (
        /** @type {any} */ node,
        /** @type {Map<string, string[]>} */ env,
        /** @type {Map<string, Record<string, string[]>>} */ objects,
    ) => {
        if (!node || typeof node !== "object") return
        let localEnv = env
        let localObjects = objects

        if (
            node.type === "FunctionDeclaration" ||
            node.type === "FunctionExpression" ||
            node.type === "ArrowFunctionExpression"
        ) {
            localEnv = new Map(env)
            localObjects = new Map(objects)
            bindFunctionParams(node, localEnv, fileInfo.typeUnions)
            bindCallSiteArgs(node, fileInfo.callStringArgs, localEnv)
        }

        if (node.type === "VariableDeclarator" && node.id?.type === "Identifier" && node.init) {
            recordVariableBinding(node, {
                env: localEnv,
                objects: localObjects,
                helpers: fileInfo.helpers,
                sharedHelpers,
            })
        }
        if (node.type === "CallExpression" && node.arguments?.length >= 1) {
            recordDirectHttpCall(node, localEnv, localObjects, addRoute)
        }
        if (node.type === "ObjectExpression") {
            recordRequestObject(node, localEnv, localObjects, addRoute)
        }

        for (const [key, value] of Object.entries(node)) {
            if (key === "start" || key === "end") continue
            if (Array.isArray(value)) for (const item of value) walk(item, localEnv, localObjects)
            else if (value && typeof value === "object") walk(value, localEnv, localObjects)
        }
    }

    walk(fileInfo.ast, new Map(), new Map())
}

/** Bind one VariableDeclarator into local string or object maps */
function recordVariableBinding(/** @type {any} */ node, /** @type {any} */ ctx) {
    const init = unwrap(node.init)
    if (init?.type === "ObjectExpression") {
        /** @type {Record<string, string[]>} */
        const props = {}
        for (const prop of init.properties) {
            if (prop.type === "Property" && !prop.computed) {
                const name = keyName(prop.key)
                if (name) props[name] = resolvePathValues(prop.value, ctx.env, ctx.objects)
            }
        }
        ctx.objects.set(node.id.name, props)
    } else if (init?.type === "ConditionalExpression") {
        const eq = equalityLiteral(init.test, init.consequent)
        const resolved = [
            ...(eq ? [eq] : resolvePathValues(init.consequent, ctx.env, ctx.objects)),
            ...resolvePathValues(init.alternate, ctx.env, ctx.objects),
        ]
        if (resolved.length > 0) ctx.env.set(node.id.name, [...new Set(resolved)])
    } else if (init?.type === "Literal" || init?.type === "TemplateLiteral" || init?.type === "BinaryExpression") {
        const resolved = resolvePathValues(init, ctx.env, ctx.objects)
        if (resolved.length > 0) ctx.env.set(node.id.name, resolved)
    } else if (init?.type === "CallExpression" && init.callee?.type === "Identifier") {
        const resolved = resolveHelperObject(init, ctx)
        if (resolved) ctx.objects.set(node.id.name, resolved)
    }
}

/** Detect direct runtime.http(".../.well-known/fluxer" or ".../v1/...") calls */
function recordDirectHttpCall(
    /** @type {any} */ node,
    /** @type {Map<string, string[]>} */ env,
    /** @type {Map<string, Record<string, string[]>>} */ objects,
    /** @type {(method: string, path: string) => void} */ addRoute,
) {
    const urlVals = resolvePathValues(node.arguments[0], env, objects)
    for (const url of urlVals) {
        if (url.includes("/.well-known/fluxer")) addRoute("GET", "/.well-known/fluxer")
        const v1Match = url.match(/\/v1(\/[A-Za-z0-9_{}/@-]+)/)
        if (!v1Match) continue
        let methodVals = ["GET"]
        const initArg = unwrap(node.arguments[1])
        if (initArg?.type === "ObjectExpression") {
            for (const prop of initArg.properties) {
                if (prop.type === "Property" && !prop.computed && keyName(prop.key) === "method") {
                    const found = resolveMethodValues(prop.value, env)
                    if (found.length > 0) methodVals = found
                }
            }
        }
        for (const method of methodVals) addRoute(method, v1Match[1])
    }
}

/** Detect `{ method, path }` request descriptor object literals */
function recordRequestObject(
    /** @type {any} */ node,
    /** @type {Map<string, string[]>} */ env,
    /** @type {Map<string, Record<string, string[]>>} */ objects,
    /** @type {(method: string, path: string) => void} */ addRoute,
) {
    /** @type {string[]} */
    let methods = []
    /** @type {string[]} */
    let paths = []
    for (const prop of node.properties) {
        if (prop.type === "SpreadElement" && prop.argument?.type === "Identifier") {
            const spreadObj = objects.get(prop.argument.name)
            if (spreadObj?.method && methods.length === 0) methods = spreadObj.method.filter((m) => upperMethods.has(m))
            if (spreadObj?.path && paths.length === 0) paths = spreadObj.path
            continue
        }
        if (prop.type !== "Property" || prop.computed) continue
        const name = keyName(prop.key)
        if (name === "method") methods = resolveMethodValues(prop.value, env)
        else if (name === "path") paths = resolvePathValues(prop.value, env, objects)
    }
    for (const method of methods) {
        for (const path of paths) addRoute(method, path)
    }
}

/** Verify RestRoutes, OAuthRestRoutes, query parameters and generated schema fields against OpenAPI */
function verifyTypedRestRoutes(
    /** @type {any} */ contract,
    /** @type {ReturnType<typeof parseRestRoutesFile>} */ parsedRest,
    /** @type {any} */ corrections,
    /** @type {string[]} */ errors,
) {
    const openApiBotKeys = Object.keys(contract.openapi.botRoutes)
    const openApiBotSet = new Set(openApiBotKeys)
    const openApiOAuthKeys = Object.keys(contract.openapi.oauthRoutes)
    for (const [name, expected, actual] of /** @type {const} */ ([
        ["RestRoutes", contract.openapi.botRoutes, parsedRest.restRoutes],
        ["OAuthRestRoutes", contract.openapi.oauthRoutes, parsedRest.oauthRoutes],
    ])) {
        for (const key of Object.keys(expected)) {
            const query = actual.get(key)
            if (!query) {
                errors.push(`OpenAPI route missing from ${name}: ${key}`)
                continue
            }
            const params = expected[key].query ?? []
            for (const param of params)
                if (!query.has(param)) errors.push(`OpenAPI query parameter missing from ${name} on ${key}: ${param}`)
            for (const param of query)
                if (!params.includes(param)) errors.push(`Extra query parameter in ${name} on ${key}: ${param}`)
        }
        for (const key of actual.keys())
            if (!Object.hasOwn(expected, key)) errors.push(`Extra route in ${name} not in OpenAPI: ${key}`)
    }

    /** @type {Map<string, Set<string>>} */
    const removedByCorrections = new Map()
    for (const item of corrections.schemas ?? []) {
        const names = Array.isArray(item.schema) ? item.schema : [item.schema]
        for (const name of names) {
            if (!Array.isArray(item.remove)) continue
            let set = removedByCorrections.get(name)
            if (!set) {
                set = new Set()
                removedByCorrections.set(name, set)
            }
            for (const prop of item.remove) set.add(prop)
        }
    }
    let schemasChecked = 0
    for (const [schemaName, sdkProps] of parsedRest.schemas) {
        const upstreamProps = contract.openapi.schemas[schemaName]
        if (!upstreamProps) continue
        schemasChecked++
        const removed = removedByCorrections.get(schemaName) ?? new Set()
        for (const prop of upstreamProps) {
            if (!removed.has(prop) && !sdkProps.has(prop))
                errors.push(`OpenAPI schema field missing from src/rest-routes.ts ${schemaName}.${prop}`)
        }
        const upstreamSet = new Set(upstreamProps)
        for (const prop of sdkProps) {
            if (!upstreamSet.has(prop))
                errors.push(`Extra schema field in src/rest-routes.ts not in OpenAPI ${schemaName}.${prop}`)
        }
    }
    return { openApiBotKeys, openApiBotSet, oauthRoutesVerified: openApiOAuthKeys.length, schemasChecked }
}

/** Verify core OpenAPI response schema fields are referenced in src/internal/ decoders or tracked in exclusions */
function verifyCoreDecoderFields(
    /** @type {any} */ contract,
    /** @type {ReturnType<typeof sectionExclusions>} */ schemaFieldExcl,
    /** @type {string[]} */ errors,
) {
    const internalSrc = globSync("src/internal/**/*.ts", { cwd: sdkRoot })
        .filter((file) => !file.replaceAll("\\", "/").startsWith("src/internal/testing/"))
        .map((file) => readFileSync(resolve(sdkRoot, file), "utf8"))
        .join("\n")
    const usedFieldExcl = new Set()
    let coreFieldsChecked = 0
    for (const schemaName of coreOpenApiSchemas) {
        const props = contract.openapi.schemas[schemaName]
        if (!props) {
            errors.push(`Core OpenAPI schema missing from pinned OpenAPI document: ${schemaName}`)
            continue
        }
        for (const prop of props) {
            coreFieldsChecked++
            const key = `${schemaName}.${prop}`
            const referenced = new RegExp(`(?:\\.${prop}\\b|["']${prop}["'])`).test(internalSrc)
            if (!referenced) {
                if (schemaFieldExcl.all.has(key)) usedFieldExcl.add(key)
                else errors.push(`Core OpenAPI schema field unread in src/internal/ and unlisted in exclusions: ${key}`)
            } else if (schemaFieldExcl.all.has(key)) {
                errors.push(`Stale openapiSchemaFields exclusion (now referenced in src/internal/): ${key}`)
            }
        }
    }
    for (const key of schemaFieldExcl.all) {
        if (!usedFieldExcl.has(key)) errors.push(`Stale openapiSchemaFields exclusion: ${key}`)
    }
    return coreFieldsChecked
}

/** Matrix 4: Verify OpenAPI bot routes, query params, rest-routes.ts schemas and internal SDK coverage */
function verifyOpenApiMatrix(/** @type {any} */ contract, /** @type {any} */ exclusions) {
    const restRoutesSource = readFileSync(resolve(sdkRoot, "src/rest-routes.ts"), "utf8")
    const corrections = JSON.parse(readFileSync(defaultCorrectionsPath, "utf8"))
    const parsedRest = parseRestRoutesFile(restRoutesSource)
    const internalRoutes = scanSdkInternalRestRoutes()

    const routeExcl = sectionExclusions(exclusions, "openapiRoutes")
    const schemaFieldExcl = sectionExclusions(exclusions, "openapiSchemaFields")
    /** @type {string[]} */
    const errors = []
    for (const dup of [...routeExcl.duplicates, ...schemaFieldExcl.duplicates]) {
        errors.push(`Duplicate exclusion in plannedParity and intentionalExclusions: ${dup}`)
    }

    const typed = verifyTypedRestRoutes(contract, parsedRest, corrections, errors)

    const limits = contract.openapi.groupDmRecipients
    const groupDm = readFileSync(resolve(sdkRoot, "src/internal/group-dm.ts"), "utf8")
    const { maxGroupRecipients } = parseTsConstants(groupDm).values
    if (
        limits?.minItems !== 0 ||
        !Number.isSafeInteger(maxGroupRecipients) ||
        limits?.maxItems !== maxGroupRecipients
    ) {
        errors.push(
            `CreatePrivateChannelRequest.recipients allows ${limits?.minItems} through ${limits?.maxItems} recipients, directMessages.openGroup allows 0 through ${maxGroupRecipients}`,
        )
    }

    const usedRouteExcl = new Set()
    let coveredByInternal = 0
    for (const key of typed.openApiBotKeys) {
        if (internalRoutes.has(key)) {
            coveredByInternal++
            if (routeExcl.all.has(key))
                errors.push(`Stale openapiRoutes exclusion (now implemented in src/internal/): ${key}`)
        } else if (routeExcl.all.has(key)) {
            usedRouteExcl.add(key)
        } else {
            errors.push(`Bot-accessible OpenAPI route has no high-level SDK method or exclusion: ${key}`)
        }
    }
    for (const key of routeExcl.all) {
        if (!typed.openApiBotSet.has(key))
            errors.push(`Stale openapiRoutes exclusion (not in pinned OpenAPI bot surface): ${key}`)
        else if (!usedRouteExcl.has(key) && !internalRoutes.has(key))
            errors.push(`Unused openapiRoutes exclusion: ${key}`)
    }

    const coreFieldsChecked = verifyCoreDecoderFields(contract, schemaFieldExcl, errors)

    return {
        name: "OpenAPI Bot Routes and Schema Fields",
        passed: errors.length === 0,
        errors,
        stats: {
            botRoutesVerified: typed.openApiBotKeys.length,
            oauthRoutesVerified: typed.oauthRoutesVerified,
            internalRoutesCovered: coveredByInternal,
            restSchemasVerified: typed.schemasChecked,
            coreFieldsVerified: coreFieldsChecked,
            plannedCount: Object.keys(routeExcl.planned).length + Object.keys(schemaFieldExcl.planned).length,
            intentionalCount:
                Object.keys(routeExcl.intentional).length + Object.keys(schemaFieldExcl.intentional).length,
        },
    }
}

/** Matrix 5: Verify pin freshness across manifest.json, fluxer-pin.ts, fluxer-contract-sources.json and fixtures */
function verifyPinFreshnessMatrix(/** @type {any} */ manifest, /** @type {any} */ sources) {
    const fluxerPinSource = readFileSync(resolve(sdkRoot, "src/internal/fluxer-pin.ts"), "utf8")
    const pinValues = parseTsConstants(fluxerPinSource).values
    const gatewayDocs = JSON.parse(readFileSync(defaultGatewayDocsPath, "utf8"))
    const openApiExamples = JSON.parse(readFileSync(defaultOpenApiExamplesPath, "utf8"))
    const restRoutesHeader = readFileSync(resolve(sdkRoot, "src/rest-routes.ts"), "utf8").slice(0, 600)

    /** @type {string[]} */
    const errors = []
    if (pinValues.pinnedFluxerRepository !== manifest.repository) {
        errors.push(
            `pinnedFluxerRepository (${pinValues.pinnedFluxerRepository}) disagrees with manifest.json (${manifest.repository})`,
        )
    }
    if (pinValues.pinnedFluxerCommit !== manifest.commit) {
        errors.push(
            `pinnedFluxerCommit (${pinValues.pinnedFluxerCommit}) disagrees with manifest.json (${manifest.commit})`,
        )
    }
    if (sources.repository !== manifest.repository) {
        errors.push(
            `fluxer-contract-sources.json repository (${sources.repository}) disagrees with manifest.json (${manifest.repository})`,
        )
    }
    if (sources.commit !== manifest.commit) {
        errors.push(
            `fluxer-contract-sources.json commit (${sources.commit}) disagrees with manifest.json (${manifest.commit}): Run node projects/sdk/scripts/fluxer-parity.mjs --sync`,
        )
    }
    if (
        sources.openapi?.path !== manifest.files?.openapi?.path ||
        sources.openapi?.sha256 !== manifest.files?.openapi?.sha256
    ) {
        errors.push(
            "fluxer-contract-sources.json openapi digest disagrees with manifest.json: Run node projects/sdk/scripts/fluxer-parity.mjs --sync",
        )
    }
    if (gatewayDocs.source?.commit !== manifest.commit || gatewayDocs.source?.sha256 !== manifest.gatewayDocs?.sha256) {
        errors.push("gateway-docs.json source pin disagrees with manifest.json")
    }
    if (
        openApiExamples.source?.commit !== manifest.commit ||
        openApiExamples.source?.sha256 !== manifest.files?.openapi?.sha256
    ) {
        errors.push("openapi-examples.json source pin disagrees with manifest.json")
    }
    if (!restRoutesHeader.includes(`${manifest.repository}@${manifest.commit}`)) {
        errors.push("src/rest-routes.ts header does not reference manifest.json's pinned repository and commit")
    }

    return {
        name: "Pin Freshness",
        passed: errors.length === 0,
        errors,
        stats: {
            commit: manifest.commit,
            contractFilesPinned: (sources.files ?? []).length + 1,
            plannedCount: 0,
            intentionalCount: 0,
        },
    }
}

/** Count entries inside a nested category map */
function countNestedEntries(/** @type {Record<string, Record<string, unknown>>} */ section) {
    let total = 0
    for (const entries of Object.values(section ?? {})) total += Object.keys(entries ?? {}).length
    return total
}

/**
 * Run all five offline Fluxer contract parity matrices
 * @param {{ cacheDir?: string, exclusions?: any, exclusionsPath?: string, manifestPath?: string, requireCache?: boolean, sourcesPath?: string }} [options]
 */
export async function verifyFluxerParity({
    cacheDir = upstreamCachePath,
    exclusions,
    exclusionsPath = defaultExclusionsPath,
    manifestPath = defaultManifestPath,
    requireCache = false,
    sourcesPath = defaultSourcesPath,
} = {}) {
    const started = performance.now()
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"))
    const loadedExclusions = exclusions ?? JSON.parse(await readFile(exclusionsPath, "utf8"))
    const { mode, sources, contract, missingCacheFiles } = await loadPinnedContract({
        cacheDir,
        requireCache,
        sourcesPath,
    })

    const matrices = [
        verifyErrorCodesMatrix(contract, loadedExclusions),
        verifyDomainConstantsMatrix(contract, loadedExclusions),
        verifyGatewayMatrix(contract, loadedExclusions),
        verifyOpenApiMatrix(contract, loadedExclusions),
        verifyPinFreshnessMatrix(manifest, sources),
    ]

    const passed = matrices.every((matrix) => matrix.passed)
    const elapsedMs = Math.round(performance.now() - started)

    return {
        passed,
        commit: manifest.commit,
        sourceMode: mode,
        missingCacheFiles,
        elapsedMs,
        plannedParityCount: countNestedEntries(loadedExclusions.plannedParity),
        intentionalExclusionsCount: countNestedEntries(loadedExclusions.intentionalExclusions),
        plannedParity: loadedExclusions.plannedParity ?? {},
        matrices,
    }
}

/**
 * Format a parity verification result for human-readable terminal output
 * @param {Awaited<ReturnType<typeof verifyFluxerParity>>} result
 * @param {{ summary?: boolean, report?: boolean }} [options]
 */
export function formatParityReport(result, { summary = false, report = false } = {}) {
    /** @type {string[]} */
    const lines = []
    const statusWord = result.passed ? "PASSED" : "FAILED"
    lines.push(
        `Fluxer contract parity ${statusWord} at ${result.commit.slice(0, 12)} (${result.sourceMode}, ${result.elapsedMs}ms)`,
    )
    lines.push(
        `Tracked gaps: ${result.plannedParityCount} plannedParity, ${result.intentionalExclusionsCount} intentionalExclusions`,
    )
    for (const matrix of result.matrices) {
        const marker = matrix.passed ? "PASS" : "FAIL"
        const errSuffix = matrix.errors.length > 0 ? ` (${matrix.errors.length} failures)` : ""
        lines.push(`  [${marker}] ${matrix.name}${errSuffix}`)
        if (!summary && matrix.errors.length > 0) {
            for (const err of matrix.errors) lines.push(`    - ${err}`)
        }
    }
    if (report) {
        lines.push("")
        lines.push(`Remaining plannedParity items (${result.plannedParityCount}):`)
        for (const [section, entries] of Object.entries(result.plannedParity)) {
            const keys = Object.keys(entries ?? {}).sort(compare)
            if (keys.length === 0) continue
            lines.push(`  ${section} (${keys.length}):`)
            for (const key of keys) lines.push(`    - ${key}: ${entries[key]}`)
        }
    }
    return lines.join("\n")
}

async function main() {
    const args = new Set(process.argv.slice(2))
    if (args.has("--sync")) {
        const synced = await syncFluxerContractSources()
        if (args.has("--json")) {
            console.log(JSON.stringify({ action: "sync", ...synced }, null, 2))
        } else {
            console.log(
                `Synced ${synced.fileCount} pinned Fluxer contract sources at ${synced.commit.slice(0, 12)} (${synced.downloaded.length} downloaded) into ${relative(process.cwd(), defaultSourcesPath)}`,
            )
        }
        return
    }

    const result = await verifyFluxerParity({ requireCache: args.has("--require-cache") })
    if (args.has("--json")) {
        console.log(JSON.stringify(result, null, 2))
    } else {
        console.log(formatParityReport(result, { summary: args.has("--summary"), report: args.has("--report") }))
    }
    if (!result.passed) process.exitCode = 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    await main()
}
