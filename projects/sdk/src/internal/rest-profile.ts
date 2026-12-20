import { maskText } from "./masking.js"
import type { TestRequest } from "./testing/types.js"

const excessiveRequestThreshold = 5

/** One REST cost warning flagged for a single simulated user turn */
export interface RestCostWarning {
    readonly kind: "excessive_requests" | "duplicate_get" | "n_plus_one"
    readonly message: string
    readonly count: number
    readonly route?: string
}

/** REST cost analysis captured for one simulated turn */
export interface RestTurnProfile {
    readonly turnId: number
    readonly trigger: string
    readonly totalRequests: number
    readonly byRoute: readonly { readonly route: string; readonly count: number }[]
    readonly warnings: readonly RestCostWarning[]
    readonly timestamp: string
}

/** Normalize concrete Fluxer snowflake segments in a REST path to `:id` templates for cost profiling */
export function normalizeRestRoute(path: string): string {
    return path
        .split("/")
        .map((segment) => (/^\d+$/.test(segment) ? ":id" : segment))
        .join("/")
}

export function stableQueryKey(query: Readonly<Record<string, string>>, secrets: readonly string[] = []): string {
    const entries = Object.entries(query).sort(([left], [right]) => left.localeCompare(right))
    if (entries.length === 0) return ""
    return maskText(`?${entries.map(([key, value]) => `${key}=${value}`).join("&")}`, secrets)
}

/** Analyze one turn's REST requests and flag excessive calls, duplicate GETs or N+1 query patterns */
export function profileRestTurn(
    turnId: number,
    trigger: string,
    requests: readonly TestRequest[],
    options: string | { readonly timestamp?: string; readonly secrets?: readonly string[] } = {},
): RestTurnProfile {
    const timestamp = typeof options === "string" ? options : (options.timestamp ?? new Date().toISOString())
    const secrets = typeof options === "string" ? [] : (options.secrets ?? [])
    const routeCounts = new Map<string, number>()
    const exactGetCounts = new Map<string, number>()
    const getTemplateDistinct = new Map<string, Set<string>>()

    for (const request of requests) {
        const maskedPath = maskText(request.path, secrets)
        const template = `${request.method} ${normalizeRestRoute(maskedPath)}`
        routeCounts.set(template, (routeCounts.get(template) ?? 0) + 1)
        if (request.method === "GET") {
            const concrete = `${maskedPath}${stableQueryKey(request.query, secrets)}`
            const exactKey = `GET ${concrete}`
            exactGetCounts.set(exactKey, (exactGetCounts.get(exactKey) ?? 0) + 1)
            const seen = getTemplateDistinct.get(template) ?? new Set<string>()
            seen.add(concrete)
            getTemplateDistinct.set(template, seen)
        }
    }

    const warnings: RestCostWarning[] = []
    if (requests.length >= excessiveRequestThreshold) {
        warnings.push({
            kind: "excessive_requests",
            count: requests.length,
            message: `Turn triggered ${requests.length} REST requests (threshold ${excessiveRequestThreshold}). Consider caching or batching reads`,
        })
    }
    for (const [exactKey, count] of exactGetCounts) {
        if (count >= 2) {
            warnings.push({
                kind: "duplicate_get",
                count,
                route: exactKey,
                message: `Repeated identical request ${exactKey} (${count} times in one turn). Consider preferCache or getOrFetch`,
            })
        }
    }
    for (const [template, distinctPaths] of getTemplateDistinct) {
        if (distinctPaths.size >= 3) {
            warnings.push({
                kind: "n_plus_one",
                count: distinctPaths.size,
                route: template,
                message: `Possible N+1 pattern on ${template} (${distinctPaths.size} distinct requests in one turn). Consider enabling cache or batching`,
            })
        }
    }

    const byRoute = [...routeCounts.entries()]
        .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
        .map(([route, count]) => ({ route, count }))

    return {
        turnId,
        trigger: maskText(trigger, secrets),
        totalRequests: requests.length,
        byRoute,
        warnings,
        timestamp,
    }
}
