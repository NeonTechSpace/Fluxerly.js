import { readFileSync } from "node:fs"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { assertSupportedNodeVersion, isSupportedNodeVersion, nodeEngineRange } from "../../src/internal/node-support.js"
import { captureCliStreams } from "../support/cli-harness.js"
// Load the graphs before timed cases. Each case still resets evaluation before reporting its own runtime version
import "../../src/index.js"
import "../../src/effect.js"
import "../../src/testing.js"
import "../../src/effect-testing.js"

const original = Object.getOwnPropertyDescriptor(process, "versions")!

beforeEach(() => {
    vi.resetModules()
})

afterEach(() => {
    Object.defineProperty(process, "versions", original)
})

/** Report a different Node.js version for the rest of the test */
function reportNode(node: string) {
    Object.defineProperty(process, "versions", { ...original, value: { ...process.versions, node } })
}

test("the runtime and CLI use the supported lines declared at install time", () => {
    const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))
    expect(nodeEngineRange).toBe(manifest.engines.node)
})

test("the engine range excludes prereleases and ignores build metadata", () => {
    for (const node of ["22.22.2-rc.1", "24.15.0-beta.0", "v26.13.0-rc.2+build", "26.14.0-rc.1", "27.0.0-pre"]) {
        expect(isSupportedNodeVersion(node), node).toBe(false)
        expect(() => assertSupportedNodeVersion({ node })).toThrow(nodeEngineRange)
    }
    expect(isSupportedNodeVersion("22.22.2+build-1")).toBe(true)
    expect(isSupportedNodeVersion("22.22.1+build-1")).toBe(false)
})

test.each(["20.19.0", "22.12.0", "22.22.1", "23.11.1", "24.14.9", "25.9.0", "26.12.1"])(
    "Node.js %s is rejected with the accepted range and the found version",
    (node) => {
        expect(() => assertSupportedNodeVersion({ node })).toThrow(nodeEngineRange)
        expect(() => assertSupportedNodeVersion({ node })).toThrow(node)
    },
)

test.each(["22.22.2", "22.23.0", "24.15.0", "24.24.0", "26.13.0", "v26.13.1", "27.0.0"])(
    "Node.js %s is accepted",
    (node) => {
        expect(isSupportedNodeVersion(node)).toBe(true)
        expect(() => assertSupportedNodeVersion({ node })).not.toThrow()
    },
)

test("a runtime without a Node.js version is not checked", () => {
    expect(isSupportedNodeVersion(undefined)).toBeUndefined()
    expect(isSupportedNodeVersion("not-a-version")).toBeUndefined()
    expect(() => assertSupportedNodeVersion(undefined)).not.toThrow()
    expect(() => assertSupportedNodeVersion({})).not.toThrow()
})

test.each(["../../src/index.js", "../../src/effect.js", "../../src/testing.js", "../../src/effect-testing.js"])(
    "loading %s on an unsupported Node.js still fails after CLI diagnostics",
    async (entry) => {
        reportNode("22.22.1")
        const { runCli } = await import("../../src/cli.js")
        expect(await runCli(["doctor", "--help"], captureCliStreams())).toBe(0)
        await expect(import(entry)).rejects.toThrow(nodeEngineRange)
    },
)
