import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { Effect } from "effect"
import { API, NodeBuilderFlags, SignatureKind } from "typescript/unstable/sync"
import { clientNamespaces } from "./client-namespaces.js"

// TypeScript 7 exposes its installed compiler AST through unstable entry points. This build-time check adds no runtime SDK dependency
const clientNamespaceTypes = clientNamespaces.map(({ type }) => type)
const clientNamespaceSignatures = clientNamespaces.map(({ signature }) => signature)
const returnedHandles = ["Subscription", "Collector", "ReactionCollector", "ScheduledTask"]
const pairedValues = ["format", "snowflakes", "display", "permissionBits", "colors", "text", "links", "assets"]
const pairedSurfaces = [
    "Client",
    "WebhookClient",
    "OAuthClient",
    ...returnedHandles,
    ...clientNamespaceTypes,
    ...pairedValues,
]
const inheritedClientMembers = ["state", "lastReceipt", "shards", "gatewayLatencyMs"]
const testingInterfaces = ["TestClient", "TestBot", "TestRest", "TestRoute", "Fixtures"]
const testingValues = ["fixtures"]
const pairedTestingSurfaces = [...testingInterfaces, ...testingValues]
// Default TestClient/TestBot expose advance(ms) for manual clocks, while native Effect tests advance TestClock directly
const defaultOnlyTestingMembers = {
    TestClient: ["advance"],
    TestBot: ["advance"],
}
const symbolIsAlias = 1 << 21
// Member signatures are compared by the compile-time comparator in fixtures/public-client-parity. This script checks
// that its Paired and TestingPaired maps cover exactly these surfaces, that the comparator rejects deliberate mutations,
// and the member names, runtime keys and comments that types cannot express
// Paired member descriptions must match after whitespace normalization, so a fact is stated once for both APIs.
// Entry-specific result, cancellation and defect rules belong in namespace comments or member remarks instead

function normalizeDocumentation(documentation) {
    return String(documentation ?? "")
        .replace(/\s+/g, " ")
        .trim()
}

function assertPairedDocumentation(label, defaultApi, native) {
    for (const member of names(defaultApi)) {
        const qualified = `${label}.${member}`
        assert.ok(
            (defaultApi.get(member)?.documentation ?? "") === (native.get(member)?.documentation ?? ""),
            `${qualified} documentation differs between the default and native APIs\ndefault: ${defaultApi.get(member)?.documentation}\nnative: ${native.get(member)?.documentation}`,
        )
    }
}

function interfacesFromExportGraph(
    checker,
    sourceFile,
    surfaceNames = pairedSurfaces,
    valueNames = pairedValues,
    { requireSymbolDocs = true } = {},
) {
    const module = checker.getSymbolAtLocation(sourceFile)
    assert.ok(module, `${sourceFile.fileName} is not a module`)
    const exports = new Map(checker.getExportsOfModule(module).map((symbol) => [symbol.name, symbol]))
    const interfaces = new Map()
    for (const name of surfaceNames) {
        const exported = exports.get(name)
        if (!exported) continue
        const symbol = exported.flags & symbolIsAlias ? checker.getAliasedSymbol(exported) : exported
        const type = valueNames.includes(name)
            ? checker.getTypeOfSymbol(symbol)
            : checker.getDeclaredTypeOfSymbol(symbol)
        const members = new Map()
        for (const member of checker.getPropertiesOfType(type)) {
            // Well-known symbol members such as Symbol.dispose and Symbol.asyncDispose exist only where one API style
            // needs them: default handles support `using` / `await using`, while native handles close with their Scope.
            // They are unpaired, and SDK-declared symbol members must carry a public comment (interfaces that only
            // extend TypeScript's lib AsyncDisposable inherit its uncommented lib declaration)
            if (member.name.startsWith("__@")) {
                if (requireSymbolDocs)
                    assert.ok(
                        checker.getDocumentationCommentOfSymbol(member).length > 0,
                        `${name} symbol member ${member.name} needs a public comment`,
                    )
                continue
            }
            const memberType = checker.getTypeOfSymbol(member)
            members.set(member.name, {
                documented: checker.getDocumentationCommentOfSymbol(member).length > 0,
                documentation: normalizeDocumentation(checker.getDocumentationCommentOfSymbol(member)),
                typeName: checker.typeToString(memberType, undefined, NodeBuilderFlags.NoTruncation),
                callable: checker.getSignaturesOfType(memberType, SignatureKind.Call).length > 0,
            })
        }
        interfaces.set(name, members)
    }
    return interfaces
}

