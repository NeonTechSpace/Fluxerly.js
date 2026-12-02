// Matches typed keywords, dotted error/log codes, raw console lines, stack traces and JSON log records against the
// SDK's error and log code catalogue. Pure functions so both /docs/codes/ and unit tests share one matcher

export type CodeEntryKind = "error" | "reason" | "log"

export interface CodeEntryMeta {
    readonly id: string
    readonly kind: CodeEntryKind
    readonly code: string
    readonly errorClass?: string
    readonly values?: readonly string[]
    readonly allReasons?: boolean
    readonly text: string
}

export interface CodeMatchHit {
    readonly entryId: string
    readonly kind: CodeEntryKind
    readonly matchedToken: string
    readonly templateCode: string
    readonly extractedValue?: string
}

export interface CodeQueryPlan {
    readonly mode: "idle" | "extracted" | "keyword"
    readonly hits: readonly CodeMatchHit[]
    readonly visibleIds: ReadonlySet<string>
    readonly highlightedIds: ReadonlySet<string>
    readonly highlightedValues: ReadonlyMap<string, ReadonlySet<string>>
}

interface CandidateToken {
    readonly value: string
    readonly explicit: boolean
}

const placeholderSegment = /^<[^>]+>$/
const validSegmentToken = /^[A-Za-z][A-Za-z0-9_-]*$/
const knownMultiPlaceholders: Readonly<Record<string, readonly ReadonlySet<string>[]>> = {
    "connection.<phase>.<reason>": [new Set(["discovery", "gateway"]), new Set(["network", "protocol", "closed"])],
}

function collectJsonCandidates(
    value: unknown,
    codes: CandidateToken[],
    errorClasses: string[],
    depth = 0,
): void {
    if (depth > 12 || value === null || typeof value !== "object") return
    if (Array.isArray(value)) {
        for (const item of value) collectJsonCandidates(item, codes, errorClasses, depth + 1)
        return
    }
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        if (typeof entry === "string") {
            const trimmed = entry.trim()
            if ((key === "code" || key === "errorCode") && trimmed.includes(".")) {
                codes.push({ value: trimmed, explicit: true })
            } else if (key === "name" && /^[A-Z][A-Za-z0-9]*(?:Error|Defect)$/.test(trimmed)) {
                errorClasses.push(trimmed)
            }
        } else if (entry !== null && typeof entry === "object") {
            collectJsonCandidates(entry, codes, errorClasses, depth + 1)
        }
    }
}

function tryParseJsonFragment(raw: string, codes: CandidateToken[], errorClasses: string[]): void {
    const start = raw.indexOf("{")
    const end = raw.lastIndexOf("}")
    if (start < 0 || end <= start) return
    try {
        collectJsonCandidates(JSON.parse(raw.slice(start, end + 1)), codes, errorClasses)
    } catch {
        // Non-JSON lines fall through to bracket and dotted-token extraction
    }
}

function extractCandidates(raw: string): { codes: CandidateToken[]; errorClasses: string[] } {
    const codes: CandidateToken[] = []
    const errorClasses: string[] = []

    const trimmed = raw.trim()
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        try {
            collectJsonCandidates(JSON.parse(trimmed), codes, errorClasses)
        } catch {
            // Fall back to line-by-line JSON parsing for NDJSON logs
        }
    }
    for (const line of raw.split(/\r?\n/)) {
        if (line.includes("{") && line.includes("}")) tryParseJsonFragment(line, codes, errorClasses)
    }

    for (const match of raw.matchAll(/\[([A-Za-z][A-Za-z0-9]*(?:\.(?:<[A-Za-z][A-Za-z0-9_-]*>|[A-Za-z0-9_-]+))+)\]/g)) {
        codes.push({ value: match[1]!, explicit: true })
    }
    for (const match of raw.matchAll(
        /(?<![A-Za-z0-9_./-])([A-Za-z][A-Za-z0-9]*(?:\.(?:<[A-Za-z][A-Za-z0-9_-]*>|[A-Za-z0-9_-]+))+)(?![A-Za-z0-9_-]|\.(?:<[A-Za-z][A-Za-z0-9_-]*>|[A-Za-z0-9_-]+))/g,
    )) {
        codes.push({ value: match[1]!, explicit: false })
    }
    for (const match of raw.matchAll(/\b([A-Z][A-Za-z0-9]*(?:Error|Defect))\b/g)) {
        errorClasses.push(match[1]!)
    }

    const uniqueCodes: CandidateToken[] = []
    const seen = new Map<string, number>()
    for (const candidate of codes) {
        const key = candidate.value.toLowerCase()
        const existing = seen.get(key)
        if (existing === undefined) {
            seen.set(key, uniqueCodes.length)
            uniqueCodes.push(candidate)
        } else if (candidate.explicit && !uniqueCodes[existing]!.explicit) {
            uniqueCodes[existing] = candidate
        }
    }

    return { codes: uniqueCodes, errorClasses: [...new Set(errorClasses)] }
}

