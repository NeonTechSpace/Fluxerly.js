// Single source of truth for pages kept out of sitemap.xml and marked noindex in HTML.
// Thin single-error-class stubs, the raw commit changelog and near-duplicate Effect reference twins stay
// reachable for humans and in-site navigation without diluting search index quality, while Effect index
// pages and Effect-only services (FluxerClient and FluxerTestClient) stay indexable
const excluded = [
    /^\/?404\/?$/,
    /^\/?docs\/changelog\/?$/i,
    /^\/?docs\/api\/js-ts\/sdkdefect\/?$/i,
    /^\/?docs\/api\/(?:js-ts|testing)\/[^/]*error\/?$/i,
    /^\/?docs\/api\/effect\/(?!fluxerclient\/?$).+/i,
    /^\/?docs\/api\/effect-testing\/(?!fluxertestclient\/?$).+/i,
]

export function isExcludedFromSearch(path) {
    const clean = String(path).split(/[?#]/, 1)[0]
    return excluded.some((pattern) => pattern.test(clean))
}