function assertExportGraphSelfTest() {
    const temporary = mkdtempSync(join(realpathSync(tmpdir()), "fluxerly-client-contract-"))
    const sourceRoot = join(temporary, "src")
    mkdirSync(sourceRoot)
    writeFileSync(join(temporary, "tsconfig.json"), JSON.stringify({ compilerOptions: { module: "NodeNext" } }))
    writeFileSync(
        join(sourceRoot, "client.ts"),
        `import type { Feature } from "./feature.js"\n/** client fixture documentation */\nexport interface Client {\n    /** client fixture member documentation */\n    readonly feature: Feature\n}\n`,
    )
    writeFileSync(
        join(sourceRoot, "feature.ts"),
        `/** feature fixture documentation */\nexport interface Feature {\n    /** feature fixture member documentation */\n    readonly value: string\n}\n`,
    )
    writeFileSync(
        join(sourceRoot, "entry.ts"),
        `export type { Client } from "./client.js"\nexport type { Feature } from "./feature.js"\n`,
    )
    const api = new API({ cwd: temporary })
    try {
        const snapshot = api.updateSnapshot({ openProjects: ["tsconfig.json"] })
        const project = snapshot.getProjects().find((candidate) => candidate.configFileName.endsWith("/tsconfig.json"))
        assert.ok(project, "Client-contract fixture project was not loaded")
        const entry = project.program.getSourceFile(join(sourceRoot, "entry.ts"))
        assert.ok(entry, "Client-contract fixture entry was not loaded")
        const interfaces = interfacesFromExportGraph(project.checker, entry, ["Client", "Feature"])
        assert.deepEqual([...interfaces.keys()], ["Client", "Feature"])
        assert.equal(interfaces.get("Client")?.get("feature")?.documented, true)
        assert.equal(interfaces.get("Feature")?.get("value")?.documented, true)
    } finally {
        api.close()
        const target = realpathSync(temporary)
        assert.equal(dirname(target), realpathSync(tmpdir()))
        rmSync(target, { recursive: true })
    }
}

function names(members) {
    return [...members.keys()].sort()
}

function assertSameNames(label, defaultApi, native, defaultOnly = []) {
    const allowedDefaultOnly = new Set(defaultOnly)
    for (const member of allowedDefaultOnly) {
        assert.ok(defaultApi.has(member), `Default ${label}.${member} expected default-only member is missing`)
        assert.ok(!native.has(member), `Native ${label}.${member} should not be listed as default-only`)
    }
    const pairedDefaultNames = names(defaultApi).filter((member) => !allowedDefaultOnly.has(member))
    assert.deepEqual(pairedDefaultNames, names(native), `${label} has one-sided public members`)
}

