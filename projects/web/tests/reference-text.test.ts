// Tests the condensed text reference for AI tools against the reference model: whole first sentences, rest parameters
// that take any number of arguments, static members and exports without a category, on small fixtures and on the
// generated model itself
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { pathToFileURL } from "node:url"
import type { Entry, Member, Signature } from "../src/lib/reference.ts"
import { checkedText, firstSentence, referenceText, referenceTextProblems, shownSentence, tasksMarkdown } from "../src/lib/reference-text.ts"

const context = { about: "Fixture", absolute: (url: string) => `https://example.test${url}` }
const stringType = "string"

function entry(members: Member[], extra: Partial<Entry> = {}): Entry {
    return {
        key: "js-ts",
        title: "Fixture",
        importPath: "fixture",
        url: "/docs/api/js-ts/",
        doc: {},
        categories: [
            {
                title: "Things",
                slug: "things",
                url: "/docs/api/js-ts/things/",
                top: [],
                items: [{ kind: "class", name: "Thing", anchor: "thing", url: "/docs/api/js-ts/things/#thing", members }],
            },
        ],
        uncategorized: [],
        ...extra,
    }
}
const method = (name: string, signature: Signature, extra: Partial<Member> = {}): Member => ({ kind: "method", name, signatures: [signature], ...extra })

test("a description wrapped across lines keeps its whole first sentence", () => {
    const summary = "Stored period, in minutes, such as\nThreadAutoArchiveMinutes.OneDay. Fluxer sends it only when stored"
    assert.equal(firstSentence(summary), "Stored period, in minutes, such as ThreadAutoArchiveMinutes.OneDay.")
    assert.equal(firstSentence("One line without an end\nthat goes on\n\nA second paragraph"), "One line without an end that goes on")
    const fixture = entry([{ kind: "property", name: "period", type: stringType, doc: { summary } }])
    // The text ends no line with a period, while the sentence keeps its own dots
    assert.match(referenceText([fixture], context), /such as ThreadAutoArchiveMinutes\.OneDay$/m)
    assert.deepEqual(referenceTextProblems([fixture]), [])
})

test("the text drops one final period and keeps other sentence ends", () => {
    assert.equal(shownSentence("Return a new empty EmbedBuilder. It has no fields"), "Return a new empty EmbedBuilder")
    assert.equal(shownSentence("Is the member cached? Only the cache is read"), "Is the member cached?")
    assert.equal(shownSentence("Stop now! Nothing else runs"), "Stop now!")
    assert.equal(shownSentence("Wait for it..."), "Wait for it...")
    assert.equal(shownSentence("Uses client.messages.send without a period"), "Uses client.messages.send without a period")
    const lines = (summary: string) => referenceText([entry([{ kind: "property", name: "thing", type: stringType, doc: { summary } }], { doc: {} })], context)
    assert.match(lines("Build hosted Fluxer URLs for avatars. Then more"), /^- `thing: string`: Build hosted Fluxer URLs for avatars$/m)
})

test("a rest parameter shown with a fixed-length type is a problem", () => {
    const tuple = (rest: boolean) =>
        ({
            k: "op",
            op: "readonly",
            t: { k: "tuple", t: rest ? [{ k: "named", n: "first", t: stringType }, { k: "rest", t: { k: "arr", t: stringType } }] : [stringType, stringType] },
        }) as never
    const signature = (rest: boolean): Signature => ({ p: [{ n: "values", r: 1, t: tuple(rest) }], r: stringType })
    const lost = referenceTextProblems([entry([method("addStickers", signature(false))])])
    assert.equal(lost.length, 1)
    assert.match(lost[0]!, /Rest parameter values has the fixed-length type/)
    const kept = entry([method("addStickers", signature(true))])
    assert.deepEqual(referenceTextProblems([kept]), [], referenceText([kept], context))
    assert.deepEqual(referenceTextProblems([entry([method("add", { p: [{ n: "values", r: 1, t: { k: "arr", t: stringType } as never }], r: stringType })])]), [])
})

test("a static member is marked in the text", () => {
    const fixture = entry([method("layer", { p: [], r: stringType }, { static: true }), method("send", { p: [], r: stringType })])
    const text = referenceText([fixture], context)
    assert.match(text, /- `static layer\(\): string`/)
    assert.match(text, /- `send\(\): string`/)
    assert.deepEqual(referenceTextProblems([fixture]), [])
})

test("an export without a category is a problem, since the text leaves it out", () => {
    const fixture = entry([], { uncategorized: [{ kind: "function", name: "orphan", anchor: "orphan", url: "/docs/api/js-ts/#orphan" }] })
    assert.deepEqual(referenceTextProblems([fixture]), ["Fixture orphan: The export has no @category, so the text reference leaves it out"])
    assert.throws(() => checkedText("text", referenceTextProblems([fixture])), /orphan/)
})

