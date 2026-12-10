import { describe, expect, test } from "vitest"
import { lookupSdkCodes, runCodesCommand } from "../../src/internal/codes-command.js"
import { errorCodes, logCodes, operationReasonMeanings } from "../../src/internal/code-catalogue.js"
import { captureCliStreams } from "../support/cli-harness.js"

describe("fluxerly codes offline lookup command", () => {
    test("lists every error code, operation reason and log code when called with no query", () => {
        const result = lookupSdkCodes(undefined)
        expect(result.query).toBeNull()
        expect(result.errors.length).toBe(Object.keys(errorCodes).length)
        expect(result.reasons.length).toBe(Object.keys(operationReasonMeanings).length)
        expect(result.logs.length).toBe(Object.keys(logCodes).length)
        expect(result.total).toBe(result.errors.length + result.reasons.length + result.logs.length)

        const streams = captureCliStreams()
        expect(runCodesCommand([], streams)).toBe(0)
        expect(streams.stderr()).toBe("")
        expect(streams.stdout()).toContain("Error codes")
        expect(streams.stdout()).toContain("Operation reasons")
        expect(streams.stdout()).toContain("Log codes")
        expect(streams.stdout()).toContain("auth.rejected")
        expect(streams.stdout()).toContain("ratelimit.wait")
    })

    test("resolves exact codes and concrete family codes such as guild.rejected and connection.gateway.closed", () => {
        const guildRejected = lookupSdkCodes("guild.rejected")
        expect(guildRejected.errors.map((item) => item.code)).toEqual(["guild.<reason>"])
        expect(guildRejected.reasons.map((item) => item.reason)).toEqual(["rejected"])

        const connClosed = lookupSdkCodes("connection.gateway.closed")
        expect(connClosed.errors.map((item) => item.code)).toEqual(["connection.<phase>.<reason>"])

        const logMatch = lookupSdkCodes("ratelimit.wait")
        expect(logMatch.logs.map((item) => item.code)).toEqual(["ratelimit.wait"])
        expect(logMatch.logs[0]?.levels).toEqual(["debug", "warn"])
    })

    test("supports substring filtering, --kind and pure --json output even on a 24-bit color TTY", () => {
        const filtered = captureCliStreams({ isTTY: true, depth: 24, columns: 100, rows: 30 })
        expect(runCodesCommand(["ConfigurationError", "--kind=errors", "--json"], filtered)).toBe(0)
        expect(filtered.stderr()).toBe("")
        expect(filtered.stdout()).not.toContain("\x1b[")
        const parsed = JSON.parse(filtered.stdout()) as {
            query: string
            kind: string
            errors: { code: string; error: string }[]
            logs: unknown[]
            reasons: unknown[]
        }
        expect(parsed.query).toBe("ConfigurationError")
        expect(parsed.kind).toBe("errors")
        expect(parsed.errors.some((item) => item.code === "configuration.invalid")).toBe(true)
        expect(parsed.logs).toEqual([])
        expect(parsed.reasons).toEqual([])

        const reasonsOnly = captureCliStreams()
        expect(runCodesCommand(["notFound", "--kind", "reasons"], reasonsOnly)).toBe(0)
        expect(reasonsOnly.stdout()).toContain("HTTP 404")
        expect(reasonsOnly.stdout()).not.toContain("Log codes")
    })

    test("exits 1 for unmatched queries and returns usage for invalid flags", () => {
        const none = captureCliStreams()
        expect(runCodesCommand(["definitely.not.a.real.sdk.code"], none)).toBe(1)
        expect(none.stdout()).toBe("")
        expect(none.stderr()).toContain("No SDK codes matched")

        const noneJson = captureCliStreams()
        expect(runCodesCommand(["definitely.not.a.real.sdk.code", "--json"], noneJson)).toBe(1)
        expect(JSON.parse(noneJson.stdout())).toMatchObject({ total: 0, errors: [], reasons: [], logs: [] })

        for (const args of [["--kind"], ["--kind=bogus"], ["--json=true"], ["--unknown"], ["a", "b"]]) {
            const bad = captureCliStreams()
            expect(runCodesCommand(args, bad), args.join(" ")).toBe("usage")
            expect(bad.stderr()).not.toBe("")
        }
        expect(runCodesCommand(["--help"], captureCliStreams())).toBe("help")
    })
})