export function assertPublicClientContract({ defaultApi, native, defaultRuntime, nativeRuntime }) {
    for (const name of pairedSurfaces) {
        const defaultMembers = defaultApi.get(name)
        const nativeMembers = native.get(name)
        assert.ok(defaultMembers, `Default ${name} interface is missing`)
        assert.ok(nativeMembers, `Native ${name} interface is missing`)
        assertSameNames(name, defaultMembers, nativeMembers)
        assertPairedDocumentation(name, defaultMembers, nativeMembers)
        for (const member of names(defaultMembers)) {
            assert.ok(defaultMembers.get(member)?.documented, `Default ${name}.${member} needs a public comment`)
            assert.ok(nativeMembers.get(member)?.documented, `Native ${name}.${member} needs a public comment`)
        }
    }
    const defaultClient = defaultApi.get("Client")
    const nativeClient = native.get("Client")
    const clientNamespacesOf = (client) =>
        [...client]
            .filter(
                ([name, member]) =>
                    !inheritedClientMembers.includes(name) && member.typeName !== undefined && !member.callable,
            )
            .map(([, member]) => member.typeName)
            .sort()
    assert.deepEqual(
        clientNamespacesOf(defaultClient),
        [...clientNamespaceSignatures].sort(),
        "Default Client namespace inventory drifted",
    )
    assert.deepEqual(
        clientNamespacesOf(nativeClient),
        [...clientNamespaceSignatures].sort(),
        "Native Client namespace inventory drifted",
    )

    const expectedClientKeys = [...new Set([...inheritedClientMembers, ...defaultClient.keys()])].sort()
    assert.deepEqual(
        [...defaultRuntime.client].sort(),
        expectedClientKeys,
        "Default Client runtime has undeclared members",
    )
    assert.deepEqual(
        [...nativeRuntime.client].sort(),
        expectedClientKeys,
        "Native Client runtime has undeclared members",
    )
    assert.deepEqual(
        [...defaultRuntime.webhookClient].sort(),
        names(defaultApi.get("WebhookClient")),
        "Default WebhookClient runtime drifted",
    )
    assert.deepEqual(
        [...nativeRuntime.webhookClient].sort(),
        names(native.get("WebhookClient")),
        "Native WebhookClient runtime drifted",
    )
    assert.deepEqual(
        [...defaultRuntime.oauthClient].sort(),
        names(defaultApi.get("OAuthClient")),
        "Default OAuthClient runtime drifted",
    )
    assert.deepEqual(
        [...nativeRuntime.oauthClient].sort(),
        names(native.get("OAuthClient")),
        "Native OAuthClient runtime drifted",
    )
    for (const type of clientNamespaceTypes) {
        assert.deepEqual(
            [...defaultRuntime.namespaces[type]].sort(),
            names(defaultApi.get(type)),
            `Default ${type} runtime drifted`,
        )
        assert.deepEqual(
            [...nativeRuntime.namespaces[type]].sort(),
            names(native.get(type)),
            `Native ${type} runtime drifted`,
        )
    }
    for (const name of pairedValues) {
        assert.deepEqual(
            [...defaultRuntime.values[name]].sort(),
            names(defaultApi.get(name)),
            `Default ${name} runtime drifted`,
        )
        assert.deepEqual(
            [...nativeRuntime.values[name]].sort(),
            names(native.get(name)),
            `Native ${name} runtime drifted`,
        )
    }
}

export function assertTestingClientContract({
    defaultTesting,
    nativeTesting,
    defaultTestingRuntime,
    nativeTestingRuntime,
}) {
    for (const name of pairedTestingSurfaces) {
        const defaultMembers = defaultTesting.get(name)
        const nativeMembers = nativeTesting.get(name)
        assert.ok(defaultMembers, `Default testing ${name} surface is missing`)
        assert.ok(nativeMembers, `Native testing ${name} surface is missing`)
        assertSameNames(`testing ${name}`, defaultMembers, nativeMembers, defaultOnlyTestingMembers[name] ?? [])
        for (const member of names(defaultMembers))
            assert.ok(
                defaultMembers.get(member)?.documented,
                `Default testing ${name}.${member} needs a public comment`,
            )
        for (const member of names(nativeMembers))
            assert.ok(nativeMembers.get(member)?.documented, `Native testing ${name}.${member} needs a public comment`)
    }
    for (const name of pairedTestingSurfaces) {
        assert.deepEqual(
            [...defaultTestingRuntime[name]].sort(),
            names(defaultTesting.get(name)),
            `Default testing ${name} runtime drifted`,
        )
        assert.deepEqual(
            [...nativeTestingRuntime[name]].sort(),
            names(nativeTesting.get(name)),
            `Native testing ${name} runtime drifted`,
        )
    }
}

function assertTypeParitySurfaces(fixtureSurfaces, expected = pairedSurfaces, label = "Public client") {
    assert.deepEqual(
        [...fixtureSurfaces].sort(),
        [...expected].sort(),
        `${label} parity fixture does not pair exactly the paired public surfaces`,
    )
}

function fixtureInterfaces() {
    const namespaces = new Map(
        clientNamespaceTypes.map((name) => [
            name,
            new Map([["member", { documented: true, typeName: "() => Result<void, CancelledError>" }]]),
        ]),
    )
    const client = new Map(
        clientNamespaces.map(({ member, signature }) => [
            member,
            { documented: true, readonly: true, typeName: signature },
        ]),
    )
    client.set("shutdown", { documented: true, callable: true, typeName: "() => ResultAsync<void, never>" })
    return new Map([
        ["Client", client],
        ["WebhookClient", new Map([["shutdown", { documented: true, typeName: "() => ResultAsync<void, never>" }]])],
        ["OAuthClient", new Map([["authorize", { documented: true, typeName: "() => ResultAsync<void, never>" }]])],
        ...returnedHandles.map((name) => [
            name,
            new Map([["close", { documented: true, typeName: "() => ResultAsync<void, never>" }]]),
        ]),
        ...namespaces,
        ...pairedValues.map((name) => [
            name,
            new Map([["member", { documented: true, typeName: "() => Result<void, HelperError>" }]]),
        ]),
    ])
}

