import assert from "node:assert/strict"
import { test } from "node:test"
import { downloadHistory, formatCount } from "../src/lib/downloads.ts"

test("The download chart writes its dates and counts as the browser's own English format would", () => {
    const start = Date.UTC(2025, 11, 1)
    const days = Array.from({ length: 100 }, (_, index) => ({ day: new Date(start + index * 86_400_000).toISOString().slice(0, 10), downloads: 1 }))
    const format = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" })
    assert.deepEqual(
        downloadHistory(days).points.map(({ label }) => label),
        days.map(({ day }) => format.format(new Date(day))),
    )
    for (const count of [0, 7, 999, 1000, 12_345, 1_234_567]) assert.equal(formatCount(count), count.toLocaleString("en-US"))
})
