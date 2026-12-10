import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { isBuiltin } from "node:module"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { parseAst } from "vitest/node"

const sdk = fileURLToPath(new URL("../../", import.meta.url))

function staticString(node) {
    if (!node || typeof node !== "object") return undefined
    if (node.type === "Literal" && typeof node.value === "string") return node.value
    if (node.type === "TemplateLiteral" && node.expressions?.length === 0 && node.quasis?.length === 1)
        return node.quasis[0]?.value?.cooked ?? node.quasis[0]?.value?.raw
    return undefined
}

/** Extract static and dynamic module specifiers from one emitted JavaScript file without matching comments */
function moduleSpecifiers(source) {
    const program = parseAst(source, { lang: "js" })
    const specifiers = []
    const visit = (node) => {
        if (!node || typeof node !== "object") return
        if (
            (node.type === "ImportDeclaration" ||
                node.type === "ExportNamedDeclaration" ||
                node.type === "ExportAllDeclaration") &&
            node.source
        ) {
            const value = staticString(node.source)
            if (value !== undefined) specifiers.push(value)
        } else if (node.type === "ImportExpression") {
            const value = staticString(node.source)
            if (value !== undefined) specifiers.push(value)
        } else if (
            node.type === "CallExpression" &&
            node.callee?.type === "Identifier" &&
            node.callee.name === "require"
        ) {
            const value = staticString(node.arguments?.[0])
            if (value !== undefined) specifiers.push(value)
        }
        for (const [key, value] of Object.entries(node)) {
            if (key === "start" || key === "end") continue
            if (Array.isArray(value)) {
                for (const item of value) visit(item)
            } else if (value && typeof value === "object") {
                visit(value)
            }
        }
    }
    visit(program)
    return specifiers
}

function matchesPackage(specifier, name) {
    return specifier === name || specifier.startsWith(`${name}/`)
}

function matchesNodeBuiltin(specifier, name) {
    return matchesPackage(specifier, `node:${name}`) || matchesPackage(specifier, name)
}

function isCoreForbiddenExternal(specifier) {
    return (
        specifier.startsWith("node:") ||
        isBuiltin(specifier) ||
        matchesPackage(specifier, "ws") ||
        matchesPackage(specifier, "effect") ||
        matchesPackage(specifier, "neverthrow")
    )
}

const edgeForbiddenBuiltins = ["fs", "http", "child_process", "crypto", "zlib"]

function isEdgeForbiddenExternal(specifier) {
    return (
        matchesPackage(specifier, "ws") ||
        matchesPackage(specifier, "effect") ||
        matchesPackage(specifier, "neverthrow") ||
        edgeForbiddenBuiltins.some((name) => matchesNodeBuiltin(specifier, name))
    )
}

function isHealthForbiddenExternal(specifier) {
    return (
        matchesPackage(specifier, "ws") ||
        matchesPackage(specifier, "effect") ||
        matchesPackage(specifier, "neverthrow")
    )
}

function isRuntimeForbiddenLocal(distRelative) {
    return (
        distRelative === "testing.js" ||
        distRelative === "effect-testing.js" ||
        distRelative.startsWith("internal/testing/") ||
        distRelative === "cli.js" ||
        distRelative === "internal/dev-command.js" ||
        distRelative.startsWith("internal/simulate-")
    )
}

function formatChain(packageRoot, parents, file, tail) {
    const chain = []
    let current = file
    while (current !== null) {
        chain.push(relative(packageRoot, current).replaceAll("\\", "/"))
        current = parents.get(current) ?? null
    }
    chain.reverse()
    if (tail !== undefined) chain.push(tail)
    return chain.join(" -> ")
}

/** Walk the emitted dist/ runtime graph from one entry point via BFS and record local files and external specifiers */
function walkDistGraph(packageRoot, entryFile) {
    const distRoot = join(packageRoot, "dist")
    const entryPath = join(distRoot, entryFile)
    assert.ok(existsSync(entryPath), `Missing built entry point dist/${entryFile}`)
    const parents = new Map([[entryPath, null]])
    const externals = []
    const queue = [entryPath]
    for (let cursor = 0; cursor < queue.length; cursor++) {
        const file = queue[cursor]
        const source = readFileSync(file, "utf8")
        for (const specifier of moduleSpecifiers(source)) {
            const local = specifier.startsWith("#sdk/")
                ? join(distRoot, `${specifier.slice("#sdk/".length)}.js`)
                : specifier.startsWith(".")
                  ? resolve(dirname(file), specifier)
                  : undefined
            if (local === undefined) {
                externals.push({ file, specifier })
                continue
            }
            assert.ok(
                existsSync(local),
                `${relative(packageRoot, file).replaceAll("\\", "/")} imports missing ${specifier}`,
            )
            if (!parents.has(local)) {
                parents.set(local, file)
                queue.push(local)
            }
        }
    }
    return { distRoot, parents, externals }
}

const expectedSideEffects = Object.freeze([
    "./dist/internal/node-version.js",
    "./dist/internal/effect-error-yield.js",
    "./dist/errors.js",
    "./dist/index.js",
    "./dist/effect.js",
    "./dist/testing.js",
    "./dist/effect-testing.js",
])

