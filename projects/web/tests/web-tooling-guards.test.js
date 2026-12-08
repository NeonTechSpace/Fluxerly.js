import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import ts from "typescript"
import { buildPermissionsCatalogue, buildTypeDocTsconfig } from "../scripts/docs/extract.mjs"
import { generate, isGenerateCacheEnabled } from "../scripts/docs/generate.mjs"
import { RouteAnalyzer } from "../scripts/docs/sdk-routes.mjs"
import { realWordsNear, spellingCacheKey } from "../scripts/docs/search-words.mjs"

// Catches: Unmapped SDK Permissions keys silently falling into an "Other" bucket instead of failing closed
test("extract.mjs permissionGroupMap fails closed on unmapped Permissions keys", () => {
    const fakeLabel = { label: (name) => name }
    assert.throws(
        () => buildPermissionsCatalogue({ ViewChannel: 1n << 10n, FuturePermission: 1n << 60n }, fakeLabel),
        /FuturePermission/,
    )
})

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
    t.after(() =>
        Promise.all([rm(cacheDir, { recursive: true, force: true }), rm(cleanDir, { recursive: true, force: true })]),
    )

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
    t.after(() =>
        Promise.all([
            rm(cacheDir, { recursive: true, force: true }),
            rm(envCleanDir, { recursive: true, force: true }),
        ]),
    )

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

