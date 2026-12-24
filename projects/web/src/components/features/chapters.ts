import { featureIcons, type IconName } from "../../lib/art.ts"
import type { FeatureSlug } from "../../lib/links.ts"

// The feature pages as chapters. Each page ends at the opening of the next one, with that page's own object. The first page
// of every list is the next chapter, and following it from First Reply visits all ten

export type Light = "cyan" | "violet" | "teal" | "gold"

/** Every page links to four related ones and receives about as many links. The first is the next chapter */
export const related: Readonly<Record<FeatureSlug, readonly [FeatureSlug, FeatureSlug, FeatureSlug, FeatureSlug]>> = {
    "first-reply": ["commands", "cli", "testing", "results"],
    commands: ["testing", "data", "first-reply", "raw"],
    testing: ["cli", "effect", "first-reply", "commands"],
    cli: ["raw", "first-reply", "testing", "commands"],
    raw: ["results", "effect", "production", "logs"],
    results: ["logs", "effect", "raw", "first-reply"],
    logs: ["data", "results", "production", "cli"],
    data: ["production", "commands", "raw", "logs"],
    production: ["effect", "logs", "data", "cli"],
    effect: ["results", "testing", "production", "data"],
}

/** A few words for each page where another page points at it */
export const cues: Readonly<Record<FeatureSlug, string>> = {
    "first-reply": "One file to a live bot",
    effect: "Typed failures and scoped cleanup",
    results: "Expected failures without uncaught throws",
    commands: "Typed arguments, guards and help",
    logs: "Structured output and live counters",
    testing: "In-memory Fluxer and test clock",
    production: "Auto sharding, resume and supervisor",
    data: "Paged history, caches and collectors",
    raw: "Typed OpenAPI routes and events",
    cli: "Init, doctor, simulator and triage",
}

/** The light a page opens in, which the page before it already ends in */
export const lights: Readonly<Record<FeatureSlug, Light>> = {
    "first-reply": "cyan",
    commands: "cyan",
    testing: "teal",
    cli: "gold",
    raw: "cyan",
    results: "violet",
    logs: "violet",
    data: "teal",
    production: "cyan",
    effect: "violet",
}

export const objectOf = (slug: FeatureSlug): IconName => featureIcons[slug]
