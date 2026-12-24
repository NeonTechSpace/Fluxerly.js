import { defineDemo } from "./types.ts"

export default defineDemo({
    title: "What Does the Bot Answer?",
    intro: "An event post was edited from “Doors at 6” to “Doors at 7”. The bot still has its copy from before the edit. Choose how it reads the post",
    first: { label: "Read Method", options: ["Cache First", "Cache Only", "Always Fetch"] },
    second: { label: "Age of Copy", options: ["30 Seconds", "2 Minutes"] },
    resolve(method, age) {
        const expired = age === "2 Minutes"
        const operation = { "Cache First": "getOrFetch", "Cache Only": "get", "Always Fetch": "fetch" }[method]
        const call = `messages.${operation}(ref)`

        if (expired && method === "Cache Only") {
            return {
                tone: "info",
                heading: "No Local Copy",
                output: `${call}\nundefined · 0 requests`,
                explanation: "The copy expired. A cache miss says nothing about whether the post still exists on Fluxer",
            }
        }
        if (!expired && method !== "Always Fetch") {
            return {
                tone: "warning",
                heading: "Old Time Returned",
                output: `${call}\n"Doors at 6" · 0 requests`,
                explanation: method === "Cache First"
                    ? "The copy is still within its age limit, so getOrFetch skips the remote read and misses the edit"
                    : "The local lookup returns the original post immediately. Reading it leaves the expiry time unchanged",
            }
        }
        return {
            tone: "success",
            heading: "New Time Returned",
            output: `${call}\n"Doors at 7" · 1 request`,
            explanation: method === "Cache First"
                ? "The copy expired, so getOrFetch asks Fluxer for the post and caches the edit"
                : expired
                  ? "The fetch reads the edited post from Fluxer and fills the empty cache"
                  : "The fetch goes straight to Fluxer and replaces the old copy before it expires",
        }
    },
})
