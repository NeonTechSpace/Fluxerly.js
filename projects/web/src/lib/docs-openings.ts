// What a docs page opens with: its painted object and the light it stands in. The pages docsIcons in art.ts names keep
// their icon. The others take the object that fits what they are about, by address for a guide and by topic for a page of
// the reference, so a guide or category of an older or newer version gets one too
import { docsIcons, type IconName } from "./art"

export type DocsLight = "cyan" | "violet" | "teal" | "gold"

const guideObjects: Readonly<Record<string, IconName>> = {
    "multi-file-bot": "sdk-package",
    "core-concepts": "getting-started-compass",
    "different-patterns": "results-signpost",
    // A forum's posts are sorted by tags
    "forum-channels": "roles-tags",
    threads: "first-reply-radio",
    "edge-and-dashboards": "deploy-balloon",
    "raw-requests-and-events": "effect-plug",
    "production-patterns": "cooldown-hourglass",
    "self-hosted": "production-server",
    changelog: "logs-scroll",
}

const entryObjects: Readonly<Record<string, IconName>> = {
    "js-ts": "sdk-package",
    effect: "effect-plug",
    testing: "testing-flask",
    "effect-testing": "testing-flask",
    core: "toolbox",
    edge: "deploy-balloon",
    preflight: "guard-shield",
    panels: "messages-plane",
    bulk: "data-database",
    health: "health-gauge",
    otel: "monitoring-telescope",
}

// A category of the reference is about one thing, which its address names. The first match counts
const topicObjects: readonly (readonly [RegExp, IconName])[] = [
    [/builder|formatting/, "theme-palette"],
    [/cach/, "cache-disc"],
    [/command/, "commands-key"],
    [/emoji/, "emoji-jack"],
    [/error/, "errors-beacon"],
    [/event|collector/, "events-bell"],
    [/permission/, "permission-lock"],
    [/guild|member/, "roles-tags"],
    [/invite|webhook/, "webhook-hook"],
    [/logging|diagnostic/, "logs-scroll"],
    [/shard|supervis/, "shard-crystals"],
    [/oauth/, "oauth-keycard"],
    [/health/, "health-gauge"],
    [/telemetry|metric/, "monitoring-telescope"],
    [/sound|voice/, "voice-microphone"],
    [/option/, "config-sliders"],
    [/message/, "messages-plane"],
    [/channel|thread/, "announce-megaphone"],
    [/test/, "testing-flask"],
    [/edge/, "deploy-balloon"],
    [/lifecycle/, "shutdown-switch"],
    [/rest|route/, "effect-plug"],
    [/user|dm/, "neonflux-bot"],
]

export const entryObject = (key: string): IconName => entryObjects[key] ?? "api-book"

/** The object a page opens with, from its address under /docs/. A page of one symbol has none and opens with its name */
export function docsObject(href: string): IconName | undefined {
    const slug = href.replace(/^\/docs\/|\/$/g, "") || "index"
    const [part, entry, page] = slug.split("/")
    if (part !== "api") return docsIcons[slug] ?? guideObjects[slug] ?? "star-drop"
    if (!entry) return "api-book"
    if (entry === "tasks") return "results-signpost"
    if (entry === "endpoints") return "effect-plug"
    if (!page) return entryObject(entry)
    return undefined
}

/** The object of a category of the reference, by what its title is about */
export const topicObject = (title: string): IconName => topicObjects.find(([topic]) => topic.test(title.toLowerCase()))?.[1] ?? "api-book"

// Each part of the course has its own light, on its place on the map and on every page inside it
const groupLights: readonly (readonly [RegExp, DocsLight])[] = [
    [/production/i, "gold"],
    [/effect/i, "violet"],
    [/bot guides/i, "teal"],
]

export const docsLight = (section: "guides" | "reference" | "codes", group?: string): DocsLight =>
    section !== "guides" ? "violet" : (groupLights.find(([name]) => name.test(group ?? ""))?.[1] ?? "cyan")