test("a regular parameter with a truncated readonly tuple is a problem, while variadic and labeled tuples pass", () => {
    const kRef = { r: "K" }
    const truncated = { k: "op", op: "readonly", t: { k: "tuple", t: [kRef, kRef] } } as never
    const variadic = { k: "op", op: "readonly", t: { k: "tuple", t: [kRef, { k: "rest", t: { k: "arr", t: kRef } }] } } as never
    const optionalTruncated = { k: "union", t: [truncated, "undefined"] } as never
    const labeledFixed = {
        k: "op",
        op: "readonly",
        t: { k: "tuple", t: [{ k: "named", n: "red", t: "number" }, { k: "named", n: "green", t: "number" }, { k: "named", n: "blue", t: "number" }] },
    } as never
    const distinctPair = { k: "op", op: "readonly", t: { k: "tuple", t: [stringType, "number"] } } as never

    const lost = referenceTextProblems([entry([method("onMany", { p: [{ n: "events", t: truncated }], r: stringType })])])
    assert.equal(lost.length, 1)
    assert.match(lost[0]!, /Parameter events has the likely truncated readonly tuple type readonly \[K, K\]/)

    const lostOptional = referenceTextProblems([entry([method("onMany", { p: [{ n: "events", o: 1, t: optionalTruncated }], r: stringType })])])
    assert.equal(lostOptional.length, 1)
    assert.match(lostOptional[0]!, /Parameter events has the likely truncated readonly tuple type/)

    assert.deepEqual(referenceTextProblems([entry([method("onMany", { p: [{ n: "events", t: variadic }], r: stringType })])]), [])
    assert.deepEqual(referenceTextProblems([entry([method("rgb", { p: [{ n: "color", t: labeledFixed }], r: stringType })])]), [])
    assert.deepEqual(referenceTextProblems([entry([method("pair", { p: [{ n: "entry", t: distinctPair }], r: stringType })])]), [])
})

function verifyBuiltOnManyRoot(docRoot: URL, label: string, requirePresent: boolean): boolean {
    const llmsRefPath = new URL("llms-reference.txt", docRoot)
    assert.ok(existsSync(llmsRefPath), `Build the site first: the check reads ${label}/llms-reference.txt`)
    const llmsRef = readFileSync(llmsRefPath, "utf8")
    const builtOnMany = llmsRef.split("\n").filter((line) => line.includes("`onMany<"))
    const clientPages = (["js-ts", "effect"] as const).map((entryKey) => {
        const htmlPath = new URL(`api/${entryKey}/client/index.html`, docRoot)
        assert.ok(existsSync(htmlPath), `Build the site first: missing ${label}/api/${entryKey}/client/index.html`)
        const plain = readFileSync(htmlPath, "utf8").replace(/<[^>]+>/g, "").replace(/\s+/g, " ")
        return { entryKey, plain }
    })
    assert.ok(!llmsRef.includes("events: readonly [K, K]"), `${label}/llms-reference.txt still renders truncated tuple`)
    for (const { entryKey, plain } of clientPages) {
        assert.ok(!plain.includes("events: readonly [K, K]"), `${label} ${entryKey} Client HTML still renders truncated tuple`)
    }
    const hasOnMany = builtOnMany.length > 0 || clientPages.some(({ plain }) => plain.includes("onMany&lt;") || plain.includes("onMany<"))
    if (!requirePresent && !hasOnMany) return false
    assert.equal(builtOnMany.length, 2, `Expected JS/TS and Effect onMany signatures in ${label}/llms-reference.txt, got ${builtOnMany.length}`)
    for (const line of builtOnMany) {
        assert.ok(line.includes("events: readonly [K, ...K[]]"), `${label}/llms-reference.txt lost rest marker: ${line}`)
    }
    for (const { entryKey, plain } of clientPages) {
        assert.ok(plain.includes("events: readonly [K, ...K[]]"), `${label} ${entryKey} Client HTML lost rest marker on onMany`)
    }
    return true
}

function verifyBuiltOnManyInDist(distDir: URL) {
    // Public builds (build-public.mjs) write _redirects and serve published Stable at dist/docs/ alongside Nightly at dist/docs/nightly/
    const isPublicBuild = existsSync(new URL("_redirects", distDir))
    const docsRoot = new URL("docs/", distDir)
    if (!isPublicBuild) {
        verifyBuiltOnManyRoot(docsRoot, "dist/docs", true)
        return
    }
    const roots: { url: URL; label: string }[] = [{ url: docsRoot, label: "dist/docs" }]
    const nightlyRoot = new URL("docs/nightly/", distDir)
    if (existsSync(nightlyRoot)) roots.push({ url: nightlyRoot, label: "dist/docs/nightly" })
    for (const root of roots) verifyBuiltOnManyRoot(root.url, root.label, false)
}

