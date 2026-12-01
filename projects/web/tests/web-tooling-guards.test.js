import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import ts from "typescript"
import { buildTypeDocTsconfig } from "../scripts/docs/extract.mjs"
import { RouteAnalyzer } from "../scripts/docs/sdk-routes.mjs"
import { realWordsNear, spellingCacheKey } from "../scripts/docs/search-words.mjs"

// Catches: Dropping skipLibCheck from TypeDoc's temporary tsconfig and re-introducing slow declaration re-checking
test("extract.mjs keeps skipLibCheck enabled in TypeDoc's temporary tsconfig", () => {
    const files = ["/tmp/sdk/dist/index.d.ts", "/tmp/sdk/dist/effect.d.ts"]
    const config = buildTypeDocTsconfig(files)
    assert.equal(config.compilerOptions.skipLibCheck, true)
    assert.equal(config.compilerOptions.strict, true)
    assert.equal(config.compilerOptions.noEmit, true)
    assert.deepEqual(config.files, files)
})

// Catches: Search word spelling cache missing repeat hits, failing to invalidate on config or package changes, or ignoring FLUXERLY_CLEAN_CACHE=1
test("search-words.mjs persists spelling lookups across runs, invalidates on key changes and honors FLUXERLY_CLEAN_CACHE=1", async (t) => {
    const previousClean = process.env.FLUXERLY_CLEAN_CACHE
    delete process.env.FLUXERLY_CLEAN_CACHE
    t.after(() => {
        if (previousClean === undefined) delete process.env.FLUXERLY_CLEAN_CACHE
        else process.env.FLUXERLY_CLEAN_CACHE = previousClean
    })

    const cacheDir = await mkdtemp(join(tmpdir(), "fluxerly-search-words-cache-"))
    const cleanDir = await mkdtemp(join(tmpdir(), "fluxerly-search-words-clean-"))
    t.after(() => Promise.all([rm(cacheDir, { recursive: true, force: true }), rm(cleanDir, { recursive: true, force: true })]))

    const knownReal = new Set(["lunch", "preset", "loose"])
    let checkCalls = 0
    const checkWords = async (unchecked) => {
        checkCalls += 1
        return new Set(unchecked.filter((word) => !knownReal.has(word)))
    }

    const words = ["launch", "present", "lose"]
    const first = await realWordsNear(words, { cacheDir, checked: new Map(), checkWords })
    assert.deepEqual(first, ["loose", "lunch", "preset"])
    assert.equal(checkCalls, 1)

    const defaultKey = spellingCacheKey()
    const defaultFiles = await readdir(cacheDir)
    assert.deepEqual(defaultFiles, [`cspell-${defaultKey}.json`])

    // Fresh in-memory map simulates a second process and must hit the persisted cache with zero spell-check calls
    const second = await realWordsNear(words, { cacheDir, checked: new Map(), checkWords })
    assert.deepEqual(second, first)
    assert.equal(checkCalls, 1)

    // Changing the spelling configuration or installed package versions must compute a new key and re-check
    const alternateSpelling = {
        version: "0.2",
        language: "en",
        dictionaries: ["en_US"],
        maxNumberOfProblems: 10_000_000,
        maxDuplicateProblems: 10_000_000,
    }
    const alternateKey = spellingCacheKey(alternateSpelling)
    assert.notEqual(alternateKey, defaultKey)
    assert.notEqual(
        spellingCacheKey(alternateSpelling, { cspell: "10.5.2", dictionaries: { "@cspell/dict-en_us": "4.4.0" } }),
        spellingCacheKey(alternateSpelling, { cspell: "10.5.2", dictionaries: { "@cspell/dict-en_us": "4.5.0" } }),
    )

    const afterConfigChange = await realWordsNear(words, {
        cacheDir,
        checked: new Map(),
        spelling: alternateSpelling,
        checkWords,
    })
    assert.deepEqual(afterConfigChange, first)
    assert.equal(checkCalls, 2)
    assert.ok(existsSync(join(cacheDir, `cspell-${alternateKey}.json`)))

    // FLUXERLY_CLEAN_CACHE=1 must bypass both reading existing cache files and writing new ones
    process.env.FLUXERLY_CLEAN_CACHE = "1"
    try {
        const bypassedRead = await realWordsNear(words, { cacheDir, checked: new Map(), checkWords })
        assert.deepEqual(bypassedRead, first)
        assert.equal(checkCalls, 3)

        const bypassedWrite = await realWordsNear(words, { cacheDir: cleanDir, checked: new Map(), checkWords })
        assert.deepEqual(bypassedWrite, first)
        assert.equal(checkCalls, 4)
        assert.deepEqual(await readdir(cleanDir), [])
    } finally {
        delete process.env.FLUXERLY_CLEAN_CACHE
    }
})

