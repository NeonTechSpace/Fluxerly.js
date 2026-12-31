// Shared storage keys, viewport breakpoints and clamped preference parsers for the Playground pane layout
export type PanePref = "1" | "2" | "3"

// An upright tablet or monitor, or a foldable held upright: The code stands above what it does, across the whole width
export const tallQuery =
    "(min-width: 700px) and (min-height: 960px) and (max-aspect-ratio: 799/1000), (min-width: 620px) and (max-width: 899px) and (min-height: 780px) and (max-aspect-ratio: 9/10)"
// A phone, or a window with no room for two views: One view at a time. A foldable's inner screen has the room, from 740 px side by side
export const narrowViewportQuery =
    "(max-width: 619px), (max-width: 1080px) and (max-height: 559px), (max-width: 739px) and (max-height: 779px), (max-width: 739px) and (min-aspect-ratio: 9001/10000)"
// A folded phone that would be too narrow for two views still has a half for each. playground.css repeats this one
export const halvesQuery = "(min-width: 620px) and (max-width: 739px) and (min-height: 560px) and (horizontal-viewport-segments: 2)"
// Room for the inspector beside the channel, side by side with the code or below it. playground.css repeats these three
export const wideTriPaneQuery =
    "(min-width: 1600px) and (min-aspect-ratio: 7991/10000), (min-width: 1000px) and (min-height: 1200px) and (max-aspect-ratio: 799/1000)"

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

// The channel's share of the row it splits with the inspector on a tall screen, from the same two stored widths
export function tallChannelPct(wideSplitPct: number, wideMidPct: number): number {
    return Math.round((wideMidPct / (100 - wideSplitPct)) * 1000) / 10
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
