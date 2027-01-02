import { installCommandFor } from "../../scripts/docs/install-command.mjs"

export const docsBase = "/docs/"

// Guide pages of the documentation website, by slug
export type GuideSlug =
    | "changelog"
    | "cli"
    | "commands"
    | "core-concepts"
    | "effect-first-bot"
    | "faq"
    | "guilds-and-permissions"
    | "messages"
    | "multi-file-bot"
    | "quick-start"
    | "reliability"
    | "self-hosted"
    | "sharding"
    | "starter-lifetime"
    | "support-and-compatibility"
    | "testing"
    | "where-do-i"
    | "create-a-bot"
    | "effect-application-testing"
    | "logging"
    | "small-bot"
    | "effect-workflows"
    | "application-supervision"
    | "configuration"
    | "deploying"
    | "edge-and-dashboards"
    | "events-and-collectors"
    | "examples"
    | "history-and-cache"
    | "production-checklist"
    | "production-patterns"
    | "raw-requests-and-events"

export function guide(slug: GuideSlug, section?: string): string {
    return `${docsBase}${slug}/${section ? `#${section}` : ""}`
}

export const links = {
    docs: "/docs/",
    playground: "/playground/",
    apiReference: "/docs/api/",
    github: "https://github.com/NeonTechSpace/Fluxerly.js",
    license: "https://github.com/NeonTechSpace/Fluxerly.js/blob/main/LICENSE",
    npm: "https://www.npmjs.com/package/@neontechspace/fluxerly",
    changelog: "/docs/changelog/",
    securityPolicy: "https://github.com/NeonTechSpace/Fluxerly.js/security/policy",
    firstReply: "#first-reply",
    neonflux: "https://github.com/NeonTechSpace/NeonFlux",
    neonfluxHome: "https://neonflux.neontechspace.com",
    // The org behind the SDK
    neontechspace: "https://neontechspace.com/",
    // NeonSpace, the community on Fluxer
    community: "https://fluxer.gg/3mLzbf87",
} as const

export const ticketSample = {
    href: `${links.neonfluxHome}/features/tickets/#sample`,
    label: "See a finished ticket in NeonFlux",
}

// Until a Stable is out, npm's plain install isn't what the site describes, so the public build names the channel here
const packageSpec: string = import.meta.env?.PUBLIC_PACKAGE_SPEC ?? "@neontechspace/fluxerly"

export const installCommand = installCommandFor("npm", packageSpec)
export const initCommand = `npx ${packageSpec} init`

export const packageManagers = [
    { id: "npm", label: "npm", install: installCommand, init: initCommand },
    { id: "pnpm", label: "pnpm", install: installCommandFor("pnpm", packageSpec), init: `pnpm dlx ${packageSpec} init` },
    { id: "bun", label: "Bun", install: installCommandFor("bun", packageSpec), init: `bunx ${packageSpec} init` },
] as const

export type PackageManager = (typeof packageManagers)[number]["id"]
export type PackageManagerCommands = Record<PackageManager, string>

export const installCommands: PackageManagerCommands = {
    npm: packageManagers[0].install,
    pnpm: packageManagers[1].install,
    bun: packageManagers[2].install,
}

export const nightlyInstallCommands: PackageManagerCommands = {
    npm: installCommandFor("npm", "@neontechspace/fluxerly@nightly"),
    pnpm: installCommandFor("pnpm", "@neontechspace/fluxerly@nightly"),
    bun: installCommandFor("bun", "@neontechspace/fluxerly@nightly"),
}

export const initCommands: PackageManagerCommands = {
    npm: packageManagers[0].init,
    pnpm: packageManagers[1].init,
    bun: packageManagers[2].init,
}

export function initCommandsFor(args: string): PackageManagerCommands {
    return {
        npm: `${packageManagers[0].init} ${args}`,
        pnpm: `${packageManagers[1].init} ${args}`,
        bun: `${packageManagers[2].init} ${args}`,
    }
}

export function execCommands(command: string): PackageManagerCommands {
    return {
        npm: `npx --no ${command}`,
        pnpm: `pnpm exec ${command}`,
        bun: `bunx --no-install ${command}`,
    }
}

