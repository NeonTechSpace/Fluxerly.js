import assert from "node:assert/strict"
import { test } from "node:test"
import { npmVersionStatus, removedVersionNotice } from "../scripts/versions.js"

// The version menu marks npm-deprecated versions with npm's message and older versions no longer on npm as removed.
// Active channel versions missing from npm stop the build instead of going unmarked

test("each served version npm deprecates keeps npm's message, and active non-deprecated versions stay clear", () => {
    const packument = { versions: { "1000.0.0": { deprecated: "Upgrade to 1001.0.0 or newer" }, "1001.0.0": {}, "1001.0.0-nightly.20261104.56": { deprecated: "" } } }
    assert.deepEqual(npmVersionStatus(packument, ["1000.0.0", "1001.0.0", "1001.0.0-nightly.20261104.56"]), {
        deprecated: { "1000.0.0": "Upgrade to 1001.0.0 or newer" },
        removed: {},
    })
})

test("a required served version npm doesn't list, or a document without versions, stops the build", () => {
    assert.throws(() => npmVersionStatus({ versions: { "1001.0.0": {} } }, ["1000.0.0"]), /doesn't list 1000\.0\.0/)
    assert.throws(() => npmVersionStatus({ versions: {} }, ["1000.0.0"], { required: [] }), /lists no versions/)
    assert.throws(() => npmVersionStatus({ error: "Not found" }, ["1000.0.0"]), /lists no versions/)
    assert.throws(() => npmVersionStatus(undefined, ["1000.0.0"]), /lists no versions/)
})

test("older historical versions absent from npm are marked as removed separately from deprecated versions", () => {
    const packument = { versions: { "1006.0.0": {}, "1005.0.0": { deprecated: "Upgrade to 1006.0.0" } } }
    assert.deepEqual(
        npmVersionStatus(packument, ["1000.0.0", "1005.0.0", "1006.0.0"], { required: ["1006.0.0"] }),
        {
            deprecated: { "1005.0.0": "Upgrade to 1006.0.0" },
            removed: { "1000.0.0": removedVersionNotice },
        },
    )
    assert.throws(
        () => npmVersionStatus(packument, ["1000.0.0", "1007.0.0"], { required: ["1007.0.0"] }),
        /doesn't list 1007\.0\.0/,
    )
})