// Catches: cleanCache: true or FLUXERLY_CLEAN_CACHE=1 reusing or contaminating the module-level checked Map
test("search-words.mjs isolates cleanCache runs from the module-level checked map", async (t) => {
    const previousClean = process.env.FLUXERLY_CLEAN_CACHE
    delete process.env.FLUXERLY_CLEAN_CACHE
    t.after(() => {
        if (previousClean === undefined) delete process.env.FLUXERLY_CLEAN_CACHE
        else process.env.FLUXERLY_CLEAN_CACHE = previousClean
    })

    const cacheDir = await mkdtemp(join(tmpdir(), "fluxerly-search-words-iso-"))
    const envCleanDir = await mkdtemp(join(tmpdir(), "fluxerly-search-words-env-iso-"))
    t.after(() => Promise.all([rm(cacheDir, { recursive: true, force: true }), rm(envCleanDir, { recursive: true, force: true })]))

    const baselineReal = new Set(["lunch", "preset", "loose", "plant"])
    let baselineCalls = 0
    const baselineCheck = async (unchecked) => {
        baselineCalls += 1
        return new Set(unchecked.filter((word) => !baselineReal.has(word)))
    }

    const alternateReal = new Set(["preset", "loose"])
    let alternateCalls = 0
    const alternateCheck = async (unchecked) => {
        alternateCalls += 1
        return new Set(unchecked.filter((word) => !alternateReal.has(word)))
    }

    const words = ["launch", "present", "lose"]
    // Populate module-level checked map without passing options.checked
    const seeded = await realWordsNear(words, { cacheDir, checkWords: baselineCheck })
    assert.deepEqual(seeded, ["loose", "lunch", "preset"])
    assert.equal(baselineCalls, 1)

    // Repeat normal call hits module-level checked map
    const cached = await realWordsNear(words, { cacheDir, checkWords: baselineCheck })
    assert.deepEqual(cached, seeded)
    assert.equal(baselineCalls, 1)

    // cleanCache: true must neither read from nor mutate module-level checked
    const cleanRun = await realWordsNear(words, { cacheDir, cleanCache: true, checkWords: alternateCheck })
    assert.deepEqual(cleanRun, ["loose", "preset"])
    assert.equal(alternateCalls, 1)

    const afterClean = await realWordsNear(words, { cacheDir, checkWords: baselineCheck })
    assert.deepEqual(afterClean, seeded)
    assert.equal(baselineCalls, 1)

    // FLUXERLY_CLEAN_CACHE=1 on unseen words must not seed module-level checked or write cache files
    process.env.FLUXERLY_CLEAN_CACHE = "1"
    try {
        const envClean = await realWordsNear(["planet"], { cacheDir: envCleanDir, checkWords: alternateCheck })
        assert.deepEqual(envClean, [])
        assert.equal(alternateCalls, 2)
        assert.deepEqual(await readdir(envCleanDir), [])
    } finally {
        delete process.env.FLUXERLY_CLEAN_CACHE
    }

    // Subsequent normal run for ["planet"] must re-check rather than reading clean-run results from module-level checked
    const freshNormal = await realWordsNear(["planet"], { cacheDir, checkWords: baselineCheck })
    assert.deepEqual(freshNormal, ["plant"])
    assert.equal(baselineCalls, 2)
})