// The feature pages, in the order the Discover menu lists them. Each summary is the page's one line of what it is
// for, while seoTitle and seoDescription carry Fluxer-native search metadata. Cyan is what you do, violet is what the SDK knows
export const featurePages = [
    {
        slug: "first-reply",
        title: "Build a Fluxer Bot in One File",
        summary: "Write a ping command in JavaScript, invite the bot to a community and test its reply offline",
        seoTitle: "Build Your First Fluxer Bot in One File · Fluxerly.js",
        seoDescription: "Build a Fluxer bot in one JavaScript file with runBot. Create a token, invite the bot, handle !ping and test its reply offline",
        accent: "cyan",
    },
    {
        slug: "effect",
        title: "Run a Bot with Effect",
        summary: "See how the Effect API handles concurrent requests, typed failures and cleanup when a bot stops",
        seoTitle: "Effect API for Fluxer Bots · Fluxerly.js",
        seoDescription: "Optional native Effect 4 entry point for Fluxer bots with typed failures, scoped resource cleanup, Layers and structured concurrency",
        accent: "violet",
    },
    {
        slug: "results",
        title: "Retry Safely with Typed Results",
        summary: "Use the result of a failed send to decide whether to retry, check the channel or fix permissions",
        seoTitle: "Typed Results and Errors for Fluxer Bots · Fluxerly.js",
        seoDescription: "Network calls in Fluxerly.js return a Result for expected Fluxer failures, with orThrow when exceptions fit and safe rate-limit retries",
        accent: "violet",
    },
    {
        slug: "commands",
        title: "Prefix Commands for Fluxer Bots",
        summary: "Check who can run each command, parse arguments and generate help from the same definitions",
        seoTitle: "Prefix Commands and Guards for Fluxer Bots · Fluxerly.js",
        seoDescription: "Built-in Fluxer bot prefix command router with typed arguments, permission guards, cooldowns, command groups and generated help pages",
        accent: "cyan",
    },
    {
        slug: "logs",
        title: "Trace a Bot Failure with Logs",
        summary: "Follow a failed reply from its log entry to the channel permissions and code that need attention",
        seoTitle: "Structured Logs and Diagnostics for Fluxer · Fluxerly.js",
        seoDescription: "Readable Fluxer bot logs from the first run with stable error codes, action hints, automatic token masking and runtime diagnostics",
        accent: "violet",
    },
    {
        slug: "testing",
        title: "Test Fluxer Bots Offline",
        summary: "Try a private ticket as two different members. Check who can see it and which replies arrive without a live token",
        seoTitle: "Test Fluxer Bots Without a Token or Network · Fluxerly.js",
        seoDescription: "Test a Fluxer bot offline with createTestBot. Check private channel access, confirmed replies and retries, then advance time to test cooldowns",
        accent: "violet",
    },
    {
        slug: "production",
        title: "Restart a Bot Safely",
        summary: "Finish active work, reconnect shards and check that the bot can handle messages after a restart",
        seoTitle: "Sharding and Supervision for Fluxer Bots · Fluxerly.js",
        seoDescription: "Operate large Fluxer bots with automatic sharding, session resume across restarts, graceful shutdown, a process supervisor and metrics",
        accent: "cyan",
    },
    {
        slug: "data",
        title: "Read and Cache Messages",
        summary: "Choose when to reuse a local copy, fetch fresh message history or wait for a new reply",
        seoTitle: "History, Caches and Collectors for Fluxer · Fluxerly.js",
        seoDescription: "Read Fluxer message history with async iterators, opt into bounded local caches and wait for replies or reactions with collectors",
        accent: "violet",
    },
    {
        slug: "raw",
        title: "Call Fluxer Routes Directly",
        summary: "Use a typed REST call for a known route or send a custom request through the same rate limiter",
        seoTitle: "Typed Raw Fluxer REST and Gateway Access · Fluxerly.js",
        seoDescription: "Choose between client.rest.call for known Fluxer routes and client.rest.request for new ones, then handle typed raw gateway events",
        accent: "cyan",
    },
    {
        slug: "cli",
        title: "Fluxer Bot CLI Tools",
        summary: "Create a bot, check the permissions it needs and save a simulated conversation as a test",
        seoTitle: "Fluxer Bot CLI · Setup, Permissions and Simulation · Fluxerly.js",
        seoDescription: "Create a Fluxer bot from the terminal. Check setup and invite permissions with fluxerly audit, simulate a rate limit and save a repeatable test",
        accent: "cyan",
    },
] as const

export type FeatureSlug = (typeof featurePages)[number]["slug"]

// Effect's own introduction, for readers new to it
export const effectWebsite = "https://effect.website/docs/v4/getting-started/why-effect"