const isolationRules = [
    {
        entry: "core.js",
        requiredInSynthetic: true,
        label: "dist/core.js must avoid node:*, ws, effect and neverthrow",
        forbiddenExternal: isCoreForbiddenExternal,
    },
    {
        entry: "edge.js",
        requiredInSynthetic: true,
        label: "dist/edge.js must avoid ws, node:fs, node:http, node:child_process, node:crypto, node:zlib, effect and neverthrow",
        forbiddenExternal: isEdgeForbiddenExternal,
    },
    {
        entry: "index.js",
        requiredInSynthetic: true,
        label: "dist/index.js must avoid testing, cli, dev-command and simulate modules",
        forbiddenLocal: isRuntimeForbiddenLocal,
    },
    {
        entry: "effect.js",
        requiredInSynthetic: true,
        label: "dist/effect.js must avoid testing, cli, dev-command, simulate modules and neverthrow",
        forbiddenLocal: isRuntimeForbiddenLocal,
        forbiddenExternal: (specifier) => matchesPackage(specifier, "neverthrow"),
    },
    {
        entry: "otel.js",
        requiredInSynthetic: false,
        label: "dist/otel.js must have zero external, Node, ws, effect, neverthrow, testing, cli, dev-command or simulate imports",
        forbiddenLocal: isRuntimeForbiddenLocal,
        forbiddenExternal: () => true,
    },
    {
        entry: "health.js",
        requiredInSynthetic: false,
        label: "dist/health.js must avoid ws, effect, neverthrow, testing, cli, dev-command and simulate modules",
        forbiddenLocal: isRuntimeForbiddenLocal,
        forbiddenExternal: isHealthForbiddenExternal,
    },
    {
        entry: "preflight.js",
        requiredInSynthetic: false,
        label: "dist/preflight.js must avoid ws, testing, cli, dev-command and simulate modules",
        forbiddenLocal: isRuntimeForbiddenLocal,
        forbiddenExternal: (specifier) => matchesPackage(specifier, "ws"),
    },
    {
        entry: "panels.js",
        requiredInSynthetic: false,
        label: "dist/panels.js must avoid ws, testing, cli, dev-command and simulate modules",
        forbiddenLocal: isRuntimeForbiddenLocal,
        forbiddenExternal: (specifier) => matchesPackage(specifier, "ws"),
    },
    {
        entry: "bulk.js",
        requiredInSynthetic: false,
        label: "dist/bulk.js must avoid ws, testing, cli, dev-command and simulate modules",
        forbiddenLocal: isRuntimeForbiddenLocal,
        forbiddenExternal: (specifier) => matchesPackage(specifier, "ws"),
    },
]

/** Inspect built dist/ import graphs and return any subpath isolation violations with shortest import chains */
export function collectSubpathIsolationViolations(packageRoot, { verifyWalkGuards = true } = {}) {
    const hasManifest = existsSync(join(packageRoot, "package.json"))
    const graphs = new Map()
    const violations = []
    for (const rule of isolationRules) {
        if (!hasManifest && !rule.requiredInSynthetic && !existsSync(join(packageRoot, "dist", rule.entry))) {
            continue
        }
        const graph = walkDistGraph(packageRoot, rule.entry)
        graphs.set(rule.entry, graph)
        if (rule.forbiddenLocal) {
            for (const file of graph.parents.keys()) {
                const distRelative = relative(graph.distRoot, file).replaceAll("\\", "/")
                if (rule.forbiddenLocal(distRelative)) {
                    violations.push({
                        entry: rule.entry,
                        rule: rule.label,
                        chain: formatChain(packageRoot, graph.parents, file),
                    })
                }
            }
        }
        if (rule.forbiddenExternal) {
            const seenPairs = new Set()
            for (const { file, specifier } of graph.externals) {
                if (!rule.forbiddenExternal(specifier)) continue
                const key = `${file}\0${specifier}`
                if (seenPairs.has(key)) continue
                seenPairs.add(key)
                violations.push({
                    entry: rule.entry,
                    rule: rule.label,
                    chain: formatChain(packageRoot, graph.parents, file, specifier),
                })
            }
        }
    }
    if (verifyWalkGuards) {
        // Guard the walker itself: Runtime entry points must reach their known runtime dependencies
        const indexExternals = new Set(graphs.get("index.js").externals.map(({ specifier }) => specifier))
        assert.ok(indexExternals.has("neverthrow"), "Import-graph walk did not find dist/index.js neverthrow import")
        assert.ok(indexExternals.has("ws"), "Import-graph walk did not find dist/index.js ws import")
        const effectExternals = new Set(graphs.get("effect.js").externals.map(({ specifier }) => specifier))
        assert.ok(
            [...effectExternals].some((specifier) => matchesPackage(specifier, "effect")),
            "Import-graph walk did not find dist/effect.js effect import",
        )
        assert.ok(effectExternals.has("ws"), "Import-graph walk did not find dist/effect.js ws import")
    }
    return violations
}

/** Assert that every built dist/ subpath obeys its runtime import-graph isolation rules and sideEffects contract */
export function assertSubpathImportIsolation(packageRoot, options) {
    const violations = collectSubpathIsolationViolations(packageRoot, options)
    assert.deepEqual(
        violations.map(({ rule, chain }) => `${rule}: ${chain}`),
        [],
        "Subpath import-graph isolation check failed",
    )
    const manifestPath = join(packageRoot, "package.json")
    if (existsSync(manifestPath)) {
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
        assert.ok(
            Array.isArray(manifest.sideEffects),
            "package.json sideEffects must be an explicit array of side-effecting dist files",
        )
        for (const file of expectedSideEffects) {
            assert.ok(manifest.sideEffects.includes(file), `package.json sideEffects must include ${file}`)
        }
    }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
    assertSubpathImportIsolation(sdk)
    console.log("Subpath import-graph isolation check passed")
}
