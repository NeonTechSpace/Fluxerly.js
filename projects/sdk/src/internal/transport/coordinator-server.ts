/**
 * Coordinator HTTP server transport seam: The node:http server factory used by the built-in multi-host REST rate-limit
 * coordinator sidecar.
 * Invariant: Only this module imports node:http, keeping all direct Node HTTP server bindings inside
 * src/internal/transport/.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import {
    createServer as nodeCreateServer,
    type IncomingMessage,
    type RequestListener,
    type Server,
    type ServerResponse,
} from "node:http"

export type { IncomingMessage, Server, ServerResponse }

/** Create a Node HTTP server for the built-in REST rate-limit coordinator sidecar */
export function createServer(listener: RequestListener): Server {
    return nodeCreateServer(listener)
}
