// @ts-check
// AST offline network-isolation lint for SDK source: node scripts/network-isolation.mjs
// Verifies that no module under projects/sdk/src/ outside the sanctioned transport seam directly imports Node network
// modules (node:http, node:https, node:http2, node:net, node:tls, node:dgram, node:dns, ws, undici) or references global
// fetch, WebSocket or XMLHttpRequest. Checks its own samples first so a broken scanner cannot pass by finding nothing
import { globSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const sdkPackageUrl = new URL("../sdk/package.json", import.meta.url)
const sdkSrcRoot = fileURLToPath(new URL("../sdk/src/", import.meta.url))
const sdkRequire = createRequire(sdkPackageUrl)
// Vitest bundles an ESTree parser (oxc) that parses TypeScript natively in-process
/** @type {{ parseAst: (input: string, options?: { lang?: "ts" | "js" }) => any }} */
const { parseAst } = await import(pathToFileURL(sdkRequire.resolve("vitest/node")).href)

const bannedModules = new Set([
    "http",
    "node:http",
    "https",
    "node:https",
    "http2",
    "node:http2",
    "net",
    "node:net",
    "tls",
    "node:tls",
    "dgram",
    "node:dgram",
    "dns",
    "node:dns",
    "dns/promises",
    "node:dns/promises",
    "ws",
    "undici",
])

const bannedGlobals = new Set(["fetch", "WebSocket", "XMLHttpRequest"])
const globalObjects = new Set(["globalThis", "global", "window", "self"])
const typeAnnotationKeys = new Set(["typeAnnotation", "returnType", "typeParameters", "superTypeArguments"])
const declarationParents = new Set(["FunctionDeclaration", "FunctionExpression", "ClassDeclaration", "ClassExpression"])
const nonValueParents = new Set([
    "ImportSpecifier",
    "ImportDefaultSpecifier",
    "ImportNamespaceSpecifier",
    "ExportSpecifier",
    "LabeledStatement",
    "BreakStatement",
    "ContinueStatement",
    "ObjectPattern",
    "ArrayPattern",
    "RestElement",
])

/**
 * Sanctioned transport seam files under projects/sdk/src/, each allowed only the exact capability it wraps.
 * Every other SDK source module must route HTTP and WebSocket traffic through src/internal/transport/ so caller
 * transports and offline test doubles intercept all network I/O
 */
export const allowedTransportSeams = new Map([
    // Single HTTP transport seam wrapping globalThis.fetch for REST, discovery, OAuth, webhooks and transfers
    ["internal/transport/http.ts", new Set(["global:fetch"])],
    // Single WebSocket transport seam wrapping ws for gateway sessions (never Node's built-in WebSocket)
    ["internal/transport/socket.ts", new Set(["module:ws"])],
    // Local HTTP server seam wrapping node:http for the multi-host REST rate-limit coordinator sidecar
    ["internal/transport/coordinator-server.ts", new Set(["module:http"])],
])

/** @param {unknown} value */
function isNode(value) {
    return (
        typeof value === "object" &&
        value !== null &&
        typeof (/** @type {{ type?: unknown }} */ (value).type) === "string"
    )
}

/** @param {any} node */
function staticString(node) {
    if (!isNode(node)) return undefined
    if (node.type === "Literal" && typeof node.value === "string") return node.value
    if (node.type === "TemplateLiteral" && node.expressions?.length === 0 && node.quasis?.length === 1)
        return node.quasis[0]?.value?.cooked ?? node.quasis[0]?.value?.raw
    return undefined
}

/** @param {any} key */
function propertyKeyName(key) {
    if (!isNode(key)) return undefined
    if (key.type === "Identifier") return key.name
    return staticString(key)
}

/** @param {any} node */
function isGlobalObject(node) {
    return isNode(node) && node.type === "Identifier" && globalObjects.has(node.name)
}

/**
 * Collect binding names introduced by an ESTree pattern
 * @param {any} pattern
 * @param {Set<string>} target
 */
function collectPatternNames(pattern, target) {
    if (!isNode(pattern)) return
    switch (pattern.type) {
        case "Identifier":
            target.add(pattern.name)
            break
        case "RestElement":
            collectPatternNames(pattern.argument, target)
            break
        case "AssignmentPattern":
            collectPatternNames(pattern.left, target)
            break
        case "ArrayPattern":
            for (const element of pattern.elements ?? []) collectPatternNames(element, target)
            break
        case "ObjectPattern":
            for (const property of pattern.properties ?? []) {
                if (property.type === "RestElement") collectPatternNames(property.argument, target)
                else if (property.type === "Property") collectPatternNames(property.value, target)
            }
            break
    }
}

/**
 * Collect declared identifiers directly owned by a block or program scope
 * @param {any[]} statements
 * @param {Set<string>} target
 */
function collectStatementBindings(statements, target) {
    for (const statement of statements) {
        if (!isNode(statement)) continue
        if (statement.type === "VariableDeclaration") {
            for (const declarator of statement.declarations ?? []) collectPatternNames(declarator.id, target)
        } else if (
            (statement.type === "FunctionDeclaration" || statement.type === "ClassDeclaration") &&
            statement.id?.type === "Identifier"
        ) {
            target.add(statement.id.name)
        } else if (statement.type === "ImportDeclaration") {
            for (const specifier of statement.specifiers ?? []) {
                if (specifier.local?.type === "Identifier") target.add(specifier.local.name)
            }
        } else if (
            (statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration") &&
            statement.declaration
        ) {
            collectStatementBindings([statement.declaration], target)
        }
    }
}

/** Build the lexical scope introduced by a node, or undefined when the node introduces none @param {any} node */
function scopeForNode(node) {
    if (node.type === "Program" || node.type === "BlockStatement") {
        /** @type {Set<string>} */
        const scope = new Set()
        collectStatementBindings(node.body ?? [], scope)
        return scope
    }
    if (
        node.type === "FunctionDeclaration" ||
        node.type === "FunctionExpression" ||
        node.type === "ArrowFunctionExpression"
    ) {
        /** @type {Set<string>} */
        const scope = new Set()
        if (node.id?.type === "Identifier") scope.add(node.id.name)
        for (const param of node.params ?? []) {
            collectPatternNames(param.type === "TSParameterProperty" ? param.parameter : param, scope)
        }
        return scope
    }
    if (node.type === "CatchClause") {
        /** @type {Set<string>} */
        const scope = new Set()
        collectPatternNames(node.param, scope)
        return scope
    }
    if (node.type === "ForStatement" || node.type === "ForInStatement" || node.type === "ForOfStatement") {
        /** @type {Set<string>} */
        const scope = new Set()
        const init = node.type === "ForStatement" ? node.init : node.left
        if (init?.type === "VariableDeclaration") collectStatementBindings([init], scope)
        return scope
    }
    return undefined
}

/** Collect simple string-literal const bindings so const mod = "node:http"; import(mod) is caught @param {any} program */
function collectStringConstants(program) {
    /** @type {Map<string, string | null>} */
    const constants = new Map()
    /** @param {any} node */
    const visit = (node) => {
        if (node.type === "VariableDeclaration" && node.kind === "const") {
            for (const declarator of node.declarations ?? []) {
                if (declarator.id?.type !== "Identifier") continue
                const text = staticString(declarator.init)
                if (text === undefined) continue
                const existing = constants.get(declarator.id.name)
                if (existing === undefined) constants.set(declarator.id.name, text)
                else if (existing !== text) constants.set(declarator.id.name, null)
            }
        }
        for (const [key, value] of Object.entries(node)) {
            if (key === "start" || key === "end") continue
            if (Array.isArray(value)) {
                for (const item of value) if (isNode(item)) visit(item)
            } else if (isNode(value)) visit(value)
        }
    }
    visit(program)
    return constants
}

/**
 * Resolve a static string literal or unique string const identifier
 * @param {any} node
 * @param {Map<string, string | null>} constants
 */
function resolvedString(node, constants) {
    const literal = staticString(node)
    if (literal !== undefined) return literal
    if (isNode(node) && node.type === "Identifier") {
        const value = constants.get(node.name)
        return typeof value === "string" ? value : undefined
    }
    return undefined
}

/** Normalize a banned module specifier to its canonical capability key @param {string} specifier */
function moduleCapability(specifier) {
    return `module:${specifier.replace(/^node:/, "")}`
}

/**
 * Check whether an AST node is a TypeScript type-only construct whose children should not be treated as runtime values
 * @param {any} node
 */
function isTypeOnlyNode(node) {
    if (!isNode(node) || !node.type.startsWith("TS")) return false
    return (
        node.type !== "TSAsExpression" &&
        node.type !== "TSSatisfiesExpression" &&
        node.type !== "TSNonNullExpression" &&
        node.type !== "TSTypeAssertion" &&
        node.type !== "TSInstantiationExpression" &&
        node.type !== "TSParameterProperty"
    )
}

/**
 * Check whether an identifier sits in a declaration, property key or pattern position rather than a global value read
 * @param {any} parent
 * @param {string | undefined} parentKey
 */
function isNonValuePosition(parent, parentKey) {
    if (!parent) return false
    if (nonValueParents.has(parent.type)) return true
    if (parent.type === "Property" && parentKey === "key" && !parent.computed && !parent.shorthand) return true
    if (parent.type === "MemberExpression" && parentKey === "property" && !parent.computed) return true
    if (parent.type === "VariableDeclarator" && parentKey === "id") return true
    if (parent.type === "AssignmentPattern" && parentKey === "left") return true
    if (declarationParents.has(parent.type) && parentKey === "id") return true
    if (
        (parent.type === "MethodDefinition" || parent.type === "PropertyDefinition") &&
        parentKey === "key" &&
        !parent.computed
    )
        return true
    return false
}

/**
 * Report static imports, dynamic imports, require() and process.getBuiltinModule() of banned network modules
 * @param {any} node
 * @param {Map<string, string | null>} constants
 * @param {(offset: number, capability: string, detail: string) => void} record
 */
function checkModuleLoad(node, constants, record) {
    if (
        (node.type === "ImportDeclaration" ||
            node.type === "ExportNamedDeclaration" ||
            node.type === "ExportAllDeclaration") &&
        node.source
    ) {
        const mod = staticString(node.source)
        if (mod !== undefined && bannedModules.has(mod)) {
            record(node.start, moduleCapability(mod), `direct import of network module ${JSON.stringify(mod)}`)
        }
        return
    }
    if (node.type === "ImportExpression") {
        const mod = resolvedString(node.source, constants)
        if (mod !== undefined && bannedModules.has(mod)) {
            record(node.start, moduleCapability(mod), `dynamic import of network module ${JSON.stringify(mod)}`)
        }
        return
    }
    if (node.type !== "CallExpression") return
    const firstArg = resolvedString(node.arguments?.[0], constants)
    if (firstArg === undefined || !bannedModules.has(firstArg)) return
    const callee = node.callee
    if (callee?.type === "Identifier" && callee.name === "require") {
        record(node.start, moduleCapability(firstArg), `require of network module ${JSON.stringify(firstArg)}`)
    } else if (
        callee?.type === "MemberExpression" &&
        !callee.computed &&
        callee.property?.type === "Identifier" &&
        callee.property.name === "getBuiltinModule"
    ) {
        record(node.start, moduleCapability(firstArg), `process.getBuiltinModule(${JSON.stringify(firstArg)})`)
    }
}

/**
 * Report direct or destructured access to global fetch, WebSocket or XMLHttpRequest
 * @param {{ node: any, parent: any, parentKey: string | undefined, constants: Map<string, string | null>, isShadowed: (name: string) => boolean, record: (offset: number, capability: string, detail: string) => void }} context
 */
function checkGlobalAccess({ node, parent, parentKey, constants, isShadowed, record }) {
    if (
        node.type === "VariableDeclarator" &&
        node.id?.type === "ObjectPattern" &&
        isGlobalObject(node.init) &&
        !isShadowed(node.init.name)
    ) {
        for (const property of node.id.properties ?? []) {
            if (property.type !== "Property") continue
            const name = property.computed ? resolvedString(property.key, constants) : propertyKeyName(property.key)
            if (name !== undefined && bannedGlobals.has(name)) {
                record(property.start, `global:${name}`, `destructured ${node.init.name}.${name}`)
            }
        }
        return
    }
    if (node.type === "MemberExpression" && isGlobalObject(node.object) && !isShadowed(node.object.name)) {
        const name = node.computed ? resolvedString(node.property, constants) : propertyKeyName(node.property)
        if (name !== undefined && bannedGlobals.has(name)) {
            record(node.start, `global:${name}`, `direct reference to ${node.object.name}.${name}`)
        }
        return
    }
    if (
        node.type === "Identifier" &&
        bannedGlobals.has(node.name) &&
        !isShadowed(node.name) &&
        !isNonValuePosition(parent, parentKey)
    ) {
        const detail =
            parent?.type === "NewExpression" && parentKey === "callee"
                ? `new ${node.name}()`
                : parent?.type === "CallExpression" && parentKey === "callee"
                  ? `direct call to global ${node.name}()`
                  : `direct reference to global ${node.name}`
        record(node.start, `global:${node.name}`, detail)
    }
}

/**
 * Scan one TypeScript source text for direct network module imports and global network API references
 * @param {string} source
 * @param {string} [file]
 * @param {ReadonlyMap<string, ReadonlySet<string>>} [allowlist]
 * @returns {{ violations: string[], matchedCapabilities: Set<string> }}
 */
export function scanSource(source, file = "sample.ts", allowlist = allowedTransportSeams) {
    const normalizedFile = file.replaceAll("\\", "/")
    const allowed = allowlist.get(normalizedFile)
    const lineStarts = [0]
    for (let index = 0; index < source.length; index++) if (source[index] === "\n") lineStarts.push(index + 1)
    /** @param {number} offset */
    const lineOf = (offset) => {
        let low = 0
        let high = lineStarts.length - 1
        while (low < high) {
            const middle = Math.ceil((low + high) / 2)
            if (lineStarts[middle] <= offset) low = middle
            else high = middle - 1
        }
        return low + 1
    }

    const program = parseAst(source, { lang: "ts" })
    const constants = collectStringConstants(program)
    /** @type {string[]} */
    const violations = []
    /** @type {Set<string>} */
    const matchedCapabilities = new Set()

    /**
     * @param {number} offset
     * @param {string} capability
     * @param {string} detail
     */
    const record = (offset, capability, detail) => {
        if (allowed?.has(capability)) {
            matchedCapabilities.add(capability)
            return
        }
        violations.push(`${normalizedFile}:${lineOf(offset)} ${detail}`)
    }

    /** @type {Set<string>[]} */
    const scopes = []
    /** @param {string} name */
    const isShadowed = (name) => scopes.some((scope) => scope.has(name))

    /**
     * @param {any} node
     * @param {any} parent
     * @param {string | undefined} parentKey
     */
    const visit = (node, parent, parentKey) => {
        if (isTypeOnlyNode(node)) return
        const addedScope = scopeForNode(node)
        if (addedScope) scopes.push(addedScope)
        try {
            checkModuleLoad(node, constants, record)
            checkGlobalAccess({ node, parent, parentKey, constants, isShadowed, record })
            for (const [key, value] of Object.entries(node)) {
                if (key === "start" || key === "end" || typeAnnotationKeys.has(key)) continue
                if (Array.isArray(value)) {
                    for (const item of value) if (isNode(item)) visit(item, node, key)
                } else if (isNode(value)) visit(value, node, key)
            }
        } finally {
            if (addedScope) scopes.pop()
        }
    }

    visit(program, undefined, undefined)
    return { violations, matchedCapabilities }
}

/**
 * Scan every .ts file under a source root and verify no unauthorized network access and no stale allowlist entries
 * @param {string} [root]
 * @param {ReadonlyMap<string, ReadonlySet<string>>} [allowlist]
 */
export function checkNetworkIsolation(root = sdkSrcRoot, allowlist = allowedTransportSeams) {
    const files = globSync("**/*.ts", { cwd: root })
        .map((file) => file.replaceAll("\\", "/"))
        .sort()
    /** @type {string[]} */
    const problems = []
    if (files.length === 0) problems.push(`No TypeScript source files found under ${root}`)

    const fileSet = new Set(files)
    for (const [allowedFile, capabilities] of allowlist) {
        if (!fileSet.has(allowedFile)) {
            problems.push(`Allowed transport seam ${allowedFile} no longer exists under ${root}`)
            continue
        }
        const source = readFileSync(resolve(root, allowedFile), "utf8")
        const { violations, matchedCapabilities } = scanSource(source, allowedFile, allowlist)
        problems.push(...violations)
        for (const capability of capabilities) {
            if (!matchedCapabilities.has(capability)) {
                problems.push(
                    `Allowed transport seam ${allowedFile} no longer uses ${capability}, remove the stale exemption`,
                )
            }
        }
    }

    for (const file of files) {
        if (allowlist.has(file)) continue
        const source = readFileSync(resolve(root, file), "utf8")
        problems.push(...scanSource(source, file, allowlist).violations)
    }

    return { filesCount: files.length, problems }
}

/** Scanner samples: Each flagged sample must report at least one violation and each accepted one none */
export function selfTest() {
    const flagged = [
        'import http from "node:http"\nvoid http',
        'import { request } from "node:https"\nvoid request',
        'import { connect } from "node:net"\nvoid connect',
        'import tls from "node:tls"\nvoid tls',
        'import WebSocket from "ws"\nvoid WebSocket',
        'export { request } from "node:https"',
        'export async function load() { return import("node:http") }',
        'const mod = "node:tls"\nexport const x = import(mod)',
        'export const h = require("node:http")',
        'export const n = process.getBuiltinModule("node:net")',
        'export function run() { return fetch("https://example.invalid") }',
        'export function run() { return globalThis.fetch("https://example.invalid") }',
        'export function run() { return globalThis["fetch"]("https://example.invalid") }',
        "export const { fetch: f } = globalThis",
        'export function open() { return new WebSocket("wss://example.invalid") }',
        'export function open() { return new globalThis.WebSocket("wss://example.invalid") }',
        "export function open() { return new XMLHttpRequest() }",
    ]
    const accepted = [
        "export const guilds = { fetch: (id: string) => id }",
        "export function run(client: { guilds: { fetch: (id: string) => string } }) { return client.guilds.fetch('1') }",
        "export function validate(options: { fetch?: () => void }) { const { fetch } = options; return typeof fetch }",
        "export function wrap(fetch: (url: string) => Promise<Response>) { return fetch('https://example.invalid') }",
        "export type CustomFetch = typeof globalThis extends { fetch: infer F } ? F : never",
        "export interface TransportOptions { readonly fetch?: (url: string) => Promise<Response> }",
    ]

    /** @type {string[]} */
    const errors = []
    for (const sample of flagged) {
        if (scanSource(sample, "internal/example.ts").violations.length === 0) {
            errors.push(`Scanner sample was not reported: ${JSON.stringify(sample)}`)
        }
    }
    for (const sample of accepted) {
        const result = scanSource(sample, "internal/example.ts").violations
        if (result.length !== 0) {
            errors.push(`Scanner sample wrongly reported (${result.join(", ")}): ${JSON.stringify(sample)}`)
        }
    }
    // Verify sanctioned transport seams accept only their own capability and still reject other network APIs
    if (
        scanSource("export const f = () => globalThis.fetch('x')", "internal/transport/http.ts").violations.length !== 0
    ) {
        errors.push("Transport seam internal/transport/http.ts should allow globalThis.fetch")
    }
    if (scanSource('import "node:http"', "internal/transport/http.ts").violations.length === 0) {
        errors.push("Transport seam internal/transport/http.ts must still reject node:http")
    }
    if (
        scanSource(
            'import WebSocket from "ws"\nexport const s = new WebSocket("wss://x")',
            "internal/transport/socket.ts",
        ).violations.length !== 0
    ) {
        errors.push("Transport seam internal/transport/socket.ts should allow ws")
    }
    if (
        scanSource('export const s = new WebSocket("wss://x")', "internal/transport/socket.ts").violations.length === 0
    ) {
        errors.push("Transport seam internal/transport/socket.ts must reject global WebSocket without ws import")
    }
    return errors
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const errors = selfTest()
    const { filesCount, problems } = checkNetworkIsolation()
    const allProblems = [...errors, ...problems]
    if (allProblems.length > 0) {
        console.error(
            `Unauthorized direct network access found outside projects/sdk/src/internal/transport/:\n${allProblems.join("\n")}`,
        )
        process.exitCode = 1
    } else {
        console.log(`Network isolation verified across ${filesCount} SDK source files`)
    }
}