function matchTemplate(
    candidate: CandidateToken,
    entry: CodeEntryMeta,
): { matched: true; extractedValue?: string } | { matched: false } {
    const token = candidate.value
    if (token.toLowerCase() === entry.code.toLowerCase()) return { matched: true }
    if (!entry.code.includes("<")) return { matched: false }

    const templateParts = entry.code.split(".")
    const tokenParts = token.split(".")
    if (templateParts.length !== tokenParts.length) return { matched: false }

    const captured: string[] = []
    for (let index = 0; index < templateParts.length; index++) {
        const expected = templateParts[index]!
        const actual = tokenParts[index]!
        if (placeholderSegment.test(expected)) {
            if (!validSegmentToken.test(actual)) return { matched: false }
            captured.push(actual)
        } else if (expected.toLowerCase() !== actual.toLowerCase()) {
            return { matched: false }
        }
    }

    if (captured.length === 1 && entry.values?.length) {
        const canonical = entry.values.find((value) => value.toLowerCase() === captured[0]!.toLowerCase())
        if (!canonical) return { matched: false }
        return { matched: true, extractedValue: canonical }
    }

    const multiRules = knownMultiPlaceholders[entry.code]
    if (multiRules && captured.length === multiRules.length) {
        const valid = captured.every((value, index) => multiRules[index]!.has(value.toLowerCase()))
        if (!valid) return { matched: false }
        return { matched: true, extractedValue: captured.at(-1)!.toLowerCase() }
    }

    // Unknown multi-placeholder templates require explicit bracket or JSON context to avoid matching property chains
    if (candidate.explicit) return { matched: true, extractedValue: captured.at(-1) }
    return { matched: false }
}

