import type { TestRequest } from "./testing/types.js"

export type ReplayReference = Pick<TestRequest, "method" | "path" | "responseId">

/** Retain creation order across reloads without keeping old request bodies, attachments or credentials */
export function replayReferences(requests: readonly TestRequest[]): ReplayReference[] {
    const references: ReplayReference[] = []
    for (const { method, path, responseId } of requests) {
        if (
            method === "POST" &&
            responseId &&
            (path === "/users/@me/channels" ||
                /^\/(?:guilds\/\d+\/(?:channels|roles)|channels\/\d+\/messages)$/.test(path))
        ) {
            references.push({ method, path, responseId })
        }
    }
    return references
}
