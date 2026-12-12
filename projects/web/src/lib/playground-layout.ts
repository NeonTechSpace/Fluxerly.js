// Shared storage keys, viewport breakpoints and clamped preference parsers for the Playground pane layout
export type PanePref = "1" | "2" | "3"

export const narrowViewportQuery = "(max-width: 1080px)"
export const wideTriPaneQuery = "(min-width: 1840px) and (min-aspect-ratio: 4/5)"

export const layoutStorageKey = "fluxerly.playground.layout.v1"
export const splitStorageKey = "fluxerly.playground.split.v1"
export const wideSplitStorageKey = "fluxerly.playground.split-wide.v1"
export const wideInspectorSplitStorageKey = "fluxerly.playground.split-wide-ins.v1"

export const defaultSplitPct = 54
export const minSplitPct = 34
export const maxSplitPct = 66

export const defaultWideSplitPct = 40
export const defaultWideMidPct = 32
export const minTriPanePct = 22
export const maxTriCombinedPct = 76
export const maxWideSplitPct = maxTriCombinedPct - minTriPanePct

export function clampSplit(value: number, min = minSplitPct, max = maxSplitPct): number {
    return Math.round(Math.max(min, Math.min(max, value)) * 10) / 10
}

export function parseStoredPanePref(raw: string | null): PanePref | null {
    return raw === "1" || raw === "2" || raw === "3" ? raw : null
}

export function parseStoredSplitPct(raw: string | null): number | null {
    if (raw === null || raw.trim() === "") return null
    const parsed = Number(raw)
    if (!Number.isFinite(parsed) || parsed < minSplitPct || parsed > maxSplitPct) return null
    return clampSplit(parsed)
}

export function parseStoredWideSplits(
    rawWide: string | null,
    rawMid: string | null,
): { readonly wideSplitPct: number; readonly wideMidPct: number } | null {
    if (rawWide === null && rawMid === null) return null
    const parsedWide = rawWide !== null && rawWide.trim() !== "" ? Number(rawWide) : Number.NaN
    const parsedMid = rawMid !== null && rawMid.trim() !== "" ? Number(rawMid) : Number.NaN
    const wideSplitPct =
        Number.isFinite(parsedWide) && parsedWide >= minTriPanePct && parsedWide <= maxWideSplitPct
            ? clampSplit(parsedWide, minTriPanePct, maxWideSplitPct)
            : defaultWideSplitPct
    const maxMid = Math.max(minTriPanePct, maxTriCombinedPct - wideSplitPct)
    const wideMidPct =
        Number.isFinite(parsedMid) && parsedMid >= minTriPanePct && parsedMid <= maxWideSplitPct
            ? clampSplit(parsedMid, minTriPanePct, maxMid)
            : clampSplit(defaultWideMidPct, minTriPanePct, maxMid)
    return { wideSplitPct, wideMidPct }
}

export function resolveEffectivePanes(
    panePref: PanePref,
    narrowViewport: boolean,
    wideViewport: boolean,
): 1 | 2 | 3 {
    return narrowViewport || panePref === "1" ? 1 : wideViewport && panePref === "3" ? 3 : 2
}