function fixtureTestingInterfaces(includeDefaultOnly = false) {
    const baseClient = () =>
        new Map([
            ["client", { documented: true }],
            ...(includeDefaultOnly ? [["advance", { documented: true }]] : []),
            ["shutdown", { documented: true }],
        ])
    const bot = baseClient()
    bot.set("say", { documented: true })
    return new Map([
        ["TestClient", baseClient()],
        ["TestBot", bot],
        ["TestRest", new Map([["respond", { documented: true }]])],
        ["TestRoute", new Map([["next", { documented: true }]])],
        ["Fixtures", new Map([["message", { documented: true }]])],
        ["fixtures", new Map([["message", { documented: true }]])],
    ])
}

const parityFixtures = new URL("./fixtures/public-client-parity/", import.meta.url)

function fixtureDiagnostics(mutation) {
    // Inside the package so the fixture resolves the same effect and neverthrow declarations as actual.ts
    const cache = fileURLToPath(new URL("../../node_modules/.cache/", import.meta.url))
    mkdirSync(cache, { recursive: true })
    const temporary = mkdtempSync(join(realpathSync(cache), "fluxerly-parity-mutation-"))
    writeFileSync(
        join(temporary, "tsconfig.json"),
        JSON.stringify({
            compilerOptions: {
                module: "NodeNext",
                lib: ["ES2024", "ESNext.Disposable", "DOM"],
                noEmit: true,
                strict: true,
                exactOptionalPropertyTypes: true,
                types: [],
            },
            files: ["mutation.ts"],
        }),
    )
    writeFileSync(join(temporary, "package.json"), JSON.stringify({ type: "module" }))
    writeFileSync(join(temporary, "compare.ts"), readFileSync(new URL("compare.ts", parityFixtures)))
    writeFileSync(join(temporary, "mutation.ts"), mutation)
    const api = new API({ cwd: temporary })
    try {
        const snapshot = api.updateSnapshot({ openProjects: ["tsconfig.json"] })
        const project = snapshot.getProjects().find((candidate) => candidate.configFileName.endsWith("/tsconfig.json"))
        assert.ok(project, "Parity mutation fixture project was not loaded")
        return ["compare.ts", "mutation.ts"].flatMap((file) =>
            [...project.program.getSyntacticDiagnostics(file), ...project.program.getSemanticDiagnostics(file)].map(
                (diagnostic) => diagnostic.code,
            ),
        )
    } finally {
        api.close()
        const target = realpathSync(temporary)
        assert.equal(dirname(target), realpathSync(cache))
        rmSync(target, { recursive: true })
    }
}

// Runs the comparator that guards the real entry points against a fixture that starts valid, then removes one marked
// line at a time: A dropped optional option, a dropped result field, a dropped options parameter and a dropped testing
// option must each fail
function assertParityMutationSelfTest() {
    const source = readFileSync(new URL("mutation.ts", parityFixtures), "utf8")
    assert.deepEqual(fixtureDiagnostics(source), [], "Parity mutation fixture must start valid")
    for (const marker of [
        "    readonly includeAutomations?: boolean // parity-option\n",
        "    readonly actorId: string // parity-projection\n",
        "        options?: NativeAuditOptions, // parity-parameter\n",
        "    readonly timeoutMs?: number // parity-testing-option\n",
    ]) {
        assert.ok(source.includes(marker), `Parity mutation marker is missing: ${marker.trim()}`)
        const diagnostics = fixtureDiagnostics(source.replace(marker, ""))
        assert.ok(diagnostics.includes(2344), `Removing ${marker.trim()} did not fail type parity`)
    }
}

