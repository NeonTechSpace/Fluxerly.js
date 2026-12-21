// One minimum per maintained LTS line, oldest first. Keep newer runtimes installable without
// extending the compatibility guarantee beyond the tested lines
const nodeFloors = [
    [22, 22, 2],
    [24, 15, 0],
    [26, 13, 0],
] as const
const latestFloor = nodeFloors.at(-1)!
export const nodeEngineRange = nodeFloors
    .map((floor) => (floor === latestFloor ? ">=" : "^") + floor.join("."))
    .join(" || ")

/** Match the Node.js engine range, returning undefined for missing or unrecognizable versions */
export function isSupportedNodeVersion(found: string | undefined): boolean | undefined {
    if (typeof found !== "string") return undefined
    const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:([-+]).*)?$/i.exec(found.trim())
    if (!match) return undefined
    // The npm range excludes prereleases on every line. Build metadata never affects precedence
    if (match[4] === "-") return false
    const major = Number(match[1])
    const minor = Number(match[2])
    const patch = Number(match[3] ?? 0)
    if (!Number.isInteger(major) || !Number.isInteger(minor) || !Number.isInteger(patch)) return undefined
    if (major > latestFloor[0]) return true
    return nodeFloors.some(
        ([line, minMinor, minPatch]) =>
            major === line && (minor > minMinor || (minor === minMinor && patch >= minPatch)),
    )
}

/** Reject an unsupported Node.js release without requiring other runtimes to report a Node.js version */
export function assertSupportedNodeVersion(versions: { readonly node?: string | undefined } | undefined): void {
    const found = versions?.node
    if (isSupportedNodeVersion(found) !== false) return
    throw new Error(
        `Fluxerly needs Node.js ${nodeEngineRange}, but this is Node.js ${found}. Install the latest Node.js LTS from https://nodejs.org, then run the bot again`,
    )
}