test("the generated model gives a text reference and task list with no problems", () => {
    const model = JSON.parse(readFileSync(new URL("../content/reference/model.json", import.meta.url), "utf8")) as { entries: Entry[] }
    assert.deepEqual(referenceTextProblems(model.entries), [])
    const text = referenceText(model.entries, context)
    assert.match(tasksMarkdown(model.entries, context), /^# Every client method by task/)
    // Client.onMany keeps its variadic readonly tuple in both JS/TS and Effect entries, in model, text and built HTML
    const onManyLines = text.split("\n").filter((line) => line.includes("`onMany<"))
    assert.equal(onManyLines.length, 2, `Expected JS/TS and Effect onMany signatures, got: ${onManyLines.join("\n")}`)
    for (const line of onManyLines) {
        assert.ok(line.includes("events: readonly [K, ...K[]]"), `Expected variadic readonly tuple in: ${line}`)
        assert.ok(!line.includes("events: readonly [K, K]"), `Truncated tuple leaked into: ${line}`)
    }
    verifyBuiltOnManyInDist(new URL("../dist/", import.meta.url))
    // Public text ends no line with a period. A type cut short ends with an ellipsis instead
    const periodLines = (output: string) => output.split("\n").filter((line) => /(?<!\.)\.$/.test(line))
    assert.deepEqual(periodLines(text), [])
    assert.deepEqual(periodLines(tasksMarkdown(model.entries, context)), [])
})

test("public snapshot builds skip pre-onMany Stable docs while strictly verifying Nightly or newer roots", () => {
    const writeDocRoot = (rootDir: string, llmsRef: string, clientHtml: string) => {
        mkdirSync(join(rootDir, "api/js-ts/client"), { recursive: true })
        mkdirSync(join(rootDir, "api/effect/client"), { recursive: true })
        writeFileSync(join(rootDir, "llms-reference.txt"), llmsRef)
        writeFileSync(join(rootDir, "api/js-ts/client/index.html"), clientHtml)
        writeFileSync(join(rootDir, "api/effect/client/index.html"), clientHtml)
    }
    const validLlms = [
        "- `onMany<K extends keyof ClientEvents>(events: readonly [K, ...K[]]): void`",
        "- `onMany<K extends keyof ClientEvents>(events: readonly [K, ...K[]]): Effect`",
    ].join("\n")
    const validHtml = "<code>onMany&lt;K&gt;(events: readonly [K, ...K[]])</code>"
    const truncatedLlms = [
        "- `onMany<K extends keyof ClientEvents>(events: readonly [K, K]): void`",
        "- `onMany<K extends keyof ClientEvents>(events: readonly [K, K]): Effect`",
    ].join("\n")
    const truncatedHtml = "<code>onMany&lt;K&gt;(events: readonly [K, K])</code>"

    const root = mkdtempSync(join(tmpdir(), "fluxerly-ref-public-"))
    try {
        // Local build (no _redirects) requires onMany in dist/docs/
        const localDist = join(root, "local")
        writeDocRoot(join(localDist, "docs"), "# Older docs without onMany\n", "<code>on&lt;K&gt;()</code>")
        assert.throws(() => verifyBuiltOnManyInDist(pathToFileURL(`${localDist}/`)), /Expected JS\/TS and Effect onMany/)

        // Public build with pre-onMany Stable only passes
        const stableOnly = join(root, "stable-only")
        writeDocRoot(join(stableOnly, "docs"), "# 1003.1.1 docs\n", "<code>on&lt;K&gt;()</code>")
        writeFileSync(join(stableOnly, "_redirects"), "/docs/latest /docs/ 302\n")
        assert.doesNotThrow(() => verifyBuiltOnManyInDist(pathToFileURL(`${stableOnly}/`)))

        // Public build with pre-onMany Stable and valid Nightly verifies Nightly strictly
        const withValidNightly = join(root, "valid-nightly")
        writeDocRoot(join(withValidNightly, "docs"), "# 1003.1.1 docs\n", "<code>on&lt;K&gt;()</code>")
        writeDocRoot(join(withValidNightly, "docs/nightly"), validLlms, validHtml)
        writeFileSync(join(withValidNightly, "_redirects"), "/docs/latest /docs/ 302\n")
        assert.doesNotThrow(() => verifyBuiltOnManyInDist(pathToFileURL(`${withValidNightly}/`)))

        // Public build with truncated tuple in Nightly fails
        const withBrokenNightly = join(root, "broken-nightly")
        writeDocRoot(join(withBrokenNightly, "docs"), "# 1003.1.1 docs\n", "<code>on&lt;K&gt;()</code>")
        writeDocRoot(join(withBrokenNightly, "docs/nightly"), truncatedLlms, truncatedHtml)
        writeFileSync(join(withBrokenNightly, "_redirects"), "/docs/latest /docs/ 302\n")
        assert.throws(() => verifyBuiltOnManyInDist(pathToFileURL(`${withBrokenNightly}/`)), /truncated tuple/)

        // Public build where Nightly HTML has onMany but llms-reference.txt dropped it fails
        const withMissingText = join(root, "missing-text-nightly")
        writeDocRoot(join(withMissingText, "docs"), "# 1003.1.1 docs\n", "<code>on&lt;K&gt;()</code>")
        writeDocRoot(join(withMissingText, "docs/nightly"), "# Missing onMany\n", validHtml)
        writeFileSync(join(withMissingText, "_redirects"), "/docs/latest /docs/ 302\n")
        assert.throws(() => verifyBuiltOnManyInDist(pathToFileURL(`${withMissingText}/`)), /Expected JS\/TS and Effect onMany/)
    } finally {
        rmSync(root, { recursive: true, force: true })
    }
})