function assertGuardSelfTest() {
    const defaultApi = fixtureInterfaces()
    const native = fixtureInterfaces()
    const client = [...defaultApi.get("Client").keys(), ...inheritedClientMembers]
    const namespaces = Object.fromEntries(clientNamespaceTypes.map((type) => [type, ["member"]]))
    const values = Object.fromEntries(pairedValues.map((name) => [name, ["member"]]))
    const runtime = { client, webhookClient: ["shutdown"], oauthClient: ["authorize"], namespaces, values }
    assert.doesNotThrow(() =>
        assertPublicClientContract({ defaultApi, native, defaultRuntime: runtime, nativeRuntime: runtime }),
    )
    native
        .get("Messages")
        .set("member", { documented: true, documentation: "Changed", typeName: "() => Result<void, CancelledError>" })
    assert.throws(
        () => assertPublicClientContract({ defaultApi, native, defaultRuntime: runtime, nativeRuntime: runtime }),
        /Messages\.member documentation differs/,
    )
    native.set("Messages", fixtureInterfaces().get("Messages"))
    native.get("Messages").set("missing", { documented: true })
    assert.throws(
        () => assertPublicClientContract({ defaultApi, native, defaultRuntime: runtime, nativeRuntime: runtime }),
        /Messages has one-sided public members/,
    )
    native.set("Messages", new Map([["member", { documented: false, typeName: "() => Result<void, CancelledError>" }]]))
    assert.throws(
        () => assertPublicClientContract({ defaultApi, native, defaultRuntime: runtime, nativeRuntime: runtime }),
        /Native Messages\.member needs a public comment/,
    )
    native.set("Messages", defaultApi.get("Messages"))
    native.get("Client").delete("attachments")
    assert.throws(
        () => assertPublicClientContract({ defaultApi, native, defaultRuntime: runtime, nativeRuntime: runtime }),
        /Client has one-sided public members/,
    )
    native.set("Client", defaultApi.get("Client"))
    defaultApi.get("Client").set("future", { documented: true, readonly: true, typeName: "Future" })
    native.get("Client").set("future", { documented: true, readonly: true, typeName: "Future" })
    assert.throws(
        () => assertPublicClientContract({ defaultApi, native, defaultRuntime: runtime, nativeRuntime: runtime }),
        /Default Client namespace inventory drifted/,
    )
    defaultApi.get("Client").delete("future")
    native.get("Client").delete("future")
    assert.throws(
        () =>
            assertPublicClientContract({
                defaultApi,
                native,
                defaultRuntime: { ...runtime, namespaces: { ...namespaces, Messages: ["unexpected"] } },
                nativeRuntime: runtime,
            }),
        /Default Messages runtime drifted/,
    )
    assert.throws(
        () =>
            assertPublicClientContract({
                defaultApi,
                native,
                defaultRuntime: { ...runtime, client: [...client, "undeclared"] },
                nativeRuntime: runtime,
            }),
        /Default Client runtime has undeclared members/,
    )
    assert.throws(
        () =>
            assertPublicClientContract({
                defaultApi,
                native,
                defaultRuntime: { ...runtime, webhookClient: ["undeclared"] },
                nativeRuntime: runtime,
            }),
        /Default WebhookClient runtime drifted/,
    )
    assert.throws(
        () =>
            assertPublicClientContract({
                defaultApi,
                native,
                defaultRuntime: runtime,
                nativeRuntime: { ...runtime, oauthClient: ["undeclared"] },
            }),
        /Native OAuthClient runtime drifted/,
    )

    const defaultTesting = fixtureTestingInterfaces(true)
    const nativeTesting = fixtureTestingInterfaces(false)
    const testingRuntime = (surfaces) =>
        Object.fromEntries(pairedTestingSurfaces.map((name) => [name, names(surfaces.get(name))]))
    const defaultTestingRuntime = testingRuntime(defaultTesting)
    const nativeTestingRuntime = testingRuntime(nativeTesting)
    assert.doesNotThrow(() =>
        assertTestingClientContract({ defaultTesting, nativeTesting, defaultTestingRuntime, nativeTestingRuntime }),
    )
    nativeTesting.get("TestRoute").set("extra", { documented: true })
    assert.throws(
        () =>
            assertTestingClientContract({ defaultTesting, nativeTesting, defaultTestingRuntime, nativeTestingRuntime }),
        /testing TestRoute has one-sided public members/,
    )
    nativeTesting.get("TestRoute").delete("extra")
    nativeTesting.get("TestRoute").set("next", { documented: false })
    assert.throws(
        () =>
            assertTestingClientContract({ defaultTesting, nativeTesting, defaultTestingRuntime, nativeTestingRuntime }),
        /Native testing TestRoute\.next needs a public comment/,
    )
    nativeTesting.get("TestRoute").set("next", { documented: true })
    assert.throws(
        () =>
            assertTestingClientContract({
                defaultTesting,
                nativeTesting,
                defaultTestingRuntime: { ...defaultTestingRuntime, TestClient: ["unexpected"] },
                nativeTestingRuntime,
            }),
        /Default testing TestClient runtime drifted/,
    )
}

