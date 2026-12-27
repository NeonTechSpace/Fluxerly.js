// Single source of truth for pages kept out of sitemap.xml and marked noindex, nofollow in HTML.
// Non-API pages stay indexable except 404, the raw commit changelog, versioned docs trees and non-HTML
// text/machine endpoints. Under /docs/api/, indexing is 100% fail-closed by allowlist so error stubs,
// Effect twins, pure re-export subpath pages, stray @category typos and newly added SDK subpaths stay
// reachable for humans without leaking into search results until explicitly vetted
const siteOriginPrefix = /^https?:\/\/fluxerly\.neontechspace\.com(?=\/|$)/i
const excludedNonApi = [
    /^\/404(?:\/|\.html)?$/i,
    /^\/docs\/changelog\/?$/i,
    /^\/docs\/(?:nightly|latest|\d+\.\d+\.\d+(?:-[^/]+)?)(?:\/|$)/i,
    /\.(?:md|txt|json|xml)$/i,
]

const allowedApiRoutes = [
    /^\/docs\/api\/?$/i,
    /^\/docs\/api\/(?:tasks|endpoints)\/?$/i,
    // Canonical default JS/TS entry point, its 19 vetted categories and 3 main builder/client class pages
    /^\/docs\/api\/js-ts\/?$/i,
    /^\/docs\/api\/js-ts\/(?:builders-and-formatting|caching|channels|client|client-and-lifecycle|commands|embedbuilder|emoji-and-stickers|errors|events-and-collectors|guilds-and-members|invites-and-webhooks|logging-and-diagnostics|messagebuilder|messages|oauth|options|rest-routes|roles-and-permissions|sharding-and-supervision|soundboard|users-and-dms)\/?$/i,
    /^\/docs\/api\/effect\/(?:fluxerclient\/?)?$/i,
    /^\/docs\/api\/testing\/(?:testing\/?)?$/i,
    /^\/docs\/api\/effect-testing\/(?:fluxertestclient\/?)?$/i,
    // Vetted focused subpath pages with substantial original API declarations (no re-export stubs or thin hubs)
    /^\/docs\/api\/core\/builders-and-formatting\/?$/i,
    /^\/docs\/api\/edge\/edge\/?$/i,
    /^\/docs\/api\/preflight\/roles-and-permissions\/?$/i,
    /^\/docs\/api\/panels\/messages\/?$/i,
    /^\/docs\/api\/bulk\/roles-and-permissions\/?$/i,
    /^\/docs\/api\/health\/logging-and-diagnostics\/?$/i,
    /^\/docs\/api\/otel\/logging-and-diagnostics\/?$/i,
]

function normalizeSearchPath(path) {
    let clean = String(path ?? "").trim()
    clean = clean.replace(siteOriginPrefix, "")
    clean = clean.split(/[?#]/, 1)[0]
    if (!clean) return "/"
    if (!clean.startsWith("/")) clean = `/${clean}`
    clean = clean.replace(/\/{2,}/g, "/")
    while (clean.includes("/./")) clean = clean.replace(/\/\.\//g, "/")
    clean = clean.replace(/\/index\.html$/i, "/")
    return clean
}

export function isExcludedFromSearch(path) {
    const clean = normalizeSearchPath(path)
    if (excludedNonApi.some((pattern) => pattern.test(clean))) return true
    if (/^\/docs\/api(?:\/|$)/i.test(clean)) {
        return !allowedApiRoutes.some((pattern) => pattern.test(clean))
    }
    return false
}
