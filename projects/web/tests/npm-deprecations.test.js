import assert from "node:assert/strict"
import { test } from "node:test"
import { npmDeprecations, unpublishedVersionNotice } from "../scripts/versions.js"

// The version menu marks what npm deprecates, from npm's registry document. Active channel versions missing from npm stop the
// build instead of going unmarked, while older historical releases removed from npm carry an explicit removal notice

test("each served version npm deprecates keeps npm's message, and the others are left out", () => {
    const packument = { versions: { "1000.0.0": { deprecated: "Upgrade to 1001.0.0 or newer" }, "1001.0.0": {}, "1001.0.0-nightly.20261104.56": { deprecated: "" } } }
    assert.deepEqual(npmDeprecations(packument, ["1000.0.0", "1001.0.0", "1001.0.0-nightly.20261104.56"]), { "1000.0.0": "Upgrade to 1001.0.0 or newer" })
})

test("a required served version npm doesn't list, or a document without versions, stops the build", () => {
    assert.throws(() => npmDeprecations({ versions: { "1001.0.0": {} } }, ["1000.0.0"]), /doesn't list 1000\.0\.0/)
    assert.throws(() => npmDeprecations({ versions: {} }, ["1000.0.0"], { required: [] }), /lists no versions/)
    assert.throws(() => npmDeprecations({ error: "Not found" }, ["1000.0.0"]), /lists no versions/)
    assert.throws(() => npmDeprecations(undefined, ["1000.0.0"]), /lists no versions/)
})

test("older historical versions absent from npm are marked as removed when active channels are present", () => {
    const packument = { versions: { "1006.0.0": {}, "1005.0.0": { deprecated: "Upgrade to 1006.0.0" } } }
    assert.deepEqual(
        npmDeprecations(packument, ["1000.0.0", "1005.0.0", "1006.0.0"], { required: ["1006.0.0"] }),
        { "1000.0.0": unpublishedVersionNotice, "1005.0.0": "Upgrade to 1006.0.0" },
    )
    assert.throws(
        () => npmDeprecations(packument, ["1000.0.0", "1007.0.0"], { required: ["1007.0.0"] }),
        /doesn't list 1007\.0\.0/,
    )
})