async function runtimeClientSurface() {
    const defaultModule = await import("../../dist/index.js")
    const defaultApi = defaultModule.createClient({ token: "fixture-only-not-a-credential" })
    const defaultWebhook = defaultModule.createWebhookClient({ id: "1", token: "fixture-only-not-a-credential" })
    const defaultOAuth = defaultModule.oauth.create({
        clientId: "1",
        clientSecret: "fixture-only-not-a-credential",
    })
    const namespaces = (client) =>
        Object.fromEntries(clientNamespaces.map(({ type, member }) => [type, Object.keys(client[member])]))
    const values = (module) => Object.fromEntries(pairedValues.map((name) => [name, Object.keys(module[name])]))
    try {
        const defaultRuntime = {
            client: Object.keys(defaultApi),
            webhookClient: Object.keys(defaultWebhook),
            oauthClient: Object.keys(defaultOAuth),
            namespaces: namespaces(defaultApi),
            values: values(defaultModule),
        }
        const nativeModule = await import("../../dist/effect.js")
        const nativeRuntime = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const native = yield* nativeModule.createClient({ token: "fixture-only-not-a-credential" })
                    const nativeWebhook = yield* nativeModule.createWebhookClient({
                        id: "1",
                        token: "fixture-only-not-a-credential",
                    })
                    const nativeOAuth = yield* nativeModule.oauth.create({
                        clientId: "1",
                        clientSecret: "fixture-only-not-a-credential",
                    })
                    return {
                        client: Object.keys(native),
                        webhookClient: Object.keys(nativeWebhook),
                        oauthClient: Object.keys(nativeOAuth),
                        namespaces: namespaces(native),
                        values: values(nativeModule),
                    }
                }),
            ),
        )
        return { defaultRuntime, nativeRuntime }
    } finally {
        ;(await defaultOAuth.shutdown())._unsafeUnwrap()
        ;(await defaultWebhook.shutdown())._unsafeUnwrap()
        ;(await defaultApi.shutdown())._unsafeUnwrap()
    }
}

async function runtimeTestingSurface() {
    const defaultModule = await import("../../dist/testing.js")
    const defaultTest = defaultModule.createTestClient()
    const defaultBot = defaultModule.createTestBot({})
    try {
        const defaultRoute = defaultTest.rest.respond("GET /users/@me", { body: defaultTest.fixtures.botUser() })
        const defaultTestingRuntime = {
            TestClient: Object.keys(defaultTest),
            TestBot: Object.keys(defaultBot),
            TestRest: Object.keys(defaultTest.rest),
            TestRoute: Object.keys(defaultRoute),
            Fixtures: Object.keys(defaultTest.fixtures),
            fixtures: Object.keys(defaultModule.fixtures),
        }
        const nativeModule = await import("../../dist/effect-testing.js")
        const nativeTestingRuntime = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const nativeTest = yield* nativeModule.createTestClient()
                    const nativeBot = yield* nativeModule.createTestBot({})
                    const nativeRoute = nativeTest.rest.respond("GET /users/@me", {
                        body: nativeTest.fixtures.botUser(),
                    })
                    return {
                        TestClient: Object.keys(nativeTest),
                        TestBot: Object.keys(nativeBot),
                        TestRest: Object.keys(nativeTest.rest),
                        TestRoute: Object.keys(nativeRoute),
                        Fixtures: Object.keys(nativeTest.fixtures),
                        fixtures: Object.keys(nativeModule.fixtures),
                    }
                }),
            ),
        )
        return { defaultTestingRuntime, nativeTestingRuntime }
    } finally {
        await defaultBot.shutdown()
        await defaultTest.shutdown()
    }
}

