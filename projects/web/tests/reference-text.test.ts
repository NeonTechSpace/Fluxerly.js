// Tests the condensed text reference for AI tools against the reference model: whole first sentences, rest parameters
// that take any number of arguments, static members and exports without a category, on small fixtures and on the
// generated model itself
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { test } from "node:test"
import type { Codes, Entry, Member, Signature } from "../src/lib/reference.ts"
import type { Endpoints } from "../src/lib/endpoints.ts"
import { checkedText, codesMarkdown, endpointsMarkdown, firstSentence, referenceText, referenceTextProblems, shownSentence, tasksMarkdown } from "../src/lib/reference-text.ts"
import { siteOrigin } from "../src/lib/site-address.mjs"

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

test("the examples guide and combined Markdown keep Playground links usable away from the site", () => {
    const dist = new URL("../dist/", import.meta.url)
    // Published snapshots can predate the complete bot presets
    const publicBuild = existsSync(new URL("_redirects", dist))
    for (const file of ["docs/examples.md", "docs/llms-full.txt"]) {
        const markdown = readFileSync(new URL(file, dist), "utf8")
        const links = [...markdown.matchAll(/\]\(([^)\s]+)\)/g)].map((match) => match[1]!)
        assert.equal(links.find((url) => /^\/(?!\/)/.test(url)), undefined, file)
        if (!publicBuild) assert.ok(links.includes(`${siteOrigin}/playground/#tickets`), file)
    }
})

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

test("codesMarkdown renders error families, operation reasons and log codes with absolute URLs and no trailing periods", () => {
    const sampleCodes: Codes = {
        errors: [
            {
                code: "guild.<reason>",
                error: "GuildOperationError",
                url: "/docs/api/js-ts/guildoperationerror/",
                meaning: "A guild request failed.",
                action: "Read the hint.",
                values: ["input", "rejected"],
            },
            {
                code: "supervisor.ipc.<reason>",
                error: "SupervisorIpcError",
                url: "/docs/api/js-ts/supervisoripcerror/",
                meaning: "An IPC request failed",
                values: ["timeout", "disconnected"],
            },
        ],
        reasons: [
            { reason: "input", meaning: "An input value is invalid." },
            { reason: "rejected", meaning: "Fluxer refused the request." },
        ],
        logs: [
            {
                code: "commands.failed",
                levels: ["debug", "error"],
                meaning: "A command threw or failed.",
                action: "Fix the command.",
            },
        ],
    }
    const output = codesMarkdown(sampleCodes, context)
    assert.match(output, /^# Error and log codes/)
    assert.match(output, /### GuildOperationError\n\nPage: https:\/\/example\.test\/docs\/api\/js-ts\/guildoperationerror\//)
    assert.match(output, /- `guild\.<reason>`: A guild request failed\n  - Values: Any of the operation reasons\n  - What to do: Read the hint/)
    assert.match(output, /- `supervisor\.ipc\.<reason>`: An IPC request failed\n  - Values: `timeout`, `disconnected`/)
    assert.match(output, /## Operation reasons\n\n- `input`: An input value is invalid/)
    assert.match(output, /### commands\n\n- `commands\.failed` \(debug, error\): A command threw or failed/)
    assert.deepEqual(output.split("\n").filter((line) => /(?<!\.)\.$/.test(line)), [])

    const generated = JSON.parse(readFileSync(new URL("../content/reference/codes.json", import.meta.url), "utf8")) as Codes
    const generatedMd = codesMarkdown(generated, context)
    assert.ok(generatedMd.includes("`guild.<reason>`"))
    assert.ok(generatedMd.includes("`commands.failed`"))
    assert.deepEqual(generatedMd.split("\n").filter((line) => /(?<!\.)\.$/.test(line)), [])
})

test("endpointsMarkdown renders coverage counts, mapped methods and rest fallbacks with absolute URLs and no trailing periods", () => {
    const sampleEndpoints: Endpoints = {
        source: {
            fluxer: { repository: "fluxerapp/fluxer", commit: "99c155e35dae71810de02e044bc0975c861f3af0", openapi: "openapi.json", sha256: "0".repeat(64) },
            docs: "https://docs.fluxer.com/http-api/",
            sdk: { version: "1.0.0", commit: null },
        },
        leftOut: { userSession: 10, admin: 2 },
        rest: { name: "client.rest.request", url: "/docs/api/js-ts/client-and-lifecycle/#restrequests-request" },
        restCall: { name: "client.rest.call", url: "/docs/api/js-ts/client-and-lifecycle/#restrequests-call" },
        counts: { routes: 4, withMethod: 1, typedCall: 1, rest: 1, noToken: 1, oauth2: 0, webhookToken: 0 },
        areas: [
            {
                title: "Auth",
                slug: "auth",
                url: "https://docs.fluxer.com/http-api/auth/",
                routes: [{ method: "POST", path: "/auth/login", summary: "Login", docs: null, methods: [], fallback: "noToken" }],
            },
            {
                title: "Stage Instances",
                slug: "stage-instances",
                url: "https://docs.fluxer.com/http-api/stage-instances/",
                routes: [
                    {
                        method: "POST",
                        path: "/stage-instances",
                        summary: "Create stage instance",
                        docs: "https://docs.fluxer.com/http-api/stage-instances/#create-stage-instance",
                        methods: [{ name: "client.stages.create", url: "/docs/api/js-ts/channels/#stages-create" }],
                    },
                    {
                        method: "POST",
                        path: "/channels/{channel_id}/attachments/abort",
                        summary: "Abort upload",
                        docs: null,
                        methods: [],
                        fallback: "typedCall",
                        note: "Used automatically. Use client.rest.call for a standalone abort",
                    },
                    {
                        method: "GET",
                        path: "/custom/raw",
                        summary: "Raw route",
                        docs: null,
                        methods: [],
                        fallback: "rest",
                    },
                ],
            },
        ],
    }
    const output = endpointsMarkdown(sampleEndpoints, context)
    assert.match(output, /^# Fluxer endpoints/)
    assert.match(output, /1 of 3 routes have a Fluxerly method\. 1 more works through \[`client\.rest\.call`\]\(https:\/\/example\.test\/docs\/api\/js-ts\/client-and-lifecycle\/#restrequests-call\), and 1 through \[`client\.rest\.request`\]\(https:\/\/example\.test\/docs\/api\/js-ts\/client-and-lifecycle\/#restrequests-request\)/)
    assert.match(output, /Checked against Fluxer commit `99c155e35dae`/)
    assert.match(output, /\[`client\.stages\.create`\]\(https:\/\/example\.test\/docs\/api\/js-ts\/channels\/#stages-create\)/)
    assert.match(output, /Use \[`client\.rest\.call`\]\(https:\/\/example\.test\/docs\/api\/js-ts\/client-and-lifecycle\/#restrequests-call\) for a standalone abort/)
    assert.match(output, /Use \[`client\.rest\.request`\]\(https:\/\/example\.test\/docs\/api\/js-ts\/client-and-lifecycle\/#restrequests-request\)/)
    assert.equal(output.includes("/auth/login"), false)
    assert.deepEqual(output.split("\n").filter((line) => /(?<!\.)\.$/.test(line)), [])

    const generated = JSON.parse(readFileSync(new URL("../content/reference/endpoints.json", import.meta.url), "utf8")) as Endpoints
    const generatedMd = endpointsMarkdown(generated, context)
    assert.match(generatedMd, /^# Fluxer endpoints/)
    assert.deepEqual(generatedMd.split("\n").filter((line) => /(?<!\.)\.$/.test(line)), [])
})
