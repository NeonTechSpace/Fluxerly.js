import * as core from "@neontechspace/fluxerly/core"
import * as edge from "@neontechspace/fluxerly/edge"
import * as preflight from "@neontechspace/fluxerly/preflight"
import * as panels from "@neontechspace/fluxerly/panels"
import * as bulk from "@neontechspace/fluxerly/bulk"
import * as health from "@neontechspace/fluxerly/health"
import * as otel from "@neontechspace/fluxerly/otel"

export const subpathNamespaces = {
    core,
    edge,
    preflight,
    panels,
    bulk,
    health,
    otel,
} as const