// Catches: Docs generation skip cache missing repeat hits, skipping after input/output drift, or running under CI/clean flags
test("generate.mjs caches identical inputs, invalidates on any input or output change and bypasses under CI or clean flags", async (t) => {
    const workspaceDir = await mkdtemp(join(tmpdir(), "fluxerly-generate-cache-"))
    t.after(() => rm(workspaceDir, { recursive: true, force: true }))

    const sdkDir = join(workspaceDir, "sdk")
    const siteDir = join(workspaceDir, "web")
    const outDir = join(siteDir, "content")
    const cacheFile = join(siteDir, "node_modules/.cache/docs-generate/stamp.json")

    const writeFixture = async (relPath, content) => {
        const fullPath = join(workspaceDir, relPath)
        await mkdir(join(fullPath, ".."), { recursive: true })
        await writeFile(fullPath, content)
    }

    await Promise.all([
        writeFixture("sdk/dist/index.d.ts", "export declare function createClient(): void\n"),
        writeFixture("sdk/dist/index.js", "export const Permissions = {}\n"),
        writeFixture("sdk/src/client.ts", "export function createClient() {}\n"),
        writeFixture("sdk/examples/starter/bot.ts", "console.log('starter')\n"),
        writeFixture("sdk/examples/starter/node_modules/ignored.js", "ignored\n"),
        writeFixture("sdk/CHANGELOG.md", "# Changelog\n\n## 1.0.0\n\n- Initial\n"),
        writeFixture("sdk/package.json", '{"name":"@neontechspace/fluxerly","version":"1.0.0"}\n'),
        writeFixture("release/upstream/manifest.json", '{"commit":"' + "a".repeat(40) + '"}\n'),
        writeFixture("release/source.js", "export const source = 1\n"),
        writeFixture("release/content.js", "export const content = 1\n"),
        writeFixture("release/planning.js", "export const planning = 1\n"),
        writeFixture("release/upstream.js", "export const upstream = 1\n"),
        writeFixture("release/upstream-cache.js", "export const cache = 1\n"),
        writeFixture("scripts/concurrency.mjs", "export const lanes = 1\n"),
        writeFixture("web/package.json", '{"name":"fluxerly-docs"}\n'),
        writeFixture("web/scripts/docs/generate.mjs", "// generate\n"),
        writeFixture("web/scripts/docs/extract.mjs", "// extract\n"),
        writeFixture("web/scripts/docs/endpoints.mjs", "// endpoints\n"),
        writeFixture("web/scripts/docs/sdk-routes.mjs", "// routes\n"),
        writeFixture(".changeset/pending-note.md", "---\n'@neontechspace/fluxerly': patch\n---\n\nPending\n"),
    ])

    let runs = 0
    const writeFakeOutputs = async ({ out, commit = "1".repeat(40) }) => {
        runs += 1
        await mkdir(join(out, "reference"), { recursive: true })
        await mkdir(join(out, "examples/starter"), { recursive: true })
        for (const name of ["model.json", "codes.json", "links.json", "permissions.json"]) {
            await writeFile(join(out, "reference", name), `{"run":${runs}}\n`)
        }
        await writeFile(
            join(out, "reference/endpoints.json"),
            JSON.stringify({ source: { sdk: { version: "1.0.0", commit } }, run: runs }, null, 1) + "\n",
        )
        await writeFile(join(out, "changelog.md"), `# Changelog run ${runs}\n`)
        await writeFile(join(out, "examples/starter/bot.ts"), "console.log('starter')\n")
    }

    const runOptions = (extra = {}) => ({
        siteDir,
        sdkDir,
        workspaceDir,
        cacheFile,
        env: {},
        gitHead: "1".repeat(40),
        runGeneration: writeFakeOutputs,
        ...extra,
    })

    // First run populates outputs and stamp.json
    const first = await generate(outDir, runOptions())
    assert.equal(first.skipped, false)
    assert.equal(runs, 1)
    assert.equal(existsSync(cacheFile), true)

    // Repeat run with identical inputs skips generation cleanly
    const second = await generate(outDir, runOptions())
    assert.equal(second.skipped, true)
    assert.equal(second.hash, first.hash)
    assert.equal(runs, 1)

    // Ignored directory inside sdk/examples/node_modules does not invalidate cache
    await writeFixture("sdk/examples/starter/node_modules/ignored.js", "changed ignored\n")
    const afterIgnoredExample = await generate(outDir, runOptions())
    assert.equal(afterIgnoredExample.skipped, true)
    assert.equal(runs, 1)

    // Editing any real input invalidates immediately
    const inputMutations = [
        ["sdk/dist/index.d.ts", "export declare function createClient(v: number): void\n"],
        ["sdk/src/client.ts", "export function createClient() { return 1 }\n"],
        ["sdk/examples/starter/bot.ts", "console.log('updated')\n"],
        ["sdk/CHANGELOG.md", "# Changelog\n\n## 1.0.1\n\n- Fix\n"],
        ["sdk/package.json", '{"name":"@neontechspace/fluxerly","version":"1.0.1"}\n'],
        ["release/upstream/manifest.json", '{"commit":"' + "b".repeat(40) + '"}\n'],
        ["web/scripts/docs/extract.mjs", "// extract v2\n"],
    ]
    for (const [relPath, content] of inputMutations) {
        const beforeRuns = runs
        await writeFixture(relPath, content)
        const result = await generate(outDir, runOptions())
        assert.equal(result.skipped, false, `expected ${relPath} change to invalidate cache`)
        assert.equal(runs, beforeRuns + 1)
        const repeat = await generate(outDir, runOptions())
        assert.equal(repeat.skipped, true)
        assert.equal(runs, beforeRuns + 1)
    }

    // Toggling withPending and editing .changeset notes invalidate cleanly
    const pendingRun = await generate(outDir, runOptions({ withPending: true }))
    assert.equal(pendingRun.skipped, false)
    const pendingRepeat = await generate(outDir, runOptions({ withPending: true }))
    assert.equal(pendingRepeat.skipped, true)
    await writeFixture(".changeset/pending-note.md", "---\n'@neontechspace/fluxerly': minor\n---\n\nChanged\n")
    const pendingAfterEdit = await generate(outDir, runOptions({ withPending: true }))
    assert.equal(pendingAfterEdit.skipped, false)

    // Changing git HEAD hits the cache and patches reference/endpoints.json source.sdk.commit in place
    const runsBeforeHeadChange = runs
    const afterHeadChange = await generate(outDir, runOptions({ withPending: true, gitHead: "2".repeat(40) }))
    assert.equal(afterHeadChange.skipped, true)
    assert.equal(runs, runsBeforeHeadChange)
    const patchedEndpoints = JSON.parse(await readFile(join(outDir, "reference/endpoints.json"), "utf8"))
    assert.equal(patchedEndpoints.source.sdk.commit, "2".repeat(40))

    // Missing or emptied output invalidates immediately even when inputs match
    const beforeMissing = runs
    await rm(join(outDir, "reference/endpoints.json"))
    const afterMissing = await generate(outDir, runOptions({ withPending: true, gitHead: "2".repeat(40) }))
    assert.equal(afterMissing.skipped, false)
    assert.equal(runs, beforeMissing + 1)

    await writeFile(join(outDir, "changelog.md"), "")
    const afterEmpty = await generate(outDir, runOptions({ withPending: true, gitHead: "2".repeat(40) }))
    assert.equal(afterEmpty.skipped, false)
    assert.equal(runs, beforeMissing + 2)

    // Clean flags, CI and upstream/route overrides bypass reading and writing the cache
    assert.equal(isGenerateCacheEnabled({}), true)
    assert.equal(isGenerateCacheEnabled({ CI: "1" }), false)
    assert.equal(isGenerateCacheEnabled({ FLUXERLY_CLEAN_CACHE: "1" }), false)
    assert.equal(isGenerateCacheEnabled({ FLUXERLY_CLEAN_BUILD: "1" }), false)
    assert.equal(isGenerateCacheEnabled({ DOCS_SDK_ROUTES: "/tmp/routes.json" }), false)
    assert.equal(isGenerateCacheEnabled({ FLUXER_ENDPOINT_DOCS_DIR: "/tmp/docs" }), false)
    assert.equal(isGenerateCacheEnabled({ FLUXER_OPENAPI_FILE: "/tmp/openapi.json" }), false)
    assert.equal(isGenerateCacheEnabled({ FLUXER_UPSTREAM_CACHE: "/tmp/cache" }), false)

    // A clean --with-pending run must clear any earlier cached stamp for the same output so a later normal run regenerates
    const pendingStampFile = join(workspaceDir, "pending-invalidation-stamp.json")
    const normalFirst = await generate(outDir, runOptions({ withPending: false, cacheFile: pendingStampFile }))
    assert.equal(normalFirst.skipped, false)
    const normalHit = await generate(outDir, runOptions({ withPending: false, cacheFile: pendingStampFile }))
    assert.equal(normalHit.skipped, true)
    const cleanPending = await generate(
        outDir,
        runOptions({ withPending: true, env: { FLUXERLY_CLEAN_BUILD: "1" }, cacheFile: pendingStampFile }),
    )
    assert.equal(cleanPending.skipped, false)
    const normalAfterCleanPending = await generate(
        outDir,
        runOptions({ withPending: false, cacheFile: pendingStampFile }),
    )
    assert.equal(
        normalAfterCleanPending.skipped,
        false,
        "A clean --with-pending run must invalidate the earlier withPending:false stamp so ordinary local runs do not reuse Unreleased notes",
    )

    for (const bypassEnv of [{ CI: "1" }, { FLUXERLY_CLEAN_CACHE: "1" }, { FLUXERLY_CLEAN_BUILD: "1" }]) {
        const cleanCacheFile = join(workspaceDir, `unused-cache-${Object.keys(bypassEnv)[0]}.json`)
        const beforeBypass = runs
        const bypassed = await generate(
            outDir,
            runOptions({ withPending: true, gitHead: "2".repeat(40), env: bypassEnv, cacheFile: cleanCacheFile }),
        )
        assert.equal(bypassed.skipped, false)
        assert.equal(runs, beforeBypass + 1)
        assert.equal(existsSync(cleanCacheFile), false)
    }

    // Failed generation must not write a stamp
    const failedCacheFile = join(workspaceDir, "failed-stamp.json")
    await assert.rejects(
        generate(
            outDir,
            runOptions({
                cacheFile: failedCacheFile,
                runGeneration: async () => {
                    throw new Error("boom")
                },
            }),
        ),
        /boom/,
    )
    assert.equal(existsSync(failedCacheFile), false)

    // Parallel docs generation must preserve a caller-provided DOCS_SDK_ROUTES override instead of replacing it
    const overrideRoot = join(workspaceDir, "override-routes-test")
    const overrideSite = join(overrideRoot, "web")
    const overrideSdk = join(overrideRoot, "sdk")
    const overrideOut = join(overrideRoot, "out")
    const customRoutesPath = join(overrideRoot, "custom-routes.json")
    const observedPath = join(overrideRoot, "observed-routes-env.txt")
    await mkdir(join(overrideSite, "scripts/docs"), { recursive: true })
    await mkdir(join(overrideSdk, "examples"), { recursive: true })
    await writeFile(join(overrideSdk, "CHANGELOG.md"), "# Changelog\n")
    await writeFile(customRoutesPath, "{}\n")
    await writeFile(join(overrideSite, "scripts/docs/extract.mjs"), "process.exit(0)\n")
    await writeFile(
        join(overrideSite, "scripts/docs/sdk-routes.mjs"),
        'throw new Error("sdk-routes.mjs must not run when DOCS_SDK_ROUTES is already set")\n',
    )
    await writeFile(
        join(overrideSite, "scripts/docs/endpoints.mjs"),
        `import { writeFileSync } from "node:fs"\nwriteFileSync(${JSON.stringify(observedPath)}, process.env.DOCS_SDK_ROUTES ?? "")\n`,
    )
    await generate(overrideOut, {
        siteDir: overrideSite,
        sdkDir: overrideSdk,
        workspaceDir: overrideRoot,
        cacheFile: join(overrideRoot, "override-stamp.json"),
        env: { ...process.env, FLUXERLY_GENERATE_CONCURRENCY: "2", DOCS_SDK_ROUTES: customRoutesPath },
    })
    assert.equal(await readFile(observedPath, "utf8"), customRoutesPath)
})
