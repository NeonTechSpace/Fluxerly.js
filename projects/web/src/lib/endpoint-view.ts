// What the endpoint map page shows of the generated data. The data keeps every route a bot or an OAuth2 application
// can be authorized for. The page keeps routes with a Fluxerly method, routes a bot token can send through
// client.rest.call or client.rest.request, and owner-only routes shown with a note so nobody takes their absence as a
// gap. Owner-only routes are counted in their own bucket (`ownerOnly`), not under `typedCall` or `rest`, so the page
// headline accounts for every shown route (`withMethod + typedCall + rest + ownerOnly === routes`). Routes that need no
// token, a user's OAuth2 token, a webhook's token or a voice server's credential, and that no method sends, such as
// sign-in and billing, would only crowd the map. Areas come in order of how many of their routes have a method, so the
// areas a bot uses most come first

export interface ViewRoute {
    methods: unknown[]
    fallback?: string
}

export interface ViewArea<Route extends ViewRoute> {
    routes: Route[]
}

export interface EndpointCounts {
    routes: number
    withMethod: number
    typedCall: number
    rest: number
    ownerOnly: number
    hidden: number
}

export type CoveragePartKind = "typedCall" | "rest" | "ownerOnly"

export interface CoveragePart {
    kind: CoveragePartKind
    count: number
}

export function coverageParts(counts: EndpointCounts, hasRestCall: boolean): CoveragePart[] {
    const typedCall = hasRestCall ? counts.typedCall : 0
    const rest = hasRestCall ? counts.rest : counts.rest + counts.typedCall
    const parts: CoveragePart[] = []
    if (typedCall > 0) parts.push({ kind: "typedCall", count: typedCall })
    if (rest > 0) parts.push({ kind: "rest", count: rest })
    if (counts.ownerOnly > 0) parts.push({ kind: "ownerOnly", count: counts.ownerOnly })
    return parts
}

export function endpointView<Route extends ViewRoute, Area extends ViewArea<Route>>(areas: Area[]) {
    const sendable = (route: Route) => route.methods.length > 0 || route.fallback === "typedCall" || route.fallback === "rest" || route.fallback === "ownerOnly"
    const shown = areas
        .map((area, index) => ({ area: { ...area, routes: area.routes.filter(sendable) }, index }))
        .filter(({ area }) => area.routes.length > 0)
    const withMethod = (area: Area) => area.routes.filter((route) => route.methods.length > 0).length
    shown.sort((a, b) => withMethod(b.area) - withMethod(a.area) || a.index - b.index)
    const rows = shown.flatMap(({ area }) => area.routes)
    const total = areas.reduce((sum, area) => sum + area.routes.length, 0)
    const counts: EndpointCounts = {
        routes: rows.length,
        withMethod: rows.filter((route) => route.methods.length > 0).length,
        typedCall: rows.filter((route) => route.methods.length === 0 && route.fallback === "typedCall").length,
        rest: rows.filter((route) => route.methods.length === 0 && route.fallback === "rest").length,
        ownerOnly: rows.filter((route) => route.methods.length === 0 && route.fallback === "ownerOnly").length,
        hidden: total - rows.length,
    }
    return {
        areas: shown.map(({ area }) => area),
        counts,
    }
}