// Catches: RouteAnalyzer repeating expensive TypeScript checker queries for the same AST node across invocations
test("sdk-routes.mjs memoizes AST node type and symbol lookups per unique node", async (t) => {
    const folder = await mkdtemp(join(tmpdir(), "fluxerly-sdk-routes-memo-"))
    t.after(() => rm(folder, { recursive: true, force: true }))
    const file = join(folder, "sample.ts")
    await writeFile(
        file,
        `
function sink(request: { method: string; path: string }) {
    return request
}

function sendFor(channelId: string, kind: "messages" | "pins", extra?: string) {
    const target = extra ?? channelId
    const path = \`/channels/\${channelId}/\${kind}\`
    const payload = { method: "POST", path, target }
    return sink(payload)
}

export function entryOne(channelId: string) {
    sendFor(channelId, "messages")
    sendFor(channelId, "pins")
}

export function entryTwo(channelId: string) {
    sendFor(channelId, "messages", "fallback")
    sendFor(channelId, "pins")
}
`,
    )

    const program = ts.createProgram({
        rootNames: [file],
        options: {
            target: ts.ScriptTarget.ES2024,
            module: ts.ModuleKind.NodeNext,
            moduleResolution: ts.ModuleResolutionKind.NodeNext,
            strict: true,
            skipLibCheck: true,
            noEmit: true,
        },
    })

    const analyzer = new RouteAnalyzer(program, {
        sinks: [{ file: /sample\.ts$/, name: "sink", request: 0 }],
    })

    const typeCounts = new Map()
    const symbolCounts = new Map()
    const shorthandCounts = new Map()

    const originalGetType = analyzer.checker.getTypeAtLocation.bind(analyzer.checker)
    const originalGetSymbol = analyzer.checker.getSymbolAtLocation.bind(analyzer.checker)
    const originalGetShorthand = analyzer.checker.getShorthandAssignmentValueSymbol.bind(analyzer.checker)

    analyzer.checker.getTypeAtLocation = (node) => {
        typeCounts.set(node, (typeCounts.get(node) ?? 0) + 1)
        return originalGetType(node)
    }
    analyzer.checker.getSymbolAtLocation = (node) => {
        symbolCounts.set(node, (symbolCounts.get(node) ?? 0) + 1)
        return originalGetSymbol(node)
    }
    analyzer.checker.getShorthandAssignmentValueSymbol = (node) => {
        shorthandCounts.set(node, (shorthandCounts.get(node) ?? 0) + 1)
        return originalGetShorthand(node)
    }

    const source = program.getSourceFile(file)
    assert.ok(source)
    const entries = []
    ts.forEachChild(source, (node) => {
        if (ts.isFunctionDeclaration(node) && (node.name?.text === "entryOne" || node.name?.text === "entryTwo")) {
            entries.push(node)
        }
    })
    assert.equal(entries.length, 2)

    for (const entry of entries) {
        const result = analyzer.routesOf(entry)
        assert.deepEqual(result.unresolved, [])
        assert.deepEqual(result.routes, ["POST /channels/{}/messages", "POST /channels/{}/pins"])
    }

    // Re-querying cached nodes directly must not touch the TypeScript checker again
    for (const node of Array.from(typeCounts.keys())) {
        analyzer.typeOf(node)
        analyzer.unknownOf(node)
        analyzer.narrow(node, [{ k: "top" }])
    }
    for (const node of Array.from(symbolCounts.keys())) analyzer.symbolOf(node)

    assert.ok(typeCounts.size > 0)
    assert.ok(symbolCounts.size > 0)
    for (const [, count] of typeCounts) assert.equal(count, 1)
    for (const [, count] of symbolCounts) assert.equal(count, 1)
    for (const [, count] of shorthandCounts) assert.equal(count, 1)
})