function sourceInterfaces() {
    const api = new API({ cwd: fileURLToPath(new URL("../../", import.meta.url)) })
    try {
        const snapshot = api.updateSnapshot({ openProjects: ["tsconfig.json", "tsconfig.test.json"] })
        const project = snapshot.getProjects().find((candidate) => candidate.configFileName.endsWith("/tsconfig.json"))
        const parityProject = snapshot
            .getProjects()
            .find((candidate) => candidate.configFileName.endsWith("/tsconfig.test.json"))
        assert.ok(project, "TypeScript project was not loaded")
        assert.ok(parityProject, "TypeScript test project was not loaded")
        const defaultApi = project.program.getSourceFile("src/index.ts")
        const native = project.program.getSourceFile("src/effect.ts")
        const defaultTesting = project.program.getSourceFile("src/testing.ts")
        const nativeTesting = project.program.getSourceFile("src/effect-testing.ts")
        const parity = parityProject.program.getSourceFile("tests/contract/fixtures/public-client-parity/actual.ts")
        assert.ok(defaultApi, "Default source file was not loaded")
        assert.ok(native, "Native source file was not loaded")
        assert.ok(defaultTesting, "Default testing source file was not loaded")
        assert.ok(nativeTesting, "Native testing source file was not loaded")
        assert.ok(parity, "Public client parity fixture was not loaded")
        const parityDiagnostics = [
            ...parityProject.program.getSyntacticDiagnostics(parity.fileName),
            ...parityProject.program.getSemanticDiagnostics(parity.fileName),
        ].map((diagnostic) => diagnostic.code)
        assert.deepEqual(
            parityDiagnostics,
            [],
            `Public client parity fixture failed with ${parityDiagnostics.join(", ")}`,
        )
        const parityModule = parityProject.checker.getSymbolAtLocation(parity)
        assert.ok(parityModule, "Public client parity fixture is not a module")
        const parityExports = parityProject.checker.getExportsOfModule(parityModule)
        const paired = parityExports.find((symbol) => symbol.name === "Paired")
        const testingPaired = parityExports.find((symbol) => symbol.name === "TestingPaired")
        assert.ok(paired, "Public client parity fixture does not export Paired")
        assert.ok(testingPaired, "Public client parity fixture does not export TestingPaired")
        return {
            typeParityFixtureSurfaces: parityProject.checker
                .getPropertiesOfType(parityProject.checker.getDeclaredTypeOfSymbol(paired))
                .map((member) => member.name),
            testingParityFixtureSurfaces: parityProject.checker
                .getPropertiesOfType(parityProject.checker.getDeclaredTypeOfSymbol(testingPaired))
                .map((member) => member.name),
            defaultApi: interfacesFromExportGraph(project.checker, defaultApi),
            native: interfacesFromExportGraph(project.checker, native),
            defaultTesting: interfacesFromExportGraph(
                project.checker,
                defaultTesting,
                pairedTestingSurfaces,
                testingValues,
                { requireSymbolDocs: false },
            ),
            nativeTesting: interfacesFromExportGraph(
                project.checker,
                nativeTesting,
                pairedTestingSurfaces,
                testingValues,
                { requireSymbolDocs: false },
            ),
        }
    } finally {
        api.close()
    }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    assertGuardSelfTest()
    assertExportGraphSelfTest()
    assertParityMutationSelfTest()
    const {
        typeParityFixtureSurfaces,
        testingParityFixtureSurfaces,
        defaultApi,
        native,
        defaultTesting,
        nativeTesting,
    } = sourceInterfaces()
    assertTypeParitySurfaces(typeParityFixtureSurfaces)
    assertTypeParitySurfaces(testingParityFixtureSurfaces, pairedTestingSurfaces, "Testing client")
    const { defaultRuntime, nativeRuntime } = await runtimeClientSurface()
    assertPublicClientContract({ defaultApi, native, defaultRuntime, nativeRuntime })
    const { defaultTestingRuntime, nativeTestingRuntime } = await runtimeTestingSurface()
    assertTestingClientContract({ defaultTesting, nativeTesting, defaultTestingRuntime, nativeTestingRuntime })
    console.log("Public client contract passed")
}
