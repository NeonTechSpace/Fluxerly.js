// The schedule that tests a nightly before a release must never start a second live run or repeat a failed one
import { expect, test } from "vitest"
import { notDue } from "../../scripts/live-ahead.js"

const version = "1016.1.0-nightly.20261226.198"

test("a new nightly is due once, and never while another live run holds a lock", () => {
    const files = [".env.test.local", ".env.test.passes.json"]
    expect(notDue({ version, tested: undefined, files })).toBeUndefined()
    expect(notDue({ version, tested: "1016.0.0-nightly.20261225.194", files })).toBeUndefined()
    expect(notDue({ version, tested: version, files })).toContain("already tested")
    expect(notDue({ version, tested: undefined, files: [...files, ".env.test.local.lock.threads"] })).toContain("lock")
    // A tag name that is not a nightly must not reach git
    for (const other of ["", "1016.0.0", "--upload-pack=x"])
        expect(notDue({ version: other, tested: undefined, files })).toContain("not a nightly")
})
