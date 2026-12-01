/**
 * The Node.js version check each public SDK entry point runs when it loads.
 * Invariant: Runtime entry points import this module first, so an older Node.js stops with this error before other SDK
 * code runs. CLI entry points defer the top-level check so diagnostics such as doctor, triage, invite and help can run
 * on older Node.js releases. A runtime that reports no Node.js version is not checked
 */

const deferNodeVersionCheckKey = Symbol.for("fluxerly.internal.deferNodeVersionCheck")

/** Oldest supported Node.js release, matching the package's engines field */
export const minimumNode = { major: 26, minor: 13 } as const

/** Return true when `found` meets `minimumNode`, false when older, or undefined when missing or invalid */
export function isSupportedNodeVersion(found: string | undefined): boolean | undefined {
    if (typeof found !== "string") return undefined
    const cleaned = found.trim().replace(/^v/i, "")
    const match = /^(\d+)\.(\d+)(?:\.(\d+))?(?:[-+].*)?$/.exec(cleaned)
    if (!match) return undefined
    const major = Number(match[1])
    const minor = Number(match[2])
    if (!Number.isInteger(major) || !Number.isInteger(minor)) return undefined
    return major > minimumNode.major || (major === minimumNode.major && minor >= minimumNode.minor)
}

/** Throw when the reported Node.js version is older than the supported minimum */
export function assertSupportedNodeVersion(versions: { readonly node?: string | undefined } | undefined): void {
    const found = versions?.node
    if (isSupportedNodeVersion(found) !== false) return
    throw new Error(
        `Fluxerly needs Node.js ${minimumNode.major}.${minimumNode.minor} or newer, but this is Node.js ${found}. Install a current Node.js release from https://nodejs.org, then run the bot again`,
    )
}

/** Backwards-compatible wrapper around `assertSupportedNodeVersion` */
export function checkNodeVersion(versions: { readonly node?: string | undefined } | undefined): void {
    assertSupportedNodeVersion(versions)
}

const deferredDepth = (globalThis as Record<symbol, unknown>)[deferNodeVersionCheckKey]
if (!(typeof deferredDepth === "number" && deferredDepth > 0)) {
    assertSupportedNodeVersion(globalThis.process?.versions)
}
