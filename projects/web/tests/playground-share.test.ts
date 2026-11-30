import assert from "node:assert/strict"
import { test } from "node:test"
import { decodeShareState, encodeShareState, parseSharePayload } from "../src/lib/playground-share.ts"

const toBase64Url = (text: string) => Buffer.from(text, "utf8").toString("base64url")

test("encodeShareState and decodeShareState round-trip sdkChannel for stable and nightly", async () => {
    const nightlyToken = await encodeShareState({
        preset: "commands",
        mode: "default",
        sdkChannel: "nightly",
        code: 'import { defineBot } from "@neontechspace/fluxerly"\nexport default defineBot({})',
    })
    assert.ok(nightlyToken)
    const nightly = await decodeShareState(nightlyToken)
    assert.deepEqual(nightly, {
        preset: "commands",
        mode: "default",
        sdkChannel: "nightly",
        code: 'import { defineBot } from "@neontechspace/fluxerly"\nexport default defineBot({})',
    })

    const stableToken = await encodeShareState({
        preset: "effect",
        mode: "effect",
        sdkChannel: "stable",
        code: "export default {}",
    })
    assert.ok(stableToken)
    const stable = await decodeShareState(stableToken)
    assert.deepEqual(stable, {
        preset: "effect",
        mode: "effect",
        sdkChannel: "stable",
        code: "export default {}",
    })
})

test("legacy share links without sdkChannel default safely to stable", async () => {
    const legacyRaw = `r.${toBase64Url(JSON.stringify({ preset: "results", mode: "default", code: "export default {}" }))}`
    const decoded = await decodeShareState(legacyRaw)
    assert.deepEqual(decoded, {
        preset: "results",
        mode: "default",
        sdkChannel: "stable",
        code: "export default {}",
    })
    assert.equal(parseSharePayload({ code: "x", sdkChannel: "canary" })?.sdkChannel, "stable")
    assert.equal(parseSharePayload({ code: "x" })?.sdkChannel, "stable")
})

test("rejects oversized or malformed share payloads cleanly", async () => {
    assert.equal(
        await encodeShareState({
            preset: "commands",
            mode: "default",
            sdkChannel: "stable",
            code: "a".repeat(70_000),
        }),
        null,
    )
    assert.equal(await decodeShareState("invalid"), null)
})