/** Match a search query or pasted log against the code catalogue entries */
export function evaluateCodeQuery(
    rawQuery: string,
    entries: readonly CodeEntryMeta[],
    kindFilter: "" | CodeEntryKind = "",
): CodeQueryPlan {
    const trimmed = rawQuery.trim()
    const allowedByKind = (entry: CodeEntryMeta) => !kindFilter || entry.kind === kindFilter

    if (!trimmed) {
        return {
            mode: "idle",
            hits: [],
            visibleIds: new Set(entries.filter(allowedByKind).map((entry) => entry.id)),
            highlightedIds: new Set(),
            highlightedValues: new Map(),
        }
    }

    const codeEntries = entries.filter((entry) => entry.kind === "error" || entry.kind === "log")
    const reasonByName = new Map(
        entries.filter((entry) => entry.kind === "reason").map((entry) => [entry.code.toLowerCase(), entry]),
    )
    const { codes, errorClasses } = extractCandidates(trimmed)

    const hits: CodeMatchHit[] = []
    const seenHitKeys = new Set<string>()
    const visibleIds = new Set<string>()
    const highlightedIds = new Set<string>()
    const highlightedValues = new Map<string, Set<string>>()

    const recordValue = (entryId: string, value: string) => {
        let values = highlightedValues.get(entryId)
        if (!values) {
            values = new Set()
            highlightedValues.set(entryId, values)
        }
        values.add(value)
    }

    const pushHit = (entry: CodeEntryMeta, matchedToken: string, extractedValue?: string) => {
        const key = `${entry.id}:${matchedToken.toLowerCase()}`
        if (!seenHitKeys.has(key)) {
            seenHitKeys.add(key)
            hits.push({
                entryId: entry.id,
                kind: entry.kind,
                matchedToken,
                templateCode: entry.code,
                ...(extractedValue ? { extractedValue } : {}),
            })
        }
    }

    const addHit = (entry: CodeEntryMeta, matchedToken: string, extractedValue?: string) => {
        const entryVisible = allowedByKind(entry)
        const reasonEntry =
            extractedValue && entry.allReasons ? reasonByName.get(extractedValue.toLowerCase()) : undefined
        const reasonVisible = Boolean(reasonEntry && allowedByKind(reasonEntry))
        if (!entryVisible && !reasonVisible) return

        if (entryVisible) {
            pushHit(entry, matchedToken, extractedValue)
            visibleIds.add(entry.id)
            highlightedIds.add(entry.id)
            if (extractedValue) recordValue(entry.id, extractedValue)
        }
        if (reasonEntry && reasonVisible) {
            if (!entryVisible) pushHit(reasonEntry, matchedToken, extractedValue)
            visibleIds.add(reasonEntry.id)
            highlightedIds.add(reasonEntry.id)
        }
    }

    for (const candidate of codes) {
        const lower = candidate.value.toLowerCase()
        for (const entry of codeEntries) {
            if (entry.code.toLowerCase() === lower) {
                addHit(entry, candidate.value)
            }
        }
        for (const entry of codeEntries) {
            if (!entry.code.includes("<") || entry.code.toLowerCase() === lower) continue
            const matched = matchTemplate(candidate, entry)
            if (matched.matched) addHit(entry, candidate.value, matched.extractedValue)
        }
    }

    // If a pasted stack trace names an SDK error class without printing its bracketed code, surface that class's entries
    if (hits.length === 0 && errorClasses.length > 0) {
        for (const className of errorClasses) {
            for (const entry of codeEntries) {
                if (entry.errorClass?.toLowerCase() === className.toLowerCase()) {
                    addHit(entry, className)
                }
            }
        }
    }

    if (hits.length > 0) {
        return {
            mode: "extracted",
            hits,
            visibleIds,
            highlightedIds,
            highlightedValues,
        }
    }

    const terms = trimmed.toLowerCase().split(/\s+/).filter(Boolean)
    for (const entry of entries) {
        if (!allowedByKind(entry)) continue
        if (terms.every((term) => entry.text.includes(term))) visibleIds.add(entry.id)
    }

    return {
        mode: "keyword",
        hits: [],
        visibleIds,
        highlightedIds,
        highlightedValues,
    }
}

export interface FormattedCodeHitChip {
    readonly entryId: string
    readonly label: string
    readonly ariaLabel: string
}

/** Format visible hit chips, disambiguating entries that share the same displayed label */
export function formatCodeHitChips(hits: readonly CodeMatchHit[]): readonly FormattedCodeHitChip[] {
    const baseLabels = hits.map((hit) =>
        hit.matchedToken.toLowerCase() === hit.templateCode.toLowerCase()
            ? hit.templateCode
            : `${hit.matchedToken} -> ${hit.templateCode}`,
    )
    const counts = new Map<string, number>()
    for (const base of baseLabels) {
        const key = base.toLowerCase()
        counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return hits.map((hit, index) => {
        const base = baseLabels[index]!
        const duplicate = (counts.get(base.toLowerCase()) ?? 0) > 1
        const label = duplicate ? `${base} (${hit.kind})` : base
        const ariaLabel = duplicate ? `${label} entry` : label
        return { entryId: hit.entryId, label, ariaLabel }
    })
}

/** Count distinct matched code tokens across visible hits (case-insensitive) */
export function countMatchedCodeTokens(hits: readonly CodeMatchHit[]): number {
    return new Set(hits.map((hit) => hit.matchedToken.toLowerCase())).size
}
